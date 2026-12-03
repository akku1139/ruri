import assert from "node:assert/strict"
import { test } from "node:test"
import { installDom, ShimElement } from "./dom-shim.ts"
import { each, onCleanup, render, Signal, tags, unmount, type Signal as SignalType } from "../src/index.ts"
import { Fragment, jsx } from "../src/jsx-runtime.ts"
import { registerCleanup } from "../src/utils/cleanup.ts"
import type { Child } from "../src/types.ts"

installDom()

const asShim = (node: unknown): ShimElement => node as ShimElement

interface Todo {
  id: number
  text: string
}

const setup = (initial: Array<Todo>) => {
  const items = new Signal<readonly Todo[]>(initial)
  const list = tags.ul({}, each(items, (todo: Todo) => tags.li({ "data-id": String(todo.id) }, todo.text)))
  const container = document.createElement("div")
  container.append(list)
  return { items, shim: asShim(list) }
}

const elementChildren = (shim: ShimElement): Array<ShimElement> =>
  shim.childNodes.filter((node): node is ShimElement => node.nodeType === 1)

const rowTexts = (shim: ShimElement): Array<string> =>
  elementChildren(shim).map((node) => node.textContent)

const rowIds = (shim: ShimElement): Array<string> =>
  elementChildren(shim).map((node) => node.attributes.get("data-id") ?? "")

test("each renders initial rows after mount", () => {
  const { shim } = setup([
    { id: 1, text: "one" },
    { id: 2, text: "two" },
  ])
  assert.deepEqual(rowTexts(shim), ["one", "two"])
  assert.deepEqual(rowIds(shim), ["1", "2"])
})

test("each appends and removes rows on change", () => {
  const { items, shim } = setup([{ id: 1, text: "one" }])
  items.value = [...items.peek(), { id: 2, text: "two" }]
  assert.deepEqual(rowTexts(shim), ["one", "two"])

  items.value = [{ id: 2, text: "two" }]
  assert.deepEqual(rowTexts(shim), ["two"])
})

test("each reorders by key keeping the same DOM nodes", () => {
  const first = { id: 1, text: "one" }
  const second = { id: 2, text: "two" }
  const { items, shim } = setup([first, second])

  const [nodeOne] = elementChildren(shim)
  items.value = [second, first]

  assert.deepEqual(rowTexts(shim), ["two", "one"])
  assert.equal(elementChildren(shim)[1], nodeOne, "moved rows keep their DOM nodes")
})

test("each updates index signals on reorder", () => {
  const items = new Signal<readonly string[]>(["a", "b", "c"])
  const indices: Array<SignalType<number>> = []
  const list = tags.ul({}, each(
    items,
    (item: string, index: SignalType<number>) => {
      indices.push(index)
      return tags.li({}, item)
    },
  ))
  const container = document.createElement("div")
  container.append(list)
  assert.deepEqual(indices.map((signal) => signal.peek()), [0, 1, 2])

  items.value = ["c", "a", "b"]
  assert.deepEqual(indices.map((signal) => signal.peek()), [1, 2, 0])
})

test("unmount stops reconciliation", () => {
  const items = new Signal<readonly string[]>(["a"])
  const list = tags.ul({}, each(items, (item: string) => tags.li({}, item)))
  const container = document.createElement("div")
  container.append(list)

  unmount(container)

  // The detached rows stay as they were; removed subscriptions mean the
  // following update must not add a new row.
  items.value = ["a", "b"]
  assert.deepEqual(rowTexts(asShim(list)), ["a"])
})

