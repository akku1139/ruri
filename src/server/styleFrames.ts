// Per-render style frames for the server: a registry that follows an async render
// across its awaits, so two requests cannot observe each other's rules.
//
// This module is part of `ruri/server` on purpose. `ruri` itself is loaded by the
// browser, where `node:async_hooks` does not exist.
import { AsyncLocalStorage } from "node:async_hooks"
import { setStyleFrameStore } from "../css.ts"

const frames = new AsyncLocalStorage<Map<string, string>>()

setStyleFrameStore({
  run: (registry, fn) => frames.run(registry, fn),
  current: () => frames.getStore(),
})
