import assert from "node:assert/strict"
import { test } from "node:test"
import type { ShimElement, ShimText } from "./parse-html.ts"
import { firstElementChild, parseHtml } from "./parse-html.ts"
import { installDom, ShimElement as ElementShim, uninstallDom } from "./dom-shim.ts"
import { effect, Signal } from "../src/signal.ts"
import { tags } from "../src/tags.ts"
import { hydrate, unmount } from "../src/render.ts"
import { each } from "../src/each.ts"
import type { Child } from "../src/types.ts"
import { Fragment, jsx } from "../src/jsx-runtime.ts"
import { renderToString } from "../src/server/renderToString.ts"

const fillContainer = (container: HTMLElement, html: string): ShimElement => {
  const tree = parseHtml(html)
  for(const child of tree.childNodes) {
    container.append(child as unknown as Node)
  }
  return firstElementChild(tree)
}

const CounterApp = (count: Signal<number>): HTMLElement =>
  tags.div({ id: "app", class: "box" },
    tags.p({}, "count: ", count),
    tags.button({ onclick: (): void => {
      count.value++
    } }, "+1"),
  )

const SVG_NAMESPACE = "http://www.w3.org/2000/svg"

const renderServerSide = (component: () => Node): string => {
  uninstallDom()
  return renderToString(component())
}

test("hydrate adopts the server-rendered DOM and binds it", () => {
  const count = new Signal(5)
  const ssrHtml = renderServerSide(() => CounterApp(count))

  installDom()
  const container = document.createElement("div")
  const serverRoot = fillContainer(container, ssrHtml)

  hydrate(container, (): HTMLElement => CounterApp(count))

  assert.equal(container.childNodes[0], serverRoot, "the SSR root must be adopted, not replaced")

  count.value = 7
  const paragraph = serverRoot.childNodes.find((node) => node instanceof ElementShim && node.tagName === "P") as ShimElement
  const texts = paragraph.childNodes.filter((node) => node instanceof ElementShim ? false : node.nodeType === 3) as Array<ShimText>
  assert.equal(texts[0]?.data, "count: ")
  assert.equal(texts[1]?.data, "7")

  const button = serverRoot.childNodes.find((node) => node instanceof ElementShim && node.tagName === "BUTTON") as ShimElement
  button.dispatch("click")
  assert.equal(count.peek(), 8)
  assert.equal(texts[1].data, "8")

  unmount(container)
  count.value = 9
  assert.equal(texts[1].data, "8")
})

test("hydrate falls back to a fresh render on mismatch", () => {
  const ssrHtml = renderServerSide((): HTMLElement => tags.div({ id: "app" }, tags.p({}, "server")))

  installDom()
  const container = document.createElement("div")
  fillContainer(container, ssrHtml)

  hydrate(container, (): HTMLElement => tags.div({ id: "app" }, tags.p({}, "client"), tags.span({}, "extra")))

  assert.match(container.textContent, /client/)
})

test("hydrate renders fresh into an empty container", () => {
  installDom()
  const container = document.createElement("div")
  let rendered = false
  hydrate(container, (): HTMLElement => {
    rendered = true
    return tags.p({}, "fresh")
  })
  assert.ok(rendered)
  assert.match(container.textContent, /fresh/)
})

test("hydrate handles reactive attributes on adopted elements", () => {
  const id = new Signal("before")

  uninstallDom()
  const ssrHtml = renderToString(((): HTMLElement => tags.p({ id }, "body"))())

  installDom()
  const container = document.createElement("div")
  const serverRoot = fillContainer(container, ssrHtml)
  assert.equal(serverRoot.attributes.get("id"), "before")

  hydrate(container, (): HTMLElement => tags.p({ id }, "body"))
  id.value = "after"

  assert.equal(serverRoot.attributes.get("id"), "after")
})

test("effects created during hydration run after hydration finished", () => {
  const ssrHtml = renderServerSide((): HTMLElement => tags.div({ id: "wrap" }, tags.span({}, "x")))

  installDom()
  const container = document.createElement("div")
  fillContainer(container, ssrHtml)

  let effectRan = false
  hydrate(container, (): HTMLElement => {
    effect(() => {
      effectRan = true
    })
    return tags.div({ id: "wrap" }, tags.span({}, "x"))
  })

  assert.ok(effectRan, "deferred effects must run once hydration finished")
})