test("hydration adopts each rows and reconciles afterwards", async () => {
  const { hydrate } = await import("../src/render.ts")
  const { renderToString } = await import("../src/server/renderToString.ts")
  const { installDom, uninstallDom } = await import("./dom-shim.ts")
  const { parseHtml, firstElementChild } = await import("./parse-html.ts")

  const first: Todo = { id: 1, text: "one" }
  const second: Todo = { id: 2, text: "two" }
  const items = new Signal<readonly Todo[]>([first, second])
  const App = (): HTMLElement =>
    tags.ul({ id: "list" }, each(
      items,
      (todo: Todo) => tags.li({ "data-id": String(todo.id) }, todo.text),
      { key: (todo: Todo) => todo.id },
    ))

  uninstallDom()
  const ssrHtml = renderToString(App())

  installDom()
  const container = document.createElement("div")
  const tree = parseHtml(ssrHtml)
  for(const child of tree.childNodes) {
    container.append(child as unknown as Node)
  }
  const serverUl = firstElementChild(tree)
  const serverRows = elementChildren(serverUl)

  hydrate(container, App)

  const currentRows = elementChildren(serverUl)
  assert.equal(currentRows[0], serverRows[0], "rows are adopted, not rebuilt")

  items.value = [second, first, { id: 3, text: "three" }]
  assert.deepEqual(rowIds(serverUl), ["2", "1", "3"])
  assert.equal(elementChildren(serverUl)[1], serverRows[0], "reorder moves adopted nodes")
})

test("replacing an item object re-renders only that row", () => {
  const first = { id: 1, text: "one" }
  const second = { id: 2, text: "two" }
  const { items, shim } = setup([first, second])

  const [rowOne, rowTwo] = elementChildren(shim)
  items.value = [{ id: 1, text: "ONE!" }, second]

  assert.deepEqual(rowTexts(shim), ["ONE!", "two"])
  assert.notEqual(elementChildren(shim)[0], rowOne, "the updated row is re-rendered")
  assert.equal(elementChildren(shim)[1], rowTwo, "untouched rows keep their DOM nodes")
})

test("row updates patch in place when safe and swap when bound", () => {
  const items = new Signal<readonly Todo[]>([
    { id: 1, text: "one" },
    { id: 2, text: "two" },
  ])
  const list = tags.ul({}, each(items, (todo: Todo) =>
      tags.li({ "data-id": String(todo.id) }, todo.text), { key: (todo: Todo) => todo.id }))
  const container = document.createElement("div")
  container.append(list)
  const firstRow = elementChildren(asShim(list))[0]!

  items.value = [{ id: 1, text: "ONE" }, { id: 2, text: "two" }]
  assert.equal(elementChildren(asShim(list))[0], firstRow, "unbound rows are patched in place")
  assert.equal(firstRow.textContent, "ONE")

  const interactive = new Signal<readonly Todo[]>([{ id: 9, text: "button" }])
  const buttonList = tags.ul({}, each(interactive, (todo: Todo) =>
      tags.li({}, tags.button({ onclick: (): void => {} }, todo.text)), { key: (t: Todo) => t.id }))
  const container2 = document.createElement("div")
  container2.append(buttonList)
  const boundRow = elementChildren(asShim(buttonList))[0]

  interactive.value = [{ id: 9, text: "BUTTON" }]
  assert.notEqual(elementChildren(asShim(buttonList))[0], boundRow,
      "rows containing event listeners are swapped, not patched")
})

test("updating one item re-renders only that row", () => {
  const renderCounts = new Map<number, number>()
  const item1 = { id: 1, text: "one" }
  const item2 = { id: 2, text: "two" }
  const item3 = { id: 3, text: "three" }
  const items = new Signal<readonly Todo[]>([item1, item2, item3])

  const list = tags.ul({}, each(items, (todo: Todo) => {
    const count = renderCounts.get(todo.id) ?? 0
    renderCounts.set(todo.id, count + 1)
    return tags.li({ "data-id": String(todo.id) }, todo.text)
  }, { key: (todo: Todo) => todo.id }))

  const container = document.createElement("div")
  container.append(list)

  assert.deepEqual(renderCounts.get(1), 1)
  assert.deepEqual(renderCounts.get(2), 1)
  assert.deepEqual(renderCounts.get(3), 1)

  // Update only item 2 with a new object, keep same references for 1 and 3
  items.value = [
    item1,
    { id: 2, text: "TWO!" },
    item3,
  ]

  assert.deepEqual(renderCounts.get(1), 1, "item 1 should not re-render")
  assert.deepEqual(renderCounts.get(2), 2, "item 2 should re-render once")
  assert.deepEqual(renderCounts.get(3), 1, "item 3 should not re-render")
})

