// @ts-check
// One-shot full-document DOM snapshot for the Web Review publish flow.
//
// Unlike content/rewind/ (a continuous rrweb recorder), this captures exactly
// one rrweb FullSnapshot — the ENTIRE document, top to bottom, not just the
// visible viewport — gzips it (native CompressionStream), and hands the bytes
// back to the service worker as base64. The review web page replays it with
// rrweb's Replayer into a real, live DOM: every element/button/style of the
// original page is present (scripts do not run in the replay — by design).
//
// Fidelity upgrades over a bare FullSnapshot (the "feels like the real site"
// requirements):
//   1. PRIMING SWEEP — before recording, scroll through the page's initial
//      height so `loading="lazy"` images and IntersectionObserver-mounted
//      sections actually load, then wait (bounded) for image decodes and
//      restore the user's scroll. Without this, everything below the first
//      fold serializes as empty placeholders. The sweep is capped to the
//      document height measured BEFORE it starts, so infinite-scroll feeds
//      don't grow the page under us.
//   2. INLINE IMAGES — pass 1 records with rrweb's inlineImages (same-origin
//      and CORS-readable images become data: URLs, webp-compressed), so the
//      replica doesn't depend on hotlinking the origin's images (auth-gated
//      or referer-blocked images would otherwise render broken). Tainted
//      images keep their absolute URL — rrweb's native fallback.
//   3. TWO-PASS SIZE BUDGET — if the gzipped pass-1 snapshot exceeds the
//      caller's byte budget, re-record WITHOUT image inlining (linked images)
//      before giving up. Only if that also exceeds the budget does the
//      publish degrade to the flat viewport image.
//
// Dynamically injected by background/handlers/review-publish.js via
// chrome.scripting.executeScript at publish time only — never a manifest
// content_scripts entry (same rationale as the rewind recorder: don't ship
// rrweb to every page for a feature used at one explicit moment).
//
// Return path: this file only DEFINES window.__notateReviewSnapshot in the
// isolated world; the SW then calls it with a second executeScript({func})
// and receives the result directly — no runtime messaging involved.

import { record } from "rrweb"
import { stripNotateFromSnapshot } from "./strip-notate.js"

var _w = /** @type {any} */ (window)

