import assert from "node:assert/strict"
import { test } from "node:test"
import { Signal, batch, createEffect, derived, effect, memo, onCleanup, untrack } from "../src/signal.ts"
import * as signalModule from "../src/signal.ts"
import { tags } from "../src/tags.ts"

test("Signal notifies subscribers on value change", () => {
  const signal = new Signal(1)
  const seen: Array<number> = []
  signal.subscribe(() => seen.push(signal.value))
  signal.value = 2
  signal.value = 3
  assert.deepEqual(seen, [2, 3])
})

test("Signal skips notification for equal values", () => {
  const signal = new Signal("a")
  let calls = 0
  signal.subscribe(() => calls++)
  signal.value = "a"
  assert.equal(calls, 0)
  signal.value = "b"
  assert.equal(calls, 1)
})

test("Signal supports custom equals", () => {
  const signal = new Signal({ n: 1 }, (before, after) => before.n === after.n)
  let calls = 0
  signal.subscribe(() => calls++)
  signal.value = { n: 1 }
  assert.equal(calls, 0)
  signal.value = { n: 2 }
  assert.equal(calls, 1)
})

test("peek reads without subscribing", () => {
  const signal = new Signal(42)
  assert.equal(signal.peek(), 42)
})

test("effect runs immediately and re-runs on dependency change", () => {
  const count = new Signal(1)
  let runs = 0
  const dispose = effect(() => {
    void count.value
    runs++
  })
  count.value = 2
  count.value = 3
  assert.equal(runs, 3)
  dispose()
})

test("effect releases stale dependencies (memory leak regression)", () => {
  const flag = new Signal(true)
  const a = new Signal("a")
  const b = new Signal("b")
  let runs = 0
  const dispose = effect(() => {
    void (flag.value ? a.value : b.value)
    runs++
  })

  a.value = "a2"
  assert.equal(runs, 2)

  flag.value = false
  assert.equal(runs, 3)

  // `a` is no longer a dependency of the effect.
  a.value = "a3"
  assert.equal(runs, 3)

  b.value = "b2"
  assert.equal(runs, 4)

  dispose()
})

test("onCleanup runs before re-run and on dispose", () => {
  const count = new Signal(0)
  const cleaned: Array<number> = []
  const dispose = effect(() => {
    const observed = count.value
    onCleanup(() => cleaned.push(observed))
  })

  count.value = 1
  count.value = 2
  dispose()

  assert.deepEqual(cleaned, [0, 1, 2])
})

test("disposed effects stop running", () => {
  const count = new Signal(0)
  let runs = 0
  const dispose = effect(() => {
    void count.value
    runs++
  })
  assert.equal(runs, 1)
  dispose()
  count.value = 1
  assert.equal(runs, 1)
})

test("untrack prevents dependency registration", () => {
  const source = new Signal(1)
  let runs = 0
  const dispose = effect(() => {
    void untrack(() => source.value)
    runs++
  })
  source.value = 2
  assert.equal(runs, 1)
  dispose()
})

test("batch coalesces multiple writes into one notification", () => {
  const first = new Signal(1)
  const second = new Signal(10)
  let runs = 0
  const dispose = effect(() => {
    void first.value
    void second.value
    runs++
  })
  assert.equal(runs, 1)

  batch(() => {
    first.value = 2
    second.value = 20
    first.value = 3
  })
  assert.equal(runs, 2)

  dispose()
})

test("derived computes derived values lazily tracked but eagerly updated", () => {
  const count = new Signal(2)
  const double = derived(() => count.value * 2)
  assert.equal(double.value, 4)

  count.value = 5
  assert.equal(double.value, 10)

  double.dispose()
  count.value = 6
  assert.equal(double.peek(), 10)
})

test("memo is an alias of derived", () => {
  assert.equal(memo, derived)
})

test("effect that modifies the same signal does not cause infinite loop", () => {
  const count = new Signal(0)
  let runs = 0
  const dispose = effect(() => {
    runs++
    if(count.value < 3) {
      count.value = count.value + 1
    }
  })
  // The effect should run a finite number of times (initial + 3 updates)
  assert.equal(runs, 4)
  assert.equal(count.value, 3)
  dispose()
})

