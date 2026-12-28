const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT_DIR = path.resolve(__dirname, '..');
const readSource = relPath => fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');

function driveClient(fetch, settings = {gdrive_webhook_url: 'https://example.test/exec'}, identity) {
  const context = vm.createContext({fetch, Blob, console, chrome: {
    storage: {local: {get: async () => settings}}, identity, runtime: {}
  }});
  vm.runInContext(readSource('src/utils/gdrive.js').replace('export { GDriveSync };', 'globalThis.client = GDriveSync;'), context);
  return context.client;
}
const note = {title: 'Chapter', markdown: '![Figure](images/figure.png)', images: [{filename: 'figure.png', dataUrl: 'data:image/png;base64,YQ=='}]};

test('Section quizzes accept fenced JSON and reject invalid answer keys and duplicate choices', () => {
  const {client} = geminiClient({});
  const questions = Array.from({length: 3}, () => ({question: 'Which?', choices: ['A', 'B', 'C', 'D'], correctIndex: 1, explanation: 'The section explains B.'}));
  assert.equal(client.parseSectionQuiz('```json\n' + JSON.stringify(questions) + '\n```').length, 3);
  questions[0].correctIndex = 4;
  assert.throws(() => client.parseSectionQuiz(JSON.stringify(questions)), /incomplete/);
  questions[0].correctIndex = 0; questions[0].choices[1] = 'a';
  assert.throws(() => client.parseSectionQuiz(JSON.stringify(questions)), /incomplete/);
  assert.throws(() => client.parseSectionQuiz('not JSON'), /unreadable/);
});

test('Section quizzes refuse insufficient source material before requesting AI', async () => {
  const {client} = geminiClient({});
  await assert.rejects(() => client.generateSectionQuiz('A heading'), /too short/);
});

test('Drive reports webhook application errors despite HTTP 200', async () => {
  const client = driveClient(async () => ({ok: true, json: async () => ({status: 'error', message: 'Quota exceeded'})}));
  const result = await client.upload(note);
  assert.equal(result.success, false);
  assert.match(result.error, /Quota exceeded/);
});
test('Drive rejects legacy success responses that do not confirm figures', async () => {
  const client = driveClient(async () => ({ok: true, json: async () => ({status: 'success'})}));
  assert.equal((await client.upload(note)).success, false);
});
test('Drive sends separate images and requires confirmation', async () => {
  let payload;
  const client = driveClient(async (url, options) => {
    payload = JSON.parse(options.body);
    return {ok: true, json: async () => ({status: 'success', imagesSaved: 1})};
  });
  assert.equal((await client.upload(note)).success, true);
  assert.deepEqual(payload.images, note.images);
});
test('Drive propagates HTTP errors and invalid response bodies', async () => {
  for (const response of [
    {ok: false, status: 403, json: async () => ({message: 'Forbidden'})},
    {ok: true, json: async () => { throw new Error('Invalid JSON'); }}
  ]) {
    assert.equal((await driveClient(async () => response).upload(note)).success, false);
  }
});
test('Drive OAuth upload never reports success without a file ID', async () => {
  const client = driveClient(async () => ({ok: false, json: async () => ({error: {message: 'Permission denied'}})}), {}, {getAuthToken: (options, cb) => cb('token')});
  const result = await client.upload(note);
  assert.equal(result.success, false);
  assert.match(result.error, /Permission denied/);
});

