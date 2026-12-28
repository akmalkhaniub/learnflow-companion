/**
 * Names and ordered page lists for a Google Skills course.
 * A course page is often a README inside the lesson, so the saved file
 * uses the activity title from the course list instead of readme.md.
 */
class CourseExtract {
  static STORAGE_KEY = 'learnflow_course_extract';
  static MAX_PAGES = 30;

  static isGeneric(title) {
    const cleaned = (title || '').trim().replace(/\.md$/i, '').replace(/\s+/g, ' ');
    if (cleaned.length < 2) return true;
    return /^(read\s*me|readme|untitled|document|note|google skills|google cloud skills boost|cloud skills boost|qwiklabs)$/i.test(cleaned);
  }

  /** Section labels, lab ids, and URL leftovers are not a file name. */
  static isWeakTitle(title) {
    const cleaned = (title || '').trim().replace(/\.md$/i, '').replace(/\s+/g, ' ');
    if (this.isGeneric(cleaned)) return true;
    if (/^(overview|introduction|intro|objectives|prerequisites|prerequisite|summary|congratulations|lab information|setup and requirements|contents|table of contents)$/i.test(cleaned)) return true;
    if (/^(update to the new version|new version available|switch to (the )?new version|send feedback|give feedback|click each arrow to reveal content|skip to (main )?content|loading\.{0,3})$/i.test(cleaned)) return true;
    if (/^(task|step)\s+\d+\b/i.test(cleaned)) return true;
    if (/^activity\s+\d+\s+of\s+\d+$/i.test(cleaned)) return true;
    if (/^[A-Z]{2,12}\d{2,6}$/.test(cleaned)) return true;
    if (/^(focuses|documents|labs|videos|activities)\s+\d+$/i.test(cleaned)) return true;
    return false;
  }

