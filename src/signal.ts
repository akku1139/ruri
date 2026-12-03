import type { Equals, Subscriber } from "./types.ts"

let activeEffect: ReactiveEffect | null = null
let untrackedDepth = 0
let batchDepth = 0
const pendingSubscribers = new Set<Subscriber>()
/**
 * Notification functions belonging to computed effects (`derived`). They are
 * drained before ordinary subscribers: a computed write happens *inside* the
 * batch drain, and letting an effect read a stale derived value first would
 * schedule it a second time for the same source write.
 */
const computedSubscribers = new WeakSet<Subscriber>()

/**
 * Subscriber storage for the common 0/1-subscriber case avoids allocating a
 * Set. Two or more subscribers upgrade to a Set.
 */
type SubSlot = null | Subscriber | Set<Subscriber>

/** Same shape for effect dependency lists (0 / 1 / many signals). */
type DepSlot = null | Signal<any> | Set<Signal<any>>

export class Signal<T = unknown> {
  #data: T
  #sub: SubSlot = null
  #equals: Equals<T>

  constructor(init: T, equals: Equals<T> = (b, a) => Object.is(b, a)) {
    this.#data = init
    this.#equals = equals
  }

  get value(): T {
    const currentEffect = activeEffect
    if(currentEffect && untrackedDepth === 0) {
      currentEffect.track(this)
      this.subscribe(currentEffect.notify)
    }
    return this.#data
  }

  set value(newValue: T) {
    if(this.#equals(this.#data, newValue)) {
      return
    }
    this.#data = newValue
    const slot = this.#sub
    if(slot === null) {
      return
    }
    if(batchDepth > 0) {
      if(typeof slot === "function") {
        pendingSubscribers.add(slot)
      } else {
        for(const subscriber of slot) {
          pendingSubscribers.add(subscriber)
        }
      }
      return
    }
    if(typeof slot === "function") {
      // Snapshot before notify: effect cleanup may unsubscribe+resubscribe.
      notify(slot)
      return
    }
    // Copy so unsubscribe mid-loop is safe.
    const subscribers = [...slot]
    for(const subscriber of subscribers) {
      notify(subscriber)
    }
  }

  /** Whether anything is still subscribed (used by leak tests). */
  get hasSubscribers(): boolean {
    return this.#sub !== null
  }

  /** Reads the current value without registering any dependency. */
  peek(): T {
    return this.#data
  }

  subscribe(fn: Subscriber): void {
    const slot = this.#sub
    if(slot === null) {
      this.#sub = fn
      return
    }
    if(typeof slot === "function") {
      if(slot === fn) {
        return
      }
      this.#sub = new Set([slot, fn])
      return
    }
    slot.add(fn)
  }

  unsubscribe(fn: Subscriber): boolean {
    const slot = this.#sub
    if(slot === null) {
      return false
    }
    if(typeof slot === "function") {
      if(slot !== fn) {
        return false
      }
      this.#sub = null
      return true
    }
    const removed = slot.delete(fn)
    if(slot.size === 0) {
      this.#sub = null
    } else if(slot.size === 1) {
      this.#sub = slot.values().next().value as Subscriber
    }
    return removed
  }

  dispose(): void {
    this.#sub = null
    derivedDisposers.get(this)?.()
  }
}

const derivedDisposers = new WeakMap<Signal<any>, () => void>()

/**
 * Runs one subscriber. Errors are reported, never swallowed silently - a
 * throwing effect used to leave stale dependencies and no visible trace.
 * Other subscribers still run: notification continues after a failure.
 */
const notify = (subscriber: Subscriber): void => {
  try {
    subscriber()
  } catch(error) {
    reportSubscriberError(error)
  }
}

let reportingError = false

const reportSubscriberError = (error: unknown): void => {
  // A report handler that itself throws must not recurse forever.
  if(reportingError) {
    return
  }
  reportingError = true
  try {
    if(subscriberErrorHandler !== null) {
      subscriberErrorHandler(error)
      return
    }
    console.error("[ruri] reactive subscriber threw", error)
  } finally {
    reportingError = false
  }
}

let subscriberErrorHandler: ((error: unknown) => void) | null = null

/**
 * Installs a handler for errors thrown by effects during notification, e.g. to
 * route them into an error boundary or a test collector. Defaults to
 * `console.error`: a silently swallowed failure leaves stale dependencies behind
 * and gives no clue why an update stopped happening.
 */
export const setSubscriberErrorHandler = (handler: ((error: unknown) => void) | null): void => {
  subscriberErrorHandler = handler
}

class ReactiveEffect {
  subscriber: Subscriber
  /** Registered in signals instead of `subscriber` so every notification goes through {@link run}. */
  readonly notify: Subscriber
  /** 0 / 1 / many deps without allocating a Set for the common single-dep row effect. */
  deps: DepSlot = null
  cleanups: Array<() => void> | null = null
  disposed = false