function audioClient(summarizeCodeBlock) {
  const spoken = [];
  const synth = {cancel() {}, getVoices: () => [{name: 'Local', lang: 'en', localService: true}], speak: utterance => spoken.push(utterance)};
  const context = vm.createContext({
    window: {speechSynthesis: synth}, document: {querySelectorAll: () => []},
    chrome: {storage: {local: {get: async () => ({})}}},
    AIRouter: {summarizeCodeBlock},
    GeminiAI: {summarizeCodeBlock}, SpeechSynthesisUtterance: function(text) {this.text = text;},
    setInterval: () => 1, clearInterval() {}, console
  });
  vm.runInContext(readSource('src/content/audio_player.js'), context);
  return {player: new context.window.AudioPlayer(), spoken};
}
test('Seeking past pending AI narration ignores the stale result and callback', async () => {
  let resolveSummary;
  const {player, spoken} = audioClient(() => new Promise(resolve => {resolveSummary = resolve;}));
  player.setQueue([{type: 'code', text: 'code'}, {type: 'text', text: 'Next paragraph'}]);
  player.play();
  player.next();
  resolveSummary('Old code summary');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(spoken.map(u => u.text), ['Next paragraph']);
  const oldUtterance = spoken[0];
  player.setQueue([{type: 'text', text: 'Replacement'}]);
  player.play();
  oldUtterance.onend();
  assert.equal(player.currentIndex, 0);
});
test('Pausing during AI generation and resuming restarts the segment', async () => {
  let resolveSummary;
  let calls = 0;
  const {player, spoken} = audioClient(() => ++calls === 1 ? new Promise(resolve => {resolveSummary = resolve;}) : Promise.resolve('Resumed summary'));
  player.setQueue([{type: 'code', text: 'code'}]);
  player.play();
  player.pause();
  resolveSummary('Stale summary');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(spoken.length, 0);
  player.play();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(spoken.map(u => u.text), ['Resumed summary']);
});

test('OAuth uploads both Markdown and binary figure into images folder', async () => {
  const uploads = [];
  const client = driveClient(async (url, options) => {
    if (url.startsWith('data:')) return {blob: async () => new Blob(['a'], {type: 'image/png'})};
    if (url.includes('/upload/')) {
      uploads.push(await options.body.text());
      return {ok: true, json: async () => ({id: `file-${uploads.length}`})};
    }
    return {ok: true, json: async () => ({files: [{id: 'folder'}]})};
  }, {}, {getAuthToken: (options, cb) => cb('token')});
  assert.equal((await client.upload(note)).success, true);
  assert.equal(uploads.length, 2);
  assert.match(uploads[0], /text\/markdown/);
  assert.match(uploads[1], /image\/png/);
  assert.match(uploads[1], /figure.png/);
});
test('OAuth rejects successful HTTP upload responses without an ID', async () => {
  const client = driveClient(async () => ({ok: true, json: async () => ({})}));
  await assert.rejects(client._createDriveFile('token', 'note.md', 'text', 'parent'), /upload failed/);
});

test('Speech errors pause at the current sentence instead of skipping to the end', () => {
  const {player, spoken} = audioClient(async () => null);
  let completions = 0;
  player.onComplete = () => completions++;
  player.setQueue([{type: 'text', text: 'First'}, {type: 'text', text: 'Second'}]);
  player.play();
  spoken[0].onerror({error: 'synthesis-failed'});
  assert.equal(player.currentIndex, 0);
  assert.equal(player.isPaused, true);
  assert.equal(completions, 0);
  player.play();
  assert.deepEqual(spoken.map(u => u.text), ['First', 'First']);
});
test('Natural completion retains the last sentence and manual steps never wrap', () => {
  const {player, spoken} = audioClient(async () => null);
  let completions = 0;
  player.onComplete = () => completions++;
  player.setQueue([{type: 'text', text: 'First'}, {type: 'text', text: 'Second'}]);
  player.play();
  spoken[0].onend();
  spoken[1].onend();
  assert.equal(player.currentIndex, 1);
  assert.equal(player.isPlaying, false);
  assert.equal(completions, 1);
  player.next();
  assert.equal(player.currentIndex, 1);
  player.previous();
  player.previous();
  assert.equal(player.currentIndex, 0);
});

test('Progress reaches 100 only after the last sentence finishes', () => {
  const {player, spoken} = audioClient(async () => null);
  const values = [];
  player.onProgress = progress => values.push(progress.percent);
  player.setQueue([{type: 'text', text: 'Only sentence'}]);
  player.play();
  assert.equal(values.at(-1), 0);
  spoken[0].onend();
  assert.equal(values.at(-1), 100);
});

test('Auto-resume belongs to the destination in the same tab and is consumed once', async () => {
  const data = new Map();
  const location = {href: 'https://example.test/chapter-1'};
  const context = vm.createContext({window: {location}, URL, Date, sessionStorage: {
    getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key)
  }});
  vm.runInContext(readSource('src/content/auto_navigator.js'), context);
  data.set('learnflow_navigation', JSON.stringify({from: location.href, to: 'https://example.test/chapter-2', timestamp: Date.now()}));
  assert.equal(await context.window.AutoNavigator.checkAutoResume(), false);
  location.href = 'https://example.test/unrelated';
  assert.equal(await context.window.AutoNavigator.checkAutoResume(), false);
  location.href = 'https://example.test/chapter-2';
  assert.equal(await context.window.AutoNavigator.checkAutoResume(), true);
  assert.equal(await context.window.AutoNavigator.checkAutoResume(), false);
});

