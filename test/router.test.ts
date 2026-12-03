// Router tests run on a stubbed window/location: createRouter reads the current
// path eagerly and subscribes to the platform events.
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { installDom, ShimElement } from "./dom-shim.ts"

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

// --- hash mode --------------------------------------------------------------

const hashRouter = (routes: Record<string, (context: { params: Record<string, string> }) => Node>) => {
  const listeners = new Map<string, Array<() => void>>()
  ;(globalThis as Record<string, unknown>).window = {
    addEventListener(type: string, listener: () => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener])
    },
    removeEventListener() {},
  }
  const location = { pathname: "/", hash: "#/users/7", search: "" }
  ;(globalThis as Record<string, unknown>).location = location
  const router = createRouter(routes as never, { mode: "hash" })
  const container = document.createElement("div") as unknown as ShimElement
  let renders = 0
  const original = container.replaceChildren.bind(container)
  ;(container as unknown as { replaceChildren: (...nodes: Array<never>) => void }).replaceChildren =
    (...nodes: Array<never>): void => {
      renders++
      original(...nodes)
    }
  router.mount(container as never)
  const change = (hash: string): void => {
    location.hash = hash
    for(const listener of listeners.get("hashchange") ?? []) {
      listener()
    }
  }
  return { router, container, change, renders: () => renders }
}

test("a plain fragment identifier is not a route", () => {
  // href="#details" is a normal in-page anchor. Treating it as a route replaced
  // the whole view with "no route matched".
  const { container, change, renders } = hashRouter({
    "/users/:id": (context) => ({ serialize: () => `user ${context.params.id}` }) as unknown as Node,
  })
  assert.equal(renders(), 1)

  change("#details")
  assert.equal(renders(), 1, "an in-page anchor must not re-route")
  assert.doesNotMatch(container.textContent ?? "", /no route matched/)
})

test("a query-only change does not rebuild the route", () => {
  const { change, renders } = hashRouter({
    "/page": () => ({ serialize: () => "page" }) as unknown as Node,
  })
  assert.equal(renders(), 1)
  change("#/page?tab=a")
  assert.equal(renders(), 2, "a different path renders once")
  change("#/page?tab=b")
  assert.equal(renders(), 2, "the same path with another query must not re-render")
})

test("the router path excludes the query string", () => {
  const { router, change } = hashRouter({
    "/page": () => ({ serialize: () => "page" }) as unknown as Node,
  })
  change("#/page?tab=a")
  assert.equal(router.path.peek(), "/page")
})

// --- link clicks ------------------------------------------------------------

test("a click on a route link is routed instead of reloaded", () => {
  // The router's contract says the path is "updated by link clicks", but it only
  // listened to popstate: clicking a link did a full page load.
  installDom()
  const listeners = new Map<string, Array<() => void>>()
  ;(globalThis as Record<string, unknown>).window = {
    addEventListener(type: string, listener: () => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener])
    },
    removeEventListener() {},
  }
  const location = { pathname: "/", hash: "", search: "", origin: "http://localhost" }
  ;(globalThis as Record<string, unknown>).location = location
  ;(globalThis as Record<string, unknown>).history = {
    pushState(_state: unknown, _title: string, to: string) {
      location.pathname = to
    },
  }

  const router = createRouter({
    "/users/:id": (context) => ({ serialize: () => `user ${context.params.id}` }) as unknown as Node,
  })
  const container = document.createElement("div")
  router.mount(container as never)

  const link = document.createElement("a")
  link.setAttribute("href", "/users/7")
  ;(link as unknown as { origin: string, href: string }).origin = "http://localhost"
  ;(link as unknown as { href: string }).href = "http://localhost/users/7"
  container.append(link as unknown as Node)

  let prevented = false
  const event = {
    target: link,
    button: 0,
    defaultPrevented: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault() {
      prevented = true
    },
  }
  ;(document as unknown as { dispatch: (type: string, event: unknown) => void }).dispatch("click", event)

  assert.ok(prevented, "the router must prevent the full page load")
  assert.equal(location.pathname, "/users/7")
  router.destroy()
})