  constructor(fn: Subscriber, computed = false) {
    this.subscriber = fn
    this.notify = (): void => {
      this.run()
    }
    if(computed) {
      computedSubscribers.add(this.notify)
    }
  }

  track(signal: Signal<any>): void {
    const slot = this.deps
    if(slot === null) {
      this.deps = signal
      return
    }
    // Prefer instanceof Set: Signal is a generic class and is a poor instanceof target for TS.
    if(slot instanceof Set) {
      slot.add(signal)
      return
    }
    if(slot === signal) {
      return
    }
    this.deps = new Set([slot, signal])
  }

  run(): void {
    if(this.disposed) {
      return
    }
    // Cleanups run in their own tracking context: reading a signal inside one
    // must not register a dependency on whichever effect happens to be running.
    const failure = this.runCleanups()
    const previousDeps = this.deps
    this.deps = null
    let thrown: unknown
    let didThrow = false
    const previous = activeEffect
    activeEffect = this
    try {
      this.subscriber()
    } catch(error) {
      didThrow = true
      thrown = error
    } finally {
      activeEffect = previous
    }
    // Dependency bookkeeping happens even when the subscriber threw: otherwise
    // the old subscriptions leak and `dispose()` can no longer reach them.
    this.releaseStaleDeps(previousDeps)
    if(didThrow) {
      throw thrown
    }
    if(failure !== NO_FAILURE) {
      throw failure
    }
  }

  /** Runs registered cleanups; returns the first error instead of aborting. */
  private runCleanups(): unknown {
    if(this.cleanups === null || this.cleanups.length === 0) {
      return NO_FAILURE
    }
    let failure: unknown = NO_FAILURE
    for(const cleanup of this.cleanups.splice(0)) {
      failure = runWithContext(null, cleanup, failure)
    }
    return failure
  }

  /** Unsubscribes from every dependency that the latest run did not re-track. */
  private releaseStaleDeps(previousDeps: DepSlot): void {
    if(previousDeps === null) {
      return
    }
    if(previousDeps instanceof Set) {
      const current = this.deps
      for(const dep of previousDeps) {
        if(!depStillTracked(current, dep)) {
          dep.unsubscribe(this.notify)
        }
      }
      return
    }
    if(!depStillTracked(this.deps, previousDeps)) {
      previousDeps.unsubscribe(this.notify)
    }
  }

  dispose(): void {
    if(this.disposed) {
      return
    }
    // Mark first so re-entrant calls cannot run the cleanups twice, then make
    // sure the subscriptions are released even if a cleanup throws.
    this.disposed = true
    const failure = this.runCleanups()
    const slot = this.deps
    this.deps = null
    if(slot !== null) {
      if(slot instanceof Set) {
        for(const dep of slot) {
          dep.unsubscribe(this.notify)
        }
      } else {
        slot.unsubscribe(this.notify)
      }
    }
    if(failure !== NO_FAILURE) {
      throw failure
    }
  }
}

/** Sentinel: "nothing was thrown" (a thrown value may legitimately be undefined). */
const NO_FAILURE: unknown = Symbol("ruri.no-failure")

/**
 * Runs `fn` with `context` as the tracking effect and records the first error
 * so later teardown steps still execute.
 */
const runWithContext = (
    context: ReactiveEffect | null,
    fn: () => void,
    previousFailure: unknown,
): unknown => {
  const previous = activeEffect
  activeEffect = context
  try {
    fn()
  } catch(error) {
    if(previousFailure === NO_FAILURE) {
      return error
    }
  } finally {
    activeEffect = previous
  }
  return previousFailure
}

/** Whether `dep` is present in the current DepSlot. */
const depStillTracked = (slot: DepSlot, dep: Signal<any>): boolean => {
  if(slot === null) {
    return false
  }
  if(slot instanceof Set) {
    return slot.has(dep)
  }
  return slot === dep
}

/**
 * Registers a cleanup function that runs before the surrounding effect
 * re-executes and when it is disposed.
 */
export const onCleanup = (fn: () => void): void => {
  if(!activeEffect) {
    throw new Error("onCleanup must be called inside an effect")
  }
  ;(activeEffect.cleanups ??= []).push(fn)
}

/** Runs `fn` without tracking any signal access. */
export const untrack = <T>(fn: () => T): T => {
  untrackedDepth++
  try {
    return fn()
  } finally {
    untrackedDepth--
  }
}

/**
 * Defers subscriber notifications until `fn` returns,
 * so multiple signal writes cause a single update round.
 *
 * The queue is drained while `batchDepth` is still non-zero: a `derived`
 * recomputed during the drain writes its own signal, and with the depth already
 * back at 0 that notification would run subscribers *immediately* - an effect
 * that reads both the derived and its source then ran twice for one write.
 */
