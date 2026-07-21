// @ts-check
// Pure, closure-free utilities lifted out of content/pin-overlay.js as the
// first step of decomposing that 2,608-LOC IIFE. Each function here takes
// only its arguments and returns a value — no module-private state, no
// shared DOM references. Safe to test in isolation; safe to call from
// anywhere in the overlay.
//
// Why these and not more: the rest of pin-overlay.js shares dozens of
// closure variables (isActive, pinsLayer, _inTransit, _lastMode, pickActive,
// composerMount, …) that can't survive a file split without either a
// content-script bundler (esbuild / vite library mode) or hoisting every
// shared variable to a global namespace object. Both are out of scope for
// this commit — see docs/ARCHITECTURE.md follow-up.
//
// Loaded by manifest.json BEFORE pin-overlay.js. The overlay reads these
// off `globalThis.NotateOverlayUtils` rather than importing — manifest
// content scripts share window scope, they don't share modules.

/**
 * True when an element is part of the Notate overlay UI (anything inside a
 * node tagged with `data-notate-ui`).
 *
 * @param {Element | null | undefined} el
 * @returns {boolean}
 */
function isNotateUI(el) {
  if (!el) return false
  return !!(el.closest && el.closest("[data-notate-ui]"))
}

// Heuristic: distinguish a developer/designer's semantic class names from
// generated utility classes (Tailwind, etc.) so the picker can surface the
// meaningful ones first.
const UTILITY_KEYWORDS = new Set([
  "flex", "grid", "block", "inline", "inline-flex", "inline-block", "hidden", "relative",
  "absolute", "fixed", "sticky", "static", "container", "sr-only", "truncate", "transition",
  "transform", "tabular-nums", "italic", "underline", "overflow-auto", "overflow-hidden",
  "pointer-events-none", "pointer-events-auto", "select-none", "cursor-pointer", "antialiased",
])

const UTILITY_PREFIXES = [
  "text-", "bg-", "from-", "to-", "via-", "border", "rounded", "shadow", "ring-", "outline-",
  "opacity-", "font-", "leading-", "tracking-", "space-", "gap-", "grid-", "col-", "row-", "order-",
  "flex-", "items-", "justify-", "content-", "place-", "self-", "divide-", "aspect-", "overflow-",
  "p-", "px-", "py-", "pt-", "pr-", "pb-", "pl-", "ps-", "pe-",
  "m-", "mx-", "my-", "mt-", "mr-", "mb-", "ml-", "ms-", "me-", "-m-", "-mx-", "-my-", "-mt-", "-mr-", "-mb-", "-ml-",
  "w-", "h-", "min-", "max-", "size-", "top-", "right-", "bottom-", "left-", "inset-", "z-",
  "translate-", "rotate-", "scale-", "skew-", "origin-", "duration-", "delay-", "ease-", "animate-",
  "hover:", "focus:", "focus-visible:", "active:", "disabled:", "group-", "peer-",
  "sm:", "md:", "lg:", "xl:", "2xl:", "dark:", "motion-", "data-[", "aria-[", "first:", "last:", "before:", "after:",
]

/**
 * Whether a className looks like a utility (Tailwind-style) class. Used to
 * sort the picker's class chips so meaningful names lead.
 *
 * @param {string} c
 * @returns {boolean}
 */
function isUtilityClass(c) {
  if (UTILITY_KEYWORDS.has(c)) return true
  for (const p of UTILITY_PREFIXES) if (c.startsWith(p)) return true
  return false
}

/**
 * Partition a class list into semantic + utility buckets, returning both
 * the partitioned views and a combined `all` array with semantic classes
 * first (the order the picker UI renders).
 *
 * @param {string[]} list
 * @returns {{ all: string[]; semantic: string[]; utility: string[] }}
 */
function sortClassesSemanticFirst(list) {
  /** @type {string[]} */
  const semantic = []
  /** @type {string[]} */
  const utility = []
  for (const c of list) (isUtilityClass(c) ? utility : semantic).push(c)
  return { all: [...semantic, ...utility], semantic, utility }
}

/**
 * HTML-escape a string for safe interpolation into template literals.
 *
 * @param {unknown} s
 * @returns {string}
 */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => /** @type {Record<string, string>} */ ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c])
}

// Consumed via ESM imports from content/pin-overlay/index.js (bundled
// by scripts/build-content.mjs). The earlier globalThis attachment is
// retired now that the manifest no longer loads this file directly —
// the bundle inlines what it needs.
export {
  isNotateUI,
  isUtilityClass,
  sortClassesSemanticFirst,
  escapeHtml,
  UTILITY_KEYWORDS,
  UTILITY_PREFIXES,
}