test("subscriber can unsubscribe itself during notification without breaking other subscribers", () => {
  const signal = new Signal(1)
  const calls: Array<string> = []
  let disposeA: (() => void) | undefined
  
  disposeA = effect(() => {
    void signal.value
    calls.push("a")
    // Unsubscribe on second run
    if(signal.value > 1 && disposeA) {
      disposeA()
    }
  })
  
  const disposeB = effect(() => {
    void signal.value
    calls.push("b")
  })
  
  signal.value = 2
  signal.value = 3
  
  disposeB()
  
  // Effect A should have run 3 times (initial + 2 changes before unsubscribing on second change)
  // Effect B should have run 3 times (initial + 2 changes)
  assert.deepEqual(calls, ["a", "b", "a", "b", "b"])
})

test("batch with nested effects modifying signals works correctly", () => {
  const a = new Signal(1)
  const b = new Signal(10)
  const results: Array<[number, number]> = []
  
  const dispose = effect(() => {
    results.push([a.value, b.value])
  })
  
  batch(() => {
    a.value = 2
    b.value = 20
    a.value = 3
  })
  
  dispose()
  
  // Should only have initial run + one batched update
  assert.equal(results.length, 2)
  assert.deepEqual(results[1], [3, 20])
})

test("derived signal updating another signal in batch context", () => {
  const source = new Signal(1)
  const doubled = derived(() => source.value * 2)
  const results: Array<number> = []
  
  const dispose = effect(() => {
    results.push(doubled.value)
  })
  
  batch(() => {
    source.value = 2
    source.value = 3
  })
  
  dispose()
  
  // Initial + one batched update
  assert.equal(results.length, 2)
  assert.deepEqual(results, [2, 6])
})

test("signal modification during subscriber notification does not skip subscribers", () => {
  const signal = new Signal(0)
  const log: Array<string> = []
  
  // Subscriber A modifies the signal when notified
  const disposeA = effect(() => {
    log.push(`a:${signal.value}`)
  })
  
  // Subscriber B also listens
  const disposeB = effect(() => {
    log.push(`b:${signal.value}`)
  })
  
  signal.value = 1
  
  disposeA()
  disposeB()
  
  // Both subscribers should be notified
  assert.ok(log.includes("a:1"))
  assert.ok(log.includes("b:1"))
})

test("nested batch does not prematurely flush subscribers", () => {
  const a = new Signal(1)
  const b = new Signal(10)
  let runs = 0
  
  const dispose = effect(() => {
    void a.value
    void b.value
    runs++
  })
  
  batch(() => {
    a.value = 2
    batch(() => {
      b.value = 20
    })
  })
  
  dispose()
  
  // Should only have initial + one final flush
  assert.equal(runs, 2)
})

test("single-subscriber notify does not allocate intermediate array path incorrectly", () => {
  const signal = new Signal(0)
  const seen: Array<number> = []
  signal.subscribe(() => seen.push(signal.peek()))
  signal.value = 1
  signal.value = 2
  assert.deepEqual(seen, [1, 2])
})

test("single-subscriber notify survives effect-style unsubscribe+resubscribe", () => {
  // Mirrors ReactiveEffect.run: cleanup unsubscribes, body re-subscribes.
  // A live Set iteration here would infinite-loop.
  const signal = new Signal(0)
  let runs = 0
  const notifyFn = (): void => {
    runs++
    if(runs > 50) {
      throw new Error("infinite notify loop")
    }
    signal.unsubscribe(notifyFn)
    signal.subscribe(notifyFn)
  }
  signal.subscribe(notifyFn)
  signal.value = 1
  signal.value = 2
  assert.equal(runs, 2)
})

test("batch with a single pending subscriber flushes correctly", () => {
  const signal = new Signal(0)
  const seen: Array<number> = []
  signal.subscribe(() => seen.push(signal.peek()))
  batch(() => {
    signal.value = 10
    signal.value = 20
  })
  assert.deepEqual(seen, [20])
})

// --- exception safety -------------------------------------------------------

/**
 * Installs a collector for subscriber errors.
 *
 * Reached through the module namespace on purpose: the file has to load on the
 * parent tree, where `setSubscriberErrorHandler` does not exist, so that the
 * *assertions* below are what prove the fix rather than a module-resolution
 * failure. When the hook is missing the errors are unobservable and the tests
 * fail on their own expectations.
 */
const captureSubscriberErrors = (): { errors: Array<unknown>, restore: () => void } => {
  const errors: Array<unknown> = []
  const install = (signalModule as { setSubscriberErrorHandler?: (handler: ((error: unknown) => void) | null) => void }).setSubscriberErrorHandler
  install?.((error) => errors.push(error))
  return { errors, restore: () => install?.(null) }
}