test("reordering items does not re-render rows", () => {
  const first = { id: 1, text: "one" }
  const second = { id: 2, text: "two" }
  const third = { id: 3, text: "three" }
  const renderCounts = new Map<number, number>()

  const items = new Signal<readonly Todo[]>([first, second, third])

  const list = tags.ul({}, each(items, (todo: Todo) => {
    const count = renderCounts.get(todo.id) ?? 0
    renderCounts.set(todo.id, count + 1)
    return tags.li({ "data-id": String(todo.id) }, todo.text)
  }, { key: (todo: Todo) => todo.id }))

  const container = document.createElement("div")
  container.append(list)

  const initialCounts = new Map(renderCounts)
  items.value = [third, second, first]

  assert.deepEqual(renderCounts.get(1), initialCounts.get(1), "item 1 should not re-render on reorder")
  assert.deepEqual(renderCounts.get(2), initialCounts.get(2), "item 2 should not re-render on reorder")
  assert.deepEqual(renderCounts.get(3), initialCounts.get(3), "item 3 should not re-render on reorder")
  assert.deepEqual(rowIds(asShim(list)), ["3", "2", "1"])
})

test("large list: updating one item affects only that row", () => {
  const SIZE = 100
  const renderCounts = new Map<number, number>()
  const items = new Signal<readonly Todo[]>(
    Array.from({ length: SIZE }, (_, i) => ({ id: i + 1, text: `item ${i + 1}` }))
  )

  const list = tags.ul({}, each(items, (todo: Todo) => {
    const count = renderCounts.get(todo.id) ?? 0
    renderCounts.set(todo.id, count + 1)
    return tags.li({ "data-id": String(todo.id) }, todo.text)
  }, { key: (todo: Todo) => todo.id }))

  const container = document.createElement("div")
  container.append(list)

  const targetId = 50
  items.value = items.peek().map((item) =>
    item.id === targetId ? { ...item, text: "UPDATED!" } : item
  )

  let rerenderedCount = 0
  for(const [id, count] of renderCounts.entries()) {
    if(id === targetId) {
      assert.equal(count, 2, `target item ${id} should re-render once`)
      rerenderedCount++
    } else {
      assert.equal(count, 1, `non-target item ${id} should not re-render`)
    }
  }

  assert.equal(rerenderedCount, 1, "only one item should have re-rendered")
})

test("unmount disposes the row effects", () => {
  // A row effect subscribes to whatever its render function reads. After the
  // list is torn down those subscriptions must be gone, or the row closure
  // keeps the item and the signals alive forever.
  const items = new Signal<readonly string[]>(["a"])
  const trigger = new Signal(0)
  let renders = 0
  const list = tags.ul({}, each(items, (item: string) => {
    renders++
    void trigger.value
    return tags.li({}, item) as never
  }))
  const container = document.createElement("div")
  container.append(list)
  assert.equal(renders, 1)

  unmount(container)
  trigger.value = 1
  assert.equal(renders, 1, "a disposed row must not re-render")
})

test("removed rows dispose their effects", () => {
  const items = new Signal<readonly string[]>(["a", "b"])
  const trigger = new Signal(0)
  const byItem = new Map<string, number>()
  const list = tags.ul({}, each(items, (item: string) => {
    byItem.set(item, (byItem.get(item) ?? 0) + 1)
    void trigger.value
    return tags.li({}, item) as never
  }))
  const container = document.createElement("div")
  container.append(list)
  assert.deepEqual([...byItem], [["a", 1], ["b", 1]])

  items.value = ["a"]
  trigger.value = 1
  // "b" was removed, so its effect must be disposed: only "a" re-renders.
  assert.equal(byItem.get("a"), 2)
  assert.equal(byItem.get("b"), 1, "a removed row must not re-render")
})