if (!_w.__notateReviewSnapshot) {
  /** Gzip a string with the browser-native CompressionStream (Chrome 80+).
   *  @param {string} str @returns {Promise<Uint8Array>} */
  async function gzipString(str) {
    const stream = new Blob([str]).stream().pipeThrough(new CompressionStream("gzip"))
    const buf = await new Response(stream).arrayBuffer()
    return new Uint8Array(buf)
  }

  /** Chunked base64 (String.fromCharCode on the whole array overflows the
   *  call stack for multi-MB captures). @param {Uint8Array} u8 */
  function toBase64(u8) {
    let s = ""
    const CH = 0x8000
    for (let i = 0; i < u8.length; i += CH) {
      s += String.fromCharCode.apply(null, /** @type {any} */ (u8.subarray(i, i + CH)))
    }
    return btoa(s)
  }

  /** Scroll the page through its own (initial) height so lazy content loads,
   *  wait for in-flight images to decode, then put the scroll back. Bounded to
   *  ~8s total so a pathological page can't hang the publish.
   *  @returns {Promise<void>} */
  async function primeLazyContent() {
    const startX = window.scrollX
    const startY = window.scrollY
    // Height measured BEFORE sweeping: infinite feeds append as we scroll, and
    // chasing the growing bottom would never terminate (and would publish
    // content the agency never saw). We only prime what existed at click time.
    const initialH = document.documentElement.scrollHeight || window.innerHeight
    const step = Math.max(400, Math.floor(window.innerHeight * 0.85))
    const deadline = Date.now() + 8000
    try {
      for (let y = 0; y < initialH && Date.now() < deadline; y += step) {
        window.scrollTo(0, y)
        // One frame for IntersectionObserver callbacks + a beat for loaders
        // that swap data-src → src to kick off their requests.
        await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 80)))
      }
      window.scrollTo(0, Math.max(0, initialH - window.innerHeight))
      const pending = Array.from(document.images).filter((im) => !im.complete)
      if (pending.length) {
        await Promise.race([
          Promise.allSettled(pending.map((im) => im.decode().catch(() => {}))),
          new Promise((r) => setTimeout(r, Math.max(250, deadline - Date.now()))),
        ])
      }
    } catch {
      /* best-effort — capture proceeds from whatever loaded */
    } finally {
      window.scrollTo(startX, startY)
      // Let scroll-linked listeners (sticky headers etc.) settle on the
      // restored position before the snapshot serializes their state.
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50)))
    }
  }

  /** Run rrweb.record() just long enough to get the Meta + FullSnapshot pair
   *  (both are emitted synchronously at record start), then stop. The
   *  FullSnapshot serializes the whole document — including everything below
   *  the fold — with inline styles; external CSS is inlined by rrweb where
   *  readable and fonts are collected for replay fidelity.
   *  @param {{ inlineImages: boolean }} opts
   *  @returns {Promise<any[]>} */
  function captureCoreEvents(opts) {
    return new Promise((resolve, reject) => {
      /** @type {any[]} */
      const events = []
      const timeout = setTimeout(() => {
        try { if (stop) stop() } catch { /* noop */ }
        reject(new Error("snapshot_timeout"))
      }, 15000)
      /** @type {(() => void) | undefined} */
      let stop = undefined
      let done = false
      try {
        stop = record({
          emit(/** @type {any} */ event) {
            if (done) return
            events.push(event)
            if (event.type === 2) { // EventType.FullSnapshot
              done = true
              clearTimeout(timeout)
              // Defer the stop: record() may still be finishing its own setup
              // on this tick; stopping from inside emit can throw in rrweb.
              setTimeout(() => { try { if (stop) stop() } catch { /* noop */ } }, 0)
              resolve(events.filter((e) => e.type === 4 || e.type === 2))
            }
          },
          // The agency is deliberately publishing this page for review, so the
          // page content stays as-is — but never capture password values.
          maskInputOptions: { password: true },
          inlineStylesheet: true,
          collectFonts: true,
          // Pass 1 inlines images (webp keeps photo-heavy pages inside the
          // size budget); pass 2 falls back to absolute URLs. Only images
          // already decoded inline synchronously — which is why the priming
          // sweep runs first.
          inlineImages: opts.inlineImages,
          dataURLOptions: { type: "image/webp", quality: 0.8 },
        })
        if (!stop && !done) { clearTimeout(timeout); reject(new Error("record_failed")) }
      } catch (e) {
        clearTimeout(timeout)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  /** The document's ACTUAL laid-out content width — never the viewport. With
   *  the panel/rail push active (margin-right on <html>), the html box IS the
   *  content box, so both measurements exclude the pushed strip; max() keeps
   *  pages with genuine horizontal overflow at their full scrollable width.
   *  @returns {number} */
  function measureContentWidth() {
    const doc = document.documentElement
    let rectW = 0
    try { rectW = Math.round(doc.getBoundingClientRect().width) } catch { /* SVG roots */ }
    return Math.max(rectW, doc.scrollWidth) || window.innerWidth
  }

  /** One capture pass → gzipped payload (or null when no FullSnapshot came out).
   *  Notate's own serialized chrome (panel-push margin, [data-notate-ui]
   *  subtrees) is stripped from the events BEFORE gzip — see strip-notate.js.
   *  @param {{ inlineImages: boolean, contentW: number }} opts
   *  @returns {Promise<{ gz: Uint8Array, rawBytes: number } | null>} */
  async function capturePass(opts) {
    const events = await captureCoreEvents(opts)
    if (!events.some((e) => e.type === 2)) return null
    stripNotateFromSnapshot(events, { contentW: opts.contentW })
    const json = JSON.stringify(events)
    return { gz: await gzipString(json), rawBytes: json.length }
  }

  /** Entry point the SW invokes. Never throws — errors come back as {error}
   *  so a failed snapshot degrades the publish to image-only instead of
   *  breaking it.
   *  @param {number} [maxGzBytes] size budget from the caller (mirrors the
   *  edge function's server-side cap); 0/absent = no client-side budget. */
  _w.__notateReviewSnapshot = async function (maxGzBytes) {
    // Hide Notate's own injected UI (edge rail, panel iframe, pin overlay —
    // everything marked data-notate-ui) for the duration of the capture so the
    // review's DOM copy is the CLIENT'S page, not our chrome baked into it.
    // display:none (not removal): detaching the panel iframe would reload it
    // and kill the publish dialog mid-publish. Hidden elements serialize with
    // display:none, so they render nothing in the replay.
    /** @type {{ el: HTMLElement, prev: string | null }[]} */
    const hidden = []
    try {
      for (const el of /** @type {NodeListOf<HTMLElement>} */ (
        document.querySelectorAll("[data-notate-ui], #notate-host")
      )) {
        hidden.push({ el, prev: el.style.display || null })
        el.style.display = "none"
      }
    } catch { /* best-effort — capture proceeds either way */ }
    try {
      await primeLazyContent()
      // Measured AFTER priming (images/lazy sections have laid out) and BEFORE
      // recording, on the same layout the pins were placed on.
      const contentW = measureContentWidth()
      const budget = Number(maxGzBytes) > 0 ? Number(maxGzBytes) : Infinity
      let mode = "inline-images"
      let pass = await capturePass({ inlineImages: true, contentW })
      if (pass && pass.gz.length > budget) {
        // Inlined images blew the budget — trade image self-containment for
        // size and keep the full live DOM (images load from their origin).
        mode = "linked-images"
        pass = await capturePass({ inlineImages: false, contentW })
      }
      if (!pass) return { error: "no_fullsnapshot" }
      const doc = document.documentElement
      return {
        gzB64: toBase64(pass.gz),
        bytes: pass.gz.length,
        rawBytes: pass.rawBytes,
        mode,
        docW: contentW,
        docH: doc.scrollHeight || window.innerHeight,
        viewportW: window.innerWidth,
        viewportH: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
      }
    } catch (e) {
      return { error: String(/** @type {any} */ (e)?.message || e) }
    } finally {
      for (const h of hidden) {
        try {
          if (h.prev) h.el.style.display = h.prev
          else h.el.style.removeProperty("display")
        } catch { /* noop */ }
      }
    }
  }
}
