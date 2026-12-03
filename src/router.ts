import { Signal } from "./signal.ts"
import { runCleanupsFor } from "./utils/cleanup.ts"
export interface RouteContext {
  params: Record<string, string>
  path: string
}

export type RouteHandler = (context: RouteContext) => Node

export type RouterMode = "history" | "hash"

export interface RouterOptions {
  /**
   * - `history` (default): real paths via the History API - needs server
   *   rewrites for deep links.
   * - `hash`: routes live in `#/path` - works on any static host and never
   *   touches the surrounding page URL scheme.
   */
  mode?: RouterMode
}

export interface Router {
  /** The current route path, updated by link clicks and popstate. */
  path: Signal<string>
  /** Renders the matching route's node for a path (no DOM side effects). */
  resolve(pathname: string): Node
  /** Navigates programmatically. */
  navigate(to: string): void
  /**
   * Installs the router and renders the current route into `container`, which
   * becomes the router's view. Mounting a different container tears the previous
   * one down; the container's DOM is owned by the router until {@link destroy}.
   */
  mount(container: ParentNode): void
  /**
   * Stops routing. The rendered DOM is left in place (the caller may reuse or
   * remove the container) and a later {@link mount} re-renders from the URL.
   */
  destroy(): void
}

interface CompiledRoute {
  pattern: RegExp
  keys: Array<string>
  handler: (context: RouteContext) => Node
}

/**
 * Path part of a location, without query or fragment. The router matches
 * routes, not query strings: `/page?tab=a` and `/page?tab=b` are one route.
 */