test("a row that gains a handler is replaced, not patched over", () => {
  // The plain-text fast path used to run before the rendered tree was checked
  // for bindings, so reusing the old node silently dropped the new handler.
  interface Row { id: number, text: string, onClick?: () => void }
  const items = new Signal<readonly Row[]>([{ id: 1, text: "go" }])
  let clicks = 0
  const list = tags.ul({}, each(
    items,
    (row: Row) => tags.button({ onclick: row.onClick }, row.text),
    { key: (row: Row) => row.id },
  ))
  const container = document.createElement("div")
  container.append(list)

  const before = (list as unknown as ShimElement).childNodes[1] as ShimElement
  assert.equal(before.listeners.get("click")?.length ?? 0, 0)

  items.value = [{ id: 1, text: "go", onClick: () => {
    clicks++
  } }]

  const after = (list as unknown as ShimElement).childNodes[1] as ShimElement
  after.dispatch("click")
  assert.equal(clicks, 1, "the newly added handler must be bound")
})

test("a row keeps a bound handler across a patched update", () => {
  let clicks = 0
  const items = new Signal<readonly { id: number, text: string }[]>([{ id: 1, text: "go" }])
  const list = tags.ul({}, each(
    items,
    () => tags.button({ onclick: () => {
      clicks++
    } }, "go"),
    { key: (row) => row.id },
  ))
  const container = document.createElement("div")
  container.append(list)

  // Same key, same shape: the row may be patched in place, but the bound
  // element must keep working.
  items.value = [{ id: 1, text: "changed" }]
  const after = (list as unknown as ShimElement).childNodes[1] as ShimElement
  after.dispatch("click")
  assert.equal(clicks, 1, "the handler must survive the update")
})

test("render() initializes a root-level each() anchor", () => {
  const items = new Signal<readonly string[]>(["a", "b"])
  const anchor = each(items, (item: string) => tags.li({}, item))
  const container = document.createElement("div")

  render(container, anchor)

  const tags_ = (container as unknown as ShimElement).childNodes
    .map((node) => (node as ShimElement).tagName)
    .filter((name) => name !== undefined)
  assert.deepEqual(tags_, ["LI", "LI"], "the rows must exist after a root-level render")

  items.value = ["a", "b", "c"]
  const after = (container as unknown as ShimElement).childNodes
    .map((node) => (node as ShimElement).textContent ?? "")
  assert.deepEqual(after, ["", "a", "b", "c"], "the list keeps reconciling")
})

test("index is reactive even when the callback declares a default", () => {
  // Function#length does not count parameters after a default, so arity-based
  // detection handed these rows a frozen index of 0.
  const items = new Signal<readonly string[]>(["a", "b"])
  const seen: Array<number> = []
  const list = tags.ul({}, each(items, (item: string, index: SignalType<number> = { value: 0 } as SignalType<number>) => {
    seen.push(index.value)
    return tags.li({}, item) as never
  }))
  const container = document.createElement("div")
  container.append(list)

  assert.deepEqual(seen, [0, 1], "each row must receive its own index")
})

test("index updates on reorder for a callback with a default", () => {
  const items = new Signal<readonly string[]>(["a", "b", "c"])
  const indices = new Map<string, SignalType<number>>()
  const list = tags.ul({}, each(items, (item: string, index: SignalType<number> = { value: 0 } as SignalType<number>) => {
    indices.set(item, index)
    return tags.li({}, item) as never
  }))
  const container = document.createElement("div")
  container.append(list)

  items.value = ["c", "a", "b"]
  assert.deepEqual(
    ["a", "b", "c"].map((item) => indices.get(item)!.peek()),
    [1, 2, 0],
  )
})

test("a callback that never reads the index still works", () => {
  const items = new Signal<readonly string[]>(["a", "b"])
  const list = tags.ul({}, each(items, (item: string) => tags.li({}, item) as never))
  const container = document.createElement("div")
  container.append(list)
  items.value = ["b", "a"]
  assert.deepEqual(
    (list as unknown as ShimElement).childNodes
        .map((node) => (node as ShimElement).textContent ?? "")
        .filter((text) => text !== ""),
    ["b", "a"],
  )
})

