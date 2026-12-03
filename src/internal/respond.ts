import type * as http from "node:http"

/** Resolves once the socket has drained enough to accept more bytes. */
const waitForDrain = (response: http.ServerResponse): Promise<void> => new Promise((resolve) => {
  const onDrain = (): void => {
    response.off("error", onError)
    resolve()
  }
  const onError = (): void => {
    // A dead client must not leave the response loop hanging.
    response.off("drain", onDrain)
    resolve()
  }
  response.once("drain", onDrain)
  response.once("error", onError)
})

export const respond = async (response: http.ServerResponse, result: Response | string): Promise<void> => {
  if(typeof result === "string") {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    response.end(result)
    return
  }

  const headers: Record<string, string> = {}
  result.headers.forEach((value, key) => {
    headers[key] = value
  })
  response.writeHead(result.status, headers)

  const body = result.body
  if(body === null) {
    response.end()
    return
  }
  // Respect backpressure: write() returns false when the socket buffer is full,
  // and reading on regardless would buffer the whole body in memory.
  const reader = body.getReader()
  for(;;) {
    const { done, value } = await reader.read()
    if(done) {
      break
    }
    if(!response.write(value)) {
      await waitForDrain(response)
    }
  }
  response.end()
}