  static bestTitle(candidates, courseTitle = '') {
    const course = (courseTitle || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const cleaned = (candidates || [])
      .map(item => (item || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const strong = cleaned.filter(item => !this.isWeakTitle(item));
    const specific = course ? strong.filter(item => item.toLowerCase() !== course) : strong;
    return specific[0] || strong[0] || '';
  }

  static canonical(url) {
    const parsed = new URL(url, 'https://www.skills.google');
    return parsed.origin + parsed.pathname.replace(/\/$/, '');
  }

  static sameActivity(a, b) {
    try { return this.canonical(a) === this.canonical(b); }
    catch { return false; }
  }

  static courseScope(url) {
    try {
      const path = new URL(url, 'https://www.skills.google').pathname;
      return path.match(/\/course_templates\/\d+/)?.[0]
        || path.match(/\/paths\/\d+/)?.[0]
        || '';
    } catch { return ''; }
  }

  static isCourseRoot(url) {
    try {
      const path = new URL(url, 'https://www.skills.google').pathname.replace(/\/$/, '');
      return /^\/course_templates\/\d+$/.test(path) || /^\/paths\/\d+$/.test(path);
    } catch { return false; }
  }

  static activityPath(pathname) {
    return /\/course_templates\/\d+\/(?:documents|labs|videos|activities|focuses)\/\d+(?:\/|$)/.test(pathname)
      || /\/paths\/\d+\/(?:activities|documents|labs|videos)\/\d+(?:\/|$)/.test(pathname)
      || /\/focuses\/\d+(?:\/|$)/.test(pathname)
      || /\/documents\/\d+(?:\/|$)/.test(pathname);
  }

  static titleFromUrl(url) {
    try {
      const parts = new URL(url, 'https://www.skills.google').pathname.split('/').filter(Boolean);
      const last = parts[parts.length - 1] || 'page';
      const prev = (parts[parts.length - 2] || '').replace(/[_-]+/g, ' ');
      if (/^\d+$/.test(last)) return `${prev} ${last}`.trim();
      return decodeURIComponent(last).replace(/[-_]+/g, ' ');
    } catch { return 'Page'; }
  }

  static plainTitle(title, url) {
    let name = (title || '').replace(/\s+/g, ' ').trim();
    if (!name || this.isWeakTitle(name)) name = this.titleFromUrl(url);
    if (!name || this.isGeneric(name)) name = 'Page';
    return name;
  }

  static pageFileTitle(index, title, url) {
    const n = String((index || 0) + 1).padStart(2, '0');
    return `${n} ${this.plainTitle(title, url)}`.replace(/\s+/g, ' ').trim();
  }

  static parsePageTitle(documentTitle) {
    const parts = (documentTitle || '').split(/\s*\|\s*/).map(part => part.trim()).filter(Boolean);
    const meaningful = parts.filter(part => !/google skills|cloud skills boost|qwiklabs/i.test(part));
    const strong = meaningful.filter(part => !this.isWeakTitle(part));
    const activityTitle = strong[0] || '';
    let courseTitle = '';
    if (strong.length >= 2) {
      const last = strong[strong.length - 1];
      if (last !== activityTitle) courseTitle = last;
    }
    return { activityTitle, courseTitle };
  }

  static pagesFromHere(pages, pageUrl) {
    const index = (pages || []).findIndex(page => this.sameActivity(page.url, pageUrl));
    if (index <= 0) return pages || [];
    return pages.slice(index);
  }

  static keepActivity(pageUrl, activityUrl, link = {}) {
    let path = '';
    let originOk = true;
    try {
      const page = new URL(pageUrl, 'https://www.skills.google');
      const activity = new URL(activityUrl, pageUrl);
      originOk = activity.origin === page.origin;
      path = activity.pathname;
    } catch { return false; }
    if (!originOk || !this.activityPath(path)) return false;
    const scope = this.courseScope(pageUrl);
    if (scope && path.startsWith(scope)) return true;
    const listedHere = !!link.inCourseList && scope.startsWith('/course_templates/')
      && (/^\/focuses\/\d+/.test(path) || /^\/documents\/\d+/.test(path));
    if (listedHere) return true;
    return false;
  }

  static outlineFromLinks(pageUrl, links, hints = {}) {
    const parsed = this.parsePageTitle(hints.pageTitle || '');
    let courseTitle = parsed.courseTitle;
    if (this.isGeneric(courseTitle) && hints.courseHeading && !this.isWeakTitle(hints.courseHeading) && hints.courseHeading !== parsed.activityTitle) {
      courseTitle = hints.courseHeading;
    }
    if (this.isGeneric(courseTitle) && this.isCourseRoot(pageUrl) && parsed.activityTitle) {
      courseTitle = parsed.activityTitle;
    }
    if (this.isGeneric(courseTitle)) courseTitle = 'Google Skills';

    const seen = new Set();
    const pages = [];
    for (const link of links || []) {
      if (!link?.href || !this.keepActivity(pageUrl, link.href, link)) continue;
      let absolute = '';
      try { absolute = new URL(link.href, pageUrl).href; }
      catch { continue; }
      if (this.sameActivity(pageUrl, absolute)) continue;
      const key = this.canonical(absolute);
      if (seen.has(key)) continue;
      let title = (link.text || '').replace(/\s+/g, ' ').trim();
      if (title.length > 140) title = title.slice(0, 140).trim();
      if (title.length < 2) continue;
      if (/^(sign in|log in|login|next|previous|prev|menu|home|catalog|download document)$/i.test(title)) continue;
      if (/^\d+\s*(min|mins|minutes|hours|hr|hrs)$/i.test(title)) continue;
      seen.add(key);
      pages.push({ url: absolute, title: this.plainTitle(title, absolute) });
    }

    if (this.isCourseRoot(pageUrl) && pages.length && !pages.some(page => this.sameActivity(page.url, pageUrl))) {
      pages.unshift({ url: pageUrl, title: courseTitle === 'Google Skills' ? 'Course overview' : courseTitle });
    }
    try {
      const currentPath = new URL(pageUrl, 'https://www.skills.google').pathname;
      if (this.activityPath(currentPath) && !pages.some(page => this.sameActivity(page.url, pageUrl))) {
        const title = this.bestTitle(
          [parsed.activityTitle, hints.bannerTitle, hints.activityHint, hints.courseHeading],
          courseTitle
        );
        pages.push({
          url: pageUrl,
          title: title || this.plainTitle(hints.activityHint || parsed.activityTitle, pageUrl)
        });
      }
    } catch { /* ignore a bad page url */ }

    const truncated = pages.length > this.MAX_PAGES;
    return { courseTitle, pages: pages.slice(0, this.MAX_PAGES), truncated };
  }

  static mergeOutlines(base, extra) {
    const seen = new Set((base?.pages || []).map(page => this.canonical(page.url)));
    const pages = (base?.pages || []).slice();
    for (const page of extra?.pages || []) {
      const key = this.canonical(page.url);
      if (seen.has(key)) continue;
      seen.add(key);
      pages.push(page);
    }
    const courseTitle = !this.isGeneric(base?.courseTitle) ? base.courseTitle : (extra?.courseTitle || 'Google Skills');
    return {
      courseTitle,
      pages: pages.slice(0, this.MAX_PAGES),
      truncated: pages.length > this.MAX_PAGES || !!base?.truncated || !!extra?.truncated
    };
  }

  static namesForSave(pageUrl, contentHeading, pageTitle, outline, bannerTitle = '') {
    const pages = outline?.pages || [];
    const matchIndex = pages.findIndex(page => this.sameActivity(page.url, pageUrl));
    const parsed = this.parsePageTitle(pageTitle);
    const listed = matchIndex >= 0 ? pages[matchIndex].title : '';
    const courseTitle = !this.isGeneric(outline?.courseTitle) ? outline.courseTitle : (parsed.courseTitle || 'Google Skills');
    const raw = this.bestTitle(
      [bannerTitle, parsed.activityTitle, listed, contentHeading],
      courseTitle
    ) || this.plainTitle(contentHeading || parsed.activityTitle, pageUrl);
    const numbered = pages.length >= 2 && matchIndex >= 0;
    const chapterTitle = numbered ? this.pageFileTitle(matchIndex, raw, pageUrl) : this.plainTitle(raw, pageUrl);
    return { category: 'GoogleSkills', bookTitle: courseTitle, chapterTitle };
  }

  static linkLabel(anchor) {
    const heading = anchor.querySelector?.('h1, h2, h3, h4, [class*="title" i]');
    const raw = heading?.textContent || anchor.getAttribute?.('aria-label') || anchor.getAttribute?.('title') || anchor.textContent || '';
    return raw.replace(/\s+/g, ' ').trim();
  }

  static collectFromDocument(doc, pageUrl) {
    if (!doc) return { courseTitle: 'Google Skills', pages: [], truncated: false };
    const anchors = (typeof ContentExtractor !== 'undefined' && ContentExtractor._querySelectorAllDeep)
      ? ContentExtractor._querySelectorAllDeep(doc, 'a[href]')
      : Array.from(doc.querySelectorAll?.('a[href]') || []);
    const scope = this.courseScope(pageUrl);
    const groups = new Map();
    for (const anchor of anchors) {
      if (anchor.closest?.('header, footer, #learnflow-player-root')) continue;
      const href = anchor.href || anchor.getAttribute?.('href');
      if (!href) continue;
      const parent = anchor.parentElement || doc.body;
      if (!groups.has(parent)) groups.set(parent, []);
      groups.get(parent).push({ href, text: this.linkLabel(anchor) });
    }
    const links = [];
    for (const group of groups.values()) {
      const inCourseList = group.some(link => {
        try { return !!(scope && new URL(link.href, pageUrl).pathname.startsWith(scope)); }
        catch { return false; }
      });
      for (const link of group) links.push({ ...link, inCourseList });
    }
    let courseHeading = '';
    const headings = (typeof ContentExtractor !== 'undefined' && ContentExtractor._querySelectorAllDeep)
      ? ContentExtractor._querySelectorAllDeep(doc, 'h1')
      : Array.from(doc.querySelectorAll?.('h1') || []);
    for (const heading of headings) {
      const text = (heading.textContent || '').replace(/\s+/g, ' ').trim();
      if (!this.isWeakTitle(text)) {
        courseHeading = text;
        break;
      }
    }
    return this.outlineFromLinks(pageUrl, links, {
      pageTitle: doc.title || '',
      courseHeading,
      activityHint: courseHeading
    });
  }
}

globalThis.CourseExtract = CourseExtract;
