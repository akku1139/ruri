// The docs page view, as a ruri component.
//
// The router decides *which* page is on screen; this module decides what a page
// looks like, using the normal element factories. Nothing here assigns to
// `content.innerHTML` or calls `replaceChildren` by hand: the body the build
// pre-rendered is handed to the framework through the documented `innerHTML`
// prop and the framework performs the DOM write.
import { effect, render, tags, unmount } from "ruri"
import type { PageDataJson } from "../types.ts"

const { a, aside, div, span } = tags

export const CONTENT_ID = "content"
export const TOC_ID = "toc"

const slugify = (heading: string): string =>
    heading.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")

// --- chunk loading ----------------------------------------------------------

const chunkCache = new Map<string, Promise<PageDataJson>>()

const fetchChunk = async (slug: string): Promise<PageDataJson> => {
  const cached = chunkCache.get(slug)
  if(cached !== undefined) {
    return cached
  }
  const promise = fetch(`chunks/${slug}.json`).then(async (response) => {
    if(!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    return await response.json() as PageDataJson
  })
  chunkCache.set(slug, promise)
  promise.catch(() => chunkCache.delete(slug))
  return promise
}

/** Warms the chunk cache (hover/focus hints). */
export const prefetchPage = (slug: string): void => {
  void fetchChunk(slug).catch(() => {})
}

/** Drops the chunk cache (dev and tests). */
export const clearChunkCache = (): void => {
  chunkCache.clear()
}

// --- page component ---------------------------------------------------------

const tocItem = (heading: string) =>
  a({ class: "toc-item", href: `#${slugify(heading)}` }, heading)

/**
 * One docs page: the rendered markdown body plus its table of contents.
 *
 * Both are element trees built here, so the framework owns the DOM write - the
 * page body is pre-rendered HTML handed over through the documented `innerHTML`.
 */
const pageView = (page: PageDataJson): Array<Node> => [
  div({ class: "content", id: CONTENT_ID, innerHTML: page.contentHtml }),
  page.headings.length === 0
      ? null
      : aside({ class: "toc", id: TOC_ID },
        span({ class: "toc-title" }, "On this page"),
        page.headings.map(tocItem),
      ),
] as unknown as Array<Node>

/** Title and sidebar highlight for the page on screen. */
const markPage = (slug: string, title: string, navigateBase: string): void => {
  const update = (): void => {
    document.title = `${title} · ruri`
  }
  effect(update)
  for(const link of document.querySelectorAll<HTMLElement>("[data-nav]")) {
    link.classList.toggle("active", link.dataset.nav === slug)
  }
  void navigateBase
}

/**
 * Renders `page` into `slot`, replacing the previous page.
 *
 * The previous view is torn down with ruri's own unmount, so the cleanups of its
 * playgrounds and reactive demos run.
 */
export const showPage = (slot: ParentNode, page: PageDataJson, afterRender: (root: ParentNode) => void): void => {
  unmount(slot)
  for(const node of pageView(page)) {
    render(slot, node)
  }
  markPage(page.slug, page.title, "")
  afterRender(document)
  window.scrollTo?.({ top: 0 })
}

/**
 * Builds the node the router mounts for `slug`.
 *
 * The pre-rendered shell already contains its own page, so that route returns a
 * bare anchor and leaves the markup alone; any other page is fetched and drawn
 * into the slot the router gave us.
 */
export const routeView = (
    slug: string,
    slot: ParentNode,
    preRenderedSlug: string,
    afterRender: (root: ParentNode) => void,
): Node => {
  const anchor = document.createComment(`ruri:docs:${slug}`)
  if(slug === preRenderedSlug) {
    for(const link of document.querySelectorAll<HTMLElement>("[data-nav]")) {
      link.classList.toggle("active", link.dataset.nav === slug)
    }
    // The router mounts by replacing the slot's children, so hand it the markup
    // the shell already rendered: an empty anchor would wipe the page.
    const rendered = [...slot.childNodes]
    const fragment = document.createDocumentFragment()
    fragment.append(...rendered)
    return fragment
  }
  void fetchChunk(slug)
      .then((page) => {
        // The router may have moved on: only draw if this view is still mounted.
        if(anchor.isConnected) {
          showPage(slot, page, afterRender)
        }
      })
      .catch(() => {
        location.assign(slug === "index" ? "index.html" : `${slug}.html`)
      })
  return anchor
}
