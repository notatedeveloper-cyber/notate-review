// Pin overlay + pick mode + inline composer. All UI lives inside a Shadow DOM
// rooted at a single <div> appended to <html>, so page CSS can't reach it.
//
// This file is the bundler entry point. esbuild
// (scripts/build-content.mjs) walks the imports below and emits a single
// IIFE at content/pin-overlay.js — that's what the manifest loads.

import {
  isNotateUI,
  isUtilityClass,
  sortClassesSemanticFirst,
  escapeHtml,
} from "../overlay/utils.js"
import { launchCardFlight } from "./flight.js"

// __SENTRY_CONTENT_SCRIPTS__ is replaced at build time by esbuild's `define`.
// Default false — flip via SENTRY_CONTENT_SCRIPTS=1 in env, then rebuild.
if (typeof __SENTRY_CONTENT_SCRIPTS__ !== "undefined" && __SENTRY_CONTENT_SCRIPTS__) {
  import("../../lib/sentry-init.js")
    .then(({ initSentry }) => initSentry({ surface: "content" }))
    .catch(() => {})
}

void (() => {
  if (window.__notateOverlayWired) return;
  window.__notateOverlayWired = true;

  // Iframe awareness. With all_frames:true in the manifest, this script is
  // injected into every sub-frame as well as the top frame. The pin layer,
  // pick-mode veil, screenshot-mode veil and composer all work inside an
  // iframe — they live in a Shadow DOM appended to document.documentElement,
  // which exists in every frame.
  //
  // The differences in iframe context are:
  //   • No side-rail / FAB / toolbar (sidepanel-frame.js early-returns).
  //   • The genie-transit animation that flies the composer into the side
  //     panel is skipped — there's no panel to fly into. We just close
  //     the composer locally after save() resolves.
  //   • Screenshot cropping: chrome.tabs.captureVisibleTab returns the
  //     entire tab. For same-origin iframes we know our position in the
  //     top viewport via frameElement.getBoundingClientRect() and can
  //     translate the crop rect; for cross-origin iframes that access
  //     throws and we fall back to capturing the full tab (the user gets
  //     a screenshot that contains their selected region plus the rest
  //     of the page — acceptable MVP trade-off).
  let IS_TOP_FRAME = true;
  try { IS_TOP_FRAME = window.top === window.self; }
  catch { IS_TOP_FRAME = false; /* cross-origin access throws → sub-frame */ }

  // For same-origin iframes, frameElement is a reference to the host page's
  // <iframe> element. getBoundingClientRect() on it gives us this frame's
  // origin in the top viewport — needed to crop chrome.tabs.captureVisibleTab
  // output. For cross-origin iframes this throws SecurityError; we return
  // null and the caller falls back to "no crop, full tab" semantics.
  function _frameOffsetInTopViewport() {
    if (IS_TOP_FRAME) return { x: 0, y: 0, sameOrigin: true };
    try {
      const fe = window.frameElement;
      if (!fe) return null;
      const r = fe.getBoundingClientRect();
      return { x: r.left, y: r.top, sameOrigin: true };
    } catch {
      return null;
    }
  }

  const { selectorForElement, rectRatios, resolveAnchor } = globalThis.NotateSelector;
  // Pure overlay utilities are imported at the top of this entry file
  // (see "../overlay/utils.js"). The previous globalThis-based dispatch
  // was a workaround for content scripts that load as classic scripts;
  // with the esbuild bundle in place, those imports are real.



  // True while the extension's MV3 context is still attached to this
  // page. Becomes false when the user (or dev hot-reload) reloads the
  // extension — chrome.runtime.id throws or returns undefined in that
  // state, and any subsequent chrome.runtime.* / chrome.storage.*
  // call rejects with "Extension context invalidated". We bail on the
  // calls in that case rather than let them surface as unhandled
  // promise rejections (Sentry-spammy + no recovery without a page
  // reload anyway). Cached on first failure so we don't keep retrying.
  let _extCtxDead = false;
  function _extensionContextAlive() {
    if (_extCtxDead) return false;
    try {
      if (chrome?.runtime?.id) return true;
    } catch { /* throws when invalidated */ }
    _extCtxDead = true;
    return false;
  }

  // Global safety net for "Extension context invalidated" rejections.
  // Even with per-call try/catch on every chrome.runtime.sendMessage,
  // it's easy to miss a call site (or a downstream lib call) — and the
  // rejection bubbles up as an unhandled promise rejection, ending up
  // in the page's error logs / Sentry. Once the context is dead the
  // page can't recover without reload anyway, so any rejection with
  // that signature is genuinely safe to drop on the floor. We attach
  // ONCE per page; the `_extCtxDead` flip also prevents downstream
  // sendMessage calls from even trying.
  window.addEventListener('unhandledrejection', (ev) => {
    const msg = String(ev.reason?.message || ev.reason || '');
    if (msg.includes('Extension context invalidated')) {
      _extCtxDead = true;
      ev.preventDefault();
    }
  });

  const host = document.createElement('div');
  host.id = 'notate-host';
  host.setAttribute('data-notate-ui', 'pin-host');
  // z-index 2147483646 — ONE BELOW the edge rail's default (2147483647). This
  // host holds the element highlighter (spotlight), pins, veil AND the composer,
  // so it stacks against the rail as a single unit. Keeping it below the rail
  // means the highlighter/pins never paint over the rail. The composer still
  // ends up above the rail because sidepanel-frame dips the rail to …645 while a
  // composer is open (see the notate:composer-state handler, B-32/B-33). It had
  // drifted to …647 (tied with the rail), which let the highlighter cover the
  // rail — the comment in openComposer always assumed …646. (B-33)
  host.style.cssText =
    'all:initial;' +
    'font-family:"Inter Variable","Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
    'font-size:13px;line-height:1.4;letter-spacing:-0.24px;color:oklch(0.141 0.005 285.823);' +
    // Same rendering treatment as the edge rail + panel: no synthesized
    // bold/italic, antialiased — keeps Notate text identical on every host.
    'font-synthesis:none;-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;' +
    'position:fixed;inset:0;z-index:2147483646;pointer-events:none';
  (document.documentElement || document.body).appendChild(host);
  const root = host.attachShadow({ mode: 'open' });

  root.innerHTML = `
    <link rel="stylesheet" href="${chrome.runtime.getURL('content/pin-overlay.css')}" />
    <div class="layer" id="pins" style="z-index:5"></div>
    <div class="layer" id="pick" hidden>
      <div class="pick-veil" id="veil"></div>
      <div class="hover-outline" id="hover" hidden></div>
      <div class="pick-hint" id="pickHint">Esc to exit</div>
    </div>
    <div class="dim-layer" id="dimLayer" hidden></div>
    <div class="hover-outline" id="spotlight" hidden></div>
    <div class="hover-label" id="hoverLabel" hidden></div>
    <div class="screenshot-veil" id="screenshotVeil" hidden>
      <div class="screenshot-selection" id="screenshotSelection" hidden></div>
      <div id="boundaryHint" hidden style="position:absolute;top:0;bottom:0;width:0;border-left:1px dashed rgba(245,158,11,0.85);pointer-events:none;z-index:2;"></div>
    </div>
    <div class="cursor-badge"          id="cursorBadge"         hidden></div>
    <div id="composer-mount"></div>
    <div id="flight-layer"></div>
  `;

  const pinsLayer = root.getElementById('pins');
  const pickLayer = root.getElementById('pick');
  const veil = root.getElementById('veil');
  const hover = root.getElementById('hover');
  const hoverLabel = root.getElementById('hoverLabel');
  const composerMount = root.getElementById('composer-mount');
  // Ghost flights mount here, NOT in composer-mount — openComposer() clears
  // that wholesale, which would remove an in-flight ghost on a rapid resave.
  const flightLayer = root.getElementById('flight-layer');
  const pickHint = root.getElementById('pickHint');
  const screenshotVeil      = root.getElementById('screenshotVeil');
  const screenshotSelection = root.getElementById('screenshotSelection');
  const boundaryHint        = root.getElementById('boundaryHint');
  const cursorBadge         = root.getElementById('cursorBadge');
  // Populate the two-slot toggle tab once (cursor = pin / rect = screenshot).
  // Cursor pointer matches the toolbar's pin tab — same mode, same glyph.
  cursorBadge.innerHTML =
    `<div class="cursor-badge-slot" id="_bPin"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M13.9093 12.3603L17.0007 20.8537L14.1816 21.8798L11.0902 13.3864L6.91797 16.5422L8.4087 1.63318L19.134 12.0959L13.9093 12.3603Z"/></svg></div>` +
    `<div class="cursor-badge-slot" id="_bSS"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14" fill="none"><rect x="1.5" y="3" width="11" height="8" rx="1.5" stroke="currentColor" stroke-width="1.4"/></svg></div>` +
    `<span class="cursor-badge-label" id="_bLabel" hidden>Right-click to exit</span>`;
  const _bPin  = cursorBadge.querySelector('#_bPin');
  const _bSS   = cursorBadge.querySelector('#_bSS');
  const _bLabel = cursorBadge.querySelector('#_bLabel');

  // isNotateUI / isUtilityClass / sortClassesSemanticFirst lifted to
  // content/overlay/utils.js — destructured at the top of this IIFE.

  function elementMeta(el) {
    const tag = el.tagName.toLowerCase();
    const id = el.id || '';
    const testid = el.getAttribute('data-testid') || '';
    const rawClasses = el.classList && el.classList.length
      ? Array.from(el.classList)
      : [];
    const sorted = sortClassesSemanticFirst(rawClasses);
    const rect = el.getBoundingClientRect();
    const dims = `${Math.round(rect.width)}×${Math.round(rect.height)}`;
    const radii = ringRadii(el); // exact computed px values — 0 means no radius
    const isText = isTextLike(el);
    return {
      tag, id, testid,
      classes: sorted.all,
      semanticClasses: sorted.semantic,
      utilityClasses: sorted.utility,
      dims,
      radii,
      isText,
      // Always populate padding so every screenshot gets a consistent inset
      // around the captured pixels — a uniform symmetric inset for every element.
      padding: { ...PAD_CONTAINER },
      typography: extractTypography(el),
    };
  }

  function extractTypography(el) {
    if (!el || !isTextLike(el)) return null;
    let text = '';
    try { text = (el.innerText || el.textContent || '').trim(); } catch { return null; }
    if (!text) return null;
    let cs;
    try { cs = getComputedStyle(el); } catch { return null; }
    if (!cs) return null;
    const rawFam = cs.fontFamily || '';
    const family = rawFam.split(',')[0].replace(/^["']|["']$/g, '').trim();
    const toHex = (c) => {
      const s = String(c || '').trim();
      if (!s) return undefined;
      const m = s.match(/rgba?\(([^)]+)\)/);
      if (!m) return s;
      const parts = m[1].split(',').map((v) => parseFloat(v.trim()));
      const [r, g, b, a] = parts;
      if ([r, g, b].some((v) => Number.isNaN(v))) return undefined;
      if (a !== undefined && a < 1) {
        return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${a})`;
      }
      const hex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
      return '#' + hex(r) + hex(g) + hex(b);
    };
    const out = {
      tagName: el.tagName.toLowerCase(),
      fontFamily: family || undefined,
      fontSize: cs.fontSize || undefined,
      fontWeight: cs.fontWeight || undefined,
      lineHeight: cs.lineHeight || undefined,
      letterSpacing: cs.letterSpacing && cs.letterSpacing !== 'normal' ? cs.letterSpacing : undefined,
      fontStyle: cs.fontStyle && cs.fontStyle !== 'normal' ? cs.fontStyle : undefined,
      color: toHex(cs.color),
    };
    for (const k of Object.keys(out)) if (out[k] == null || out[k] === '') delete out[k];
    // tagName alone isn't a typography signal — require at least one real spec.
    const hasSpec = ['fontFamily','fontSize','fontWeight','lineHeight','letterSpacing','fontStyle','color']
      .some((k) => out[k] != null);
    return hasSpec ? out : null;
  }

  function renderTypographyChips(target) {
    const t = target && target.typography;
    if (!t) return '';
    const items = [];
    if (t.fontFamily) items.push(t.fontFamily);
    if (t.fontSize) items.push(t.fontSize);
    if (t.fontWeight) items.push(`${t.fontWeight} weight`);
    if (t.lineHeight) items.push(`${t.lineHeight} line height`);
    if (t.letterSpacing) items.push(`${t.letterSpacing} spacing`);
    if (t.fontStyle) items.push(t.fontStyle);
    if (t.color) items.push(t.color);
    if (!items.length) return '';
    return items
      .map((v) => `<span class="tag tag-type">${escapeHtml(v)}</span>`)
      .join('');
  }

  function elementLabel(el) {
    const m = elementMeta(el);
    const idPart = m.id ? `#${m.id}` : '';
    const tidPart = m.testid ? `[data-testid="${m.testid}"]` : '';
    const clsPart = m.classes.length ? '.' + m.classes.slice(0, 2).join('.') : '';
    return { primary: m.tag + idPart + tidPart + clsPart, dims: m.dims };
  }

  // ---------- State ----------
  let pickActive = false;
  let _ssDragActive = false; // true from _ssStart until exitScreenshotMode
  let comments = [];
  // Gates the element/typography chips ("p", ".search-results-description",
  // "Mona Sans", "16px"…) on the in-page composer. Mirrors the panel's
  // `tracker_labels` feature flag — cached by the panel under
  // `notate:feature_flags` in chrome.storage.local. Default-closed: until the
  // cache loads (or if the panel never ran in this profile) the chips stay
  // hidden, matching FEATURE_FLAG_DEFAULTS.tracker_labels = false.
  let _trackerLabelsEnabled = false;
  let _aiEnhanceEnabled = false;
  // Set by the composer while a writing-improvement request is in flight; the
  // runtime onMessage handler routes ENHANCE_PROGRESS (model-download %) here.
  let _onEnhanceProgress = null;

  // ---------- Pick mode ----------
  function recomputeVeilBounds() {
    // The pick-veil covers the page area to the LEFT of any persistent
    // Notate UI on the right edge. Only consider the panel iframe and
    // the edge toolbar — other [data-notate-ui] elements (the onboarding
    // hint pill, toolbar tooltips, ad-hoc bubbles) float elsewhere on the
    // page and would incorrectly shrink the veil if included here.
    // Pre-fix bug: the onboarding pill's centered position made
    // veil.right ≈ 884px regardless of actual panel width, so when the
    // panel widened to 760 the veil bled into it as a faint overlay.
    const frame = document.getElementById('__notate_sidepanel_frame__');
    const toolbar  = document.getElementById('__notate_edge_rail__');
    let leftmost = window.innerWidth;
    for (const el of [frame, toolbar]) {
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.left < leftmost) leftmost = r.left;
    }
    veil.style.left = '0';
    veil.style.top = '0';
    veil.style.bottom = '0';
    if (leftmost < window.innerWidth) {
      veil.style.right = (window.innerWidth - leftmost) + 'px';
    } else {
      veil.style.right = '0';
    }
  }

  // Broadcasts the current capture-mode state to sibling content scripts
  // (sidepanel-frame.js listens to keep the toolbar's active-tab pill in
  // sync with whatever mode pin-overlay is actually in). All four
  // enter/exit functions below funnel through here so the toolbar mirrors
  // the truth regardless of which path triggered the change — toolbar
  // click, host-page hotkey, panel-side hotkey, or Esc.
  //   mode: 'pin' | 'screenshot' | null   (null = no capture mode active)
  // §3.3 dev-only main-world bridge. build-id.json ships in local Vite
  // builds and is intentionally absent from the prod CWS zip; we probe
  // once and cache the result. Default off so production never broadcasts
  // internal state to the host page even if the probe races.
  let _automationBridgeEnabled = false;
  (async () => {
    try {
      const r = await fetch(chrome.runtime.getURL('sidepanel/build-id.json'));
      _automationBridgeEnabled = r.ok;
    } catch { /* prod: file absent */ }
  })();

  // While a capture mode is active the page-side veil(s) own pointer events
  // so the page can't steal a screenshot drag / pick click. But the Notate
  // side panel and toolbar live in the same z-stack and the user expects to
  // be able to drive the panel (open menus, click a row's ⋯) without first
  // exiting the mode. Veils are sized to exclude these regions but the
  // pick-veil's `right` measurement can lag if the panel resizes mid-mode,
  // and the screenshot-veil uses a clip-path whose pointer-event clipping
  // isn't reliable. Belt-and-suspenders: while in any mode, listen for
  // mouseenter on the iframe + toolbar (host-page elements) and drop
  // pointer-events on both veils so the cursor falls through to the panel
  // UI. Restored on mouseleave back to the page area.
  let _passthroughCleanup = null;
  function _installPanelPassthrough() {
    if (_passthroughCleanup) return;
    const enter = () => {
      // In pick mode the veil is already passthrough — don't change it.
      // During a screenshot drag the screenshotVeil must yield to the panel.
      screenshotVeil.style.pointerEvents = 'none';
    };
    const leave = () => {
      // Only restore screenshotVeil while a drag is in flight; before the
      // drag starts it stays at pointer-events:none so hover states persist.
      // Never restore veil — pick mode keeps it passthrough throughout.
      if (_ssDragActive) screenshotVeil.style.pointerEvents = 'auto';
    };
    const targets = [];
    const wire = () => {
      for (const { el, e, l } of targets) {
        el.removeEventListener('mouseenter', e);
        el.removeEventListener('mouseleave', l);
      }
      targets.length = 0;
      for (const id of ['__notate_sidepanel_frame__', '__notate_edge_rail__']) {
        const el = document.getElementById(id);
        if (!el) continue;
        el.addEventListener('mouseenter', enter);
        el.addEventListener('mouseleave', leave);
        targets.push({ el, e: enter, l: leave });
      }
    };
    wire();
    // The panel iframe and toolbar may be (re)created during a mode session;
    // re-wire on DOM additions to documentElement so listeners stay attached
    // to the live elements.
    const mo = new MutationObserver(() => wire());
    mo.observe(document.documentElement, { childList: true, subtree: false });
    _passthroughCleanup = () => {
      mo.disconnect();
      for (const { el, e, l } of targets) {
        el.removeEventListener('mouseenter', e);
        el.removeEventListener('mouseleave', l);
      }
      screenshotVeil.style.pointerEvents = '';
    };
  }
  function _uninstallPanelPassthrough() {
    if (!_passthroughCleanup) return;
    _passthroughCleanup();
    _passthroughCleanup = null;
  }

  function _broadcastMode(mode) {
    window.dispatchEvent(new CustomEvent('notate:mode-changed', { detail: { mode } }));
    if (!_automationBridgeEnabled) return;
    // Same-origin target instead of '*': enough for a Playwright page
    // script to observe the dev signal; no leak to other origins.
    try { window.postMessage({ type: '__notate_mode__', mode }, window.location.origin); } catch {}
  }

  function enterPickMode() {
    if (pickActive) return;
    _lastMode = 'pin';
    pickActive = true;
    pickLayer.hidden = false;
    recomputeVeilBounds();
    // Passthrough: let pointer events reach the page so CSS :hover and JS
    // hover handlers (tooltips, dropdowns, popovers) stay active while the
    // user aims. Clicks are captured at the window level instead (below).
    veil.style.pointerEvents = 'none';
    document.addEventListener('mousemove', onPickMove, true);
    document.addEventListener('keydown', _onPickKey, true);
    window.addEventListener('click', _onPickClickWindow, true);
    window.addEventListener('resize', recomputeVeilBounds);
    _installPanelPassthrough();
    _showCursorBadge('pin');
    _broadcastMode('pin');
  }
  function _onPickKey(e) {
    // Esc exits pick mode without tearing the whole panel down. The user
    // can re-enter via the rail icon or the panel toolbar.
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      exitPickMode();
      return;
    }
  }
  function exitPickMode() {
    pickActive = false;
    veil.style.pointerEvents = ''; // restore CSS default (auto)
    pickLayer.hidden = true;
    hover.hidden = true;
    hoverLabel.hidden = true;
    pickHint.classList.remove('visible');
    veil.style.clipPath = '';
    // (dim-layer never shown in Notate mode, but clear in case of stale state.)
    dimLayer.classList.remove('visible');
    dimLayer.hidden = true;
    dimLayer.style.clipPath = '';
    document.removeEventListener('mousemove', onPickMove, true);
    document.removeEventListener('keydown', _onPickKey, true);
    window.removeEventListener('click', _onPickClickWindow, true);
    window.removeEventListener('resize', recomputeVeilBounds);
    _uninstallPanelPassthrough();
    // Badge is NOT hidden here — callers that truly exit all modes are
    // responsible for calling _hideCursorBadge() so mode transitions don't
    // cause a flicker.
    _broadcastMode(null);
  }

  // ── Cursor mode badge ────────────────────────────────────────────────────────
  // Small pill that follows the cursor to indicate the active capture mode.

  function _moveBadge(e) {
    const inPanel = e.clientX >= pageBounds().width;
    if (cursorBadge.hidden) {
      // Deferred first-reveal: badge was shown before the cursor had moved.
      if (inPanel) return;
      cursorBadge.style.left = `${e.clientX + 14}px`;
      cursorBadge.style.top  = `${e.clientY + 8}px`;
      cursorBadge.style.visibility = '';
      cursorBadge.style.animation = 'none';
      cursorBadge.hidden = false;
      cursorBadge.offsetHeight;
      cursorBadge.style.animation = 'badge-in 0.13s ease both';
      return;
    }
    // Badge is visible — update position, hide when cursor enters the panel.
    cursorBadge.style.left = `${e.clientX + 14}px`;
    cursorBadge.style.top  = `${e.clientY + 8}px`;
    cursorBadge.style.visibility = inPanel ? 'hidden' : '';
  }
  function _showCursorBadge(which) { // 'pin' | 'ss'
    _bPin.classList.toggle('active', which === 'pin');
    _bSS.classList.toggle('active', which === 'ss');
    // Show an exit hint for BOTH modes so the user always has a visible
    // way out without remembering a keyboard shortcut. Screenshot mode
    // exits on right-click (matches the historic affordance); pin mode
    // exits on Esc (the standard "back out" key for our hotkeys).
    _bLabel.hidden = false;
    _bLabel.textContent = which === 'pin' ? 'Esc to exit' : 'Right-click to exit';
    if (cursorBadge.hidden) {
      document.addEventListener('mousemove', _moveBadge, true);
      // If cursor hasn't moved yet (or is in panel), keep the badge hidden
      // and let _moveBadge reveal it at the correct position on first movement.
      if (!_cursorTracked || _cursorX >= pageBounds().width) return;
      cursorBadge.style.left = `${_cursorX + 14}px`;
      cursorBadge.style.top  = `${_cursorY + 8}px`;
      cursorBadge.style.visibility = '';
      cursorBadge.style.animation = 'none';
      cursorBadge.hidden = false;
      cursorBadge.offsetHeight;
      cursorBadge.style.animation = 'badge-in 0.13s ease both';
    }
    // If already visible (mode transition): the CSS transition on .active
    // handles the highlight swap — no hide/re-show needed.
  }
  function _hideCursorBadge() {
    cursorBadge.hidden = true;
    document.removeEventListener('mousemove', _moveBadge, true);
  }

  // ── Screenshot mode ─────────────────────────────────────────────────────────
  // Free-form drag-to-select a page region, capture it, open composer.

  function _ssRecomputeVeilBounds() {
    // The dim must wrap the toolbar's contour, not stop at a straight vertical
    // line at toolbar.left. A flat right-edge would leave un-dimmed strips of
    // page above and below the toolbar (between toolbar.left and panel.left).
    //
    // Solution: cover the full viewport and use a clip-path that traces the
    // panel + toolbar outline — straight panel edge → iOS smooth fillet → toolbar's
    // 14 px rounded corner → toolbar's left edge → bottom corner → bottom fillet
    // → straight panel edge. Tangents match at every junction, so the dim
    // boundary reads as one continuous curve wrapping the notch.
    const vh = window.innerHeight;

    screenshotVeil.style.left   = '0';
    screenshotVeil.style.top    = '0';
    screenshotVeil.style.bottom = '0';
    screenshotVeil.style.right  = '0';

    const frame = document.getElementById('__notate_sidepanel_frame__');
    const toolbar  = document.getElementById('__notate_edge_rail__');

    if (!frame) {
      // No panel iframe (rare — screenshot mode is gated on isActive).
      // Drop the clip-path entirely; the dim fills the full viewport.
      screenshotVeil.style.clipPath = '';
      if (boundaryHint) boundaryHint.hidden = true;
      return;
    }

    const fRect = frame.getBoundingClientRect();
    const pl = Math.round(fRect.left);
    // L3: pin the boundary-hint dashed line to the panel's left edge so
    // the user knows the screenshot rect can't extend past the panel.
    if (boundaryHint) {
      boundaryHint.style.left = pl + 'px';
    }

    if (!toolbar) {
      // Panel open, no toolbar — clip to a plain rectangle ending at panel.left.
      screenshotVeil.style.clipPath =
        'polygon(0 0, ' + pl + 'px 0, ' + pl + 'px ' + vh + 'px, 0 ' + vh + 'px)';
      return;
    }

    const rRect = toolbar.getBoundingClientRect();
    if (rRect.width <= 0 || rRect.height <= 0) {
      screenshotVeil.style.clipPath =
        'polygon(0 0, ' + pl + 'px 0, ' + pl + 'px ' + vh + 'px, 0 ' + vh + 'px)';
      return;
    }
    const rl = Math.round(rRect.left);
    const rt = Math.round(rRect.top);
    const rb = Math.round(rRect.bottom);

    // Must match content/sidepanel-frame.js mkFillet + toolbar border-radius.
    const SIZE   = 16;   // fillet side length
    const K      = 11;   // iOS bezier handle (~0.69 × SIZE)
    const SK     = SIZE - K;
    const TOOLBAR_R = 14;   // toolbar's own border-radius

    // Path tracing the dim region clockwise. The bezier control points
    // here are the iOS fillet curve reflected onto the contour: tangent
    // is vertical where the curve meets the panel edge and horizontal
    // where it meets the toolbar's top/bottom edge.
    const path = [
      'M 0 0',
      'L ' + pl + ' 0',
      'L ' + pl + ' ' + (rt - SIZE),
      // Top fillet — iOS smooth corner (curve down-left into toolbar-top)
      'C ' + pl + ' ' + (rt - SK) + ', ' +
            (pl - SK) + ' ' + rt + ', ' +
            (pl - SIZE) + ' ' + rt,
      'L ' + (rl + TOOLBAR_R) + ' ' + rt,
      // Toolbar top-left rounded corner
      'A ' + TOOLBAR_R + ' ' + TOOLBAR_R + ' 0 0 0 ' + rl + ' ' + (rt + TOOLBAR_R),
      'L ' + rl + ' ' + (rb - TOOLBAR_R),
      // Toolbar bottom-left rounded corner
      'A ' + TOOLBAR_R + ' ' + TOOLBAR_R + ' 0 0 0 ' + (rl + TOOLBAR_R) + ' ' + rb,
      'L ' + (pl - SIZE) + ' ' + rb,
      // Bottom fillet — iOS smooth corner (curve down-right back to panel)
      'C ' + (pl - SK) + ' ' + rb + ', ' +
            pl + ' ' + (rb + SK) + ', ' +
            pl + ' ' + (rb + SIZE),
      'L ' + pl + ' ' + vh,
      'L 0 ' + vh,
      'Z',
    ].join(' ');

    screenshotVeil.style.clipPath = "path('" + path + "')";
  }

  function _ssRightClick(e) {
    e.preventDefault(); e.stopPropagation();
    exitScreenshotMode();
    _hideCursorBadge();
  }

  function enterScreenshotMode() {
    if (isScreenshotMode) return;
    _lastMode = 'ss';
    if (pickActive) exitPickMode();
    isScreenshotMode = true;
    _ssDragActive = false;
    _ssRecomputeVeilBounds();
    screenshotVeil.hidden = false;
    // Passthrough: keep pointer-events:none until the user starts a drag so
    // hover states (tooltips, dropdowns, popovers) remain visible while
    // aiming. mousedown is intercepted at the window level instead so we can
    // switch to auto just in time for the drag without triggering the page.
    screenshotVeil.style.pointerEvents = 'none';
    // L3: surface the panel boundary while drag is active so the user
    // sees the hard wall their selection can't cross.
    if (boundaryHint) boundaryHint.hidden = false;
    window.addEventListener('mousedown', _onSsWindowMouseDown, true);
    window.addEventListener('contextmenu', _ssRightClick, true);
    document.addEventListener('keydown', _ssKey, true);
    window.addEventListener('resize', _ssRecomputeVeilBounds);
    _installPanelPassthrough();
    _showCursorBadge('ss');
    _broadcastMode('screenshot');
  }

  function exitScreenshotMode() {
    isScreenshotMode = false;
    _ssDragActive = false;
    screenshotVeil.hidden = true;
    screenshotVeil.style.clipPath = '';
    screenshotVeil.style.pointerEvents = ''; // reset inline override
    screenshotSelection.hidden = true;
    screenshotVeil.classList.remove('has-selection');
    if (boundaryHint) boundaryHint.hidden = true;
    window.removeEventListener('mousedown', _onSsWindowMouseDown, true);
    window.removeEventListener('contextmenu', _ssRightClick, true);
    document.removeEventListener('mousemove', _ssMove, true);
    document.removeEventListener('mouseup',   _ssUp,   true);
    document.removeEventListener('keydown',   _ssKey,  true);
    window.removeEventListener('resize', _ssRecomputeVeilBounds);
    _uninstallPanelPassthrough();
    // Badge not hidden here — see exitPickMode comment above.
    _broadcastMode(null);
  }

  function _showCaptureError() {
    const el = document.createElement('div');
    el.style.cssText =
      'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);' +
      'background:#1a1a1a;color:#fff;font-size:13px;font-family:inherit;' +
      'padding:10px 16px;border-radius:8px;z-index:9999;pointer-events:none;' +
      'box-shadow:0 4px 12px rgba(0,0,0,0.3);white-space:nowrap;';
    el.textContent = 'Unable to capture this page. Please try again.';
    root.appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }

  // `opts.light` (element-pin capture): hide ONLY the overlays that sit on the
  // captured element — the dim veil and the spotlight. The SW crops the shot to
  // the element's rect, and Notate pushes the page content left of the panel,
  // so the side panel (right edge) and off-element pins never overlap the crop.
  // The old code hid the whole overlay host (every pin) + the panel iframe on
  // EVERY pin, which made the panel and all pins flicker on each capture while
  // the rail — never hidden — stayed put ("everything flickers except the
  // toolbar"). Light mode keeps the panel + pins visible. (B-31)
  //
  // Full mode (drag-region screenshots, or a cross-origin pin with no crop rect
  // → SW returns the full tab) still hides the whole host + panel for a clean
  // shot, since an arbitrary region / uncropped capture can include them.
  async function captureHidden(msg, opts) {
    const light = opts?.light === true;
    const restore = [];
    const hide = (el) => { if (el) { restore.push([el, el.style.visibility]); el.style.visibility = 'hidden'; } };
    if (light) {
      hide(veil);
      hide(spotlight);
    } else {
      hide(host);
      hide(document.getElementById('__notate_sidepanel_frame__'));
      hide(document.getElementById('__notate_fab__'));
    }
    // Double rAF ensures the hidden state is painted; the extra 50 ms gives
    // the GPU compositor time to flush before captureVisibleTab runs.
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise(r => setTimeout(r, 50));
    // Try/finally so the visibility restoration runs even if the SW
    // message rejects — otherwise an "Extension context invalidated"
    // here would leave the hidden UI invisible until reload.
    try {
      if (!_extensionContextAlive()) return null;
      return await chrome.runtime.sendMessage(msg);
    } catch (e) {
      if (String(e?.message || e).includes('Extension context invalidated')) return null;
      throw e;
    } finally {
      for (const [el, v] of restore) el.style.visibility = v;
    }
  }

  // Window-level mousedown interceptor for screenshot mode. Intercepts
  // before the page element so page buttons/links aren't activated.
  // Switches the veil to pointer-events:auto for the drag and starts it.
  function _onSsWindowMouseDown(e) {
    if (!isScreenshotMode) return;
    if (e.button !== 0) return;
    if (e.target?.closest?.('[data-notate-ui]')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    screenshotVeil.style.pointerEvents = 'auto';
    _ssStart(e);
  }

  let _ssX0 = 0, _ssY0 = 0;

  function _ssStart(e) {
    e.preventDefault(); e.stopPropagation();
    _ssDragActive = true;
    _hideCursorBadge(); // hide during drag; overlay is cleared before capture anyway
    _ssX0 = e.clientX; _ssY0 = e.clientY;
    Object.assign(screenshotSelection.style, {
      left: _ssX0 + 'px', top: _ssY0 + 'px', width: '0px', height: '0px',
    });
    screenshotSelection.hidden = false;
    // Hand the dim over to the selection's box-shadow so the rectangle
    // itself is the only un-dimmed area on the page.
    screenshotVeil.classList.add('has-selection');
    document.addEventListener('mousemove', _ssMove, true);
    document.addEventListener('mouseup',   _ssUp,   true);
  }

  function _ssMove(e) {
    e.preventDefault();
    const x = Math.min(e.clientX, _ssX0), y = Math.min(e.clientY, _ssY0);
    Object.assign(screenshotSelection.style, {
      left: x + 'px', top: y + 'px',
      width:  Math.abs(e.clientX - _ssX0) + 'px',
      height: Math.abs(e.clientY - _ssY0) + 'px',
    });
  }

  async function _ssUp(e) {
    e.preventDefault(); e.stopPropagation();
    document.removeEventListener('mousemove', _ssMove, true);
    document.removeEventListener('mouseup',   _ssUp,   true);
    const selLeft = Math.min(e.clientX, _ssX0), selTop = Math.min(e.clientY, _ssY0);
    const selW    = Math.abs(e.clientX - _ssX0), selH  = Math.abs(e.clientY - _ssY0);
    if (selW < 4 || selH < 4) {
      // L1: don't silently exit on a stray click. Flash a hint in the
      // cursor badge so the user knows what went wrong, then exit. The
      // label reverts to its mode default the next time the badge is
      // shown.
      try {
        _bLabel.hidden = false;
        _bLabel.textContent = 'Drag to capture an area';
        _bLabel.style.transition = 'opacity 600ms ease';
        _bLabel.style.opacity = '1';
        setTimeout(() => { _bLabel.style.opacity = '0'; }, 50);
        setTimeout(() => {
          _bLabel.style.transition = '';
          _bLabel.style.opacity = '';
        }, 700);
      } catch {}
      exitScreenshotMode();
      return;
    }

    exitScreenshotMode();
    try {
      _lastContextPack = typeof window.__notateCollectPageContextPack === 'function'
        ? window.__notateCollectPageContextPack() : null;
    } catch (_) { _lastContextPack = null; }

    const dw = document.documentElement.scrollWidth  || window.innerWidth;
    const dh = document.documentElement.scrollHeight || window.innerHeight;
    const anchor = {
      rectRatios: {
        x: (selLeft + window.scrollX) / dw,
        y: (selTop  + window.scrollY) / dh,
        w: selW / dw,
        h: selH / dh,
      },
      clickPoint: {
        x: selLeft + selW / 2 + window.scrollX,
        y: selTop  + selH / 2 + window.scrollY,
      },
    };
    // Iframe-aware screenshot capture: the SW captures the whole tab; the
    // crop rect must be in TOP-FRAME viewport coordinates. For same-origin
    // iframes we translate via frameElement; cross-origin frames fall back
    // to a full-tab capture (no crop) — see header comment.
    const _off = _frameOffsetInTopViewport();
    let _shotRect = { x: selLeft, y: selTop, width: selW, height: selH };
    let _omitRect = false;
    if (!IS_TOP_FRAME) {
      if (_off) {
        _shotRect = { x: selLeft + _off.x, y: selTop + _off.y, width: selW, height: selH };
      } else {
        // Known issue: cross-origin iframe → cannot determine our offset in
        // the top viewport, so we cannot tell the SW where to crop. Send no
        // rect; the SW returns the full-tab screenshot.
        _omitRect = true;
      }
    }
    const resp = await captureHidden({
      type: 'CAPTURE_SCREENSHOT',
      rect: _omitRect ? undefined : _shotRect,
      pad:  { top: 0, right: 0, bottom: 0, left: 0 },
      dpr:  window.devicePixelRatio || 1,
    });
    if (resp?.captureError) _showCaptureError();
    openComposer({
      anchor,
      target: null,
      screenshotDataUrl: resp?.dataUrl || null,
      clickClient: { x: selLeft + selW / 2, y: selTop + selH / 2 },
    });
  }

  function _ssKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      exitScreenshotMode();
      _hideCursorBadge();
    }
  }
  // ────────────────────────────────────────────────────────────────────────────

  // Tags where the picked element is essentially text — give the ring extra
  // breathing room so it doesn't hug the glyphs.
  const TEXT_TAGS = new Set([
    'h1','h2','h3','h4','h5','h6','p','span','a','label','strong','em','code',
    'small','kbd','b','i','u','sup','sub','mark','time','abbr','cite',
    'dt','dd','li','blockquote','q','figcaption','address',
  ]);
  // Uniform symmetric inset applied to every picked element's ring.
  const PAD_CONTAINER = { top: 4, right: 4, bottom: 4, left: 4 };

  function isTextLike(el) {
    if (!el) return false;
    if (TEXT_TAGS.has(el.tagName.toLowerCase())) return true;
    const r = el.getBoundingClientRect();
    return r.height < 32 || r.width < 32;
  }

  // Read the element's computed border-radius per corner so the highlighter
  // hugs its actual shape (pill, rounded-xl, full circle, etc.).
  function ringRadii(el) {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const parse = (s) => {
      if (!s) return 0;
      const px = s.match(/^([\d.]+)px/);
      if (px) return parseFloat(px[1]);
      const pct = s.match(/^([\d.]+)%/);
      if (pct) return (parseFloat(pct[1]) / 100) * Math.min(r.width, r.height);
      return 0;
    };
    return {
      tl: parse(cs.borderTopLeftRadius),
      tr: parse(cs.borderTopRightRadius),
      br: parse(cs.borderBottomRightRadius),
      bl: parse(cs.borderBottomLeftRadius),
    };
  }

  function elementFromPointThroughNotate(x, y) {
    // Briefly hide the overlay host AND any other Notate UI (sidepanel iframe,
    // etc.) so elementFromPoint sees the real page. Setting pointer-events:none
    // alone isn't enough: shadow-DOM children with pointer-events:auto cause
    // elementFromPoint to bubble up to the shadow host. display:none is hard
    // exclusion.
    const uis = Array.from(document.querySelectorAll('[data-notate-ui]'));
    const prev = uis.map(el => el.style.display);
    uis.forEach(el => { el.style.display = 'none'; });
    const el = document.elementFromPoint(x, y);
    uis.forEach((el, i) => { el.style.display = prev[i]; });
    return el;
  }

  function onPickMove(e) {
    const el = elementFromPointThroughNotate(e.clientX, e.clientY);

    // Over Notate's own UI: hide everything (ring, label, hint, spotlight).
    if (isNotateUI(el)) {
      hover.hidden = true; hoverLabel.hidden = true;
      pickHint.classList.remove('visible');
      veil.style.clipPath = '';
      return;
    }

    // Pick-hint removed: with Notate persistent and a dedicated Exit button
    // in the panel header, a floating tooltip following the cursor (including
    // into the side panel) just added noise. Keep the element in the DOM but
    // never make it visible.

    if (!el || el === document.documentElement || el === document.body || el === host) {
      hover.hidden = true; hoverLabel.hidden = true; return;
    }
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) {
      hover.hidden = true; hoverLabel.hidden = true; return;
    }
    const pad = PAD_CONTAINER;
    const rx1 = r.left - pad.left;
    const ry1 = r.top - pad.top;
    const rw = r.width + pad.left + pad.right;
    const rh = r.height + pad.top + pad.bottom;
    hover.hidden = false;
    hover.style.left = rx1 + 'px';
    hover.style.top = ry1 + 'px';
    hover.style.width = rw + 'px';
    hover.style.height = rh + 'px';
    hover._target = el;

    // Match the element's actual border-radius per corner. Add a small offset
    // so the ring's curve stays parallel to the element's curve through the
    // padding band. Clamp to half the smallest dimension to avoid overflow.
    const elRadii = ringRadii(el);
    const offset = Math.max(pad.left, pad.right, pad.top, pad.bottom);
    const maxR = Math.min(rw, rh) / 2;
    const tl = Math.min(elRadii.tl > 0 ? elRadii.tl + offset : 6, maxR);
    const tr = Math.min(elRadii.tr > 0 ? elRadii.tr + offset : 6, maxR);
    const br = Math.min(elRadii.br > 0 ? elRadii.br + offset : 6, maxR);
    const bl = Math.min(elRadii.bl > 0 ? elRadii.bl + offset : 6, maxR);
    hover.style.borderRadius = `${tl}px ${tr}px ${br}px ${bl}px`;

    // Notate mode: no dim overlay. The hover ring alone indicates the target;
    // we leave the rest of the page fully visible so the user can keep reading
    // / scrolling while the highlighter follows their cursor.
    // (dim-layer left in the DOM but never shown.)

    const { primary } = elementLabel(el);
    hoverLabel.hidden = false;
    hoverLabel.textContent = primary;
    // Position relative to the ring (not the bare element rect), and leave a
    // visible gap so the label feels like a label and not part of the frame.
    const LABEL_GAP = 6;
    const labelH = hoverLabel.offsetHeight || 22;
    const ringTop = ry1;
    const ringBottom = ry1 + rh;
    const labelTop = ringTop > labelH + LABEL_GAP + 8
      ? ringTop - labelH - LABEL_GAP
      : ringBottom + LABEL_GAP;
    const labelLeft = Math.max(8, Math.min(window.innerWidth - 200, rx1));
    hoverLabel.style.left = labelLeft + 'px';
    hoverLabel.style.top = labelTop + 'px';
  }

  // Pick-drop handler registered on window (capture phase) instead of the
  // veil, because the veil now has pointer-events:none so hover states reach
  // the page. stopImmediatePropagation prevents the page element from also
  // receiving the click; preventDefault blocks link/button default actions.
  async function _onPickClickWindow(e) {
    if (!pickActive) return;
    if (e.button !== 0) return;
    // Let clicks on Notate's own UI (panel iframe, toolbar) pass through.
    if (e.target?.closest?.('[data-notate-ui]')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (_inTransit) return;
    // Use elementFromPointThroughNotate (not raw elementFromPoint) so that
    // Notate shadow-DOM children (pin dots, hover ring) with pointer-events:auto
    // are excluded via the display:none shim — same as the onPickMove path.
    const el = elementFromPointThroughNotate(e.clientX, e.clientY) || hover._target;
    if (!el || el === host || el === document.documentElement || el === document.body || isNotateUI(el)) return;
    const anchor = {
      selector: selectorForElement(el),
      rectRatios: rectRatios(el),
      clickPoint: { x: e.clientX + window.scrollX, y: e.clientY + window.scrollY },
    };
    const target = elementMeta(el);
    try {
      _lastContextPack = typeof window.__notateCollectContextPack === 'function'
        ? window.__notateCollectContextPack(el) : null;
    } catch (_) { _lastContextPack = null; }
    exitPickMode();
    const r = el.getBoundingClientRect();
    // Iframe-aware: translate the element rect from iframe-viewport coords
    // into top-frame coords for the SW's captureVisibleTab crop. Cross-origin
    // iframes can't read their offset → omit rect, full-tab fallback.
    const _off2 = _frameOffsetInTopViewport();
    let _pickRect = { x: r.left, y: r.top, width: r.width, height: r.height };
    let _omitPickRect = false;
    if (!IS_TOP_FRAME) {
      if (_off2) {
        _pickRect = { x: r.left + _off2.x, y: r.top + _off2.y, width: r.width, height: r.height };
      } else {
        _omitPickRect = true;
      }
    }
    const resp = await captureHidden({
      type: 'CAPTURE_SCREENSHOT',
      selector: anchor.selector,
      rect: _omitPickRect ? undefined : _pickRect,
      pad: _omitPickRect ? undefined : target.padding,
      dpr: window.devicePixelRatio || 1,
    // Light hide when cropping to the clicked element's rect — keeps the panel
    // and existing pins from flickering on every pin. No rect (cross-origin
    // iframe → SW returns full tab) falls back to hiding the whole UI. (B-31)
    }, { light: !_omitPickRect });
    if (resp?.captureError) _showCaptureError();
    openComposer({
      anchor,
      target,
      screenshotDataUrl: resp?.dataUrl || null,
      clickClient: { x: e.clientX, y: e.clientY },
    });
  }

  function renderTargetChips(target, opts) {
    if (!target) return '';
    const all = [];
    all.push({ cls: 'tag-tag', label: target.tag });
    if (target.id) all.push({ cls: 'tag-id', label: target.id });
    if (target.testid) all.push({ cls: 'tag-testid', label: target.testid, title: 'data-testid' });
    const skip = new Set([target.id, target.testid].filter(Boolean));
    (target.semanticClasses || []).filter((c) => !skip.has(c)).forEach((c) => {
      all.push({ cls: 'tag-semantic', label: c, title: 'semantic class' });
    });
    const MAX = 2 + (opts?.extra || 0);
    const shown = all.slice(0, MAX);
    const rest = all.length - MAX;
    const tags = shown.map(({ cls, label, title }) =>
      `<span class="tag ${cls}"${title ? ` title="${title}"` : ''}>${escapeHtml(label)}</span>`
    );
    if (rest > 0) tags.push(`<span class="tag tag-semantic no-remove">+${rest}</span>`);
    return tags.join('');
  }

  // Module-level reference to the currently-open composer's `close()`
  // function. Lets setActive(false) and handleLocationChange dismiss the
  // composer without reaching into openComposer's closure. Null when no
  // composer is mounted.
  let _lastContextPack = null;
  let _composerCloseFn = null;
  // "⌘I / Ctrl+I to enhance" hint label (no icon) — reused in the initial HTML
  // and every time the hint-left element is restored to its default state.
  const _ENHANCE_KEY_LABEL = /Mac|iPhone|iPad/.test((navigator.platform || navigator.userAgent || '')) ? '⌘I' : 'Ctrl+I';
  const _ENHANCE_HINT_HTML = _ENHANCE_KEY_LABEL + ' to enhance';
  // True from the moment save() begins its FLIP-transit animation until
  // the wrap is torn down at the end of flight. Guards against a rapid
  // second pin-click stacking a new composer on top of the in-flight one
  // (H4) and tells the global Escape handler to stay out of the way
  // until the animation completes (M8).
  let _inTransit = false;

  // UI z-stack dip (notate:composer-state → sidepanel-frame). While a
  // composer is open OR a ghost flight is in the air, the rail dips to …645
  // and the panel iframe to …644 so this host (…646) — composer and ghost —
  // paints above both. The flight counter is load-bearing: save() used to
  // dispatch open:false immediately, which popped the rail/panel back above
  // the host while the ghost was mid-path, and the card visibly dove behind
  // the panel's edge and stuttered behind the rail. The dip must outlive
  // the ghost. Counter-based so rapid saves (overlapping flights + a fresh
  // composer) can't un-dip each other early.
  let _composerVisible = false;
  let _activeFlights = 0;
  function _syncUiDip() {
    window.dispatchEvent(new CustomEvent('notate:composer-state', {
      detail: { open: _composerVisible || _activeFlights > 0 },
    }));
  }

  // Pin-entrance bookkeeping. renderPins() rebuilds the whole layer on every
  // update, so without this every pin would replay its entrance on any
  // comment change. _seenPinIds tracks which ids have already appeared (per
  // URL) so only a genuinely new pin animates; _renderSeq is a latest-wins
  // guard against two overlapping renders both painting.
  let _renderSeq = 0;
  let _seenPinIds = new Set();
  let _lastPinsHref = '';

  // Live object URL for the recording preview (revoked when the next opens).
  let _composerVideoBlobUrl = null;
  async function openComposer({ anchor, target, screenshotDataUrl, videoDataUrl, videoMeta, clickClient }) {
    if (_inTransit) return;
    // If a previous composer is still mounted, tear it down first. Without
    // this guard a second pin-click during the composer's exit animation
    // would briefly stack two composers in the shadow DOM.
    if (_composerCloseFn) {
      try { _composerCloseFn(); } catch {}
      _composerCloseFn = null;
    }
    // Tell sidepanel-frame.js the composer is opening so it can dip the
    // toolbar's z-index beneath the pin-overlay host — otherwise the toolbar
    // (z-index 2147483647) sits on top of the composer (rendered inside
    // the host at 2147483646) and the user can't reach it.
    _composerVisible = true;
    _syncUiDip();
    const profile = await getProfileSafe();
    composerMount.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'composer';
    const left = Math.min(window.innerWidth - 376, Math.max(12, clickClient.x + 12));
    const top = Math.min(window.innerHeight - 420, Math.max(12, clickClient.y + 12));
    wrap.style.left = left + 'px';
    wrap.style.top = top + 'px';

    // Gate behind the `tracker_labels` flag. Off → no chips, no "+" button,
    // and the chips-row collapses entirely (the `(chips || addBtnHTML) ?`
    // ternary below already hides the wrapper when both are empty).
    const typeChips = _trackerLabelsEnabled ? renderTypographyChips(target) : '';
    const chips = _trackerLabelsEnabled
      ? renderTargetChips(target, { extra: typeChips ? 8 : 0 }) + typeChips
      : '';

    const _shownSkip = new Set([target?.id, target?.testid].filter(Boolean));
    const _allSemantic = (target?.semanticClasses || []).filter(c => !_shownSkip.has(c));
    const _allChips = [
      ...(target?.tag ? [{ v: target.tag, cls: 'tag-tag' }] : []),
      ...(target?.id ? [{ v: target.id, cls: 'tag-id' }] : []),
      ...(target?.testid ? [{ v: target.testid, cls: 'tag-testid' }] : []),
      ..._allSemantic.map(c => ({ v: c, cls: 'tag-semantic' })),
    ];
    const _pickerItems = [
      ..._allChips.slice(2),
      ...(target?.utilityClasses || []).map(c => ({ v: c, cls: 'tag-semantic' })),
    ];
    const pickerInnerHTML = _pickerItems.map(({ v, cls }) =>
      `<span class="tag ${cls}" data-pick="${escapeHtml(v)}" data-pick-cls="${cls}">${escapeHtml(v)}</span>`
    ).join('');
    const addBtnHTML = (_trackerLabelsEnabled && _pickerItems.length)
      ? `<button class="chips-add-btn has-items" type="button" title="Add tag"><svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.8" width="10" height="10"><line x1="5" y1="1" x2="5" y2="9"/><line x1="1" y1="5" x2="9" y2="5"/></svg></button>`
      : '';
    const rr = target?.radii;
    const pad = target?.padding;
    const padOff = pad ? Math.max(pad.top, pad.right, pad.bottom, pad.left) : 2;
    const or = (x) => Math.min(x + padOff, 8);
    const outerRadius = rr
      ? `${or(rr.tl)}px ${or(rr.tr)}px ${or(rr.br)}px ${or(rr.bl)}px`
      : `${or(5)}px`;
    const nopadRadius = rr
      ? `${rr.tl}px ${rr.tr}px ${rr.br}px ${rr.bl}px`
      : '5px';
    const imgMarkup = `<img src="${screenshotDataUrl}" alt="" style="display:block;max-height:112px;max-width:100%;object-fit:contain;border-radius:${pad ? outerRadius : nopadRadius};box-shadow:0 2px 20px rgba(0,0,0,0.08)">`;
    // Screen recording (§3): the media slot shows a looping <video> instead of
    // the screenshot <img>. Autoplay + loop + muted for a silent preview; a
    // click on the frame toggles play/pause (wired after mount). No native
    // controls — the frame itself is the affordance. The `.composer-duration-chip`
    // sits absolute inside .shot (which is position:relative in pin-overlay.css)
    // — updated with the clip's actual length when metadata loads, hidden
    // until then so it doesn't flash a "0:00" placeholder. Both corner badges
    // share the same 24px height (line-height:22px + 1px border on the chip
    // to visually match the button's box-sized 24px) and sit at the top
    // corners — bottom corners can get crowded by content in the frame itself.
    const videoMarkup =
      // Fill the media slot edge-to-edge (no letterbox padding). src is set to a
      // blob URL after mount — a multi-MB webm as a data: URL often fails to
      // decode in <video> and renders blank; a blob URL is reliable.
      `<div class="composer-video-wrap" style="position:relative;display:block;width:100%">` +
      `<video class="composer-video" autoplay loop muted playsinline style="display:block;width:100%;height:auto;max-width:100%;cursor:pointer"></video>` +
      // TV-style mute toggle: autoplay forces muted, so it opens muted; click to
      // hear the recording's audio, click again to mute. Icon reflects state.
      `<button class="composer-mute-btn" type="button" aria-label="Unmute" style="position:absolute;left:8px;top:8px;display:flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:none;border-radius:9999px;background:rgba(0,0,0,0.45);color:#fff;cursor:pointer;transition:background 120ms ease;box-sizing:border-box;"></button>` +
      `<span class="composer-duration-chip" hidden style="position:absolute;right:8px;top:8px;height:24px;padding:0 8px;display:inline-flex;align-items:center;border-radius:9999px;background:rgba(0,0,0,0.45);color:#fff;font:500 11px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-variant-numeric:tabular-nums;pointer-events:none;box-sizing:border-box;"></span>` +
      `</div>`;
    wrap.innerHTML = `
      <div class="stack">
        ${videoDataUrl ? `
          <div class="shot shot-video">
            ${videoMarkup}
          </div>
        ` : screenshotDataUrl ? `
          <div class="shot">
            ${imgMarkup}
          </div>
        ` : ''}
        <div class="composer-content">
          ${(chips || addBtnHTML) ? `
            <div class="chips-row">
              <div class="footer-chips">${chips}${addBtnHTML}</div>
              ${pickerInnerHTML ? `<div class="chips-picker hidden"><input class="chips-search" type="text" placeholder="Search…" autocomplete="off"><div class="chips-picker-items">${pickerInnerHTML}</div></div>` : ''}
            </div>
          ` : ''}
          <input class="composer-title" type="text" placeholder="Title" maxlength="80" spellcheck="true" autocorrect="on" autocapitalize="sentences">
          <textarea class="composer-desc" placeholder="Description" spellcheck="true" autocorrect="on" autocapitalize="sentences"></textarea>
          <div class="enhance-view" hidden>
            <p class="enhance-original"></p>
            <p class="enhance-new"></p>
          </div>
          <div class="composer-footer">
            <span class="hint hint-left">${_ENHANCE_HINT_HTML}</span>
            <span class="hint">Enter to save</span>
          </div>
        </div>
      </div>
    `;
    composerMount.appendChild(wrap);

    // §3: click the recording preview to toggle play/pause. It autoplays muted
    // on open; a click pauses, another resumes. No separate controls.
    const composerVideoEl = wrap.querySelector('.composer-video');
    if (composerVideoEl) {
      // Render from a blob URL, not the raw data: URL — large webm data URLs
      // frequently fail to decode in <video> (blank grey frame). Revoke the
      // previous one so at most one blob URL is live at a time.
      if (videoDataUrl) {
        try {
          if (_composerVideoBlobUrl) URL.revokeObjectURL(_composerVideoBlobUrl);
          const comma = videoDataUrl.indexOf(',');
          const meta = videoDataUrl.slice(0, comma);
          const mime = (meta.match(/data:(.*?);base64/) || [])[1] || 'video/webm';
          const bin = atob(videoDataUrl.slice(comma + 1));
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          _composerVideoBlobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
          composerVideoEl.src = _composerVideoBlobUrl;
        } catch (_) {
          composerVideoEl.src = videoDataUrl; // fallback to the data URL
        }
      }
      composerVideoEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (composerVideoEl.paused) composerVideoEl.play().catch(() => {});
        else composerVideoEl.pause();
      });

      // TV-style sound toggle. Video opens muted (autoplay requires it); the
      // corner button unmutes so the recording's audio is heard, and toggles
      // back to muted — the icon reflects the current state.
      const muteBtn = wrap.querySelector('.composer-mute-btn');
      if (muteBtn) {
        const SVG_HEAD = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
        const ICON_MUTED = SVG_HEAD + '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/></svg>';
        const ICON_ON = SVG_HEAD + '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
        const renderMute = () => {
          muteBtn.innerHTML = composerVideoEl.muted ? ICON_MUTED : ICON_ON;
          muteBtn.setAttribute('aria-label', composerVideoEl.muted ? 'Unmute recording' : 'Mute recording');
        };
        renderMute();
        muteBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          composerVideoEl.muted = !composerVideoEl.muted;
          // Unmuting: make sure it's actually playing so audio is audible.
          if (!composerVideoEl.muted && composerVideoEl.paused) composerVideoEl.play().catch(() => {});
          renderMute();
        });
        muteBtn.addEventListener('mouseenter', () => { muteBtn.style.background = 'rgba(0,0,0,0.6)'; });
        muteBtn.addEventListener('mouseleave', () => { muteBtn.style.background = 'rgba(0,0,0,0.45)'; });
      }
      // NOTATE-028: MediaRecorder webm has no valid container duration, so
      // <video>.duration reads Infinity/NaN until the whole file is buffered.
      // A wrong duration makes the native progress bar mis-scale (races to the
      // end while playback keeps going) and hides the duration chip. Force
      // Chrome to compute the real duration: seek far past the end, then on the
      // resulting durationchange reset to 0. Once repaired, `_durationReady`
      // resolves so the chip (and any progress UI) reads the corrected value.
      let _durationRepairArmed = false;
      const repairDuration = () => {
        const d = composerVideoEl.duration;
        if (isFinite(d) && d > 0) return; // already valid — nothing to do
        if (_durationRepairArmed) return;
        _durationRepairArmed = true;
        const onDurationChange = () => {
          if (composerVideoEl.duration === Infinity || isNaN(composerVideoEl.duration)) return;
          composerVideoEl.removeEventListener('durationchange', onDurationChange);
          // Rewind back to the start after the forced seek exposed the length.
          try { composerVideoEl.currentTime = 0; } catch (_) {}
          updateChip();
        };
        composerVideoEl.addEventListener('durationchange', onDurationChange);
        // A finite-but-absurd time makes Chrome seek to the last buffered frame
        // and report the true duration (1e101 is the widely-used sentinel).
        try { composerVideoEl.currentTime = 1e101; } catch (_) {}
      };

      const chipEl = wrap.querySelector('.composer-duration-chip');
      const updateChip = () => {
        if (!chipEl) return;
        const d = composerVideoEl.duration;
        if (!isFinite(d) || d <= 0) return;
        const total = Math.max(0, Math.round(d));
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        const ss = String(s).padStart(2, '0');
        chipEl.textContent = h > 0
          ? `${h}:${String(m).padStart(2, '0')}:${ss}`
          : `${m}:${ss}`;
        chipEl.hidden = false;
      };

      composerVideoEl.addEventListener('loadedmetadata', () => {
        const d = composerVideoEl.duration;
        if (!isFinite(d) || d <= 0) repairDuration();
        else updateChip();
      });
    }

    const footerChipsEl = wrap.querySelector('.footer-chips');

    function attachChipRemoveBtn(chip) {
      const btn = document.createElement('button');
      btn.className = 'tag-remove';
      btn.type = 'button';
      btn.title = 'Remove';
      btn.textContent = '×';
      chip.appendChild(btn);

      const M = window.NotateMotion;
      const SPRING = { type: 'spring', stiffness: 400, damping: 22, mass: 0.6 };
      chip.addEventListener('mouseenter', () => {
        btn.style.display = 'flex';
        if (M?.animate) {
          M.animate(btn, { opacity: [0, 0.5], scale: [0.4, 1], width: ['0px', '10px'], marginLeft: ['0px', '3px'] }, SPRING);
        } else {
          btn.style.opacity = '0.5';
          btn.style.width = '10px';
          btn.style.marginLeft = '3px';
        }
      });
      chip.addEventListener('mouseleave', () => {
        if (M?.animate) {
          M.animate(btn, { opacity: [null, 0], scale: [null, 0.4], width: [null, '0px'], marginLeft: [null, '0px'] }, { duration: 0.09, ease: 'ease-in' })
            .then(() => { btn.style.display = 'none'; });
        } else {
          btn.style.display = 'none';
          btn.style.width = '0';
          btn.style.marginLeft = '0';
        }
      });

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const label = chip.childNodes[0]?.textContent?.trim() ?? '';
        const cls = [...chip.classList].filter(c => c !== 'tag' && c !== 'no-remove').join(' ');
        chip.remove();
        let pickerEl = wrap.querySelector('.chips-picker');
        let addBtnEl = wrap.querySelector('.chips-add-btn');
        if (!pickerEl) {
          pickerEl = document.createElement('div');
          pickerEl.className = 'chips-picker hidden';
          const chipsRow = wrap.querySelector('.chips-row');
          if (chipsRow) {
            const searchEl = document.createElement('input');
            searchEl.className = 'chips-search';
            searchEl.type = 'text';
            searchEl.placeholder = 'Search…';
            searchEl.autocomplete = 'off';
            pickerEl.appendChild(searchEl);
            const itemsDiv = document.createElement('div');
            itemsDiv.className = 'chips-picker-items';
            pickerEl.appendChild(itemsDiv);
            chipsRow.appendChild(pickerEl);
          }
          setupPickerClicks(pickerEl);
          setupPickerSearch(pickerEl);
        }
        if (!addBtnEl) {
          addBtnEl = document.createElement('button');
          addBtnEl.className = 'chips-add-btn has-items';
          addBtnEl.type = 'button';
          addBtnEl.title = 'Add tag';
          addBtnEl.innerHTML = `<svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.8" width="10" height="10"><line x1="5" y1="1" x2="5" y2="9"/><line x1="1" y1="5" x2="9" y2="5"/></svg>`;
          footerChipsEl.appendChild(addBtnEl);
          addBtnEl.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const p = wrap.querySelector('.chips-picker');
            const a = wrap.querySelector('.chips-add-btn');
            const willOpen = p.classList.contains('hidden');
            if (willOpen) openPicker(p);
            else closePicker(p);
            a.classList.toggle('open', willOpen);
          });
        }
        const item = document.createElement('span');
        item.className = `tag ${cls}`;
        item.dataset.pick = label;
        item.dataset.pickCls = cls;
        item.textContent = label;
        const itemsContainer = pickerEl.querySelector('.chips-picker-items') || pickerEl;
        itemsContainer.appendChild(item);
        addBtnEl.classList.add('has-items');
        closePicker(pickerEl);
        addBtnEl.classList.remove('open');
      });
    }

    // Animate the picker into existence: container scales up + fades in,
    // search input slides in from -4px, chip items stagger in one after
    // another. Uses the Web Animations API directly so we don't rely on the
    // optional NotateMotion shim.
    function openPicker(pickerEl) {
      if (!pickerEl) return;
      const closingMidflight = !!pickerEl._closeAnim;
      if (!closingMidflight && !pickerEl.classList.contains('hidden')) return;
      // Cancel any in-flight close animation so a rapid re-open lands clean.
      pickerEl._closeAnim?.cancel?.();
      pickerEl._closeAnim = null;
      pickerEl.classList.remove('hidden');
      const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
      pickerEl.animate(
        [
          { opacity: 0, transform: 'translateY(-4px) scale(0.96)' },
          { opacity: 1, transform: 'translateY(0) scale(1)' },
        ],
        { duration: 180, easing: EASE, fill: 'both' },
      );
      const search = pickerEl.querySelector('.chips-search');
      if (search) {
        search.animate(
          [
            { opacity: 0, transform: 'translateY(-4px)' },
            { opacity: 1, transform: 'translateY(0)' },
          ],
          { duration: 200, easing: EASE, fill: 'both', delay: 30 },
        );
      }
      const items = pickerEl.querySelectorAll('.chips-picker-items > [data-pick]');
      items.forEach((item, i) => {
        item.animate(
          [
            { opacity: 0, transform: 'translateY(4px) scale(0.78)' },
            { opacity: 1, transform: 'translateY(0) scale(1)' },
          ],
          {
            duration: 240,
            delay: 60 + i * 22,
            easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)', // soft overshoot
            fill: 'both',
          },
        );
      });
    }

    function closePicker(pickerEl) {
      if (!pickerEl || pickerEl.classList.contains('hidden')) return;
      const EASE = 'cubic-bezier(0.4, 0, 1, 1)';
      const anim = pickerEl.animate(
        [
          { opacity: 1, transform: 'translateY(0) scale(1)' },
          { opacity: 0, transform: 'translateY(-4px) scale(0.97)' },
        ],
        { duration: 130, easing: EASE, fill: 'both' },
      );
      pickerEl._closeAnim = anim;
      anim.onfinish = () => {
        if (pickerEl._closeAnim === anim) {
          pickerEl.classList.add('hidden');
          pickerEl._closeAnim = null;
        }
      };
    }

    function setupPickerSearch(pickerEl) {
      const searchEl = pickerEl.querySelector('.chips-search');
      if (!searchEl) return;
      searchEl.addEventListener('input', () => {
        const q = searchEl.value.toLowerCase();
        pickerEl.querySelectorAll('[data-pick]').forEach(item => {
          item.style.display = item.dataset.pick.toLowerCase().includes(q) ? '' : 'none';
        });
      });
      searchEl.addEventListener('click', e => e.stopPropagation());
      searchEl.addEventListener('keydown', e => e.stopPropagation());
    }

    function setupPickerClicks(pickerEl) {
      pickerEl.addEventListener('click', (e) => {
        const item = e.target.closest('[data-pick]');
        if (!item) return;
        e.stopPropagation();
        const addBtnEl = wrap.querySelector('.chips-add-btn');
        const chip = document.createElement('span');
        chip.className = `tag ${item.dataset.pickCls}`;
        chip.textContent = item.dataset.pick;
        footerChipsEl.insertBefore(chip, addBtnEl);
        attachChipRemoveBtn(chip);
        item.remove();
        const itemsContainer = pickerEl.querySelector('.chips-picker-items') || pickerEl;
        if (!itemsContainer.querySelector('[data-pick]')) {
          addBtnEl?.classList.remove('has-items', 'open');
        } else {
          addBtnEl?.classList.remove('open');
        }
        closePicker(pickerEl);
      });
    }

    const addBtn = wrap.querySelector('.chips-add-btn');
    const picker = wrap.querySelector('.chips-picker');
    if (footerChipsEl) {
      if (addBtn) {
        addBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const p = wrap.querySelector('.chips-picker');
          if (!p) return;
          const willOpen = p.classList.contains('hidden');
          if (willOpen) openPicker(p);
          else closePicker(p);
          addBtn.classList.toggle('open', willOpen);
        });
      }
      if (picker) { setupPickerClicks(picker); setupPickerSearch(picker); }
      const closeOnOutside = (e) => {
        if (!wrap.contains(e.target)) {
          const p = wrap.querySelector('.chips-picker');
          if (p) closePicker(p);
          wrap.querySelector('.chips-add-btn')?.classList.remove('open');
        }
      };
      document.addEventListener('click', closeOnOutside);
      wrap._cleanupPicker = () => document.removeEventListener('click', closeOnOutside);
      footerChipsEl.querySelectorAll('.tag:not(.no-remove)').forEach(chip => attachChipRemoveBtn(chip));

    }

    const titleInput = wrap.querySelector('.composer-title');
    const ta = wrap.querySelector('textarea');
    const hint = wrap.querySelector('.composer-footer .hint:not(.hint-left)');
    const hintLeft = wrap.querySelector('.composer-footer .hint-left');
    const enhanceView = wrap.querySelector('.enhance-view');
    const enhanceOriginalEl = wrap.querySelector('.enhance-original');
    const enhanceNewEl = wrap.querySelector('.enhance-new');
    const updateHint = () => {
      // Enhance works off the whole ticket, so show the hint when EITHER the
      // title or description has content.
      const hasText = !!(ta.value.trim() || titleInput.value.trim());
      if (hasText && _aiEnhanceEnabled) hintLeft.classList.add('visible');
      else hintLeft.classList.remove('visible');
      // Right hint is always "Enter to save".
      hint.textContent = 'Enter to save';
    };
    ta.addEventListener('input', updateHint);
    titleInput.addEventListener('input', updateHint);
    const M = window.NotateMotion;
    if (M && typeof M.animate === 'function') {
      M.animate(
        wrap,
        { opacity: [0, 1], y: [20, 0], scale: [0.82, 1] },
        { type: 'spring', stiffness: 300, damping: 20, mass: 0.9 },
      );
    } else {
      wrap.classList.add('mount-in');
      window.setTimeout(() => wrap.classList.remove('mount-in'), 620);
    }
    setTimeout(() => titleInput.focus(), 0);

    let closing = false;
    const close = () => {
      if (closing) return;
      closing = true;
      // Abort any in-flight writing-improvement request on composer unmount.
      try { if (_enhanceAbort) _enhanceAbort.abort(); } catch {}
      _enhanceAbort = null;
      document.removeEventListener('mousedown', onOutside, true);
      // Restore the toolbar's z-index now that the composer is going away
      // (unless a ghost flight is still in the air — _syncUiDip counts both).
      _composerVisible = false;
      _syncUiDip();
      // Release the module-level handle so subsequent setActive(false) /
      // location-change calls don't try to re-close this composer.
      if (_composerCloseFn === close) _composerCloseFn = null;
      const M = window.NotateMotion;
      const done = () => {
        composerMount.innerHTML = '';
        // Notate stays on after the composer closes (whether the user
        // saved or cancelled): re-enter whichever capture mode they came
        // from so consecutive captures are sticky. Without this, every
        // screenshot dropped the user back to a normal cursor and they
        // had to click the toolbar icon again to take another. The pin
        // path was already wired below; the `_lastMode === 'ss'` branch
        // handles the screenshot case.
        if (isActive && isSelecting && !pickActive) enterPickMode();
        else if (isActive && _lastMode === 'ss' && !isScreenshotMode) enterScreenshotMode();
      };
      if (M && typeof M.animate === 'function') {
        M.animate(
          wrap,
          { opacity: [1, 0], y: [0, 20], scale: [1, 0.82] },
          { type: 'spring', stiffness: 300, damping: 20, mass: 0.9 },
        ).finished.then(done, done);
      } else {
        wrap.classList.remove('mount-in', 'shake');
        void wrap.offsetWidth;
        wrap.classList.add('mount-out');
        window.setTimeout(done, 180);
      }
    };
    // Publish for external dismissal (setActive(false), navigation).
    _composerCloseFn = close;

    const save = (opts) => {
      const quickSendToTracker = !!(opts && opts.quickSendToTracker);
      window.__notateLastSave = Date.now();
      // §3: notes are optional for recordings — never block an empty submit.
      // Default the title to "Recording" (mirrors "Screenshot") so save always
      // has a title even when the user typed nothing.
      const title = titleInput.value.trim() || (videoDataUrl ? 'Recording' : screenshotDataUrl ? 'Screenshot' : '');
      if (!title) { titleInput.focus(); return; }
      const description = ta.value.trim();
      const text = title + (description ? '\n\n' + description : '');
      if (closing) return;
      if (_inTransit) return;
      closing = true;
      _inTransit = true;
      // No cross-document transit. The composer confirms in place (a calm
      // settle + flat fade, below), capture re-arms immediately on commit, and
      // the saved comment surfaces as a pin on the page (renderPins on
      // COMMENTS_UPDATED) and as a card in the panel list (its own mount fade)
      // — each in its own document, nothing flies between them.
      try {
        const contextPack = _lastContextPack;
        _lastContextPack = null;
        const payload = { title, description, text, anchor, target, screenshotDataUrl, url: location.href, contextPack };
        // §4.3: the SW moves videoDataUrl into IndexedDB and stamps videoId on
        // the stored comment. videoMeta carries mime/filename/size for the store.
        if (videoDataUrl) {
          payload.videoDataUrl = videoDataUrl;
          payload.videoMimeType = videoMeta?.mimeType || 'video/webm';
          payload.videoFilename = videoMeta?.filename || `notate-recording-${Date.now()}.webm`;
          payload.videoSizeBytes = videoMeta?.sizeBytes || 0;
        }
        // The composer is committing, but the z-stack dip must persist for
        // the ghost flight — the flight counter below keeps it held until
        // onFinished. Without this the panel/rail pop above the host at
        // T=0 and the ghost flies behind them.
        _composerVisible = false;
        _activeFlights++;
        _syncUiDip();
        // Hand dismissal off to a remover for the fading wrap. If the user
        // opens the next composer (or the panel dismisses this one) before the
        // fade finishes, openComposer's teardown — and setActive(false) — now
        // remove it cleanly instead of letting two composers briefly coexist.
        // Capture still re-arms immediately (no _inTransit gate on the click),
        // so the shutter stays fast.
        const dismiss = () => { try { wrap.remove(); } catch {} };
        if (_composerCloseFn === close) _composerCloseFn = dismiss;
        document.removeEventListener('mousedown', onOutside, true);

        // Re-arm capture immediately on commit (decoupled from the exit
        // animation) so back-to-back captures feel like a camera shutter. The
        // exiting composer is made non-interactive so it can't swallow the
        // next pin's click while it fades.
        _inTransit = false;
        wrap.style.pointerEvents = 'none';
        ta.style.caretColor = 'transparent';
        if (isActive && isSelecting && !pickActive) {
          try { enterPickMode(); } catch {}
        } else if (isActive && _lastMode === 'ss' && !isScreenshotMode) {
          try { enterScreenshotMode(); } catch {}
        }

        // Shared-element departure: commit lift (scale 1 → 1.03, shadow
        // deepens, accent border — the tactile save ack), then a lightweight
        // ghost flies from the card's rect to the panel's page-facing edge
        // while the original fades out underneath it. launchCardFlight
        // computes the flight descriptor synchronously so the SAVE_COMMENT
        // below carries it in the same tick — the SW echoes it on the add
        // broadcast and the panel plays the arrival half at flight.eta.
        // The pin still lands via COMMENTS_UPDATED → renderPins, decoupled
        // from the flight (timing is king; the pin pops on its own clock).
        wrap.classList.remove('mount-in', 'shake', 'mount-out');
        const flight = launchCardFlight({
          wrap,
          layer: flightLayer,
          title,
          allowGhost: IS_TOP_FRAME,
          onDeparted: () => {
            dismiss();
            if (_composerCloseFn === dismiss) _composerCloseFn = null;
          },
          onFinished: () => {
            _activeFlights = Math.max(0, _activeFlights - 1);
            _syncUiDip();
          },
        });
        if (_extensionContextAlive()) {
          chrome.runtime.sendMessage({ type: 'SAVE_COMMENT', quickSendToTracker, comment: payload, flight })
            .catch(() => { /* context invalidated mid-save — page needs reload */ });
        }
      } catch (err) {
        _inTransit = false;
        // The flight never launched (or died synchronously) — onFinished
        // won't fire, so release its dip hold here or the rail/panel stay
        // dipped below the host forever.
        _activeFlights = Math.max(0, _activeFlights - 1);
        _composerVisible = false;
        _syncUiDip();
        try { composerMount.innerHTML = ''; } catch {}
        throw err;
      }
    };

    const SHINE_MS = 1100;
    let shineStartTimer = 0, shineEndTimer = 0, shakeTimer = 0;
    const _clearNudgeTimers = () => {
      clearTimeout(shineStartTimer);
      clearTimeout(shineEndTimer);
      clearTimeout(shakeTimer);
      shineStartTimer = shineEndTimer = shakeTimer = 0;
    };
    const nudge = () => {
      _clearNudgeTimers();
      hint?.classList.remove('shine');
      const M = window.NotateMotion;
      let shakeMs = 420;
      if (M && typeof M.animate === 'function') {
        M.animate(
          wrap,
          { x: [0, -6, 6, -4, 3, -2, 0] },
          { duration: 0.42, ease: [0.36, 0, 0.66, 1] },
        );
      } else {
        wrap.classList.remove('shake');
        void wrap.offsetWidth;
        wrap.classList.add('shake');
        shakeTimer = window.setTimeout(() => wrap.classList.remove('shake'), shakeMs);
      }
      shineStartTimer = window.setTimeout(() => {
        hint?.classList.add('shine');
        shineEndTimer = window.setTimeout(
          () => hint?.classList.remove('shine'),
          SHINE_MS + 40,
        );
      }, shakeMs);
    };
    // SPA route changes that don't unload still trigger beforeunload-less
    // teardown only via close()/save(). But on a real unload we leak the
    // timer IDs unless we clear here — cheap insurance against pending
    // setTimeout work firing into a torn-down composer.
    const _onUnload = () => _clearNudgeTimers();
    window.addEventListener('beforeunload', _onUnload);

    const onOutside = (ev) => {
      const path = ev.composedPath();
      if (path.includes(wrap)) return;
      if (titleInput.value.trim() === '' && ta.value.trim() === '') {
        close();
      } else {
        nudge();
      }
    };
    // mousedown runs before click handlers and works across shadow boundaries.
    setTimeout(() => document.addEventListener('mousedown', onOutside, true), 0);

    const ENHANCE_V = 2;

    const startEnhanceV1 = (enhanced) => {
      hintLeft.classList.remove('enhancing');
      ta.disabled = false;
      ta.value = '';
      ta.style.opacity = '1';
      let i = 0;
      const type = () => {
        if (i < enhanced.length) { ta.value += enhanced[i++]; setTimeout(type, 18); }
        else { ta.focus(); updateHint(); }
      };
      type();
    };

    // Field-aware suggestion preview. Hides BOTH fields and shows ONLY the
    // field(s) enhance actually produced — a description-only enhance previews
    // just the new title (the untouched description is NOT re-rendered, so it
    // never looks rewritten); improve_both previews both. This flow fills/edits,
    // it never deletes, so there's no struck-through "before". Hiding the fields
    // keeps the confirm keys (Enter/Backspace) from being mistaken for editing.
    // On accept it writes the resolved values back.
    const startTicketEnhance = ({ origTitle, origDesc, newTitle, newDesc }) => {
      const finalTitle = newTitle != null ? newTitle : origTitle;
      const finalDesc = newDesc != null ? newDesc : origDesc;
      // Only the freshly-produced fields go in the preview. An unchanged field
      // must not be re-typed — that's what read as a "rewrite".
      const previewParts = [];
      if (newTitle != null) previewParts.push(newTitle);
      if (newDesc != null) previewParts.push(newDesc);
      hintLeft.classList.remove('enhancing');
      titleInput.disabled = false; ta.disabled = false;
      ta.style.opacity = '1'; titleInput.style.opacity = '1';
      titleInput.style.display = 'none';
      ta.style.display = 'none';
      const _staleActions = enhanceView.querySelector('.enhance-actions');
      if (_staleActions) _staleActions.remove();
      // No strikethrough "before" — show the result only.
      enhanceOriginalEl.style.display = 'none';
      enhanceOriginalEl.textContent = '';
      enhanceNewEl.textContent = '';
      enhanceView.hidden = false;
      enhanceView.scrollTop = enhanceView.scrollHeight;

      const full = previewParts.join('\n\n');
      let i = 0;
      const type = () => {
        if (i < full.length) {
          enhanceNewEl.textContent += full[i++];
          enhanceView.scrollTop = enhanceView.scrollHeight;
          setTimeout(type, 12);
        } else {
          hintLeft.textContent = 'Backspace to keep your draft';
          hintLeft.classList.add('visible');

          const teardown = (accept) => {
            enhanceView.hidden = true;
            enhanceOriginalEl.style.display = '';
            titleInput.style.display = '';
            ta.style.display = '';
            if (accept) { titleInput.value = finalTitle; ta.value = finalDesc; }
            hintLeft.innerHTML = _ENHANCE_HINT_HTML;
            ta.focus();
            updateHint();
            enhancing = false;
            _enhanceAbort = null;
          };

          // Enter = accept the suggestion AND save; Backspace/Esc = keep the draft.
          const onConfirmKey = (ev) => {
            if (ev.key === 'Enter') {
              ev.preventDefault(); ev.stopPropagation();
              document.removeEventListener('keydown', onConfirmKey, true);
              teardown(true);
              save();
              return;
            }
            if (ev.key === 'Backspace' || ev.key === 'Escape') {
              ev.preventDefault(); ev.stopPropagation();
              document.removeEventListener('keydown', onConfirmKey, true);
              teardown(false);
            }
          };
          document.addEventListener('keydown', onConfirmKey, true);
        }
      };
      type();
    };

    let enhancing = false;
    /** @type {AbortController|null} */
    let _enhanceAbort = null;

    // Transient inline status in the footer (unsupported / error / non-English).
    // Takes over the footer briefly, then reverts to the normal hints.
    const enhanceMessage = (txt) => {
      hintLeft.classList.remove('enhancing');
      hint.style.display = 'none';
      hintLeft.textContent = txt;
      hintLeft.classList.add('visible', 'enhance-msg');
      setTimeout(() => {
        if (!hintLeft.classList.contains('enhance-msg')) return;
        hintLeft.classList.remove('enhance-msg');
        hint.style.display = '';
        hintLeft.innerHTML = _ENHANCE_HINT_HTML;
        updateHint();
      }, 4500);
    };

    // Field-aware AI enhance (⌘/Ctrl+I). Only two paths — it never generates a
    // description from a title (that produces AI slop):
    //   • description only  → condense it into a title;
    //   • both filled       → light-touch polish (spelling, grammar, slight
    //                          sentence formation) — never a full rewrite;
    //   • title only        → no-op (a calm inline hint); enhance won't invent a
    //                          description.
    // Cloud-only (SW → ENHANCE_TICKET → Groq edge fn); no on-device path, so
    // offline surfaces as a calm inline message and the draft is kept. Never
    // overwrites without the user accepting the preview.
    const resolveEnhanceTask = () => {
      const t = titleInput.value.trim();
      const d = ta.value.trim();
      if (!t && !d) return null;          // nothing to work with
      if (!t && d) return 'generate_title';
      if (t && !d) return 'title_only';   // title alone → enhance won't invent a description
      return 'improve_both';              // both filled → light polish only
    };
    const runAdaptiveEnhance = async () => {
      if (enhancing) return; // dedupe repeated triggers while one is active
      const task = resolveEnhanceTask();
      if (!task) return;
      if (task === 'title_only') {
        // Title alone — enhance only ever drafts a title from a description, so
        // there is nothing to do here. Leave the draft untouched.
        enhanceMessage('Add a description — enhance drafts the title from it.');
        return;
      }
      const origTitle = titleInput.value;
      const origDesc = ta.value;
      enhancing = true;
      titleInput.disabled = true;
      ta.disabled = true;
      titleInput.style.opacity = '0.45';
      ta.style.opacity = '0.45';
      hintLeft.classList.remove('enhance-msg');
      hint.style.display = '';
      hintLeft.textContent = 'Enhancing…';
      hintLeft.classList.add('visible', 'enhancing');

      let cancelled = false;
      _enhanceAbort = { abort() { cancelled = true; } };

      const restore = () => {
        hintLeft.classList.remove('enhancing');
        titleInput.disabled = false;
        ta.disabled = false;
        titleInput.style.opacity = '1';
        ta.style.opacity = '1';
        if (!closing) ta.focus();
        enhancing = false;
        _enhanceAbort = null;
      };

      let resp;
      try {
        resp = await chrome.runtime.sendMessage({ type: 'ENHANCE_TICKET', task, title: origTitle, description: origDesc });
      } catch (_) {
        resp = { ok: false, code: 'error' };
      }
      if (cancelled || closing) { restore(); return; }

      const newTitle = resp && resp.ok && typeof resp.title === 'string' && resp.title.trim() ? resp.title : null;
      const newDesc = resp && resp.ok && typeof resp.description === 'string' && resp.description.trim() ? resp.description : null;
      if (resp && resp.ok && (newTitle || newDesc)) {
        hintLeft.classList.remove('enhancing', 'enhance-msg');
        // Preview — does NOT replace the draft until the user accepts.
        startTicketEnhance({ origTitle, origDesc, newTitle, newDesc });
        // `enhancing` is cleared inside startTicketEnhance's teardown.
        return;
      }

      restore();
      const code = resp && resp.code;
      if (code === 'unavailable' || code === 'timeout') {
        enhanceMessage('Enhance needs a connection right now. Your draft has been kept.');
      } else if (code === 'rate_limited') {
        enhanceMessage('Too many requests — try again in a moment. Your draft has been kept.');
      } else if (code === 'non_english') {
        enhanceMessage('Enhance currently supports English. Your draft has been kept.');
      } else {
        enhanceMessage('Could not enhance the ticket. Your draft has been kept.');
        // Sanitized, content-free local log — never the ticket text.
        try { console.warn('[Notate] enhance failed:', code || 'error'); } catch {}
      }
    };

    titleInput.addEventListener('keydown', (ev) => {
      if ((ev.key === 'i' || ev.key === 'I') && (ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && _aiEnhanceEnabled && !enhancing) {
        ev.preventDefault();
        void runAdaptiveEnhance();
      } else if (ev.key === 'Tab') {
        ev.preventDefault();
        ta.focus();
      } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey) {
        ev.preventDefault();
        save({ quickSendToTracker: true });
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        save();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        close();
      }
    });

    ta.addEventListener('keydown', (ev) => {
      window.__notateLastKey = ev.key;
      // ⌘/Ctrl+I = field-aware AI enhance (Tab now just moves focus as usual).
      if ((ev.key === 'i' || ev.key === 'I') && (ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && _aiEnhanceEnabled && !enhancing) {
        ev.preventDefault();
        void runAdaptiveEnhance();
      } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey) {
        ev.preventDefault();
        save({ quickSendToTracker: true });
      } else if (ev.key === 'Enter' && !ev.shiftKey && !ev.metaKey && !ev.ctrlKey) {
        ev.preventDefault();
        save();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        close();
      }
    });
    window.__notateSave = save;

    wrap.addEventListener('click', (ev) => {
      const act = ev.target.getAttribute('data-act');
      if (act === 'cancel') { close(); return; }
      if (act === 'save') save();
    });
  }

  // escapeHtml lifted to content/overlay/utils.js — destructured above.

  async function getProfileSafe() {
    try { const r = await chrome.runtime.sendMessage({ type: 'GET_PROFILE' }); return r?.profile || null; }
    catch { return null; }
  }

  // M9: virtual lists (React, etc.) re-render with different class names or
  // :nth-child positions, so the stored selector misses even though the
  // logical element is still on the page. Before giving up and using the
  // viewport-relative rectRatios (which can land the pin on whatever
  // happens to be at that pixel), try a few looser selectors derived from
  // the original. If a loose match returns multiple candidates, pick the
  // one geometrically closest to where the pin was originally placed.
  function _looseSelectorsFrom(sel) {
    if (!sel || typeof sel !== 'string') return [];
    const out = [];
    // Strategy 1: drop trailing :nth-child(...) / :nth-of-type(...).
    const noNth = sel.replace(/:nth-(?:child|of-type)\([^)]*\)/g, '');
    if (noNth !== sel) out.push(noNth);
    // Strategy 2: keep only the last compound selector (drop the ancestor
    // chain). e.g. 'body > div.x > span.y' → 'span.y'.
    const parts = sel.split(/\s*>\s*|\s+/).filter(Boolean);
    if (parts.length > 1) out.push(parts[parts.length - 1]);
    return out.filter((s, i, a) => s && a.indexOf(s) === i && s !== sel);
  }
  function _looseResolve(anchor) {
    if (!anchor) return null;
    const ratios = anchor.rectRatios;
    const dw = document.documentElement.scrollWidth;
    const dh = document.documentElement.scrollHeight;
    const origX = ratios ? ratios.x * dw : null;
    const origY = ratios ? ratios.y * dh : null;
    const pick = (nodes, label) => {
      if (!nodes || !nodes.length) return null;
      let best = nodes[0];
      if (nodes.length > 1 && origX != null) {
        let bestD = Infinity;
        for (const n of nodes) {
          const r = n.getBoundingClientRect();
          const cx = r.left + window.scrollX + r.width / 2;
          const cy = r.top  + window.scrollY + r.height / 2;
          const d = (cx - origX) ** 2 + (cy - origY) ** 2;
          if (d < bestD) { bestD = d; best = n; }
        }
      }
      try { console.debug('[notate] anchor matched via', label); } catch {}
      return best;
    };
    // Strategy A: data-testid alone, if the stored selector references one.
    const sel = anchor.selector || '';
    const testidMatch = sel.match(/\[data-testid=(?:"([^"]+)"|'([^']+)'|([^\]]+))\]/);
    if (testidMatch) {
      const id = testidMatch[1] || testidMatch[2] || testidMatch[3];
      try {
        const nodes = document.querySelectorAll(`[data-testid="${CSS.escape(id)}"]`);
        const hit = pick(nodes, 'loose:testid');
        if (hit) return hit;
      } catch {}
    }
    // Strategies B & C: drop :nth-child and drop ancestor chain.
    for (const loose of _looseSelectorsFrom(sel)) {
      try {
        const nodes = document.querySelectorAll(loose);
        const hit = pick(nodes, 'loose:' + loose);
        if (hit) return hit;
      } catch {}
    }
    return null;
  }

  function _pinViewportPos(c) {
    let el = resolveAnchor(c.anchor);
    if (el) {
      const r = el.getBoundingClientRect();
      return { left: r.left + 6, top: r.top + 6 };
    }
    // Selector missed — try loose matches before viewport-ratio fallback.
    el = _looseResolve(c.anchor);
    if (el) {
      const r = el.getBoundingClientRect();
      return { left: r.left + 6, top: r.top + 6 };
    }
    if (c.anchor?.rectRatios) {
      try { console.debug('[notate] anchor matched via rectRatios fallback'); } catch {}
      const dw = document.documentElement.scrollWidth;
      const dh = document.documentElement.scrollHeight;
      return {
        left: c.anchor.rectRatios.x * dw - window.scrollX + 6,
        top:  c.anchor.rectRatios.y * dh - window.scrollY + 6,
      };
    }
    return null;
  }

  function repositionPins() {
    if (!isActive) return;
    const pins = pinsLayer.querySelectorAll('.pin');
    if (!pins.length) return;
    comments.forEach((c, i) => {
      const pin = pins[i];
      if (!pin) return;
      const pos = _pinViewportPos(c);
      if (!pos) return;
      pin.style.left = pos.left + 'px';
      pin.style.top  = pos.top  + 'px';
    });
  }

  async function renderPins() {
    // If Notate is OFF, keep pins hidden. Comments still load into the
    // `comments` array for setActive(true) to re-render when toggled on.
    if (!isActive) {
      pinsLayer.innerHTML = '';
      pinsLayer.hidden = true;
      return;
    }
    // Bail out if the extension's context has been invalidated — happens
    // when the user (or dev hot-reload) reloads the extension while this
    // content script is still attached to a page. chrome.runtime.id
    // becomes undefined in that state; calling chrome.runtime.sendMessage
    // would reject with "Extension context invalidated", which propagates
    // as an unhandled promise rejection from this async function.
    // Without this guard, we'd see one Sentry error per pin-render cycle
    // until the user reloads the page.
    if (!_extensionContextAlive()) return;
    pinsLayer.hidden = false;
    // Respect the user's explicit "hide pins" choice — don't reveal them
    // on a re-render triggered by a comment update or navigation.
    if (pinsHiddenByUser) {
      pinsLayer.style.opacity = '0';
      pinsLayer.style.pointerEvents = 'none';
    } else {
      pinsLayer.style.opacity = '1';
      pinsLayer.style.pointerEvents = '';
    }
    // Capture the URL this render is for. If the page navigates while the
    // LIST_COMMENTS round-trip is in flight, a late response for the previous
    // URL must not repaint its pins onto the new page (TUR-86).
    const reqHref = location.href;
    // Latest-wins: if another render starts while this one awaits, only the
    // newest paints — prevents two rebuilds fighting and restarting entrances.
    const seq = ++_renderSeq;
    let resp;
    try {
      resp = await chrome.runtime.sendMessage({ type: 'LIST_COMMENTS', url: reqHref });
    } catch (e) {
      // Most likely "Extension context invalidated" — terminal state,
      // page reload required. Swallow and stop.
      if (String(e?.message || e).includes('Extension context invalidated')) return;
      throw e;
    }
    if (location.href !== reqHref) return; // navigated away mid-flight; a newer render owns the layer
    if (seq !== _renderSeq) return; // a newer render superseded this one
    comments = resp?.comments || [];
    // Per-URL freshness: when the URL changes, forget which pins we've seen so
    // the new page's pins animate in (and a returning page doesn't re-animate).
    if (reqHref !== _lastPinsHref) { _seenPinIds = new Set(); _lastPinsHref = reqHref; }
    pinsLayer.innerHTML = '';
    // Stable pin numbering: assign each pin a number based on its
    // createdAt rank (oldest = #1) rather than its index in the
    // newest-first `comments` array. Without this, adding any new
    // comment renumbered every existing pin — the latest became #1
    // and previous #1 slid to #2, etc. Numbers now anchor to the
    // moment the comment was made and stay there.
    const numByCommentId = new Map();
    [...comments]
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      .forEach((c, idx) => numByCommentId.set(c.id, idx + 1));
    comments.forEach((c) => {
      const pos = _pinViewportPos(c);
      if (!pos) return;
      const pin = document.createElement('div');
      pin.className = 'pin';
      // Only a pin we haven't drawn before (this URL) plays the entrance.
      if (!_seenPinIds.has(c.id)) pin.classList.add('is-new');
      pin.dataset.selector = c.anchor?.selector || '';
      pin.dataset.commentId = c.id;
      pin.style.left = pos.left + 'px';
      pin.style.top  = pos.top  + 'px';
      pin.style.position = 'fixed';
      // B-19: createElement + textContent instead of innerHTML with
      // template substitution. The pin number is integer-only today,
      // so this is defence-in-depth — keeps a future contributor from
      // accidentally substituting comment text here and introducing
      // XSS into the host page.
      {
        const _num = document.createElement('span');
        _num.textContent = String(numByCommentId.get(c.id) ?? '?');
        pin.replaceChildren(_num);
      }
      pin.title = c.text.length > 80 ? c.text.slice(0, 80) + '…' : c.text;
      pin.addEventListener('click', () => {
        if (!_extensionContextAlive()) return;
        chrome.runtime.sendMessage({ type: 'FOCUS_COMMENT', id: c.id })
          .catch(() => { /* context invalidated mid-click — page needs reload */ });
      });
      pin.addEventListener('pointerenter', () => {
        if (!_extensionContextAlive()) return;
        chrome.runtime.sendMessage({ type: 'PIN_HOVER', id: c.id, active: true }).catch(() => {});
      });
      pin.addEventListener('pointerleave', () => {
        if (!_extensionContextAlive()) return;
        chrome.runtime.sendMessage({ type: 'PIN_HOVER', id: c.id, active: false }).catch(() => {});
      });
      pin.addEventListener('animationend', (e) => {
        if (e.animationName === 'pin-in') pin.style.animation = 'none';
      }, { once: true });
      pinsLayer.appendChild(pin);
    });
    // Remember everything we just rendered so the next update only animates
    // genuinely-new pins.
    _seenPinIds = new Set(comments.map((c) => c.id));
  }

  let _resizeRenderTimer = null;
  let _resizeRafPending = false;
  function _onResize() {
    // rAF-throttled reposition so pins follow the viewport edge in real
    // time during a fast drag-resize — no 150ms lag. The full renderPins()
    // (which re-anchors via selectorForElement) still runs debounced.
    if (!_resizeRafPending) {
      _resizeRafPending = true;
      requestAnimationFrame(() => {
        _resizeRafPending = false;
        repositionPins();
      });
    }
    if (_resizeRenderTimer) clearTimeout(_resizeRenderTimer);
    _resizeRenderTimer = setTimeout(() => { _resizeRenderTimer = null; renderPins(); }, 50);
  }

  // ---------- Notate state ----------
  // Two distinct flags:
  //   isActive    — Notate master ON/OFF (persisted in chrome.storage per
  //                 origin). When ON: pins on the page are visible, side
  //                 panel iframe is shown, FAB shifts to make room.
  //   isSelecting — only meaningful while ON. When true: hover-ring + veil
  //                 click capture are wired so the user can click an element
  //                 to comment on it. Reset to false whenever isActive flips off.
  let isActive = false;
  let isSelecting = false;
  let isScreenshotMode = false;
  let _lastMode = 'pin'; // remembers which mode to re-enter on next activation
  let _cursorX = 0, _cursorY = 0, _cursorTracked = false;
  document.addEventListener('mousemove', (e) => { _cursorX = e.clientX; _cursorY = e.clientY; _cursorTracked = true; }, true);
  const __notateOrigin = (() => { try { return new URL(location.href).origin; } catch { return ''; } })();
  const __notateStorageKey = __notateOrigin ? 'notateActive::' + __notateOrigin : null;

  function setActive(v) {
    if (v === isActive) return;
    isActive = v;
    if (v) {
      // ON: show pins so saved comments are visible on the page. Selection
      // mode is NOT auto-entered — use the toolbar tab or ⌥I / ⌥S.
      pinsLayer.hidden = false;
      renderPins();
    } else {
      // OFF: tear everything down. Also force-exit selection and screenshot modes.
      if (isSelecting) setSelecting(false);
      if (isScreenshotMode) exitScreenshotMode();
      // Dismiss the composer if it's still open — a user clicking the X
      // exit button while typing a comment shouldn't leave a stranded
      // floating widget on the page.
      if (_composerCloseFn) {
        try { _composerCloseFn(); } catch {}
      }
      _hideCursorBadge();
      pinsLayer.innerHTML = '';
      pinsLayer.hidden = true;
      try { spotlight.hidden = true; } catch {}
    }
  }

  function setSelecting(v) {
    if (v === isSelecting) return;
    isSelecting = v;
    if (v) enterPickMode();
    else   exitPickMode();
  }

  // Hotkeys — input-target guarded (ignored when typing in <input>,
  // <textarea>, or contenteditable). ⌥W is special: it works whether or
  // not Notate is on, so the isActive gate runs after we check for it.
  //   ⌥ W  →  Toggle Notate         (on ↔ off)
  //   ⌥ I  →  Inspect / Pin mode    (toggle: same key exits)
  //   ⌥ S  →  Screenshot mode       (toggle: same key exits)
  //   ⌥ Q  →  Close Notate          (explicit OFF — host-page equivalent of the toolbar's X icon)
  //   Esc  →  exit whichever mode is active (does not close Notate)
  //
  // Why two close paths (⌥W toggle vs ⌥Q explicit-OFF): ⌥W is the
  // memorable one-key in/out, ⌥Q matches the toolbar X intent ("close,
  // explicitly") and is bound the same way the panel-side Q closes —
  // useful in scripted/macro contexts where you want a guaranteed
  // direction rather than a toggle.
  function _isEditableShortcutTarget(e) {
    const isEditable = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName?.toLowerCase();
      return (
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        el.isContentEditable ||
        el.getAttribute?.('role') === 'textbox'
      );
    };
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    return path.some(isEditable) || isEditable(e.target) || isEditable(document.activeElement);
  }

  // Centralised "return to Cursor mode", shared by Esc and ⇧C — the same end
  // state as clicking the toolbar's Cursor tab. Exit whichever capture mode is
  // live (cleanly removing its overlay + listeners via setSelecting/
  // exitScreenshotMode), hide the cursor badge, and broadcast 'normal' so the
  // toolbar slides its pill back to Cursor. The 'normal' broadcast is the
  // load-bearing part: exit-only broadcasts (mode = null, sent by
  // exitPickMode/exitScreenshotMode) intentionally leave the toolbar selection
  // alone so you stay in a mode after each capture. Idempotent — a no-op when
  // already in Cursor mode, so repeated Esc never errors or double-updates.
  function returnToCursorMode() {
    const wasCapturing = isSelecting || isScreenshotMode;
    if (isSelecting)      { setSelecting(false);  _hideCursorBadge(); }
    if (isScreenshotMode) { exitScreenshotMode(); _hideCursorBadge(); }
    if (wasCapturing) _broadcastMode('normal');
  }

  function _globalHotkey(e) {
    // document.activeElement only returns the shadow host when focus is inside
    // a shadow DOM (e.g. the inline composer). Walk composedPath() first, then
    // fall back to event.target / document.activeElement for delegated fields.
    if (_isEditableShortcutTarget(e)) return;

    // Shift-tier shortcuts — easy single-hand combos, no macOS dead-key
    // issues. All require Shift only (no Alt/Ctrl/Meta) so they don't
    // collide with browser or site shortcuts that use those modifiers.
    // Guards above already skip inputs / textareas / contenteditable.
    if (!e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;

    // ⇧W → toggle Notate (on ↔ off). Works from cold start.
    if (e.code === 'KeyW') {
      e.preventDefault(); e.stopPropagation();
      if (isActive) {
        if (isSelecting) { setSelecting(false); _hideCursorBadge(); }
        if (isScreenshotMode) { exitScreenshotMode(); _hideCursorBadge(); }
        try {
          const origin = new URL(location.href).origin;
          chrome.storage?.local?.set?.({ [`notateActive::${origin}`]: false });
        } catch (_) {}
        setActive(false);
      } else {
        setActive(true);
      }
      return;
    }

    if (!isActive) return;

    if (e.key === 'Escape') {
      // While the composer is flying to the panel, swallow Escape entirely.
      // Mid-transit Esc would otherwise race with the composer's own
      // keydown listener depending on focus timing (M8) — let the flight
      // complete; the user can re-open afterwards.
      if (_inTransit) { e.preventDefault(); e.stopPropagation(); return; }
      // Esc returns to Cursor mode from Inspect or Screenshot — same path as
      // ⇧C and as clicking the toolbar's Cursor tab. This listener is
      // registered before the per-mode _onPickKey/_ssKey handlers, so calling
      // returnToCursorMode() here tears their modes down (removing those
      // keydown listeners) mid-dispatch before they ever run — no double exit.
      if (isSelecting || isScreenshotMode) {
        e.preventDefault(); e.stopPropagation();
        returnToCursorMode();
      }
      return;
    }

    // ⇧A → Inspect / Pin mode (toggle)
    if (e.code === 'KeyA') {
      e.preventDefault(); e.stopPropagation();
      if (isSelecting) { setSelecting(false); _hideCursorBadge(); }
      else { if (isScreenshotMode) exitScreenshotMode(); setSelecting(true); }
    // ⇧S → Screenshot mode (toggle)
    } else if (e.code === 'KeyS') {
      e.preventDefault(); e.stopPropagation();
      if (isScreenshotMode) { exitScreenshotMode(); _hideCursorBadge(); }
      else { if (isSelecting) setSelecting(false); enterScreenshotMode(); }
    // ⇧C → return to normal cursor (positive trigger for the Esc behaviour).
    // Drops out of any active pick/screenshot mode without closing Notate.
    } else if (e.code === 'KeyC') {
      e.preventDefault(); e.stopPropagation();
      returnToCursorMode();
    // ⇧Q → toggle panel (exit any active capture mode first, then hide/show
    // the side-panel iframe without deactivating Notate — ⇧W is the on/off key)
    } else if (e.code === 'KeyQ') {
      e.preventDefault(); e.stopPropagation();
      if (isSelecting) { setSelecting(false); _hideCursorBadge(); }
      if (isScreenshotMode) { exitScreenshotMode(); _hideCursorBadge(); }
      window.dispatchEvent(new CustomEvent('notate:toggle-panel'));
    }
  }
  document.addEventListener('keydown', _globalHotkey, true);



  // Debug hook for transit-animation measurement (no-op in normal use).
  // Content scripts run in an isolated world so we can't expose globals to
  // page scripts directly — instead listen for CustomEvents the harness
  // dispatches from main-world via puppeteer's evaluate().
  // Activated when URL carries ?notate-debug=1.
  try {
    if (location.search.indexOf('notate-debug=1') !== -1) {
      window.addEventListener('notate-debug:activate', () => {
        if (!isActive) setActive(true);
      });
      window.addEventListener('notate-debug:open-composer', (e) => {
        const x = e.detail?.x ?? 200;
        const y = e.detail?.y ?? 300;
        if (!isActive) setActive(true);
        const anchor = {
          kind: 'page',
          selector: 'body',
          rect: { x: x / window.innerWidth, y: y / window.innerHeight, w: 0.1, h: 0.05 },
          clickPoint: { x: x + window.scrollX, y: y + window.scrollY },
        };
        openComposer({
          anchor,
          target: null,
          screenshotDataUrl: null,
          clickClient: { x, y },
        });
      });
      // Surface the composer wrap element to a known DOM attribute on its
      // shadow host so the harness can find it across the closed shadow root.
      // We dispatch a synthetic event after openComposer mounts to let the
      // harness know the wrap is ready. Easier: expose the shadow root via
      // a data attribute since the host IS in the light DOM.
      window.addEventListener('notate-debug:find-wrap', () => {
        try {
          const host = document.querySelector('[data-notate-ui="pin-overlay-host"]') || document.querySelector('div[id*="notate"]');
          // Mirror the wrap rect into a data attribute on the host so the
          // main-world harness can read it via getAttribute.
          const wrap = root && root.querySelector ? root.querySelector('.composer') : null;
          if (wrap) {
            const r = wrap.getBoundingClientRect();
            const cs = getComputedStyle(wrap);
            const data = JSON.stringify({
              t: performance.now(),
              x: r.left, y: r.top, w: r.width, h: r.height,
              opacity: parseFloat(cs.opacity),
              transform: cs.transform,
            });
            document.documentElement.setAttribute('data-notate-wrap', data);
          } else {
            document.documentElement.setAttribute('data-notate-wrap', '');
          }
        } catch (err) {
          document.documentElement.setAttribute('data-notate-wrap', 'ERR:' + (err?.message || err));
        }
      });
      // Pump: when active, on each rAF write the composer wrap rect to
      // a data attribute the harness polls. Toggle via notate-debug:pump-start.
      let _pumping = false;
      let _pumpSamples = [];
      window.addEventListener('notate-debug:pump-start', () => {
        _pumping = true;
        _pumpSamples = [];
        const tick = () => {
          if (!_pumping) return;
          try {
            const wrap = root && root.querySelector ? root.querySelector('.composer') : null;
            if (wrap) {
              const r = wrap.getBoundingClientRect();
              const cs = getComputedStyle(wrap);
              _pumpSamples.push({
                t: performance.now(),
                x: r.left, y: r.top, w: r.width, h: r.height,
                opacity: parseFloat(cs.opacity),
                transform: cs.transform,
              });
            } else {
              _pumpSamples.push({ t: performance.now(), gone: true });
            }
          } catch {}
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      window.addEventListener('notate-debug:pump-stop', () => {
        _pumping = false;
        try {
          document.documentElement.setAttribute('data-notate-samples', JSON.stringify(_pumpSamples));
        } catch {
          document.documentElement.setAttribute('data-notate-samples', '[]');
        }
      });
      window.addEventListener('notate-debug:type', (e) => {
        try {
          const wrap = root && root.querySelector ? root.querySelector('.composer') : null;
          const ta = wrap ? wrap.querySelector('textarea') : null;
          if (ta) {
            ta.value = e.detail?.text || 'debug';
            ta.dispatchEvent(new Event('input', { bubbles: true }));
          }
        } catch {}
      });
      window.addEventListener('notate-debug:save', () => {
        try {
          // Use the already-exposed save closure (set by openComposer).
          if (typeof window.__notateSave === 'function') {
            window.__notateSave();
          }
        } catch {}
      });
    }
  } catch (_) {}

  // Settings view ↔ page-cursor coordination.
  // The page cursor is whatever the active capture mode dictates:
  //   • pin mode → custom crosshair-pointer cursor on the pick-veil
  //   • screenshot mode → native `cursor: crosshair` on the screenshot veil
  //   • no mode active → default page cursor
  // Opening the settings view shouldn't leave a capture cursor live on
  // the page (the user is browsing settings, not capturing). We tear down
  // any live capture mode on open, remember which one was live, and
  // re-enter it when settings closes so the user lands back in the same
  // mode they left — the toolbar tab stays selected the whole time, so
  // staying out of the mode after close felt like a bug.
  let _modeBeforeSettings = null;
  window.addEventListener('notate:settings-changed', (e) => {
    const open = !!e.detail?.open;
    if (open) {
      // Prefer the live picker state; fall back to the toolbar's selected
      // tab so users land back in their selected mode even when they opened
      // Settings without an active picker veil. The toolbar tab is the
      // canonical "selected mode" — losing it after a Settings round-trip
      // was the reported bug.
      const live = isSelecting ? 'pin' : isScreenshotMode ? 'screenshot' : null;
      const selectedTab = e.detail?.selectedTab ?? null;
      _modeBeforeSettings = live || selectedTab;
      if (isSelecting) { setSelecting(false); _hideCursorBadge(); }
      if (isScreenshotMode) { exitScreenshotMode(); _hideCursorBadge(); }
    } else {
      const restore = _modeBeforeSettings;
      _modeBeforeSettings = null;
      if (!isActive || !restore) return;
      if (restore === 'pin' && !isSelecting) setSelecting(true);
      else if (restore === 'screenshot' && !isScreenshotMode) enterScreenshotMode();
    }
  });

  // The toolbar dispatches `notate:exit-capture-mode` when the user clicks
  // the currently-active capture-mode tab — a "click-to-exit" gesture so
  // users don't need to remember Esc / ⌥I / ⌥S to back out. We tear down
  // whichever mode is live; toolbar selection persists (handled in
  // sidepanel-frame.js).
  window.addEventListener('notate:exit-capture-mode', () => {
    if (isSelecting) { setSelecting(false); _hideCursorBadge(); }
    if (isScreenshotMode) { exitScreenshotMode(); _hideCursorBadge(); }
  });

  // Direct same-page route from sidepanel-frame.js's mode buttons.
  // Going through the MV3 service worker introduced first-click
  // failures (SW was GC'd between actions and the wake-up message
  // sometimes dropped). The window event is instant and reliable
  // since both scripts run in the same page context.
  window.addEventListener('notate:enter-capture-mode', (e) => {
    const mode = e?.detail?.mode;
    if (!isActive) return;
    if (mode === 'pin') {
      if (isScreenshotMode) exitScreenshotMode();
      // Force-enter even if isSelecting is already true — re-attaches
      // listeners and ensures the veil is visible regardless of any
      // stale state from a previous toggle.
      if (!isSelecting) setSelecting(true);
      else { _broadcastMode('pin'); _showCursorBadge('pin'); }
    } else if (mode === 'screenshot') {
      if (isSelecting) setSelecting(false);
      if (!isScreenshotMode) enterScreenshotMode();
      else { _broadcastMode('screenshot'); _showCursorBadge('ss'); }
    }
  });

  // Screen recording (§3): sidepanel-frame.js's rail owns the record button and
  // the countdown/stop state machine. When a recording finishes it hands the
  // clip here as a `data:` URL and we open the same on-page composer used after
  // a screenshot — but with a <video> in the media slot. The pin is page-level
  // (viewport-center anchor), since a recording isn't tied to one element.
  window.addEventListener('notate:open-recording-composer', (e) => {
    if (!isActive) return;
    const d = e?.detail || {};
    if (!d.dataUrl) return;
    // Exit any live capture veil so the composer isn't drawn under it.
    if (isSelecting) setSelecting(false);
    if (isScreenshotMode) exitScreenshotMode();
    // A recording is page-level (not tied to one element), same as a
    // screenshot capture — so it uses the same page-level collector. This
    // was previously missing entirely: _lastContextPack was only ever set
    // by the screenshot-drag and element-pick handlers, so a video ticket's
    // save always read whatever context (or null) was left over from
    // something else, never the page the recording was actually taken on.
    try {
      _lastContextPack = typeof window.__notateCollectPageContextPack === 'function'
        ? window.__notateCollectPageContextPack() : null;
    } catch (_) { _lastContextPack = null; }
    const dw = document.documentElement.scrollWidth || window.innerWidth;
    const dh = document.documentElement.scrollHeight || window.innerHeight;
    const cx = window.scrollX + window.innerWidth / 2;
    const cy = window.scrollY + window.innerHeight / 2;
    const anchor = {
      rectRatios: { x: cx / dw, y: cy / dh, w: 0, h: 0 },
      clickPoint: { x: cx, y: cy },
    };
    openComposer({
      anchor,
      target: null,
      screenshotDataUrl: null,
      videoDataUrl: d.dataUrl,
      videoMeta: { mimeType: d.mimeType, filename: d.filename, sizeBytes: d.sizeBytes },
      clickClient: { x: window.innerWidth / 2, y: Math.min(window.innerHeight / 2, window.innerHeight - 440) },
    });
  });

  // The panel iframe widens (420 → 760) when the Create Issue view opens
  // and narrows back when it closes. sidepanel-frame.js dispatches
  // `notate:panel-resized` after each flip; we recompute any active
  // veil's right-edge against the panel's new left edge — otherwise a
  // veil entered before the resize keeps its stale `right` value and
  // visibly bleeds into the new wider-panel area as a faint overlay.
  // Wait for the CSS width transition (~220ms) to finish so the iframe
  // is at its final width when getBoundingClientRect() reads it.
  window.addEventListener('notate:panel-resized', () => {
    setTimeout(() => {
      if (pickActive) recomputeVeilBounds();
      if (isScreenshotMode) _ssRecomputeVeilBounds();
    }, 260);
  });

  // Sync from storage (cross-tab and initial load). Guard against runtimes
  // (e.g. the playground mock) that don't implement storage.onChanged.
  if (__notateStorageKey) {
    try {
      chrome.storage?.local?.get?.(__notateStorageKey).then((obj) => {
        const v = obj?.[__notateStorageKey] === true;
        if (v && !isActive) setActive(true);
      }).catch(() => {});
    } catch {}
    try {
      chrome.storage?.onChanged?.addListener?.((changes, area) => {
        if (area !== 'local') return;
        const c = changes[__notateStorageKey];
        if (!c) return;
        const v = c.newValue === true;
        if (v !== isActive) setActive(v);
      });
    } catch {}
  }

  // Feature-flag sync — mirrors `tracker_labels` from the panel's cached
  // flags. Composer-open reads the latest value at click time, so a flag flip
  // affects the *next* composer without needing to invalidate any open one.
  try {
    chrome.storage?.local?.get?.('notate:feature_flags').then((obj) => {
      const f = obj?.['notate:feature_flags'];
      if (f && typeof f === 'object') {
        _trackerLabelsEnabled = f.tracker_labels === true;
        _aiEnhanceEnabled = f.ai_enhance === true;
      }
    }).catch(() => {});
  } catch {}
  try {
    chrome.storage?.onChanged?.addListener?.((changes, area) => {
      if (area !== 'local') return;
      const c = changes['notate:feature_flags'];
      if (!c) return;
      const f = c.newValue;
      _trackerLabelsEnabled = !!(f && typeof f === 'object' && f.tracker_labels === true);
      _aiEnhanceEnabled = !!(f && typeof f === 'object' && f.ai_enhance === true);
    });
  } catch {}

  const spotlight = root.getElementById('spotlight');
  const dimLayer = root.getElementById('dimLayer');

  function pageBounds() {
    let leftmostUI = window.innerWidth;
    for (const ui of document.querySelectorAll('[data-notate-ui]')) {
      const r = ui.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.left < leftmostUI) leftmostUI = r.left;
    }
    return { width: leftmostUI, height: window.innerHeight };
  }

  function computeSpotlightBox(selector) {
    if (!selector) return null;
    let el;
    try { el = document.querySelector(selector); } catch { el = null; }
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    const pad = PAD_CONTAINER;
    const rx1 = r.left - pad.left;
    const ry1 = r.top - pad.top;
    const rw = r.width + pad.left + pad.right;
    const rh = r.height + pad.top + pad.bottom;
    const elRadii = ringRadii(el);
    const offset = Math.max(pad.left, pad.right, pad.top, pad.bottom);
    const maxR = Math.min(rw, rh) / 2;
    const tl = Math.min(elRadii.tl > 0 ? elRadii.tl + offset : 6, maxR);
    const tr = Math.min(elRadii.tr > 0 ? elRadii.tr + offset : 6, maxR);
    const br = Math.min(elRadii.br > 0 ? elRadii.br + offset : 6, maxR);
    const bl = Math.min(elRadii.bl > 0 ? elRadii.bl + offset : 6, maxR);
    const { width: pw, height: ph } = pageBounds();
    return { rx1, ry1, rw, rh, tl, tr, br, bl, pw, ph, el };
  }

  function applySpotlightBox(b) {
    spotlight.style.left = b.rx1 + 'px';
    spotlight.style.top = b.ry1 + 'px';
    spotlight.style.width = b.rw + 'px';
    spotlight.style.height = b.rh + 'px';
    spotlight.style.borderRadius = `${b.tl}px ${b.tr}px ${b.br}px ${b.bl}px`;
    // No dim overlay in Notate mode — the spotlight ring alone is enough.
  }

  let currentBox = null;
  let spotAnim = null;
  let breatheAnim = null;
  const lerp = (a, b, t) => a + (b - a) * t;

  const stopAnim = (a) => { if (a?.stop) a.stop(); else a?.cancel?.(); };

  function startBreathing() {
    stopAnim(breatheAnim);
    const M = /** @type {any} */ (window).NotateMotion;
    if (M && typeof M.animate === 'function') {
      breatheAnim = M.animate(
        spotlight,
        { opacity: [1, 0.45, 1] },
        { duration: 1.6, ease: [0.4, 0, 0.6, 1], repeat: Infinity },
      );
    }
  }
  function stopBreathing() {
    stopAnim(breatheAnim);
    breatheAnim = null;
    spotlight.style.opacity = '';
  }

  // Side-panel hover highlight: ring only, no dim, gentle breathing pulse.
  // Keyed on comment id (not selector) so it resolves anchorless pins and never
  // mis-fires when two comments share a selector or have an empty one (TUR-205).
  function shinePin(commentId) {
    if (!commentId) return;
    const pin = pinsLayer.querySelector(`.pin[data-comment-id="${CSS.escape(commentId)}"]`);
    if (!pin) return;
    pin.classList.remove('shine');
    // force reflow so re-adding the class restarts the animation
    void pin.offsetWidth;
    pin.classList.add('shine');
  }
  function unshinePins() {
    pinsLayer.querySelectorAll('.pin.shine').forEach((p) => p.classList.remove('shine'));
  }
  // Fallback reveal for pins with no resolvable anchor element — anchorless
  // pins, or pins whose anchor was removed from the DOM. Scroll the pin's own
  // position into view; no spotlight ring since there's no element to draw on.
  function revealPinByCoord(commentId) {
    if (!commentId) return;
    const c = comments.find((x) => x.id === commentId);
    if (!c) return;
    const pos = _pinViewportPos(c); // viewport coords, or null if unresolvable
    if (!pos) return; // pin isn't on the page — silent no-op, never throws
    // Already comfortably in view? leave the scroll position where it is
    // (mirrors scrollIntoView's block:'nearest' — an on-screen pin never jumps).
    if (pos.top >= 0 && pos.top <= window.innerHeight) return;
    const docY = pos.top + window.scrollY;
    window.scrollTo({ top: Math.max(0, docY - window.innerHeight / 2), behavior: 'smooth' });
  }
  function showSpotlight(selector, commentId) {
    shinePin(commentId);
    const target = computeSpotlightBox(selector);
    if (!target) {
      // No anchor element to ring (anchorless pin, or anchor removed) — fall
      // back to the pin's coordinates instead of doing nothing.
      revealPinByCoord(commentId);
      return;
    }
    spotlight.hidden = false;
    target.el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    if (!currentBox) {
      applySpotlightBox(target);
      currentBox = target;
      startBreathing();
      return;
    }

    // Already breathing — keep the pulse running while we morph between rects.
    stopAnim(spotAnim);
    const start = { ...currentBox };
    const M = /** @type {any} */ (window).NotateMotion;
    if (M && typeof M.animate === 'function') {
      spotAnim = M.animate(0, 1, {
        duration: 0.3,
        ease: [0.32, 0, 0.42, 1],
        onUpdate: (t) => {
          const interp = {
            rx1: lerp(start.rx1, target.rx1, t),
            ry1: lerp(start.ry1, target.ry1, t),
            rw:  lerp(start.rw,  target.rw,  t),
            rh:  lerp(start.rh,  target.rh,  t),
            tl:  lerp(start.tl,  target.tl,  t),
            tr:  lerp(start.tr,  target.tr,  t),
            br:  lerp(start.br,  target.br,  t),
            bl:  lerp(start.bl,  target.bl,  t),
            pw:  lerp(start.pw,  target.pw,  t),
            ph:  lerp(start.ph,  target.ph,  t),
          };
          applySpotlightBox(interp);
          currentBox = interp;
        },
      });
      spotAnim?.finished?.then(() => { currentBox = target; spotAnim = null; });
    } else {
      applySpotlightBox(target);
      currentBox = target;
    }
  }

  function hideSpotlight() {
    stopAnim(spotAnim);
    spotAnim = null;
    stopBreathing();
    currentBox = null;
    spotlight.hidden = true;
    unshinePins();
  }

  // Whether pins are deliberately hidden by the user. Persists across
  // renders — renderPins() respects this flag and won't un-hide them.
  let pinsHiddenByUser = false;

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'COMMENTS_UPDATED') { renderPins(); sendResponse({ ok: true }); }
    if (msg?.type === 'ENHANCE_PROGRESS') {
      try { if (_onEnhanceProgress) _onEnhanceProgress(msg.progress); } catch {}
      sendResponse({ ok: true });
    }
    if (msg?.type === 'ENTER_PICK_MODE') {
      if (isActive) {
        if (isScreenshotMode) exitScreenshotMode();
        if (!isSelecting) setSelecting(true);
        else { _broadcastMode('pin'); _showCursorBadge('pin'); }
      }
      sendResponse({ ok: true });
    }
    if (msg?.type === 'ENTER_SCREENSHOT_MODE') {
      if (isActive) {
        if (isSelecting) setSelecting(false);
        if (!isScreenshotMode) enterScreenshotMode();
        else { _broadcastMode('screenshot'); _showCursorBadge('ss'); }
      }
      sendResponse({ ok: true });
    }
    if (msg?.type === 'HIGHLIGHT_ELEMENT') { showSpotlight(msg.selector, msg.commentId); sendResponse({ ok: true }); }
    if (msg?.type === 'CLEAR_HIGHLIGHT') { hideSpotlight(); sendResponse({ ok: true }); }
    if (msg?.type === 'SET_PINS_VISIBLE') {
      pinsHiddenByUser = !msg.visible;
      // Flush any navigation that happened while pins were hidden (or that
      // slipped past the monkey-patch before the 500ms poll caught it).
      // handleLocationChange is guard-gated on lastHref so this is a no-op
      // when the URL hasn't changed — it only clears + re-renders when
      // pinsLayer would otherwise reveal pins from the previous page.
      handleLocationChange();
      // Fluid Functionalism: fade in/out via opacity so pins don't pop.
      // pointer-events:none while hidden so they don't intercept clicks.
      pinsLayer.style.transition = 'opacity 220ms cubic-bezier(.34,1.56,.64,1)';
      pinsLayer.style.opacity = msg.visible ? '1' : '0';
      pinsLayer.style.pointerEvents = msg.visible ? '' : 'none';
      sendResponse({ ok: true });
    }
    return true;
  });

  // Re-render pins when the page navigates. On any URL change we clear the
  // layer *immediately* so the previous page's pins can't linger during the
  // async LIST_COMMENTS round-trip, then re-render for the new URL — which
  // paints nothing if the new page has no comments (TUR-86).
  let lastHref = location.href;
  function handleLocationChange() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    if (!isActive) return;
    // Dismiss the composer — it was anchored to a button on the OLD page
    // that no longer exists. Leaving it floating after navigation is the
    // worst kind of orphan UI.
    if (_composerCloseFn) {
      try { _composerCloseFn(); } catch {}
    }
    pinsLayer.innerHTML = '';
    // Clear the seen-pin tracking so entrance animations play correctly for
    // the new page's pins even when render sequences overlap.
    _seenPinIds = new Set();
    renderPins();
  }
  // popstate/hashchange fire on SPA route changes; the interval is a safety
  // net for history.pushState navigations, which emit no event.
  window.addEventListener('popstate', handleLocationChange);
  window.addEventListener('hashchange', handleLocationChange);
  setInterval(handleLocationChange, 500);

  // MutationObserver on document.head watching for title element changes —
  // catches SPA routers that update document.title on every route change but
  // don't trigger popstate (e.g. routers that hold a reference to the
  // original pushState captured before our monkey-patch). Title changes are a
  // reliable navigation signal for most SPAs.
  try {
    if (typeof MutationObserver !== 'undefined' && document.head) {
      const _titleObserver = new MutationObserver(() => {
        if (location.href !== lastHref) handleLocationChange();
      });
      _titleObserver.observe(document.head, { childList: true, subtree: true, characterData: true });
    }
  } catch {}

  // H13: monkey-patch pushState/replaceState so React Router / Next.js
  // route changes synchronously fan out a 'notate:url-changed' event.
  // chrome.tabs.onUpdated (used by sidepanel-frame.js) doesn't fire for
  // history.pushState, so without this hook pins stay anchored to the
  // OLD url's comment set until full reload.
  try {
    const _origPushState = history.pushState;
    const _origReplaceState = history.replaceState;
    history.pushState = function () {
      const ret = _origPushState.apply(this, arguments);
      try { window.dispatchEvent(new Event('notate:url-changed')); } catch {}
      return ret;
    };
    history.replaceState = function () {
      const ret = _origReplaceState.apply(this, arguments);
      try { window.dispatchEvent(new Event('notate:url-changed')); } catch {}
      return ret;
    };
  } catch {}
  let _lastSeenHref = location.href;
  function _onSpaUrlChange() {
    const newHref = location.href;
    if (newHref === _lastSeenHref) return;
    _lastSeenHref = newHref;
    // Tell the service worker so it can broadcast COMMENTS_UPDATED for
    // the new URL — without this round-trip the panel's comment list
    // stays bound to the previous route.
    if (_extensionContextAlive()) {
      try {
        chrome.runtime.sendMessage({ type: 'URL_CHANGED', url: newHref })
          .catch(() => {});
      } catch {}
    }
    // handleLocationChange diffs against its own lastHref and re-runs
    // renderPins() for the new URL; it also dismisses any stale composer.
    handleLocationChange();
    // Reposition existing pins immediately in case the new route shares
    // anchors with the old one (e.g. tab switch within an SPA).
    repositionPins();
  }
  window.addEventListener('notate:url-changed', _onSpaUrlChange);
  window.addEventListener('resize', _onResize);
  window.addEventListener('scroll', repositionPins, { passive: true });

  renderPins();
})();
