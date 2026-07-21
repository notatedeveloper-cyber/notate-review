// @ts-check
import { describe, it, expect } from "vitest"
import {
  escapeHtml,
  isNotateUI,
  isUtilityClass,
  sortClassesSemanticFirst,
} from "./utils.js"

describe("escapeHtml", () => {
  it("escapes the five HTML-significant characters", () => {
    expect(escapeHtml("a & b")).toBe("a &amp; b")
    expect(escapeHtml("<script>")).toBe("&lt;script&gt;")
    expect(escapeHtml('"quoted"')).toBe("&quot;quoted&quot;")
    expect(escapeHtml("it's")).toBe("it&#39;s")
  })

  it("passes through plain text unchanged", () => {
    expect(escapeHtml("hello world")).toBe("hello world")
    expect(escapeHtml("")).toBe("")
  })

  it("coerces non-strings via String()", () => {
    expect(escapeHtml(42)).toBe("42")
    expect(escapeHtml(null)).toBe("null")
    expect(escapeHtml(undefined)).toBe("undefined")
  })
})

describe("isUtilityClass", () => {
  it("recognizes utility keywords", () => {
    expect(isUtilityClass("flex")).toBe(true)
    expect(isUtilityClass("grid")).toBe(true)
    expect(isUtilityClass("hidden")).toBe(true)
  })

  it("recognizes utility prefixes", () => {
    expect(isUtilityClass("text-red-500")).toBe(true)
    expect(isUtilityClass("bg-white")).toBe(true)
    expect(isUtilityClass("hover:underline")).toBe(true)
    expect(isUtilityClass("md:flex")).toBe(true)
    expect(isUtilityClass("p-4")).toBe(true)
  })

  it("rejects semantic class names", () => {
    expect(isUtilityClass("Button")).toBe(false)
    expect(isUtilityClass("nav-link")).toBe(false)
    expect(isUtilityClass("primary-cta")).toBe(false)
  })
})

describe("sortClassesSemanticFirst", () => {
  it("partitions and orders semantic before utility", () => {
    const out = sortClassesSemanticFirst([
      "p-4", "Button", "flex", "primary-cta", "text-white",
    ])
    expect(out.semantic).toEqual(["Button", "primary-cta"])
    expect(out.utility).toEqual(["p-4", "flex", "text-white"])
    expect(out.all).toEqual(["Button", "primary-cta", "p-4", "flex", "text-white"])
  })

  it("handles empty input", () => {
    const out = sortClassesSemanticFirst([])
    expect(out).toEqual({ all: [], semantic: [], utility: [] })
  })
})

describe("isNotateUI", () => {
  it("returns false for null/undefined", () => {
    expect(isNotateUI(null)).toBe(false)
    expect(isNotateUI(undefined)).toBe(false)
  })

  it("returns true when the element is inside a [data-notate-ui] ancestor", () => {
    const fakeEl = /** @type {any} */ ({
      closest: (sel) => (sel === "[data-notate-ui]" ? {} : null),
    })
    expect(isNotateUI(fakeEl)).toBe(true)
  })

  it("returns false when the element is outside the overlay", () => {
    const fakeEl = /** @type {any} */ ({ closest: () => null })
    expect(isNotateUI(fakeEl)).toBe(false)
  })
})
