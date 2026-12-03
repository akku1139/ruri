// Auto-key collision coverage. Kept in its own file on purpose: auto keys are
// allocated per module instance, so the object below is guaranteed to receive
// the first key the implementation generates - which is what the buggy version
// spelled "#auto:0".
import assert from "node:assert/strict"
import { test } from "node:test"
import { installDom, ShimElement } from "./dom-shim.ts"
import { Signal } from "../src/signal.ts"
import { tags } from "../src/tags.ts"
import { each } from "../src/each.ts"

installDom()

test("a string item cannot collide with an object's auto key", () => {
  const objectItem = { name: "object" }
  const items = new Signal<readonly unknown[]>([objectItem])
  const list = tags.ul({}, each(items, () => tags.li({}, "x") as never))
  const container = document.createElement("div")
  container.append(list)

  const objectRow = (list as unknown as ShimElement).childNodes[1]
  assert.equal((objectRow as ShimElement).tagName, "LI")

  // "#auto:0" is exactly the key the old implementation gave this object.
  items.value = ["#auto:0"]

  const rows = (list as unknown as ShimElement).childNodes
      .filter((node) => (node as ShimElement).tagName === "LI") as Array<ShimElement>
  assert.equal(rows.length, 1)
  assert.notEqual(rows[0], objectRow, "the string item must not adopt the object's row")
})