test("hydrate rejects a root whose tag name differs from the blueprint", () => {
  // SSR rendered <div>; the client blueprint asks for <main>. The children match,
  // so a tag-blind root check would adopt the <div> and bind to the wrong node.
  const ssrHtml = renderServerSide((): HTMLElement => tags.div({ id: "app" }, tags.span({}, "hello")))

  installDom()
  const container = document.createElement("div")
  fillContainer(container, ssrHtml)

  hydrate(container, (): HTMLElement => tags.main({ id: "app" }, tags.span({}, "hello")))

  const root = container.childNodes[0] as unknown as ShimElement
  assert.equal(root.tagName, "MAIN", "the mismatched root must be replaced by a client render")
})

test("hydrate adopts svg roots in the SVG namespace", () => {
  const ssrHtml = renderServerSide((): SVGElement => tags.svg({ xmlns: SVG_NAMESPACE }, tags.circle({ r: 4 })))

  installDom()
  const container = document.createElement("div")
  const serverRoot = fillContainer(container, ssrHtml)

  hydrate(container, (): SVGElement => tags.svg({ xmlns: SVG_NAMESPACE }, tags.circle({ r: 4 })))
  assert.equal(container.childNodes[0], serverRoot, "the svg root must be adopted, not re-rendered")
  assert.equal(serverRoot.namespaceURI, SVG_NAMESPACE)
})

test("hydrate rejects a root rendered in a different namespace", () => {
  // Same tag name, different namespace: only the text child matches, so the root
  // namespace check is the single thing that can reject this tree.
  installDom()
  const tree = parseHtml(`<svg>hi</svg>`)
  const container = document.createElement("div")
  for(const child of tree.childNodes) container.append(child as unknown as Node)
  const serverRoot = firstElementChild(tree)
  assert.equal(serverRoot.namespaceURI, SVG_NAMESPACE, "parse-html marks svg")

  // Pretend the server serialized the same markup as an HTML (non-namespaced) node.
  serverRoot.namespaceURI = null

  hydrate(container, (): SVGElement => tags.svg({ xmlns: SVG_NAMESPACE }, "hi"))
  assert.notEqual(container.childNodes[0], serverRoot, "an html root must not be adopted as svg")
})

test("hydrate adopts adjacent static text of the same element", () => {
  // The browser merges "hello" + " " + "world" into one Text node, so a
  // per-string comparison can never match.
  const ssrHtml = renderServerSide((): HTMLElement => tags.p({ id: "p" }, "hello", " ", "world"))

  installDom()
  const container = document.createElement("div")
  const serverRoot = fillContainer(container, ssrHtml)
  assert.equal(serverRoot.childNodes.length, 1, "the patch tree must hold one merged text node")
  assert.equal(serverRoot.textContent, "hello world")

  hydrate(container, (): HTMLElement => tags.p({ id: "p" }, "hello", " ", "world"))

  assert.equal(container.childNodes[0], serverRoot, "the SSR paragraph must be adopted")
  assert.equal(container.textContent, "hello world")
})

test("hydrate adopts a reactive slot placed next to static text", () => {
  const count = new Signal(3)
  const ssrHtml = renderServerSide((): HTMLElement => tags.p({}, "a", "b", count, "c", "d"))

  installDom()
  const container = document.createElement("div")
  const serverRoot = fillContainer(container, ssrHtml)

  hydrate(container, (): HTMLElement => tags.p({}, "a", "b", count, "c", "d"))
  assert.equal(container.childNodes[0], serverRoot, "the SSR paragraph must be adopted")
  assert.equal(container.textContent, "ab3cd")

  count.value = 4
  assert.equal(container.textContent, "ab4cd")
})

