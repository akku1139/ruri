// Router tests run on a stubbed window/location: createRouter reads the current
// path eagerly and subscribes to the platform events.
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { installDom } from "./dom-shim.ts"

interface StubLocation {
  pathname: string
  hash: string
  search: string
}

const stub = (): { location: StubLocation, listeners: Map<string, Array<() => void>> } => {
  const listeners = new Map<string, Array<() => void>>()
  const location: StubLocation = { pathname: "/", hash: "", search: "" }
  ;(globalThis as Record<string, unknown>).window = {
    addEventListener(type: string, listener: () => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener])
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.set(type, (listeners.get(type) ?? []).filter((entry) => entry !== listener))
    },
  }
  ;(globalThis as Record<string, unknown>).location = location
  return { location, listeners }
}

const serialize = (node: Node): string =>
  (node as { serialize?: () => string }).serialize?.() ?? "<element>"

before(() => {
  installDom()
  stub()
})

after(() => {
  delete (globalThis as Record<string, unknown>).window
  delete (globalThis as Record<string, unknown>).location
})

const { createRouter } = await import("../src/router.ts")

test("a static path is matched literally", () => {
  const router = createRouter({ "/v1.0": () => ({ serialize: () => "dot" }) as unknown as Node })
  assert.equal(serialize(router.resolve("/v1.0")), "dot")
  assert.equal(serialize(router.resolve("/v1x0")), "<element>", "'.' is a literal, not any character")
})

test("regex metacharacters in a static path are literal", () => {
  const router = createRouter({
    "/a+b": () => ({ serialize: () => "plus" }) as unknown as Node,
    "/c(d)": () => ({ serialize: () => "paren" }) as unknown as Node,
  })
  assert.equal(serialize(router.resolve("/a+b")), "plus")
  assert.equal(serialize(router.resolve("/aaab")), "<element>")
  assert.equal(serialize(router.resolve("/c(d)")), "paren")
  assert.equal(serialize(router.resolve("/cd")), "<element>")
})

test("route params still match and decode", () => {
  const router = createRouter({
    "/users/:id": (context) => ({ serialize: () => `id=${context.params.id}` }) as unknown as Node,
  })
  assert.equal(serialize(router.resolve("/users/7")), "id=7")
  assert.equal(serialize(router.resolve("/users/a%20b")), "id=a b")
  assert.equal(serialize(router.resolve("/users/7/posts")), "<element>")
})
