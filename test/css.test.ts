import assert from "node:assert/strict"
import { test } from "node:test"
import { installDom, ShimElement, uninstallDom } from "./dom-shim.ts"
// Importing the server entry installs the per-render frame store, exactly as a
// real server does; css.ts itself stays free of node: builtins.
import "../src/server/styleFrames.ts"
import { collectStyles, css } from "../src/css.ts"
import * as cssModule from "../src/css.ts"

/** Clears the server registry (absent on the parent tree: process-wide then). */
const resetStyles = (): void => {
  (cssModule as { resetStyles?: () => void }).resetStyles?.()
}

/**
 * Runs `fn` inside a style frame.
 *
 * Reached through the module namespace: the file has to load on the parent tree,
 * where `withStyleFrame` does not exist, so the assertions below are what prove
 * the fix. Without the frame the registry is process-wide - exactly the broken
 * behaviour these tests describe.
 */
const withStyleFrame = <T>(fn: () => T | Promise<T>): T | Promise<T> => {
  const frame = (cssModule as { withStyleFrame?: <U>(fn2: () => U | Promise<U>) => U | Promise<U> }).withStyleFrame
  return frame === undefined ? fn() : frame(fn)
}

test("server mode collects rules for serialization", () => {
  let styles = ""
  const card = withStyleFrame(() => {
    const className = css({ backgroundColor: "#111111", padding: "16px" })
    styles = collectStyles()
    return className
  }) as string

  assert.match(card, /^ruri-/)
  assert.match(styles, new RegExp(`\\.${card}\\{background-color: #111111; padding: 16px\\}`))
})

test("class names are deterministic per style", () => {
  uninstallDom()
  const first = css({ color: "red" })
  const second = css({ color: "red" })
  const third = css({ color: "blue" })

  assert.equal(first, second)
  assert.notEqual(first, third)
})

test("media queries wrap the rule", () => {
  uninstallDom()
  const responsive = css({ fontSize: "32px" }, { media: "(min-width: 600px)" })
  assert.match(collectStyles(), new RegExp(`@media \\(min-width: 600px\\)\\{\\.${responsive}\\{`))
})

test("client mode injects rules into a style element once", () => {
  installDom()

  const first = css({ color: "green" })
  const second = css({ color: "green" })
  assert.equal(first, second)

  const styleElements = ([...document.head.childNodes] as unknown as Array<ShimElement>).filter((node) =>
      node instanceof ShimElement && node.tagName === "STYLE")
  assert.equal(styleElements.length, 1)

  const rules = styleElements[0]!.childNodes.map((node) => node.textContent)
  assert.equal(rules.filter((rule) => rule?.includes(`.${first}`)).length, 1)
})

test("a style frame does not leak into the next render", () => {
  // The registry used to be process-wide, so request N inherited every rule
  // request 1..N-1 produced. Start from a clean slate: earlier tests in this file
  // may have defined client-mode rules.
  uninstallDom()
  resetStyles()
  let first = ""
  withStyleFrame(() => {
    css({ color: "red" })
    first = collectStyles()
  })
  assert.match(first, /color: red/)

  let second = ""
  withStyleFrame(() => {
    css({ color: "blue" })
    second = collectStyles()
  })
  assert.doesNotMatch(second, /color: red/, "the previous render's rules must be gone")
  assert.match(second, /color: blue/)

  assert.equal(collectStyles(), "", "and the shared registry stays empty")
})

test("a throw inside the frame still restores the registry", () => {
  uninstallDom()
  resetStyles()
  assert.throws(() => withStyleFrame(() => {
    css({ color: "red" })
    throw new Error("render failed")
  }), /render failed/)
  assert.equal(collectStyles(), "")
})

test("a class created during hydration is injected into the document", async () => {
  // A client-only class (branch on a browser-only value) used to get a class
  // name with no rule anywhere: the registry was written but nothing was
  // injected, because css() skipped the DOM while hydrating.
  installDom()
  const { hydrate } = await import("../src/render.ts")
  const { tags } = await import("../src/tags.ts")
  const { parseHtml } = await import("./parse-html.ts")

  const style = document.createElement("style")
  style.setAttribute("data-ruri", "styles")
  document.head.append(style)

  const container = document.createElement("div")
  for(const child of parseHtml("<div>server</div>").childNodes) {
    container.append(child as unknown as Node)
  }

  const clientOnly = css({ color: "rebeccapurple" })
  hydrate(container, () => tags.div({ class: clientOnly }, "server"))

  const rules = ([...style.childNodes] as unknown as Array<ShimElement>).map((node) => node.textContent ?? "")
  assert.equal(rules.filter((rule) => rule.includes(`.${clientOnly}`)).length, 1, "the rule must exist")
})

test("an async style frame stays active until it settles", async () => {
  uninstallDom()
  resetStyles()
  let styles = ""
  await withStyleFrame(async () => {
    await Promise.resolve()
    css({ color: "teal" })
    styles = collectStyles()
  })
  assert.match(styles, /color: teal/)
  assert.equal(collectStyles(), "", "the frame is restored afterwards")
})
