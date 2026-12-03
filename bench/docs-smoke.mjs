// happy-dom smoke test for the docs SPA: pre-rendered pages (no-JS readable),
// chunk navigation with hover-prefetch, playground execution, title/toc updates.
import { register } from "node:module"
import { Window } from "happy-dom"
import { readFile } from "node:fs/promises"

// The docs client imports the framework as "ruri"; a browser resolves that
// through the document's import map, a module loader needs this hook.
register(new URL("./ruri-loader.mjs", import.meta.url))

// Playground modules are `blob:` URLs; keep their source so the loader can run
// them (a browser does this natively).
const createObjectURL = URL.createObjectURL
URL.createObjectURL = (blob) => {
  const url = createObjectURL.call(URL, blob)
  ;(globalThis.__ruriBlobSources ??= new Map()).set(url, "")
  void blob.text().then((source) => globalThis.__ruriBlobSources.set(url, source))
  return url
}

const DOCS_DIST = new URL("../docs/dist/", import.meta.url)

const window = new Window({ url: "http://localhost:4173/index.html" })
for(const key of ["window", "document", "Node", "Element", "HTMLElement", "HTMLAnchorElement", "SVGElement", "Text", "Comment", "DOMParser", "MouseEvent", "getComputedStyle", "requestAnimationFrame", "history", "location"]) {
  try { globalThis[key] = window[key] } catch {}
}
const delayMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const fetchedPaths = []
/** Artificial latency per chunk, so response order can be controlled. */
const chunkDelay = new Map()
globalThis.fetch = async (input) => {
  const url = new URL(String(input), "http://localhost:4173")
  let path = url.pathname.replace(/^\//, "")
  const wait = chunkDelay.get(path.replace(/^chunks\//, "").replace(/\.json$/, ""))
  if(wait !== undefined) {
    await delayMs(wait)
  }
  fetchedPaths.push(path)
  if(path === "" || path.endsWith(".html") || path === "client.js" || path === "styles.css" || path.startsWith("ruri/")) {
    if(path === "") path = "index.html"
    const html = await readFile(new URL(path, DOCS_DIST), "utf8")
    return new Response(html, { headers: { "content-type": "text/html" } })
  }
  const body = await readFile(new URL(path, DOCS_DIST), "utf8")
  const type = path.endsWith(".json") ? "application/json" : "text/plain"
  return new Response(body, { headers: { "content-type": type } })
}

const indexHtml = await readFile(new URL("index.html", DOCS_DIST), "utf8")
process.on("uncaughtException", (error) => {
  console.error("uncaughtException", error)
  process.exitCode = 1
})
process.on("unhandledRejection", (error) => {
  console.error("unhandledRejection", error)
  process.exitCode = 1
})
window.document.write(indexHtml)

await import(new URL("../docs/dist/client.js", import.meta.url))
await new Promise((resolve) => setTimeout(resolve, 50))

const results = []
const check = (name, ok) => {
  results.push([name, ok])
  console.error(`${ok ? "✔" : "✖"} ${name}`)
}

const shellHtml = await readFile(new URL("index.html", DOCS_DIST), "utf8")
check(
  "index is fully pre-rendered (no-JS readable)",
  /id="content">/.test(shellHtml)
    && !/id="content"><\/div>/.test(shellHtml)
    && /documentation site|Introduction|ruri/i.test(shellHtml),
)

const chunkFetches = () => fetchedPaths.filter((path) => path.startsWith("chunks/"))
console.error("fetched at boot:", JSON.stringify(fetchedPaths))
check(
  "boot does not fetch page chunks when content is inlined",
  chunkFetches().length === 0,
)

const contentAtBoot = document.getElementById("content")?.textContent ?? ""
check(
  "inlined index content is present without navigation",
  contentAtBoot.length > 20,
)

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const clickNav = async (slug) => {
  const link = [...document.querySelectorAll("[data-nav]")].find((a) => a.dataset.nav === slug)
  if(!link) {
    throw new Error(`nav link missing: ${slug}`)
  }
  // Primary button explicitly set so environments that default button to undefined still pass.
  link.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
  for(let attempt = 0; attempt < 30; attempt++) {
    await delay(50)
    const active = document.querySelector(`[data-nav="${slug}"].active`)
    if(active) {
      return
    }
  }
}

await clickNav("getting-started")
check(
  "getting-started playground wired after SPA nav",
  document.querySelector(".playground")?.dataset.ready === "true",
)

const stylingLink = [...document.querySelectorAll("[data-nav]")].find((a) => a.dataset.nav === "styling")
stylingLink.dispatchEvent(new window.Event("pointerenter", { bubbles: true }))
await new Promise((resolve) => setTimeout(resolve, 50))
check(
  "hover prefetches only the hovered page",
  chunkFetches().filter((path) => path.includes("styling")).length === 1,
)
stylingLink.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
await delay(150)
check(
  "prefetched navigation swaps content",
  document.getElementById("content").textContent.includes("css()"),
)

await clickNav("reactivity")
check("chunk navigation swapped content", document.getElementById("content").textContent.includes("Live example"))
check("title updated from chunk", document.title === "Reactivity · ruri")
check("toc rebuilt from chunk", document.getElementById("toc").textContent.includes("Signal"))
check(
  "active nav follows page",
  [...document.querySelectorAll("[data-nav]")].find((a) => a.dataset.nav === "reactivity").classList.contains("active"),
)
check("playground on navigated page", [...document.querySelectorAll(".playground")].length >= 1)

await clickNav("index")
check(
  "SPA return to index restores home content",
  (document.getElementById("content")?.textContent ?? "").length > 20,
)

// --- navigation identity & races -------------------------------------------

// Clicking the page already on screen must be a no-op: no rebuild, no extra
// history entry.
const historyBefore = history.length
const contentBefore = document.getElementById("content").textContent
// The page just rendered is whichever link is marked active.
const activeLink = document.querySelector("[data-nav].active")
const currentLink = activeLink ?? [...document.querySelectorAll("[data-nav]")][0]
currentLink.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
await delay(100)
check(
  "clicking the current page does not rebuild it",
  document.getElementById("content").textContent === contentBefore && history.length === historyBefore,
)

// Two quick navigations must end on the *last* one clicked, whatever order the
// chunk responses arrive in.
const chunksBefore = fetchedPaths.filter((path) => path.startsWith("chunks/")).length
const reactivity = [...document.querySelectorAll("[data-nav]")].find((a) => a.dataset.nav === "reactivity")
const utilities = [...document.querySelectorAll("[data-nav]")].find((a) => a.dataset.nav === "utilities")
// Start from a cold cache so the delayed response really is in flight when the
// second navigation completes.
const client = await import(new URL("../docs/dist/client.js", import.meta.url))
client.clearChunkCache()
// Make the *first* click resolve last.
chunkDelay.set("reactivity", 200)
chunkDelay.set("utilities", 0)
reactivity.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
utilities.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
await delay(400)
check(
  "the newest navigation wins",
  document.title === "Utilities · ruri",
)
chunkDelay.clear()
void chunksBefore

for(const [name, ok] of results) {
  if(!ok) {
    console.error(`docs smoke failed: ${name}`)
    process.exitCode = 1
  }
}