test('Figure errors are visible, captions are labeled, and failures remain retryable', async () => {
  const {player} = audioClient(async () => null);
  const chunk = {type: 'figure', caption: 'A figure', imgEl: {src: 'data:image/png;base64,YQ=='}};
  assert.equal(await player._describeFigure(chunk), null);
  assert.ok(chunk.figureError);
  assert.equal(chunk.spokenText, undefined);
  assert.equal(chunk.figurePromise, null);
});

test('Section jumps skip directly between headings', () => {
  const {player} = audioClient(async () => null);
  player.play = function () {};
  const heading = {tagName: 'H2'};
  player.setQueue([{type: 'text', element: heading}, {type: 'text'}, {type: 'text'}, {type: 'text', element: heading}]);
  assert.equal(player.jumpSection(1), true);
  assert.equal(player.currentIndex, 3);
  assert.equal(player.jumpSection(-1), true);
  assert.equal(player.currentIndex, 0);
});

function geminiClient(response) {
  let request;
  const context = vm.createContext({window: {}, AbortSignal, console, chrome: {storage: {local: {get: async () => ({gemini_api_key: 'test-key-123456789'})}}},
    fetch: async (url, options) => { request = {url, options, body: JSON.parse(options.body)}; return response; }
  });
  vm.runInContext(readSource('src/utils/gemini_ai.js'), context);
  return {client: context.window.GeminiAI, request: () => request};
}
test('Figure AI sends pixels and context to a current model without storing interactions', async () => {
  const {client, request} = geminiClient({ok: true, json: async () => ({steps: [{type: 'model_output', content: [{type: 'text', text: 'The input flows through the router to the workers.'}]}]})});
  const text = await client.describeFigure('data:image/png;base64,YQ==', 'Router', 'Workers execute the tasks.');
  assert.match(text, /router/);
  const req = request();
  assert.equal(req.body.model, 'gemini-3.5-flash-lite');
  assert.equal(req.body.store, false);
  assert.equal(req.body.input[1].data, 'YQ==');
  assert.match(req.body.input[0].text, /Workers execute/);
  assert.match(req.body.input[0].text, /unreadable/);
  assert.equal(req.url.includes('test-key'), false);
});
test('Figure AI propagates API errors instead of silently pretending to explain', async () => {
  const {client} = geminiClient({ok: false, status: 403, json: async () => ({error: {message: 'API key rejected'}})});
  await assert.rejects(client.describeFigure('data:image/png;base64,YQ==', 'Caption'), /API key rejected/);
});

test('OReilly TOC fallback ignores the current chapter summary fragment', () => {
  const location = {href: 'https://learning.oreilly.com/library/view/book/123/ch01.html#summary'};
  const link = path => ({href: `https://learning.oreilly.com/library/view/book/123/${path}`, textContent: 'Chapter title'});
  const links = [link('ch01.html'), link('ch01.html#summary'), link('ch02.html')];
  const context = vm.createContext({URL, location, window: {location}, document: {
    querySelectorAll: selector => selector.startsWith('nav, aside') ? [{querySelectorAll: () => links}] : []
  }});
  vm.runInContext(readSource('src/content/auto_navigator.js'), context);
  assert.equal(context.window.AutoNavigator.findNextTarget().href, links[2].href);
});

test('Chapter buttons that replace content in place can resume without a URL change', async () => {
  let pending = JSON.stringify({from: 'https://example.test/reader', to: null, content: 'Old chapter', timestamp: Date.now()});
  const context = vm.createContext({URL, Date, window: {location: {href: 'https://example.test/reader'}},
    document: {querySelector: () => ({textContent: 'New chapter'})},
    sessionStorage: {getItem: () => pending, removeItem: () => {pending = null;}}
  });
  vm.runInContext(readSource('src/content/auto_navigator.js'), context);
  assert.equal(await context.window.AutoNavigator.checkAutoResume(), true);
  assert.equal(pending, null);
});

