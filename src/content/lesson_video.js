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

  static parseTranscript(raw) {
    const src = String(raw || '').trim();
    if (!src) return '';
    const decodeEntities = (s) => s
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
    const fmtTime = (sec) => {
      const s = Math.max(0, Math.floor(Number(sec) || 0));
      const m = Math.floor(s / 60);
      const r = s % 60;
      return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    };

    // 1. YouTube XML timedtext (<text start="12.3" dur="4.0">...</text> or <p t="12300">)
    const lines = [];
    const xmlMatches = [...src.matchAll(/<text\b[^>]*start="([^"]+)"[^>]*>([\s\S]*?)<\/text>/gi)];
    if (xmlMatches.length) {
      for (const m of xmlMatches) {
        const clean = decodeEntities(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
        if (clean) lines.push(`[${fmtTime(m[1])}] ${clean}`);
      }
      return lines.join('\n');
    }
    const pMatches = [...src.matchAll(/<p\b[^>]*t="(\d+)"[^>]*>([\s\S]*?)<\/p>/gi)];
    if (pMatches.length) {
      for (const m of pMatches) {
        const clean = decodeEntities(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
        if (clean) lines.push(`[${fmtTime(Number(m[1]) / 1000)}] ${clean}`);
      }
      return lines.join('\n');
    }

    // 2. WebVTT / SRT captions
    if (/^WEBVTT/i.test(src) || /\d{2}:\d{2}\.\d{3}\s*-->/.test(src)) {
      const blocks = src.replace(/^WEBVTT[^\n]*\n*/i, '').split(/\r?\n\r?\n+/);
      for (const b of blocks) {
        const rows = b.split(/\r?\n/).map(r => r.trim()).filter(Boolean);
        const tsIdx = rows.findIndex(r => r.includes('-->'));
        if (tsIdx === -1) continue;
        const ts = rows[tsIdx].split('-->')[0].trim().replace(/\.\d+$/, '');
        const body = decodeEntities(rows.slice(tsIdx + 1).join(' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
        if (body) lines.push(`[${ts}] ${body}`);
      }
      return lines.join('\n');
    }
    return '';
  }

  static fetchTranscriptText(url) {
    return new Promise(resolve => {
      if (!url || typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
        resolve('');
        return;
      }
      try {
        chrome.runtime.sendMessage({ action: 'FETCH_TRANSCRIPT_TEXT', url }, response => {
          if (chrome.runtime.lastError || !response?.text) {
            resolve('');
            return;
          }
          resolve(this.parseTranscript(response.text));
        });
      } catch { resolve(''); }
    });
  }

  static toMarkdown(items) {
    const list = (items || []).filter(item => item?.videoUrl);
    if (!list.length) return '';
    const lines = ['## Video', ''];
    list.forEach((item, index) => {
      const label = list.length > 1 ? `Video ${index + 1}` : 'Video';
      lines.push(`- **${label}:** ${item.videoUrl}`);
      if (item.transcriptUrl) lines.push(`- **Transcript:** ${item.transcriptUrl}`);
      if (item.transcriptText) {
        lines.push('', `### ${label} Transcript`, '', item.transcriptText, '');
      }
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
      if (!item.transcriptUrl && item.videoId) {
        item.transcriptUrl = await this.fetchTranscriptUrl(item.videoId);
      }
      if (item.transcriptUrl && !item.transcriptText) {
        item.transcriptText = await this.fetchTranscriptText(item.transcriptUrl);
      }
    });
    await Promise.race([
      Promise.all(pending),
      new Promise(resolve => setTimeout(resolve, 8000))
    ]);
    return items;
  }

  static playLocal(doc) {
    let started = false;
    for (const video of this._deep(doc, 'video')) {
      if (video.closest?.('#learnflow-player-root')) continue;
      started = true;
      try {
        const res = video.play();
        if (res && typeof res.catch === 'function') {
          res.catch(() => {
            try {
              video.muted = true;
              video.play().catch(() => {});
            } catch {}
          });
        }
      } catch { /* autoplay can reject */ }
    }
    const button = this._deep(doc, 'button, [role="button"], .ytp-large-play-button, .ytp-play-button').find(el => {
      if (el.closest?.('#learnflow-player-root, nav, header, footer')) return false;
      if (el.matches?.('.ytp-large-play-button')) return true;
      const label = `${el.getAttribute?.('aria-label') || ''} ${el.getAttribute?.('title') || ''}`.replace(/\s+/g, ' ').trim();
      return /^(play|play video|watch video|play \(k\))$/i.test(label);
    });
    if (button) {
      started = true;
      try { button.click(); } catch { /* the player control may already be open */ }
    }
    return started;
  }

  static play(doc) {
    let started = this.playLocal(doc);
    for (const frame of this._deep(doc, 'iframe')) {
      if (frame.closest?.('#learnflow-player-root')) continue;
      const src = frame.getAttribute?.('src') || frame.src || frame.getAttribute?.('data-src') || '';
      const isVideoFrame = !!this.canonicalUrl(src);
      const isLessonFrame = typeof ContentExtractor !== 'undefined' && (
        ContentExtractor.isActivityLessonUrl?.(src) ||
        /skills\.google|cloudskillsboost|qwiklabs/i.test(src)
      );
      if (!isVideoFrame && !isLessonFrame) continue;
      started = true;

      if (isVideoFrame) {
        const allow = frame.getAttribute?.('allow') || '';
        if (!/autoplay/i.test(allow)) frame.setAttribute('allow', allow ? `${allow}; autoplay` : 'autoplay');
        if (this.videoIdFromUrl(src)) {
          try {
            frame.contentWindow?.postMessage(JSON.stringify({ event: 'command', func: 'playVideo', args: '' }), '*');
          } catch {}
        }
      }
      try {
        frame.contentWindow?.postMessage({ type: 'LEARNFLOW_PLAY_VIDEO' }, '*');
        if (isVideoFrame) frame.contentWindow?.postMessage({ method: 'play' }, '*');
      } catch { /* cross-origin */ }
    }
    return started;
  }
}

if (typeof globalThis !== 'undefined') globalThis.LessonVideo = LessonVideo;
