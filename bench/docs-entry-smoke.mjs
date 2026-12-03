// Entry-URL smoke test for the docs site.
//
// A static host serves the same page under several spellings: `/`,
// `/index.html`, `/lists`, `/lists.html` and `/lists/`. Each must keep the page
// the shell pre-rendered - if the URL misses every route, the router replaces
// the content with its "no route matched" comment and the page simply
// disappears. That is easy to break and invisible to the navigation smoke test,
// which always boots from `index.html`.
import { register } from "node:module"
import { Window } from "happy-dom"
import { readFile } from "node:fs/promises"

register(new URL("./ruri-loader.mjs", import.meta.url))

const DIST = new URL("../docs/dist/", import.meta.url)

/** Page slug a URL spelling belongs to. */
const slugOf = (pathname) =>
  pathname.replace(/^\//, "").replace(/\/$/, "").replace(/\.html$/, "") || "index"

/**
 * Boots the docs client against the shell of `pageUrl` and reports what is on
 * screen afterwards, compared with what the shell itself rendered.
 */
const boot = async (pageUrl) => {
  const window = new Window({ url: pageUrl })
  return { window, boot: async () => {
    for(const key of ["window", "document", "Node", "Element", "HTMLElement", "HTMLAnchorElement", "SVGElement", "Text", "Comment", "DOMParser", "MouseEvent", "getComputedStyle", "requestAnimationFrame", "history", "location"]) {
      try {
        globalThis[key] = window[key]
      } catch {
        // happy-dom does not expose every global; the ones it lacks are unused.
      }
    }
    // Playground modules are `blob:` URLs; keep their source for the loader.
    const createObjectURL = URL.createObjectURL
    URL.createObjectURL = (blob) => {
      const url = createObjectURL.call(URL, blob)
      ;(globalThis.__ruriBlobSources ??= new Map()).set(url, "")
      void blob.text().then((source) => globalThis.__ruriBlobSources.set(url, source))
      return url
    }
    globalThis.fetch = async (input) => {
      const path = new URL(String(input), "http://localhost:4173").pathname.replace(/^\//, "")
      return new Response(await readFile(new URL(path === "" ? "index.html" : path, DIST), "utf8"), {
        headers: { "content-type": path.endsWith(".json") ? "application/json" : "text/html" },
      })
    }

    const shell = await readFile(new URL(`${slugOf(new URL(pageUrl).pathname)}.html`, DIST), "utf8")
    window.document.write(shell)
    const expected = window.document.getElementById("content")?.textContent ?? ""

    // A fresh module instance per URL: the client boots once per document.
    const client = `docs-client-${Math.random()}`
    await import(new URL(`../docs/dist/client.js?instance=${client}`, import.meta.url))
    await new Promise((resolve) => setTimeout(resolve, 250))

    const actual = window.document.getElementById("content")?.textContent ?? ""
    window.close()
    return { expected, actual, title: window.document.title }
  } }
}

const results = []
for(const spelling of ["/", "/index.html", "/lists", "/lists.html", "/lists/", "/reactivity"]) {
  const { boot: run } = await boot(`http://localhost:4173${spelling}`)
  const { expected, actual, title } = await run()
  const ok = expected.length > 0 && actual === expected
  results.push([spelling, ok])
  console.error(`${ok ? "✔" : "✖"} ${spelling} renders the page its shell pre-rendered${ok ? "" : ` (title "${title}", got ${actual.length} chars, expected ${expected.length})`}`)
}

for(const [name, ok] of results) {
  if(!ok) {
    console.error(`docs entry smoke failed: ${name}`)
    process.exitCode = 1
  }
}
