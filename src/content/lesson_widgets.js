/**
 * Opens one closed lesson widget at a time: flip cards, dropdowns, and accordions.
 * Page navigation controls are left alone.
 */
class LessonWidgets {
  static MAX_STEPS = 24;

  static label(el) {
    return (el?.getAttribute?.('aria-label') || el?.getAttribute?.('title') || el?.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  static isPageNav(el) {
    const text = this.label(el);
    if (/^(next|previous|prev|continue|back|menu|close|sign in|log in|login)$/i.test(text)) return true;
    return /next page|next chapter|previous page|previous chapter/i.test(text);
  }

  static isSafeTrigger(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.closest?.('#learnflow-player-root')) return false;
    if (el.closest?.('header, footer, nav, aside')) return false;
    if (typeof ContentExtractor !== 'undefined' && ContentExtractor._isInChrome(el)) return false;
    if (el.getAttribute?.('data-lf-opened') === 'true') return false;
    if (this.isPageNav(el)) return false;
    if (el.tagName === 'A') {
      const href = el.getAttribute('href') || '';
      if (href && !href.startsWith('#') && !href.startsWith('javascript:')) return false;
    }
    return true;
  }

  static deep(root, selector) {
    if (typeof ContentExtractor !== 'undefined' && ContentExtractor._querySelectorAllDeep) {
      return ContentExtractor._querySelectorAllDeep(root, selector);
    }
    return Array.from(root?.querySelectorAll?.(selector) || []);
  }

  static nextStep(root) {
    if (!root) return null;
    const steps = [];
    const seen = new Set();
    const add = (trigger, panel, kind) => {
      if (!this.isSafeTrigger(trigger) || seen.has(trigger)) return;
      seen.add(trigger);
      steps.push({ trigger, panel: panel || trigger, kind });
    };

    for (const details of this.deep(root, 'details')) {
      if (!details.open) add(details.querySelector('summary') || details, details, 'details');
    }

    for (const el of this.deep(root, '[aria-expanded="false"]')) {
      if (!el.matches?.('button, summary, [role="button"], a, mat-expansion-panel-header, .accordion-button, .blocks-accordion__header, [class*="accordion" i]')) continue;
      if (el.getAttribute('role') === 'tab' || el.getAttribute('aria-haspopup')) continue;
      const id = el.getAttribute('aria-controls');
      const panel = (id && (el.getRootNode?.()?.getElementById?.(id) || document.getElementById(id))) || el.nextElementSibling;
      add(el, panel, 'expand');
    }

    // Google Skills / Material accordions ("Click each arrow to reveal content" with keyboard_arrow_down / expand_more)
    for (const icon of this.deep(root, '.material-icons, .material-icons-outlined, .material-icons-round, [class*="material-symbols" i], mat-icon, ql-icon, i, span')) {
      const iconText = (icon.textContent || '').trim();
      if (!/^(keyboard_arrow_down|expand_more|arrow_drop_down)$/i.test(iconText)) continue;
      const trigger = icon.closest?.('button, [role="button"], summary, mat-expansion-panel-header, [class*="accordion" i], [class*="expand" i], [class*="collapse" i], [class*="toggle" i], [class*="header" i], [class*="title" i]') || icon.parentElement;
      if (!trigger || trigger.getAttribute?.('aria-expanded') === 'true') continue;
      add(trigger, trigger.nextElementSibling || trigger.parentElement, 'expand');
    }

    for (const card of this.deep(root, '.flashcard, .flip-card, [class*="flashcard" i], [class*="flip-card" i], [class*="flipcard" i], ql-flashcard, [data-flip]')) {
      const flipped = card.classList.contains('is-flipped') || card.classList.contains('flipped') || card.classList.contains('flashcard--flipped') || card.getAttribute('data-flipped') === 'true' || card.getAttribute('aria-pressed') === 'true';
      if (flipped) continue;
      add(card.querySelector('button, [role="button"]') || card, card, 'flip');
    }

    for (const el of this.deep(root, 'button, [role="button"]')) {
      if (!/flip|show answer|reveal|show back|click to (see|reveal)|expand/i.test(this.label(el))) continue;
      add(el, el.closest('[class*="card" i], details, li, section') || el.parentElement, 'reveal');
    }

    return steps[0] || null;
  }

  /**
   * Non-destructively open all collapsed accordions / <details> inside a lesson root
   * so hidden reveal-on-click text is captured for both speech and Markdown notes.
   */
  static async expandAllAccordions(root) {
    if (!root) return 0;
    let opened = 0;
    for (let i = 0; i < this.MAX_STEPS; i++) {
      const step = this.nextStep(root);
      if (!step || (step.kind !== 'details' && step.kind !== 'expand')) break;
      this.markOpened(step);
      if (step.kind === 'details' && step.panel) {
        step.panel.open = true;
      } else {
        try { step.trigger.click(); } catch { /* ignore */ }
      }
      opened++;
    }
    if (opened > 0) {
      await new Promise(resolve => setTimeout(resolve, 220));
    }
    return opened;
  }

  static markOpened(step) {
    try { step?.trigger?.setAttribute?.('data-lf-opened', 'true'); } catch { /* detached node */ }
  }

  static async openStep(step) {
    if (!step?.trigger) return false;
    if (step.kind === 'details' && step.panel) step.panel.open = true;
    try { step.trigger.click(); } catch { /* control rejected the click */ }
    await new Promise(resolve => setTimeout(resolve, 280));
    return true;
  }
}

if (typeof globalThis !== 'undefined') globalThis.LessonWidgets = LessonWidgets;
