/**
 * content_main.js - Orchestrates dynamic content extraction (SPA-aware),
 * audio playback with Figure/Code/Table narration, Alt+Click jump-to-read,
 * YouTube SPA tracking + transcript/screenshot archiving, Ask Gemini Briefings, and Multi-Tab Queue.
 */
(async function initLearnFlowContent() {
  // Child frames (e.g. embedded Google Skills / Qwiklabs / Docs iframes):
  // Do NOT render UI or track history; just respond to top-frame extraction & highlight requests!
  if (window !== window.top) {
    const framePlayer = new AudioPlayer();
    let frameChunks = [];

    try { window.top.postMessage({ type: 'LEARNFLOW_FRAME_READY' }, '*'); } catch {}

    const replyToParent = (payload) => {
      try { window.parent.postMessage(payload, '*'); }
      catch { try { window.top.postMessage(payload, '*'); } catch { /* this frame cannot answer */ } }
    };

    const readThisFrame = () => {
      const res = ContentExtractor.extract();
      let chunks = res?.chunks || [];
      if (chunks.length < 4) {
        const fallback = ContentExtractor._extractVisibleTextFallback(document.body);
        if (fallback.length > chunks.length) chunks = fallback;
      }
      return chunks;
    };

    const readNestedFrames = (parentReqId) => new Promise((resolve) => {
      const frames = ContentExtractor._querySelectorAllDeep(document, 'iframe');
      if (!frames.length) { resolve([]); return; }
      const nestedId = `${parentReqId}_sub`;
      const nested = [];
      const onNested = (ev) => {
        if (ev.data?.type === 'LEARNFLOW_FRAME_CHUNKS' && ev.data.reqId === nestedId && Array.isArray(ev.data.chunks)) {
          nested.push(...ev.data.chunks);
        }
      };
      window.addEventListener('message', onNested);
      frames.forEach(frame => {
        try { frame.contentWindow?.postMessage({ type: 'LEARNFLOW_EXTRACT_FRAME', reqId: nestedId }, '*'); } catch { /* nested frame blocked */ }
      });
      setTimeout(() => {
        window.removeEventListener('message', onNested);
        resolve(nested);
      }, 700);
    });

    window.addEventListener('message', (event) => {
      if (event.data?.type === 'LEARNFLOW_EXTRACT_FRAME') {
        const reqId = event.data.reqId;
        (async () => {
          try {
            if (typeof LessonWidgets !== 'undefined') {
              await LessonWidgets.expandAllAccordions(document.body);
            }
            const nestedChunks = await readNestedFrames(reqId);
            let chunks = readThisFrame();
            const textSize = list => (list || []).reduce((sum, chunk) => sum + (chunk.text?.length || 0), 0);
            if (textSize(nestedChunks) > textSize(chunks) + 40) chunks = nestedChunks;
            frameChunks = chunks;
            const elementIds = new Map();
            let nextBlockId = 1;
            const serializable = chunks.map((c, idx) => {
              let blockId = c.blockId ?? null;
              if (blockId === null && c.element) {
                if (!elementIds.has(c.element)) elementIds.set(c.element, nextBlockId++);
                blockId = elementIds.get(c.element);
              }
              return {
                type: c.type || 'text',
                text: c.text,
                lang: c.lang || '',
                caption: c.caption || '',
                rawTableText: c.rawTableText || '',
                headingLevel: c.headingLevel || 0,
                isListItem: !!c.isListItem,
                blockId,
                frameChunkIndex: idx
              };
            });
            const textLength = serializable.reduce((sum, c) => sum + (c.text?.length || 0), 0);
            replyToParent({
              type: 'LEARNFLOW_FRAME_CHUNKS',
              reqId,
              href: location.href,
              title: document.title || '',
              textLength,
              hasNextButton: !!AutoNavigator.findNextTarget(),
              chunks: serializable
            });
          } catch { /* this frame had no readable lesson */ }
        })();
      } else if (event.data?.type === 'LEARNFLOW_HIGHLIGHT_FRAME_CHUNK') {
        try {
          const c = frameChunks[event.data.chunkIndex];
          if (c) {
            framePlayer._highlightChunk(c);
          }
        } catch {}
      } else if (event.data?.type === 'LEARNFLOW_HIGHLIGHT_FRAME_WORD') {
        try {
          const c = frameChunks[event.data.chunkIndex];
          if (c && c.element) {
            framePlayer._highlightWord(c.element, event.data.text, event.data.charIndex, event.data.charLength, c);
          }
        } catch {}
      } else if (event.data?.type === 'LEARNFLOW_CLEAR_FRAME_HIGHLIGHT') {
        try {
          framePlayer._clearHighlight();
        } catch {}
      } else if (event.data?.type === 'LEARNFLOW_PLAY_VIDEO') {
        try { LessonVideo.play(document); } catch { /* this frame may have no player yet */ }
      } else if (event.data?.type === 'LEARNFLOW_CLICK_NEXT') {
        try {
          const nextEl = AutoNavigator.findNextTarget();
          if (nextEl) {
            chrome.storage.local.set({
              learnflow_auto_play_next: true,
              learnflow_auto_play_origin: window.location.origin,
              learnflow_last_navigated: Date.now()
            }).then(() => nextEl.click());
          }
        } catch {}
      }
    });
    return;
  }

  console.log('[LearnFlow] Content script initializing on:', window.location.href);

  const audioPlayer = new AudioPlayer();
  audioPlayer.onRemoteHighlight = (chunk) => {
    if (mainContentFrameWindow && typeof chunk?.frameChunkIndex === 'number') {
      try {
        mainContentFrameWindow.postMessage({
          type: 'LEARNFLOW_HIGHLIGHT_FRAME_CHUNK',
          chunkIndex: chunk.frameChunkIndex
        }, '*');
      } catch {}
    }
  };
  audioPlayer.onRemoteWord = (chunk, text, charIndex, charLength) => {
    if (mainContentFrameWindow && typeof chunk?.frameChunkIndex === 'number') {
      try {
        mainContentFrameWindow.postMessage({
          type: 'LEARNFLOW_HIGHLIGHT_FRAME_WORD',
          chunkIndex: chunk.frameChunkIndex,
          text,
          charIndex,
          charLength
        }, '*');
      } catch {}
    }
  };
  audioPlayer.onRemoteClearHighlight = () => {
    if (mainContentFrameWindow) {
      try {
        mainContentFrameWindow.postMessage({ type: 'LEARNFLOW_CLEAR_FRAME_HIGHLIGHT' }, '*');
      } catch {}
    }
  };
  let extractedData = null;
  let lastExtractedUrl = null;
  let lastExtractedText = null;
  let playbackMode = 'article';
  let learningUrl = null;
  let progressWrites = Promise.resolve();

  const getCanonicalUrl = (u = window.location.href) => {
    try {
      const parsed = new URL(u);
      return `${parsed.origin}${parsed.pathname}${parsed.search}`;
    } catch {
      return u;
    }
  };

  const updateProgress = operation => {
    progressWrites = progressWrites.catch(() => {}).then(operation);
    return progressWrites;
  };

  const savePlayProgress = (index, total) => {
    if (playbackMode !== 'article' || !total || YouTubeHandler.isYouTubeHost()) return;
    const key = getCanonicalUrl();
    const position = { index, total, percent: Math.round(((index + 1) / total) * 100),
      title: document.title, updatedAt: Date.now() };
    return updateProgress(async () => {
      const data = await chrome.storage.local.get(['learnflow_play_progress']);
      const map = data.learnflow_play_progress || {};
      map[key] = position;
      const entries = Object.entries(map).sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
      await chrome.storage.local.set({ learnflow_play_progress: Object.fromEntries(entries.slice(0, 200)) });
    });
  };

  const clearPlayProgress = () => {
    const key = getCanonicalUrl();
    return updateProgress(async () => {
      const data = await chrome.storage.local.get(['learnflow_play_progress']);
      const map = data.learnflow_play_progress || {};
      delete map[key];
      await chrome.storage.local.set({ learnflow_play_progress: map });
    });
  };

  const restorePlayProgress = async () => {
    await progressWrites;
    if (!audioPlayer.chunks.length || YouTubeHandler.isYouTubeHost()) return null;
    const key = getCanonicalUrl();
    const data = await chrome.storage.local.get(['learnflow_play_progress']);
    const saved = (data.learnflow_play_progress || {})[key];
    if (saved && saved.index >= 0 && saved.index < audioPlayer.chunks.length) {
      const drift = saved.total ? Math.abs(saved.total - audioPlayer.chunks.length) / saved.total : 0;
      if (drift > 0.35) return null;
      audioPlayer.seekTo(saved.index);
      return saved;
    }
    return null;
  };

  // Persist reading position whenever a new segment starts
  audioPlayer.onChunkStart = (index) => {
    savePlayProgress(index, audioPlayer.chunks.length);
  };

  let mainContentFrameWindow = null;
  let lessonFrameHref = '';

  const proseLength = (value) => (value || '').replace(/[`#>*_\[\]|()!-]/g, '').replace(/\s+/g, ' ').trim().length;

  /**
   * Ask every frame for its article text. Same-origin frames are also readable directly;
   * cross-origin lesson frames (skills.google) answer through this bridge.
   */
  const queryFrameChunks = () => new Promise((resolve) => {
    const iframes = ContentExtractor._querySelectorAllDeep(document, 'iframe');
    if (!iframes.length) {
      resolve([]);
      return;
    }
    const reqId = `lf_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const replies = [];
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      window.removeEventListener('message', onMsg);
      resolve(replies);
    };
    const onMsg = (ev) => {
      if (ev.data?.type === 'LEARNFLOW_FRAME_CHUNKS' && ev.data.reqId === reqId && Array.isArray(ev.data.chunks)) {
        replies.push({
          win: ev.source,
          href: ev.data.href || '',
          title: ev.data.title || '',
          textLength: ev.data.textLength || 0,
          chunks: ev.data.chunks.map(c => ({ ...c, element: null }))
        });
      }
    };
    window.addEventListener('message', onMsg);
    iframes.forEach(frame => {
      try { frame.contentWindow?.postMessage({ type: 'LEARNFLOW_EXTRACT_FRAME', reqId }, '*'); } catch { /* restricted frame */ }
    });
    const direct = ContentExtractor._extractFromAccessibleIframes();
    if (direct?.chunks?.length) {
      const textLength = direct.chunks.reduce((sum, chunk) => sum + (chunk.text?.length || 0), 0);
      replies.push({
        win: direct.chunks.find(chunk => chunk.frameWindow)?.frameWindow || null,
        textLength,
        direct: true,
        chunks: direct.chunks
      });
    }
    setTimeout(finish, 1700);
  });

  const chooseLessonFrame = (replies, shellLength) => {
    const ranked = (replies || [])
      .filter(reply => reply.chunks?.length && reply.textLength > 60)
      .filter(reply => !ContentExtractor.isHelpSurface(reply.href, reply.title, reply.chunks.map(chunk => chunk.text).join('\n')))
      .sort((a, b) => b.textLength - a.textLength);
    const best = ranked[0];
    if (!best) return null;
    if (best.textLength > shellLength + 40 || shellLength < 240) return best;
    return null;
  };

  const readEveryFrame = () => new Promise((resolve) => {
    let settled = false;
    const finish = (frames) => {
      if (settled) return;
      settled = true;
      resolve(frames || []);
    };
    try {
      chrome.runtime.sendMessage({ action: 'READ_ALL_FRAMES' }, (response) => {
        if (chrome.runtime.lastError) {
          finish([]);
          return;
        }
        finish(response?.frames || []);
      });
    } catch {
      finish([]);
    }
    setTimeout(() => finish([]), 8000);
  });

  const adoptLongerFrameText = async () => {
    const currentText = (extractedData?.chunks || []).map(chunk => chunk.text || '').join('\n');
    const currentLen = currentText.length;
    const activity = ContentExtractor.activityFrameTarget();
    const frames = (await readEveryFrame())
      .filter(frame => frame?.text && !ContentExtractor.isHelpSurface(frame.href, frame.title, frame.text));
    if (activity?.src) {
      const match = frames.find(frame => ContentExtractor.sameFrameDocument(frame.href, activity.src));
      const plain = ContentExtractor.chunksFromPlainText(match?.text || '');
      const plainLen = plain.reduce((sum, chunk) => sum + (chunk.text?.length || 0), 0);
      if (plainLen > 80) {
        extractedData.chunks = plain;
        lessonFrameHref = activity.src;
        if (activity.title && (typeof CourseExtract === 'undefined' || !CourseExtract.isWeakTitle(activity.title))) {
          extractedData.title = activity.title;
          extractedData.chapterTitle = activity.title;
        }
        return true;
      }
      extractedData.chunks = [];
      lessonFrameHref = '';
      return false;
    }
    if (currentLen > 500 && !ContentExtractor.isHelpSurface(location.href, document.title, currentText)) return false;
    const lessonFrames = frames.filter(frame => /skills\.google|cloudskillsboost|qwiklabs|course_templates|\/focuses\/|\/documents\/|\/labs\/|storage\.googleapis\.com\/cloud-training/i.test(frame.href || ''));
    const pool = lessonFrames.some(frame => frame.text.length > 200) ? lessonFrames : frames;
    let best = '';
    for (const frame of pool) {
      if (frame.text.length > best.length) best = frame.text;
    }
    const plain = ContentExtractor.chunksFromPlainText(best);
    const plainLen = plain.reduce((sum, chunk) => sum + (chunk.text?.length || 0), 0);
    if (plainLen > currentLen + 180) {
      extractedData.chunks = plain;
      return true;
    }
    return false;
  };

  /**
   * Ensure fresh extraction of the main reading area (critical for O'Reilly/skills.google SPAs & multi-frame docs!)
   */
  const ensureFreshExtraction = async (force = false) => {
    if (YouTubeHandler.isYouTubeHost()) return null;

    const needsFrameRetry = !mainContentFrameWindow && ((extractedData?.chunks?.length || 0) < 8);
    if (force || !extractedData || lastExtractedUrl !== getCanonicalUrl() || !extractedData.chunks?.length || needsFrameRetry) {
      mainContentFrameWindow = null;
      extractedData = ContentExtractor.extract();
      if (typeof LessonWidgets !== 'undefined' && extractedData?.contentEl) {
        const opened = await LessonWidgets.expandAllAccordions(extractedData.contentEl);
        if (opened > 0) extractedData = ContentExtractor.extract();
      }

      const activity = ContentExtractor.activityFrameTarget();
      const topTextLen = (extractedData.chunks || []).reduce((s, c) => s + (c.text?.length || 0), 0);
      const iframes = ContentExtractor._querySelectorAllDeep(document, 'iframe');

      // Prefer queryFrameChunks() FIRST so cross-origin & same-origin lesson frames preserve
      // mainContentFrameWindow + frameChunkIndex / DOM elements for live text & word highlighting!
      let gotFrameWithHighlight = false;
      if (iframes.length > 0 && (activity || topTextLen < 400 || (extractedData.chunks?.length || 0) < 8)) {
        const frameReplies = await queryFrameChunks();
        let best = null;
        if (activity?.src) {
          const matching = frameReplies.filter(r => r.chunks?.length && ContentExtractor.sameFrameDocument(r.href, activity.src));
          best = matching.sort((a, b) => b.textLength - a.textLength)[0] || null;
        }
        if (!best) {
          best = chooseLessonFrame(frameReplies, topTextLen);
        }
        if (best && best.textLength > 80) {
          mainContentFrameWindow = best.win || null;
          extractedData.chunks = best.chunks;
          lessonFrameHref = activity?.src || best.href || '';
          if (best.direct && best.chunks[0]?.element) {
            extractedData.contentEl = best.chunks[0].element.ownerDocument?.body || extractedData.contentEl;
          }
          if (activity?.title && (typeof CourseExtract === 'undefined' || !CourseExtract.isWeakTitle(activity.title))) {
            extractedData.title = activity.title;
            extractedData.chapterTitle = activity.title;
          }
          gotFrameWithHighlight = true;
        }
      }

      // Only fall back to plain-text READ_ALL_FRAMES when a lesson iframe exists and the frame bridge could not read it
      if (!gotFrameWithHighlight && (iframes.length > 0 || activity)) {
        await adoptLongerFrameText();
      }
      lastExtractedUrl = getCanonicalUrl();
      lastExtractedText = (extractedData.chunks || []).map(c => c.text || '').join('\n') || extractedData.contentEl?.textContent || null;
      if (extractedData.chunks && extractedData.chunks.length > 0) {
        playbackMode = 'article';
        audioPlayer.setQueue(extractedData.chunks);
        await restorePlayProgress();
        console.log(`[LearnFlow] Extracted ${extractedData.chunks.length} main-content segments from:`, extractedData.title);
      }
    }
    return extractedData;
  };

  // Play handler (resumes from saved position if available!)
  const handlePlay = async ({ resumeArticle = false } = {}) => {
    learningUrl = window.location.href;
    reportCurrentVisit();
    if (YouTubeHandler.isYouTube()) {
      const video = document.querySelector('video');
      if (!video) throw new Error('Video is not ready. Try again shortly.');
      await video.play();
      return;
    }
    const hasEmbeddedVideo = typeof LessonVideo !== 'undefined' && LessonVideo.find(document).length > 0;
    let videoStarted = false;
    try { videoStarted = !!(typeof LessonVideo !== 'undefined' && LessonVideo.play(document)); } catch { /* the page can still be read when no video is embedded */ }
    const queuedText = (audioPlayer.chunks || []).map(chunk => chunk.text || '').join(' ').trim();
    const activity = ContentExtractor.activityFrameTarget();
    const queuedIsHelp = ContentExtractor.isHelpSurface(location.href, document.title, queuedText);
    const needActivity = !!(activity && lessonFrameHref !== activity.src);
    const shellQueue = ContentExtractor._querySelectorAllDeep(document, 'iframe').length > 0
      && !mainContentFrameWindow
      && queuedText.length < 240;
    if (queuedIsHelp) await clearPlayProgress();
    if (shellQueue || queuedIsHelp || needActivity) {
      await ensureFreshExtraction(true);
    } else if (!resumeArticle && audioPlayer.isPaused && lastExtractedUrl === getCanonicalUrl()) {
      audioPlayer.play();
      return;
    }
    if (!shellQueue && !queuedIsHelp && !needActivity && playbackMode === 'article' && audioPlayer.isPlaying && lastExtractedUrl === getCanonicalUrl()) return;
    if (playbackMode !== 'article') await ensureFreshExtraction(true);
    if (!shellQueue && !queuedIsHelp && !needActivity && audioPlayer.isPaused && lastExtractedUrl === getCanonicalUrl()) {
      audioPlayer.play();
      return;
    }
    const data = await ensureFreshExtraction(lastExtractedUrl !== getCanonicalUrl() || !audioPlayer.chunks.length);
    const extractedLen = (data?.chunks || []).reduce((sum, c) => sum + (c.text?.length || 0), 0);
    if ((hasEmbeddedVideo || videoStarted) && extractedLen < 240) {
      if (playerUI.isVisible()) playerUI.showToast('▶ Playing lesson video (transcript saved with notes)');
      return;
    }
    if (!data || !data.chunks?.length) {
      const frames = ContentExtractor._querySelectorAllDeep(document, 'iframe');
      throw new Error(frames.length || ContentExtractor.activityFrameTarget()
        ? 'The lesson frame is still loading. Press Play again in a moment.'
        : 'No readable content found on this page.');
    }
    if (audioPlayer.currentIndex === 0) {
      const saved = await restorePlayProgress();
      if (saved && playerUI.isVisible()) {
        playerUI.showToast(`▶ Resuming from ${saved.percent}% (${saved.index + 1}/${saved.total})`);
      }
    } else if (playerUI.isVisible()) {
      const pct = Math.round(((audioPlayer.currentIndex + 1) / audioPlayer.chunks.length) * 100);
      playerUI.showToast(`▶ Resuming from ${pct}%`);
    }
    audioPlayer.play();
  };

  const handleRestart = async () => {
    await clearPlayProgress();
    audioPlayer.stop();
    await ensureFreshExtraction(true);
    learningUrl = window.location.href;
    reportCurrentVisit();
    audioPlayer.play();
    if (playerUI.isVisible()) playerUI.showToast('↺ Restarting from top');
  };

  // Archival function: clean Markdown + separate image files (ZERO inline base64 gibberish!)
  const handleArchive = async ({ automatic = false, naming = null, quiet = false } = {}) => {
    learningUrl = window.location.href;
    reportCurrentVisit();
    try {
      if (YouTubeHandler.isYouTubeHost() && !YouTubeHandler.isYouTube()) {
        if (playerUI && !quiet) playerUI.showToast('Open a YouTube video first to save its transcript!');
        return { success: false, error: 'Open a YouTube video first.' };
      }

      if (playerUI && !quiet) {
        playerUI.showToast(
          YouTubeHandler.isYouTube()
            ? 'Fetching YouTube transcript & video screenshot...'
            : 'Archiving clean Markdown + figures...'
        );
      }

      let archivePayload = null;

      if (YouTubeHandler.isYouTube()) {
        const ytData = await YouTubeHandler.buildVideoStudyGuide(true);
        archivePayload = {
          title: ytData.title,
          category: ytData.category,
          bookTitle: ytData.channel,
          chapterTitle: ytData.title,
          url: ytData.url,
          transcriptCount: ytData.transcriptCount,
          markdown: ytData.markdown,
          images: ytData.images || []
        };
      } else {
        const data = ContentExtractor.extract();
        if (naming) {
          if (naming.bookTitle) data.bookTitle = naming.bookTitle;
          if (naming.chapterTitle) data.chapterTitle = naming.chapterTitle;
          if (naming.category) data.category = naming.category;
          data.title = data.chapterTitle || data.title;
        }

        const chapterSlug = (data.chapterTitle || 'ch')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .substring(0, 20) || 'page';

        const roots = [data.contentEl || document.body];
        for (const frame of ContentExtractor._querySelectorAllDeep(document, 'iframe')) {
          try {
            if (frame.contentDocument?.body) roots.push(frame.contentDocument.body);
          } catch { /* cross-origin frame */ }
        }
        let contentRoot = roots[0];
        let bestLen = ContentExtractor.readableTextLength(contentRoot);
        for (const root of roots.slice(1)) {
          const len = ContentExtractor.readableTextLength(root);
          if (len > bestLen) {
            contentRoot = root;
            bestLen = len;
          }
        }

        if (typeof LessonWidgets !== 'undefined' && contentRoot) {
          await LessonWidgets.expandAllAccordions(contentRoot);
        }

        let { markdown: mdContent, images } = await MarkdownBuilder.elementToMarkdownWithAssets(contentRoot, {
          extractImages: true,
          imagePrefix: `${chapterSlug}_fig_`,
          imageDeadline: automatic ? Date.now() + 4000 : null
        });

        // The reader already pulled shadow-DOM and framed lesson text into chunks.
        // If the DOM copy is missing that prose, write the chunks instead of an empty note.
        let chunks = data.chunks || [];
        const domProse = proseLength(mdContent);
        if (domProse < 600 && ContentExtractor._querySelectorAllDeep(document, 'iframe').length) {
          if (mainContentFrameWindow && (audioPlayer.chunks || []).length) {
            chunks = audioPlayer.chunks;
          } else {
            const frameReplies = await queryFrameChunks();
            const best = chooseLessonFrame(frameReplies, domProse);
            if (best) chunks = best.chunks;
          }
        }
        const chunkMarkdown = MarkdownBuilder.chunksToMarkdown(chunks);
        // Only replace a note that is actually missing the article. A slightly longer
        // spoken chunk list must not discard a formatted note and its figures.
        if (domProse < 400 && proseLength(chunkMarkdown) > domProse + 80) {
          mdContent = chunkMarkdown;
          images = [];
        }

        // Append Anki flashcards if Gemini AI is configured
        let flashcardSection = '';
        try {
          const rawSample = mdContent.replace(/[#>*_`\[\]]/g, ' ').replace(/\s+/g, ' ').trim().substring(0, 10000);
          const ankiCards = automatic ? '' : await AIRouter.generateAnkiCards(rawSample);
          if (ankiCards && ankiCards.includes('Q:')) {
            flashcardSection = `\n\n## 📇 Active Recall & Flashcards\n\n${ankiCards}\n`;
          }
        } catch (e) {
          console.log('[LearnFlow] Anki generation skipped:', e);
        }

        let videoSection = '';
        try {
          const videos = await LessonVideo.describe(document);
          videoSection = LessonVideo.toMarkdown(videos);
        } catch { /* the page note is still saved when the video URL cannot be read */ }

        const noteParts = [
          '# ' + (data.chapterTitle || 'Page'),
          '',
          '**Book / Source:** ' + (data.bookTitle || ''),
          '**Source URL:** ' + window.location.href,
          '**Archived At:** ' + new Date().toLocaleString(),
          '',
          '---',
          '',
          mdContent || '',
          videoSection || '',
          flashcardSection || ''
        ];
        const fullMarkdown = noteParts.join('\n');

        archivePayload = {
          title: data.title,
          category: data.category,
          bookTitle: data.bookTitle,
          chapterTitle: data.chapterTitle,
          url: window.location.href,
          markdown: fullMarkdown,
          images,
          videoCount: videoSection ? 1 : 0
        };
      }

      return await new Promise((resolve) => {
        chrome.runtime.sendMessage({
          action: 'ARCHIVE_PAGE',
          payload: archivePayload
        }, (response) => {
          const result = chrome.runtime.lastError
            ? { success: false, error: chrome.runtime.lastError.message }
            : (response || { success: false, error: 'Check downloads permissions' });
          if (!quiet && playerUI) {
            if (result.success) {
              if (result.gdrive?.error && !result.gdrive?.skipped) {
                playerUI.showToast('Saved locally. Drive sync failed: ' + result.gdrive.error, 6500);
              } else if (YouTubeHandler.isYouTube()) {
                const cueMsg = archivePayload.transcriptCount > 0
                  ? `${archivePayload.transcriptCount} transcript cues`
                  : 'no captions found';
                const savedPath = result.local?.filename || 'Downloads/LearnFlow_Vault/YouTube/';
                playerUI.showToast(`✓ Saved (${cueMsg}) -> ${savedPath}`, 4500);
              } else {
                const imgCount = archivePayload.images?.length || 0;
                const imgNote = imgCount > 0 ? ` + ${imgCount} figure${imgCount > 1 ? 's' : ''}` : '';
                const videoNote = archivePayload.videoCount ? ' + video' : '';
                playerUI.showToast(`✓ Saved ${archivePayload.chapterTitle || 'Markdown'}${imgNote}${videoNote}`, 3800);
              }
            } else {
              playerUI.showToast('Save error: ' + (result.error || 'Check downloads permissions'), 4000);
            }
          }
          resolve(result);
        });
      });
    } catch (err) {
      console.error('[LearnFlow] Archive error:', err);
      if (playerUI && !quiet) playerUI.showToast('Archive error: ' + err.message, 4000);
      return { success: false, error: err.message };
    }
  };

  const EXTRACT_KEY = CourseExtract.STORAGE_KEY;
  let extractBusy = false;

  const noteExtract = (message) => {
    if (playerUI?.root) playerUI.showToast(message, 5500);
    return message;
  };

  const setExtractUi = (active) => {
    playerUI?.root?.querySelectorAll('#lf-btn-extract, #lf-btn-pop-extract').forEach((btn) => {
      btn.classList.toggle('active', active);
      if (btn.id === 'lf-btn-extract') btn.textContent = active ? 'Stop' : 'Extract';
      if (btn.id === 'lf-btn-pop-extract') btn.textContent = active ? 'Stop extract' : 'Extract course';
    });
  };

  const readExtractJob = async () => (await chrome.storage.local.get(EXTRACT_KEY))[EXTRACT_KEY] || null;
  const writeExtractJob = async (job) => chrome.storage.local.set({ [EXTRACT_KEY]: job });
  const clearExtractJob = async () => {
    await chrome.storage.local.remove(EXTRACT_KEY);
    setExtractUi(false);
  };

  const skillsOutline = () => {
    let outline = CourseExtract.collectFromDocument(document, location.href);
    for (const frame of ContentExtractor._querySelectorAllDeep(document, 'iframe')) {
      try {
        if (!frame.contentDocument) continue;
        outline = CourseExtract.mergeOutlines(outline, CourseExtract.collectFromDocument(frame.contentDocument, location.href));
      } catch { /* cross-origin frame */ }
    }
    return outline;
  };

  const waitForCourseText = async () => {
    const started = Date.now();
    let latest = null;
    while (Date.now() - started < 12000) {
      latest = ContentExtractor.extract();
      if (ContentExtractor.readableTextLength(latest.contentEl || document.body) > 180) return latest;
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    return latest || ContentExtractor.extract();
  };

  const finishExtract = async (message) => {
    await clearExtractJob();
    noteExtract(message);
    return { success: true, message, done: true };
  };

  const saveExtractPage = (job, index, title) => {
    const live = ContentExtractor.extract();
    const liveName = (live?.chapterTitle || '').trim();
    const liveBare = liveName.replace(/^\d{2}\s+/, '');
    const chapterTitle = liveName && !CourseExtract.isWeakTitle(liveBare)
      ? liveName
      : CourseExtract.pageFileTitle(index, title, location.href);
    const bookTitle = job.courseTitle && !CourseExtract.isGeneric(job.courseTitle)
      ? job.courseTitle
      : (live?.bookTitle || job.courseTitle || 'Google Skills');
    return handleArchive({
      automatic: true,
      quiet: true,
      naming: {
        category: 'GoogleSkills',
        bookTitle,
        chapterTitle
      }
    });
  };

  const nextCourseHref = (job) => {
    const nextEl = AutoNavigator.findNextTarget();
    if (!nextEl) return null;
    const raw = nextEl.getAttribute?.('href') || '';
    if (!raw) return { click: nextEl };
    try {
      const url = new URL(raw, location.href);
      if (url.origin !== location.origin || CourseExtract.sameActivity(url.href, location.href)) return null;
      if ((job.seen || []).some(seen => CourseExtract.sameActivity(seen, url.href))) return null;
      return { url: url.href };
    } catch { return null; }
  };

  const revealLessonSteps = async (root, onStep) => {
    let opened = 0;
    for (let n = 0; n < LessonWidgets.MAX_STEPS; n++) {
      const step = LessonWidgets.nextStep(root);
      if (!step) break;
      LessonWidgets.markOpened(step);
      opened += 1;
      if (onStep) onStep(opened, LessonWidgets.label(step.trigger));
      await LessonWidgets.openStep(step);
    }
    return opened;
  };

  const extractOpenPage = async () => {
    if (!playerUI.isVisible()) playerUI.init();
    try { LessonVideo.play(document); } catch { /* extract still saves the page when play is blocked */ }
    await clearExtractJob();
    try { audioPlayer.stop(); } catch { /* reader may not be playing */ }
    const root = ContentExtractor.extract()?.contentEl || document.body;
    playerUI.showToast('Opening cards and dropdowns on this page…');
    const opened = await revealLessonSteps(root, (count) => {
      playerUI.showToast(`Opening step ${count} on this page…`);
    });
    await ensureFreshExtraction(true);
    if (!audioPlayer.chunks.length) {
      const message = 'No readable text on this page.';
      playerUI.showToast(message);
      return { success: false, error: message };
    }
    audioPlayer.currentIndex = 0;
    audioPlayer.completed = false;
    const saved = await handleArchive({ automatic: true, quiet: true });
    audioPlayer.play();
    const videoNote = LessonVideo.find(document).length ? ' Video is playing, and its address is in the saved note.' : '';
    const message = saved?.success
      ? `Reading this page${opened ? ` after opening ${opened} cards or dropdowns` : ''}.${videoNote}`
      : 'Reading this page.';
    playerUI.showToast(message, 5000);
    return { success: true, message };
  };

  const startCourseExtract = async () => {
    if (!playerUI.isVisible()) playerUI.init();
    const existing = await readExtractJob();
    if (existing?.active) {
      await clearExtractJob();
      const message = 'Course extract stopped.';
      noteExtract(message);
      return { success: true, message, canceled: true };
    }
    if (ContentExtractor.getSiteType() !== 'google_skills') {
      const message = 'Open a Google Skills course, then choose Extract.';
      noteExtract(message);
      return { success: false, error: message };
    }
    try { audioPlayer.stop(); } catch { /* reader may not be playing */ }
    const outline = skillsOutline();
    const startedAt = Date.now();
    const onThisPage = (outline.pages || []).some(page => CourseExtract.sameActivity(page.url, location.href));
    const pages = onThisPage ? CourseExtract.pagesFromHere(outline.pages, location.href) : [];
    if (pages.length >= 2) {
      await writeExtractJob({
        active: true,
        mode: 'outline',
        courseTitle: outline.courseTitle,
        pages,
        index: 0,
        savedPath: '',
        navigating: '',
        truncated: !!outline.truncated,
        startedAt
      });
      setExtractUi(true);
      const message = outline.truncated
        ? `Extracting the first ${pages.length} pages of ${outline.courseTitle}, starting from this page.`
        : `Extracting ${pages.length} pages of ${outline.courseTitle}, starting from this page.`;
      noteExtract(message);
      runCourseExtract();
      return { success: true, message };
    }
    await writeExtractJob({
      active: true,
      mode: 'next',
      courseTitle: outline.courseTitle,
      seen: [],
      savedPath: '',
      leaving: false,
      stall: 0,
      startedAt,
      maxPages: 20
    });
    setExtractUi(true);
    const message = `No course list on this page. Extract will follow Next through ${outline.courseTitle}.`;
    noteExtract(message);
    runCourseExtract();
    return { success: true, message };
  };

  const runCourseExtract = async () => {
    if (extractBusy || window !== window.top) return;
    const job = await readExtractJob();
    if (!job?.active || ContentExtractor.getSiteType() !== 'google_skills') return;
    if (Date.now() - (job.startedAt || 0) > 30 * 60 * 1000) {
      await finishExtract('Course extract timed out.');
      return;
    }
    extractBusy = true;
    try {
      if (!playerUI.isVisible()) playerUI.init();
      setExtractUi(true);
      const here = CourseExtract.canonical(location.href);
      if (job.mode === 'outline') {
        const page = job.pages[job.index];
        if (!page) {
          const extra = job.truncated ? ' Pages after the first 30 were left on the site.' : '';
          await finishExtract(`Saved ${job.pages.length} pages of ${job.courseTitle} under GoogleSkills/${job.courseTitle}.${extra}`);
          return;
        }
        const onWanted = CourseExtract.sameActivity(page.url, location.href);
        const redirected = !onWanted && !!job.navigating && CourseExtract.activityPath(location.pathname) && job.savedPath !== here;
        if (!onWanted && !redirected) {
          job.navTries = (job.navigating === page.url ? (job.navTries || 0) + 1 : 1);
          job.navigating = page.url;
          await writeExtractJob(job);
          if (job.navTries > 3) {
            await finishExtract('Extract stopped. The next course page did not open.');
            return;
          }
          location.assign(page.url);
          return;
        }
        if (job.savedPath === here) {
          job.index += 1;
          const pending = job.pages[job.index];
          job.navigating = pending?.url || '';
          await writeExtractJob(job);
          if (!pending) {
            await finishExtract(`Saved ${job.pages.length} pages of ${job.courseTitle} under GoogleSkills/${job.courseTitle}.`);
            return;
          }
          location.assign(pending.url);
          return;
        }
        await waitForCourseText();
        const result = await saveExtractPage(job, job.index, page.title);
        if (!result?.success) {
          await clearExtractJob();
          noteExtract('Extract stopped: ' + (result?.error || 'the page did not save'));
          return;
        }
        noteExtract(`Saved ${job.index + 1} of ${job.pages.length}: ${page.title}`);
        job.savedPath = here;
        job.navTries = 0;
        job.pages[job.index].url = location.href;
        job.index += 1;
        const next = job.pages[job.index];
        job.navigating = next?.url || '';
        await writeExtractJob(job);
        if (!next) {
          const extra = job.truncated ? ' Pages after the first 30 were left on the site.' : '';
          await finishExtract(`Saved ${job.pages.length} pages of ${job.courseTitle} under GoogleSkills/${job.courseTitle}.${extra}`);
          return;
        }
        location.assign(next.url);
        return;
      }

      if (job.savedPath !== here) {
        if ((job.seen || []).some(seen => CourseExtract.sameActivity(seen, location.href))) {
          await finishExtract(`Saved ${job.seen.length} pages of ${job.courseTitle}.`);
          return;
        }
        const latest = await waitForCourseText();
        const parsed = CourseExtract.parsePageTitle(document.title);
        const result = await saveExtractPage(job, (job.seen || []).length, parsed.activityTitle || latest?.chapterTitle || document.title);
        if (!result?.success) {
          await clearExtractJob();
          noteExtract('Extract stopped: ' + (result?.error || 'the page did not save'));
          return;
        }
        job.seen = [...(job.seen || []), location.href];
        job.savedPath = here;
        job.leaving = false;
        job.stall = 0;
        await writeExtractJob(job);
        noteExtract(`Saved page ${job.seen.length} of ${job.courseTitle}.`);
      }
      if ((job.seen || []).length >= (job.maxPages || 20)) {
        await finishExtract(`Saved ${job.seen.length} pages of ${job.courseTitle}.`);
        return;
      }
      if (job.leaving && job.savedPath === here) {
        job.stall = (job.stall || 0) + 1;
        job.leaving = false;
        await writeExtractJob(job);
        if (job.stall >= 2) await finishExtract(`Saved ${job.seen.length} pages of ${job.courseTitle}.`);
        return;
      }
      const next = nextCourseHref(job);
      if (!next) {
        await finishExtract(`Saved ${(job.seen || []).length} pages of ${job.courseTitle}.`);
        return;
      }
      job.leaving = true;
      await writeExtractJob(job);
      if (next.url) location.assign(next.url);
      else { try { next.click.click(); } catch { await finishExtract(`Saved ${job.seen.length} pages of ${job.courseTitle}.`); } }
    } catch (error) {
      await clearExtractJob();
      noteExtract('Extract stopped: ' + error.message);
    } finally {
      extractBusy = false;
    }
  };

  // Gemini Audio Brief handler
  const handleGeminiBrief = async () => {
    learningUrl = window.location.href;
    reportCurrentVisit();
    try {
      if (playerUI) playerUI.showToast('✨ Gemini is preparing your 2-min audio brief...');

      let rawText = '';
      if (YouTubeHandler.isYouTube()) {
        const yt = await YouTubeHandler.buildVideoStudyGuide(false);
        rawText = yt.markdown;
      } else {
        const data = ContentExtractor.extract();
        rawText = (data.contentEl.innerText || data.contentEl.textContent || '').trim().substring(0, 20000);
      }

      const brief = await AIRouter.generateAudioBrief(rawText);

      const sentences = brief.match(/[^.!?]+[.!?]+(?:\s+|$)|[^.!?]+$/g) || [brief];
      const briefChunks = sentences.map(s => ({ type: 'text', text: s.trim(), element: null }));

      playbackMode = 'brief';
      audioPlayer.setQueue(briefChunks);
      audioPlayer.play();
      if (playerUI) playerUI.showToast('🎙️ Playing Gemini Audio Briefing...');
    } catch (err) {
      console.warn('[LearnFlow] Gemini Brief unavailable:', err?.message || err);
      if (playerUI) playerUI.showToast('Gemini Brief: ' + err.message);
    }
  };

  // Multi-Tab Playlist Queue Handler
  const handleAddToQueue = async () => {
    const data = await chrome.storage.local.get(['learnflow_playlist']);
    let playlist = data.learnflow_playlist || [];

    const meta = YouTubeHandler.isYouTube() ? YouTubeHandler.getVideoMetadata() : null;
    playlist.push({
      title: meta ? meta.title : document.title,
      url: meta ? meta.url : window.location.href,
      siteType: ContentExtractor.getSiteType(),
      addedAt: Date.now()
    });

    await chrome.storage.local.set({ learnflow_playlist: playlist });
    if (playerUI) playerUI.showToast(`📑 Added to Playlist Queue (#${playlist.length})`);
  };

  // Log exact page or YouTube video visit
  const reportCurrentVisit = () => {
    if (learningUrl !== window.location.href) return;
    if (YouTubeHandler.isYouTubeHost()) {
      if (!YouTubeHandler.isYouTube()) return; // Skip YouTube homepage
      const meta = YouTubeHandler.getVideoMetadata();
      if (!meta.videoId || meta.title.toLowerCase() === 'youtube') return;
      chrome.runtime.sendMessage({
        action: 'LOG_PAGE_VISIT',
        payload: {
          title: `${meta.title} — ${meta.channel}`,
          url: meta.url,
          siteType: 'youtube',
          timestamp: Date.now(),
          content: pageContentExcerpt()
        }
      });
    } else {
      chrome.runtime.sendMessage({
        action: 'LOG_PAGE_VISIT',
        payload: {
          title: document.title,
          url: window.location.href,
          siteType: ContentExtractor.getSiteType(),
          timestamp: Date.now(),
          content: pageContentExcerpt()
        }
      });
    }
  };

  const pageContentExcerpt = () => {
    try {
      const data = ContentExtractor.extract();
      const fromChunks = (data.chunks || []).map(chunk => chunk.text || chunk.caption || '').filter(Boolean).join('\n').trim();
      if (fromChunks.length > 40) return fromChunks.slice(0, 12000);
      return (data.contentEl?.innerText || '').trim().slice(0, 12000);
    } catch {
      return '';
    }
  };

  const readerStatus = (message, id = 'lf-navigation-status') => {
    const label = playerUI.root?.querySelector(`#${id}`);
    if (label) label.textContent = message;
    playerUI.showToast(message, 5500);
  };

  const prepareArticle = async () => {
    audioPlayer.suppressAutoScrollUntil = Date.now() + 1500;
    await ensureFreshExtraction(playbackMode !== 'article');
    learningUrl = window.location.href;
    reportCurrentVisit();
  };

  const readHere = async () => {
    try {
      await prepareArticle();
      const index = audioPlayer.visibleChunkIndex();
      if (index < 0) return readerStatus('Scroll to some article text, then choose Read from here.');
      audioPlayer.jumpToIndex(index);
      playerUI.showToast('Reading from the visible section');
    } catch (error) { readerStatus(error.message); }
  };

  const nextPageNow = async (delay = 0) => {
    try {
      readerStatus(AutoNavigator.status());
      const advanced = await AutoNavigator.advanceToNext(seconds => readerStatus(`Next chapter in ${seconds}s…`), delay);
      if (advanced) return;
      // If Next button lives inside a cross-origin content iframe, tell that frame to click Next
      const iframes = ContentExtractor._querySelectorAllDeep(document, 'iframe');
      if (mainContentFrameWindow || iframes.length > 0) {
        sessionStorage.setItem('learnflow_navigation', JSON.stringify({
          from: AutoNavigator._canonical(window.location.href),
          timestamp: Date.now()
        }));
        if (mainContentFrameWindow) {
          mainContentFrameWindow.postMessage({ type: 'LEARNFLOW_CLICK_NEXT' }, '*');
        } else {
          iframes.forEach(f => { try { f.contentWindow?.postMessage({ type: 'LEARNFLOW_CLICK_NEXT' }, '*'); } catch {} });
        }
        return;
      }
      readerStatus('Next page did not open. Choose Next, then click the book’s Next control.');
    } catch (error) { readerStatus(`Next page failed: ${error.message}`); }
  };

  const chooseNext = () => {
    readerStatus('Click the book’s Next button or chapter link. Press Escape to cancel.');
    const cleanup = () => {
      document.removeEventListener('click', capture, true);
      document.removeEventListener('keydown', cancel, true);
    };
    const cancel = event => { if (event.key === 'Escape') { cleanup(); readerStatus('Choosing Next canceled.'); } };
    const capture = event => {
      if (event.target.closest('#learnflow-player-root')) return;
      const target = event.target.closest('a, button, [role=button]');
      if (!target) return;
      event.preventDefault(); event.stopImmediatePropagation(); cleanup();
      try { AutoNavigator.choose(target); readerStatus(AutoNavigator.status()); }
      catch (error) { readerStatus(error.message); }
    };
    document.addEventListener('click', capture, true);
    document.addEventListener('keydown', cancel, true);
  };

  const explainVisibleFigure = async () => {
    try {
      await prepareArticle();
      const candidates = audioPlayer.chunks.map((chunk, index) => ({chunk, index, rect: chunk.element?.getBoundingClientRect()}))
        .filter(item => item.chunk.type === 'figure' && item.rect?.bottom > 0 && item.rect.top < window.innerHeight)
        .sort((a, b) => Math.abs(a.rect.top - 80) - Math.abs(b.rect.top - 80));
      if (!candidates.length) return readerStatus('Scroll to a figure, then choose Explain visible figure.', 'lf-figure-status');
      const {chunk, index} = candidates[0];
      chunk.spokenText = null;
      chunk.figureError = null;
      audioPlayer.figureNarrationEnabled = true;
      readerStatus('Reading the image and surrounding explanation…', 'lf-figure-status');
      audioPlayer.jumpToIndex(index);
    } catch (error) { readerStatus(error.message, 'lf-figure-status'); }
  };

  // Instantiate Compact Dockable UI (on-demand — NOT auto-shown on every tab!)
  const playerUI = new PlayerUI(audioPlayer, {
    onReadHere: readHere,
    onSection: async direction => {
      await prepareArticle();
      if (!audioPlayer.jumpSection(direction)) readerStatus(direction > 0 ? 'No later section heading found.' : 'No earlier section heading found.');
    },
    onNextPage: () => nextPageNow(),
    onChooseNext: chooseNext,
    onExplainFigure: explainVisibleFigure,
    onArchiveRequest: handleArchive,
    onExtractCourse: () => extractOpenPage().catch(error => playerUI.showToast(error.message)),
    onGeminiBriefRequest: handleGeminiBrief,
    onAddToQueueRequest: handleAddToQueue,
    onPlayRequest: () => handlePlay().catch(error => playerUI.showToast(error.message)),
    onRestartRequest: handleRestart,
    onOpenSidebarRequest: () => {
      chrome.runtime.sendMessage({ action: 'OPEN_SIDEPANEL' }, (res) => {
        if (chrome.runtime.lastError || !res?.success) {
          playerUI.showToast('Press Alt+Shift+L (or right-click → Open Side Panel) to open sidebar', 4500);
        }
      });
    },
    onCloseRequest: () => {
      // Stop speech without wiping saved play progress, then remove bar
      sessionStorage.removeItem('learnflow_bar_open');
      window.speechSynthesis.cancel();
      audioPlayer.isPlaying = false;
      audioPlayer.isPaused = false;
      audioPlayer._stopKeepAlive();
      audioPlayer._clearHighlight();
      playerUI.destroy();
    }
  });

  const openPlayer = async () => {
    sessionStorage.setItem('learnflow_bar_open', '1');
    if (!playerUI.isVisible()) {
      playerUI.init();
    }
    if (!YouTubeHandler.isYouTubeHost()) {
      await ensureFreshExtraction(lastExtractedUrl !== getCanonicalUrl() || !audioPlayer.chunks.length);
      if (audioPlayer.chunks.length > 0) {
        if (audioPlayer.currentIndex === 0) {
          await restorePlayProgress();
        } else {
          audioPlayer.seekTo(audioPlayer.currentIndex);
        }
      }
    }
  };

  let lastScrollInput = 0, scrollTimer = null, followWasPlaying = false;
  const userScrollIntent = event => {
    if (!playerUI.isVisible() || event.target.closest?.('#learnflow-player-root, input, textarea, select')) return;
    if (event.type === 'keydown' && !['PageDown', 'PageUp', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    lastScrollInput = Date.now();
    audioPlayer.suppressAutoScrollUntil = Date.now() + 30000;
    if (playerUI.followScroll && audioPlayer.isPlaying) {
      followWasPlaying = true;
      audioPlayer.pause();
    }
  };
  document.addEventListener('wheel', userScrollIntent, {passive: true, capture: true});
  document.addEventListener('touchmove', userScrollIntent, {passive: true, capture: true});
  document.addEventListener('keydown', userScrollIntent, true);
  document.addEventListener('scroll', () => {
    if (!playerUI.followScroll || !followWasPlaying || Date.now() - lastScrollInput > 1800) return;
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      followWasPlaying = false;
      if (playerUI.isVisible() && playerUI.followScroll) readHere();
    }, 700);
  }, {passive: true, capture: true});

  // Alt + Click on any paragraph/heading/figure to jump right there and start reading!
  document.addEventListener('click', async (e) => {
    if (!e.altKey || YouTubeHandler.isYouTubeHost()) return;
    if (e.target.closest('#learnflow-player-root')) return;

    const targetBlock = e.target.closest('p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, figure, table');
    if (!targetBlock) return;

    e.preventDefault();
    await openPlayer();
    if (playbackMode !== 'article') await ensureFreshExtraction(true);
    learningUrl = window.location.href;
    const jumped = audioPlayer.jumpToElement(targetBlock);
    if (jumped) reportCurrentVisit();
    if (jumped) {
      playerUI.showToast('🎧 Reading from selected spot');
    } else {
      playerUI.showToast('Click inside the main article text');
    }
  });

  if (!YouTubeHandler.isYouTubeHost()) {
    audioPlayer.onNeedMore = async () => {
      const root = extractedData?.contentEl || document.body;
      for (let n = 0; n < 4; n++) {
        const step = LessonWidgets.nextStep(root);
        if (!step) return false;
        LessonWidgets.markOpened(step);
        playerUI.showToast(`Opening ${LessonWidgets.label(step.trigger).slice(0, 60) || 'the next card'}…`);
        await LessonWidgets.openStep(step);
        const fresh = ContentExtractor._extractChunks(root);
        const have = new Set(audioPlayer.chunks.map(chunk => (chunk.text || '').trim()));
        const extra = fresh.filter(chunk => chunk.text && !have.has(chunk.text.trim()));
        if (extra.length) {
          audioPlayer.chunks.push(...extra);
          return true;
        }
      }
      return false;
    };

    audioPlayer.onComplete = async () => {
      if (playbackMode !== 'article') return;
      const extractJob = await chrome.storage.local.get(CourseExtract.STORAGE_KEY);
      if (extractJob[CourseExtract.STORAGE_KEY]?.active) return;
      console.log('[LearnFlow] Audio reached end of section.');
      await clearPlayProgress();
      playerUI.showToast('Reading complete. Saving notes before next page…');
      await handleArchive({ automatic: true });

      const data = await chrome.storage.local.get(['learnflow_playlist', 'learnflow_nav_delay']);
      const delay = Math.max(1, Math.min(10, Number(data.learnflow_nav_delay) || 2));
      if (data.learnflow_playlist && data.learnflow_playlist.length > 0) {
        playerUI.showToast(`Next item in Playlist Queue in ${delay}s...`);
        setTimeout(() => {
          chrome.runtime.sendMessage({ action: 'PLAYLIST_ADVANCE' }).then(result => {
            if (!result?.success) playerUI.showToast(result?.error || 'Could not start the next queued page.', 5000);
          });
        }, delay * 1000);
        return;
      }

      const spoken = (audioPlayer.chunks || []).map(chunk => chunk.text || '').join(' ').trim();
      const hasPendingFrame = ContentExtractor._querySelectorAllDeep(document, 'iframe').length > 0 || !!ContentExtractor.activityFrameTarget();
      if ((hasPendingFrame && spoken.length < 80) || /^send feedback$/i.test(spoken)) {
        playerUI.showToast('The lesson text has not loaded yet. Press Play again in a moment.', 6000);
        return;
      }
      if (playerUI.autoAdvance) {
        await nextPageNow(delay);
      } else {
        playerUI.showToast('Completed. Auto-Next is OFF; enable it in the reader settings to continue.', 6000);
      }
    };
  }

  // Listen for YouTube's native SPA navigation event so exact video URL & title are ALWAYS captured!
  window.addEventListener('yt-navigate-finish', () => {
    setTimeout(reportCurrentVisit, 1400);
  });

  // Periodically save YouTube playback timestamp (every 30s while watching) so history links resume at exact spot!
  if (YouTubeHandler.isYouTubeHost()) {
    setInterval(() => {
      const video = document.querySelector('video');
      if (YouTubeHandler.isYouTube() && video && !video.paused && video.currentTime > 5) {
        reportCurrentVisit();
      }
    }, 30000);
  }

  const resumeNextPage = async (previousText = null) => {
    await openPlayer();
    for (let attempt = 0; attempt < 30; attempt++) {
      await ensureFreshExtraction(true);
      const chunks = extractedData?.chunks || [];
      const text = chunks.map(c => c.text || '').join('\n') || extractedData?.contentEl?.textContent || '';
      const hasIframes = ContentExtractor._querySelectorAllDeep(document, 'iframe').length > 0 || !!ContentExtractor.activityFrameTarget();
      const hasVideo = typeof LessonVideo !== 'undefined' && LessonVideo.find(document).length > 0;
      const isShellOnly = hasIframes && !mainContentFrameWindow && text.length < 240 && chunks.length < 3;

      if (hasVideo && text.length < 240) {
        try { LessonVideo.play(document); } catch {}
        playerUI.showToast('▶ Playing next lesson video');
        return;
      }
      if (chunks.length && (!isShellOnly || attempt >= 14) && (previousText === null || text !== previousText)) {
        if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
          audioPlayer._useChromeTts = true;
        }
        await handlePlay();
        playerUI.showToast('Reading next chapter');
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    playerUI.showToast('Next page is still loading. Press Play when its text appears.', 6000);
  };

  // Watch for SPA URL navigation on O'Reilly / skills.google / YouTube
  let currentUrl = getCanonicalUrl();
  setInterval(async () => {
    const pendingNavigation = sessionStorage.getItem('learnflow_navigation');
    const changedInPlace = pendingNavigation && lastExtractedText && extractedData?.contentEl &&
      ((ContentExtractor.extract().contentEl?.textContent || '') !== lastExtractedText);
    if (getCanonicalUrl() !== currentUrl || changedInPlace) {
      const previousText = lastExtractedText;
      currentUrl = getCanonicalUrl();
      extractedData = null;
      lastExtractedUrl = null;
      lessonFrameHref = '';
      audioPlayer.stop();

      setTimeout(reportCurrentVisit, 1500);

      const shouldResume = await AutoNavigator.checkAutoResume();
      runCourseExtract();
      setTimeout(async () => {
        if (shouldResume && !YouTubeHandler.isYouTubeHost()) {
          resumeNextPage(previousText).catch(error => playerUI.showToast(error.message));
        } else if (playerUI.isVisible()) {
          await ensureFreshExtraction(true);
        }
      }, 1500);
    }
  }, 1500);

  // Log initial visit (wait 1.2s so YouTube/SPA real title has mounted)
  setTimeout(reportCurrentVisit, 1200);
  setTimeout(() => runCourseExtract(), 900);

  // Listen for child iframe ready events (handles iframe-only navigation on skills.google)
  window.addEventListener('message', async (ev) => {
    if (ev.data?.type === 'LEARNFLOW_FRAME_READY') {
      const shouldResume = await AutoNavigator.checkAutoResume();
      if (shouldResume && !YouTubeHandler.isYouTubeHost()) {
        const previousText = lastExtractedText;
        extractedData = null;
        lastExtractedUrl = null;
        lessonFrameHref = '';
        audioPlayer.stop();
        resumeNextPage(previousText).catch(error => playerUI.showToast(error.message));
      } else if (!mainContentFrameWindow && !audioPlayer.isPlaying) {
        const before = (audioPlayer.chunks || []).reduce((sum, chunk) => sum + (chunk.text?.length || 0), 0);
        setTimeout(async () => {
          try {
            if (audioPlayer.isPlaying) return;
            await ensureFreshExtraction(true);
            const after = (extractedData?.chunks || []).reduce((sum, chunk) => sum + (chunk.text?.length || 0), 0);
            if (after > before + 80 && playerUI.isVisible() && !audioPlayer.isPlaying) {
              audioPlayer.stop();
              audioPlayer.currentIndex = 0;
              audioPlayer.setQueue(extractedData.chunks);
            }
          } catch { /* the shell can still be read if the frame never answers */ }
        }, 400);
      }
    }
  });

  // Check if we arrived here through full-page Auto-Advance, or if user left the Smart Bar open on this tab
  const shouldAutoResume = await AutoNavigator.checkAutoResume();
  if (shouldAutoResume && !YouTubeHandler.isYouTubeHost()) {
    setTimeout(async () => {
      resumeNextPage().catch(error => playerUI.showToast(error.message));
    }, 1200);
  } else if (sessionStorage.getItem('learnflow_bar_open') === '1' && !YouTubeHandler.isYouTubeHost()) {
    setTimeout(() => {
      openPlayer().catch(() => {});
    }, 600);
  }

  // Listen for messages from background / shortcuts / context menus / sidepanel
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === 'GET_STUDY_CONTEXT' || message.action === 'STUDY_JUMP') {
      (async () => {
        if (message.url && message.url !== getCanonicalUrl()) throw new Error('The page changed. Refresh the outline.');
        const data = ContentExtractor.extract();
        const chunks = data.chunks || [];
        if (!chunks.length) throw new Error('No readable article found on this page.');
        const outline = chunks.flatMap((c, index) => /^H[1-6]$/.test(c.element?.tagName || '') ? [{ index, text: c.text }] : []);
        let index = playbackMode === 'article' && lastExtractedUrl === getCanonicalUrl() ? audioPlayer.currentIndex : 0;
        index = Math.max(0, Math.min(index, chunks.length - 1));
        if (message.action === 'STUDY_JUMP') {
          const match = chunks[message.index]?.text === message.text ? message.index : chunks.findIndex(c => c.text === message.text);
          if (match < 0) throw new Error('This passage has changed. Refresh the outline or save a new bookmark.');
          await openPlayer();
          playbackMode = 'article';
          extractedData = data;
          lastExtractedUrl = getCanonicalUrl();
          lastExtractedText = data.contentEl?.textContent || '';
          audioPlayer.setQueue(chunks);
          learningUrl = window.location.href;
          reportCurrentVisit();
          audioPlayer.jumpToIndex(match);
          return { success: true };
        }
        const start = outline.filter(h => h.index <= index).at(-1)?.index || 0;
        const end = outline.find(h => h.index > index)?.index || chunks.length;
        return { url: getCanonicalUrl(), title: data.title || document.title, index, text: chunks[index].text,
          outline, sectionTitle: chunks[start].text, sectionText: chunks.slice(start, end).map(c => c.text || c.caption || '').join('\n').slice(0, 16000) };
      })().then(sendResponse).catch(error => sendResponse({ error: error.message }));
      return true;
    }
    if (message.action === 'OPEN_PLAYER') {
      openPlayer().then(() => sendResponse({ visible: true }));
      return true;
    } else if (message.action === 'TOGGLE_PLAYER') {
      if (playerUI.isVisible()) {
        sessionStorage.removeItem('learnflow_bar_open');
        window.speechSynthesis.cancel();
        audioPlayer.isPlaying = false;
        audioPlayer.isPaused = false;
        audioPlayer._stopKeepAlive();
        audioPlayer._clearHighlight();
        playerUI.destroy();
        sendResponse({ visible: false });
      } else {
        openPlayer().then(() => sendResponse({ visible: true }));
      }
      return true;
    } else if (message.action === 'EXTRACT_COURSE') {
      startCourseExtract()
        .then(result => sendResponse(result))
        .catch(error => sendResponse({ success: false, error: error.message }));
      return true;
    } else if (message.action === 'TOGGLE_PLAY') {
      (async () => {
        await openPlayer();
        if (audioPlayer.isPlaying) {
          audioPlayer.pause();
        } else {
          handlePlay().catch(error => playerUI.showToast(error.message));
        }
      })();
    } else if (message.action === 'TRIGGER_GEMINI_AUDIO_BRIEF') {
      openPlayer().then(() => handleGeminiBrief());
    } else if (message.action === 'READ_TEXT_SNIPPET') {
      if (message.text) {
        openPlayer().then(() => {
          learningUrl = window.location.href;
          reportCurrentVisit();
          playbackMode = 'selection';
          audioPlayer.setQueue([{ type: 'text', text: message.text, element: null }]);
          audioPlayer.play();
        });
      }
    } else if (message.action === 'AUTO_START_READING') {
      openPlayer().then(() => handlePlay({ resumeArticle: true })).then(() => sendResponse({ success: true }))
        .catch(error => sendResponse({ success: false, error: error.message }));
      return true;
    }
  });
})();
