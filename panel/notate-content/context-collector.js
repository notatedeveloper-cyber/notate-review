// @ts-check
// Exposes window.__notateCollectContextPack(el) and
// window.__notateCollectPageContextPack() for use by the pin overlay.
// Plain IIFE — no imports. Runs after lib/selector.js (document_end).

(function () {
  const _w = /** @type {any} */ (window);
  if (_w.__notateContextCollector) return;
  _w.__notateContextCollector = true;

  /** @param {() => any} fn */
  function _safe(fn) {
    try { return fn(); } catch { return null; }
  }

  /** @param {any} el */
  function _domPath(el) {
    const path = [];
    let cur = el;
    for (let i = 0; i < 8 && cur && cur !== document.body && cur !== document.documentElement; i++) {
      const tag = cur.tagName ? cur.tagName.toLowerCase() : '';
      const id = cur.id || undefined;
      const testid = cur.getAttribute ? (cur.getAttribute('data-testid') || undefined) : undefined;
      const ariaLabel = cur.getAttribute ? (cur.getAttribute('aria-label') || undefined) : undefined;
      const role = cur.getAttribute ? (cur.getAttribute('role') || undefined) : undefined;
      const entry = /** @type {Record<string, any>} */ ({ tag });
      if (id) entry.id = id;
      if (testid) entry.testid = testid;
      if (ariaLabel) entry.ariaLabel = ariaLabel;
      if (role) entry.role = role;
      path.unshift(entry);
      cur = cur.parentElement;
    }
    return path;
  }

  /** @param {any} el */
  function _reactComponentName(el) {
    try {
      const fiberKey = Object.keys(el).find((k) => k.startsWith('__reactFiber'));
      if (!fiberKey) return null;
      let fiber = el[fiberKey];
      for (let i = 0; i < 10 && fiber; i++) {
        const name = fiber.type?.displayName || fiber.type?.name;
        if (name && name !== 'div' && name !== 'span' && name !== 'Fragment') return name;
        fiber = fiber.return;
      }
    } catch {}
    return null;
  }

  /** @param {any} rect */
  function _viewportQuadrant(rect) {
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const midX = vw / 2;
    const midY = vh / 3;
    if (cy < midY) return cx < midX ? 'top-left' : 'top-right';
    if (cy > 2 * midY) return cx < midX ? 'bottom-left' : 'bottom-right';
    return 'center';
  }

  /** @param {any} el */
  function _pageRegion(el) {
    const REGIONS = ['header', 'nav', 'main', 'footer', 'aside', 'dialog'];
    const parts = [];
    let cur = el.parentElement;
    while (cur && cur !== document.body) {
      const tag = cur.tagName ? cur.tagName.toLowerCase() : '';
      if (REGIONS.includes(tag)) parts.unshift(tag);
      cur = cur.parentElement;
    }
    return parts.join(' > ') || null;
  }

  /** @param {any} el */
  function _nearestHeading(el) {
    let cur = el.previousElementSibling || el.parentElement;
    let hops = 0;
    while (cur && hops < 20) {
      if (/^h[1-3]$/i.test(cur.tagName || '')) {
        return (cur.textContent || '').trim().slice(0, 80);
      }
      cur = cur.previousElementSibling || cur.parentElement;
      hops++;
    }
    return null;
  }

  /** @param {any} el */
  function _inModal(el) {
    let cur = el.parentElement;
    while (cur) {
      if (cur.getAttribute && cur.getAttribute('role') === 'dialog') return true;
      try {
        const cs = getComputedStyle(cur);
        if (cs.position === 'fixed' && parseInt(cs.zIndex, 10) > 100) return true;
      } catch {}
      cur = cur.parentElement;
    }
    return false;
  }

  /** @param {any} el */
  function _collectElement(el) {
    const rect = _safe(() => el.getBoundingClientRect()) || { left: 0, top: 0, width: 0, height: 0, x: 0, y: 0 };
    const tag = (el.tagName || '').toLowerCase();
    const role = el.getAttribute ? (el.getAttribute('role') || null) : null;
    const tabindex = el.getAttribute ? el.getAttribute('tabindex') : null;
    const INTERACTIVE = ['a', 'button', 'input', 'select', 'textarea'];
    const isInteractive = INTERACTIVE.includes(tag) || role === 'button' || tabindex != null;

    const dw = document.documentElement.scrollWidth || window.innerWidth;
    const dh = document.documentElement.scrollHeight || window.innerHeight;
    const pageDepthPercent = Math.round((window.scrollY + rect.top) / Math.max(dh, 1) * 100);

    const cssSelector = _safe(() => _w.NotateSelector && _w.NotateSelector.selectorForElement(el));

    const cs = _safe(() => getComputedStyle(el)) || {};

    return {
      domPath: _domPath(el),
      reactComponentName: _reactComponentName(el),
      visibleText: _safe(() => (el.innerText || el.textContent || '').trim().slice(0, 500)),
      attrs: {
        id: el.id || null,
        testid: el.getAttribute ? (el.getAttribute('data-testid') || null) : null,
        ariaLabel: el.getAttribute ? (el.getAttribute('aria-label') || null) : null,
        role: role,
        name: el.getAttribute ? (el.getAttribute('name') || null) : null,
        placeholder: el.getAttribute ? (el.getAttribute('placeholder') || null) : null,
        href: el.getAttribute ? (el.getAttribute('href') || null) : null,
        src: el.getAttribute ? (el.getAttribute('src') || null) : null,
      },
      computedStyles: {
        color: cs.color || null,
        backgroundColor: cs.backgroundColor || null,
        fontSize: cs.fontSize || null,
        fontWeight: cs.fontWeight || null,
        display: cs.display || null,
        visibility: cs.visibility || null,
        pointerEvents: cs.pointerEvents || null,
      },
      boundingRect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      scrollPosition: { x: window.scrollX, y: window.scrollY },
      isInteractive,
      pageRegion: _pageRegion(el),
      nearestHeading: _nearestHeading(el),
      inModal: _inModal(el),
      aboveFold: rect.top < window.innerHeight,
      viewportQuadrant: _viewportQuadrant(rect),
      pageDepthPercent,
      viewportPositionPercent: {
        x: Math.round((rect.left + rect.width / 2) / Math.max(window.innerWidth, 1) * 100),
        y: Math.round((rect.top + rect.height / 2) / Math.max(window.innerHeight, 1) * 100),
      },
      cssSelector: cssSelector || null,
    };
  }

  function _collectPage() {
    return {
      url: location.href,
      title: document.title || '',
      metaDescription: _safe(() => document.querySelector('meta[name="description"]')?.getAttribute('content')) || null,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
      userAgent: navigator.userAgent || '',
      consoleErrors: Array.isArray(_w.__notateConsoleErrors) ? _w.__notateConsoleErrors.slice() : [],
      networkErrors: Array.isArray(_w.__notateNetworkErrors) ? _w.__notateNetworkErrors.slice() : [],
    };
  }

  function _notateVersion() {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest) {
        return chrome.runtime.getManifest().version || null;
      }
    } catch {}
    return null;
  }

  _w.__notateCollectContextPack = function (/** @type {any} */ el) {
    return {
      element: _collectElement(el),
      page: _collectPage(),
      capturedAt: Date.now(),
      notateVersion: _notateVersion(),
    };
  };

  _w.__notateCollectPageContextPack = function () {
    return {
      element: null,
      page: _collectPage(),
      capturedAt: Date.now(),
      notateVersion: _notateVersion(),
    };
  };
})();