test("a click on a non-route link keeps normal navigation", () => {
  installDom()
  ;(globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} }
  const location = { pathname: "/", hash: "", search: "", origin: "http://localhost" }
  ;(globalThis as Record<string, unknown>).location = location

  const router = createRouter({ "/known": () => document.createComment("known") as unknown as Node })
  const container = document.createElement("div")
  router.mount(container as never)

  const link = document.createElement("a")
  link.setAttribute("href", "/elsewhere")
  ;(link as unknown as { origin: string, href: string }).origin = "http://localhost"
  ;(link as unknown as { href: string }).href = "http://localhost/elsewhere"
  container.append(link as unknown as Node)

  let prevented = false
  ;(document as unknown as { dispatch: (type: string, event: unknown) => void }).dispatch("click", {
    target: link,
    button: 0,
    defaultPrevented: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault() {
      prevented = true
    },
  })

  assert.equal(prevented, false, "an unknown path must not be swallowed by the router")
  router.destroy()
})

test("mounting a second container tears the first one down", async () => {
  installDom()
  ;(globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} }
  const location = { pathname: "/a", hash: "", search: "", origin: "http://localhost" }
  ;(globalThis as Record<string, unknown>).location = location
  ;(globalThis as Record<string, unknown>).history = {
    pushState(_state: unknown, _title: string, to: string) {
      location.pathname = to
    },
  }
  const { tags } = await import("../src/tags.ts")
  const router = createRouter({
    "/a": () => tags.section({ id: "a" }, "A") as unknown as Node,
    "/b": () => tags.section({ id: "b" }, "B") as unknown as Node,
  })

  const first = document.createElement("div") as unknown as ShimElement
  router.mount(first as never)
  assert.equal((first.childNodes[0] as ShimElement).attributes.get("id"), "a")

  const second = document.createElement("div") as unknown as ShimElement
  router.mount(second as never)
  assert.equal(first.childNodes.length, 0, "the previous container must not keep a live view")
  assert.equal((second.childNodes[0] as ShimElement).attributes.get("id"), "a")
  router.destroy()
})

test("a mount after destroy renders the current URL", async () => {
  installDom()
  ;(globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} }
  const location = { pathname: "/a", hash: "", search: "", origin: "http://localhost" }
  ;(globalThis as Record<string, unknown>).location = location
  ;(globalThis as Record<string, unknown>).history = {
    pushState(_state: unknown, _title: string, to: string) {
      location.pathname = to
    },
  }
  const { tags } = await import("../src/tags.ts")
  const router = createRouter({
    "/a": () => tags.section({ id: "a" }, "A") as unknown as Node,
    "/b": () => tags.section({ id: "b" }, "B") as unknown as Node,
  })

  const container = document.createElement("div") as unknown as ShimElement
  router.mount(container as never)
  // destroy() keeps the DOM but must forget what it rendered.
  router.destroy()
  assert.equal(container.childNodes.length, 1, "destroy leaves the DOM to the caller")

  // The URL changed while the router was stopped.
  location.pathname = "/b"
  router.mount(container as never)
  assert.equal(
    (container.childNodes[0] as ShimElement).attributes.get("id"),
    "b",
    "a stale rendered path must not block the re-mount",
  )
  router.destroy()
})

test("the node a route already mounted is not re-inserted", () => {
  // renderCurrent() always called replaceChildren(view). A route that hands back
  // the element already in the container (a page adopting its pre-rendered
  // markup) was detached and re-inserted, losing focus and scroll position.
  installDom()
  ;(globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} }
  const location = { pathname: "/a", hash: "", search: "", origin: "http://localhost" }
  ;(globalThis as Record<string, unknown>).location = location
  ;(globalThis as Record<string, unknown>).history = {
    pushState(_state: unknown, _title: string, to: string) {
      location.pathname = to
    },
  }

  const container = document.createElement("div") as unknown as ShimElement
  const adopted = document.createElement("div")
  container.append(adopted as never)

  // Track re-insertions: appending an attached node is what loses focus.
  let insertions = 0
  const original = (container as unknown as { replaceChildren: (...nodes: Array<Node>) => void }).replaceChildren
  ;(container as unknown as { replaceChildren: (...nodes: Array<Node>) => void }).replaceChildren =
    (...nodes: Array<Node>): void => {
      insertions++
      original.apply(container, nodes)
    }

  const router = createRouter({
    "/a": () => container.childNodes[0] as unknown as Node,
  })
  router.mount(container as never)

  assert.equal(insertions, 0, "adopting the mounted node must not replace it")
  assert.equal(container.childNodes[0], adopted, "the adopted node is still the mounted one")
  router.destroy()
})
