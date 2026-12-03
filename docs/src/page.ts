// The docs page view, as a ruri component.
//
// The router decides *which* page is on screen; this module decides what a page
// looks like, using the normal element factories. Nothing here assigns to
// `content.innerHTML` or calls `replaceChildren` by hand: the body the build
// pre-rendered is handed to the framework through the documented `innerHTML`
// prop and the framework performs the DOM write.
import { effect, render, tags, unmount } from "ruri"
import { pagePath } from "../pages.ts"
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

  // The pre-rendered markup is only the page this *shell* was built for, and only
  // while it is still mounted. After one navigation away it is gone, so the slug
  // matching the boot page must be fetched like any other - otherwise going back
  // to the start page re-adopted whatever page was on screen.
  const canAdopt = slug === preRenderedSlug && isPreRenderedPageMounted(slot)
  if(canAdopt) {
    markActive(slug)
    // The router mounts by replacing the slot's children, so hand it the markup
    // the shell already rendered: an empty anchor would wipe the page.
    const fragment = document.createDocumentFragment()
    fragment.append(...[...slot.childNodes])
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
        // Same guard as the success path: a late failure for a page the user has
        // already navigated away from must not reload the browser.
        if(anchor.isConnected) {
          location.assign(pagePath(slug))
        }
      })
  return anchor
}

/**
 * The content element the shell rendered, while it is still in the document.
 *
 * Identity, not a selector: every page has a `#content`, so "a #content exists"
 * cannot tell the pre-rendered one from a later page's.
 */
let preRenderedContent: Element | null | undefined

/** Remembers the pre-rendered content element (call once, before mounting). */
export const rememberPreRenderedPage = (): void => {
  preRenderedContent = document.getElementById(CONTENT_ID)
}

/** Whether the slot still holds the page the server rendered for this shell. */
const isPreRenderedPageMounted = (slot: ParentNode): boolean =>
  preRenderedContent != null && preRenderedContent.isConnected && slot.contains(preRenderedContent)

/** Marks the sidebar entry of the page on screen. */
const markActive = (slug: string): void => {
  for(const link of document.querySelectorAll<HTMLElement>("[data-nav]")) {
    link.classList.toggle("active", link.dataset.nav === slug)
  }
}
