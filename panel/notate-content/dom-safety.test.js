// @ts-check
//
// §9.7: source-level guard that untrusted comment bodies never reach
// innerHTML / insertAdjacentHTML / document.write. The overlay reads
// comment text from message payloads and storage — both are
// attacker-controllable (a malicious page comment body, a Supabase
// row written by a co-workspace member). A regression that renders
// any of those via innerHTML would create panel-scope XSS.
//
// We can't run JSDOM here (the root vitest config is environment:
// node and jsdom is not installed); the static check is sufficient
// for the contract.

import { describe, it, expect } from "vitest"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const here = dirname(fileURLToPath(import.meta.url))

const TARGETS = [
  "sidepanel-frame.js",
  "pin-overlay.js",
]

/** Read content/<file> and return its source. */
function read(file) {
  return readFileSync(join(here, file), "utf8")
}

describe("content-script DOM safety (B-07 / B-19 contract)", () => {
  for (const target of TARGETS) {
    it(`${target} does not interpolate a comment / message field into innerHTML`, () => {
      const src = read(target)
      // Forbidden shapes: any innerHTML / insertAdjacentHTML / write
      // assignment whose RHS references a runtime-comment-shaped
      // identifier ("text", "body", "title", "comment", "msg.").
      // Static SVG icon templates (toolbarIconSvg, _ICON_) are fine.
      const lines = src.split("\n")
      const offenders = []
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        if (!/\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(|document\.write\s*\(/.test(line)) continue
        if (/comment|msg\.|\.text\b|\.body\b|user|message/i.test(line)) {
          offenders.push(`${target}:${i + 1}: ${line.trim()}`)
        }
      }
      expect(offenders).toEqual([])
    })
  }
})
