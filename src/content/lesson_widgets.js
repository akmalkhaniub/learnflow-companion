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
      if (!el.matches?.('button, summary, [role="button"], a, mat-expansion-panel-header, .accordion-button, .blocks-accordion__header')) continue;
      const id = el.getAttribute('aria-controls');
      const panel = (id && (el.getRootNode?.()?.getElementById?.(id) || document.getElementById(id))) || el.nextElementSibling;
      add(el, panel, 'expand');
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
