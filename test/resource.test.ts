// createResource: concurrent refetches must not corrupt the exposed state.
import assert from "node:assert/strict"
import { test } from "node:test"
import { createResource } from "../src/index.ts"

interface Deferred<T> {
  fetcher: () => Promise<T>
  /** Settle the `index`-th request (0 = the initial load). */
  settle(index: number, outcome: { value?: T, error?: unknown }): void
}

const deferred = <T>(): Deferred<T> => {
  const requests: Array<{ resolve: (value: T) => void, reject: (cause: unknown) => void }> = []
  return {
    fetcher: () => new Promise<T>((resolve, reject) => {
      requests.push({ resolve, reject })
    }),
    settle(index, outcome) {
      const request = requests[index]
      if(request === undefined) {
        throw new Error(`no request #${index}`)
      }
      if("error" in outcome) {
        request.reject(outcome.error)
      } else {
        request.resolve(outcome.value as T)
      }
    },
  }
}

/** Lets every `await` inside createResource run. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

test("loading stays true until every in-flight request settles", async () => {
  const pending = deferred<string>()
  const resource = createResource(pending.fetcher)
  assert.equal(resource.loading.peek(), true)

  void resource.refetch()
  void resource.refetch()
  assert.equal(resource.loading.peek(), true)

  pending.settle(2, { value: "second" })
  await flush()
  assert.equal(resource.loading.peek(), true, "two requests are still running")

  pending.settle(0, { value: "initial" })
  await flush()
  assert.equal(resource.loading.peek(), true, "one request is still running")

  pending.settle(1, { value: "first" })
  await flush()
  assert.equal(resource.loading.peek(), false, "all requests settled")
})

test("a slow earlier response cannot overwrite a newer one", async () => {
  const pending = deferred<string>()
  const resource = createResource(pending.fetcher)

  void resource.refetch()
  void resource.refetch()

  pending.settle(2, { value: "new" })
  await flush()
  assert.equal(resource.data.peek(), "new")

  pending.settle(1, { value: "stale" })
  await flush()
  assert.equal(resource.data.peek(), "new", "the newest request owns the data")
})

test("an error from a superseded request is not published", async () => {
  const pending = deferred<string>()
  const resource = createResource(pending.fetcher)

  void resource.refetch()
  void resource.refetch()

  pending.settle(1, { error: new Error("first failed") })
  await flush()
  assert.equal(resource.error.peek(), undefined, "a superseded failure is not published")
  assert.equal(resource.loading.peek(), true, "the newer request is still running")

  pending.settle(2, { value: "ok" })
  await flush()
  assert.equal(resource.data.peek(), "ok")
})

test("the initial load follows the same rules", async () => {
  const pending = deferred<string>()
  const resource = createResource(pending.fetcher)
  pending.settle(0, { value: "initial" })
  await flush()
  assert.equal(resource.data.peek(), "initial")
  assert.equal(resource.loading.peek(), false)
})
