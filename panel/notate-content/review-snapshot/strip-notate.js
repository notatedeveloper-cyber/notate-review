// @ts-check
// Pure post-processing for a serialized rrweb snapshot: remove every trace of
// Notate's own chrome from the captured page so the review replica is the
// CLIENT'S page at its actual content width.
//
// Why this exists: the panel/rail pushes the host page aside with
// `html { margin-right: <w> !important }` — set BOTH as an inline style on
// <html> and as a <style id="__notate_push_style__"> node (see
// content/sidepanel-frame.js injectPushStyle). The capture-time hide pass
// (display:none on [data-notate-ui]) can't neutralize either: the inline
// margin is an attribute, and display:none doesn't disable a stylesheet. Both
// were serialized into the FullSnapshot, so the replica re-applied the push
// INSIDE an iframe already sized to the content width — content squeezed
// narrower than pin-time layout plus a blank band on the right ("empty space
// beside the panel"), varying with panel state at capture (panel/rail/none).
//
// Post-processing the serialized JSON (instead of un-pushing the live page
// before recording) is deliberate: removing the push live would reflow the
// page to a different responsive layout than the one the pins were placed on.
//
// Kept dependency-free and window-free so vitest (node env) can unit test it.

// Mirrors PUSH_STYLE_ID in content/sidepanel-frame.js — keep in sync.
const PUSH_STYLE_ID = "__notate_push_style__"
// Style properties the push writes on <html>; only these are stripped.
const PUSH_PROPS = new Set(["margin-right", "transition"])

/** Split a CSS declaration block on top-level semicolons only — a naive
 *  split(";") would corrupt values like url(data:image/png;base64,…).
 *  @param {string} style @returns {string[]} */
function splitDeclarations(style) {
  const out = []
  let depth = 0
  let cur = ""
  for (const ch of style) {
    if (ch === "(") depth++
    else if (ch === ")") depth = Math.max(0, depth - 1)
    if (ch === ";" && depth === 0) {
      out.push(cur)
      cur = ""
    } else {
      cur += ch
    }
  }
  if (cur.trim()) out.push(cur)
  return out
}

/** Remove the push-owned declarations from an inline style string.
 *  @param {string} style @returns {string} the remaining declarations */
function stripPushDeclarations(style) {
  return splitDeclarations(style)
    .filter((decl) => {
      const prop = decl.slice(0, decl.indexOf(":")).trim().toLowerCase()
      return prop === "" || !PUSH_PROPS.has(prop)
    })
    .map((d) => d.trim())
    .filter(Boolean)
    .join("; ")
}

/** Is this serialized element one of Notate's own UI nodes?
 *  Mirrors the capture-time hide selector `[data-notate-ui], #notate-host`
 *  plus the push style node. @param {any} node */
function isNotateNode(node) {
  const attrs = node?.attributes
  if (!attrs || typeof attrs !== "object") return false
  if ("data-notate-ui" in attrs) return true
  if (attrs.id === "notate-host") return true
  return node.tagName === "style" && attrs.id === PUSH_STYLE_ID
}

/**
 * Strip Notate's serialized chrome from rrweb events, in place:
 *   - drop [data-notate-ui] / #notate-host subtrees and the push <style> node
 *     (they'd only render as display:none dead weight — or worse, re-apply
 *     the push inside the replica),
 *   - remove the push's margin-right/transition from <html>'s inline style,
 *   - when `contentW` is given, rewrite the Meta event's width to it so the
 *     replayer sizes its iframe to content, not the capture-time viewport.
 *
 * @param {any[]} events rrweb events ([Meta, FullSnapshot, …])
 * @param {{ contentW?: number }} [opts]
 * @returns {{ removedNodes: number, htmlStyleStripped: boolean }}
 */
export function stripNotateFromSnapshot(events, opts) {
  let removedNodes = 0
  let htmlStyleStripped = false

  /** @param {any} node */
  const walk = (node) => {
    if (!node || typeof node !== "object") return
    if (node.tagName === "html" && node.attributes && typeof node.attributes.style === "string") {
      const stripped = stripPushDeclarations(node.attributes.style)
      if (stripped !== node.attributes.style.trim()) htmlStyleStripped = true
      if (stripped) node.attributes.style = stripped
      else delete node.attributes.style
    }
    if (Array.isArray(node.childNodes)) {
      const kept = node.childNodes.filter((/** @type {any} */ c) => !isNotateNode(c))
      removedNodes += node.childNodes.length - kept.length
      node.childNodes = kept
      for (const c of kept) walk(c)
    }
  }

  for (const e of events || []) {
    if (e?.type === 2 && e.data?.node) walk(e.data.node)
    if (e?.type === 4 && e.data && Number(opts?.contentW) > 0) {
      e.data.width = Number(opts?.contentW)
    }
  }
  return { removedNodes, htmlStyleStripped }
}
