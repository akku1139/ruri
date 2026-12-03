// Client runtime for the docs.
//
// Navigation is the framework's own router (history mode): one route per page,
// the page body is upgraded from its JSON chunk. Everything else here is
// docs-specific (table of contents, playgrounds, mobile drawer).
import { createRouter, unmount } from "ruri"
import { PAGES, pagePath, slugFromPath } from "../pages.ts"
import type { PageDataJson } from "../types.ts"

const CONTENT_ID = "content"
const TOC_ID = "toc"

const slugify = (heading: string) =>
    heading.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")

// --- page chunks ------------------------------------------------------------

const chunkCache = new Map<string, Promise<PageDataJson> | PageDataJson>()

const fetchChunk = async (slug: string): Promise<PageDataJson> => {
  if(!slug) {
    return Promise.reject(new Error("no slug"))
  }
  const cached = chunkCache.get(slug)
  if(cached) {
    return cached
  }
  const promise = fetch(`chunks/${slug}.json`).then(async (response) => {
    if(!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    const page = await response.json() as PageDataJson
    chunkCache.set(slug, page)
    return page
  })
  chunkCache.set(slug, promise)
  promise.catch(() => chunkCache.delete(slug))
  return promise
}

/** Drops the chunk cache (dev/test only). */
export const clearChunkCache = () => {
  chunkCache.clear()
}

export const prefetchPage = (slug: string) => {
  if(!slug) {
    return
  }
  void fetchChunk(slug).catch(() => {})
}

const tocLink = (heading: string) => {
  const link = document.createElement("a")
  link.className = "toc-item"
  link.href = `#${slugify(heading)}`
  link.textContent = heading
  return link
}

/**
 * Applies a page chunk to the pre-rendered shell.
 *
 * The shell already holds the body of the page it was rendered for, so the
 * first navigation to *that* page renders nothing; every other page replaces
 * the body with its chunk.
 */
let renderedSlug: string | null = null

const applyPage = (page: PageDataJson) => {
  const content = document.getElementById(CONTENT_ID)
  if(!content) {
    return
  }
  renderedSlug = page.slug

  // innerHTML drops the old page's DOM without unmounting it, so ruri's signal
  // subscriptions (playgrounds, reactive demos) would stay alive.
  unmount(content)
  content.innerHTML = page.contentHtml

  const toc = document.getElementById(TOC_ID)
  if(toc) {
    toc.replaceChildren(...page.headings.map(tocLink))
  }

  document.title = `${page.title} · ruri`
  for(const link of document.querySelectorAll<HTMLElement>("[data-nav]")) {
    link.classList.toggle("active", link.dataset.nav === page.slug)
  }

  loadPlaygrounds(document)
  window.scrollTo?.({ top: 0 })
}

/**
 * Builds the `<main>` content for a page slug.
 *
 * The shell already holds the body of the page it was pre-rendered for, so the
 * first navigation to *that* page is a no-op; every other page replaces the
 * content with its chunk.
 */
const pageView = (slug: string): Node => {
  if(slug === renderedSlug) {
    // Adopt the pre-rendered content: hand the existing element back to the
    // router so it does not recreate (and re-fetch) it.
    return document.getElementById(CONTENT_ID) ?? document.createComment("ruri:docs:missing")
  }
  const element = document.createElement("div")
  element.className = "content"
  element.id = CONTENT_ID
  void fetchChunk(slug)
      .then((page) => {
        if(element.isConnected) {
          applyPage(page)
        }
      })
      .catch(() => {
        location.assign(pagePath(slug))
      })
  return element
}

// --- router -----------------------------------------------------------------

// Every page has a route. `pagePath` keeps the `.html` file names so the site
// works on any static host, including direct links and reloads.
const routes: Record<string, (context: { path: string }) => Node> = {}
for(const page of PAGES) {
  routes[`/${page.slug}`] = () => pageView(page.slug)
  routes[`/${pagePath(page.slug)}`] = () => pageView(page.slug)
}

const router = createRouter(routes)

export { router }

// --- page links -------------------------------------------------------------

/**
 * Marks every in-site page link with `data-page` so hover/focus can prefetch and
 * the drawer can close on navigation. The router intercepts the clicks itself.
 */
const annotatePageLinks = (root: ParentNode) => {
  for(const link of root.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    if(link.dataset.page) {
      continue
    }
    const href = link.getAttribute("href") ?? ""
    if(href.startsWith("#") || (!link.pathname.endsWith(".html") && link.pathname !== "/" && link.pathname !== "")) {
      continue
    }
    if(link.origin === location.origin || href.startsWith("/")) {
      link.dataset.page = slugFromPath(new URL(href, location.href).pathname)
    }
  }
}

// Hover / keyboard focus prefetching. Capture phase: the router may otherwise
// stop the event before it reaches a bubble listener.
document.addEventListener("pointerenter", (event) => {
  const target = event.target
  const link = target instanceof Element ? target.closest("a[data-page]") : null
  if(link instanceof HTMLElement && link.dataset.page) {
    prefetchPage(link.dataset.page)
  }
}, { capture: true, passive: true })

document.addEventListener("focusin", (event) => {
  const target = event.target
  const link = target instanceof Element ? target.closest("a[data-page]") : null
  if(link instanceof HTMLElement && link.dataset.page) {
    prefetchPage(link.dataset.page)
  }
}, { capture: true })

// --- playgrounds ------------------------------------------------------------

export const loadPlaygrounds = (root: ParentNode = document) => {
  for(const playground of root.querySelectorAll<HTMLElement>(".playground")) {
    if(playground.dataset.ready === "true") {
      continue
    }
    playground.dataset.ready = "true"

    const source = playground.querySelector(".pg-code")?.textContent ?? ""
    const view = playground.querySelector<HTMLElement>(".pg-view")
    if(!view) {
      continue
    }

    const viewId = view.id || `pg-view-${Math.random().toString(36).slice(2)}`
    view.id = viewId

    // The output element is injected into the module scope so samples can
    // simply `output.append(...)`. The bare "ruri" specifier resolves through
    // the document's import map (blob modules consult it too).
    // Samples run sandboxed: history/location are shadowed so route demos
    // cannot mutate the real page URL.
    const moduleSource =
        `const output = document.getElementById(${JSON.stringify(viewId)});\n` +
        `const history = { pushState() {}, replaceState() {}, go() {}, back() {}, forward() {} };\n` +
        `const location = { href: "", pathname: "/", hash: "", search: "", origin: "" };\n` +
        source

    const blobUrl = URL.createObjectURL(new Blob([moduleSource], { type: "text/javascript" }))
    import(/* @vite-ignore */ blobUrl).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      view.textContent = `error: ${message}`
      console.error(error)
    })
  }
}

