// @ts-check
// Card → panel "shared element" departure: lift + ghost flight.
//
// The composer card lives in the page document and the panel list lives in a
// separate extension-page iframe, so nothing can literally travel between
// them. The illusion is two synchronized halves: this module plays the
// page-side half (commit lift, ghost flight to the panel's edge) and returns
// a flight descriptor `{ id, eta, side }` that rides SAVE_COMMENT → the SW's
// add broadcast → the panel, which plays the arrival half at `eta`.
// `eta` is absolute wall-clock ms — both documents share the machine clock,
// so a plain Date.now() comparison keeps the two halves in sync.
//
// Engineering constraints honored here:
//   • transform/opacity only, all via WAAPI (no per-frame JS).
//   • FLIP: the start rect is measured before any DOM mutation.
//   • will-change applied just-in-time on the ghost, freed with the node.
//   • prefers-reduced-motion → no lift, no ghost; a flat 150ms fade and a
//     near-immediate eta so the panel crossfades instead of sliding.
//   • Rapid saves stagger by STAGGER_MS so ghosts never overlap mid-path.

export const FLIGHT_TIMING = {
  /** Commit lift: scale 1 → 1.03, shadow deepens. The tactile save ack. */
  LIFT_MS: 140,
  /** Ghost travel time from the card's rect to the panel edge. */
  FLIGHT_MS: 340,
  /** Arrival offset: eta = launch + LIFT_MS + this. Starts the panel-side
   *  slide just as the ghost slips into the edge (flight's last ~120ms,
   *  while the ghost's exit fade is running) — measured end-to-end this
   *  puts the card's visual settle at ~630ms from save. */
  ARRIVE_AFTER_LIFT_MS: 220,
  /** Original card fades under the opaque ghost right after the swap.
   *  Short on purpose: the ghost's emphasized-decelerate launch clears the
   *  origin within ~80ms, and a longer fade leaves a visible "echo" of the
   *  original beside the departing ghost (two copies on screen — the one
   *  thing this transition must never show). At 70ms the original is gone
   *  while the overlap is still large. */
  UNDER_FADE_MS: 70,
  /** Minimum gap between consecutive ghost launches. */
  STAGGER_MS: 90,
  /** Reduced-motion / no-ghost path: flat crossfade duration. */
  REDUCED_FADE_MS: 150,
}

/** Emphasized decelerate — launches with energy, settles softly. */
const EASE_FLIGHT_X = 'cubic-bezier(0.2, 0.8, 0.2, 1)'
/** Slow-start settle for the vertical component; the mismatch with the X
 *  curve is what bows the path into a gentle arc (x covers its distance
 *  early, y catches up late) without any per-frame position math. */
const EASE_FLIGHT_Y = 'cubic-bezier(0.5, 0, 0.25, 1)'
const EASE_OUT = 'cubic-bezier(0.2, 0.8, 0.2, 1)'

/** Wall-clock time before which no new ghost may launch (stagger gate). */
let _nextLaunchAt = 0

let _flightSeq = 0

/** Live ghost nodes, removed on pagehide so none outlive the page. */
const _liveGhosts = new Set()
let _pagehideWired = false
function _wirePagehide() {
  if (_pagehideWired) return
  _pagehideWired = true
  window.addEventListener('pagehide', () => {
    for (const g of _liveGhosts) { try { g.remove() } catch {} }
    _liveGhosts.clear()
  })
}

/** The ghost's end scale — it "becomes" the compact panel card en route. */
const END_SCALE = 0.55

/**
 * Where the ghost flies to: ON the panel's list slot, where the arriving
 * card materializes — the ghost cross-fades into the card in place. During
 * the flight the host keeps the composer-open z-stack (ghost ABOVE the rail
 * and the panel surface — see the flight counter in index.js), so the ghost
 * is never occluded by Notate's own furniture; the old "slip under the
 * panel's edge" read guillotined the card against the iframe boundary and
 * stuttered it behind the rail on the way.
 * Measured from the live iframe rect rather than hardcoded, so a future
 * left-docked panel (or a resized one) is handled for free. When the panel
 * is closed (no iframe) the ghost exits at the viewport edge where the
 * rail lives and the panel queues the arrival for its next open.
 * @param {number} ghostW  ghost start width (pre-scale, CSS px)
 * @param {number} ghostH  ghost start height (pre-scale, CSS px)
 * @returns {{ side: 'left'|'right', x: number, y: number | null }}
 */
