// In-page side panel + FAB + master on/off state for Notate.
//
// Mental model: each origin has a persistent ON/OFF flag in chrome.storage.local
// (`notateActive::<origin>`). When ON, the side-panel iframe, the FAB, and the
// pin-overlay highlighter all appear together. When OFF, all three are gone
// and the page is untouched. Shake / hotkey / FAB click / toolbar all toggle.
//
// The iframe avoids chrome.sidePanel.open() (Arc and some Chromium forks don't
// implement that API). Loading sidepanel/index.html as an iframe works
// everywhere because it's declared in `web_accessible_resources`.
(() => {
  // Iframe guard: with all_frames:true in manifest.json this script is now
  // injected into every same-origin sub-frame too. The side rail / FAB /
  // toolbar are top-frame UI only — there is no meaningful place to dock a
  // 420px panel inside an embedded YouTube player or Stripe widget. So we
  // bail immediately in any sub-frame context. pin-overlay.js still runs
  // there to allow pinning inside the iframe; only the rail is top-only.
  // Detection uses window.top === window.self which works for same-origin
  // iframes; for cross-origin iframes accessing window.top throws, which
  // we treat as "we're in a sub-frame" via the try/catch fallback.
  try {
    if (window.top !== window.self) return;
  } catch {
    // Cross-origin frame access throws — definitely a sub-frame.
    return;
  }
  if (window.__notateSidepanelFrameWired) return;
  window.__notateSidepanelFrameWired = true;

  // Catch-all for "Extension context invalidated" rejections — see the
  // matching block in pin-overlay.js for the rationale. When the user
  // (or the dev hot-reload) reloads the extension, the page's still-
  // running content scripts keep holding stale chrome.runtime handles;
  // any subsequent chrome.runtime.sendMessage rejects with that error.
  // Once we see one such rejection there's no recovery short of a page
  // reload, so swallowing it silently is the right move.
  window.addEventListener('unhandledrejection', (ev) => {
    const msg = String(ev.reason?.message || ev.reason || '');
    if (msg.includes('Extension context invalidated')) ev.preventDefault();
  });

  const FRAME_ID = '__notate_sidepanel_frame__';
  const PUSH_STYLE_ID = '__notate_push_style__';
  const TOOLBAR_ID = '__notate_edge_rail__';
  const WIDTH = 420;
  const WIDE_WIDTH = 760;
  // Toolbar shell width: 32px button + 2px×2 margin + 1px left border ≈ 37px.
  // We push the layout viewport by RAIL_WIDTH when the panel is collapsed but
  // Notate is still active, so the toolbar never overlays page content (and
  // pin mode can still hit elements that would otherwise sit beneath
  // it). Slightly larger than the toolbar so there's a visual breathing gap.
  const RAIL_WIDTH = 40;
  // Respect the OS reduced-motion preference: every positional tween in this
  // file (panel slide, layout push, rail slide, pill, chevron) derives its
  // duration from these, so they all collapse to instant cuts together.
  // Lightweight color/opacity cues keep their short fades — reduced motion
  // means no movement, not no feedback.
  const REDUCED_MOTION = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const ANIM_MS = REDUCED_MOTION ? 0 : 220;
  const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
  // TUR-186: the edge rail is vertically draggable by its grip handle. The top
  // offset is a GLOBAL UI preference (not per-origin) persisted here. The
  // default must match the `top: 56px` set in ensureToolbar's cssText.
  const RAIL_TOP_KEY = 'notateRailTop';
  const RAIL_DEFAULT_TOP = 56;
  const RAIL_MARGIN = 8; // min gap kept between the rail and the viewport edges

  // Capture-mode tracked on the host page (the toolbar lives here, and so do the
  // pin-overlay handlers that actually enter the modes). This is a TAB
  // SELECTION, not "is the mode currently entered" — the toolbar behaves like
  // a radio: exactly one of normal / pin / screenshot is always selected
  // (or settings, tracked via isSettingsOpen). Default 'normal' so a
  // first-time / signed-out user lands on the no-capture tab — pin and
  // screenshot are auth-locked until the user signs in.
  //
  // Esc / toggle-off only changes what's happening in pin-overlay (the
  // veil disappears); the toolbar tab selection persists. Only EXPLICIT mode
  // switches (toolbar click, ⇧I/⇧S, panel P/S) flip this value.
  let currentCaptureMode = 'normal';
  // Screen recording (§2/§3): single state var for the rail record button's
  // lifecycle. 'idle' shows the video icon; 'countdown' animates 3→2→1 in the
  // button; 'recording' shows a solid red ● (click to stop); 'stopped' is the
  // brief settle before returning to idle while the composer opens.
  let recordingState = 'idle';
  // Default capture bitrate (~2.5 Mbps, matches the panel's 720p preset). The
  // rail has no quality picker — recordings are quick captures, not exports.
  const RECORD_BITRATE_BPS = 2_500_000;
  // Hard cap on a single recording (TUR-400). Recordings are quick captures
  // and the composer/compression path is tuned for short clips; a 30-second
  // ceiling keeps files attachable and lets the HUD show a real "time left"
  // countdown + auto-stop. WARN is when the remaining readout turns red.
  const RECORD_MAX_MS = 30_000;
  const RECORD_WARN_MS = 10_000;
  // Screen recording is gated by the `screen_recording` feature flag (OFF by
  // default). The panel resolves flags server-side and caches them in
  // chrome.storage.local under this key; the rail reads the same cache so its
  // record button appears only when the flag is on — mirroring the panel UI.
  // Fail closed: hidden until we positively read an enabled flag.
  const FEATURE_FLAGS_KEY = 'notate:feature_flags';
  const RECORD_TRACK_ID = '__notate_rail_record_track__';
  async function applyScreenRecordingFlagToRail() {
    let on = false;
    try {
      const o = await chrome.storage.local.get(FEATURE_FLAGS_KEY);
      const flags = o && o[FEATURE_FLAGS_KEY];
      on = !!(flags && flags.screen_recording === true);
    } catch (_) { on = false; }
    const track = document.getElementById(RECORD_TRACK_ID);
    if (track) track.style.display = on ? '' : 'none';
  }
  // Whether a recording started from the rail should include microphone
  // audio. Two gates, both required: the `screen_recording` rollout flag (mic
  // is part of the recording feature — one flag gates both) AND the user's own
  // opt-in toggle (Settings → Recording — the only place mic permission can
  // actually be granted, since the offscreen document that does the capturing
  // has no visible surface to show that prompt on). Re-read on every recording
  // start rather than cached at rail-init time so a mid-session flag flip or
  // Settings toggle takes effect immediately.
  const RECORDING_SETTINGS_KEY = 'notateRecordingSettings';
  async function resolveMicRecordingEnabled() {
    try {
      const o = await chrome.storage.local.get([FEATURE_FLAGS_KEY, RECORDING_SETTINGS_KEY]);
      const flags = o && o[FEATURE_FLAGS_KEY];
      const flagOn = !!(flags && flags.screen_recording === true);
      const settings = o && o[RECORDING_SETTINGS_KEY];
      const userOptedIn = !!(settings && settings.micEnabled === true);
      return flagOn && userOptedIn;
    } catch (_) { return false; }
  }
  // Is the recording feature (mic included) rolled out to this user?
  async function resolveMicFlagOn() {
    try {
      const o = await chrome.storage.local.get(FEATURE_FLAGS_KEY);
      const flags = o && o[FEATURE_FLAGS_KEY];
      return !!(flags && flags.screen_recording === true);
    } catch (_) { return false; }
  }
  async function resolveMicOptedIn() {
    try {
      const o = await chrome.storage.local.get(RECORDING_SETTINGS_KEY);
      const s = o && o[RECORDING_SETTINGS_KEY];
      return !!(s && s.micEnabled === true);
    } catch (_) { return false; }
  }
  // Persist the mic opt-in. Turning it ON without a prior grant can't succeed
  // from here (the offscreen recorder has no surface to prompt on), so we open
  // the top-level mic-permission page which requests getUserMedia and writes
  // micEnabled=true itself on grant. Turning it OFF just clears the flag.
  async function setMicOptIn(next) {
    if (next) {
      try {
        chrome.runtime.sendMessage({ type: 'OPEN_MIC_PERMISSION' });
      } catch (_) { /* SW asleep — user can retry from the toggle */ }
      return;
    }
    try {
      const o = await chrome.storage.local.get(RECORDING_SETTINGS_KEY);
      const s = (o && o[RECORDING_SETTINGS_KEY]) || {};
      s.micEnabled = false;
      await chrome.storage.local.set({ [RECORDING_SETTINGS_KEY]: s });
    } catch (_) { /* best-effort */ }
  }
  // Separately tracks whether pin-overlay is actually IN a capture mode
  // (the pick veil / screenshot veil is up). currentCaptureMode is the
  // selected toolbar tab — it persists even when no mode is entered.
  // This one mirrors pin-overlay's live state via the notate:mode-changed
  // event so the toolbar click handler can branch on it: clicking the
  // currently-entered mode's tab exits the mode instead of re-entering.
  let currentEnteredMode = null;
  // Mirrors the panel's current view so the toolbar can highlight the settings
  // button with the same active-pill treatment used for capture mode tabs.
  // Mutated through setSettingsOpen() below — never assigned directly — so
  // the `notate:settings-changed` event fires for every flip. pin-overlay
  // listens to that event and exits any active capture mode whenever
  // settings opens, returning the cursor to normal.
  let isSettingsOpen = false;
  // The side-panel iframe has its own document, so host-page synthetic/event
  // paths may only see the iframe shell. The panel posts this when an editable
  // field inside it gains/loses focus.
  let isPanelEditableFocused = false;
  // Mirrors panel auth state. The pin/screenshot tabs render disabled
  // while this is false — clicking is a no-op and the hover tooltip
  // says "Sign in to start capturing" instead of the mode name. The
  // React AuthGate posts `__notate_auth_changed__` on every resolve.
  // Default true so anyone running the old build (no auth gate) keeps
  // working; the React panel flips it to false on first paint if the
  // user isn't signed in yet.
  let isSignedIn = false;
  function setSignedIn(v) {
    v = !!v;
    if (v === isSignedIn) return;
    const wasSignedIn = isSignedIn;
    isSignedIn = v;
    updateToolbarEnabledState();
    updateToolbarIconForState();
    // The auth gate flipped open. The toolbar tab has been showing pin/
    // screenshot as selected the whole time, but applyState's auto-enter
    // was gated on `isSignedIn === true` (we don't want to drop a capture
    // veil while the login wall is up). Now that auth is real, fire the
    // enter event so the cursor finally matches what the toolbar's been
    // advertising — no second click required. The earlier first-login
    // race fix wired this through `notate:view-changed === 'list'`, but
    // post-login the panel was already in the list view, so the message
    // never re-fired. Driving it from setSignedIn is the unconditional
    // hook that catches every sign-in path (Google OAuth, dev bypass,
    // session restore).
    if (v && !wasSignedIn && isActive && currentCaptureMode && !isSettingsOpen && !currentEnteredMode) {
      requestAnimationFrame(() => {
        if (!isActive || !isSignedIn || isSettingsOpen || currentEnteredMode) return;
        window.dispatchEvent(
          new CustomEvent('notate:enter-capture-mode', { detail: { mode: currentCaptureMode } })
        );
      });
    }
  }
  function setSettingsOpen(open) {
    open = !!open;
    if (open === isSettingsOpen) return;
    isSettingsOpen = open;
    // Include the currently-selected toolbar tab so pin-overlay can fall
    // back to it when restoring after Settings closes — the tab is the
    // user's persistent "selected mode" even when the picker veil isn't
    // live, and they expect that selection to survive a Settings round-trip.
    window.dispatchEvent(
      new CustomEvent('notate:settings-changed', { detail: { open, selectedTab: currentCaptureMode } })
    );
    updateToolbarIconForState();
  }

  const ORIGIN = (() => { try { return new URL(location.href).origin; } catch { return ''; } })();
  const STORAGE_KEY = ORIGIN ? 'notateActive::' + ORIGIN : null;

  let isActive = false;
  // Independent of isActive. When the extension is on (isActive=true), the
  // user can collapse the iframe without exiting — the toolbar stays visible
  // and the panel-toggle icon flips state. The X button is still the only
  // way to fully exit (sets isActive=false, which hides the toolbar too).
  let isPanelOpen = true;

  /* -------------------- Side-panel iframe -------------------- */
  function isOpen() { return !!document.getElementById(FRAME_ID); }

  function openPanel() {
    if (isOpen()) return;
    const f = document.createElement('iframe');
    f.id = FRAME_ID;
    f.setAttribute('data-notate-ui', 'sidepanel-frame');
    // §3.5: explicit sandbox. The extension CSP already blocks remote
    // scripts and plugins; sandbox is belt-and-suspender preventing the
    // panel from issuing top-level navigations of the host page.
    f.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups');
    // Delegate the host page's microphone permission to this cross-origin
    // extension iframe. Without `allow="microphone"`, getUserMedia() inside the
    // panel (the Settings "Include microphone audio" toggle) is refused by
    // Permissions-Policy — the denial shows up as "access denied" even though
    // Chrome's site-settings block list is empty. With it, the toggle can
    // actually prompt for mic, and the grant persists for the extension origin
    // so the offscreen recorder can capture audio at record time.
    f.setAttribute('allow', 'microphone');
    f.setAttribute('referrerpolicy', 'no-referrer');
    f.src = chrome.runtime.getURL('sidepanel/index.html');
    f.style.cssText = [
      'position: fixed !important',
      'top: 0 !important', 'right: 0 !important', 'bottom: 0 !important',
      'width: ' + WIDTH + 'px !important',
      'height: 100vh !important',
      'border: none !important',
      'margin: 0 !important', 'padding: 0 !important',
      'background: white !important',
      // Straight edges — the toolbar provides all the corner language.
      'border-radius: 0 !important',
      'box-shadow: -6px 0 24px -4px rgba(0,0,0,0.10), -1px 0 0 rgba(0,0,0,0.03) !important',
      // Same level as the pin-overlay host (2147483646); the host content sits
      // left of the panel so they never overlap here. While a composer is open
      // the panel dips to …644 (notate:composer-state handler) so the composer,
      // which can extend over the panel, renders above it. (B-33)
      'z-index: 2147483646 !important',
      'transform: translateX(' + WIDTH + 'px)',
      // Covers transform (slide) AND width (narrow↔wide resize). Kept
      // in sync with the FRAME_TRANSITION constant used by resizePanel
      // and closePanel — see comment there.
      'transition: transform ' + ANIM_MS + 'ms ' + EASE + ', width ' + ANIM_MS + 'ms ' + EASE,
      'color-scheme: light',
    ].join('; ');
    document.documentElement.appendChild(f);
    injectPushStyle(WIDTH);
    requestAnimationFrame(() => { f.style.transform = 'translateX(0)'; });
  }

  function injectPushStyle(w) {
    // History:
    //   1. First we did `body { margin-right: W }`. Worked for normal flow
    //      but `position: fixed` descendants ignored it — Gmail/Jira top
    //      bars sailed under the panel.
    //   2. Then `body { width: calc(100vw - W); transform: translateZ(0) }`.
    //      The transform made <body> a containing block for fixed kids,
    //      which solved the top-bar overlap on those two sites — but it
    //      also silently rewrote the containing-block tree for every SPA
    //      whose layout depended on <body> NOT being a containing block.
    //      That turned out to be most of the sites the user tried; the
    //      panel either floated over content, or the page mis-measured
    //      itself and laid out at the wrong width.
    //
    // Current strategy: shift the layout viewport itself by setting
    // `margin-right` on <html>. The <html> element is the initial
    // containing block in CSS; shrinking its inline size by W reduces
    // the layout viewport for normal-flow content AND for fixed-
    // positioned descendants, because both anchor to the initial
    // containing block. No transform, no body width override, no
    // containing-block-tree surgery — so SPAs with their own layout
    // contracts keep working. The single property + transition stays
    // frame-aligned with the iframe's translateX slide.
    //
    // Known trade-off: `window.innerWidth` / `100vw` reflect the device
    // viewport, not the layout viewport. Sites that explicitly compute
    // widths from `100vw` (rare) will still overflow into the panel
    // area; we can ship a per-origin override for those later if needed.
    removePushStyle();
    const s = document.createElement('style');
    s.id = PUSH_STYLE_ID;
    s.textContent =
      'html {' +
      '  margin-right: ' + w + 'px !important;' +
      '  transition: margin-right ' + ANIM_MS + 'ms ' + EASE + ' !important;' +
      '}' +
      // The margin-right above shrinks the HTML box — sufficient for sites
      // that use `width: 100%` / normal flow. Modern portfolios and design
      // sites lean on `width: 100vw` (or 100svw/dvw) for hero sections and
      // full-bleed bands; `vw` resolves to the viewport, NOT the html box,
      // so those bands extruded straight through the panel as an overlay.
      // Clipping body's overflow on the X axis hides the spillover without
      // touching the page's containing-block tree. `overflow-x: clip` is
      // preferred over `hidden` because it doesn't create a scroll
      // container (which would break `position: sticky` descendants).
      'body {' +
      '  overflow-x: clip !important;' +
      '}';
    (document.head || document.documentElement).appendChild(s);
    // Belt-and-braces: also set the inline style on <html>. Stylesheet
    // injection alone loses to site rules that re-declare `html { margin: 0
    // !important }` later in the cascade (some design tools, Linear, certain
    // SPA shells do this on every layout pass). Inline style + !important
    // beats any external stylesheet regardless of declaration order, so the
    // push survives even hostile resets.
    try {
      document.documentElement.style.setProperty('margin-right', w + 'px', 'important');
      document.documentElement.style.setProperty('transition', 'margin-right ' + ANIM_MS + 'ms ' + EASE, 'important');
    } catch { /* SVG roots etc. — fall back to stylesheet only */ }
  }

  function removePushStyle() {
    const s = document.getElementById(PUSH_STYLE_ID);
    if (s) s.remove();
    try {
      document.documentElement.style.removeProperty('margin-right');
      document.documentElement.style.removeProperty('transition');
    } catch { /* noop */ }
  }

  // Iframe transition string — covers ALL animated properties (transform
  // for slide-in/out, width for narrow↔wide). Centralized so every flow
  // (openPanel, resizePanel, closePanel) uses the same string. Previously
  // resizePanel was overriding this to `width 0.22s` only, which killed
  // the transform transition — so closing the panel after ever opening
  // Create Issue would snap shut without animating, and the toolbar's
  // transform-driven slide had no panel motion to track against.
  const FRAME_TRANSITION =
    'transform ' + ANIM_MS + 'ms ' + EASE + ', width ' + ANIM_MS + 'ms ' + EASE;

  function resizePanel(wide) {
    const f = document.getElementById(FRAME_ID);
    if (!f) return;
    const target = wide ? WIDE_WIDTH : WIDTH;
    f.style.transition = FRAME_TRANSITION;
    f.style.width = target + 'px';
    injectPushStyle(target);
    // Slide the toolbar to stay flush against the new left edge.
    // Transform-based — same compositor pipeline as the iframe's
    // transform transition — so the two stay glued.
    const r = document.getElementById(TOOLBAR_ID);
    if (r) r.style.transform = 'translateX(-' + target + 'px)';
    // Tell pin-overlay so any active pick / screenshot veil recomputes
    // its bounds against the panel's new left edge. Without this, a veil
    // entered before the resize keeps its old `right` value and ends up
    // extending into the new wider-panel area as a faint dark overlay.
    window.dispatchEvent(new CustomEvent('notate:panel-resized'));
  }

  function closePanel() {
    const f = document.getElementById(FRAME_ID);
    if (f) {
      f.style.transition = FRAME_TRANSITION;
      f.style.width = WIDTH + 'px';
      f.style.transform = 'translateX(' + WIDTH + 'px)';
      window.setTimeout(() => { f.remove(); }, ANIM_MS + 40);
    }
    isPanelEditableFocused = false;
    // Shrink the layout viewport to just past the toolbar's right edge.
    // Removing the push entirely (the old behaviour) reclaimed the full
    // width but left the floating toolbar overlaying whatever sat under
    // it — pin mode couldn't reach elements there. Keeping a
    // RAIL_WIDTH gutter means the toolbar always has empty space behind it.
    //
    // When Notate is fully deactivated (isActive=false), animate the push
    // back to 0 and only THEN strip the style so the page glides back to
    // its natural width instead of snapping.
    if (isActive) {
      injectPushStyle(RAIL_WIDTH);
    } else {
      injectPushStyle(0);
      window.setTimeout(() => {
        // Bail if the user re-activated mid-tween — don't yank the push out
        // from under an in-flight activation.
        if (!isActive) removePushStyle();
      }, ANIM_MS + 40);
    }
  }

  /* -------------------- Edge toolbar -------------------- */
  // Always-visible vertical pill on the host page that sits flush against
  // the side panel's left edge when the panel is open, and against the
  // viewport's right edge when the panel is closed. Replaces the old FAB
  // and absorbs its role as the persistent open/close affordance.
  //
  // Two stacked icon slots:
  //   1. Current capture mode (cursor / crop) — click to flip.
  //   2. Panel open/close — click to toggleActive().
  //
  // Lives outside the iframe so the user can hit it without focusing the
  // panel, and stays visible while the panel is collapsed. State is mirrored
  // back to the panel via chrome.runtime broadcasts.

  function toolbarIconSvg(name) {
    // All glyphs lifted verbatim from lucide-react v1.17.0. Lucide is an
    // outline icon set — stroke-based paths, fill="none", uniform 2px
    // stroke, rounded line joins. Names map to lucide as:
    //   cursor       → mouse-pointer-2
    //   circle-dot   → crosshair
    //   aspect-ratio → crop
    //   panel-toggle → chevron-right
    //   video        → play
    //   exit         → x
    const HEAD = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
    const TAIL = '</svg>';
    const wrap = (body, cls = '') => `<svg ${cls ? `class="${cls}" ` : ''}width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
    if (name === 'cursor') {
      // lucide: mouse-pointer-2
      return HEAD + '<path d="M4.037 4.688a.495 .495 0 0 1 .651-.651l16 6.5a.5 .5 0 0 1-.063 .947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5 .5 0 0 1-.947 .063z"/>' + TAIL;
    }
    if (name === 'aspect-ratio') {
      // lucide: crop (two L-shaped paths form the corner brackets)
      return HEAD + '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0 -2 -2H2"/>' + TAIL;
    }
    if (name === 'circle-dot') {
      // lucide: crosshair (one outer circle + four 4-px crosshair lines)
      return HEAD + '<circle cx="12" cy="12" r="10"/><line x1="22" y1="12" x2="18" y2="12"/><line x1="6" y1="12" x2="2" y2="12"/><line x1="12" y1="6" x2="12" y2="2"/><line x1="12" y1="22" x2="12" y2="18"/>' + TAIL;
    }
    if (name === 'panel-toggle') {
      // lucide: chevron-right
      return wrap('<path d="m9 18 6 -6 -6 -6"/>', '__notate_chevron');
    }
    if (name === 'video') {
      // lucide: play
      return HEAD + '<path d="M5 5a2 2 0 0 1 3.008 -1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/>' + TAIL;
    }
    if (name === 'exit') {
      // lucide: x (two crossing strokes)
      return HEAD + '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>' + TAIL;
    }
    if (name === 'settings') {
      // lucide: settings (gear + center circle)
      return HEAD + '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43 .25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73 .73l-.22 .38a2 2 0 0 0 .73 2.73l.15 .1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15 .09a2 2 0 0 0-.73 2.73l.22 .38a2 2 0 0 0 2.73 .73l.15-.08a2 2 0 0 1 2 0l.43 .25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15 .08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15 .08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>' + TAIL;
    }
    return '';
  }

  // Custom floating tooltip for toolbar buttons — a small dark bubble that
  // sits to the LEFT of the icon (since the toolbar itself is on the right
  // edge), shows the label and an optional keyboard shortcut, and
  // appears after a short hover delay. We avoid the browser's native
  // `title` tooltip because it has bad positioning, a long built-in
  // delay, and can't render a shortcut pill alongside the label.
  let _toolbarTooltipEl = null;
  let _toolbarTooltipTimer = null;

  function ensureRailTooltipEl() {
    if (_toolbarTooltipEl) return _toolbarTooltipEl;
    const el = document.createElement('div');
    el.setAttribute('data-notate-ui', 'rail-tooltip');
    el.style.cssText = [
      'all: initial',
      'position: fixed',
      'top: 0', 'left: 0',
      'transform: translate(-9999px, -9999px)', // off-screen until positioned
      'background: oklch(0.141 0.005 285.823)',
      'color: white',
      'font: 12px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      'letter-spacing: -0.1px',
      'padding: 6px 9px',
      'border-radius: 9px',
      'box-shadow: 0 4px 14px rgba(0,0,0,0.18), 0 1px 2px rgba(0,0,0,0.08)',
      'white-space: nowrap',
      'pointer-events: none',
      'opacity: 0',
      'transition: opacity 110ms ease',
      'z-index: 2147483647',
      'display: inline-flex',
      'align-items: center',
      'gap: 8px',
    ].join('; ');
    (document.body || document.documentElement).appendChild(el);
    _toolbarTooltipEl = el;
    return el;
  }

  function showToolbarTooltipFor(btn, label, shortcut) {
    const el = ensureRailTooltipEl();
    // B-23 a11y: bridge the tooltip into native semantics so screen
    // readers announce it. role="tooltip" + aria-describedby on the
    // anchor button is the minimum WAI-ARIA pattern.
    if (!el.id) el.id = '__notate_toolbar_tooltip__';
    el.setAttribute('role', 'tooltip');
    if (btn && btn.setAttribute) btn.setAttribute('aria-describedby', el.id);
    // B-19: createElement + textContent instead of innerHTML with
    // template-literal substitution. Today `label` and `shortcut` are
    // hard-coded constants supplied by the toolbar config; this keeps
    // a future contributor from accidentally piping comment text or
    // any other host-page-derived string into the host DOM.
    const labelSpan = document.createElement('span');
    labelSpan.textContent = label;
    if (shortcut) {
      const shortcutSpan = document.createElement('span');
      shortcutSpan.style.opacity = '0.55';
      shortcutSpan.style.fontVariantNumeric = 'tabular-nums';
      shortcutSpan.textContent = shortcut;
      el.replaceChildren(labelSpan, shortcutSpan);
    } else {
      el.replaceChildren(labelSpan);
    }
    // Two-rAF measure-then-place: first frame lays out the bubble at its
    // natural size off-screen; second frame reads the size and positions.
    requestAnimationFrame(() => {
      const br = btn.getBoundingClientRect();
      const tr = el.getBoundingClientRect();
      const top = Math.round(br.top + br.height / 2 - tr.height / 2);
      const left = Math.round(br.left - tr.width - 8);
      el.style.transform = 'translate(' + left + 'px, ' + top + 'px)';
      el.style.opacity = '1';
    });
  }

  function hideToolbarTooltip() {
    clearTimeout(_toolbarTooltipTimer);
    _toolbarTooltipTimer = null;
    if (_toolbarTooltipEl) _toolbarTooltipEl.style.opacity = '0';
  }

  function attachToolbarTooltip(btn, labelOrFn, shortcut) {
    btn.addEventListener('mouseenter', () => {
      clearTimeout(_toolbarTooltipTimer);
      // Auth-locked capture-mode tabs swap their tooltip from the usual
      // label/shortcut to a "Sign in to start capturing" prompt so the
      // user understands why the cursor doesn't change on click. We
      // also drop the delay so the prompt feels immediate (mode tabs
      // are the primary affordance — instant feedback matters here).
      if (btn.dataset.authLocked === 'true') {
        _toolbarTooltipTimer = setTimeout(
          () => showToolbarTooltipFor(btn, 'Sign in to start capturing', ''),
          120
        );
        return;
      }
      const label = typeof labelOrFn === 'function' ? labelOrFn() : labelOrFn;
      _toolbarTooltipTimer = setTimeout(
        () => showToolbarTooltipFor(btn, label, shortcut),
        350
      );
    });
    btn.addEventListener('mouseleave', hideToolbarTooltip);
    // Also hide on click — leaving the bubble lingering over a button
    // that just changed state feels janky.
    btn.addEventListener('click', hideToolbarTooltip);
  }

  /* -------------------- Recording countdown overlay -------------------- */
  // Full-viewport dim + big "3 → 2 → 1" while the recording countdown runs.
  // Sits BELOW the rail's z-index (2147483647) so the rail's pulsing red
  // record button stays visible above the dim; pointer-events: none so
  // clicks fall through to that button (letting the user cancel).
  const COUNTDOWN_ID = '__notate_countdown_overlay__';

  // Preload Inter Variable into THIS document's FontFaceSet so the countdown
  // overlay renders in Inter regardless of whether it's installed on the OS.
  // The panel iframe loads Inter via bundled CSS, but that's scoped to the
  // iframe document — the overlay lives in the host page and gets its own
  // FontFaceSet. content/fonts/inter.woff2 is a stable-path variable font
  // (48K, latin subset, weights 100-900) added to web_accessible_resources.
  // Called on first rail-init so the file is cached by the time the user
  // clicks Record; a font-display: swap fallback covers the "clicked Record
  // before the file finished loading" race — text is readable from frame 1,
  // then swaps to Inter when the FontFace resolves.
  let _interLoadPromise = null;
  function ensureInterLoaded() {
    if (_interLoadPromise) return _interLoadPromise;
    if (!('fonts' in document) || typeof window.FontFace !== 'function') {
      _interLoadPromise = Promise.resolve();
      return _interLoadPromise;
    }
    _interLoadPromise = (async () => {
      try {
        const url = chrome.runtime.getURL('content/fonts/inter.woff2');
        const face = new FontFace(
          'Notate Inter',
          `url(${url}) format('woff2-variations')`,
          { style: 'normal', weight: '100 900', display: 'swap' },
        );
        const loaded = await face.load();
        document.fonts.add(loaded);
      } catch (_) { /* fall through to system font */ }
    })();
    return _interLoadPromise;
  }
  function ensureCountdownOverlay() {
    let el = document.getElementById(COUNTDOWN_ID);
    if (el) return el;
    el = document.createElement('div');
    el.id = COUNTDOWN_ID;
    el.setAttribute('data-notate-ui', 'countdown-overlay');
    el.setAttribute('aria-live', 'polite');
    el.style.cssText = [
      'all: initial',
      'position: fixed',
      'inset: 0',
      // One below the rail (2147483647) but at/above the pin-overlay host
      // (2147483646) so the on-page pins don't punch through the countdown.
      // showCountdownOverlay() re-appends this element last so it wins the
      // DOM-order tie-break against the pin host at the same z-index.
      'z-index: 2147483646',
      'display: flex',
      'flex-direction: column',
      'align-items: center',
      'justify-content: center',
      'gap: 24px',
      'background: rgba(0,0,0,0.48)',
      'color: #fff',
      // Inter only per design spec. The panel iframe bundles Inter Variable
      // (see sidepanel-app/src/index.css @fontsource-variable/inter), but the
      // countdown overlay lives in the HOST page and can only pick up Inter
      // if it's installed on the OS — most designer machines have it. Falls
      // through to system sans-serif otherwise.
      // 'Notate Inter' is the FontFace name loaded by ensureInterLoaded()
      // from a bundled woff2. Falls back to any OS-installed Inter, then
      // system sans-serif — covers the case where the FontFace load fails.
      "font-family: 'Notate Inter', 'Inter Variable', Inter, sans-serif",
      'pointer-events: none',
      'opacity: 0',
      'transition: opacity 180ms ease-out',
    ].join('; ');
    const label = document.createElement('div');
    // Sizes clamp to viewport so a laptop / narrow window doesn't have the
    // label crowding the digit above it. 8vmin/55vmin keeps the label-to-
    // number ratio near the desktop target (66/504 ≈ 0.13) on any screen.
    label.style.cssText =
      'font-weight: 500;' +
      'font-size: clamp(22px, 5.6vmin, 46px);' +
      'line-height: 1;' +
      'letter-spacing: 0.02em;' +
      'opacity: 0.9;';
    label.textContent = 'Recording in';
    const number = document.createElement('div');
    number.dataset.role = 'number';
    // 400 (regular) instead of 700 (bold) reads cleaner at large sizes —
    // bold digits at ~350px felt like chunky blocks. Sizes shrunk 30% from
    // the previous max/min (504→353, 280→196, 55vmin→38.5vmin).
    number.style.cssText =
      'font-weight: 400;' +
      'font-size: clamp(196px, 38.5vmin, 353px);' +
      'line-height: 1;' +
      'font-variant-numeric: tabular-nums;' +
      'letter-spacing: -0.03em;' +
      'text-shadow: 0 4px 24px rgba(0,0,0,0.35);';
    el.appendChild(label);
    el.appendChild(number);
    document.documentElement.appendChild(el);
    return el;
  }
  function showCountdownOverlay(n) {
    const el = ensureCountdownOverlay();
    // Re-append last so, at the shared z-index with the pin-overlay host, the
    // countdown wins the stacking tie-break and pins render beneath it.
    try { document.documentElement.appendChild(el); } catch (_) {}
    const num = el.querySelector('[data-role="number"]');
    if (num) {
      num.textContent = String(n);
      // Heartbeat on each swap: scale in from 1.35 → 1.0, opacity 0.35 → 1.
      // Matches the visual grammar the rail already uses (short spring-eased
      // pops for state changes) and gives each digit a distinct beat.
      if (!REDUCED_MOTION && num.animate) {
        try {
          num.animate(
            [
              { transform: 'scale(1.35)', opacity: 0.35 },
              { transform: 'scale(1)', opacity: 1 },
            ],
            { duration: 280, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }
          );
        } catch (_) {}
      }
    }
    requestAnimationFrame(() => { el.style.opacity = '1'; });
  }
  function hideCountdownOverlay() {
    const el = document.getElementById(COUNTDOWN_ID);
    if (!el) return;
    el.style.opacity = '0';
    setTimeout(() => { try { el.remove(); } catch (_) {} }, 220);
  }

  function ensureToolbar() {
    let r = document.getElementById(TOOLBAR_ID);
    if (r) return r;
    if (!document.body && !document.documentElement) return null;

    r = document.createElement('div');
    r.id = TOOLBAR_ID;
    r.setAttribute('data-notate-ui', 'rail');
    // Flat container; the two children are real <button>s so they handle
    // focus/click semantics correctly. `all: initial` resets host-page CSS.
    r.style.cssText = [
      'all: initial',
      'position: fixed',
      'top: 56px',
      // We position the toolbar at the viewport's RIGHT edge and slide it
      // LEFT by the panel's current width via `transform: translateX(-Wpx)`
      // when the panel is open. Animating `transform` keeps the toolbar
      // on the GPU compositor — same pipeline as the panel iframe's own
      // `transform: translateX(...)` slide — so the two stay glued
      // together for the full 220ms. The previous approach animated the
      // `right` property, which is a layout property that runs on the
      // main thread: even with the same duration + easing, the panel
      // (compositor) and toolbar (main thread) would visibly desync
      // mid-animation, especially under jank or when the host page is
      // doing other work.
      'right: 0px',
      'transform: translateX(0)',
      'display: flex',
      'flex-direction: column',
      // Single source of truth for inter-section spacing. Children
      // (toggleTrack, modeTrack) drop their own margins and inherit a
      // 4px gap on all sides from the rail, so the visual rhythm reads
      // as identical edge-padding ↔ inter-track-gap.
      'padding: 4px',
      'gap: 4px',
      'background: oklch(0.995 0 0)',
      'color: oklch(0.141 0.005 285.823)',
      // Softer, more diffuse border so the page-facing edge reads as a
      // gentle bevel rather than a hard line. Right edge has no border
      // because the toolbar sits flush against the panel / viewport.
      'border: 1px solid oklch(0.92 0.004 286 / 0.55)',
      'border-right: none',
      // Left two corners are convex-rounded; right two corners are handled
      // by the concave fillets that bridge the junction with the panel.
      'border-radius: 14px 0 0 14px',
      // Two-layer shadow: a wide diffuse one for ambient lift, and a tight
      // tucked-in highlight that hugs the rounded edge.
      'box-shadow: -6px 0 16px -6px rgba(0,0,0,0.12), -1px 0 0 rgba(0,0,0,0.02), 0 1px 2px rgba(0,0,0,0.04)',
      // overflow: visible so the fillet elements (positioned at top:-S /
      // bottom:-S) can paint outside the toolbar's bounding box.
      'overflow: visible',
      'z-index: 2147483647',
      // Default to hidden — applyState(true) flips us visible.
      'opacity: 0',
      'pointer-events: none',
      // Hint the compositor: promote the toolbar to its own layer so the
      // transform animation runs without re-painting / re-layout on every
      // frame.
      'will-change: transform, opacity',
      'transition: transform ' + ANIM_MS + 'ms ' + EASE + ', opacity ' + ANIM_MS + 'ms ' + EASE,
      'font: 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      // Smooth subpixel antialiasing on the curve edges.
      '-webkit-font-smoothing: antialiased',
    ].join('; ');

    // Spring curve used across all rail micro-interactions (hover scale,
    // press compress, sliding pill). Hoisted so the toggle button can
    // reuse it before the modeTrack section runs.
    const SPRING = 'cubic-bezier(.34, 1.56, .64, 1)';  // matches --ease-spring

    // Helper: 32×32 icon button sized to sit inside a "track" container.
    // Same hit area as a mode-tab so the chevron and the capture-mode tabs
    // line up perfectly when their tracks stack. With the 3 px track
    // padding the outer shell is 38 px, matching the iOS-style segmented-
    // control proportions.
    const mkTrackBtn = (id, ariaLabel) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.id = id;
      b.setAttribute('aria-label', ariaLabel);
      b.style.cssText = [
        'all: unset',
        'position: relative',
        'z-index: 1',
        'display: flex',
        'align-items: center', 'justify-content: center',
        'width: 32px', 'height: 32px',
        'box-sizing: border-box',
        'border-radius: 10px',
        'cursor: pointer',
        'color: oklch(0.30 0.005 286)',
        'transition: color 140ms ' + SPRING + ', transform 140ms ' + SPRING,
        'will-change: transform',
      ].join('; ');
      return b;
    };

    // Helper: muted rounded outer container (the "track"). Shared by the
    // toggle and the capture-mode tab group so both read as the same
    // shadcn-style segmented surface.
    const mkTrack = (id) => {
      const t = document.createElement('div');
      t.id = id;
      t.style.cssText = [
        'position: relative',
        'display: flex',
        'flex-direction: column',
        'align-items: stretch',
        'gap: 0',
        'padding: 3px',
        'background: oklch(0.93 0.003 286 / 0.7)',
        'border-radius: 12px',
      ].join('; ');
      return t;
    };

    // ── #0: Drag grip — TOP of the toolbar. Grab to slide the whole rail
    // vertically (TUR-186). Vertical position rides on `top`; the horizontal
    // open/close slide owns `transform: translateX`, and the rail's transition
    // animates transform/opacity only — so dragging `top` is instant (no lag)
    // and the two axes never fight.
    let _railDragging = false;
    let _railDragStartY = 0;
    let _railDragStartTop = 0;
    const grip = document.createElement('div');
    grip.id = '__notate_rail_grip__';
    grip.setAttribute('data-notate-ui', 'rail-grip');
    grip.setAttribute('role', 'button');
    grip.setAttribute('aria-label', 'Drag to move the Notate toolbar up or down');
    grip.dataset.testid = 'rail-drag-grip';
    grip.style.cssText = [
      'display: flex',
      'align-items: center',
      'justify-content: center',
      'height: 13px',
      'margin-bottom: 1px',
      'color: oklch(0.66 0.01 286)',
      'cursor: grab',
      'border-radius: 8px',
      'touch-action: none', // we own the gesture — don't let the browser pan/scroll
      'user-select: none',
      '-webkit-user-select: none',
      'transition: color 140ms ' + SPRING,
    ].join('; ');
    grip.innerHTML =
      '<svg width="16" height="10" viewBox="0 0 16 10" fill="currentColor" aria-hidden="true">' +
      '<circle cx="3" cy="3" r="1.1"/><circle cx="8" cy="3" r="1.1"/><circle cx="13" cy="3" r="1.1"/>' +
      '<circle cx="3" cy="7" r="1.1"/><circle cx="8" cy="7" r="1.1"/><circle cx="13" cy="7" r="1.1"/>' +
      '</svg>';
    grip.addEventListener('mouseenter', () => { if (!_railDragging) grip.style.color = 'oklch(0.45 0.01 286)'; });
    grip.addEventListener('mouseleave', () => { if (!_railDragging) grip.style.color = 'oklch(0.66 0.01 286)'; });
    grip.addEventListener('pointerdown', (e) => {
      if (!isActive) return;
      // Own the gesture: stop text selection / page scroll-through and capture
      // the pointer so the drag tracks even if the cursor leaves the grip.
      e.preventDefault();
      e.stopPropagation();
      _railDragging = true;
      _railDragStartY = e.clientY;
      _railDragStartTop = parseFloat(r.style.top) || RAIL_DEFAULT_TOP;
      grip.style.cursor = 'grabbing';
      try { grip.setPointerCapture(e.pointerId); } catch (_) {}
    });
    grip.addEventListener('pointermove', (e) => {
      if (!_railDragging) return;
      r.style.top = clampRailTop(_railDragStartTop + (e.clientY - _railDragStartY)) + 'px';
    });
    const _endRailDrag = (e) => {
      if (!_railDragging) return;
      _railDragging = false;
      grip.style.cursor = 'grab';
      try { grip.releasePointerCapture(e.pointerId); } catch (_) {}
      persistRailTop(parseFloat(r.style.top) || RAIL_DEFAULT_TOP);
    };
    grip.addEventListener('pointerup', _endRailDrag);
    grip.addEventListener('pointercancel', _endRailDrag);
    r.appendChild(grip);

    // ── #1: Side-panel toggle — TOP of the toolbar.
    // Distinct from the X at the bottom: this leaves the extension
    // active and the toolbar visible; it only collapses the iframe so the
    // page is fully usable. The user's last choice survives a full
    // exit-and-back cycle so workflows stay sticky.
    const toggleTrack = mkTrack('__notate_rail_toggle_track__');
    const panelBtn = mkTrackBtn(
      '__notate_rail_panel_toggle__',
      'Show side panel'
    );
    panelBtn.dataset.testid = 'rail-panel-toggle';
    panelBtn.innerHTML = toolbarIconSvg('panel-toggle');
    // Animate the chevron SVG rotation — same duration as the panel slide.
    const _chev = panelBtn.querySelector('.__notate_chevron');
    if (_chev) {
      _chev.style.transition = 'transform ' + (REDUCED_MOTION ? 0 : 240) + 'ms cubic-bezier(0.4, 0, 0.2, 1)';
      _chev.style.transformOrigin = '50% 50%';
      _chev.style.display = 'block';
    }
    // Hover/press feedback: scale instead of a background tint. The muted
    // track behind the button already darkens the surface, so a hover bg
    // of the same shade wouldn't read at all — scale gives the affordance.
    panelBtn.addEventListener('mouseenter', () => {
      panelBtn.style.transform = 'scale(1.12)';
    });
    panelBtn.addEventListener('mouseleave', () => {
      panelBtn.style.transform = 'scale(1)';
    });
    panelBtn.addEventListener('mousedown', () => {
      panelBtn.style.transform = 'scale(0.88)';
    });
    panelBtn.addEventListener('mouseup', () => {
      panelBtn.style.transform = 'scale(1)';
    });
    panelBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!isActive) return;
      togglePanelOpen();
    });
    attachToolbarTooltip(panelBtn, () => (isActive && isPanelOpen) ? 'Hide side panel' : 'Show side panel', '');
    toggleTrack.appendChild(panelBtn);
    r.appendChild(toggleTrack);

    // ── #2: Capture-mode tab group ───────────────────────────────────────
    // Vertical icon-only segmented control. Three tabs (pin / screenshot /
    // video) stacked inside a muted track, with a white pill that slides
    // between them on selection — matching the shadcn Tabs aesthetic.
    const MODE_TABS = [
      { mode: 'normal',     icon: 'cursor',    label: 'Cursor mode', shortcut: '⇧C',  msg: null                      },
      { mode: 'pin',        icon: 'circle-dot', label: 'Inspect element', shortcut: '⇧A',  msg: 'ENTER_PICK_MODE'          },
      { mode: 'screenshot', icon: 'aspect-ratio', label: 'Screenshot', shortcut: '⇧S',  msg: 'ENTER_SCREENSHOT_MODE' },
    ];

    // Outer track — muted rounded container, like shadcn's TabsList.
    const modeTrack = mkTrack('__notate_rail_mode_track__');

    // Sliding white pill — uses the project spring + will-change so the
    // compositor owns the layer. Hides via opacity+scale (Fluid Functionalism:
    // no layout thrash, pointer-events:none while invisible).
    // SPRING constant is already declared at the top of ensureToolbar().
    const modePill = document.createElement('div');
    modePill.id = '__notate_rail_mode_pill__';
    modePill.style.cssText = [
      'position: absolute',
      'left: 3px',
      'right: 3px',
      'height: 32px',
      'background: white',
      'border-radius: 9px',
      'box-shadow: 0 1px 3px rgba(0,0,0,0.12), 0 1px 2px rgba(0,0,0,0.06)',
      // Slide: calm decelerating curve on `top` — the pill is a basic control
      // hit rapidly during mode switching, so no overshoot/wobble here.
      // Fade+scale for appear/disappear.
      'transition: top ' + (REDUCED_MOTION ? 0 : 180) + 'ms ' + EASE + ', opacity 140ms ease, transform ' + (REDUCED_MOTION ? 0 : 180) + 'ms ' + EASE,
      'will-change: top, opacity, transform',
      'pointer-events: none',
      'z-index: 0',
      'top: 3px',
      // Start hidden — updateToolbarIconForState() reveals it on first paint.
      'opacity: 0',
      'transform: scale(0.85)',
    ].join('; ');
    modeTrack.appendChild(modePill);

    const modeButtons = [];
    for (const t of MODE_TABS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = '__notate_rail_mode_' + t.mode + '__';
      btn.setAttribute('aria-label', t.comingSoon ? t.label + ' (coming soon)' : /mode$/i.test(t.label) ? t.label : t.label + ' mode');
      btn.dataset.testid = 'rail-mode-' + t.mode;
      btn.dataset.mode = t.mode;
      btn.setAttribute('data-rail-tab', '');
      if (t.comingSoon) btn.dataset.comingSoon = 'true';
      btn.style.cssText = [
        'all: unset',
        'position: relative',
        'z-index: 1',
        'display: flex',
        'align-items: center',
        'justify-content: center',
        // Perfect square: 32×32. The pill below is left:3/right:3 inside
        // the 3px-padded track, so a 32px-wide button makes the pill
        // 32px wide too → square pill matching the square hit area.
        'width: 32px',
        'height: 32px',
        'border-radius: 10px',
        'cursor: pointer',
        'color: oklch(0.50 0.01 286)',
        // Icon colour + subtle scale both spring-eased for organic feel.
        'transition: color 140ms ' + SPRING + ', transform 140ms ' + SPRING,
        'will-change: transform',
        t.comingSoon ? 'opacity: 0.35' : '',
        t.comingSoon ? 'cursor: default' : '',
      ].filter(Boolean).join('; ');
      btn.innerHTML = toolbarIconSvg(t.icon);

      // Fluid Functionalism micro-interactions: scale up on hover,
      // compress on press — both spring-eased so they feel organic.
      if (!t.comingSoon) {
        btn.addEventListener('mouseenter', () => {
          if (btn.dataset.mode !== currentCaptureMode) {
            btn.style.transform = 'scale(1.12)';
          }
        });
        btn.addEventListener('mouseleave', () => {
          btn.style.transform = 'scale(1)';
        });
        btn.addEventListener('mousedown', () => {
          btn.style.transform = 'scale(0.88)';
        });
        btn.addEventListener('mouseup', () => {
          btn.style.transform = 'scale(1)';
        });
      }

      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!isActive) return;
        if (t.comingSoon) return;
        // Auth-locked: clicking does nothing — the hover tooltip already
        // explains why and the user has to sign in via the panel first.
        if (btn.dataset.authLocked === 'true') return;
        // Recording in progress (or its countdown): Pick/Screenshot modes
        // would throw up a capture veil mid-recording, so they're locked.
        // Cursor mode stays available — you can still browse while recording.
        if (t.mode !== 'normal' && (recordingState === 'recording' || recordingState === 'countdown')) return;
        // Cursor mode = "no capture active". Exit any live veil and park
        // the pill on this tab; nothing to dispatch beyond the exit.
        if (t.mode === 'normal') {
          if (currentEnteredMode) {
            try { window.dispatchEvent(new CustomEvent('notate:exit-capture-mode')); } catch (_) {}
          }
          setCaptureMode('normal');
          return;
        }
        if (currentEnteredMode === t.mode) {
          try { window.dispatchEvent(new CustomEvent('notate:exit-capture-mode')); } catch (_) {}
          return;
        }
        setCaptureMode(t.mode);
        // Talk directly to pin-overlay via a window event instead of
        // going through chrome.runtime.sendMessage → SW → tabs.sendMessage.
        // The SW is event-driven in MV3 and can be GC'd between user
        // actions; the first message after an idle period sometimes
        // arrives slowly or not at all, which manifested as "I clicked
        // Pin but nothing happened until I clicked it again." Both
        // sidepanel-frame.js and pin-overlay.js run in the same page,
        // so a CustomEvent is instant and never drops.
        try {
          window.dispatchEvent(
            new CustomEvent('notate:enter-capture-mode', { detail: { mode: t.mode } })
          );
        } catch (_) {}
        // Also send via the SW path as a belt-and-braces fallback —
        // covers the case where pin-overlay hasn't loaded yet on this
        // tab. It's a no-op duplicate when both fire.
        try { chrome.runtime.sendMessage({ type: t.msg }); } catch (_) {}
      });

      attachToolbarTooltip(
        btn,
        t.label,
        t.comingSoon ? 'Coming soon' : t.shortcut
      );

      modeTrack.appendChild(btn);
      modeButtons.push({ btn, mode: t.mode });
    }

    r.appendChild(modeTrack);

    // ── #3: Screen-record button ─────────────────────────────────────────
    // Standalone track below the capture tabs (its state machine is separate
    // from the pin/screenshot pill). One button drives the whole lifecycle:
    //   idle      → video icon
    //   countdown → 3 → 2 → 1 (1s each, animated in place)
    //   recording → solid red ● (click to stop; subtle pulse)
    //   stopped   → brief settle → back to idle while the composer opens
    const recordTrack = mkTrack(RECORD_TRACK_ID);
    // Hidden until the screen_recording flag is confirmed on (applied below,
    // once the track is in the DOM, and kept live by a storage listener).
    recordTrack.style.display = 'none';
    const recordBtn = mkTrackBtn('__notate_rail_record__', 'Start recording');
    recordBtn.dataset.testid = 'rail-record';
    recordBtn.innerHTML = toolbarIconSvg('video');
    let _countdownTimer = null;
    let _recordPulse = null;

    const _stopPulse = () => {
      if (_recordPulse) { try { _recordPulse.cancel(); } catch (_) {} _recordPulse = null; }
    };
    const _clearCountdown = () => {
      if (_countdownTimer) { clearInterval(_countdownTimer); _countdownTimer = null; }
    };

    // Paint the button for the current recordingState. Kept isolated so every
    // transition routes through one place (single source of truth for visuals).
    // Countdown + recording share the same pulsing-red-dot render: the actual
    // 3-2-1 number lives on the full-page countdown overlay (see below), and
    // this button just says "recording is happening / about to happen".
    function renderRecordButton() {
      _stopPulse();
      const isPulsing = recordingState === 'countdown' || recordingState === 'recording';
      if (isPulsing) {
        recordBtn.setAttribute(
          'aria-label',
          recordingState === 'recording'
            ? (_micArmedThisSession
                ? 'Recording with microphone — click to stop'
                : 'Recording in progress — click to stop')
            : 'Starting recording — click to cancel',
        );
        recordBtn.style.color = 'oklch(0.55 0.22 25)';
        // Solid red circle (●) — the universal "recording" indicator. When the
        // mic is armed for this recording, a white microphone glyph sits inside
        // the red dot so the user can SEE (not just read the tooltip) that their
        // voice is being captured, not only the screen.
        const RED = 'oklch(0.55 0.22 25)';
        const micLive = recordingState === 'recording' && _micArmedThisSession;
        recordBtn.innerHTML = micLive
          ? '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">' +
              '<circle cx="12" cy="12" r="11" fill="' + RED + '"/>' +
              '<rect x="10" y="5.5" width="4" height="7.5" rx="2" fill="#fff"/>' +
              '<path d="M8 11a4 4 0 0 0 8 0" fill="none" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/>' +
              '<line x1="12" y1="15" x2="12" y2="18" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/>' +
            '</svg>'
          : '<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7" fill="' + RED + '"/></svg>';
        // Pulse the whole glyph so the dot + mic breathe together.
        const pulseTarget = recordBtn.querySelector('svg');
        if (pulseTarget && !REDUCED_MOTION && pulseTarget.animate) {
          _recordPulse = pulseTarget.animate(
            [{ opacity: 1 }, { opacity: 0.35 }, { opacity: 1 }],
            { duration: 1600, iterations: Infinity, easing: 'ease-in-out' }
          );
        }
      } else {
        recordBtn.setAttribute('aria-label', 'Start recording');
        recordBtn.style.color = 'oklch(0.30 0.005 286)';
        recordBtn.innerHTML = toolbarIconSvg('video');
      }
    }

    // Chrome's tab-capture indicator (yellow border) draws at the viewport
    // edges. The rail's `right: 0` covers the right-edge segment — visible as
    // a break in the border where the rail sits. During recording/countdown
    // we push the rail 6px inward so the indicator can render continuously.
    // Idle → flush against the panel/viewport edge as before.
    function updateRailRecordingOffset() {
      const r = document.getElementById(TOOLBAR_ID);
      if (!r) return;
      const inRecording = recordingState === 'recording' || recordingState === 'countdown';
      r.style.right = inRecording ? '6px' : '0px';
    }

    function setRecordingState(next) {
      recordingState = next;
      renderRecordButton();
      updateRailRecordingOffset();
      // The HUD lives only for the 'recording' state; tear it down on any
      // other transition (countdown/stopped/idle). startRecording() spins it
      // up explicitly once capture is actually live.
      if (next !== 'recording') stopHudSession();
      // Pick/Screenshot lock (or unlock) in step with every recording
      // transition — countdown start, recording start, and back to idle.
      updateToolbarEnabledState();
    }

    // Whether the panel WAS open when the user began recording, so we can
    // restore it on stop/cancel. `null` = no record session currently owns
    // the panel state (never overwrite a live capture: a mid-recording tab
    // reload would call maybeRestorePanel while _wasPanelOpenPreRecord=null,
    // and we'd wrongly assume the panel should stay closed).
    let _wasPanelOpenPreRecord = null;

    function stashAndClosePanel() {
      _wasPanelOpenPreRecord = isPanelOpen;
      if (!isPanelOpen) return;
      isPanelOpen = false;
      closePanel();
      updateToolbarPosition();
      updateToolbarIconForState();
      updateToolbarFillets();
    }

    // Reopen the panel iff the user had it open when they started recording.
    // Returns a promise that resolves once the iframe's slide-in transition
    // is complete — so callers can dispatch the composer-open event AFTER
    // the panel has a real iframe rect (flight.js measures the panel edge
    // from its live bounding client rect — a zero-width or absent iframe
    // sends the ghost to the viewport edge and the arrival queues for the
    // panel's next open, which we don't want here).
    function maybeRestorePanel() {
      const shouldOpen = _wasPanelOpenPreRecord === true;
      _wasPanelOpenPreRecord = null;
      if (!shouldOpen) return Promise.resolve();
      if (isPanelOpen) return Promise.resolve();
      isPanelOpen = true;
      openPanel();
      updateToolbarPosition();
      updateToolbarIconForState();
      updateToolbarFillets();
      // ANIM_MS is the iframe's translateX(WIDTH → 0) duration; +30 covers
      // the requestAnimationFrame kickoff inside openPanel(). At REDUCED_MOTION
      // ANIM_MS is 0, so this collapses to a single frame — still correct.
      return new Promise((resolve) => setTimeout(resolve, ANIM_MS + 30));
    }

    function beginCountdown() {
      _clearCountdown();
      // Two-phase start (NOTATE-042): kick off the FULL capture setup now —
      // stream id, getUserMedia (tab + mic), first-frame wait, MediaRecorder
      // constructed — so the 3-2-1 countdown absorbs all of it and the BEGIN
      // at zero is a single near-instant message. Failure here is non-fatal:
      // startRecording() falls back to the one-shot START path.
      _recordParamsThisSession = null;
      void (async () => {
        try {
          const micAudio = await resolveMicRecordingEnabled();
          _micArmedThisSession = micAudio;
          const dpr = window.devicePixelRatio || 1;
          const even = (v) => Math.max(2, 2 * Math.floor((v * dpr) / 2));
          const params = {
            bitrate: RECORD_BITRATE_BPS, tabAudio: false, micAudio,
            targetWidth: even(window.innerWidth), targetHeight: even(window.innerHeight),
          };
          _recordParamsThisSession = params;
          try { chrome.runtime.sendMessage({ type: 'PREPARE_TAB_RECORDING', ...params }).catch(() => {}); } catch (_) {}
        } catch (_) { /* startRecording() re-resolves everything as fallback */ }
      })();
      // Auto-jump to Cursor mode on record: exit any active inspect/screenshot
      // mode so their veils/overlays don't land in the capture. Inspect and
      // screenshot are also disabled for the duration (updateToolbarEnabledState
      // dims them once recordingState flips below).
      //
      // NOTATE-025: setCaptureMode('normal') only resets the rail's flag — it
      // does NOT tear down the pin-overlay's live inspect veil / spotlight or
      // screenshot crop overlay, so a prior tool's overlay stayed painted on the
      // captured surface. Fire the same exit event the toolbar dispatches when a
      // mode is dismissed so pin-overlay fully clears its overlays first.
      try { window.dispatchEvent(new CustomEvent('notate:exit-capture-mode')); } catch (_) {}
      setCaptureMode('normal');
      // Get the panel out of the way BEFORE the countdown — the user sees a
      // clean page while 3-2-1 counts down and while the tab is captured.
      stashAndClosePanel();
      let n = 3;
      setRecordingState('countdown');
      showCountdownOverlay(n);
      _countdownTimer = setInterval(() => {
        n -= 1;
        if (n <= 0) {
          _clearCountdown();
          hideCountdownOverlay();
          void startRecording();
        } else {
          showCountdownOverlay(n);
        }
      }, 1000);
    }

    // Set for the duration of one recording session so the tooltip/aria-label
    // can say "with microphone" without re-resolving storage synchronously.
    let _micArmedThisSession = false;
    // Capture params resolved at countdown start (NOTATE-042) — reused by
    // BEGIN so its one-shot fallback records with exactly what was PREPAREd.
    // The viewport dims are measured here too (NOTATE-029: they must match
    // the captured tab's aspect ratio or Chrome letterboxes the frames).
    let _recordParamsThisSession = null;

    async function startRecording() {
      try {
        // Params were resolved at countdown start; re-resolve only if the
        // prepare kickoff itself failed before storing them.
        let params = _recordParamsThisSession;
        if (!params) {
          const micAudio = await resolveMicRecordingEnabled();
          _micArmedThisSession = micAudio;
          const dpr = window.devicePixelRatio || 1;
          const even = (v) => Math.max(2, 2 * Math.floor((v * dpr) / 2));
          params = {
            bitrate: RECORD_BITRATE_BPS, tabAudio: false, micAudio,
            targetWidth: even(window.innerWidth), targetHeight: even(window.innerHeight),
          };
        }
        // BEGIN starts the recorder PREPAREd during the countdown (near-
        // instant); the SW falls back to a full start internally when nothing
        // is prepared, so this single message covers both cases.
        const res = await chrome.runtime.sendMessage({ type: 'BEGIN_TAB_RECORDING', ...params });
        if (res && res.ok) {
          setRecordingState('recording');
          startHudSession();
        } else {
          // Permission/context error — revert to idle so the user can retry.
          // The failure MUST be visible: the panel is stashed closed at this
          // point, so a panel toast would go nowhere and the user just sees
          // the countdown end in nothing ("recording stopped working").
          setRecordingState('idle');
          showRecordingError(res && res.error);
          void maybeRestorePanel();
        }
      } catch (_) {
        setRecordingState('idle');
        showRecordingError(null);
        void maybeRestorePanel();
      }
    }

    // Transient on-page error pill for recording-start failures. Lives in the
    // host page (like the rail/HUD) because the panel is closed when the rail
    // countdown path fails — there is no other visible surface.
    const REC_ERROR_ID = '__notate_record_error__';
    function showRecordingError(error) {
      try {
        document.getElementById(REC_ERROR_ID)?.remove();
        const isInvoke = /has not been invoked/i.test(error || '');
        const msg = isInvoke
          ? 'Chrome needs a fresh grant — click the Notate toolbar icon on this page, then try recording again.'
          : 'Recording couldn’t start' + (error ? ' — ' + error : '') + '. Reload the tab and try again.';
        const el = document.createElement('div');
        el.id = REC_ERROR_ID;
        el.setAttribute('data-notate-ui', 'record-error');
        el.setAttribute('role', 'alert');
        el.style.cssText = [
          'all: initial', 'position: fixed', 'left: 50%', 'bottom: 24px',
          'transform: translateX(-50%)', 'max-width: min(480px, 90vw)',
          'z-index: 2147483646', 'padding: 10px 14px', 'border-radius: 12px',
          'background: rgba(24,24,27,0.96)', 'color: #fff',
          "font: 500 13px/1.45 'Notate Inter', Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
          'box-shadow: 0 10px 34px -8px rgba(0,0,0,0.55), 0 1px 2px rgba(0,0,0,0.4)',
          'pointer-events: none', 'opacity: 0', 'transition: opacity 160ms ease-out',
          '-webkit-font-smoothing: antialiased',
        ].join('; ');
        el.textContent = msg;
        document.documentElement.appendChild(el);
        requestAnimationFrame(() => { el.style.opacity = '1'; });
        setTimeout(() => {
          el.style.opacity = '0';
          setTimeout(() => { try { el.remove(); } catch (_) {} }, 200);
        }, 6000);
      } catch (_) { /* never let the error pill throw */ }
    }

    async function stopRecording() {
      setRecordingState('stopped');
      let res = null;
      try {
        res = await chrome.runtime.sendMessage({ type: 'STOP_TAB_RECORDING' });
      } catch (_) { /* context invalidated — fall through to idle */ }
      setRecordingState('idle');
      // DIAGNOSTIC (black-video): log the offscreen capture diag and, if the
      // source frame is black, surface it as a visible pill so it can be read
      // off a screenshot without opening the offscreen DevTools.
      if (res && res.diag) {
        try { console.warn('[Notate] recording diag:', JSON.stringify(res.diag)); } catch (_) {}
        const s = res.diag.sample || {};
        const t = res.diag.track || {};
        if (typeof s.meanLuma === 'number' && s.meanLuma < 4) {
          showRecordingError(
            'Capture was black. track ' + (t.settings ? (t.settings.width + '×' + t.settings.height) : 'n/a') +
            ' muted=' + t.muted + ' state=' + t.readyState +
            ' | frame ' + s.sinkW + '×' + s.sinkH + ' luma=' + s.meanLuma,
          );
        }
      }
      // Reopen the panel BEFORE dispatching the composer event so flight.js
      // (content/pin-overlay/flight.js) measures a real iframe rect for the
      // save-and-fly animation's landing target — otherwise the ghost exits
      // at the viewport edge and the arrival queues for the panel's next
      // open, breaking the "card sits down in the panel" moment.
      await maybeRestorePanel();
      // The user asked for mic audio but the offscreen recorder couldn't capture
      // it (permission missing/denied) — tell them, otherwise they get a silent
      // clip with no explanation. Routed through the panel's toast via the SW.
      if (res && res.micRequested && !res.micCaptured) {
        try {
          chrome.runtime.sendMessage({
            type: 'SHOW_TOAST',
            level: 'error',
            title: 'Recorded without microphone',
            body: 'Notate couldn’t access your mic. Enable it in Settings → Feature Flags → Recording and allow microphone when prompted.',
          });
        } catch (_) {}
      }
      if (res && res.ok && res.dataUrl) {
        try {
          window.dispatchEvent(new CustomEvent('notate:open-recording-composer', {
            detail: {
              dataUrl: res.dataUrl,
              mimeType: res.mimeType || 'video/webm',
              sizeBytes: res.sizeBytes || 0,
              filename: 'notate-recording-' + Date.now() + '.webm',
            },
          }));
        } catch (_) {}
      }
    }

    /* ----------------------- Recording HUD (TUR-400) ----------------------- */
    // A Loom-style floating control bar shown for the life of a recording. The
    // rail's little red dot was the ONLY prior signal — users couldn't find
    // Stop, had no timer, and no sense of a time limit. This bar makes all of
    // that explicit: REC status, elapsed, time-remaining countdown (auto-stop
    // at RECORD_MAX_MS), a big Stop, plus pause/resume, restart, delete, a mic
    // status/toggle, and a drag grip. Lives in the host page (like the rail).
    const HUD_ID = '__notate_record_hud__';
    let _hud = null;            // cached DOM refs once built
    let _hudTick = null;        // setInterval handle for the timer
    let _recStartedAt = 0;      // Date.now() at recording start
    let _pausedAccumMs = 0;     // total paused time to subtract from elapsed
    let _pauseStartedAt = 0;    // Date.now() when the current pause began
    let _isPaused = false;
    let _recPulse = null;       // REC-dot breathing animation
    let _micMuted = false;      // live mic mute state for this recording
    // NOTATE-031 — freehand marker overlay. A full-viewport transparent canvas
    // on the host page, so tabCapture records the strokes. Strokes are stored
    // as DOCUMENT-coordinate polylines and the canvas is repainted on scroll/
    // resize, so drawings stick to the page content instead of the viewport
    // (the old bitmap canvas drifted on scroll — NOTATE-026). pointer-events
    // toggle so it only intercepts input while the pen is on. Local-only.
    const MARKER_ID = '__notate_marker_canvas__';
    const MARKER_COLOR = '#ef4444';
    let _marker = null;         // { canvas, ctx, repaint, teardown } once built
    let _penActive = false;     // pen mode on/off
    let _strokes = [];          // Array<Array<{x,y}>> in document coordinates
    // Lucide glyphs used only by the HUD (the rail's toolbarIconSvg set doesn't
    // carry these). 18px to read clearly in the bar.
    function hudIcon(name, size) {
      // The mic glyphs span the full 24-unit box (corner-to-corner slash + tall
      // capsule), so at the shared 18px they read visibly bigger/heavier than
      // pause/restart/delete (which occupy ~⅔ of the box). Render them a hair
      // smaller so all the controls sit at the same optical size.
      const s = size || 18;
      // display:block so the glyph isn't laid out as inline text (inline SVGs
      // carry a baseline descender that nudges them off-centre inside a button).
      const H = '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="display:block">';
      const T = '</svg>';
      switch (name) {
        case 'pause':   return H + '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>' + T;
        case 'resume':  return H + '<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/>' + T;
        case 'stop':    return H + '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>' + T;
        case 'restart': return H + '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>' + T;
        case 'delete':  return H + '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>' + T;
        case 'mic':     return H + '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/>' + T;
        case 'mic-off': return H + '<line x1="2" y1="2" x2="22" y2="22"/><path d="M18.89 13.23A7 7 0 0 0 19 12v-2"/><path d="M5 10v2a7 7 0 0 0 12 5"/><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12"/><line x1="12" y1="19" x2="12" y2="22"/>' + T;
        case 'pen':     return H + '<path d="M12 19l7-7a2.83 2.83 0 0 0-4-4l-7 7-1 5z"/><path d="M18 6l-2-2"/><line x1="2" y1="22" x2="7" y2="22"/>' + T;
        case 'eraser':  return H + '<path d="M20 20H7L3 16a2 2 0 0 1 0-3l8-8a2 2 0 0 1 3 0l5 5a2 2 0 0 1 0 3l-6 6"/><line x1="18" y1="12.5" x2="9.5" y2="4"/>' + T;
        case 'grip':    return H + '<circle cx="9" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="18" r="1"/>' + T;
        default: return '';
      }
    }

    // Ghost icon button used for the secondary HUD controls.
    //
    // Buttons carry state colors (green live mic, green active pen) that must
    // survive hover: mouseleave restores the button's BASE color/background —
    // tracked in dataset and updated via setHudBtnState — instead of hard-coded
    // neutrals (NOTATE-030: hovering the live mic bleached it back to grey).
    const HUD_BTN_NEUTRAL = 'rgba(255,255,255,0.82)';
    function setHudBtnState(b, color, background) {
      b.dataset.baseColor = color;
      b.dataset.baseBg = background || 'transparent';
      b.style.color = color;
      b.style.background = b.dataset.baseBg;
    }
    function mkHudBtn(icon, label, onClick) {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('aria-label', label);
      b.title = label;
      b.style.cssText = [
        'all: unset', 'box-sizing: border-box', 'display: grid',
        'place-items: center', 'line-height: 0',
        'width: 32px', 'height: 32px', 'border-radius: 8px', 'cursor: pointer',
        'color: ' + HUD_BTN_NEUTRAL, 'transition: background 120ms ease, color 120ms ease',
      ].join('; ');
      b.dataset.baseColor = HUD_BTN_NEUTRAL;
      b.dataset.baseBg = 'transparent';
      b.innerHTML = icon;
      b.addEventListener('mouseenter', () => {
        // Neutral buttons brighten to white; state-colored ones (green mic/pen)
        // keep their color and only pick up the hover wash.
        b.style.background = b.dataset.baseBg === 'transparent' ? 'rgba(255,255,255,0.12)' : b.dataset.baseBg;
        b.style.color = b.dataset.baseColor === HUD_BTN_NEUTRAL ? '#fff' : b.dataset.baseColor;
      });
      b.addEventListener('mouseleave', () => {
        b.style.background = b.dataset.baseBg;
        b.style.color = b.dataset.baseColor;
      });
      b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
      return b;
    }

    function fmtTime(ms) {
      const total = Math.max(0, Math.floor(ms / 1000));
      const m = Math.floor(total / 60);
      const s = total % 60;
      return m + ':' + String(s).padStart(2, '0');
    }

    function buildHud() {
      if (_hud) return _hud;
      const el = document.createElement('div');
      el.id = HUD_ID;
      el.setAttribute('data-notate-ui', 'record-hud');
      el.setAttribute('role', 'group');
      el.setAttribute('aria-label', 'Recording controls');
      // Floating control bar, default bottom-center, DRAGGABLE by its background
      // (grab anywhere that isn't a button). Appears on record, removed on stop.
      // (It's on the captured surface — accepted.)
      // Even 6px inset on ALL sides (NOTATE-032): every child is margin-free
      // and 32px tall (or vertically centered), spacing comes from `gap` only,
      // so the visual padding reads identical top/right/bottom/left.
      el.style.cssText = [
        'all: initial', 'position: fixed',
        'left: 50%', 'bottom: 24px', 'transform: translateX(-50%)',
        'z-index: 2147483646',
        'display: inline-flex', 'align-items: center', 'gap: 4px',
        'padding: 6px', 'border-radius: 14px',
        'background: rgba(24,24,27,0.96)', 'color: #fff',
        "font: 500 13px/1 'Notate Inter', Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        'box-shadow: 0 10px 34px -8px rgba(0,0,0,0.55), 0 1px 2px rgba(0,0,0,0.4)',
        'pointer-events: auto', 'opacity: 0', 'transition: opacity 160ms ease-out',
        '-webkit-font-smoothing: antialiased', 'cursor: grab',
      ].join('; ');

      // Drag grip — the visible "you can move this" affordance (NOTATE-032).
      // The whole bar background still drags; the grip is the discoverable
      // handle at the left edge.
      const grip = document.createElement('div');
      grip.setAttribute('aria-hidden', 'true');
      grip.style.cssText = [
        'display: grid', 'place-items: center', 'line-height: 0',
        'width: 16px', 'height: 32px', 'flex: 0 0 auto',
        'color: rgba(255,255,255,0.45)', 'cursor: grab',
        'transition: color 120ms ease',
      ].join('; ');
      grip.innerHTML = hudIcon('grip', 14);
      grip.addEventListener('mouseenter', () => { grip.style.color = 'rgba(255,255,255,0.75)'; });
      grip.addEventListener('mouseleave', () => { grip.style.color = 'rgba(255,255,255,0.45)'; });

      // REC dot
      const dot = document.createElement('span');
      dot.style.cssText = 'width:9px;height:9px;border-radius:50%;background:#ef4444;margin:0 3px;flex:0 0 auto;';

      // Elapsed + remaining readout
      const times = document.createElement('div');
      times.style.cssText = 'display:inline-flex;align-items:baseline;gap:6px;font-variant-numeric:tabular-nums;white-space:nowrap;';
      const elapsedEl = document.createElement('span');
      elapsedEl.style.cssText = 'font-weight:600;letter-spacing:0.01em;';
      elapsedEl.textContent = '0:00';
      const sep = document.createElement('span');
      sep.style.cssText = 'opacity:0.35;';
      sep.textContent = '·';
      const remainingEl = document.createElement('span');
      remainingEl.style.cssText = 'font-size:12px;color:rgba(255,255,255,0.6);';
      remainingEl.textContent = fmtTime(RECORD_MAX_MS) + ' left';
      times.append(elapsedEl, sep, remainingEl);

      // Mic status / toggle
      const micBtn = mkHudBtn(hudIcon('mic-off', 15), 'Microphone off', () => void onMicToggle());

      // NOTATE-031: pen toggle + clear (drawn strokes are captured in the video).
      const penBtn = mkHudBtn(hudIcon('pen'), 'Draw on page', () => setPenActive(!_penActive));
      const clearBtn = mkHudBtn(hudIcon('eraser'), 'Clear drawing', () => clearMarker());

      // Divider before controls
      const div1 = document.createElement('span');
      div1.style.cssText = 'width:1px;height:20px;background:rgba(255,255,255,0.14);';

      const pauseBtn = mkHudBtn(hudIcon('pause'), 'Pause recording', () => void onPauseToggle());
      const restartBtn = mkHudBtn(hudIcon('restart'), 'Restart recording', () => onRestart());
      const deleteBtn = mkHudBtn(hudIcon('delete'), 'Discard recording', () => onDelete());

      // Prominent Stop — labelled "Stop & save" because stopping isn't a
      // discard: it finalizes the clip and opens the composer to save it as
      // a ticket. Plain "Stop" read as "throw it away" (NOTATE-034).
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.setAttribute('aria-label', 'Stop and save recording');
      stopBtn.title = 'Stop and save recording';
      stopBtn.style.cssText = [
        'all: unset', 'box-sizing: border-box', 'display: inline-flex',
        'align-items: center', 'gap: 6px', 'cursor: pointer',
        'padding: 0 12px 0 10px', 'height: 32px',
        'border-radius: 9px', 'background: #ef4444', 'color: #fff',
        'font-weight: 600', 'font-size: 13px',
        'transition: background 120ms ease, transform 120ms ease',
      ].join('; ');
      stopBtn.innerHTML = hudIcon('stop') + '<span>Stop & save</span>';
      stopBtn.addEventListener('mouseenter', () => { stopBtn.style.background = '#dc2626'; });
      stopBtn.addEventListener('mouseleave', () => { stopBtn.style.background = '#ef4444'; });
      stopBtn.addEventListener('mousedown', () => { stopBtn.style.transform = 'scale(0.96)'; });
      stopBtn.addEventListener('mouseup', () => { stopBtn.style.transform = 'scale(1)'; });
      stopBtn.addEventListener('click', (e) => { e.stopPropagation(); if (recordingState === 'recording') void stopRecording(); });

      el.append(grip, dot, times, micBtn, penBtn, clearBtn, div1, pauseBtn, restartBtn, deleteBtn, stopBtn);
      document.documentElement.appendChild(el);

      _hud = { el, dot, elapsedEl, remainingEl, micBtn, penBtn, pauseBtn, stopBtn };
      wireHudDrag(el);
      return _hud;
    }

    // Drag the whole bar (grab anywhere that isn't a button/interactive control).
    // Switches to left/top pixel anchoring and clears the centering transform,
    // clamped inside the viewport.
    function wireHudDrag(el) {
      let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
      const onMove = (ev) => {
        if (!dragging) return;
        const nx = Math.max(8, Math.min(window.innerWidth - el.offsetWidth - 8, ox + (ev.clientX - sx)));
        const ny = Math.max(8, Math.min(window.innerHeight - el.offsetHeight - 8, oy + (ev.clientY - sy)));
        el.style.left = nx + 'px'; el.style.top = ny + 'px';
        el.style.right = 'auto'; el.style.bottom = 'auto';
        // Clear the bottom-center centering so left/top are absolute, not offset.
        el.style.transform = 'none';
      };
      const onUp = () => {
        dragging = false; el.style.cursor = 'grab';
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      el.addEventListener('pointerdown', (ev) => {
        // Don't start a drag from a button/interactive control.
        if (/** @type {Element} */ (ev.target)?.closest?.('button')) return;
        ev.preventDefault();
        const r = el.getBoundingClientRect();
        dragging = true; sx = ev.clientX; sy = ev.clientY; ox = r.left; oy = r.top;
        el.style.cursor = 'grabbing';
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      });
    }

    async function updateHudMic() {
      if (!_hud) return;
      const flagOn = await resolveMicFlagOn();
      if (!flagOn) {
        // Mic feature not rolled out for this user — hide the control entirely.
        _hud.micBtn.style.display = 'none';
        return;
      }
      _hud.micBtn.style.display = '';
      if (!_micArmedThisSession) {
        // Recording started without the mic — you can't add one mid-recording,
        // so show it inert (greyed) and explain, rather than prompting for a
        // permission that can't affect this clip.
        _hud.micBtn.innerHTML = hudIcon('mic-off', 15);
        setHudBtnState(_hud.micBtn, 'rgba(255,255,255,0.3)');
        _hud.micBtn.style.cursor = 'default';
        _hud.micBtn.setAttribute('aria-label', 'Microphone off for this recording');
        _hud.micBtn.title = 'Microphone wasn’t enabled for this recording';
        return;
      }
      // Armed → live mute toggle. Green mic = live, grey mic-off = muted.
      _hud.micBtn.style.cursor = 'pointer';
      _hud.micBtn.innerHTML = hudIcon(_micMuted ? 'mic-off' : 'mic', 15);
      setHudBtnState(_hud.micBtn, _micMuted ? 'rgba(255,255,255,0.55)' : '#4ade80');
      _hud.micBtn.setAttribute('aria-label', _micMuted ? 'Microphone muted — click to unmute' : 'Microphone on — click to mute');
      _hud.micBtn.title = _micMuted ? 'Unmute microphone' : 'Mute microphone';
    }

    // Live mute/unmute of the mic already being captured. The offscreen recorder
    // flips the track's `enabled` flag so THIS recording goes silent/audible
    // without stopping — no permission prompt (the grant already happened before
    // recording). No-op when the recording has no mic to begin with.
    async function onMicToggle() {
      if (!_micArmedThisSession) return;
      _micMuted = !_micMuted;
      void updateHudMic();
      try {
        await chrome.runtime.sendMessage({ type: 'SET_RECORDING_MIC_MUTED', muted: _micMuted });
      } catch (_) { /* SW asleep — icon still reflects intent */ }
    }

    function setPaused(paused) {
      _isPaused = paused;
      if (!_hud) return;
      if (paused) {
        _pauseStartedAt = Date.now();
        if (_recPulse) { try { _recPulse.cancel(); } catch (_) {} _recPulse = null; }
        _hud.dot.style.background = '#f59e0b';
        _hud.pauseBtn.innerHTML = hudIcon('resume');
        _hud.pauseBtn.setAttribute('aria-label', 'Resume recording');
        _hud.pauseBtn.title = 'Resume recording';
      } else {
        _pausedAccumMs += Math.max(0, Date.now() - _pauseStartedAt);
        _hud.dot.style.background = '#ef4444';
        startRecDotPulse();
        _hud.pauseBtn.innerHTML = hudIcon('pause');
        _hud.pauseBtn.setAttribute('aria-label', 'Pause recording');
        _hud.pauseBtn.title = 'Pause recording';
      }
    }

    function startRecDotPulse() {
      if (!_hud || REDUCED_MOTION || !_hud.dot.animate) return;
      if (_recPulse) { try { _recPulse.cancel(); } catch (_) {} }
      try {
        _recPulse = _hud.dot.animate(
          [{ opacity: 1 }, { opacity: 0.3 }, { opacity: 1 }],
          { duration: 1400, iterations: Infinity, easing: 'ease-in-out' },
        );
      } catch (_) { _recPulse = null; }
    }

    async function onPauseToggle() {
      if (recordingState !== 'recording') return;
      const type = _isPaused ? 'RESUME_TAB_RECORDING' : 'PAUSE_TAB_RECORDING';
      try { await chrome.runtime.sendMessage({ type }); } catch (_) { /* keep going */ }
      setPaused(!_isPaused);
    }

    // Stop the offscreen recorder but throw the clip away (no composer). Used by
    // both Delete and Restart. Best-effort — the SW always tears the session down.
    function discardRecording() {
      try { chrome.runtime.sendMessage({ type: 'STOP_TAB_RECORDING' }); } catch (_) {}
    }

    function onDelete() {
      setRecordingState('idle');   // hides the HUD + unlocks the rail
      discardRecording();
      void maybeRestorePanel();
    }

    function onRestart() {
      setRecordingState('idle');
      discardRecording();
      // Straight back into a fresh countdown (panel is already stashed closed).
      beginCountdown();
    }

    function startHudSession() {
      buildHud();
      _recStartedAt = Date.now();
      _pausedAccumMs = 0;
      _pauseStartedAt = 0;
      _isPaused = false;
      _micMuted = false;
      if (_hud) {
        _hud.dot.style.background = '#ef4444';
        _hud.pauseBtn.innerHTML = hudIcon('pause');
        _hud.elapsedEl.textContent = '0:00';
        _hud.remainingEl.textContent = fmtTime(RECORD_MAX_MS) + ' left';
        _hud.remainingEl.style.color = 'rgba(255,255,255,0.6)';
        requestAnimationFrame(() => { if (_hud) _hud.el.style.opacity = '1'; });
      }
      startRecDotPulse();
      void updateHudMic();
      tickHud();
      if (_hudTick) clearInterval(_hudTick);
      _hudTick = setInterval(tickHud, 250);
    }

    function stopHudSession() {
      if (_hudTick) { clearInterval(_hudTick); _hudTick = null; }
      if (_recPulse) { try { _recPulse.cancel(); } catch (_) {} _recPulse = null; }
      _isPaused = false;
      teardownMarker();
      const el = _hud && _hud.el;
      if (el) {
        el.style.opacity = '0';
        setTimeout(() => { try { el.remove(); } catch (_) {} }, 200);
      }
      _hud = null;
    }

    // ── NOTATE-031: freehand marker overlay (document-anchored strokes) ─────
    function buildMarker() {
      if (_marker) return _marker;
      const canvas = document.createElement('canvas');
      canvas.id = MARKER_ID;
      canvas.setAttribute('data-notate-ui', 'marker');
      // Above the page + pins, below the rail/HUD (so controls stay clickable).
      // pointer-events start 'none' — the pen toggle flips it on to draw.
      canvas.style.cssText = [
        'position: fixed', 'inset: 0', 'width: 100vw', 'height: 100vh',
        'z-index: 2147483640', 'pointer-events: none',
        'cursor: crosshair', 'touch-action: none',
      ].join('; ');
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;

      const applyPenStyle = () => {
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = 3;
        ctx.strokeStyle = MARKER_COLOR;
      };

      // Strokes live in document coordinates; painting translates them by the
      // current scroll offset, so a repaint after any scroll keeps drawings
      // pinned to the page content they were drawn over.
      const repaint = () => {
        const dpr = window.devicePixelRatio || 1;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        applyPenStyle();
        const sx = window.scrollX, sy = window.scrollY;
        for (const stroke of _strokes) {
          if (!stroke.length) continue;
          ctx.beginPath();
          ctx.moveTo(stroke[0].x - sx, stroke[0].y - sy);
          if (stroke.length === 1) {
            ctx.lineTo(stroke[0].x - sx + 0.01, stroke[0].y - sy + 0.01); // dot for a tap
          } else {
            for (let i = 1; i < stroke.length; i++) ctx.lineTo(stroke[i].x - sx, stroke[i].y - sy);
          }
          ctx.stroke();
        }
      };

      const resize = () => {
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.round(window.innerWidth * dpr);
        canvas.height = Math.round(window.innerHeight * dpr);
        repaint();
      };
      resize();

      // rAF-coalesced repaint so a scroll storm costs one paint per frame.
      let _repaintQueued = false;
      const queueRepaint = () => {
        if (_repaintQueued) return;
        _repaintQueued = true;
        requestAnimationFrame(() => { _repaintQueued = false; repaint(); });
      };
      window.addEventListener('resize', resize);
      window.addEventListener('scroll', queueRepaint, { passive: true });

      let drawing = false;
      // Document coordinates, so the stroke stays with the content under it.
      const pt = (ev) => ({ x: ev.clientX + window.scrollX, y: ev.clientY + window.scrollY });
      const down = (ev) => {
        if (!_penActive) return;
        ev.preventDefault();
        drawing = true;
        _strokes.push([pt(ev)]);
        queueRepaint();
      };
      const move = (ev) => {
        if (!drawing || !_penActive) return;
        const stroke = _strokes[_strokes.length - 1];
        const p = pt(ev);
        stroke.push(p);
        // Incremental segment for latency; scroll/resize repaints redo it all.
        const prev = stroke[stroke.length - 2];
        applyPenStyle();
        ctx.beginPath();
        ctx.moveTo(prev.x - window.scrollX, prev.y - window.scrollY);
        ctx.lineTo(p.x - window.scrollX, p.y - window.scrollY);
        ctx.stroke();
      };
      const up = () => { drawing = false; };
      canvas.addEventListener('pointerdown', down);
      canvas.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);

      document.documentElement.appendChild(canvas);
      _marker = {
        canvas, ctx, repaint,
        teardown() {
          window.removeEventListener('resize', resize);
          window.removeEventListener('scroll', queueRepaint);
          window.removeEventListener('pointerup', up);
          try { canvas.remove(); } catch (_) {}
        },
      };
      return _marker;
    }

    function setPenActive(on) {
      _penActive = !!on;
      const m = _penActive ? buildMarker() : _marker;
      if (m) m.canvas.style.pointerEvents = _penActive ? 'auto' : 'none';
      if (_hud && _hud.penBtn) {
        // Green while drawing, neutral when off — via the base-state setter so
        // the color survives hover (NOTATE-030).
        setHudBtnState(
          _hud.penBtn,
          _penActive ? '#4ade80' : HUD_BTN_NEUTRAL,
          _penActive ? 'rgba(74,222,128,0.14)' : 'transparent',
        );
        _hud.penBtn.setAttribute('aria-pressed', _penActive ? 'true' : 'false');
        _hud.penBtn.title = _penActive ? 'Stop drawing' : 'Draw on page';
      }
    }

    function clearMarker() {
      _strokes = [];
      if (_marker) _marker.repaint();
    }

    function teardownMarker() {
      _penActive = false;
      _strokes = [];
      if (_marker) { _marker.teardown(); _marker = null; }
    }

    function tickHud() {
      if (!_hud || recordingState !== 'recording') return;
      const pausedMs = _pausedAccumMs + (_isPaused ? Math.max(0, Date.now() - _pauseStartedAt) : 0);
      const elapsed = Math.max(0, Date.now() - _recStartedAt - pausedMs);
      const remaining = Math.max(0, RECORD_MAX_MS - elapsed);
      _hud.elapsedEl.textContent = fmtTime(elapsed);
      _hud.remainingEl.textContent = fmtTime(remaining) + ' left';
      _hud.remainingEl.style.color = remaining <= RECORD_WARN_MS ? '#fca5a5' : 'rgba(255,255,255,0.6)';
      _hud.remainingEl.style.fontWeight = remaining <= RECORD_WARN_MS ? '600' : '400';
      // Auto-stop at the cap so a forgotten recording can't balloon past the
      // attachable size. Finalizes the clip like a manual Stop (opens composer).
      if (elapsed >= RECORD_MAX_MS) void stopRecording();
    }

    /* ------------------- Pre-record popover (mic On/Off) ------------------- */
    // Loom shows a mic On/Off before you hit record so audio is a deliberate
    // choice, not a silent surprise. We surface the same: clicking the rail
    // record button (when the mic feature is rolled out) opens a small card to
    // arm the mic BEFORE the countdown — the only point where it can affect the
    // clip about to be captured. If the mic feature is off, we skip straight to
    // the countdown (unchanged behavior).
    const REC_POPOVER_ID = '__notate_record_popover__';
    let _recPopover = null;

    function buildRecPopover() {
      if (_recPopover) return _recPopover;
      const el = document.createElement('div');
      el.id = REC_POPOVER_ID;
      el.setAttribute('data-notate-ui', 'record-popover');
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', 'Start recording');
      el.style.cssText = [
        'all: initial', 'position: fixed', 'z-index: 2147483647',
        'width: 248px', 'padding: 14px', 'border-radius: 14px',
        'background: rgba(24,24,27,0.98)', 'color: #fff',
        "font: 400 13px/1.4 'Notate Inter', Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        'box-shadow: 0 12px 40px -8px rgba(0,0,0,0.6), 0 1px 2px rgba(0,0,0,0.4)',
        'opacity: 0', 'transform: translateY(4px)',
        'transition: opacity 140ms ease-out, transform 140ms ease-out',
        '-webkit-font-smoothing: antialiased',
      ].join('; ');

      const title = document.createElement('div');
      title.style.cssText = 'font-weight:600;font-size:13px;margin-bottom:10px;';
      title.textContent = 'Screen recording';

      // Mic row
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-radius:10px;background:rgba(255,255,255,0.06);margin-bottom:12px;';
      const left = document.createElement('div');
      left.style.cssText = 'display:flex;align-items:center;gap:8px;min-width:0;';
      const micGlyph = document.createElement('span');
      micGlyph.style.cssText = 'display:inline-flex;color:rgba(255,255,255,0.7);';
      micGlyph.innerHTML = hudIcon('mic-off');
      const micLabel = document.createElement('span');
      micLabel.style.cssText = 'font-size:12.5px;';
      micLabel.textContent = 'Microphone';
      left.append(micGlyph, micLabel);
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.style.cssText = 'all:unset;box-sizing:border-box;cursor:pointer;font-size:12px;font-weight:600;padding:4px 12px;border-radius:999px;transition:background 120ms ease,color 120ms ease;';
      row.append(left, toggle);

      // Start button
      const start = document.createElement('button');
      start.type = 'button';
      start.style.cssText = 'all:unset;box-sizing:border-box;display:flex;align-items:center;justify-content:center;gap:6px;width:100%;cursor:pointer;height:36px;border-radius:10px;background:#ef4444;color:#fff;font-weight:600;font-size:13px;transition:background 120ms ease;';
      start.textContent = 'Start recording';
      start.addEventListener('mouseenter', () => { start.style.background = '#dc2626'; });
      start.addEventListener('mouseleave', () => { start.style.background = '#ef4444'; });
      start.addEventListener('click', (e) => { e.stopPropagation(); hideRecPopover(); beginCountdown(); });

      el.append(title, row, start);
      document.documentElement.appendChild(el);
      _recPopover = { el, micGlyph, toggle };
      toggle.addEventListener('click', async (e) => {
        e.stopPropagation();
        const optedIn = await resolveMicOptedIn();
        await setMicOptIn(!optedIn);   // ON opens the permission page; OFF clears
        // Storage change re-renders us; also refresh immediately for the OFF case.
        refreshRecPopoverMic();
      });
      return _recPopover;
    }

    async function refreshRecPopoverMic() {
      if (!_recPopover) return;
      const on = await resolveMicOptedIn();
      _recPopover.micGlyph.innerHTML = hudIcon(on ? 'mic' : 'mic-off');
      _recPopover.micGlyph.style.color = on ? '#4ade80' : 'rgba(255,255,255,0.7)';
      const t = _recPopover.toggle;
      t.textContent = on ? 'On' : 'Off';
      t.style.background = on ? '#22c55e' : 'rgba(255,255,255,0.14)';
      t.style.color = on ? '#052e16' : 'rgba(255,255,255,0.85)';
      t.setAttribute('aria-pressed', on ? 'true' : 'false');
    }

    function positionRecPopover() {
      if (!_recPopover) return;
      const br = recordBtn.getBoundingClientRect();
      const pr = _recPopover.el.getBoundingClientRect();
      // Sit to the LEFT of the rail, vertically centered on the record button,
      // clamped into the viewport.
      let top = Math.round(br.top + br.height / 2 - pr.height / 2);
      let left = Math.round(br.left - pr.width - 10);
      top = Math.max(8, Math.min(window.innerHeight - pr.height - 8, top));
      left = Math.max(8, left);
      _recPopover.el.style.top = top + 'px';
      _recPopover.el.style.left = left + 'px';
    }

    function showRecPopover() {
      buildRecPopover();
      refreshRecPopoverMic();
      positionRecPopover();
      requestAnimationFrame(() => {
        if (!_recPopover) return;
        _recPopover.el.style.opacity = '1';
        _recPopover.el.style.transform = 'translateY(0)';
      });
      // Dismiss on outside click / Escape.
      setTimeout(() => {
        document.addEventListener('pointerdown', _onRecPopoverOutside, true);
        document.addEventListener('keydown', _onRecPopoverKey, true);
      }, 0);
    }

    function hideRecPopover() {
      document.removeEventListener('pointerdown', _onRecPopoverOutside, true);
      document.removeEventListener('keydown', _onRecPopoverKey, true);
      const el = _recPopover && _recPopover.el;
      _recPopover = null;
      if (el) {
        el.style.opacity = '0';
        el.style.transform = 'translateY(4px)';
        setTimeout(() => { try { el.remove(); } catch (_) {} }, 160);
      }
    }

    function _onRecPopoverOutside(e) {
      if (!_recPopover) return;
      if (_recPopover.el.contains(e.target) || recordBtn.contains(e.target)) return;
      hideRecPopover();
    }
    function _onRecPopoverKey(e) {
      if (e.key === 'Escape') { e.stopPropagation(); hideRecPopover(); }
    }

    // Keep the mic controls (popover + HUD) in sync when the permission page
    // writes micEnabled after the user grants/denies in the popup window.
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes[RECORDING_SETTINGS_KEY]) return;
        refreshRecPopoverMic();
        if (recordingState === 'recording') void updateHudMic();
      });
    } catch (_) { /* storage listener best-effort */ }

    recordBtn.addEventListener('mouseenter', () => {
      if (recordingState === 'idle') recordBtn.style.transform = 'scale(1.12)';
    });
    recordBtn.addEventListener('mouseleave', () => { recordBtn.style.transform = 'scale(1)'; });
    recordBtn.addEventListener('mousedown', () => { recordBtn.style.transform = 'scale(0.88)'; });
    recordBtn.addEventListener('mouseup', () => { recordBtn.style.transform = 'scale(1)'; });
    recordBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!isActive) return;
      if (recordingState === 'idle') {
        // With the mic feature rolled out, open the pre-record card so the user
        // can arm the mic before the countdown. Otherwise go straight in.
        if (_recPopover) { hideRecPopover(); return; }
        void resolveMicFlagOn().then((flagOn) => {
          if (flagOn) showRecPopover();
          else beginCountdown();
        });
      } else if (recordingState === 'countdown') {
        // Cancel before capture even starts.
        _clearCountdown();
        hideCountdownOverlay();
        setRecordingState('idle');
        // Release the countdown-prewarmed offscreen document — nothing is
        // recording, so this collapses to a plain teardown in the SW.
        discardRecording();
        // No composer to open on a cancel — restore the panel immediately.
        void maybeRestorePanel();
      } else if (recordingState === 'recording') {
        void stopRecording();
      }
    });
    attachToolbarTooltip(
      recordBtn,
      () => {
        // Three live states — the tooltip resolver re-runs on each show, so
        // hovering during the 3-2-1 shows "Recording in…" instead of the
        // idle "Record screen" copy. Once countdown ends and the offscreen
        // recorder is armed, it flips to "Stop recording".
        if (recordingState === 'recording') {
          return _micArmedThisSession ? 'Stop recording (mic on)' : 'Stop recording';
        }
        if (recordingState === 'countdown') return 'Recording in…';
        return 'Record screen';
      },
      ''
    );
    recordTrack.appendChild(recordBtn);
    r.appendChild(recordTrack);

    // Best-effort teardown when THIS page is torn away mid-recording. Note
    // `pagehide` fires for BOTH a real destroy (reload, link nav, tab close)
    // AND a bfcache freeze (back/forward-eligible navigation) — in the freeze
    // case this JS context is paused, not discarded, and resumes as-is if the
    // user comes back via history. The SW disposes the actual recording
    // either way (tabs.onUpdated/onRemoved) as soon as the tab starts
    // navigating, so if we only sent STOP here without also resetting the
    // rail's own state, a bfcache-restored page would show a stale
    // "recording"/"countdown" button pointing at a capture that no longer
    // exists — clicking it would hit a SW with nothing to stop and silently
    // fail (no composer). Must live inside this closure (not module scope)
    // to reach setRecordingState/_clearCountdown. ensureToolbar() only ever
    // runs this body once (early-returns otherwise), so this registers once.
    window.addEventListener('pagehide', () => {
      if (recordingState === 'countdown') { _clearCountdown(); hideCountdownOverlay(); }
      if (recordingState === 'recording' || recordingState === 'countdown') {
        try { chrome.runtime.sendMessage({ type: 'STOP_TAB_RECORDING' }); } catch (_) {}
        setRecordingState('idle');
      }
    });
    // bfcache resume: on a back-nav that comes back to a page whose closure
    // still remembers "the panel was open when we started recording", restore
    // it. `event.persisted === true` = came from bfcache (frozen JS resumes
    // as-is). A fresh navigation has persisted=false and starts with the
    // panel's own default open state, so we skip that path.
    window.addEventListener('pageshow', (event) => {
      if (event && event.persisted) void maybeRestorePanel();
    });
    // Now in the DOM: reflect the current screen_recording flag.
    void applyScreenRecordingFlagToRail();
    // Kick off the Inter preload in the background — 48K variable font that
    // needs to be in the FontFaceSet by the time the countdown overlay opens.
    // Fire-and-forget: the overlay uses font-display: swap so it stays
    // readable even if the load hasn't resolved yet.
    void ensureInterLoaded();

    // Helper: move the pill to sit behind the given mode's button.
    function positionModePill(mode) {
      const idx = modeButtons.findIndex(b => b.mode === mode);
      if (idx < 0) { modePill.style.opacity = '0'; return; }
      modePill.style.opacity = '1';
      // Each button is 32px tall (square tabs); pill top = track
      // padding (3px) + idx × 32px. MUST match the button height set
      // in the modeButtons loop, or the pill drifts off the icon.
      modePill.style.top = (3 + idx * 32) + 'px';
    }

    // (Exit button removed — closing Notate is done via the extension icon
    // in the Chrome toolbar. ⇧Q shortcut still works.)

    // Fillets: two small "bridges" colored like the iframe that smooth the
    // 90° inside corners at the toolbar-iframe junction. Each is a 10×10 white
    // square positioned just outside the toolbar's vertical bounds at the
    // right edge; one rounded corner on the page-facing side turns the
    // sharp inside angle into a gentle curve.
    //
    //          ┌──── iframe edge above the toolbar
    //          │
    //   .──────┤        ← top fillet (curves from iframe edge into toolbar top)
    //  ╱  toolbar │
    // │   top  │
    // │        │
    // │  toolbar  │
    // │ bottom │
    //  ╲       │
    //   `──────┤        ← bottom fillet (mirror)
    //          │
    //          └──── iframe edge below the toolbar
    const mkFillet = (id, isTop) => {
      // iOS-style continuous-curvature concave corner.
      //
      // A plain CSS border-radius creates a circular arc: the curvature
      // jumps abruptly from 0 (on the straight edge) to 1/r (on the arc),
      // leaving a visible kink. The iPhone notch avoids this by using a
      // cubic bezier whose curvature ramps gradually from zero at both
      // endpoints — staying close to each straight edge for longer before
      // bending through the middle.
      //
      // Concretely: for a corner square of side S, a circular-arc bezier
      // puts control handles at ≈ 0.55 × S. Here we use K ≈ 0.69 × S —
      // the larger ratio keeps the curve hugging the edge axes for longer
      // and concentrates the bend in the middle, matching the visual feel
      // of the iPhone X notch.
      //
      // Geometry (local coords, 0,0 = top-left of SIZE×SIZE square):
      //
      //   Top fillet    — page-facing corner = top-left (0, 0)
      //     White area  : bottom-right region (adjacent to toolbar-top + panel-left)
      //     Path        : (0,S)→(S,S)→(S,0), iOS curve back to (0,S)
      //     Tangents    : at (S,0) downward ✓  at (0,S) leftward ✓
      //
      //   Bottom fillet — page-facing corner = bottom-left (0, S)
      //     White area  : top-right region (adjacent to toolbar-bottom + panel-left)
      //     Path        : (0,0)→(S,0)→(S,S), iOS curve back to (0,0)
      //     Tangents    : at (S,S) upward ✓   at (0,0) leftward ✓
      const S  = 16;
      const K  = 11;   // ≈ 0.69 × S — iOS-style handle length
      const SK = S - K; // 5 — complementary handle (used by bottom fillet)

      const path = isTop
        ? 'M 0 ' + S + ' L ' + S + ' ' + S + ' L ' + S + ' 0 C ' + S + ' ' + K + ' ' + K + ' ' + S + ' 0 ' + S + ' Z'
        : 'M 0 0 L ' + S + ' 0 L ' + S + ' ' + S + ' C ' + S + ' ' + SK + ' ' + K + ' 0 0 0 Z';

      // Just the cubic bezier segment — traces the exact curve the border should follow.
      const curvePath = isTop
        ? 'M ' + S + ' 0 C ' + S + ' ' + K + ' ' + K + ' ' + S + ' 0 ' + S
        : 'M ' + S + ' ' + S + ' C ' + S + ' ' + SK + ' ' + K + ' 0 0 0';

      const f = document.createElement('div');
      f.id = id;
      f.style.cssText = [
        'position: absolute',
        isTop ? 'top: -' + S + 'px' : 'bottom: -' + S + 'px',
        'right: 0',
        'width: '  + S + 'px',
        'height: ' + S + 'px',
        'pointer-events: none',
        'transition: opacity 120ms ease',
      ].join('; ');

      f.innerHTML =
        '<svg width="' + S + '" height="' + S + '" viewBox="0 0 ' + S + ' ' + S + '"' +
        ' xmlns="http://www.w3.org/2000/svg" style="display:block">' +
        '<path d="' + path + '" fill="white" stroke="none"/>' +
        '<path d="' + curvePath + '" fill="none" stroke="oklch(0.92 0.004 286 / 0.55)" stroke-width="1"/>' +
        '</svg>';

      return f;
    };

    r.appendChild(mkFillet('__notate_rail_fillet_top__', true));
    r.appendChild(mkFillet('__notate_rail_fillet_bottom__', false));

    // Mount on <html>, never <body>. The push-style we inject when the
    // panel is open puts `transform: translateZ(0)` on <body>, which
    // makes body a containing block for any position:fixed descendant.
    // If the toolbar lives inside body it would resolve `right: 0` against
    // body's shrunken width (= viewport_w − panel_w) and end up flush
    // against the panel's left edge instead of the viewport edge. The
    // panel iframe is appended to documentElement for the same reason.
    document.documentElement.appendChild(r);
    updateToolbarPosition();
    updateToolbarIconForState();
    updateToolbarEnabledState();
    updateToolbarFillets();
    // TUR-186: apply any saved vertical position (clamped to the viewport).
    void restoreRailTop();

    return r;
  }

  function updateToolbarFillets() {
    const r = document.getElementById(TOOLBAR_ID);
    if (!r) return;
    const t = r.querySelector('#__notate_rail_fillet_top__');
    const b = r.querySelector('#__notate_rail_fillet_bottom__');
    // Fillets are visible whenever the toolbar is adjacent to the open panel.
    // They paint a white concave quarter (iOS bezier K=0.69×S) that bridges
    // the inside corner between the panel's straight left edge and the toolbar's
    // top/bottom-right corners, producing a smooth notch-style junction.
    const show = isActive && isPanelOpen;
    if (t) t.style.opacity = show ? '1' : '0';
    if (b) b.style.opacity = show ? '1' : '0';
  }

  function setCaptureMode(mode) {
    // null/undefined = "no capture mode active".
    if (mode != null && mode !== 'normal' && mode !== 'pin' && mode !== 'screenshot' && mode !== 'video') return;
    currentCaptureMode = mode ?? null;

    // If the user entered a capture mode while settings is open, return
    // them to the list view so the mode is visible.
    if (mode && isSettingsOpen) {
      const frame = document.getElementById(FRAME_ID);
      if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage(
          { type: '__notate_toggle_settings__' },
          chrome.runtime.getURL('').replace(/\/$/, ''),
        );
      }
      setSettingsOpen(false);
    } else {
      updateToolbarIconForState();
    }
  }

  function updateToolbarIconForState() {
    const r = document.getElementById(TOOLBAR_ID);
    if (!r) return;

    // ── Capture-mode sliding pill ─────────────────────────────────────────
    // Slide the pill to the active tab; tint icons; scale active btn to 1
    // (cancels any residual hover scale so the pill+icon stay crisp).
    const pill = r.querySelector('#__notate_rail_mode_pill__');
    const tabs  = r.querySelectorAll('[data-rail-tab]');
    tabs.forEach((btn, idx) => {
      const isThisActive = isActive && btn.dataset.mode === currentCaptureMode;
      btn.style.color = isThisActive
        ? 'oklch(0.15 0.005 286)'   // near-black: sits on the white pill
        : 'oklch(0.50 0.01 286)';   // muted gray for inactive
      if (isThisActive) btn.style.transform = 'scale(1)'; // reset hover scale
      if (pill && isThisActive) {
        // Spring-slide: track padding (3 px) + index × button height (32 px).
        pill.style.top       = (3 + idx * 32) + 'px';
        pill.style.opacity   = '1';
        pill.style.transform = 'scale(1)';
      }
    });
    // Fluid Functionalism hide: opacity + scale collapse, pointer-events
    // already none — no layout shift, compositor handles it.
    if (pill && (!isActive || !currentCaptureMode)) {
      pill.style.opacity   = '0';
      pill.style.transform = 'scale(0.85)';
    }

    // Settings button active pill — same treatment as capture mode tabs.
    const settingsBtn = r.querySelector('#__notate_rail_settings__');
    if (settingsBtn) {
      if (isActive && isSettingsOpen) {
        settingsBtn.dataset.active = 'true';
        settingsBtn.style.backgroundColor = 'oklch(0.20 0.005 286)';
        settingsBtn.style.color = 'white';
      } else {
        settingsBtn.dataset.active = 'false';
        settingsBtn.style.backgroundColor = 'transparent';
        settingsBtn.style.color = 'oklch(0.55 0.01 286)';
      }
    }

    // Chevron direction mirrors panel open/closed.
    const panelBtn = r.querySelector('#__notate_rail_panel_toggle__');
    if (panelBtn) {
      const chev = panelBtn.querySelector('.__notate_chevron');
      if (chev) {
        chev.style.transform = isPanelOpen ? 'rotate(0deg)' : 'rotate(180deg)';
      }
      panelBtn.setAttribute(
        'aria-label',
        (isActive && isPanelOpen) ? 'Hide side panel' : 'Show side panel'
      );
    }
  }

  function updateToolbarEnabledState() {
    const r = document.getElementById(TOOLBAR_ID);
    if (!r) return;
    // When the extension is off, the whole mode tab group reads as
    // disabled. The exit button stays fully lit so the user can flip the
    // extension back on with one click. Tabs marked data-coming-soon
    // stay dim regardless — the icon is for roadmap signal, not a click.
    const dimmed = !isActive || !isSignedIn;
    // Pick/Screenshot would throw up a capture veil mid-recording, so they're
    // locked while a recording (or its countdown) is running. Cursor mode is
    // exempt — you can still browse the page while recording.
    const recordingLocked = recordingState === 'recording' || recordingState === 'countdown';
    r.querySelectorAll('[data-rail-tab]').forEach((btn) => {
      const coming = btn.dataset.comingSoon === 'true';
      // Cursor mode is "no capture active" — it requires neither auth nor
      // any capability beyond the extension being on. Skip the auth/dim
      // treatment so the user can always park the rail in Cursor mode.
      const isNormal = btn.dataset.mode === 'normal';
      if (coming) {
        btn.style.opacity = '0.35';
        btn.style.cursor = 'help';
      } else if (isNormal) {
        btn.style.opacity = !isActive ? '0.4' : '1';
        btn.style.cursor = !isActive ? 'not-allowed' : 'pointer';
        btn.dataset.authLocked = 'false';
      } else {
        const locked = dimmed || recordingLocked;
        btn.style.opacity = locked ? '0.4' : '1';
        btn.style.cursor = locked ? 'not-allowed' : 'pointer';
        // Mark the auth-disabled state so the click + tooltip handlers
        // can branch on it without re-querying isSignedIn.
        btn.dataset.authLocked = (isActive && !isSignedIn) ? 'true' : 'false';
      }
    });
  }

  /* -------------------- Rail vertical drag (TUR-186) -------------------- */
  // Keep the rail fully on-screen: top is bounded to [margin, vh − height − margin].
  function clampRailTop(top) {
    const r = document.getElementById(TOOLBAR_ID);
    const h = r ? r.offsetHeight : 120;
    const maxTop = Math.max(RAIL_MARGIN, window.innerHeight - h - RAIL_MARGIN);
    return Math.min(Math.max(RAIL_MARGIN, top), maxTop);
  }
  // Persist the dragged position as a global UI preference (fire-and-forget;
  // only called on pointer-up, never mid-drag, so there's no write storm).
  function persistRailTop(top) {
    try { chrome.storage.local.set({ [RAIL_TOP_KEY]: Math.round(top) }); } catch (_) {}
  }
  // Read the saved position and apply it, clamped to the current viewport so a
  // value saved on a taller screen can't push the rail off the bottom here.
  async function restoreRailTop() {
    const r = document.getElementById(TOOLBAR_ID);
    if (!r) return;
    let saved = null;
    try {
      const obj = await chrome.storage.local.get(RAIL_TOP_KEY);
      if (typeof obj[RAIL_TOP_KEY] === 'number') saved = obj[RAIL_TOP_KEY];
    } catch (_) {}
    r.style.top = clampRailTop(saved != null ? saved : RAIL_DEFAULT_TOP) + 'px';
  }
  // Re-clamp on viewport resize so the rail never ends up off-screen.
  window.addEventListener('resize', () => {
    const r = document.getElementById(TOOLBAR_ID);
    if (!r) return;
    const cur = parseFloat(r.style.top);
    if (!Number.isNaN(cur)) r.style.top = clampRailTop(cur) + 'px';
  });

  function updateToolbarPosition() {
    const r = document.getElementById(TOOLBAR_ID);
    if (!r) return;
    // Toolbar sits flush against the panel's LEFT edge when the panel is open,
    // and against the viewport's right edge when the panel is closed.
    // We always keep `right: 0` and slide the toolbar via `translateX(-Wpx)`
    // so the animation runs on the compositor in lock-step with the
    // panel iframe's own transform-based slide. See the cssText comment
    // in ensureToolbar for why.
    const f = document.getElementById(FRAME_ID);
    if (f && isPanelOpen) {
      const w = parseFloat(f.style.width) || WIDTH;
      r.style.transform = 'translateX(-' + w + 'px)';
    } else {
      r.style.transform = 'translateX(0)';
    }
  }

  /* -------------------- State plumbing -------------------- */
  // The toolbar is the single piece of Notate UI that appears on the page.
  // Clicking the extension icon toggles it on/off (TOGGLE_ACTIVE message
  // from service-worker). The X button in the toolbar is an explicit-OFF.
  //
  // The PANEL iframe has a second axis of state: even while Notate is
  // active, the user can collapse just the panel via the toolbar's panel-
  // toggle button. The toolbar stays put; only the iframe slides out.
  function applyState(v) {
    ensureToolbar();
    const wasActive = isActive;
    isActive = v;
    if (v) {
      // Honor whatever the panel-toggle was last set to. A fresh ON
      // defaults to open; subsequent toggles preserve user choice.
      if (isPanelOpen) openPanel();
      else closePanel();
    } else {
      closePanel();
    }
    updateToolbarVisibility();
    updateToolbarPosition();
    updateToolbarIconForState();
    updateToolbarEnabledState();
    updateToolbarFillets();

    // Auto-enter the selected capture mode on activation so the user can
    // start dropping pins / capturing screenshots immediately — no extra
    // toolbar click required. Skipped when settings is open (the cursor
    // should stay default while browsing settings) or when a mode is
    // already live (avoids double-firing on storage-driven re-applies).
    if (v && !wasActive && currentCaptureMode && !isSettingsOpen && !currentEnteredMode && isSignedIn) {
      // Wait one frame so the toolbar/panel mount before the veil paints,
      // otherwise the pick-veil shows up before the panel slides in.
      requestAnimationFrame(() => {
        if (!isActive || currentEnteredMode || isSettingsOpen || !isSignedIn) return;
        window.dispatchEvent(
          new CustomEvent('notate:enter-capture-mode', { detail: { mode: currentCaptureMode } })
        );
      });
    }

  }

  function togglePanelOpen() {
    isPanelOpen = !isPanelOpen;
    if (!isActive) return;
    if (isPanelOpen) openPanel();
    else closePanel();
    updateToolbarPosition();
    updateToolbarIconForState();
    updateToolbarFillets();
  }

  function updateToolbarVisibility() {
    const r = document.getElementById(TOOLBAR_ID);
    if (!r) return;
    // Fade + slide-out so closing feels like "the whole strip leaves with
    // the panel", not "the strip stays and just dims". Mirrors the panel
    // iframe's translateX(WIDTH) on close.
    if (isActive) {
      r.style.opacity = '1';
      r.style.pointerEvents = 'auto';
      r.style.visibility = 'visible';
    } else {
      r.style.opacity = '0';
      r.style.pointerEvents = 'none';
      // Use visibility (not display:none) so the existing right/transition
      // styles can animate; visibility flips after the fade completes via
      // the CSS transition naturally on the next ON.
    }
  }

  // Set the master ON/OFF flag explicitly. No toggling — callers commit
  // to a direction, which keeps the binary unambiguous:
  //
  //   extension icon click → TOGGLE_ACTIVE → setActive(!isActive)
  //   X button     → setActive(false) (the only path to OFF)
  //
  // Idempotent: re-setting to the current value is a no-op so we don't
  // pay the open/close animation cost or re-write storage needlessly.
  async function setActive(v) {
    v = !!v;
    if (v === isActive) return;
    applyState(v);
    if (STORAGE_KEY) {
      try { await chrome.storage.local.set({ [STORAGE_KEY]: v }); } catch {}
    }
    // NOTATE-017: create/bind this origin's project ONLY on explicit activation.
    // setActive is the user-initiated path (toolbar / ⇧W / ⇧Q / invite handoff);
    // state-restore uses applyState() directly and never lands here. Passing
    // this tab's OWN href fixes the spurious-projects bug where the panel's
    // active-tab URL observer created a project for whatever site was open in
    // another tab. The SW handler is idempotent (dedupes on origin).
    if (v) {
      try { chrome.runtime.sendMessage({ type: 'ENSURE_ORIGIN_PROJECT', url: location.href }); } catch {}
    }
  }

  async function loadInitialState() {
    if (!STORAGE_KEY) return;
    try {
      const obj = await chrome.storage.local.get(STORAGE_KEY);
      if (obj[STORAGE_KEY] === true) {
        applyState(true);
      }
    } catch {}
  }

  /* -------------------- Wiring -------------------- */
  // Composer lifecycle from pin-overlay.js. The composer is rendered inside
  // pin-overlay's shadow host but our toolbar sits at 2147483647, so without
  // this the toolbar would float on top of the composer and visually clip it
  // (see screenshot bug). Drop the toolbar a notch below the host while a
  // composer is open; restore on close.
  //
  // B-32: dropping ONLY the rail also put it below the panel iframe
  // (2147483646), so the panel's left-edge box-shadow painted onto the rail —
  // a grey band down the toolbar the whole time the composer was open. Drop the
  // panel a further notch too, so the stack stays composer-host > rail(…645) >
  // panel(…644): the rail clears the composer yet sits ABOVE the panel's
  // shadow. Restored to 2147483646 on close. (The panel z is set with
  // !important in openPanel, so the override must carry !important too.)
  //
  // The two scripts share the content-script isolated world, so a plain
  // CustomEvent on `window` round-trips fine.
  window.addEventListener('notate:composer-state', (e) => {
    const r = document.getElementById(TOOLBAR_ID);
    const f = document.getElementById(FRAME_ID);
    const open = !!e.detail?.open;
    if (r) r.style.zIndex = open ? '2147483645' : '2147483647';
    if (f) f.style.setProperty('z-index', open ? '2147483644' : '2147483646', 'important');
  });

  // pin-overlay broadcasts its capture-mode state on every change (enter
  // pin, exit pin, enter screenshot, exit screenshot, Esc, ⌥Q-during-mode,
  // and the cascade from setActive(false)). The toolbar mirrors it so the
  // active-tab pill always reflects what the user is actually doing —
  // regardless of which path triggered the change.
  window.addEventListener('notate:mode-changed', (e) => {
    const mode = e.detail?.mode ?? null;
    // Always mirror pin-overlay's live entered state so toolbar clicks
    // can detect a "click the already-active mode tab to exit" gesture.
    currentEnteredMode = mode;
    // Only ENTRIES (mode !== null) flip the toolbar's selected tab. Exit
    // broadcasts (mode === null, dispatched on Esc / toggle-off /
    // setActive(false)) leave the selection alone — the toolbar is a tab
    // strip, so something must always be selected. Exit semantics belong
    // to pin-overlay (does the veil show?), not to the toolbar.
    if (mode) setCaptureMode(mode);
  });

  // Panel → toolbar: the iframe posts its current view whenever it changes so
  // the toolbar can mirror the active state onto the right button. Routed
  // through setSettingsOpen so pin-overlay also hears about it (and
  // exits any active capture mode when settings opens, so the cursor
  // returns to normal).
  // B-07: action messages still require the side-panel iframe source.
  // The editable-focus hint is accepted from the extension origin before
  // that source check because browser isolated-world wrappers can obscure
  // contentWindow identity; the hint only suppresses host-page shortcuts
  // while typing and cannot trigger privileged actions.
  const EXTENSION_ORIGIN = chrome.runtime.getURL('').replace(/\/$/, '');
  window.addEventListener('message', (e) => {
    if (e.origin !== EXTENSION_ORIGIN) return;
    const frame = document.getElementById(FRAME_ID);
    if (frame && e.data?.type === '__notate_editable_focus__') {
      isPanelEditableFocused = !!e.data.focused;
      return;
    }
    if (!frame || e.source !== frame.contentWindow) return;
    if (e.data?.type === '__notate_auth_changed__') {
      setSignedIn(!!e.data.signedIn);
      return;
    }
    if (e.data?.type === '__notate_toggle_panel__') {
      if (isActive) togglePanelOpen();
      return;
    }
    if (e.data?.type === '__notate_exit_capture__') {
      setCaptureMode('normal');
      window.dispatchEvent(new CustomEvent('notate:exit-capture-mode'));
      return;
    }
    if (e.data?.type !== '__notate_view_changed__') return;
    setSettingsOpen(e.data.view === 'settings');

    // First-login race: applyState(true) fires `notate:enter-capture-mode`
    // before pin-overlay has wired its listener (or before the user has
    // signed in and the panel has finished mounting). The selected toolbar
    // tab shows pin/screenshot is "live" but the cursor is still default
    // because the enter event was dropped. When the React panel transitions
    // into the list view we know it's fully mounted — re-fire the enter
    // event so the cursor finally matches the highlighted tab.
    if (
      e.data.view === 'list' &&
      isActive &&
      isSignedIn &&
      currentCaptureMode &&
      !currentEnteredMode
    ) {
      window.dispatchEvent(
        new CustomEvent('notate:enter-capture-mode', { detail: { mode: currentCaptureMode } })
      );
    }
  });

  // Cursor controller broadcasts this when the effective pointer region changes
  // pin-overlay dispatches this when ⇧Q is pressed on the host page (capture
  // listener, so panel postMessage path is unavailable). Toggle the panel
  // without changing the active state — ⇧W remains the Notate on/off key.
  // If Notate was fully off (isActive=false), ⇧Q also activates it with the
  // panel open so the shortcut works as a re-open from any state.
  window.addEventListener('notate:toggle-panel', () => {
    if (isActive) {
      togglePanelOpen();
    } else {
      isPanelOpen = true;
      void setActive(true);
    }
  });

  // Storage onChanged → sync state across tabs of the same origin.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (!STORAGE_KEY) return;
    const c = changes[STORAGE_KEY];
    if (!c) return;
    const v = c.newValue === true;
    if (v !== isActive) {
      applyState(v);
    }
  });

  // The screen_recording flag can flip at runtime (admin toggle, sign-in
  // re-resolve). Keep the rail's record button in sync without a reload.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[FEATURE_FLAGS_KEY]) return;
    void applyScreenRecordingFlagToRail();
  });

  // Runtime messages.
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'TOGGLE_ACTIVE') {
      // Extension icon click — toggle on/off.
      void setActive(!isActive);
      sendResponse({ ok: true });
    } else if (msg?.type === 'OPEN_SIDEPANEL_FRAME') {
      // SW asks this tab to surface the panel (e.g. after a code-link join
      // handoff from the public accept-invite page). Force the panel-open
      // axis so a previously-collapsed panel still appears, then activate.
      isPanelOpen = true;
      void setActive(true);
      sendResponse({ ok: true });
    } else if (msg?.type === 'RESIZE_PANEL') {
      resizePanel(!!msg.wide);
      sendResponse({ ok: true });
    } else if (msg?.type === 'RELOAD_SIDEPANEL') {
      // Dev hot-reload: the sidepanel bundle changed. Reload just the iframe
      // so content-script state (isActive, modes) survives intact. The SW
      // sends this instead of chrome.runtime.reload() so toolbar messages keep
      // working in the same tab session.
      const f = document.getElementById(FRAME_ID);
      if (f) f.src = f.src;   // force iframe reload
      sendResponse({ ok: true });
    } else if (msg?.type === 'ENTER_PICK_MODE') {
      // Keep the toolbar icon in sync when the panel's P shortcut (or any
      // other caller) flips the mode. Re-broadcast not needed — we just
      // mirror state.
      setCaptureMode('pin');
    } else if (msg?.type === 'ENTER_SCREENSHOT_MODE') {
      setCaptureMode('screenshot');
    } else if (msg?.type === 'ENTER_VIDEO_MODE') {
      setCaptureMode('video');
    } else if (msg?.type === 'EXIT_CAPTURE_MODE') {
      // Esc / cursor-mode shortcut from the panel: return toolbar to normal.
      setCaptureMode('normal');
      // Also broadcast to pin-overlay so it exits any active pick/screenshot veil.
      window.dispatchEvent(new CustomEvent('notate:exit-capture-mode'));
      sendResponse({ ok: true });
    }
  });

  // ⇧W — global toggle: turn Notate on (+ open panel) or off.
  // Registered on the HOST PAGE for ordinary page focus. If the side-panel
  // iframe owns focus, step aside and let the panel's own guarded shortcut
  // hook decide; that hook can see the actual textarea/input inside the iframe.
  // Text inputs / contenteditable / ⌘/Ctrl/Alt combos are filtered out so the
  // shortcut never fires while typing.
  // Uses composedPath() to correctly detect inputs inside shadow DOM — e.target
  // is the shadow host element, not the actual input inside the shadow root.
  document.addEventListener('keydown', (e) => {
    if (!e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.code !== 'KeyW') return;
    const frame = document.getElementById(FRAME_ID);
    if (isPanelEditableFocused || (frame && document.activeElement === frame)) return;
    const inInput = e.composedPath().some((el) =>
      el instanceof HTMLElement &&
      (el.isContentEditable ||
       el.tagName === 'INPUT' ||
       el.tagName === 'TEXTAREA' ||
       el.tagName === 'SELECT' ||
       el.getAttribute?.('role') === 'textbox')
    );
    if (inInput) return;
    e.preventDefault();
    if (isActive) {
      void setActive(false);
    } else {
      // Always show the panel when toggling back on via shortcut.
      isPanelOpen = true;
      void setActive(true);
    }
  });

  /* -------------------- Pin coachmark (post-install) -------------------- */
  // Set by the SW on install. We show a small card in the page's top-right
  // pointing at the Chrome toolbar (where the puzzle/extension icons live) to
  // teach pinning — no full page/tab. Shown once on the next VISIBLE normal
  // page, then the flag is consumed.
  const COACHMARK_KEY = 'notatePinCoachmarkPending';
  const COACHMARK_ID = '__notate_pin_coachmark__';

  function _cmKey(e) {
    if (e.key === 'Escape') { e.stopPropagation(); dismissPinCoachmark(); }
  }
  function dismissPinCoachmark() {
    const el = document.getElementById(COACHMARK_ID);
    if (el) el.remove();
    document.removeEventListener('keydown', _cmKey, true);
  }

  function showPinCoachmark() {
    if (document.getElementById(COACHMARK_ID) || !document.documentElement) return;
    const PUZZLE = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568A2.4 2.4 0 0 1 22 12c0 .617-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.5 2.5 0 1 0-3.214 3.214c.446.166.855.497.925.968a.98.98 0 0 1-.276.837l-1.61 1.61A2.4 2.4 0 0 1 12 22a2.4 2.4 0 0 1-1.704-.706l-1.568-1.568a1.03 1.03 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.03 1.03 0 0 0-.289-.877l-1.568-1.568A2.4 2.4 0 0 1 2 12c0-.617.236-1.234.706-1.704L4.23 8.77c.24-.24.581-.353.917-.303.515.077.877.528 1.073 1.01a2.5 2.5 0 1 0 3.259-3.259c-.482-.196-.933-.558-1.01-1.073-.05-.336.062-.676.303-.917l1.525-1.525A2.4 2.4 0 0 1 12 2c.617 0 1.234.236 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z"/></svg>';
    const PIN = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z"/></svg>';
    const host = document.createElement('div');
    host.id = COACHMARK_ID;
    host.setAttribute('data-notate-ui', 'pin-coachmark');
    host.style.cssText = 'all: initial; position: fixed; top: 0; left: 0; width: 0; height: 0; z-index: 2147483647;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML =
      '<style>' +
      ':host{all:initial}' +
      '*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}' +
      '.wrap{position:fixed;top:14px;right:14px;width:330px;animation:cmin 240ms cubic-bezier(.22,1,.36,1) both}' +
      '.arrow{position:absolute;top:-7px;right:26px;width:15px;height:15px;background:#fff;border-left:1px solid rgba(15,23,42,.08);border-top:1px solid rgba(15,23,42,.08);transform:rotate(45deg);border-radius:3px 0 0 0}' +
      '.card{position:relative;background:#fff;border:1px solid rgba(15,23,42,.08);border-radius:16px;padding:15px 16px 14px;box-shadow:0 18px 40px -12px rgba(15,23,42,.34),0 4px 10px -6px rgba(15,23,42,.18);color:#0f172a}' +
      '.close{position:absolute;top:9px;right:9px;width:24px;height:24px;display:grid;place-items:center;border:none;background:transparent;color:#94a3b8;border-radius:7px;cursor:pointer;font-size:13px;line-height:1}' +
      '.close:hover{background:rgba(15,23,42,.06);color:#475569}' +
      '.title{font-size:15px;font-weight:650;letter-spacing:-.01em;margin:0 24px 11px 0;line-height:1.25}' +
      '.step{display:flex;align-items:center;gap:10px;margin-bottom:9px}' +
      '.num{flex:none;width:22px;height:22px;border-radius:7px;background:#f1f5f9;color:#64748b;font-size:12px;font-weight:650;display:grid;place-items:center}' +
      '.txt{flex:1;font-size:13px;font-weight:500;color:#1e293b;line-height:1.3}' +
      '.ico{flex:none;width:30px;height:30px;border-radius:8px;background:#f1f5f9;color:#475569;display:grid;place-items:center}' +
      '.btn{margin-top:12px;width:100%;height:38px;border:none;border-radius:10px;background:#0f172a;color:#fff;font-size:13px;font-weight:600;cursor:pointer}' +
      '.btn:hover{background:#1e293b}' +
      '@keyframes cmin{from{opacity:0;transform:translateY(-8px)}to{opacity:1;transform:translateY(0)}}' +
      '</style>' +
      '<div class="wrap" role="dialog" aria-label="Pin Notate for quick access">' +
      '<div class="arrow"></div>' +
      '<div class="card">' +
      '<button class="close" aria-label="Dismiss">✕</button>' +
      '<p class="title">Pin Notate for quick access</p>' +
      '<div class="step"><span class="num">1</span><span class="txt">Click the puzzle icon above</span><span class="ico">' + PUZZLE + '</span></div>' +
      '<div class="step"><span class="num">2</span><span class="txt">Click the pin icon next to Notate</span><span class="ico">' + PIN + '</span></div>' +
      '<button class="btn">Got it</button>' +
      '</div></div>';
    document.documentElement.appendChild(host);
    shadow.querySelector('.close').addEventListener('click', dismissPinCoachmark);
    shadow.querySelector('.btn').addEventListener('click', dismissPinCoachmark);
    document.addEventListener('keydown', _cmKey, true);
  }

  async function maybeShowCoachmark() {
    if (document.getElementById(COACHMARK_ID)) return;
    let pending = false;
    try {
      const o = await chrome.storage.local.get(COACHMARK_KEY);
      pending = o[COACHMARK_KEY] === true;
    } catch { return; }
    if (!pending) return;
    // Only the tab the user is actually looking at should show it — keeps it off
    // background tabs and off restricted pages (where this script never runs).
    if (document.visibilityState !== 'visible') {
      const onVis = () => {
        if (document.visibilityState === 'visible') {
          document.removeEventListener('visibilitychange', onVis);
          void maybeShowCoachmark();
        }
      };
      document.addEventListener('visibilitychange', onVis);
      return;
    }
    // Consume first so it shows exactly once across tabs.
    try { await chrome.storage.local.set({ [COACHMARK_KEY]: false }); } catch {}
    showPinCoachmark();
  }

  // Already-open tabs at install time learn about the flag via onChanged.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[COACHMARK_KEY]?.newValue === true) {
      void maybeShowCoachmark();
    }
  });

  // Boot
  function boot() {
    // Toolbar is always visible — it's the persistent handle for both opening
    // the panel (when closed) and collapsing it (when open). loadInitialState
    // may flip isActive immediately if storage says so.
    //
    // L13: on chrome://, view-source:, and PDF viewers the document either
    // has no documentElement or refuses appendChild — ensureToolbar will
    // throw. Bail silently so the extension simply doesn't activate on
    // those pages rather than surfacing as a content-script error.
    try {
      if (!document.documentElement) return;
      ensureToolbar();
      loadInitialState();
      void maybeShowCoachmark();
    } catch (err) {
      try { console.debug('[notate] sidepanel-frame boot skipped:', err); } catch {}
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  // Expose for debugging.
  window.__notateSidepanelFrame = {
    open: openPanel,
    close: closePanel,
    setActive,
    isOpen,
    get isActive() { return isActive; },
  };
})();
