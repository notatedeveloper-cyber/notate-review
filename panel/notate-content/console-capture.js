// @ts-check
// Captures console errors and failed network requests before page JS runs.
// Exposes window.__notateConsoleErrors[] and window.__notateNetworkErrors[].
// Injected at document_start so it intercepts errors from all page scripts.

// Top-level `var`, not const/let: the service worker also injects this file on
// demand into already-open tabs (see injectContentScripts in
// background/service-worker.js), so it can run twice in the same isolated
// world. A top-level `const`/`let` throws "Identifier '_w' has already been
// declared" on the second evaluation; `var` re-declaration is a harmless no-op
// and the `__notateConsoleCapture` guard below blocks double side effects. (B-30)
var _w = /** @type {any} */ (window);

if (!_w.__notateConsoleCapture) {
  _w.__notateConsoleCapture = true;
  _w.__notateConsoleErrors = [];
  _w.__notateNetworkErrors = [];

  const _orig = { error: console.error, warn: console.warn };

  console.error = function () {
    if (_w.__notateConsoleErrors.length < 20) {
      const msg = Array.from(arguments).map((a) => {
        try { return String(a); } catch { return '[non-stringifiable]'; }
      }).join(' ').slice(0, 500);
      _w.__notateConsoleErrors.push({ level: 'error', message: msg, ts: Date.now() });
    }
    return _orig.error.apply(console, /** @type {any} */ (arguments));
  };

  console.warn = function () {
    if (_w.__notateConsoleErrors.length < 20) {
      const msg = Array.from(arguments).map((a) => {
        try { return String(a); } catch { return '[non-stringifiable]'; }
      }).join(' ').slice(0, 500);
      _w.__notateConsoleErrors.push({ level: 'warn', message: msg, ts: Date.now() });
    }
    return _orig.warn.apply(console, /** @type {any} */ (arguments));
  };

  try {
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const e = /** @type {any} */ (entry);
        const status = e.responseStatus ?? 0;
        if ((status === 0 || status >= 400) && _w.__notateNetworkErrors.length < 10) {
          _w.__notateNetworkErrors.push({
            url: e.name || '',
            status,
            ts: Date.now(),
          });
        }
      }
    });
    obs.observe({ type: 'resource', buffered: true });
  } catch (_) {}
}