test('Long notes avoid the data-URL cap and short notes still round-trip', async () => {
  const docs = await import('../src/utils/document_text.js');
  const shortUrl = docs.textToDownloadUrl('Hello lesson');
  assert.equal(docs.prefersBlobDownload('Hello lesson', 100), false);
  const bytes = Uint8Array.from(atob(shortUrl.split(',')[1]), char => char.charCodeAt(0));
  assert.equal(new TextDecoder().decode(bytes), 'Hello lesson');
  assert.equal(docs.prefersBlobDownload('a'.repeat(200), 100), true);
});

test('History export keeps the longer article and drops text from old visits', async () => {
  const docs = await import('../src/utils/document_text.js');
  const first = docs.rememberVisit([], {
    title: 'Chapter',
    url: 'https://example.test/chapter',
    siteType: 'generic',
    timestamp: 1,
    content: 'Short excerpt'
  });
  const richer = docs.rememberVisit(first, {
    title: 'Chapter',
    url: 'https://example.test/chapter#section',
    siteType: 'generic',
    timestamp: 2,
    content: 'The full archived article explains the lesson in detail.'
  });
  assert.equal(richer.length, 1);
  assert.match(richer[0].content, /full archived article/);
  const thinner = docs.rememberVisit(richer, {
    title: 'Chapter',
    url: 'https://example.test/chapter',
    timestamp: 3,
    content: 'Short excerpt'
  });
  assert.match(thinner[0].content, /full archived article/);
  let history = [];
  for (let index = 0; index < 85; index++) {
    history = docs.rememberVisit(history, {
      title: `Page ${index}`,
      url: `https://example.test/p/${index}`,
      timestamp: index,
      content: `Article body ${index}`
    });
  }
  assert.equal(history[0].content, 'Article body 84');
  assert.equal(history[80].content, undefined);
});

test('Thin saves gain PDF and Google Docs text without replacing a full note', async () => {
  const docs = await import('../src/utils/document_text.js');
  const zlib = require('node:zlib');
  const plain = 'BT (Hello from the PDF page.) Tj ET';
  const plainPdf = `%PDF-1.4\n1 0 obj\n<< /Length ${plain.length} >>\nstream\n${plain}\nendstream\nendobj\n%%EOF`;
  assert.match(await docs.extractPdfText(new TextEncoder().encode(plainPdf)), /Hello from the PDF page/);

  const source = 'BT (Compressed page sentence.) Tj ET';
  const compressed = zlib.deflateSync(Buffer.from(source));
  const header = `%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`;
  const pdf = Buffer.concat([Buffer.from(header), compressed, Buffer.from('\nendstream\nendobj\n%%EOF')]);
  assert.match(await docs.extractPdfText(pdf), /Compressed page sentence/);

  const fetched = await docs.readRemoteDocument('https://docs.google.com/document/d/abc123/edit', async () => ({
    ok: true,
    text: async () => 'The exported Google Doc lesson.\n',
    headers: { get: () => 'text/plain' }
  }));
  assert.match(fetched, /exported Google Doc lesson/);
  const blocked = await docs.readRemoteDocument('https://docs.google.com/document/d/abc123/edit', async () => ({
    ok: true,
    text: async () => '<html>Sign in</html>',
    headers: { get: () => 'text/html' }
  }));
  assert.equal(blocked, '');

  const thin = docs.mergeRemoteText({
    title: 'Doc',
    url: 'https://docs.google.com/document/d/abc123/edit',
    markdown: '# Doc\n\n**Source URL:** https://docs.google.com/document/d/abc123/edit\n\n---\n\n'
  }, 'The exported Google Doc lesson with enough body text to replace an empty archive.');
  assert.match(thin.markdown, /Source URL/);
  assert.match(thin.markdown, /exported Google Doc lesson/);
  const full = docs.mergeRemoteText({ markdown: 'A'.repeat(500) }, 'B'.repeat(800));
  assert.equal(full.markdown, 'A'.repeat(500));
});