test("hydrate adopts whitespace-only text rendered by the component", () => {
  // p({}, " ") is real output: the node exists in the blueprint and must be
  // matched, not skipped as if it were template whitespace.
  const ssrHtml = renderServerSide((): HTMLElement => tags.p({ id: "p" }, " "))

  installDom()
  const container = document.createElement("div")
  const serverRoot = fillContainer(container, ssrHtml)
  assert.equal(serverRoot.childNodes.length, 1, "the SSR paragraph holds one space text node")

  hydrate(container, (): HTMLElement => tags.p({ id: "p" }, " "))

  assert.equal(container.childNodes[0], serverRoot, "the SSR paragraph must be adopted")
  assert.equal(container.textContent, " ")
})

test("hydrate adopts a container with surrounding template whitespace", () => {
  // Whitespace the *container* holds outside the component is not part of the
  // blueprint: the browser keeps it around a mount point.
  uninstallDom()
  const ssrHtml = renderToString(tags.div({}, tags.p({}, "x")))
  installDom()
  const container = document.createElement("div")
  container.append(document.createTextNode("\n  "))
  fillContainer(container, ssrHtml)
  container.append(document.createTextNode("\n"))
  const serverRoot = container.childNodes[1] as unknown as ShimElement

  hydrate(container, (): HTMLElement => tags.div({}, tags.p({}, "x")))
  assert.equal(container.childNodes[1], serverRoot, "surrounding whitespace must not block adoption")
  assert.equal(container.childNodes.length, 3, "surrounding whitespace must be preserved")
})

test("hydrate adopts an innerHTML child", () => {
  // innerHTML is opaque markup in the blueprint: it is matched by re-parsing
  // the expected string, not by binding into nodes the blueprint never saw.
  const ssrHtml = renderServerSide((): HTMLElement => tags.div({ id: "raw", innerHTML: "<span class=\"x\">hi</span>tail" }))

  installDom()
  const container = document.createElement("div")
  const serverRoot = fillContainer(container, ssrHtml)
  assert.equal(serverRoot.childNodes.length, 2, "SSR markup produced two children")

  hydrate(container, (): HTMLElement => tags.div({ id: "raw", innerHTML: "<span class=\"x\">hi</span>tail" }))

  assert.equal(container.childNodes[0], serverRoot, "the SSR div must be adopted")
  assert.equal(serverRoot.textContent, "hitail")
})

test("hydrate rejects an innerHTML child that renders different markup", () => {
  const ssrHtml = renderServerSide((): HTMLElement => tags.div({ id: "raw", innerHTML: "<span>server</span>" }))

  installDom()
  const container = document.createElement("div")
  const serverRoot = fillContainer(container, ssrHtml)

  hydrate(container, (): HTMLElement => tags.div({ id: "raw", innerHTML: "<span>client</span>" }))
  assert.notEqual(container.childNodes[0], serverRoot, "different innerHTML must not be adopted")
  assert.equal(container.textContent, "client")
})

test("hydrate adopts a table whose tbody the parser implies", () => {
  // SSR used to emit <table><tr>, the browser builds <table><tbody><tr>, and the
  // mismatch forced a full client render of every table.
  const ssrHtml = renderServerSide((): HTMLElement => tags.table({}, tags.tr({}, tags.td({}, "a"))))
  assert.match(ssrHtml, /<tbody>/, "the server markup must match what the browser builds")

  installDom()
  const container = document.createElement("div")
  const serverRoot = fillContainer(container, ssrHtml)
  assert.equal((serverRoot.childNodes[0] as unknown as ShimElement).tagName, "TBODY")

  hydrate(container, (): HTMLElement => tags.table({}, tags.tr({}, tags.td({}, "a"))))
  assert.equal(container.childNodes[0], serverRoot, "the SSR table must be adopted")
})

