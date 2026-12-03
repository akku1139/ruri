// Subscription ownership: a signal binding must be released together with the
// nodes it writes to, even when those nodes do not live under the unmounted
// container's own tree.
import assert from "node:assert/strict"
import { test } from "node:test"
import { installDom, ShimElement, ShimText } from "./dom-shim.ts"
import { portal } from "../src/portal.ts"
import { render, unmount } from "../src/render.ts"
import { jsx, Fragment } from "../src/jsx-runtime.ts"
import { Signal } from "../src/signal.ts"
import { tags } from "../src/tags.ts"

installDom()

test("a signal inside a fragment is unsubscribed by unmount", () => {
  // The binding used to be registered on the (parent) fragment, which unmount()
  // never walks: the subscription and the detached text node stayed alive.
  const value = new Signal("hello")
  const container = document.createElement("div")
  render(container, jsx(Fragment, { children: value }) as unknown as Node)

  const text = container.childNodes[0] as unknown as ShimText
  assert.equal(text.data, "hello")

  unmount(container)
  value.value = "after unmount"
  assert.equal(text.data, "hello", "the binding must be released")
})

test("a signal inside an element is unsubscribed by unmount", () => {
  const value = new Signal("hello")
  const container = document.createElement("div")
  render(container, tags.p({}, value))

  const paragraph = container.childNodes[0] as unknown as ShimElement
  const text = paragraph.childNodes[0] as unknown as ShimText
  unmount(container)
  value.value = "after unmount"
  assert.equal(text.data, "hello")
})

test("portal unsubscribes the content it moved elsewhere", () => {
  // The teleported nodes are not under the page container, so removing them is
  // not enough - their own cleanups have to run.
  const value = new Signal("portal")
  const host = document.createElement("div")
  const page = document.createElement("div")
  render(page, tags.section({}, portal(host as unknown as Element, tags.p({}, value))))

  const paragraph = host.childNodes[0] as unknown as ShimElement
  const text = paragraph.childNodes[0] as unknown as ShimText
  assert.equal(text.data, "portal")

  unmount(page)
  value.value = "after unmount"
  assert.equal(text.data, "portal", "the portal content must be released")
  assert.equal(host.childNodes.length, 0, "and removed from its target")
})

test("portal leaves no anchor cleanup behind when unmounted twice", () => {
  const value = new Signal("x")
  const host = document.createElement("div")
  const page = document.createElement("div")
  render(page, tags.section({}, portal(host as unknown as Element, tags.p({}, value))))
  unmount(page)
  unmount(page)
  value.value = "y"
  assert.equal(host.childNodes.length, 0)
})
