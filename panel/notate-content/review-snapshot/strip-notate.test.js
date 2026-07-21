// @ts-check
import { describe, expect, it } from "vitest"
import { stripNotateFromSnapshot } from "./strip-notate.js"

/** A minimal serialized tree mirroring what rrweb produces for a page captured
 *  with the panel open: pushed <html>, the push <style> node, Notate UI hosts,
 *  and unrelated site content that must survive untouched. */
function fixture() {
  return [
    { type: 4, data: { href: "https://site.example/", width: 1440, height: 900 } },
    {
      type: 2,
      data: {
        node: {
          type: 0,
          id: 1,
          childNodes: [
            {
              type: 2, tagName: "html", id: 2,
              attributes: {
                lang: "en",
                style: "margin-right: 420px !important; transition: margin-right 300ms cubic-bezier(0.2, 0.8, 0.2, 1) !important",
              },
              childNodes: [
                {
                  type: 2, tagName: "head", id: 3, attributes: {},
                  childNodes: [
                    { type: 2, tagName: "style", id: 10, attributes: { id: "__notate_push_style__", _cssText: "html{margin-right:420px !important}body{overflow-x:clip !important}" }, childNodes: [] },
                    { type: 2, tagName: "style", id: 11, attributes: {}, childNodes: [{ type: 3, id: 12, textContent: ".site { color: red }", isStyle: true }] },
                  ],
                },
                {
                  type: 2, tagName: "body", id: 4,
                  // Semicolon inside url(data:…) — a naive split(";") corrupts this.
                  attributes: { style: "background-image: url(data:image/png;base64,AbC+/=); color: blue" },
                  childNodes: [
                    { type: 2, tagName: "div", id: 20, attributes: { "data-notate-ui": "edge-rail" }, childNodes: [] },
                    { type: 2, tagName: "iframe", id: 21, attributes: { "data-notate-ui": "sidepanel-frame", src: "chrome-extension://x/sidepanel/index.html" }, childNodes: [] },
                    { type: 2, tagName: "div", id: 22, attributes: { id: "notate-host" }, childNodes: [{ type: 2, tagName: "span", id: 23, attributes: {}, childNodes: [] }] },
                    { type: 2, tagName: "main", id: 24, attributes: { id: "content" }, childNodes: [] },
                  ],
                },
              ],
            },
          ],
        },
      },
    },
  ]
}

/** @param {any} node @param {(n: any) => boolean} pred @returns {any} */
function findEl(node, pred) {
  if (!node || typeof node !== "object") return null
  if (node.tagName && pred(node)) return node
  for (const c of node.childNodes || []) {
    const hit = findEl(c, pred)
    if (hit) return hit
  }
  return null
}

describe("stripNotateFromSnapshot", () => {
  it("strips the push margin/transition from <html> but keeps other attributes", () => {
    const events = fixture()
    const res = stripNotateFromSnapshot(events)
    const html = findEl(events[1].data.node, (n) => n.tagName === "html")
    expect(res.htmlStyleStripped).toBe(true)
    // Both push properties gone → style attribute removed entirely.
    expect(html.attributes.style).toBeUndefined()
    expect(html.attributes.lang).toBe("en")
  })

  it("drops the push <style> node and every [data-notate-ui]/#notate-host subtree", () => {
    const events = fixture()
    const res = stripNotateFromSnapshot(events)
    const root = events[1].data.node
    expect(findEl(root, (n) => n.attributes?.id === "__notate_push_style__")).toBeNull()
    expect(findEl(root, (n) => n.attributes && "data-notate-ui" in n.attributes)).toBeNull()
    expect(findEl(root, (n) => n.attributes?.id === "notate-host")).toBeNull()
    // rail + panel iframe + notate-host (subtree counts as one removal at its root)
    expect(res.removedNodes).toBe(4)
  })

  it("preserves site content, site styles, and url(data:…) values with semicolons", () => {
    const events = fixture()
    stripNotateFromSnapshot(events)
    const root = events[1].data.node
    expect(findEl(root, (n) => n.attributes?.id === "content")).not.toBeNull()
    const siteStyle = findEl(root, (n) => n.tagName === "style" && !n.attributes?.id)
    expect(siteStyle?.childNodes?.[0]?.textContent).toContain(".site")
    const body = findEl(root, (n) => n.tagName === "body")
    expect(body.attributes.style).toContain("url(data:image/png;base64,AbC+/=)")
    expect(body.attributes.style).toContain("color: blue")
  })

  it("keeps non-push declarations on <html> when the site has its own", () => {
    const events = fixture()
    const html = findEl(events[1].data.node, (n) => n.tagName === "html")
    html.attributes.style = "margin-right: 40px !important; scroll-behavior: smooth"
    stripNotateFromSnapshot(events)
    expect(html.attributes.style).toBe("scroll-behavior: smooth")
  })

  it("rewrites the Meta width to contentW when provided", () => {
    const events = fixture()
    stripNotateFromSnapshot(events, { contentW: 1020 })
    expect(events[0].data.width).toBe(1020)
    expect(events[0].data.height).toBe(900)
  })

  it("no-ops cleanly on a capture taken with no push and no Notate UI", () => {
    const events = fixture()
    const html = findEl(events[1].data.node, (n) => n.tagName === "html")
    delete html.attributes.style
    const body = findEl(events[1].data.node, (n) => n.tagName === "body")
    body.childNodes = body.childNodes.filter((/** @type {any} */ n) => n.attributes?.id === "content")
    const head = findEl(events[1].data.node, (n) => n.tagName === "head")
    head.childNodes = head.childNodes.filter((/** @type {any} */ n) => !n.attributes?.id)
    const res = stripNotateFromSnapshot(events)
    expect(res.removedNodes).toBe(0)
    expect(res.htmlStyleStripped).toBe(false)
    expect(findEl(events[1].data.node, (n) => n.attributes?.id === "content")).not.toBeNull()
  })
})