// --- mobile nav drawer ------------------------------------------------------

const setNavOpen = (open: boolean) => {
  document.body.classList.toggle("nav-open", open)
  const btn = document.getElementById("menu-btn")
  if(btn) {
    btn.setAttribute("aria-expanded", open ? "true" : "false")
    btn.setAttribute("aria-label", open ? "Close navigation" : "Open navigation")
  }
}

document.getElementById("menu-btn")?.addEventListener("click", () => {
  setNavOpen(!document.body.classList.contains("nav-open"))
})
document.getElementById("nav-backdrop")?.addEventListener("click", () => {
  setNavOpen(false)
})
document.addEventListener("keydown", (event) => {
  if(event.key === "Escape") {
    setNavOpen(false)
  }
})
// Close the drawer after choosing a nav link.
document.addEventListener("click", (event) => {
  const target = event.target
  if(!(target instanceof Element)) {
    return
  }
  if(target.closest("a[data-page], a[data-nav]")) {
    setNavOpen(false)
  }
})

// --- boot -------------------------------------------------------------------

// The shell is already rendered for the current URL: mount so link clicks and
// back/forward navigate, but do not re-apply the page that is on screen.
renderedSlug = slugFromPath(location.pathname)
const slot = document.getElementById("content-slot")
if(slot) {
  router.mount(slot)
}
annotatePageLinks(document)
loadPlaygrounds(document)