test("a fragment row keeps all of its nodes", () => {
  // A row that renders a JSX fragment contributes several siblings (dt + dd).
  // Only the first node used to be tracked, so updating or removing the row left
  // the rest of it in the DOM forever.
  const items = new Signal<readonly { id: number, term: string, definition: string }[]>([
    { id: 1, term: "a", definition: "b" },
  ])
  const list = tags.dl({}, each(
    (items as Signal<readonly { id: number, term: string, definition: string }[]>),
    (item) => jsx(Fragment, { children: [tags.dt({}, item.term), tags.dd({}, item.definition)] }) as never,
    { key: (item) => item.id },
  ))
  const container = document.createElement("div")
  container.append(list)

  const rows = () => (list as unknown as ShimElement).childNodes
      .filter((node): node is ShimElement => ["DT", "DD"].includes((node as ShimElement).tagName))
      .map((node) => `${node.tagName}:${node.textContent}`)
  assert.deepEqual(rows(), ["DT:a", "DD:b"])

  items.value = [{ id: 1, term: "a", definition: "b2" }]
  assert.deepEqual(rows(), ["DT:a", "DD:b2"], "the replaced row must leave no nodes behind")

  items.value = []
  assert.deepEqual(rows(), [], "removing the row must remove every node of it")
})

test("a row with a signal child is swapped, so the new signal drives it", () => {
  // Patching such a row in place copies the new text into the old node, which
  // keeps its own subscription: the fresh signal never reaches the DOM and the
  // stale one keeps writing to it.
  const first = new Signal("one")
  const second = new Signal("two")
  const entries = new Signal<readonly { id: number, binding: Signal<string> }[]>([{ id: 1, binding: first }])

  const list = tags.ul({}, each(
    entries,
    (entry) => tags.li({}, entry.binding) as never,
    { key: (entry) => entry.id },
  ))
  const container = document.createElement("div")
  container.append(list)

  const rowText = () => (list as unknown as ShimElement).childNodes
      .find((node) => (node as ShimElement).tagName === "LI")?.textContent
  assert.equal(rowText(), "one")

  entries.value = [{ id: 1, binding: second }]
  assert.equal(rowText(), "two")

  second.value = "TWO"
  assert.equal(rowText(), "TWO", "the new binding must drive the row")

  first.value = "ONE"
  assert.equal(rowText(), "TWO", "the replaced binding must be unsubscribed")
})

test("a signal inside a row's fragment is swapped too", () => {
  // The fragment has no element to mark, so the binding is the only thing that
  // can make the row unpatchable - patching it would leave the old subscription
  // writing into the reused text node.
  const first = new Signal("one")
  const second = new Signal("two")
  const entries = new Signal<readonly { id: number, binding: Signal<string> }[]>([{ id: 1, binding: first }])

  const list = tags.ul({}, each(
    entries,
    (entry) => tags.li({}, jsx(Fragment, { children: entry.binding }) as never) as never,
    { key: (entry) => entry.id },
  ))
  const container = document.createElement("div")
  container.append(list)

  const rowText = () => (list as unknown as ShimElement).childNodes
      .find((node) => (node as ShimElement).tagName === "LI")?.textContent
  assert.equal(rowText(), "one")

  entries.value = [{ id: 1, binding: second }]
  second.value = "TWO"
  assert.equal(rowText(), "TWO", "the new binding must drive the row")

  first.value = "ONE"
  assert.equal(rowText(), "TWO", "the replaced binding must be unsubscribed")
})

test("a patched row syncs live form properties", () => {
  // value / checked are DOM properties, not attributes: copying only attributes
  // left a reused <input> showing the previous item's state.
  const entries = new Signal<readonly { id: number, value: string, on: boolean }[]>([
    { id: 1, value: "old", on: true },
  ])
  const list = tags.ul({}, each(
    entries,
    (entry) => tags.li({}, tags.input({ value: entry.value, type: "checkbox", checked: entry.on }) as never) as never,
    { key: (entry) => entry.id },
  ))
  const container = document.createElement("div")
  container.append(list)

  const input = () => ((list as unknown as ShimElement).childNodes
      .find((node) => (node as ShimElement).tagName === "LI") as unknown as ShimElement)
      .childNodes[0] as unknown as ShimElement & { value: string, checked: boolean }
  assert.equal(input().value, "old")
  assert.equal(input().checked, true)

  entries.value = [{ id: 1, value: "new", on: false }]
  assert.equal(input().value, "new", "the live value must follow the item")
  assert.equal(input().checked, false, "the live checked state must follow the item")
})

