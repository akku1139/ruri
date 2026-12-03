// Static site generator: renders docs/src/pages/*.md through ruri into
// docs/dist as an SPA shell + per-page documents + JSON chunks.
import { copyFile, cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { stripTypeScriptTypes } from "node:module"
import { renderToString } from "../src/server/index.ts"
import { highlight } from "./highlight.ts"
import { renderDocument } from "./layout.ts"
import { renderMarkdown } from "./markdown.ts"
import type { PageDataJson } from "./types.ts"

const PAGES_DIR = new URL("./src/pages/", import.meta.url)
const OUT_DIR = new URL("./dist/", import.meta.url)

const pageFiles = (await readdir(PAGES_DIR)).filter((file) => file.endsWith(".md")).sort()

const pages: PageDataJson[] = []
for(const file of pageFiles) {
  const markdown = await readFile(new URL(file, PAGES_DIR), "utf8")
  const slug = file.replace(/\.md$/, "")
  pages.push({
    slug,
    title: /^#\s+(.*)$/m.exec(markdown)?.[1] ?? slug,
    headings: [...markdown.split("\n")]
        .map((line) => /^##\s+(.*)$/.exec(line)?.[1])
        .filter((heading): heading is string => heading !== undefined),
    contentHtml: (await renderMarkdown(markdown, { highlight })).map((element) => renderToString(element)).join(""),
  })
}

await mkdir(new URL("./chunks/", OUT_DIR), { recursive: true })

for(const page of pages) {
  await writeFile(new URL(`chunks/${page.slug}.json`, OUT_DIR), JSON.stringify(page))
  const file = page.slug === "index" ? "index.html" : `${page.slug}.html`
  await writeFile(new URL(file, OUT_DIR), renderDocument(page))
  console.log("built", file, "+ chunk")
}

// Playgrounds import "ruri" through the import map pointing at this copy.
await cp(new URL("../dist/", import.meta.url), new URL("./ruri/", OUT_DIR), { recursive: true })

// Browsers cannot load .ts; the client graph is emitted as .js. Every client
// module lands flat in dist/ under its own name, and the relative specifiers are
// rewritten to point at those emitted files.
const CLIENT_MODULES: Array<[source: URL, name: string]> = [
  [new URL("./src/client.ts", import.meta.url), "client.js"],
  [new URL("./src/page.ts", import.meta.url), "page.js"],
  // Shared (isomorphic) modules imported by the client graph.
  [new URL("./pages.ts", import.meta.url), "pages.js"],
]

/** Where a client source module is emitted. */
const emittedName = (source: URL): string | null =>
  CLIENT_MODULES.find(([candidate]) => candidate.pathname === source.pathname)?.[1] ?? null

/**
 * Strips types and rewrites relative `.ts` specifiers for the browser.
 *
 * A specifier that resolves to another client module becomes that module's
 * emitted name (`./page.js`); anything else keeps its module-relative path.
 */
const emitModule = async (source: URL, name: string): Promise<void> => {
  const stripped = stripTypeScriptTypes(await readFile(source, "utf8"), { mode: "strip" })
  const rewritten = stripped.replaceAll(
      /(from\s+")([^"]+)\.ts(")/g,
      (match, before: string, specifier: string, after: string) => {
        const emitted = emittedName(new URL(`${specifier}.ts`, source))
        if(emitted === null) {
          return match
        }
        return `${before}./${emitted}${after}`
      },
  )
  await writeFile(new URL(name, OUT_DIR), rewritten)
}

for(const [source, name] of CLIENT_MODULES) {
  await emitModule(source, name)
}
await copyFile(new URL("./src/styles.css", import.meta.url), new URL("styles.css", OUT_DIR))
console.log(`docs: ${pages.length} pages -> docs/dist`)
