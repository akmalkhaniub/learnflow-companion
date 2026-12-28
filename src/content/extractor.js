/**
 * ContentExtractor - Intelligent main-content isolation for O'Reilly,
 * Google Cloud Skills Boost (skills.google), YouTube, and generic web articles.
 *
 * Key upgrades:
 * - Strictly excludes sidebars, TOCs, drawers, navs, and high-link-density menus
 * - Readability prose-density fallback scorer (never reads the sidebar!)
 * - Extracts Figures (with captions & <img> references for Vision AI narration)
 * - Extracts Tables (structured for natural spoken narration)
 * - Extracts Code blocks (for Smart Code Whisperer)
 */
class ContentExtractor {
  static EXCLUDED_ANCESTORS = [
    'nav', 'aside', 'footer', 'body > header', 'header[role="banner"]', 'devsite-header', '.site-header',
    'script', 'style', 'noscript',
    '#learnflow-player-root',
    'ql-header', 'ql-toolbar', 'ql-sidenav', 'ql-contents-menu', 'ql-menu', 'ql-help', 'ql-feedback',
    'devsite-actions', 'devsite-feature-tooltip', 'devsite-bookmark', 'devsite-llm-tools',
    'devsite-toc', 'devsite-content-footer', 'devsite-feedback', 'devsite-page-rating',
    'devsite-book-nav', 'devsite-page-nav', 'devsite-banner',
    '.devsite-article-meta', '.devsite-content-footer', '.devsite-banner', '.nocontent', '[data-nosnippet]',
    'mat-sidenav', 'mat-drawer',
    '#help-menu', '#help-submenu', '#help-menu-button', '#app-nav',
    '.course-toc-cont', '.course-activity-header', '.course-navigation-buttons',
    '.page-header', '.body-header', '.application-footer',
    '[class*="help-widget" i]', '[class*="help-panel" i]', '[class*="help-center" i]',
    '[id*="help-widget" i]', '[aria-label="Help" i]', '[aria-label="Help options" i]',
    '[role="navigation"]', '[role="complementary"]', '[role="banner"]',
    '[role="search"]', '[role="dialog"]', '[role="menu"]', '[role="toolbar"]',
    '[class*="sidebar" i]', '[class*="table-of-contents" i]',
    '.toc', '[class^="toc-" i]', '[class*="-toc" i]', '[class*=" toc-" i]',
    '[class*="breadcrumb" i]',
    '[data-testid*="toc" i]', '[data-testid*="sidebar" i]', '[data-testid*="nav" i]',
    '.material-icons', '.material-icons-outlined', '.material-icons-round', '.material-icons-sharp', '.material-icons-two-tone',
    '[class*="material-symbols" i]', 'mat-icon', 'ql-icon', 'iron-icon',
    '[class*="feedback" i]', '[aria-label*="feedback" i]',
    '.sr-only', '.visually-hidden'
  ].join(', ');

  static getSiteType() {
    const host = window.location.hostname;
    if (host.includes('oreilly.com') || host.includes('learning.oreilly.com')) {
      return 'oreilly';
    }
    if (host.includes('skills.google') || host.includes('cloudskillsboost.google') || host.includes('qwiklabs.com')) {
      return 'google_skills';
    }
    if (host.includes('youtube.com')) {
      return 'youtube';
    }
    if (this.isActivityLessonUrl(window.location.href)) {
      return 'html_bundle';
    }
    return 'generic';
  }

  /**
   * Extract comprehensive page metadata, isolated main content root, and ordered reading chunks
   */
  static extract() {
    const siteType = this.getSiteType();

    switch (siteType) {
      case 'oreilly':
        return this._extractOReilly();
      case 'google_skills':
        return this._extractGoogleSkills();
      case 'html_bundle':
        return this._extractHtmlBundle();
      case 'youtube':
        return this._extractYouTube();
      default:
        return this._extractGeneric();
    }
  }