test("items changed before mount are rendered on mount", () => {
  // each() subscribes immediately. While the anchor is detached a reconcile
  // cannot insert rows - and on mount those rows were treated as
  // already-rendered, so the update was lost.
  const items = new Signal<readonly string[]>(["x"])
  const anchor = each(items, (item: string) => tags.li({}, item) as never)

  // Update while detached.
  items.value = ["x", "y"]

  const container = document.createElement("div")
  render(container, anchor)

  const rows = () => (container as unknown as ShimElement).childNodes
      .filter((node) => (node as ShimElement).tagName === "LI")
      .map((node) => (node as ShimElement).textContent)
  assert.deepEqual(rows(), ["x", "y"], "the list must reflect the update it received while detached")

  items.value = ["x", "y", "z"]
  assert.deepEqual(rows(), ["x", "y", "z"], "and keep reconciling after mount")
})

test("a throwing row cleanup does not strand the other rows", () => {
  // The teardown disposes every row from one cleanup callback: an exception from
  // row 0 used to skip the rest, leaving their effects subscribed forever.
  const items = new Signal<readonly string[]>(["a", "b", "c"])
  const renders = new Map<string, number>()
  const list = tags.ul({}, each(
    items,
    (item: string, index: SignalType<number>) => {
      renders.set(item, (renders.get(item) ?? 0) + 1)
      if(index.peek() === 0) {
        onCleanup(() => {
          throw new Error("row 0 cleanup boom")
        })
      }
      return tags.li({}, item) as never
    },
  ))
  const container = document.createElement("div")
  container.append(list)
  assert.deepEqual([...renders], [["a", 1], ["b", 1], ["c", 1]])

  assert.throws(() => unmount(container), /row 0 cleanup boom/)

  // Every row must be disposed, not just the ones before the failure.
  items.value = ["a", "b", "c", "d"]
  assert.deepEqual([...renders], [["a", 1], ["b", 1], ["c", 1]], "no row may still be subscribed")
})

test("teardown keeps disposing rows after one of them throws", () => {
  // Guards the teardown contract: every row must be released even when a user
  // cleanup fails, because the point of the teardown is that nothing stays
  // subscribed.
  const items = new Signal<readonly string[]>(["a", "b", "c"])
  const released: Array<string> = []
  const list = tags.ul({}, each(items, (item: string) => {
    const node = tags.li({}, item) as unknown as HTMLElement
    registerCleanup(node, () => {
      released.push(item)
      if(item === "a") {
        throw new Error("row a cleanup boom")
      }
    })
    return node as never
  }))
  const container = document.createElement("div")
  container.append(list)

  assert.throws(() => unmount(container), /row a cleanup boom/)
  assert.deepEqual([...released].sort(), ["a", "b", "c"], "every row must be released")
})

test("a list ending in an empty row still appends", () => {
  // An empty fragment row renders no node, so `lastNodeOf()` was undefined and the
  // append fast path silently dropped the new rows.
  interface Row { id: number, empty: boolean }
  const render = (row: Row): Child => (row.empty ? jsx(Fragment, { children: [] }) : tags.li({}, "x")) as never
  const items = new Signal<readonly Row[]>([{ id: 1, empty: true }])
  const list = tags.ul({}, each(items, render, { key: (row: Row) => row.id }))
  const container = document.createElement("div")
  container.append(list)

  items.value = [{ id: 1, empty: true }, { id: 2, empty: false }]

  const items_ = (list as unknown as ShimElement).childNodes
      .filter((node) => (node as ShimElement).tagName === "LI")
  assert.equal(items_.length, 1, "the appended row must be rendered")
})

