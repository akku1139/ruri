import assert from "node:assert/strict"
import { test } from "node:test"
import {
  consume,
  createResource,
  createContext,
  createStore,
  effect,
  errorBoundary,
  provide,
  Signal,
  tags,
} from "../src/index.ts"
import { installDom, ShimElement } from "./dom-shim.ts"

installDom()

const asShim = (node: unknown): ShimElement => node as ShimElement

// --- ref / innerHTML / classList -------------------------------------------

test("ref receives the element and innerHTML sets raw content", () => {
  let received: HTMLElement | null = null
  const element = tags.div({
    ref: (el) => {
      received = el
    },
    innerHTML: "<span>bare <b>html</b></span>",
  })
  assert.equal(received, element)
  assert.equal((element as unknown as HTMLElement).innerHTML, "<span>bare <b>html</b></span>")
})

test("classList objects include truthy keys only", () => {
  const list = asShim(tags.div({ class: { active: true, muted: true, hidden: false } }))
  assert.equal(list.attributes.get("class"), "active muted")
})

test("reactive class objects update on signal change", () => {
  const classes = new Signal<Record<string, boolean>>({ active: true, muted: true })
  const list = asShim(tags.div({ class: classes }))
  assert.equal(list.attributes.get("class"), "active muted")

  classes.value = { muted: true }
  assert.equal(list.attributes.get("class"), "muted")
})

// --- errorBoundary ----------------------------------------------------------

test("errorBoundary renders the fallback on failure", () => {
  const result = errorBoundary(
      (): HTMLElement => {
        throw new Error("boom")
      },
      (error) => tags.span({}, `caught: ${String((error as Error).message)}`),
  )
  assert.match(result.textContent ?? "", /caught: boom/)
})

// --- resource ---------------------------------------------------------------

test("createResource exposes loading/data/error signals", async () => {
  const states: Array<boolean> = []
  const resource = createResource(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    return "payload"
  })

  const dispose = effect(() => {
    states.push(resource.loading.value)
  })

  await resource.refetch()
  assert.equal(resource.data.value, "payload")
  assert.equal(resource.error.value, undefined)
  dispose()
})

// --- store ------------------------------------------------------------------

test("createStore tracks property reads and writes", () => {
  const state = createStore({ count: 0, name: "ruri" })
  let observedCount = -1
  let nameRuns = 0

  const dispose = effect(() => {
    void state.count
    observedCount = state.count
  })
  const disposeName = effect(() => {
    void state.name
    nameRuns++
  })

  state.count++
  assert.equal(observedCount, 1)

  // writing an untouched property must not re-run unrelated effects
  state.name = "other"
  assert.equal(nameRuns, 2)
  assert.equal(observedCount, 1)

  dispose()
  disposeName()
})

// --- context ----------------------------------------------------------------

test("provide/consume scopes values during subtree creation", () => {
  const Theme = createContext("light")
  const readTheme = (): string => consume(Theme)

  const darkPanel = provide([[Theme, "dark"]], () => ({
    theme: readTheme(),
  }))
  const defaultPanel = { theme: readTheme() }

  assert.equal(darkPanel.theme, "dark")
  assert.equal(defaultPanel.theme, "light")
})

test("every advertised package subpath resolves to a source module", async () => {
  // `import { createRouter } from "ruri/router"` only works if package.json
  // exports the subpath; the documented import must be real.
  const { readFile } = await import("node:fs/promises")
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
    exports: Record<string, { import: string }>
  }
  assert.ok(pkg.exports["./router"] !== undefined, "ruri/router must be exported")
  assert.equal(pkg.exports["./router"].import, "./dist/router.js")

  for(const [subpath, entry] of Object.entries(pkg.exports)) {
    // dist/<file>.js must come from src/<file>.ts.
    const source = entry.import.replace(/^\.\/dist\//, "./src/").replace(/\.js$/, ".ts")
    await readFile(new URL(source, new URL("..", import.meta.url)), "utf8")
    assert.ok(subpath.startsWith("."), `unexpected export key ${subpath}`)
  }
})

test("new server-side helpers are exported from the root entry", async () => {
  // withStyleFrame / resetStyles / setSubscriberErrorHandler are part of the
  // documented server story; an internal-only export would make them unreachable.
  const root = await import("../src/index.ts")
  for(const name of ["withStyleFrame", "resetStyles", "setSubscriberErrorHandler"]) {
    assert.equal(typeof (root as Record<string, unknown>)[name], "function", `${name} must be exported`)
  }
})

test("the browser entry imports no Node builtins", async () => {
  // `import "ruri"` runs in a browser, where `node:*` does not exist. A Node test
  // environment cannot notice such an import (it resolves fine there), so check
  // the module graph of the built browser entry explicitly.
  const { readFile } = await import("node:fs/promises")
  const path = await import("node:path")
  const root = new URL("../dist/", import.meta.url).pathname

  const seen = new Set<string>()
  const offenders: Array<string> = []
  const walk = async (file: string): Promise<void> => {
    if(seen.has(file)) {
      return
    }
    seen.add(file)
    const source = await readFile(file, "utf8")
    for(const match of source.matchAll(/(?:from|import)\s+"(node:[^"]+)"/g)) {
      offenders.push(`${path.relative(root, file)} imports ${match[1]}`)
    }
    for(const match of source.matchAll(/from\s+"(\.[^"]+)"/g)) {
      await walk(path.resolve(path.dirname(file), match[1]!))
    }
  }
  await walk(path.join(root, "index.js"))

  assert.deepEqual(offenders, [], `browser-reachable code must not import Node builtins:\n${offenders.join("\n")}`)
})

test("errorBoundary marks its fallback with the framework's own prefix", () => {
  // The placeholder comment read "rui:error", so it was invisible to anything
  // looking for `ruri:` markers (and to grep).
  const node = errorBoundary(() => {
    throw new Error("boom")
  }) as { data?: string }
  assert.equal(node.data, "ruri:error")
})
