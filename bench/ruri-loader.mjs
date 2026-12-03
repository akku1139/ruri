// Resolve/load hooks for non-browser tooling.
//
// The docs' client.js imports the framework as "ruri"; a browser resolves that
// through the document's <script type="importmap">, which a plain module loader
// does not have. Playgrounds in turn run from `blob:` modules, a scheme the
// default ESM loader refuses outright.
import { pathToFileURL } from "node:url"

const DIST = new URL("../dist/", import.meta.url)

export const resolve = (specifier, context, nextResolve) => {
  if(specifier === "ruri") {
    return { url: new URL("index.js", DIST).href, shortCircuit: true }
  }
  if(specifier === "ruri/server") {
    return { url: new URL("server/index.js", DIST).href, shortCircuit: true }
  }
  if(specifier.startsWith("ruri/")) {
    return { url: new URL(`${specifier.slice("ruri/".length)}.js`, DIST).href, shortCircuit: true }
  }
  return nextResolve(specifier, context)
}

/**
 * Serves `blob:` modules from the source map the harness fills in (a browser
 * resolves these natively). A blob this loader cannot see resolves to an empty
 * module: playground samples are demo code, not site behaviour.
 */
export const load = (url, context, nextLoad) => {
  if(url.startsWith("blob:")) {
    const source = globalThis.__ruriBlobSources?.get(url) ?? ""
    return { format: "module", source, shortCircuit: true }
  }
  return nextLoad(url, context)
}

/** Absolute file URL of the built framework entry point. */
export const RURI_DIST = pathToFileURL(new URL("index.js", DIST).pathname).href
