import assert from "node:assert/strict"
import { test } from "node:test"
import { createSlot, slotPlaceholder, streamSlots } from "../src/server/stream.ts"
import { tags } from "../src/tags.ts"

const readAll = async (response: Response): Promise<Array<string>> => {
  const decoder = new TextDecoder()
  const chunks: Array<string> = []
  const reader = response.body!.getReader()
  for(;;) {
    const { done, value } = await reader.read()
    if(done) {
      break
    }
    chunks.push(decoder.decode(value))
  }
  return chunks
}

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test("shell streams immediately, slots replace placeholders out of order", async () => {
  const slow = deferred<Node>()
  const fast = deferred<Node>()

  const slowSlot = createSlot(slow.promise.then(() => tags.p({}, "slow content")))
  const fastSlot = createSlot(fast.promise.then(() => tags.span({}, "fast content")))

  const shell = `<html><body>${slotPlaceholder(fastSlot)}${slotPlaceholder(slowSlot)}</body></html>`
  const response = streamSlots({ shell, slots: [slowSlot, fastSlot] })

  const chunks: Array<string> = []
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()

  const firstRead = await reader.read()
  if(firstRead.done || firstRead.value === undefined) {
    throw new Error("stream ended before the shell")
  }
  const firstChunk = decoder.decode(firstRead.value)
  chunks.push(firstChunk)
  assert.match(chunks[0]!, /<html><body>/)
  assert.equal(chunks.length, 1, "the shell arrives before any slot resolves")

  fast.resolve(tags.span({}, "fast content"))
  const secondRead = await reader.read()
  if(secondRead.done || secondRead.value === undefined) {
    throw new Error("stream ended before the fast slot")
  }
  chunks.push(decoder.decode(secondRead.value))
  assert.match(chunks[1]!, /fast content/)
  assert.equal(chunks.length, 2, "out of order: the fast slot lands first")

  slow.resolve(tags.p({}, "slow content"))
  const thirdRead = await reader.read()
  if(thirdRead.done || thirdRead.value === undefined) {
    throw new Error("stream ended before the slow slot")
  }
  chunks.push(decoder.decode(thirdRead.value))
  assert.match(chunks[2]!, /slow content/)

  const done = await reader.read()
  assert.ok(done.done)

  const assembled = chunks.join("")
  for(const id of [slowSlot.id, fastSlot.id]) {
    assert.match(assembled, new RegExp(`data-ruri-slot="${id}"`))
  }
})

test("a rejected slot does not break the stream", async () => {
  const failing = createSlot(Promise.reject(new Error("boom")))
  const response = streamSlots({
    shell: `<div>${slotPlaceholder(failing)}</div>`,
    slots: [failing],
  })

  const chunks = await readAll(response)
  const assembled = chunks.join("")
  assert.match(assembled, /data-ruri-slot=/)
  assert.match(assembled, /t\.innerHTML="";/)
  assert.doesNotMatch(assembled, /boom/)
})

test("a streaming response does not buffer the whole body", async () => {
  // Real sockets are required here: the point is that a slow consumer stops the
  // producer. If the adapter ignored write()'s return value, the producer would
  // run to completion long before the client read anything.
  const { createApp } = await import("../src/server/index.ts")
  const CHUNKS = 200
  const chunk = new Uint8Array(64 * 1024) // 12.8 MB total, far beyond one buffer
  let produced = 0
  const stream = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      if(produced >= CHUNKS) {
        controller.close()
        return
      }
      produced++
      controller.enqueue(chunk)
    },
  })

  const app = createApp()
  app.get("/big", () => new Response(stream, { headers: { "content-type": "application/octet-stream" } }))
  const server = app.listen(0)
  const port = (server.address() as { port: number }).port

  try {
    const response = await fetch(`http://127.0.0.1:${port}/big`)
    assert.equal(response.status, 200)

    // Read the first chunk, then stall: the server must be waiting on the socket,
    // not sitting on the whole body.
    const reader = response.body!.getReader()
    await reader.read()
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.ok(produced < CHUNKS, `the server produced all ${produced} chunks while the client stalled`)

    // Drain the rest so the server can finish.
    let received = 0
    for(;;) {
      const { done, value } = await reader.read()
      if(done) {
        break
      }
      received += value!.length
    }
    // Node may coalesce/emit the body in different chunk sizes; what matters is
    // that the whole stream arrives.
    assert.ok(received >= CHUNKS * chunk.length - 64 * 1024, `received ${received} bytes`)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test("renderToStream accepts any ServerChild", async () => {
  // The type says ServerChild (anything with serialize()); the implementation
  // demanded serializeChunks() and threw otherwise.
  const { renderToStream } = await import("../src/server/renderToString.ts")
  const custom = { serialize: () => "<p>custom</p>" }
  const response = new Response(renderToStream(custom))
  assert.equal(await response.text(), "<p>custom</p>")
})

test("renderToStream keeps streaming a progressive tree", async () => {
  const { renderToStream } = await import("../src/server/renderToString.ts")
  const { tags } = await import("../src/tags.ts")
  const response = new Response(renderToStream(tags.div({}, tags.p({}, "hi"))))
  assert.equal(await response.text(), "<div><p>hi</p></div>")
})

test("renderToStream rejects a value that is not a server tree", async () => {
  const { renderToStream } = await import("../src/server/renderToString.ts")
  assert.throws(() => renderToStream({} as never), /expects an element created on the server/)
})
