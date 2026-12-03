import { styleObjectToString } from "./utils/style.ts"

/**
 * Rules defined during the current server render.
 *
 * A module-level Map is only correct for the *browser*, where the document owns
 * one stylesheet for its lifetime. On the server this map is process-wide, so
 * every request inherited the rules of every earlier one - {@link collectStyles}
 * would return a growing set (and leak data between requests). Server rules
 * therefore live in a per-render frame that {@link withStyleFrame} swaps in and
 * restores.
 */
let registry = new Map<string, string>()
const injected = new Set<string>()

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
    registry.set(className, rule)
    return className
  }

  // Client, including hydration: the SSR sheet already holds the rules the
  // server produced, and anything new must be injected or its class is dead.
  if(!injected.has(className)) {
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
 * Accepts an async `fn`: the frame stays active until it settles, so a renderer
 * that awaits (streaming, data loading) still collects its own rules.
 */
export const withStyleFrame = <T>(fn: () => T | Promise<T>): T | Promise<T> => {
  const previous = registry
  registry = new Map()
  const restore = (): void => {
    registry = previous
  }
  let result: T | Promise<T>
  try {
    result = fn()
  } catch(error) {
    restore()
    throw error
  }
  if(result instanceof Promise) {
    return result.then(
      (value) => {
        restore()
        return value
      },
      (cause) => {
        restore()
        throw cause
      },
    )
  }
  restore()
  return result
}

/** All rules registered on the server, ready to embed in a `<style>` element. */
export const collectStyles = (): string => [...registry.values()].join("\n")

/**
 * Clears the server style registry. Only needed when a request handler cannot use
 * {@link withStyleFrame} - prefer the frame, it restores the previous registry
 * even if rendering throws.
 */
export const resetStyles = (): void => {
  registry = new Map()
}

const ensureStyleElement = (): HTMLElement => {
  for(const node of document.head.childNodes) {
    if(node.nodeType === 1 && (node as HTMLElement).getAttribute("data-ruri") === "styles") {
      return node as HTMLElement
    }
  }
  const element = document.createElement("style")
  element.setAttribute("data-ruri", "styles")
  document.head.append(element)
  return element
}