test("a list whose rows all render nothing appends once one does", () => {
  interface Row { id: number, empty: boolean }
  const render = (row: Row): Child => (row.empty ? jsx(Fragment, { children: [] }) : tags.li({}, "x")) as never
  const items = new Signal<readonly Row[]>([{ id: 1, empty: true }, { id: 2, empty: true }])
  const list = tags.ul({}, each(items, render, { key: (row: Row) => row.id }))
  const container = document.createElement("div")
  container.append(list)
  assert.equal((list as unknown as ShimElement).childNodes.length, 1, "only the anchor so far")

  items.value = [{ id: 1, empty: true }, { id: 2, empty: true }, { id: 3, empty: false }]
  const rendered = (list as unknown as ShimElement).childNodes
      .filter((node) => (node as ShimElement).tagName === "LI")
  assert.equal(rendered.length, 1)
})

test("a throwing cleanup does not stop a row from being removed", () => {
  // Removal was `row.dispose()` then `removeRow(row)`: the dispose rethrows a user
  // cleanup's error, so the row stayed in the DOM *and* the removal loop stopped.
  interface Row { id: number, boom: boolean }
  const items = new Signal<readonly Row[]>([{ id: 1, boom: false }, { id: 2, boom: true }, { id: 3, boom: true }])
  const list = tags.ul({}, each(
    items,
    (row: Row) => {
      const node = tags.li({}, String(row.id)) as unknown as HTMLElement
      if(row.boom) {
        registerCleanup(node, () => {
          throw new Error(`row ${row.id} cleanup boom`)
        })
      }
      return node as never
    },
    { key: (row: Row) => row.id },
  ))
  const container = document.createElement("div")
  container.append(list)

  const originalError = console.error
  console.error = () => {}
  try {
    items.value = [{ id: 1, boom: false }]
  } finally {
    console.error = originalError
  }

  const text = (list as unknown as ShimElement).childNodes
      .map((node) => (node as ShimElement).textContent ?? "")
      .join("")
  assert.equal(text, "1", "rows 2 and 3 must be gone from the DOM")
})

test("a throwing cleanup does not stop a middle row from being removed", () => {
  interface Row { id: number, boom: boolean }
  const items = new Signal<readonly Row[]>([{ id: 1, boom: false }, { id: 2, boom: true }, { id: 3, boom: false }])
  const list = tags.ul({}, each(
    items,
    (row: Row) => {
      const node = tags.li({}, String(row.id)) as unknown as HTMLElement
      if(row.boom) {
        registerCleanup(node, () => {
          throw new Error("middle cleanup boom")
        })
      }
      return node as never
    },
    { key: (row: Row) => row.id },
  ))
  const container = document.createElement("div")
  container.append(list)

  const originalError = console.error
  console.error = () => {}
  try {
    items.value = [{ id: 1, boom: false }, { id: 3, boom: false }]
  } finally {
    console.error = originalError
  }

  const text = (list as unknown as ShimElement).childNodes
      .map((node) => (node as ShimElement).textContent ?? "")
      .join("")
  assert.equal(text, "13")
})

test("a throwing cleanup during a node swap keeps the row's new nodes", () => {
  // swapNodes() ran the detached nodes' cleanups *before* assigning `nodes`, so a
  // user cleanup that throws left the row tracking the element it had already
  // replaced: the next update then could not find (or replaced) the right node.
  interface Row { id: number, tag: "li" | "div" }
  const items = new Signal<readonly Row[]>([{ id: 1, tag: "li" }])
  const list = tags.ul({}, each(
    items,
    (row: Row) => {
      // A different tag makes sameShape() false, so the row is swapped in place.
      const node = (row.tag === "li" ? tags.li({}) : tags.div({})) as unknown as HTMLElement
      registerCleanup(node, () => {
        throw new Error("cleanup boom")
      })
      return node as never
    },
    { key: (row: Row) => row.id },
  ))
  const container = document.createElement("div")
  container.append(list)

  const originalError = console.error
  console.error = () => {}
  const tagsOf = (): string => (list as unknown as ShimElement).childNodes
      .filter((node) => (node as ShimElement).tagName !== undefined)
      .map((node) => (node as ShimElement).tagName)
      .join(",")
  try {
    items.value = [{ id: 1, tag: "div" }]
    items.value = [{ id: 1, tag: "li" }]
  } finally {
    console.error = originalError
  }

  assert.equal(tagsOf(), "LI", "the second swap must still replace the node")
})
