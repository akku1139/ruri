import assert from "node:assert/strict"
import { test } from "node:test"
import { Signal, derived } from "../src/signal.ts"
import { tags } from "../src/tags.ts"
import { Fragment, jsx } from "../src/jsx-runtime.ts"
import { renderToString } from "../src/server/renderToString.ts"
import { ServerRaw } from "../src/server/element.ts"
import { portal } from "../src/portal.ts"
import { each } from "../src/each.ts"

test("serializes a basic tree", () => {
  const html = renderToString(
    tags.div({ id: "app", class: "box" }, "hello ", tags.span({}, "world")),
  )
  assert.equal(html, `<div id="app" class="box">hello <span>world</span></div>`)
})

test("escapes text and attribute values", () => {
  const html = renderToString(tags.p({ title: `say "hi"` }, `<b> & '</b>`))
  assert.equal(html, `<p title="say &quot;hi&quot;">&lt;b&gt; &amp; &#039;&lt;/b&gt;</p>`)
})

test("void elements have no closing tag", () => {
  assert.equal(renderToString(tags.br()), "<br>")
  assert.equal(renderToString(tags.input({ type: "text", placeholder: "name" })), `<input type="text" placeholder="name">`)
})

test("raw text elements are not escaped", () => {
  const html = renderToString(tags.style({}, ".a > .b { color: red }"))
  assert.equal(html, "<style>.a > .b { color: red }</style>")
})

test("boolean attributes follow the HTML boolean attribute syntax", () => {
  const html = renderToString(tags.input({ disabled: true, autofocus: false }))
  assert.equal(html, "<input disabled>")
})

test("false and null attributes are omitted", () => {
  const html = renderToString(tags.div({ hidden: false, inert: null }))
  assert.equal(html, "<div></div>")
})

test("class arrays and style objects are serialized", () => {
  const html = renderToString(
    tags.div({ class: ["a", "b"], style: { color: "red", backgroundColor: "blue", "--x": "1" } }),
  )
  assert.equal(html, `<div class="a b" style="color: red; background-color: blue; --x: 1"></div>`)
})

test("signals render their current value with a hydration marker", () => {
  const count = new Signal(7)
  const html = renderToString(tags.span({}, count))
  assert.equal(html, "<span><!--ruri-->7</span>")
})

test("event handlers are ignored on the server", () => {
  const html = renderToString(tags.button({ onclick: (): void => {} }, "go"))
  assert.equal(html, "<button>go</button>")
})

test("SVG elements serialize as inline SVG", () => {
  const html = renderToString(
    tags.svg({ viewBox: "0 0 24 24" }, tags.path({ d: "M0 0 L10 10", fill: "none" })),
  )
  assert.equal(html, `<svg viewBox="0 0 24 24"><path d="M0 0 L10 10" fill="none"></path></svg>`)
})

test("nested components compose", () => {
  const Button = (label: string): HTMLElement => tags.button({ class: "btn" }, label)
  const App = (): HTMLElement =>
    tags.main({}, tags.h1({}, "Title"), Button("Click"))
  assert.equal(renderToString(App()), `<main><h1>Title</h1><button class="btn">Click</button></main>`)
})

test("derived values work during SSR", () => {
  const items = new Signal(["a", "b"])
  const total = derived(() => items.value.length)
  const html = renderToString(tags.p({}, `${total.value} items`))
  assert.equal(html, "<p>2 items</p>")
})

test("jsx runtime builds trees from props objects", () => {
  const html = renderToString(
    jsx("ul", { children: [jsx("li", { children: "one" }), jsx("li", { children: "two" })] }),
  )
  assert.equal(html, "<ul><li>one</li><li>two</li></ul>")
})

test("jsx Fragment serializes without a wrapper element", () => {
  const html = renderToString(
    jsx(Fragment, { children: [jsx("b", { children: "bold" }), " tail"] }),
  )
  assert.equal(html, "<b>bold</b> tail")
})

test("renderToStream yields the same output as renderToString", async () => {
  const { renderToStream } = await import("../src/server/renderToString.ts")
  const tree = tags.ul({ class: "list" },
    tags.li({}, "one"),
    tags.li({ class: ["a", "b"] }, "two", tags.br()),
  )

  const stream = renderToStream(tree)
  const decoder = new TextDecoder()
  let streamed = ""
  const reader = stream.getReader()
  for(;;) {
    const { done, value } = await reader.read()
    if(done) break
    streamed += decoder.decode(value)
  }

  assert.equal(streamed, renderToString(tree))
})

test("renderToStream emits the opening tag before the children", async () => {
  const { renderToStream } = await import("../src/server/renderToString.ts")
  const tree = tags.div({}, tags.span({}, "inner"))

  const chunks: Array<string> = []
  const decoder = new TextDecoder()
  const reader = renderToStream(tree).getReader()
  for(;;) {
    const { done, value } = await reader.read()
    if(done) break
    chunks.push(decoder.decode(value))
  }

  assert.equal(chunks[0], "<div>")
  assert.deepEqual(chunks.slice(-1), ["</div>"])
})

