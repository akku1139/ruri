// createStore: what the Proxy contract promises versus what it delivers.
import assert from "node:assert/strict"
import { test } from "node:test"
import { createStore, effect, rawStore } from "../src/index.ts"

test("a getter tracks the properties it derives from", () => {
  // Reflect.get(target, prop, target) ran getters with `this === target`, i.e.
  // outside the proxy, so `this.first` / `this.last` were never tracked.
  const state = createStore({
    first: "Ada",
    last: "Lovelace",
    get fullName(): string {
      return `${this.first} ${this.last}`
    },
  })
  const seen: Array<string> = []
  const dispose = effect(() => {
    seen.push(state.fullName)
  })

  state.first = "Grace"
  state.last = "Hopper"
  dispose()

  assert.deepEqual(seen, ["Ada Lovelace", "Grace Lovelace", "Grace Hopper"])
})

test("a getter is never cached", () => {
  const state = createStore({
    count: 0,
    get doubled(): number {
      return this.count * 2
    },
  })
  assert.equal(state.doubled, 0)
  state.count = 2
  assert.equal(state.doubled, 4, "the getter must re-run, not return a cached value")
})

test("a setter that rejects the value does not desynchronize the store", () => {
  // The signal was published before Reflect.set, so a rejecting setter left the
  // store reporting the value it refused.
  const state = createStore({
    _v: 1,
    get v(): number {
      return this._v
    },
    set v(value: number) {
      if(value < 0) {
        return
      }
      this._v = value
    },
  }) as unknown as { _v: number, v: number }

  state.v = -5
  assert.equal(state.v, 1, "a rejected write must not change the value")
  assert.equal((rawStore(state as unknown as object) as { _v: number })._v, 1)

  state.v = 7
  assert.equal(state.v, 7)
})

test("a rejected write does not notify subscribers", () => {
  const state = createStore({
    _v: 1,
    get v(): number {
      return this._v
    },
    set v(value: number) {
      if(value < 0) {
        return
      }
      this._v = value
    },
  }) as unknown as { v: number }

  let runs = 0
  const dispose = effect(() => {
    void state.v
    runs++
  })
  const before = runs
  state.v = -1
  assert.equal(runs, before, "nothing changed, so nothing may notify")
  dispose()
})

test("an accepted write notifies once even with a derived accessor", () => {
  const state = createStore({
    n: 1,
    get doubled(): number {
      return this.n * 2
    },
  })
  let runs = 0
  const dispose = effect(() => {
    void state.n
    void state.doubled
    runs++
  })
  state.n = 2
  assert.equal(runs, 2, "initial + one update round")
  dispose()
})

test("deleting a property notifies and reads as undefined", () => {
  const state = createStore({ gone: "here" } as { gone?: string })
  const seen: Array<string | undefined> = []
  const dispose = effect(() => {
    seen.push(state.gone)
  })
  delete state.gone
  dispose()
  assert.deepEqual(seen, ["here", undefined])
})

test("a getter defined on a class prototype is tracked and never cached", () => {
  // isAccessor() only looked at own descriptors, so a class getter was treated as
  // plain data: cached, and reading it inside an effect tracked nothing.
  class User {
    first = "Ada"

    get displayName(): string {
      return `user:${this.first}`
    }
  }

  const state = createStore(new User())
  const seen: Array<string> = []
  const dispose = effect(() => {
    seen.push(state.displayName)
  })

  state.first = "Grace"
  dispose()

  assert.deepEqual(seen, ["user:Ada", "user:Grace"])
  assert.equal(state.displayName, "user:Grace")
})