function _panelLandingTarget(ghostW, ghostH) {
  const scaledW = ghostW * END_SCALE
  const scaledH = ghostH * END_SCALE
  try {
    const f = document.getElementById('__notate_sidepanel_frame__')
    if (f) {
      const r = f.getBoundingClientRect()
      if (r.width > 0 && r.height > 0) {
        const side = r.left + r.width / 2 >= window.innerWidth / 2 ? 'right' : 'left'
        return {
          side,
          // Ghost's page-facing edge lands ~16px inside the panel — flush
          // with where the arriving card's edge slides to.
          x: side === 'right' ? r.left + 16 + scaledW / 2 : r.right - 16 - scaledW / 2,
          // Top of the list area (below the panel header) — the slot the
          // arriving card expands into.
          y: Math.min(r.top + 56 + scaledH / 2, r.bottom - 40),
        }
      }
    }
  } catch {}
  return { side: 'right', x: window.innerWidth - 4, y: null }
}

/**
 * Play the departure half and return the flight descriptor for SAVE_COMMENT.
 * Synchronous: the descriptor (with its eta) is computed before any DOM work
 * so the caller can fire the runtime message in the same tick as T=0.
 *
 * @param {{
 *   wrap: HTMLElement,
 *   layer: HTMLElement,
 *   title: string,
 *   allowGhost: boolean,
 *   onDeparted: () => void,
 *   onFinished: () => void,
 * }} opts
 *   wrap       — the live composer card (will be lifted, then faded out).
 *   layer      — shadow-root layer the ghost mounts into. NOT the composer
 *                mount: openComposer() clears that on the next save, which
 *                would decapitate an in-flight ghost mid-path.
 *   title      — one line of truncated text shown on the ghost.
 *   allowGhost — false in sub-frames (no panel to fly into) → fade only.
 *   onDeparted — fired once the original card is fully hidden; the caller
 *                removes the wrap there.
 *   onFinished — fired when the flight is fully over (ghost removed, or
 *                crossfade done on the no-ghost path). The caller releases
 *                the composer-open z-stack here — the dip MUST outlive the
 *                ghost or the rail/panel pop above it mid-path and the card
 *                visibly dives behind them.
 * @returns {{ id: string, eta: number, side: 'left'|'right' }}
 */