test("hydrate reconciles a root-level list", () => {
  // A root each() adopts its rows but has no element to hang the anchor on; the
  // generic fragment branch left it without a reconciliation subscription, so the
  // list never updated again.
  const items = new Signal<readonly string[]>(["a", "b"])
  const app = (): Node => each(items, (item: string) => tags.li({}, item) as never)
  const ssrHtml = renderServerSide(app)

  installDom()
  const container = document.createElement("div")
  fillContainer(container, ssrHtml)

  hydrate(container, app)

  const rows = () => [...container.childNodes]
      .filter((node) => (node as unknown as ShimElement).tagName === "LI")
      .map((node) => node.textContent)
  assert.deepEqual(rows(), ["a", "b"])

  items.value = ["a", "b", "c"]
  assert.deepEqual(rows(), ["a", "b", "c"], "the hydrated list must keep reconciling")
})

test("hydrate adopts an each() list whose rows span several nodes", () => {
  // A row can render a fragment (`dt` + `dd`). The serialized markup flattens
  // that, so hydration used to compare the flat node count with the item count and
  // reject the whole list - falling back to a full client render.
  interface Row { id: number, term: string, definition: string }
  const items = new Signal<readonly Row[]>([
    { id: 1, term: "a", definition: "b" },
    { id: 2, term: "c", definition: "d" },
  ])
  const app = (): HTMLElement => tags.div({ id: "app" },
    each(items, (row: Row) => jsx(Fragment, { children: [tags.dt({}, row.term), tags.dd({}, row.definition)] }) as never, {
      key: (row: Row) => row.id,
    }))
  const ssrHtml = renderServerSide(app)

  installDom()
  const container = document.createElement("div")
  const root = fillContainer(container, ssrHtml)
  hydrate(container, app)

  assert.equal(container.childNodes[0], root, "the SSR root must be adopted")
  const texts = root.childNodes.map((node) => node.textContent).filter((text) => text !== "")
  assert.equal(texts.join(""), "abcd")
})

test("hydrate partitions rows the way the browser parses them", () => {
  // The node count of a row must come from what its markup *serializes* to: a
  // nested fragment collapses into its children, an empty one contributes
  // nothing. Counting logical children mis-partitions the adopted DOM, so
  // hydration fell back to a full client render.
  interface Row { id: number, term: string, definition: string }
  const items = new Signal<readonly Row[]>([
    { id: 1, term: "a", definition: "b" },
    { id: 2, term: "c", definition: "d" },
  ])
  const structures: Array<[string, (row: Row) => Child]> = [
    ["a plain element", (row) => tags.li({}, row.term)],
    ["a flat fragment", (row) => jsx(Fragment, { children: [tags.dt({}, row.term), tags.dd({}, row.definition)] }) as never],
    ["a nested fragment", (row) => jsx(Fragment, { children: [jsx(Fragment, { children: [tags.dt({}, row.term), tags.dd({}, row.definition)] })] }) as never],
    ["an empty fragment first", (row) => jsx(Fragment, {
      children: [jsx(Fragment, { children: [] }), tags.dt({}, row.term), tags.dd({}, row.definition)],
    }) as never],
  ]

  for(const [name, render] of structures) {
    const app = (): HTMLElement => tags.div({ id: "app" },
      each(items, (row: Row) => render(row), { key: (row: Row) => row.id }))
    const ssrHtml = renderServerSide(app)

    installDom()
    const container = document.createElement("div")
    const root = fillContainer(container, ssrHtml)
    hydrate(container, app)

    assert.equal(container.childNodes[0], root, `${name}: the SSR root must be adopted`)
    // The adopted DOM must equal the markup the server rendered.
    const text = root.childNodes.map((node) => node.textContent).join("")
    assert.equal(text, parseHtml(ssrHtml).childNodes[0]!.textContent, `${name}: the adopted DOM matches the SSR markup`)
  }
})

test("a component that throws does not leave an empty page", () => {
  // The fallback used to unmount the container *before* re-running the component:
  // when the component itself is broken (not the DOM), the user was left with
  // nothing on screen and the error only in the console.
  installDom()
  const container = document.createElement("div")
  container.append(tags.p({}, "server content") as unknown as Node)

  const originalError = console.error
  console.error = () => {}
  try {
    hydrate(container, (): HTMLElement => {
      throw new Error("component boom")
    })
  } finally {
    console.error = originalError
  }

  assert.equal(container.textContent, "server content", "the server-rendered page must stay on screen")
})