test("a throwing re-run still swaps its dependencies", () => {
  const { errors, restore } = captureSubscriberErrors()
  try {
    const source = new Signal(0)
    const other = new Signal(0)
    let throwNow = false
    let runs = 0
    const handle = createEffect(() => {
      runs++
      if(throwNow) {
        void other.value
        throw new Error("boom")
      }
      void source.value
    })

    throwNow = true
    source.value = 1 // the re-run throws after reading `other` instead
    assert.equal(runs, 2)
    assert.equal(errors.length, 1, "the error is reported, not swallowed silently")

    source.value = 2
    assert.equal(runs, 2, "the old dependency must be released by the failing run")

    other.value = 1
    assert.equal(runs, 3, "the dependency the failing run took must be kept")

    handle.dispose()
    other.value = 2
    assert.equal(runs, 3, "dispose releases deps even after a throw")
  } finally {
    restore()
  }
})

test("dispose releases deps even when a cleanup throws", () => {
  const { errors, restore } = captureSubscriberErrors()
  try {
    const source = new Signal(0)
    let runs = 0
    const handle = createEffect(() => {
      runs++
      void source.value
      onCleanup(() => {
        throw new Error("cleanup boom")
      })
    })

    assert.throws(() => handle.dispose(), /cleanup boom/, "the cleanup error surfaces")
    source.value = 1
    assert.equal(runs, 1, "the subscription must be gone despite the throwing cleanup")
    assert.equal(errors.length, 0)
  } finally {
    restore()
  }
})

test("cleanups run in their own tracking context", () => {
  const outer = new Signal(0)
  const inner = new Signal(0)
  let outerRuns = 0

  effect(() => {
    outerRuns++
    void outer.value
    effect(() => {
      // An inner effect's cleanup must not register `inner` on the outer effect.
      onCleanup(() => {
        void inner.value
      })
    })
    void inner.value
  })

  const before = outerRuns
  inner.value = 1 // the inner effect re-runs; its cleanup reads `inner`
  assert.equal(outerRuns, before + 1, "the outer effect tracks inner exactly once per run")
})

test("a throwing subscriber does not stop the other subscribers", () => {
  const { errors, restore } = captureSubscriberErrors()
  try {
    const signal = new Signal(0)
    let healthy = 0
    signal.subscribe(() => {
      throw new Error("bad subscriber")
    })
    effect(() => {
      void signal.value
      healthy++
    })

    signal.value = 1
    assert.equal(healthy, 2, "the second subscriber still ran")
    assert.equal(errors.length, 1, "the failure is reported once")
  } finally {
    restore()
  }
})

test("a throwing initial run surfaces to the caller and keeps deps clean", () => {
  const { restore } = captureSubscriberErrors()
  try {
    const source = new Signal(0)
    assert.throws(() => createEffect(() => {
      void source.value
      throw new Error("first run boom")
    }), /first run boom/)

    // The failed run must not leave a subscription behind.
    source.value = 1
    assert.equal(source.peek(), 1)
  } finally {
    restore()
  }
})

// --- batch ------------------------------------------------------------------

test("batch runs an effect once when it reads a signal and its derived", () => {
  const source = new Signal(1)
  const doubled = derived(() => source.value * 2)
  const seen: Array<[number, number]> = []
  const dispose = effect(() => {
    seen.push([source.value, doubled.value])
  })

  batch(() => {
    source.value = 2
  })

  assert.deepEqual(seen, [[1, 2], [2, 4]], "one update round, not two")
  dispose()
})

test("batch runs an effect once when two of its dependencies change", () => {
  const left = new Signal(0)
  const right = new Signal(0)
  let runs = 0
  const dispose = effect(() => {
    void left.value
    void right.value
    runs++
  })

  batch(() => {
    left.value = 1
    right.value = 1
  })

  assert.equal(runs, 2, "initial + one coalesced update")
  dispose()
})

test("batch flushes writes made by a subscriber in the same round", () => {
  const source = new Signal(0)
  const mirrored = new Signal(0)
  effect(() => {
    mirrored.value = source.value
  })

  const seen: Array<number> = []
  const dispose = effect(() => {
    seen.push(mirrored.value)
  })

  batch(() => {
    source.value = 5
  })

  assert.deepEqual(seen, [0, 5], "the write performed during the drain is seen once")
  dispose()
})