export function launchCardFlight({ wrap, layer, title, allowGhost, onDeparted, onFinished }) {
  const T = FLIGHT_TIMING
  const now = Date.now()
  const id = 'fl_' + now.toString(36) + '_' + (_flightSeq++).toString(36)

  let reduceMotion = false
  try { reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches } catch {}

  // FLIP: measure before any mutation (the lift is transform-only, but
  // measuring first keeps the rect the true layout box regardless).
  const rect = wrap.getBoundingClientRect()
  // Card partially off-screen at save → start the ghost from the visible
  // portion only. If nearly nothing is visible, skip the flight.
  const vis = {
    left: Math.max(rect.left, 0),
    top: Math.max(rect.top, 0),
    right: Math.min(rect.right, window.innerWidth),
    bottom: Math.min(rect.bottom, window.innerHeight),
  }
  const visW = vis.right - vis.left
  const visH = vis.bottom - vis.top
  // Cap the ghost's height: a screenshot composer can be 400px+ tall, and a
  // mostly-empty box that size reads as a flying crate, not a card. The cap
  // keeps the title region (the ghost's content sits at the top) while the
  // uncovered lower strip of the original fades in UNDER_FADE_MS.
  const ghostH = Math.min(visH, 200)

  const target = _panelLandingTarget(visW, ghostH)
  const ghostable = allowGhost && !reduceMotion && visW >= 48 && visH >= 32

  if (!ghostable) {
    // Crossfade path: same handshake, no movement. eta lands just after the
    // fade so the panel card appears as this one disappears.
    const eta = now + T.REDUCED_FADE_MS
    const fade = wrap.animate(
      [{ opacity: 1 }, { opacity: 0 }],
      { duration: T.REDUCED_FADE_MS, easing: 'ease', fill: 'forwards' },
    )
    const done = () => { onDeparted(); onFinished() }
    fade.finished.then(done, done)
    return { id, eta, side: target.side }
  }

  // Stagger gate: rapid successive saves launch ≥ STAGGER_MS apart so two
  // ghosts never overlap on the same path. The lift still plays immediately
  // (it's the save ack); only the ghost launch and eta shift.
  const stagger = Math.max(0, _nextLaunchAt - now)
  _nextLaunchAt = now + stagger + T.STAGGER_MS
  const ghostStart = T.LIFT_MS + stagger
  const eta = now + ghostStart + T.ARRIVE_AFTER_LIFT_MS

  // ── Phase 1: commit lift (T+0 → T+140) ──
  // Transform via WAAPI so it wins over any inline transform left by the
  // mount spring; shadow/border via the .lift class (no inline conflicts).
  wrap.classList.add('lift')
  wrap.animate(
    [{ transform: 'scale(1)' }, { transform: 'scale(1.03)' }],
    { duration: T.LIFT_MS, easing: EASE_OUT, fill: 'forwards' },
  )

  // ── Phase 2: ghost flight (T+140+stagger → +FLIGHT_MS) ──
  window.setTimeout(() => {
    if (!wrap.isConnected) { onDeparted(); onFinished(); return }
    _wirePagehide()

    const startW = visW
    const startH = ghostH
    const cx = vis.left + startW / 2
    const cy = vis.top + startH / 2
    const dx = target.x - cx
    // No panel target y (panel closed) → mostly-horizontal exit with a
    // slight rise, so the motion still points "into the panel slot".
    const ty = target.y != null ? target.y : Math.max(72, vis.top - 48)
    const dy = ty - cy

    const ghost = document.createElement('div')
    ghost.className = 'flight-ghost'
    ghost.style.left = vis.left + 'px'
    ghost.style.top = vis.top + 'px'
    ghost.style.width = startW + 'px'
    ghost.style.height = ghostH + 'px'
    const gx = document.createElement('div')
    gx.className = 'fg-x'
    const gy = document.createElement('div')
    gy.className = 'fg-y'
    gy.innerHTML = '<span class="fg-dot"></span><span class="fg-text"></span>'
    const textEl = gy.querySelector('.fg-text')
    if (textEl) textEl.textContent = title
    gx.appendChild(gy)
    ghost.appendChild(gx)
    gx.style.willChange = 'transform'
    gy.style.willChange = 'transform'
    ghost.style.willChange = 'opacity'
    layer.appendChild(ghost)
    _liveGhosts.add(ghost)

    // The opaque ghost now covers the card exactly (scale matches the lift's
    // 1.03 end state) — fade the original out underneath, then let the
    // caller remove it. Every frame shows exactly one version of the card.
    const under = wrap.animate(
      [{ opacity: 1 }, { opacity: 0 }],
      { duration: T.UNDER_FADE_MS, easing: 'ease', fill: 'forwards' },
    )
    under.finished.then(onDeparted, onDeparted)

    // Decoupled transforms — the arc. X: emphasized decelerate. Y (+scale):
    // slow-start settle. The ghost "becomes" the compact panel card en route.
    const ax = gx.animate(
      [{ transform: 'translateX(0px)' }, { transform: `translateX(${dx}px)` }],
      { duration: T.FLIGHT_MS, easing: EASE_FLIGHT_X, fill: 'forwards' },
    )
    const ay = gy.animate(
      [
        { transform: 'translateY(0px) scale(1.03)' },
        { transform: `translateY(${dy}px) scale(${END_SCALE})` },
      ],
      { duration: T.FLIGHT_MS, easing: EASE_FLIGHT_Y, fill: 'forwards' },
    )
    // Hold opacity through the travel, then dissolve over the landing slot
    // while the panel card materializes in the same spot (its arrival starts
    // at eta, inside this window) — a cross-fade handoff, not a pop.
    const ao = ghost.animate(
      [{ opacity: 1 }, { opacity: 0 }],
      { duration: 160, delay: T.FLIGHT_MS - 160, easing: 'ease-in', fill: 'forwards' },
    )

    let removed = false
    const remove = () => {
      if (removed) return
      removed = true
      _liveGhosts.delete(ghost)
      try { ghost.remove() } catch {}
      onFinished()
    }
    Promise.allSettled([ax.finished, ay.finished, ao.finished]).then(remove)
    // Hard backstop — a dropped `finished` (tab hidden mid-flight pauses
    // WAAPI clocks) must never strand a ghost on the page.
    window.setTimeout(remove, T.FLIGHT_MS + 500)
  }, ghostStart)

  return { id, eta, side: target.side }
}