test('Saved notes keep article text when the reader already split it into chunks', () => {
  const context = vm.createContext({
    console,
    Node: {TEXT_NODE: 3, ELEMENT_NODE: 1, CDATA_SECTION_NODE: 4}
  });
  context.window = context;
  vm.runInContext(readSource('src/utils/markdown_builder.js'), context);
  const heading = {};
  const first = {};
  const second = {};
  const markdown = context.MarkdownBuilder.chunksToMarkdown([
    {type: 'text', headingLevel: 1, text: 'Deploy a Cloud Run service', element: heading},
    {type: 'text', text: 'In this lab you will deploy a container.', element: first},
    {type: 'text', text: 'Then verify the active project.', element: first},
    {type: 'text', text: 'Open Cloud Shell.', element: second},
    {type: 'code', lang: 'bash', text: 'gcloud run deploy', element: {}}
  ]);
  assert.match(markdown, /^# Deploy a Cloud Run service/);
  assert.match(markdown, /In this lab you will deploy a container\. Then verify the active project\./);
  assert.match(markdown, /Open Cloud Shell\./);
  assert.match(markdown, /```bash\ngcloud run deploy/);
});

test('Redirected Next links without an explicit destination URL still auto-resume once', async () => {
  const data = new Map();
  const location = {href: 'https://example.test/activities/123'};
  const context = vm.createContext({window: {location}, URL, Date, sessionStorage: {
    getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key)
  }});
  vm.runInContext(readSource('src/content/auto_navigator.js'), context);
  data.set('learnflow_navigation', JSON.stringify({from: location.href, timestamp: Date.now()}));
  location.href = 'https://example.test/documents/456';
  assert.equal(await context.window.AutoNavigator.checkAutoResume(), true);
  assert.equal(await context.window.AutoNavigator.checkAutoResume(), false);
});

test('Speech keeps lesson sentences and leaves course navigation labels out', () => {
  const context = vm.createContext({
    console,
    URL,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_FRAGMENT_NODE: 11 },
    document: { documentElement: { lang: 'en' } }
  });
  context.window = context;
  vm.runInContext(readSource('src/content/extractor.js'), context);
  const speech = context.ContentExtractor;
  for (const label of ['Next', 'Previous page', 'Download document', '3% complete', 'Activity 2 of 8', 'Back to the lab']) {
    assert.equal(speech._isNavigationUtterance(label), true, label);
  }
  assert.equal(speech._isNavigationUtterance('Create a Cloud Storage bucket and confirm the project.'), false);
  assert.equal(speech._isNavigationUtterance('Activity 2: Create a Cloud Storage bucket'), false);
  assert.equal(speech._isNavigationUtterance('Open Cloud Console'), false);
  assert.equal(speech._isNavigationUtterance('Send feedback'), true);
  assert.equal(speech.isHelpSurface('https://support.google.com/cloud/answer/1', 'Help Center', 'How can we help'), true);
  assert.equal(speech.isHelpSurface('https://support.google.com/inapp/api.js', 'Help options', 'How can we help you? Browse help topics'), true);
  assert.equal(speech.isHelpSurface('https://www.skills.google/focuses/168149', 'Secure Agent Tools', 'Task 1. Set up the environment and open Cloud Console.'), false);
  const bundle = 'https://storage.googleapis.com/cloud-training/cls-html5-courses/T-AIATDB-A/1.0.0/T-AIATDB-A/index.html#/lessons/qhyzv9OCV2Hfm8Bh_zC-WYUo2pEn8rcZ';
  assert.equal(speech.isActivityLessonUrl(bundle), true);
  assert.equal(speech.sameFrameDocument(bundle, bundle.split('#')[0]), true);
  assert.equal(speech.isHelpSurface(bundle, 'Build AI agents with enterprise databases', 'This lesson introduces Cloud SQL and AlloyDB.'), false);
  assert.equal(speech.isActivityLessonUrl('https://www.skills.google/paths/4525/course_templates/1436/html_bundles/644422'), false);
  const lesson = speech.chunksFromPlainText('Send feedback\nCreate a Cloud Storage bucket and confirm the project.');
  assert.equal(lesson.length, 1);
  assert.match(lesson[0].text, /Create a Cloud Storage bucket and confirm the project/);
});

test('Embedded lesson videos keep the video URL and transcript URL with the page note', () => {
  const context = vm.createContext({ URL, console });
  vm.runInContext(readSource('src/content/lesson_video.js'), context);
  const { LessonVideo } = context;
  const embed = 'https://www.youtube.com/embed/abcdefghijk?rel=0';
  assert.equal(LessonVideo.videoIdFromUrl(embed), 'abcdefghijk');
  assert.equal(LessonVideo.canonicalUrl(embed), 'https://www.youtube.com/watch?v=abcdefghijk');
  assert.equal(LessonVideo.canonicalUrl('https://www.skills.google/focuses/168149'), '');
  const html = 'page "captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=abcdefghijk","languageCode":"en"}] tail';
  assert.equal(
    LessonVideo.transcriptUrlFromWatchHtml(html),
    'https://www.youtube.com/api/timedtext?v=abcdefghijk'
  );
  const section = LessonVideo.toMarkdown([{
    videoUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
    transcriptUrl: 'https://www.youtube.com/api/timedtext?v=abcdefghijk'
  }]);
  assert.match(section, /## Video/);
  assert.match(section, /https:\/\/www\.youtube\.com\/watch\?v=abcdefghijk/);
  assert.match(section, /https:\/\/www\.youtube\.com\/api\/timedtext\?v=abcdefghijk/);
  assert.equal(LessonVideo.toMarkdown([]), '');
});

test('Google Skills course pages keep the activity name instead of readme.md', () => {
  const context = vm.createContext({ URL, console });
  vm.runInContext(readSource('src/content/course_extract.js'), context);
  const { CourseExtract } = context;
  const course = 'https://www.skills.google/course_templates/195';
  const outline = CourseExtract.outlineFromLinks(course, [
    { href: '/course_templates/195/documents/528818', text: 'Create and format a Google Doc' },
    { href: '/course_templates/195/documents/528819', text: 'README' },
    { href: '/course_templates/200/documents/9', text: 'Another course' },
    { href: '/focuses/42?parent=catalog', text: 'Start the lab', inCourseList: true },
    { href: '/focuses/99?parent=catalog', text: 'Related lab' },
    { href: '/catalog', text: 'Catalog' }
  ], { pageTitle: 'Google Docs | Google Skills' });

  assert.equal(outline.courseTitle, 'Google Docs');
  assert.equal(outline.pages[0].title, 'Google Docs');
  assert.equal(outline.pages[1].title, 'Create and format a Google Doc');
  assert.equal(outline.pages[2].title, 'documents 528819');
  assert.equal(outline.pages[3].title, 'Start the lab');
  assert.equal(outline.pages.length, 4);
  assert.equal(outline.pages.some(page => page.url.includes('/course_templates/200/')), false);
  assert.equal(outline.pages.some(page => page.url.includes('/focuses/99')), false);
  const fromHere = CourseExtract.pagesFromHere(outline.pages, 'https://www.skills.google/course_templates/195/documents/528819');
  assert.equal(fromHere[0].title, 'documents 528819');
  assert.equal(fromHere.some(page => page.title === 'Create and format a Google Doc'), false);

  const names = CourseExtract.namesForSave(
    'https://www.skills.google/course_templates/195/documents/528818',
    'README',
    'README | Google Docs | Google Skills',
    outline
  );
  assert.equal(names.bookTitle, 'Google Docs');
  assert.equal(names.chapterTitle, '02 Create and format a Google Doc');
  assert.equal(CourseExtract.pageFileTitle(0, 'README', 'https://www.skills.google/course_templates/195/documents/528819'), '01 documents 528819');
  assert.doesNotMatch(names.chapterTitle, /readme/i);

  const labUrl = 'https://www.skills.google/focuses/168149?parent=catalog';
  const labTitle = 'Secure Agent Tools with Google Cloud Agent Identity and Auth Manager';
  const labOutline = CourseExtract.outlineFromLinks(labUrl, [
    { href: '#overview', text: 'Overview' },
    { href: '#task-1', text: 'Task 1. Set up the environment' },
    { href: '/focuses/999', text: 'Another lab' }
  ], { pageTitle: `${labTitle} | Google Skills`, activityHint: 'Overview', courseHeading: 'GENAI159' });
  assert.equal(labOutline.pages.length, 1);
  assert.equal(labOutline.pages[0].title, labTitle);
  const labNames = CourseExtract.namesForSave(labUrl, 'Overview', `${labTitle} | Google Skills`, labOutline, labTitle);
  assert.equal(labNames.chapterTitle, labTitle);
  assert.equal(CourseExtract.isWeakTitle('Overview'), true);
  assert.equal(CourseExtract.isWeakTitle('GENAI159'), true);
  assert.equal(CourseExtract.isWeakTitle('Task 1. Set up the environment'), true);

  const long = CourseExtract.outlineFromLinks(course, Array.from({ length: 40 }, (_, index) => ({
    href: `/course_templates/195/documents/${index + 1}`,
    text: `Activity ${index + 1}`
  })));
  assert.equal(long.pages.length, 30);
  assert.equal(long.truncated, true);
});


test('Unlabeled Diagram figures are skipped silently while real captions read cleanly without prefix', async () => {
  const {player, spoken} = audioClient(async () => null);
  player.setQueue([
    {type: 'figure', caption: 'Diagram', text: 'Figure: Diagram', imgEl: {src: 'data:image/png;base64,YQ=='}},
    {type: 'text', text: 'Next paragraph stays fluent.'},
    {type: 'figure', caption: 'Figure 2: Supervisor workflow', text: 'Figure: Figure 2: Supervisor workflow', imgEl: {src: 'data:image/png;base64,YQ=='}}
  ]);
  player.play();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, 'Next paragraph stays fluent.');
  spoken[0].onend();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(spoken.length, 2);
  assert.equal(spoken[1].text, 'Figure 2: Supervisor workflow');
  assert.doesNotMatch(spoken[1].text, /Caption only/i);
});

test('Tables speak row-by-row and chunksToMarkdown formats GFM tables, lists, and skips Diagram filler', () => {
  const mdCtx = vm.createContext({window: {}});
  vm.runInContext(readSource('src/utils/markdown_builder.js'), mdCtx);
  const MarkdownBuilder = mdCtx.window.MarkdownBuilder;

  const rawTable = [
    'Structural pattern | Failure it evokes | What it does',
    'Parallelization | High latency | Run independent sub-tasks concurrently',
    'Verification | Output quality issues | Add a rubric-based critic'
  ].join('\n');
  const md = MarkdownBuilder.chunksToMarkdown([
    {type: 'text', headingLevel: 2, text: 'Structural redesign', blockId: 1},
    {type: 'text', text: 'First paragraph.', blockId: 2},
    {type: 'text', text: 'Second paragraph.', blockId: 3},
    {type: 'text', text: 'Orchestrate and delegate.', isListItem: true, blockId: 4},
    {type: 'figure', caption: 'Diagram', text: 'Figure: Diagram'},
    {type: 'table', text: 'Table. Parallelization. Failure it evokes: High latency.', rawTableText: rawTable},
    {type: 'table', text: 'Verification. Failure it evokes: Output quality issues.', rawTableText: rawTable}
  ]);
  assert.match(md, /First paragraph\.\n\nSecond paragraph\./);
  assert.match(md, /- Orchestrate and delegate\./);
  assert.doesNotMatch(md, /\*Diagram\*/);
  assert.match(md, /\| Structural pattern \| Failure it evokes \| What it does \|\n\| --- \| --- \| --- \|/);
  assert.equal((md.match(/\| Parallelization \|/g) || []).length, 1);
});

test('UI noise phrases, update banners, and Material icon ligatures are filtered', () => {
  const ctx = vm.createContext({window: {location: {hostname: 'www.skills.google', href: 'https://www.skills.google/test'}}, document: {documentElement: {lang: 'en'}}, Node: {ELEMENT_NODE: 1, TEXT_NODE: 3, CDATA_SECTION_NODE: 4, DOCUMENT_FRAGMENT_NODE: 11}});
  vm.runInContext(readSource('src/content/extractor.js'), ctx);
  vm.runInContext(readSource('src/content/course_extract.js'), ctx);
  const CE = ctx.window.ContentExtractor;
  const CourseExtract = ctx.CourseExtract;

  assert.equal(CE._isNavigationUtterance('Send Feedback'), true);
  assert.equal(CE._isNavigationUtterance('Send feedback about this lesson.'), true);
  assert.equal(CE._isNavigationUtterance('Click each arrow to reveal content'), true);
  assert.equal(CE._isNavigationUtterance('Update to the new version'), true);
  assert.equal(CE._isNavigationUtterance('This lesson explains how to send feedback signals to a critic agent.'), false);
  assert.equal(CE._cleanText('touch_app Parallelization keyboard_arrow_down').trim(), 'Parallelization');
  assert.equal(CourseExtract.isWeakTitle('Update to the new version'), true);
});
