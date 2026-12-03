// The docs page list, shared by the server layout and the client router. This
// module must stay isomorphic: it is imported by browser code.
export interface DocPage {
  slug: string
  title: string
}

export const PAGES: Array<DocPage> = [
  { slug: "index", title: "Introduction" },
  { slug: "getting-started", title: "Getting started" },
  { slug: "reactivity", title: "Reactivity" },
  { slug: "lists", title: "Lists" },
  { slug: "server", title: "Server & streaming" },
  { slug: "styling", title: "Styling" },
  { slug: "utilities", title: "Utilities" },
]

/** File name a page is served as (works on any static host). */
export const pagePath = (slug: string): string =>
  slug === "index" ? "index.html" : `${slug}.html`

/** Slug of the page a location path points at. */
export const slugFromPath = (pathname: string): string => {
  const withoutFile = pathname
      .replace(/\/index\.html$/, "/")
      .replace(/\.html$/, "")
  const slug = withoutFile.replace(/^\//, "")
  return slug === "" ? "index" : slug
}