test("each serializes a keyed list without client effects", async () => {
  const { each } = await import("../src/each.ts")
  const items = new Signal<readonly { id: number; text: string }[]>([
    { id: 1, text: "a" },
    { id: 2, text: "b" },
    { id: 3, text: "c" },
  ])
  const html = renderToString(
    tags.ul({}, each(items, (item) => tags.li({}, item.text), { key: (item) => item.id })),
  )
  assert.match(html, /<ul>/)
  assert.match(html, /<li>a<\/li>/)
  assert.match(html, /<li>b<\/li>/)
  assert.match(html, /<li>c<\/li>/)
  assert.match(html, /<\/ul>/)
})

test("textarea value is serialized as child text", () => {
  // <textarea> has no value content attribute; its initial value is its text.
  assert.equal(renderToString(tags.textarea({ value: "hello" })), "<textarea>hello</textarea>")
  assert.equal(renderToString(tags.textarea({ value: 0 })), "<textarea>0</textarea>")
})

test("textarea value signal renders its initial text", () => {
  const value = new Signal("typed")
  assert.equal(renderToString(tags.textarea({ value })), "<textarea>typed</textarea>")
})

test("textarea value omits an empty value instead of writing \"null\"", () => {
  assert.equal(renderToString(tags.textarea({ value: new Signal<string | null>(null) })), "<textarea></textarea>")
})

test("a signal directly inside a Fragment serializes its initial text", () => {
  // A fragment has no element to own a reactive slot; SSR used to throw
  // `ensureSignalChildren is not a function` for this shape.
  const count = new Signal(1)
  assert.equal(
    renderToString(jsx(Fragment, { children: count }) as unknown as Node),
    "1",
  )
  assert.equal(
    renderToString(tags.div({}, jsx(Fragment, { children: ["a", count, "b"] }) as unknown as Node)),
    "<div>a1b</div>",
  )
})

test("portal content with a signal serializes on the server", () => {
  const count = new Signal(2)
  assert.equal(
    renderToString(tags.div({}, portal("#modals", count) as unknown as Node)),
    "<div>2</div>",
  )
})

// --- attribute & comment injection -----------------------------------------

test("an attribute name cannot smuggle in further attributes", () => {
  // `data-x onmouseover` would serialize as two attributes, the second a real
  // event handler.
  assert.throws(
    () => tags.div({ "data-x onmouseover": "alert(1)" } as never),
    /invalid attribute name/,
  )
})

test("valid framework attribute names still work", () => {
  const html = renderToString(tags.div({
    "data-state": "open",
    "aria-expanded": "true",
    "data-nested-key": "1",
    "xlink:href": "#a",
  } as never))
  assert.equal(html, `<div data-state="open" aria-expanded="true" data-nested-key="1" xlink:href="#a"></div>`)
})

test("serialization refuses an invalid attribute name", async () => {
  // Defence in depth: the element could be built by something other than the tag
  // factory (direct ServerElement use), so the sink validates as well.
  const { ServerElement } = await import("../src/server/index.ts")
  const element = new ServerElement("div")
  element.setAttribute("ok", "1")
  element.setAttribute("bad onmouseover", "alert(1)")
  assert.equal(element.serialize(), `<div ok="1"></div>`)
})

test("comment data cannot close the comment", async () => {
  const { ServerComment } = await import("../src/server/index.ts")
  const html = new ServerComment("a --> <script>alert(1)</script>").serialize()
  assert.doesNotMatch(html.slice(4, -3), /-->/)
  assert.equal(html, `<!--a - -> <script>alert(1)</script>-->`)
})

test("a bare tr under table is serialized inside an implied tbody", () => {
  // The HTML parser inserts <tbody>; emitting it keeps the markup identical to
  // the tree the browser builds, so hydration can adopt it.
  assert.equal(
    renderToString(tags.table({}, tags.tr({}, tags.td({}, "a")))),
    "<table><tbody><tr><td>a</td></tr></tbody></table>",
  )
  assert.equal(
    renderToString(tags.table({}, tags.tr({}, tags.td({}, "a")), tags.tr({}, tags.td({}, "b")))),
    "<table><tbody><tr><td>a</td></tr><tr><td>b</td></tr></tbody></table>",
    "consecutive rows share one section",
  )
  assert.equal(
    renderToString(tags.table({}, tags.tbody({}, tags.tr({}, tags.td({}, "a"))))),
    "<table><tbody><tr><td>a</td></tr></tbody></table>",
    "an explicit section is not doubled",
  )
})

test("a string row is text, not markup", () => {
  // The client renders a string row with createTextNode; SSR emitted it verbatim
  // as ServerRaw, so user data in a list item became live HTML.
  const payload = "<img src=x onerror=alert(1)>"
  const html = renderToString(tags.ul({}, each(new Signal<readonly string[]>([payload]), (item: string) => item as never)))
  assert.doesNotMatch(html, /<img/, "a string row must be escaped")
  assert.match(html, /&lt;img/, "and it must appear as text")
})

test("a ServerRaw row is still emitted verbatim", () => {
  // Explicit raw output stays possible - that is the contract of ServerRaw.
  const html = renderToString(tags.ul({}, each(new Signal<readonly number[]>([1]), () => new ServerRaw("<i>a</i>") as never)))
  assert.match(html, /<i>a<\/i>/)
})
