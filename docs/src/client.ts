// Client runtime for the docs: wiring only.
//
// Navigation is the framework's own router; page rendering is docs/src/page.ts.
// This file connects them to the pre-rendered shell (mount point, table of
// contents, links, playgrounds, mobile drawer).
import { createRouter } from "ruri"
import { PAGES, pagePath, slugFromPath } from "../pages.ts"
import { prefetchPage, rememberPreRenderedPage, routeView, showPage } from "./page.ts"
import type { PageDataJson } from "../types.ts"

// --- playgrounds ------------------------------------------------------------

export const loadPlaygrounds = (root: ParentNode = document): void => {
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
    import(/* @vite-ignore */ blobUrl)
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          view.textContent = `error: ${message}`
          console.error(error)
        })
        .finally(() => {
          // The module is loaded: release the URL, or every visit to a page with
          // playgrounds keeps one more blob alive for the document's lifetime.
          URL.revokeObjectURL(blobUrl)
        })
  }
}

// --- router -----------------------------------------------------------------

const slot = document.getElementById("content-slot")
// Identify the markup the shell rendered *before* the router can replace it.
rememberPreRenderedPage()
const preRenderedSlug = slugFromPath(location.pathname)

// Every page has a route. `pagePath` keeps the `.html` file names so the site
// works on any static host, including direct links and reloads.
/**
 * One route per page, under every URL spelling a static host may serve it as.
 *
 * `slugFromPath` collapses `/`, `/index.html`, `/lists.html` and `/lists/` to a
 * slug; the route table mirrors that so no entry URL can miss (a miss replaces
 * the pre-rendered page with "no route matched", i.e. the page disappears).
 */
const routes: Record<string, (context: { path: string }) => Node> = {}
for(const page of PAGES) {
  const route = (): Node => routeView(page.slug, slot ?? document.body, preRenderedSlug, loadPlaygrounds)
  const path = pagePath(page.slug)
  for(const spelling of [`/${page.slug}`, `/${path}`, `/${page.slug}/`]) {
    routes[spelling] = route
  }
}
routes["/"] = routes["/index"]!

const router = createRouter(routes)
export { router }

// --- page links -------------------------------------------------------------

/** Marks in-site page links so hover/focus can prefetch them. */
const annotatePageLinks = (root: ParentNode): void => {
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

// --- mobile nav drawer ------------------------------------------------------

const setNavOpen = (open: boolean): void => {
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

annotatePageLinks(document)

// Full pages are pre-rendered (works without JS). Mount the router only when the
// shell is a bare template; otherwise the shell's own page is already the view
// and the router only has to handle navigation from here on.
if(slot !== null) {
  // Full pages are pre-rendered, so the shell already holds this page's body:
  // mounting only installs navigation. A partial shell (dev server, deep link)
  // has an empty slot, which is the one case that fetches a chunk at boot.
  const preRendered = document.getElementById("content") !== null
  router.mount(slot)
  if(!preRendered) {
    void (async (): Promise<void> => {
      const page = await fetch(`chunks/${preRenderedSlug}.json`).then(async (response) => {
        return await response.json() as PageDataJson
      })
      showPage(slot, page, loadPlaygrounds)
    })().catch(() => {
      location.assign(pagePath(preRenderedSlug))
    })
  }
}

loadPlaygrounds(document)