const stripQuery = (pathname: string): string => {
  const end = pathname.search(/[?#]/)
  const pathOnly = end < 0 ? pathname : pathname.slice(0, end)
  return pathOnly === "" ? "/" : pathOnly
}

/** Escapes regex metacharacters so a literal path segment stays literal. */
const escapeRegExp = (segment: string): string => segment.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")

const compile = (pattern: string, handler: RouteHandler): CompiledRoute => {
  const keys: Array<string> = []
  const regexSource = pattern
      .split("/")
      .map((segment) => {
        if(segment.startsWith(":")) {
          keys.push(segment.slice(1))
          return "([^/]+)"
        }
        // A static segment is literal text, not a pattern: `/v1.0` must not also
        // match `/v1x0`, and `/a+b` must not match `/aaab`.
        return escapeRegExp(segment)
      })
      .join("/")
  return { pattern: new RegExp(`^${regexSource}/?$`), keys, handler }
}

const buildRoutes = (routes: Record<string, RouteHandler>): Array<CompiledRoute> =>
    Object.entries(routes).map(([pattern, handler]) => compile(pattern, handler))

/**
 * Minimal history-based client router:
 *
 * ```js
 * import { createRouter } from "ruri/router"
 *
 * const router = createRouter({
 *   "/": () => homePage(),
 *   "/users/:id": ({ params }) => userPage(params.id),
 * })
 *
 * router.mount(document.getElementById("app"))
 * router.navigate("/users/7")
 * ```
 */
export const createRouter = (routes: Record<string, RouteHandler>, options: RouterOptions = {}): Router => {
  const compiledRoutes = buildRoutes(routes)
  const mode = options.mode ?? "history"
  /** Path last rendered into the container; also the hash-mode fallback. */
  let lastRenderedPath: string | null = null

  const currentPath = (): string => {
    if(mode === "hash") {
      // Tolerate plain objects in tests/sandboxes that store the raw value.
      const raw = location.hash ?? ""
      const hash = raw.startsWith("#") ? raw.slice(1) : raw
      // Only "#/path" is a route. A plain fragment identifier ("#details", the
      // normal in-page anchor) is not: treating it as a route made the router
      // replace the whole view with "no route matched".
      if(hash.startsWith("/")) {
        // The hash carries a full location: only its path is the route.
        return stripQuery(hash)
      }
      return lastRenderedPath ?? "/"
    }
    return stripQuery(location.pathname)
  }

  const path = new Signal(currentPath())

  /** Whether any route pattern matches `pathname` (no handler is run). */
  const hasRoute = (pathname: string): boolean =>
    compiledRoutes.some((route) => route.pattern.test(pathname.replace(/\/$/, "") || "/"))

  const resolve = (pathname: string): Node => {
    for(const route of compiledRoutes) {
      const match = route.pattern.exec(pathname.replace(/\/$/, "") || "/")
      if(match) {
        const params: Record<string, string> = {}
        route.keys.forEach((key, index) => {
          params[key] = decodeURIComponent(match[index + 1] ?? "")
        })
        return route.handler({ params, path: pathname })
      }
    }
    return notFoundNode(pathname)
  }

  let container: ParentNode | null = null

  /**
   * Renders the route for the current path.
   *
   * Skips the work when the resolved path is unchanged: the same pathname with a
   * different query (or a repeated navigate) would otherwise tear down and
   * rebuild the whole view for nothing.
   */
  const renderCurrent = (): void => {
    if(!container) {
      return
    }
    const next = currentPath()
    if(next === lastRenderedPath && container.childNodes.length > 0) {
      // Still publish the signal (query-only navigations) without rebuilding.
      path.value = next
      return
    }
    path.value = next
    lastRenderedPath = next
    const view = resolve(next)
    if(container.childNodes.length === 1 && container.childNodes[0] === view) {
      // The route returned the node that is already mounted (a page adopting its
      // pre-rendered markup): re-inserting it would drop focus and scroll.
      return
    }
    runCleanupsFor(container as unknown as object)
    container.replaceChildren(view)
  }

  // Hash assignments fire an async hashchange after we already rendered
  // synchronously - skip that echo.
  const eventName = mode === "hash" ? "hashchange" : "popstate"
  const onRouteEvent = (): void => {
    if(currentPath() === lastRenderedPath) {
      return
    }
    renderCurrent()
  }

  window.addEventListener(eventName, onRouteEvent)

  /**
   * Intercepts clicks on same-origin page links and routes them.
   *
   * Without this the router only reacted to popstate/hashchange, so plain
   * `<a href="/users/7">` did a full page load - the "updated by link clicks"
   * part of the contract simply never happened.
   */
  const onDocumentClick = (event: MouseEvent): void => {
    if(event.defaultPrevented || event.button !== 0
        || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return
    }
    const target = event.target
    if(target === null || typeof (target as Element).closest !== "function") {
      return
    }
    const link = (target as Element).closest("a[href]") as HTMLAnchorElement | null
    if(link === null || link.hasAttribute("download")) {
      return
    }
    const linkTarget = link.getAttribute("target") ?? ""
    if(linkTarget !== "" && linkTarget !== "_self") {
      return
    }
    if(link.origin !== location.origin) {
      return
    }
    const href = link.getAttribute("href") ?? ""
    if(href.startsWith("#")) {
      // In-page anchor: leave it to the browser.
      return
    }
    // Only route paths the router knows; anything else keeps normal navigation.
    const pathname = new URL(link.href, location.href).pathname
    if(!hasRoute(pathname)) {
      return
    }
    event.preventDefault()
    router.navigate(mode === "hash" ? `#${pathname}` : pathname)
  }

  const router: Router = {
    path,
    resolve,
    navigate(to) {
      if(mode === "hash") {
        location.hash = to
        renderCurrent()
        return
      }
      // Same route: nothing to rebuild and no history entry to add. The signal
      // still publishes the (possibly query-only) change so views can react.
      const destination = stripQuery(to)
      if(destination === path.peek()) {
        path.value = destination
        return
      }
      history.pushState({}, "", to)
      renderCurrent()
    },
    mount(target) {
      if(container !== null && container !== target) {
        // Moving to another container: the previous one keeps whatever was
        // rendered into it, which would silently become a second live view.
        runCleanupsFor(container as unknown as object)
        container.replaceChildren()
      }
      container = target
      renderCurrent()
      document.addEventListener("click", onDocumentClick)
    },
    destroy() {
      window.removeEventListener(eventName, onRouteEvent)
      document.removeEventListener("click", onDocumentClick)
      // Leave the DOM alone (the caller owns the container) but drop the render
      // state, so a later mount starts from the current URL rather than
      // believing a stale path is still on screen.
      container = null
      lastRenderedPath = null
    },
  }

  return router
}

const notFoundNode = (pathname: string): Node =>
    typeof document !== "undefined"
        ? (() => {
          const comment = document.createComment(`ruri: no route matched ${pathname}`)
          return comment
        })()
        : ({ serialize: () => `<!--ruri: no route matched ${pathname}-->` } as unknown as Node)
