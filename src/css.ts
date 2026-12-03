import { styleObjectToString } from "./utils/style.ts"

/**
 * Rules defined during the current server render.
 *
 * A module-level Map is only correct for the *browser*, where the document owns
 * one stylesheet for its lifetime. On the server this map is process-wide, so
 * every request inherited the rules of every earlier one - {@link collectStyles}
 * would return a growing set (and leak data between requests).
 *
 * Per-render frames therefore live in an {@link AsyncLocalStorage}: a frame is
 * overlaid for the duration of one render *and its awaits*, so two requests
 * rendering concurrently cannot observe each other's rules. (Swapping a shared
 * variable only works while renders are strictly sequential - overlapping ones
 * interleaved their writes.)
 */
/**
 * Contract a per-render style frame is stored through.
 *
 * The browser never renders twice concurrently and has no `AsyncLocalStorage`,
 * so this stays a plain function pointer: the server bundle
 * (`ruri/server`) installs one backed by `node:async_hooks`, and everything the
 * browser loads (`ruri`) stays free of Node builtins.
 */
type FrameStore = {
  run<T>(registry: Map<string, string>, fn: () => T | Promise<T>): T | Promise<T>
  current(): Map<string, string> | undefined
}

/** Rules outside any frame (a registry that is never scoped per render). */
const rootRegistry = new Map<string, string>()
const injected = new Set<string>()

let frameStore: FrameStore | null = null

/**
 * Installs the per-render frame storage. Called by `ruri/server`; while it is
 * unset every write goes to one registry, which is what the browser wants.
 */
export const setStyleFrameStore = (store: FrameStore): void => {
  frameStore = store
}

/** The registry the current async context writes to. */
const registry = (): Map<string, string> => frameStore?.current() ?? rootRegistry

const hashString = (input: string): string => {
  let hash = 0x811c9dc5
  for(let index = 0; index < input.length; index++) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

export interface CssOptions {
  /** Wraps the rule in an `@media` query. */
  media?: string
}

/**
 * Defines a reusable style object and returns a generated class name:
 *
 * ```js
 * const card = css({ backgroundColor: "#111", padding: "16px" })
 * div({ class: card }, ...)
 * ```
 *
 * In the browser the rule is injected into a `<style data-ruri>` element once -
 * including during hydration, where a class may legitimately differ from what
 * the server rendered (a later injection would leave the class unstyleable).
 * On the server rules are collected per render and can be serialized with
 * {@link collectStyles} after rendering.
 */
export const css = (style: Record<string, string | number>, options?: CssOptions): string => {
  const body = styleObjectToString(style)
  const key = `${body}\u0000${options?.media ?? ""}`
  const className = `ruri-${hashString(key)}`
  const rule = options?.media !== undefined
      ? `@media ${options.media}{.${className}{${body}}}`
      : `.${className}{${body}}`

  if(typeof document === "undefined") {
    registry().set(className, rule)
    return className
  }

  // Client, including hydration: the SSR sheet already holds the rules the
  // server produced, and anything new must be injected or its class is dead.
  if(!hasInjectedRule(className)) {
    injected.add(className)
    ensureStyleElement().append(rule)
  }
  return className
}

/**
 * Runs `fn` with a fresh server style registry. Call once per request:
 *
 * ```js
 * let styles = ""
 * const html = await withStyleFrame(async () => {
 *   const markup = renderToString(page())
 *   styles = collectStyles()
 *   return markup
 * })
 * ```
 *
 * The frame travels with the async context, so overlapping requests each write
 * to their own registry. Accepts an async `fn`: the frame stays active until the
 * promise settles.
 */
export const withStyleFrame = <T>(fn: () => T | Promise<T>): T | Promise<T> =>
  frameStore === null ? fn() : frameStore.run(new Map(), fn)

/** All rules registered by the current render, ready to embed in a `<style>`. */
export const collectStyles = (): string => [...registry().values()].join("\n")

/**
 * Clears the current render's style registry. Prefer {@link withStyleFrame},
 * which scopes the registry for you.
 */
export const resetStyles = (): void => {
  registry().clear()
}

/**
 * Whether a rule for `className` is already in the document.
 *
 * The `injected` set starts empty on every page load, but the `<style data-ruri>`
 * element shipped in the HTML already holds the server's rules: without this
 * check, hydrating the same component appended each of them a second time.
 */
const hasInjectedRule = (className: string): boolean => {
  if(injected.has(className)) {
    return true
  }
  if(typeof document === "undefined") {
    return false
  }
  const sheet = ensureExistingStyleElement()
  if(sheet === null) {
    return false
  }
  const marker = `.${className}{`
  for(const node of sheet.childNodes) {
    if((node as { data?: string }).data?.includes(marker) === true) {
      injected.add(className)
      return true
    }
  }
  return false
}

/** The existing `<style data-ruri>` element, without creating one. */
const ensureExistingStyleElement = (): HTMLElement | null => {
  for(const node of document.head.childNodes) {
    if(node.nodeType === 1 && (node as HTMLElement).getAttribute("data-ruri") === "styles") {
      return node as HTMLElement
    }
  }
  return null
}

const ensureStyleElement = (): HTMLElement => {
  const existing = ensureExistingStyleElement()
  if(existing !== null) {
    return existing
  }
  const element = document.createElement("style")
  element.setAttribute("data-ruri", "styles")
  document.head.append(element)
  return element
}