  static _extractOReilly() {
    // Prioritize O'Reilly's exact chapter content body containers (never the sidebar/TOC!)
    const contentSelectors = [
      '#sbo-rt-content',
      '.sbo-rt-content',
      '[data-testid="book-content"]',
      '[data-testid="reader-content"]',
      '#book-content',
      'section[data-type="chapter"]',
      'div[class*="ChapterContent"]',
      'div[class*="chapter-content"]',
      'div[class*="reader-content"]',
      '.annotator-wrapper',
      'article'
    ];

    let contentEl = null;
    for (const sel of contentSelectors) {
      const candidates = Array.from(document.querySelectorAll(sel));
      for (const el of candidates) {
        if (this._isValidMainContent(el)) {
          contentEl = el;
          break;
        }
      }
      if (contentEl) break;
    }

    // Fallback to Readability prose-density scorer (strictly avoids TOC/sidebar!)
    if (!contentEl) {
      contentEl = this._findBestMainContent();
    }

    // Cleanly parse Book Title and Chapter Title from O'Reilly page title ("Chapter | Book Title")
    let bookTitle = 'OReilly Book';
    let chapterTitle = 'Chapter';

    const titleParts = (document.title || '').split(/\s+\|\s+|\s+-\s+O'Reilly/i).map(s => s.trim()).filter(Boolean);
    if (titleParts.length >= 2) {
      chapterTitle = titleParts[0];
      bookTitle = titleParts[1];
    } else if (titleParts.length === 1) {
      bookTitle = titleParts[0];
    }

    // Prefer chapter heading INSIDE contentEl (never grab sidebar H1!)
    if (contentEl) {
      const innerHeading = this._querySelectorAllDeep(contentEl, 'h1, h2')[0];
      if (innerHeading && innerHeading.textContent.trim().length > 2) {
        chapterTitle = this._cleanText(innerHeading.textContent).trim();
      }
    }

    return {
      type: 'oreilly',
      title: `${chapterTitle} — ${bookTitle}`,
      category: 'OReilly',
      bookTitle,
      chapterTitle,
      url: window.location.href,
      contentEl: contentEl || document.body,
      chunks: this._extractChunks(contentEl)
    };
  }

  static _extractGoogleSkills() {
    const contentSelectors = [
      'ql-markdown',
      '.ql-markdown',
      'ql-lab-instructions',
      '.lab-content__inner',
      '.lab-content',
      '.lab-instructions',
      'div[data-testid="lab-instructions"]',
      'main.lab-step-content',
      '.step-content',
      '.course-content',
      '.lesson-content',
      'ql-lab-page article',
      'ql-lab-page main',
      'article',
      '[role="main"]',
      'main'
    ];

    let contentEl = null;
    let validContainers = [];
    for (const sel of contentSelectors) {
      const candidates = this._querySelectorAllDeep(document, sel);
      const valid = candidates.filter(el => this._isValidMainContent(el));
      if (valid.length > 0) {
        // Keep only top-level containers (avoid extracting a child inside an already-matched container)
        validContainers = valid.filter(el => !valid.some(other => other !== el && other.contains(el)));
        contentEl = validContainers[0];
        break;
      }
    }

    if (!contentEl) {
      contentEl = this._findBestMainContent();
      if (contentEl) validContainers = [contentEl];
    }

    let chunks = [];
    for (const container of validContainers) {
      chunks.push(...this._extractChunks(container));
    }

    // Fallback 1: check main / ql-lab-page / body if nothing substantial was extracted
    if (chunks.length <= 3) {
      const fallbackRoot = document.querySelector('main, [role="main"], ql-lab-page, ql-document, ql-course-document') || document.body;
      const fallbackChunks = this._extractChunks(fallbackRoot);
      if (fallbackChunks.length > chunks.length) {
        contentEl = fallbackRoot;
        chunks = fallbackChunks;
      }
    }

    // Fallback 2: gather from ALL accessible same-origin iframes (for multi-frame pages!)
    if (chunks.length <= 3) {
      const iframeRes = this._extractFromAccessibleIframes();
      if (iframeRes && iframeRes.chunks.length > 0) {
        contentEl = contentEl || iframeRes.contentEl;
        chunks.push(...iframeRes.chunks);
      }
    }

    // Fallback 3: universal visible text walker (for div-based / custom web component layouts)
    if (!chunks.length) {
      chunks = this._extractVisibleTextFallback(contentEl || document.body);
    }

    const innerHeading = contentEl ? this._querySelectorAllDeep(contentEl, 'h1, h2')[0] : null;
    const heading = innerHeading ? this._cleanText(innerHeading.textContent).trim() : '';
    const banner = this._pageBannerTitle(contentEl);
    let bookTitle = 'Google Skills';
    let chapterTitle = banner || heading || document.title;
    try {
      if (typeof CourseExtract !== 'undefined') {
        const outline = CourseExtract.collectFromDocument(document, window.location.href);
        const names = CourseExtract.namesForSave(window.location.href, heading, document.title, outline, banner);
        bookTitle = names.bookTitle;
        chapterTitle = names.chapterTitle;
      }
    } catch { /* keep the visible heading if the course list cannot be read */ }

    return {
      type: 'google_skills',
      title: chapterTitle,
      category: 'GoogleSkills',
      bookTitle,
      chapterTitle,
      url: window.location.href,
      contentEl: contentEl || document.body,
      chunks
    };
  }

  static _extractHtmlBundle() {
    const root = document.querySelector('#app') || document.body;
    let chunks = this._extractChunks(root);
    if (chunks.length < 4) {
      const fallback = this._extractVisibleTextFallback(root);
      if (fallback.length > chunks.length) chunks = fallback;
    }
    const title = this._cleanText(document.title || '').trim() || 'Lesson';
    return {
      type: 'html_bundle',
      title,
      category: 'GoogleSkills',
      bookTitle: 'Google Skills',
      chapterTitle: title,
      url: window.location.href,
      contentEl: root,
      chunks
    };
  }

  static _extractYouTube() {
    const videoTitleEl = document.querySelector('h1.ytd-watch-metadata, #title h1, h1.title');
    const channelEl = document.querySelector('#owner #channel-name, ytd-channel-name a');
    const title = videoTitleEl ? this._cleanText(videoTitleEl.textContent).trim() : document.title.replace(' - YouTube', '');
    const channel = channelEl ? this._cleanText(channelEl.textContent).trim() : 'YouTube Channel';

    return {
      type: 'youtube',
      title: `${title} (${channel})`,
      category: 'YouTube',
      bookTitle: channel,
      chapterTitle: title,
      url: window.location.href,
      contentEl: document.querySelector('#primary-inner') || document.body,
      chunks: []
    };
  }

  static _extractGeneric() {
    const contentSelectors = [
      'article.devsite-article',
      '.devsite-article-body',
      'article',
      '[role="main"]',
      'main',
      '.markdown-body',
      '.post-content',
      '.article-content',
      '.entry-content',
      '#content',
      '.content'
    ];

    let contentEl = null;
    let bestLen = 0;
    const consider = (el) => {
      if (!this._isValidMainContent(el)) return;
      const len = this.readableTextLength(el);
      // Prefer the longer article. When two containers hold the same lesson, keep the inner one.
      if (len > bestLen + 40) {
        bestLen = len;
        contentEl = el;
      } else if (contentEl && len >= bestLen - 40 && contentEl.contains(el) && !el.contains(contentEl)) {
        contentEl = el;
      }
    };
    for (const sel of contentSelectors) {
      this._querySelectorAllDeep(document, sel).forEach(consider);
    }
    this._collectContentCandidates().forEach(consider);

    if (!contentEl) {
      contentEl = this._findBestMainContent();
    }

    const innerHeading = contentEl ? this._querySelectorAllDeep(contentEl, 'h1, h2, h3')[0] : null;
    const title = innerHeading
      ? this._cleanText(this._rawElementText(innerHeading)).trim()
      : (this._cleanText(this._rawElementText(this._querySelectorAllDeep(document, 'h1')[0])).trim() || document.title);

    return {
      type: 'generic',
      title,
      category: 'WebArticles',
      bookTitle: window.location.hostname.replace(/^www\./, ''),
      chapterTitle: title,
      url: window.location.href,
      contentEl: contentEl || document.body,
      chunks: (() => {
        let c = this._extractChunks(contentEl);
        if (!c.length) c = this._extractVisibleTextFallback(contentEl || document.body);
        return c;
      })()
    };
  }

  /**
   * Navigation chrome, plus aria-hidden regions that are actually invisible.
   * Visible article text marked aria-hidden is kept: several docs sites do that.
   */
  static _pageBannerTitle(contentEl) {
    const selectors = [
      'h1.lab-title', '.lab-title', '.ql-lab-title', '.headline-5',
      'ql-lab-header h1', 'header h1', '[role="banner"] h1', 'h1'
    ];
    const seen = new Set();
    for (const sel of selectors) {
      for (const el of this._querySelectorAllDeep(document, sel)) {
        if (!el || seen.has(el)) continue;
        seen.add(el);
        if (contentEl && el !== contentEl && contentEl.contains(el)) continue;
        if (el.closest?.('nav, aside, footer, #learnflow-player-root')) continue;
        const text = this._cleanText(el.textContent || '').trim();
        if (!text) continue;
        if (typeof CourseExtract !== 'undefined' && CourseExtract.isWeakTitle(text)) continue;
        if (typeof CourseExtract === 'undefined' && text.length < 12) continue;
        return text;
      }
    }
    return '';
  }

  static _isInChrome(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    let node = el;
    const seen = new Set();
    while (node && node.nodeType === Node.ELEMENT_NODE && !seen.has(node)) {
      seen.add(node);
      try {
        if (node.matches(this.EXCLUDED_ANCESTORS)) return true;
      } catch {
        return false;
      }
      if (node.parentElement) {
        node = node.parentElement;
        continue;
      }
      const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      node = root && root.host ? root.host : null;
    }
    const hidden = typeof el.closest === 'function' ? el.closest('[aria-hidden="true"]') : null;
    if (!hidden) return false;
    try {
      const view = hidden.ownerDocument?.defaultView || window;
      const style = view.getComputedStyle(hidden);
      if (style.display === 'none' || style.visibility === 'hidden') return true;
      const rect = hidden.getBoundingClientRect();
      if (rect.width < 2 && rect.height < 2) return true;
    } catch {
      return true;
    }
    return false;
  }

  /**
   * Controls that move around the course: next, previous, outlines, progress, and download.
   * A sentence inside the lesson is kept.
   */
  static isHelpSurface(href, title, text) {
    const url = String(href || '').toLowerCase();
    const heading = String(title || '').toLowerCase();
    if (/support\.google\.|feedback\.google|tools\/feedback|productforums|helpcenter|reportingwidget\.google|\/inapp\/|\/help(?:\/|$|\?)/.test(url)) return true;
    if (/^help\b|help center|help options|how can we help|support center/.test(heading)) return true;
    const sample = String(text || '').slice(0, 700).toLowerCase();
    return /how can we help|search help|help center|browse help|popular articles/.test(sample);
  }

  /**
   * Google Skills HTML lessons render inside ql-iframe.html-bundle-iframe.
   * The readable lesson is that cloud-training document, not the course shell.
   */
  static isActivityLessonUrl(href) {
    const url = String(href || '');
    return /storage\.googleapis\.com/i.test(url) && /cloud-training|cls-html5/i.test(url);
  }

  static sameFrameDocument(frameHref, activitySrc) {
    try {
      const frame = new URL(frameHref);
      const activity = new URL(activitySrc, frame.origin);
      return frame.origin === activity.origin && decodeURIComponent(frame.pathname) === decodeURIComponent(activity.pathname);
    } catch {
      return false;
    }
  }

  static activityFrameTarget() {
    const hosts = this._querySelectorAllDeep(
      document,
      'ql-iframe.html-bundle-iframe, .course-activity-content ql-iframe, .course-activity-content iframe, ql-iframe[src*="cloud-training"], iframe[src*="cloud-training"], iframe[src*="cls-html5"]'
    );
    for (const el of hosts) {
      const src = el.getAttribute?.('src') || el.src || '';
      if (!this.isActivityLessonUrl(src)) continue;
      return { src, title: el.getAttribute?.('title') || '' };
    }
    return null;
  }

  static chunksFromPlainText(text) {
    const chunks = [];
    const seen = new Set();
    for (const line of String(text || '').split(/\n+/)) {
      const clean = this._cleanText(line).trim();
      if (clean.length < 2 || this._isNavigationUtterance(clean)) continue;
      const pieces = clean.split(/(?<=[.!?])\s+/);
      for (const piece of (pieces.length ? pieces : [clean])) {
        const spoken = piece.trim();
        if (spoken.length < 2 || this._isNavigationUtterance(spoken) || seen.has(spoken)) continue;
        seen.add(spoken);
        chunks.push({ type: 'text', text: spoken, element: null, headingLevel: 0 });
      }
    }
    return chunks;
  }

  static _isNavigationUtterance(text) {
    const spoken = (text || '').replace(/\s+/g, ' ').trim();
    if (spoken.length < 2) return true;
    if (spoken.length > 110) return false;
    if (/^(step|activity|task|page)\s+\d+\s*[:.\-–—]\s+\S.{6,}/i.test(spoken)) return false;
    if (/[.!?]/.test(spoken) && spoken.length > 56) return false;
    const compact = spoken
      .replace(/[|•·]/g, ' ')
      .replace(/[.!?:]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (/^(next|previous|prev|back|continue|close|menu|home|contents|table of contents|download( document)?|mark as complete|completed|incomplete|skip( to (main )?content)?|open menu|close menu|show more|show less|expand all|collapse all|copy( link| code)?|copied( to clipboard)?|share|print|feedback|send feedback|give feedback|report a (problem|bug|issue)|was this helpful|rate this (lesson|course|lab|page|activity)|help center|contact support|get help|sign in|log in|log out|logout|back to course|back to (the )?lab|view course|course outline|lab outline|overview|dismiss|got it|open in new tab|play video|mute|unmute|fullscreen)$/i.test(compact)) return true;
    if (/^(send|give)\s+feedback\b/i.test(compact)) return true;
    if (/^(update to the new version|new version available|switch to (the )?new version)\b/i.test(compact)) return true;
    if (/^(click|select|tap|press)\s+(each|the|an|any|on)?\s*(arrow|arrows|card|cards|tab|tabs|item|items|box|boxes|button|buttons|heading|headings|tile|tiles|icon|icons|here)\b.*\b(reveal|expand|view|see|flip|open|learn|show)\b/i.test(compact)) return true;
    if (/^(previous|next)(\s+(page|activity|step|lab|chapter|section|lesson))?$/i.test(compact)) return true;
    if (/^(activity|step|page|section|lesson)\s+\d+(\s+of\s+\d+)?$/i.test(compact)) return true;
    if (/^\d{1,3}\s*%(\s+complete)?$/i.test(compact)) return true;
    if (/^\d+\s*(\/|of)\s*\d+$/i.test(compact)) return true;
    if (/^\d+\s*(min|mins|minutes|hr|hrs|hours)$/i.test(compact)) return true;
    const token = /^(next|previous|prev|back|continue|menu|home|download|document|complete|completed|skip|copy|share|close|outline|contents|page|activity|lab|course|step|section|lesson|feedback|send|to|the|of|as|mark|and|a)$/i;
    const words = compact.split(' ');
    return words.length > 0 && words.length <= 5 && words.every(word => token.test(word.replace(/[^a-z0-9%]/gi, '')));
  }

  static _isNavigationBlock(el) {
    if (!el?.closest) return false;
    const selector = [
      '[class*="pagination" i]', '[class*="pager" i]', '[aria-label*="pagination" i]',
      '[class*="prev-next" i]', '[class*="prevnext" i]', '[class*="next-prev" i]',
      '[class*="course-outline" i]', '[class*="activity-outline" i]', '[class*="activity-list" i]',
      '[class*="course-nav" i]', '[class*="lab-nav" i]', '[class*="step-nav" i]',
      '[class*="progress-bar" i]', '[class*="course-progress" i]', '[class*="completion-status" i]',
      '[role="tablist"]',
      'ql-course-outline', 'ql-activity-outline', 'ql-progress', 'ql-lab-nav', 'ql-footer', 'ql-header'
    ].join(', ');
    try { return el.matches(selector) || !!el.closest(selector); }
    catch { return false; }
  }

  static _isLinkMenu(el) {
    const list = el?.matches?.('ul, ol') ? el : el?.closest?.('ul, ol');
    if (!list) return false;
    const items = Array.from(list.children || []).filter(child => child.tagName === 'LI');
    if (items.length < 3) return false;
    const activityLink = (anchor) => /\/(course_templates|focuses|documents|activities|labs)\//.test(anchor?.getAttribute?.('href') || '');
    let linkOnly = 0;
    let activityLinks = 0;
    for (const item of items) {
      const text = (item.textContent || '').replace(/\s+/g, ' ').trim();
      const anchor = item.querySelector?.('a[href]');
      if (anchor && activityLink(anchor)) activityLinks += 1;
      const linkText = (anchor?.textContent || '').replace(/\s+/g, ' ').trim();
      if (anchor && linkText && linkText.length >= text.length * 0.85 && !/[.!?].{12,}/.test(text)) linkOnly += 1;
    }
    if (activityLinks >= 3 && activityLinks >= items.length * 0.6) return true;
    return items.length >= 6 && linkOnly >= items.length * 0.8;
  }

  /**
   * Text length including open and closed shadow roots. innerText stops at the shadow boundary.
   */
  static readableTextLength(root) {
    let length = 0;
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        if (node.parentElement && this._isInChrome(node.parentElement)) return;
        length += (node.textContent || '').trim().length;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
      if (node.nodeType === Node.ELEMENT_NODE && this._isInChrome(node)) return;
      const shadow = node.nodeType === Node.ELEMENT_NODE ? this._shadowRoot(node) : null;
      if (shadow) walk(shadow);
      for (const child of node.childNodes) walk(child);
    };
    walk(root);
    return length;
  }

  /**
   * Verify an element is visible, has substantial prose, and is NOT a sidebar/nav/TOC
   */
  static _isValidMainContent(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    if (el.id === 'learnflow-player-root') return false;
    if (this._isInChrome(el)) return false;

    const rect = el.getBoundingClientRect();
    if (rect.width < 200 || rect.height < 60) return false;

    const paragraphs = this._querySelectorAllDeep(el, 'p');
    const textLen = this.readableTextLength(el);
    if (textLen < 80) return false;

    // Check link density: TOCs and sidebars are mostly <a> links!
    const linkDensity = this._getLinkDensity(el);
    if (linkDensity > 0.5 && paragraphs.length < 3) return false;

    return true;
  }

  /**
   * Readability-style prose density scorer to locate the real main reading area
   * while strictly ignoring TOCs, sidebars, drawers, and navigation chrome.
   */
  static _findBestMainContent() {
    const candidates = Array.from(this._collectContentCandidates());
    let bestEl = null;
    let bestScore = 0;

    for (const el of candidates) {
      if (el === document.body || el.id === 'learnflow-player-root') continue;
      if (this._isInChrome(el)) continue;

      const rect = el.getBoundingClientRect();
      // Main reading column must be reasonably wide and visible
      if (rect.width < 320 || rect.height < 150) continue;

      const paragraphs = this._querySelectorAllDeep(el, 'p');
      if (paragraphs.length < 2) continue;

      let pTextLen = 0;
      for (const p of paragraphs) {
        if (this._isInChrome(p)) continue;
        pTextLen += (p.textContent || '').trim().length;
      }

      if (pTextLen < 200) continue;

      const linkDensity = this._getLinkDensity(el);
      if (linkDensity > 0.45) continue; // Skip TOCs and link lists

      // Score favors rich paragraph prose with low link density and tight container wrapping.
      // readableTextLength includes open and closed shadow roots, unlike textContent.
      const totalLen = Math.max(1, this.readableTextLength(el));
      const proseRatio = pTextLen / totalLen;
      const score = pTextLen * (1 - linkDensity) * (0.5 + proseRatio);

      // Slightly prefer narrower/more specific container if scores are nearly tied
      if (score > bestScore) {
        bestScore = score;
        bestEl = el;
      }
    }

    return bestEl || document.querySelector('main, article') || document.body;
  }

  static _shadowRoot(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return null;
    if (node.shadowRoot) return node.shadowRoot;
    try {
      return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(node) || null;
    } catch {
      return null;
    }
  }

  static _collectContentCandidates() {
    const nodes = new Set(document.querySelectorAll('main, article, section, div'));
    const visit = (root) => {
      if (!root?.querySelectorAll) return;
      let elements = [];
      try { elements = root.querySelectorAll('*'); } catch { return; }
      for (const el of elements) {
        const shadow = this._shadowRoot(el);
        if (!shadow) continue;
        nodes.add(el);
        visit(shadow);
      }
    };
    visit(document.body || document.documentElement);
    return nodes;
  }

  static _getLinkDensity(el) {
    const totalLen = Math.max((el.textContent || '').trim().length, this.readableTextLength(el));
    if (totalLen === 0) return 1;
    let linkLen = 0;
    this._querySelectorAllDeep(el, 'a').forEach(a => {
      linkLen += (a.textContent || '').trim().length;
    });
    return linkLen / totalLen;
  }

  static _cleanText(text) {
    return (text || '')
      .replace(/[\u00AD\u200B\u200C\u200D\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ')
      .replace(/\b(?:touch_app|keyboard_arrow_(?:down|up|left|right)|expand_(?:more|less)|chevron_(?:right|left)|arrow_drop_(?:down|up)|content_copy|open_in_new|info_outline|help_outline|check_circle_outline|play_circle_outline)\b/g, ' ')
      .replace(/\s+/g, ' ');
  }

  /**
   * Query elements across both light DOM and open Shadow DOM (used by skills.google Lit/Polymer components)
   */
  static _querySelectorAllDeep(root, selector) {
    const results = [];
    if (!root) return results;

    const walk = (node) => {
      if (!node || !node.querySelectorAll) return;
      try {
        results.push(...node.querySelectorAll(selector));
      } catch {
        // ignore invalid selector
      }
      // The root can be the shadow host itself. querySelectorAll does not enter its shadow.
      if (node.nodeType === Node.ELEMENT_NODE) {
        const ownShadow = ContentExtractor._shadowRoot(node);
        if (ownShadow) walk(ownShadow);
      }
      const all = node.querySelectorAll('*');
      for (const el of all) {
        const shadow = ContentExtractor._shadowRoot(el);
        if (shadow) walk(shadow);
      }
    };

    walk(root);
    return results;
  }

  /**
   * Check ALL same-origin iframes (including inside Shadow DOM) for embedded document content
   */
  static _extractFromAccessibleIframes() {
    const iframes = this._querySelectorAllDeep(document, 'iframe');
    const allChunks = [];
    let firstBody = null;
    for (const frame of iframes) {
      try {
        const doc = frame.contentDocument;
        if (!doc || !doc.body) continue;
        let chunks = this._extractChunks(doc.body);
        if (!chunks.length) {
          chunks = this._extractVisibleTextFallback(doc.body);
        }
        if (chunks.length > 0) {
          if (!firstBody) firstBody = doc.body;
          allChunks.push(...chunks.map(chunk => ({ ...chunk, frameWindow: frame.contentWindow })));
        }
      } catch {
        // Cross-origin iframe; handled via postMessage bridge in content_main.js
      }
    }
    return allChunks.length > 0 ? { contentEl: firstBody, chunks: allChunks } : null;
  }

  /**
   * Universal fallback: walks visible text nodes (including open Shadow DOM)
   * when a page uses <div>/<span>/custom elements instead of <p> tags.
   */
  static _extractVisibleTextFallback(rootEl) {
    if (!rootEl) return [];
    const chunks = [];
    const seenBlocks = new Set();

    const collectTextNodes = (node) => {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const parent = node.parentElement;
        if (!parent) return;
        if (this._isInChrome(parent)) return;
        const style = window.getComputedStyle(parent);
        if (style.display === 'none' || style.visibility === 'hidden') return;

        const blockEl = parent.closest('div, section, article, main, p, li, td') || parent;
        if (seenBlocks.has(blockEl)) return;

        const text = this._cleanText(blockEl.innerText || blockEl.textContent || '').trim();
        if (text.length < 25) return;
        // Skip pure link/menu blocks
        if (this._getLinkDensity(blockEl) > 0.6) return;

        seenBlocks.add(blockEl);
        const sentences = text.match(/[^.!?]+[.!?]+(?:\s+|$)|[^.!?]+$/g) || [text];
        sentences.forEach(s => {
          const clean = s.trim();
          if (clean.length > 3 && !this._isNavigationUtterance(clean)) {
            chunks.push({ type: 'text', text: clean, element: blockEl });
          }
        });
        return;
      }

      const shadow = node.nodeType === Node.ELEMENT_NODE ? this._shadowRoot(node) : null;
      if (shadow) collectTextNodes(shadow);
      for (const child of node.childNodes) {
        collectTextNodes(child);
      }
    };

    collectTextNodes(rootEl);
    return chunks;
  }

  /**
   * Breaks main content into an ordered reading queue containing:
   * - text sentences (with DOM element for karaoke highlighting)
   * - figures / images (with caption & imgEl for Vision narration)
   * - tables (structured spoken rows)
   * - code blocks (for Smart Code Whisperer)
   */
  static _extractChunks(rootEl) {
    if (!rootEl) return [];

    const chunks = [];
    const visitedNodes = new Set();

    // Query in strict DOM document order (piercing open Shadow DOMs for skills.google)
    const elements = this._querySelectorAllDeep(
      rootEl,
      'h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, figure, img, table, summary, dt, dd, ql-infobox, .fr-view, [class*="callout" i]'
    );

    elements.forEach(el => {
      // Skip if inside an excluded navigation/sidebar/TOC/widget container
      if (this._isInChrome(el) || this._isNavigationBlock(el) || this._isLinkMenu(el)) return;

      if (this._isHiddenFromReading(el)) return;

      // Skip if already consumed by a parent block (table, pre, figure)
      let ancestor = el.parentElement;
      while (ancestor && ancestor !== rootEl) {
        if (visitedNodes.has(ancestor)) return;
        ancestor = ancestor.parentElement;
      }

      const tag = el.tagName.toLowerCase();

      // 1. CODE BLOCK
      if (tag === 'pre') {
        visitedNodes.add(el);
        const codeText = this._cleanText(el.textContent).trim();
        if (codeText.length > 5) {
          const codeChild = el.querySelector('code');
          const cls = (el.className || '') + ' ' + (codeChild?.className || '');
          const lang = cls.match(/lang(?:uage)?-([a-zA-Z0-9+#_-]+)/)?.[1] || '';
          chunks.push({
            type: 'code',
            text: codeText,
            lang,
            element: el,
            spokenText: null
          });
        }
        return;
      }

      // 2. TABLE
      if (tag === 'table') {
        visitedNodes.add(el);
        const parsed = this._parseTableForSpeech(el);
        for (const text of parsed.spokenParts) {
          chunks.push({
            type: 'table',
            text,
            rawTableText: parsed.rawTableText,
            element: el,
            spokenText: null
          });
        }
        return;
      }

      // 3. FIGURE / IMAGE
      if (tag === 'figure' || tag === 'img') {
        const imgEl = tag === 'img' ? el : el.querySelector('img');
        if (!imgEl) return;

        // Ignore tiny decorative icons / spacers
        const rect = imgEl.getBoundingClientRect();
        const natW = imgEl.naturalWidth || rect.width;
        const natH = imgEl.naturalHeight || rect.height;
        if (natW < 80 && natH < 80) return;

        visitedNodes.add(el);
        if (imgEl !== el) visitedNodes.add(imgEl);

        let caption = '';
        if (tag === 'figure') {
          const figcap = el.querySelector('figcaption');
          if (figcap) caption = this._cleanText(figcap.textContent).trim();
        }
        const alt = this._cleanText(imgEl.getAttribute('alt') || '').trim();

        // Check if next sibling is a Figure caption heading/paragraph (common on O'Reilly!)
        const nextSib = el.nextElementSibling;
        if (!caption && nextSib && /^figure\s+\d/i.test((nextSib.textContent || '').trim())) {
          caption = this._cleanText(nextSib.textContent).trim();
        }

        const label = caption || (alt && alt.toLowerCase() !== 'illustration' ? alt : 'Diagram');

        chunks.push({
          type: 'figure',
          caption: label,
          alt,
          imgEl,
          text: `Figure: ${label}`,
          element: el,
          spokenText: null
        });
        return;
      }

      // 4. LIST ITEM (Skip pure navigation/TOC links)
      if (tag === 'li') {
        const text = this._cleanText(el.textContent).trim();
        if (!text || text.length < 3) return;
        // Skip if LI is just a single navigation link with no descriptive sentence
        const links = el.querySelectorAll('a');
        if (links.length === 1 && links[0].textContent.trim().length >= text.length * 0.9 && text.length < 80) {
          // Allow chapter outline bullet lists, skip TOC/menu links that have hrefs to other chapters
          const href = links[0].getAttribute('href') || '';
          if (href && !href.startsWith('#')) return;
        }
      }

      // 5. NORMAL PROSE / HEADING / CALLOUT / LEAF RICH-TEXT BLOCK
      // Avoid double-reading or swallowing child blocks if a container holds nested block elements
      const isContainerTag = tag === 'li' || tag === 'blockquote' || tag === 'dd' || tag === 'ql-infobox' ||
        el.classList?.contains('fr-view') || /callout/i.test(el.className || '');
      if (isContainerTag && el.querySelector('p, h1, h2, h3, h4, h5, h6, li, pre, table, blockquote, .fr-view')) {
        return;
      }

      const isHeading = /^h[1-6]$/.test(tag);
      visitedNodes.add(el);

      const rawText = this._rawElementText(el);
      const text = this._cleanText(rawText).trim();
      if (!text || text.length < 3) return;

      // Prevent reading duplicate headings twice (e.g. header + markdown body or slotted duplicates)
      if (isHeading) {
        const norm = text.toLowerCase();
        const recentDup = chunks.slice(-3).some(c => c.text.toLowerCase() === norm);
        if (recentDup) return;
      }

      // Keep exact DOM offsets so repeated sentences and inline markup highlight correctly.
      // Replace source HTML line breaks with equal-length spaces so Intl.Segmenter doesn't
      // chop hard-wrapped paragraphs (e.g. Google Cloud Docs) mid-sentence.
      const segText = rawText.replace(/\r?\n/g, m => ' '.repeat(m.length));
      const sentences = typeof Intl.Segmenter === 'function'
        ? Array.from(new Intl.Segmenter(document.documentElement.lang || 'en', { granularity: 'sentence' }).segment(segText))
        : Array.from(segText.matchAll(/[^.!?]+(?:[.!?]+(?:["”’']+)?(?=\s|$)|$)/g), match => ({ segment: match[0], index: match.index }));
      for (const sentence of sentences) {
        const leading = sentence.segment.length - sentence.segment.trimStart().length;
        const trimmed = sentence.segment.trim();
        const spoken = this._cleanText(trimmed).trim();
        if (!spoken || this._isNavigationUtterance(spoken)) continue;
        chunks.push({
          type: 'text',
          text: spoken,
          element: el,
          headingLevel: isHeading ? parseInt(tag[1], 10) : 0,
          isListItem: tag === 'li',
          textStart: sentence.index + leading,
          textEnd: sentence.index + leading + trimmed.length
        });
      }
    });

    return this._orderReadingChunks(rootEl, chunks);
  }

  /**
   * Speech used to keep only p/li/heading hits. Lesson text in divs, custom elements,
   * and the introduction of a nested list was saved in the note and then never spoken.
   * Walk the same tree as the note and insert that text where it appears on the page.
   */
  static _orderReadingChunks(rootEl, chunks) {
    const grouped = new Map();
    const loose = [];
    for (const chunk of chunks || []) {
      if (chunk?.element?.nodeType === Node.ELEMENT_NODE) {
        if (!grouped.has(chunk.element)) grouped.set(chunk.element, []);
        grouped.get(chunk.element).push(chunk);
      } else loose.push(chunk);
    }
    const ordered = [];
    const seen = new Set();

    const pushProse = (element, raw, baseOffset) => {
      const segRaw = String(raw || '').replace(/\r?\n/g, m => ' '.repeat(m.length));
      const pieces = typeof Intl.Segmenter === 'function'
        ? Array.from(new Intl.Segmenter(element.ownerDocument?.documentElement?.lang || 'en', { granularity: 'sentence' }).segment(segRaw))
        : Array.from(segRaw.matchAll(/[^.!?]+(?:[.!?]+(?:["”’']+)?(?=\s|$)|$)/g), match => ({ segment: match[0], index: match.index }));
      for (const sentence of pieces) {
        const leading = sentence.segment.length - sentence.segment.trimStart().length;
        const trimmed = sentence.segment.trim();
        const spoken = this._cleanText(trimmed).trim();
        if (spoken.length < 2 || this._isNavigationUtterance(spoken)) continue;
        ordered.push({
          type: 'text',
          text: spoken,
          element,
          headingLevel: 0,
          textStart: baseOffset + sentence.index + leading,
          textEnd: baseOffset + sentence.index + leading + trimmed.length
        });
      }
    };

    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
        for (const child of node.childNodes) walk(child);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (this._skipReadingNode(node)) return;
      const known = grouped.get(node);
      if (known) {
        if (!seen.has(node)) {
          seen.add(node);
          ordered.push(...known);
        }
        return;
      }

      const tag = node.tagName.toLowerCase();
      if (tag === 'code') {
        const rawCode = node.textContent || '';
        const block = rawCode.includes('\n') || rawCode.trim().length > 80;
        if (block) {
          const cls = `${node.className || ''} ${node.parentElement?.className || ''}`;
          ordered.push({
            type: 'code',
            text: rawCode.replace(/[\u00AD\u200B\uFEFF]/g, '').replace(/\r\n/g, '\n').trim(),
            lang: cls.match(/lang(?:uage)?-([a-zA-Z0-9+#_-]+)/)?.[1] || '',
            element: node,
            spokenText: null
          });
          return;
        }
      }

      const shadow = this._shadowRoot(node);
      const source = shadow && this._shadowHasRenderable(shadow) ? shadow : node;
      let direct = '';
      let directStart = 0;
      let offset = 0;
      const flush = () => {
        if (this._cleanText(direct).trim().length >= 2) pushProse(node, direct, directStart);
        direct = '';
      };
      const isInlineTextEl = (el) => {
        if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
        if (grouped.has(el) || this._skipReadingNode(el)) return false;
        const t = el.tagName.toLowerCase();
        if (!['strong', 'b', 'em', 'i', 'span', 'a', 'code', 'mark', 'abbr', 'sub', 'sup', 'u', 'small', 'kbd', 'cite', 'q'].includes(t)) {
          return false;
        }
        if (t === 'code') {
          const rawCode = el.textContent || '';
          if (rawCode.includes('\n') || rawCode.trim().length > 80) return false;
        }
        const sh = this._shadowRoot(el);
        if (sh && this._shadowHasRenderable(sh)) return false;
        if (el.querySelector('p, div, ul, ol, li, h1, h2, h3, h4, h5, h6, pre, table, blockquote, figure, img, section, article, details, summary, dl, dt, dd')) {
          return false;
        }
        return true;
      };
      for (const child of source.childNodes) {
        if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'SLOT') {
          flush();
          const assigned = typeof child.assignedNodes === 'function' ? child.assignedNodes({ flatten: true }) : [];
          const slotKids = assigned.length ? assigned : Array.from(child.childNodes);
          for (const slotChild of slotKids) {
            if (slotChild.nodeType === Node.TEXT_NODE || slotChild.nodeType === Node.CDATA_SECTION_NODE || isInlineTextEl(slotChild)) {
              if (!direct) directStart = offset;
              direct += slotChild.textContent || '';
              offset += (slotChild.textContent || '').length;
            } else {
              flush();
              const before = offset;
              walk(slotChild);
              offset = before + (slotChild.textContent || '').length;
            }
          }
          continue;
        }
        if (child.nodeType === Node.TEXT_NODE || child.nodeType === Node.CDATA_SECTION_NODE || isInlineTextEl(child)) {
          if (!direct) directStart = offset;
          direct += child.textContent || '';
          offset += (child.textContent || '').length;
          continue;
        }
        flush();
        const before = offset;
        walk(child);
        offset = before + (child.textContent || '').length;
      }
      flush();
    };

    try { walk(rootEl); }
    catch { return chunks; }
    for (const [element, list] of grouped) {
      if (!seen.has(element)) ordered.push(...list);
    }
    ordered.push(...loose);
    return ordered.filter(chunk => chunk.type !== 'text' || !this._isNavigationUtterance(chunk.text));
  }

  static _rawElementText(el) {
    if (!el) return '';
    // Fast path: if no excluded chrome/tooltip child lives inside el, return raw textContent
    // verbatim so character offsets match DOM text nodes 1-to-1 for word highlighting.
    const hasExcludedChild = typeof el.querySelector === 'function' && !!el.querySelector(
      'devsite-actions, devsite-feature-tooltip, devsite-bookmark, devsite-llm-tools, .nocontent, [data-nosnippet], .material-icons, [class*="material-symbols" i], mat-icon, ql-icon, .sr-only, .visually-hidden'
    );
    if (!hasExcludedChild) return el.textContent || '';
    // Replace excluded child characters with equal-length spaces so DOM offsets stay aligned!
    let out = '';
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) {
        out += node.textContent || '';
        return;
      }
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (node !== el && this._isInChrome(node)) {
          out += ' '.repeat((node.textContent || '').length);
          return;
        }
        for (const child of node.childNodes) walk(child);
      }
    };
    walk(el);
    return out;
  }

  static _skipReadingNode(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return true;
    if (el.id === 'learnflow-player-root') return true;
    const tag = el.tagName.toLowerCase();
    if (['script', 'style', 'noscript', 'nav', 'footer', 'aside', 'iframe', 'button', 'input', 'select', 'textarea', 'svg', 'canvas', 'video', 'audio', 'template', 'mat-icon', 'ql-icon', 'iron-icon'].includes(tag)) return true;
    return this._isInChrome(el) || this._isNavigationBlock(el) || this._isLinkMenu(el) || this._isHiddenFromReading(el);
  }

  static _isHiddenFromReading(el) {
    let style;
    try { style = (el.ownerDocument?.defaultView || window).getComputedStyle(el); }
    catch { return false; }
    return style.display === 'none' || style.visibility === 'hidden';
  }

  static _shadowHasRenderable(shadow) {
    try {
      if (shadow.querySelector('slot, img, picture, video, svg, canvas, table, pre, p, li, h1, h2, h3')) return true;
    } catch { /* ignore */ }
    for (const el of shadow.querySelectorAll('*')) {
      const tag = el.tagName;
      if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'LINK' || tag === 'SLOT') continue;
      return true;
    }
    return false;
  }

  /**
   * Build clean spoken text and raw markdown summary for HTML tables
   */
  static _parseTableForSpeech(tableEl) {
    const rows = Array.from(tableEl.querySelectorAll('tr'));
    if (!rows.length) return { spokenFallback: '', rawTableText: '' };

    const matrix = rows.map(r =>
      Array.from(r.querySelectorAll('th, td')).map(c => this._cleanText(c.textContent).trim())
    ).filter(r => r.some(cell => cell.length > 0));

    if (!matrix.length) return { spokenFallback: '', rawTableText: '' };

    const headers = matrix[0];
    const body = matrix.slice(1);
    const spokenParts = [];
    const describe = (row) => row.map((val, colIdx) => {
      if (!val) return '';
      if (colIdx === 0 && row.length > 1) return val;
      const h = headers[colIdx] || `Column ${colIdx + 1}`;
      return `${h}: ${val}`;
    }).filter(Boolean).join('. ');

    if (!body.length) {
      const headerLine = headers.filter(Boolean).join(', ');
      if (headerLine) spokenParts.push(`Table. ${headerLine}`);
    } else {
      body.forEach((row, idx) => {
        const rowDesc = describe(row);
        if (!rowDesc) return;
        spokenParts.push(idx === 0 ? `Table. ${rowDesc}.` : `${rowDesc}.`);
      });
    }

    const rawTableText = matrix.map(r => r.join(' | ')).join('\n');
    return {
      spokenParts,
      spokenFallback: spokenParts.join(' '),
      rawTableText
    };
  }
}

if (typeof window !== 'undefined') {
  window.ContentExtractor = ContentExtractor;
}