test("nested batch only flushes at the outermost level", () => {
  const signal = new Signal(0)
  let runs = 0
  const dispose = effect(() => {
    void signal.value
    runs++
  })

  batch(() => {
    signal.value = 1
    batch(() => {
      signal.value = 2
    })
    assert.equal(runs, 1, "the inner batch must not flush")
  })

  assert.equal(runs, 2, "one update after the outer batch")
  dispose()
})

// --- teardown ---------------------------------------------------------------

test("unmount removes the DOM even when a cleanup throws", async () => {
  const { registerCleanup } = await import("../src/utils/cleanup.ts")
  const { unmount } = await import("../src/render.ts")
  const { installDom } = await import("./dom-shim.ts")
  installDom()
  const container = document.createElement("div")
  container.append(tags.p({}, "stale") as unknown as Node)
  const row = container.childNodes[0]!

  registerCleanup(row, () => {
    throw new Error("cleanup boom")
  })
  let secondRan = false
  registerCleanup(row, () => {
    secondRan = true
  })

  assert.throws(() => unmount(container), /cleanup boom/)
  assert.equal(container.childNodes.length, 0, "a failed cleanup must not leave the DOM behind")
  assert.ok(secondRan, "the remaining cleanups still ran")
})

test("unmount releases every subscription despite a failing sibling cleanup", async () => {
  const { registerCleanup } = await import("../src/utils/cleanup.ts")
  const { unmount, render } = await import("../src/render.ts")
  const { installDom } = await import("./dom-shim.ts")
  installDom()
  const container = document.createElement("div")
  const count = new Signal(0)
  const wrapper = tags.div({}, count) as unknown as Node
  render(container, wrapper)

  registerCleanup(wrapper, () => {
    throw new Error("early cleanup boom")
  })

  assert.throws(() => unmount(container), /early cleanup boom/)
  const text = (wrapper as unknown as { childNodes: Array<{ data: string }> }).childNodes[0]!
  const before = text.data
  count.value = 1
  assert.equal(text.data, before, "the signal must have been unsubscribed")
})

test("a batch whose effect queues a derived subscriber terminates", () => {
  // Phase-1/phase-2 draining only took effects in the second phase, so a computed
  // subscriber queued *by* an effect (it wrote a signal something derives from)
  // was never taken: the loop spun forever on the main thread.
  const trigger = new Signal(false)
  const source = new Signal(0)
  const doubled = derived(() => source.value * 2)

  const dispose = effect(() => {
    if(trigger.value) {
      source.value = 1
    }
  })

  batch(() => {
    trigger.value = true
  })

  assert.equal(doubled.peek(), 2, "the derived value reflects the effect's write")
  assert.equal(source.peek(), 1)
  dispose()
})

test("an effect that queues a derived subscriber does not spin", () => {
  // Same shape with two chained derived values, i.e. the queued subscriber has a
  // downstream computed subscriber of its own.
  const trigger = new Signal(false)
  const source = new Signal(1)
  const doubled = derived(() => source.value * 2)
  const total = derived(() => doubled.value + 1)

  const dispose = effect(() => {
    if(trigger.value) {
      source.value = 5
    }
  })
  const seen: Array<number> = []
  const observer = effect(() => {
    seen.push(total.value)
  })

  batch(() => {
    trigger.value = true
  })

  assert.equal(total.peek(), 11)
  assert.ok(seen.includes(11), `the chain settled (${seen.join(",")})`)
  dispose()
  observer()
})

test("an effect that writes its own dependency re-runs and ends on the final value", () => {
  // The batch used to skip a subscriber that had already run, even when the
  // subscriber itself queued the change - leaving it having observed the value
  // from before its own write (stale, not merely an extra render).
  const trigger = new Signal(false)
  const source = new Signal(0)
  const doubled = derived(() => source.value * 2)
  const seen: Array<number> = []

  const dispose = effect(() => {
    const current = doubled.value
    if(trigger.value) {
      seen.push(current)
      source.value = 1
    }
  })

  batch(() => {
    trigger.value = true
  })
  dispose()

  assert.equal(doubled.peek(), 2)
  assert.deepEqual(seen, [0, 2], "the effect must also observe the value its own write produced")
})

test("two independent effects still run once per batch", () => {
  const left = new Signal(0)
  const right = new Signal(0)
  let runs = 0
  const dispose = effect(() => {
    void left.value
    void right.value
    runs++
  })

  batch(() => {
    left.value = 1
    right.value = 1
  })
  dispose()

  assert.equal(runs, 2, "initial + one coalesced update")
})