export const batch = <T>(fn: () => T): T => {
  batchDepth++
  try {
    return fn()
  } finally {
    batchDepth--
    if(batchDepth === 0) {
      drainPendingSubscribers()
    }
  }
}

/**
 * Runs every pending subscriber once. Drained with `batchDepth` held above 0 so
 * notifications caused *by* the drain (a derived write) join the queue instead
 * of running eagerly; the loop picks them up in the same round.
 */
/** Whether a computed subscriber is still waiting (derived values to recompute). */
const hasComputedPending = (): boolean => {
  for(const subscriber of pendingSubscribers) {
    if(computedSubscribers.has(subscriber)) {
      return true
    }
  }
  return false
}

/** Removes and returns the pending subscribers matching `predicate`. */
const takePending = (predicate: (subscriber: Subscriber) => boolean): Array<Subscriber> => {
  const taken: Array<Subscriber> = []
  for(const subscriber of pendingSubscribers) {
    if(predicate(subscriber)) {
      taken.push(subscriber)
    }
  }
  for(const subscriber of taken) {
    pendingSubscribers.delete(subscriber)
  }
  return taken
}

const drainPendingSubscribers = (): void => {
  if(pendingSubscribers.size === 0) {
    return
  }
  batchDepth++
  // One run per subscriber per *drain round*, however many of its deps fired, so
  // an effect that reads two changed signals runs once rather than twice.
  //
  // An effect may also write a signal it (indirectly) depends on. It is then
  // re-queued, and skipping it because it "already ran in this batch" would leave
  // it having observed the value from *before* its own write - a stale final
  // observation, not just an extra render. Such a subscriber therefore runs again,
  // once per pending round; a write that stops producing changes ends the loop.
  const notifiedInRound = new Set<Subscriber>()
  try {
    while(pendingSubscribers.size > 0) {
      // Derived values first, whenever any are pending.
      //
      // Computed subscribers must reach a *fixed point* before an effect runs:
      // recomputing `doubled` queues `total`, and an effect that read `source` +
      // `total` would otherwise observe `doubled`'s new value next to `total`'s
      // old one. An effect may also queue a computed subscriber *while* running
      // (it writes a signal something derives from), so this has to be re-checked
      // every round - a separate "phase 2" that only took effects could never
      // drain such a queue and would spin forever.
      const computed = hasComputedPending()
      const batch = computed
          ? takePending(computedSubscribers.has.bind(computedSubscribers))
          : takePending((entry) => !computedSubscribers.has(entry))
      // `takePending` always removes what it returns, so the queue strictly
      // shrinks and the loop terminates.
      for(const subscriber of batch) {
        if(notifiedInRound.has(subscriber)) {
          continue
        }
        notifiedInRound.add(subscriber)
        notify(subscriber)
      }
      // The next round sees any subscriber that (re-)queued itself.
      notifiedInRound.clear()
    }
  } finally {
    batchDepth--
  }
}

/** Internal handle for effects that must be re-run from outside (e.g. each rows). */
export type ReactiveHandle = {
  run(): void
  dispose(): void
}

/**
 * Like {@link effect}, but returns a handle with explicit `run()` so callers can
 * re-execute without a dependency signal (used by keyed list rows).
 */
export const createEffect = (fn: Subscriber): ReactiveHandle => {
  const effectInstance = new ReactiveEffect(fn)
  effectInstance.run()
  return {
    run: (): void => {
      effectInstance.run()
    },
    dispose: (): void => {
      effectInstance.dispose()
    },
  }
}

/**
 * Runs `fn` immediately and re-runs it whenever any signal read inside changes.
 * Returns a disposer. Dependencies are re-tracked on every run and stale ones
 * are released automatically (no memory leak).
 *
 * While hydration is replaying the component, effects operate on the throwaway
 * blueprint tree, so running them eagerly is safe - and necessary, because
 * list-building effects must be part of the blueprint for the transplant to match.
 */
export const effect = (fn: Subscriber): (() => void) => {
  const handle = createEffect(fn)
  return (): void => {
    handle.dispose()
  }
}

/**
 * Creates a memoized signal recomputed whenever its dependencies change.
 * Disposing the returned signal also stops the internal re-computation.
 * Unlike {@link effect}, derived values are computed eagerly even while
 * hydrating (they never touch the DOM).
 */
export const derived = <T>(fn: () => T, equals?: Equals<T>): Signal<T> => {
  const signal = new Signal<T>(undefined as T, equals)
  const effectInstance = new ReactiveEffect(() => {
    signal.value = fn()
  }, true)
  effectInstance.run()
  derivedDisposers.set(signal, (): void => {
    effectInstance.dispose()
  })
  return signal
}

export const memo: typeof derived = derived
