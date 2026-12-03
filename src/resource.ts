import { Signal } from "./signal.ts"

export interface Resource<T> {
  /** The latest resolved value. */
  data: Signal<T | undefined>
  /** The latest rejection, cleared on each new attempt. */
  error: Signal<unknown>
  loading: Signal<boolean>
  /** Re-runs the fetcher through the same signals. */
  refetch(): Promise<void>
}

/**
 * Turns an async fetcher into reactive state:
 *
 * ```js
 * const todos = createResource(() => rpc("getTodos"))
 *
 * ul({},
 *   () => {}, // loading/error/data are plain signals - bind them directly:
 * ),
 * // e.g. li({}, todos.loading ? "loading..." : "")
 * ```
 */
export const createResource = <T>(fetcher: () => Promise<T>): Resource<T> => {
  const data = new Signal<T | undefined>(undefined)
  const error = new Signal<unknown>(undefined)
  const loading = new Signal(true)

  // Concurrent refetches must not fight each other:
  // - `loading` describes *all* requests in flight, so the last one to finish
  //   clears it, not the first;
  // - `data` / `error` describe the most recently *started* request, so a slow
  //   earlier response cannot overwrite a newer one.
  let inFlight = 0
  let generation = 0

  const load = async (): Promise<void> => {
    const request = ++generation
    inFlight++
    loading.value = true
    error.value = undefined
    try {
      const value = await fetcher()
      if(request === generation) {
        data.value = value
      }
    } catch (cause) {
      if(request === generation) {
        error.value = cause
      }
    } finally {
      inFlight--
      loading.value = inFlight > 0
    }
  }

  void load()

  return {
    data,
    error,
    loading,
    refetch: async (): Promise<void> => {
      await load()
    },
  }
}
