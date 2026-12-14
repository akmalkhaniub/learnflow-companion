/**
 * Embedded lesson videos on Google Skills and other articles.
 * The page text stays as it is. The saved note also records the video URL
 * and the caption-track URL. Play starts the embedded player.
 */
class LessonVideo {
  static videoIdFromUrl(raw) {
    try {
      const url = new URL(raw, 'https://www.youtube.com');
      const host = url.hostname.replace(/^www\./, '');
      if (host === 'youtu.be') {
        const id = (url.pathname.split('/').filter(Boolean)[0] || '');
        return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : '';
      }
      if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
        const fromQuery = url.searchParams.get('v') || '';
        if (/^[a-zA-Z0-9_-]{11}$/.test(fromQuery)) return fromQuery;
        const match = url.pathname.match(/\/(?:embed|shorts|v|live)\/([a-zA-Z0-9_-]{11})/);
        return match ? match[1] : '';
      }
    } catch { /* not a URL */ }
    return '';
  }

  static canonicalUrl(raw) {
    const id = this.videoIdFromUrl(raw);
    if (id) return `https://www.youtube.com/watch?v=${id}`;
    try {
      const url = new URL(raw, 'https://www.skills.google');
      if (!/^https?:$/i.test(url.protocol)) return '';
      const host = url.hostname.replace(/^www\./, '');
      if (host === 'player.vimeo.com' || host === 'vimeo.com') return `${url.origin}${url.pathname}`;
      if (host.endsWith('googlevideo.com')) return url.href;
      if (/\.(mp4|webm|m3u8)(\?|$)/i.test(url.pathname)) return url.href;
    } catch { /* ignore */ }
    return '';
  }

  static tracksJsonFromWatchHtml(html) {
    const source = html || '';
    const marker = '"captionTracks":';
    const idx = source.indexOf(marker);
    if (idx === -1) return '';
    const start = source.indexOf('[', idx);
    if (start === -1) return '';
    let depth = 0;
    let inStr = false;
    let escaped = false;
    for (let i = start; i < source.length && i < start + 80000; i++) {
      const ch = source[i];
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === '[') depth += 1;
      else if (ch === ']') {
        depth -= 1;
        if (depth === 0) return source.slice(start, i + 1);
      }
    }
    return '';
  }

  static pickTranscriptUrl(tracks) {
    if (!Array.isArray(tracks) || !tracks.length) return '';
    const selected = tracks.find(track => track.languageCode === 'en' && track.kind !== 'asr')
      || tracks.find(track => String(track.languageCode || '').startsWith('en'))
      || tracks[0];
    const base = selected?.baseUrl || '';
    try {
      const url = new URL(base);
      return /^https?:$/i.test(url.protocol) ? url.href : '';
    } catch { return ''; }
  }

  static transcriptUrlFromWatchHtml(html) {
    const json = this.tracksJsonFromWatchHtml(html);
    if (!json) return '';
    try { return this.pickTranscriptUrl(JSON.parse(json)); }
    catch { return ''; }
  }

  static toMarkdown(items) {
    const list = (items || []).filter(item => item?.videoUrl);
    if (!list.length) return '';
    const lines = ['## Video', ''];
    list.forEach((item, index) => {
      const label = list.length > 1 ? `Video ${index + 1}` : 'Video';
      lines.push(`- **${label}:** ${item.videoUrl}`);
      if (item.transcriptUrl) lines.push(`- **Transcript:** ${item.transcriptUrl}`);
    });
    return `${lines.join('\n')}\n\n`;
  }

  static _deep(doc, selector) {
    if (typeof ContentExtractor !== 'undefined' && ContentExtractor._querySelectorAllDeep) {
      return ContentExtractor._querySelectorAllDeep(doc, selector);
    }
    return Array.from(doc?.querySelectorAll?.(selector) || []);
  }

  static find(doc) {
    const items = [];
    const seen = new Set();
    const add = (raw, transcriptUrl = '') => {
      const videoUrl = this.canonicalUrl(raw);
      if (!videoUrl || seen.has(videoUrl)) return null;
      seen.add(videoUrl);
      const item = { videoUrl, transcriptUrl: transcriptUrl || '', videoId: this.videoIdFromUrl(videoUrl) };
      items.push(item);
      return item;
    };

    for (const frame of this._deep(doc, 'iframe')) {
      if (frame.closest?.('#learnflow-player-root')) continue;
      add(frame.getAttribute?.('src') || frame.src || frame.getAttribute?.('data-src') || '');
    }
    for (const video of this._deep(doc, 'video')) {
      if (video.closest?.('#learnflow-player-root')) continue;
      const item = add(video.currentSrc || video.getAttribute?.('src') || video.src || '');
      const tracks = video.querySelectorAll?.('track') || [];
      for (const track of tracks) {
        const kind = (track.getAttribute?.('kind') || 'subtitles').toLowerCase();
        if (kind !== 'subtitles' && kind !== 'captions') continue;
        const src = track.src || track.getAttribute?.('src') || '';
        if (!src || !item) continue;
        try { item.transcriptUrl = new URL(src, doc.baseURI || location.href).href; }
        catch { /* keep looking */ }
      }
      for (const source of video.querySelectorAll?.('source') || []) add(source.src || source.getAttribute?.('src') || '');
    }
    for (const el of this._deep(doc, '[data-video-id], [video-id], [data-youtube-id]')) {
      const id = el.getAttribute?.('data-video-id') || el.getAttribute?.('video-id') || el.getAttribute?.('data-youtube-id') || '';
      if (/^[a-zA-Z0-9_-]{11}$/.test(id)) add(`https://www.youtube.com/watch?v=${id}`);
    }
    for (const anchor of this._deep(doc, 'a[href]')) {
      if (anchor.closest?.('#learnflow-player-root, nav, footer')) continue;
      const label = `${anchor.textContent || ''} ${anchor.getAttribute?.('aria-label') || ''} ${anchor.getAttribute?.('title') || ''} ${anchor.getAttribute?.('href') || ''}`;
      if (!/transcript/i.test(label)) continue;
      const href = anchor.href || anchor.getAttribute?.('href') || '';
      let absolute = '';
      try { absolute = new URL(href, doc.baseURI || location.href).href; }
      catch { continue; }
      if (!/^https?:/i.test(absolute)) continue;
      const open = items.find(item => !item.transcriptUrl) || items[0];
      if (open) open.transcriptUrl = absolute;
    }
    return items;
  }

  static fetchTranscriptUrl(videoId) {
    return new Promise(resolve => {
      if (!videoId || typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        resolve('');
        return;
      }
      try {
        chrome.runtime.sendMessage({ action: 'FETCH_YOUTUBE_WATCH', videoId }, response => {
          if (chrome.runtime.lastError || !response?.html) {
            resolve('');
            return;
          }
          resolve(this.transcriptUrlFromWatchHtml(response.html));
        });
      } catch { resolve(''); }
    });
  }

  static async describe(doc) {
    const items = this.find(doc).slice(0, 4);
    const pending = items.map(async item => {
      if (item.transcriptUrl || !item.videoId) return;
      item.transcriptUrl = await this.fetchTranscriptUrl(item.videoId);
    });
    await Promise.race([
      Promise.all(pending),
      new Promise(resolve => setTimeout(resolve, 8000))
    ]);
    return items;
  }

  static playLocal(doc) {
    for (const video of this._deep(doc, 'video')) {
      if (video.closest?.('#learnflow-player-root')) continue;
      try { video.play(); } catch { /* autoplay can reject */ }
    }
    const button = this._deep(doc, 'button, [role="button"]').find(el => {
      if (el.closest?.('#learnflow-player-root, nav, header, footer')) return false;
      const label = `${el.getAttribute?.('aria-label') || ''} ${el.getAttribute?.('title') || ''}`.replace(/\s+/g, ' ').trim();
      return /^(play|play video|watch video)$/i.test(label);
    });
    try { button?.click(); } catch { /* the player control may already be open */ }
  }

  static play(doc) {
    this.playLocal(doc);
    for (const frame of this._deep(doc, 'iframe')) {
      if (frame.closest?.('#learnflow-player-root')) continue;
      const src = frame.getAttribute?.('src') || frame.src || frame.getAttribute?.('data-src') || '';
      if (!this.canonicalUrl(src)) continue;
      if (frame.dataset?.lfVideoArmed === '1') {
        try { frame.contentWindow?.postMessage({ type: 'LEARNFLOW_PLAY_VIDEO' }, '*'); } catch { /* cross-origin */ }
        continue;
      }
      if (frame.dataset) frame.dataset.lfVideoArmed = '1';
      const allow = frame.getAttribute?.('allow') || '';
      if (!/autoplay/i.test(allow)) frame.setAttribute('allow', allow ? `${allow}; autoplay` : 'autoplay');
      try {
        const url = new URL(src, location.href);
        if (this.videoIdFromUrl(src) && url.searchParams.get('autoplay') !== '1') {
          url.searchParams.set('autoplay', '1');
          url.searchParams.set('enablejsapi', '1');
          frame.src = url.toString();
          continue;
        }
      } catch { /* post the play message below */ }
      try {
        frame.contentWindow?.postMessage({ type: 'LEARNFLOW_PLAY_VIDEO' }, '*');
        frame.contentWindow?.postMessage({ method: 'play' }, '*');
      } catch { /* the frame can still start from autoplay */ }
    }
  }
}

if (typeof globalThis !== 'undefined') globalThis.LessonVideo = LessonVideo;
