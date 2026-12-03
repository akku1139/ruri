import { batch, Signal } from "./signal.ts"

/**
 * A shallow reactive store: property reads are tracked inside effects and
 * property writes notify exactly those effects.
 *
 * ```js
 * const state = createStore({ count: 0, user: { name: "ada" } })
 *
 * effect(() => console.log(state.count))
 * state.count++ // logs 1
 *
 * state.user.name = "grace" // nested objects stay plain (shallow reactivity)
 * ```
 */
export interface ReactiveStore<T extends object> {
  readonly target: T
}

const RAW = Symbol("ruri.store.raw")

const stores = new WeakMap<object, { proxy: object; signals: Map<PropertyKey, Signal<unknown>> }>()

/**
 * Properties whose value comes from a getter or setter.
 *
 * The descriptor is looked up the prototype chain too: a class getter
 * (`class User { get displayName() { … } }`) lives on `User.prototype`, and
 * treating it as plain data cached its value and stopped tracking what it reads.
 */
const isAccessor = (target: object, prop: PropertyKey): boolean => {
  for(let object: object | null = target; object !== null; object = Reflect.getPrototypeOf(object)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(object, prop)
    if(descriptor === undefined) {
      continue
    }
    return descriptor.get !== undefined || descriptor.set !== undefined
  }
  return false
}

/**
 * Returns the notification channel for `prop`.
 *
 * `compute` supplies the value; a store property caches it (plain data), while an
 * accessor must be re-read every time - so it passes the accessor itself and the
 * value is only used to prime the signal.
 */
const signalFor = (
    owner: Map<PropertyKey, Signal<unknown>>,
    prop: PropertyKey,
    compute: () => unknown,
): Signal<unknown> => {
  let propertySignal = owner.get(prop)
  if(propertySignal === undefined) {
    propertySignal = new Signal(compute())
    owner.set(prop, propertySignal)
  }
  return propertySignal
}

export const createStore = <T extends object>(target: T): T => {
  const existing = stores.get(target)
  if(existing) {
    return existing.proxy as T
  }

  const signals = new Map<PropertyKey, Signal<unknown>>()

  const proxy: T = new Proxy(target, {
    get(_target, prop, receiver) {
      if(prop === RAW) {
        return target
      }
      // `Reflect.get(target, prop, target)` runs a getter with `this === target`,
      // i.e. *outside* this proxy: `get fullName() { return this.first + … }`
      // then reads plain data and none of those reads are tracked. Passing the
      // receiver keeps `this` inside the proxy so nested reads are recorded.
      const read = (): unknown => Reflect.get(target, prop, receiver)
      const channel = signalFor(signals, prop, read)
      if(isAccessor(target, prop)) {
        // Subscribe the current effect, then read the value fresh: a getter
        // derives from other properties and must never be cached.
        void channel.value
        return read()
      }
      return channel.value
    },
    set(_target, prop, value) {
      // Write first: a setter may reject or coerce the value, and a frozen
      // property makes Reflect.set return false. Publishing the signal before
      // knowing what the object actually holds desynchronizes the two.
      //
      // The receiver is the proxy so `this` inside a setter is the proxy too:
      // `set v(x) { this._v = x }` then routes through this trap and updates the
      // signal for `_v` as well.
      if(!Reflect.set(target, prop, value, proxy)) {
        return false
      }
      // Re-read: a setter may have clamped or transformed the value.
      const stored = Reflect.get(target, prop, proxy)
      // One write is one update round: an effect that reads both the property and
      // an accessor derived from it must run once, not twice.
      batch(() => {
        signalFor(signals, prop, () => stored).value = stored
        // Any write invalidates every accessor that derives from this object's
        // properties (`get fullName() { return this.first + … }`). They are not
        // cached, so notifying them all is cheap and always correct.
        for(const [key, propertySignal] of signals) {
          if(key !== prop && isAccessor(target, key)) {
            propertySignal.value = Reflect.get(target, key, proxy)
          }
        }
      })
      return true
    },
    deleteProperty(_target, prop) {
      if(!Reflect.deleteProperty(target, prop)) {
        return false
      }
      signalFor(signals, prop, () => undefined).value = undefined
      return true
    },
  })

  stores.set(target, { proxy, signals })
  return proxy as T
}

/** Returns the underlying plain object backing a store (no tracking). */
export const rawStore = <T extends object>(store: T): T =>
    (Reflect.get(store, RAW) ?? store) as T
