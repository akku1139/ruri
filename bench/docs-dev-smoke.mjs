// Dev-server smoke test.
//
// `docs/serve.ts` renders pages from markdown per request and serves the built
// framework bundle to the playgrounds. Both are easy to break by moving files
// around (it previously pointed at `../../dist`, which does not exist), and the
// failure mode is a crashed server rather than a wrong page.
import { spawn } from "node:child_process"

const PORT = Number(process.env.PORT ?? 4399)
const BASE = `http://127.0.0.1:${PORT}`

const child = spawn(process.execPath, ["serve.ts"], {
  cwd: new URL("../docs/", import.meta.url),
  env: { ...process.env, PORT: String(PORT) },
  stdio: ["ignore", "pipe", "pipe"],
})

let stderr = ""
child.stderr.on("data", (chunk) => {
  stderr += String(chunk)
})

/** Waits until the server answers, or fails with the server's own output. */
const waitForServer = async (timeoutMs) => {
  const deadline = Date.now() + timeoutMs
  while(Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/`)
      if(response.status < 500) {
        return
      }
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`dev server did not start within ${timeoutMs}ms\n${stderr}`)
}

const results = []
const check = async (name, fn) => {
  try {
    const [ok, detail] = await fn()
    results.push([name, ok])
    console.error(`${ok ? "✔" : "✖"} ${name}${ok ? "" : ` — ${detail}`}`)
  } catch(error) {
    results.push([name, false])
    console.error(`✖ ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

try {
  await waitForServer(15000)

  // Every entry URL must be served (and must not be a 404 page).
  await check("/ serves the docs index", async () => {
    const response = await fetch(`${BASE}/`)
    const html = await response.text()
    return [response.status === 200 && html.includes('id="content"') && html.length > 1000, `status ${response.status}, ${html.length} bytes`]
  })

  for(const path of ["/index.html", "/lists", "/lists.html", "/lists/"]) {
    await check(`${path} serves a page`, async () => {
      const response = await fetch(`${BASE}${path}`)
      const html = await response.text()
      return [response.status === 200 && html.includes('id="content"'), `status ${response.status}`]
    })
  }

  // The playgrounds import the built bundle through the import map.
  await check("/ruri/index.js serves the built framework", async () => {
    const response = await fetch(`${BASE}/ruri/index.js`)
    const body = await response.text()
    return [response.status === 200 && body.includes("export"), `status ${response.status}`]
  })

  await check("/styles.css is served", async () => {
    const response = await fetch(`${BASE}/styles.css`)
    return [response.status === 200, `status ${response.status}`]
  })

  await check("/client.js is served as JavaScript", async () => {
    const response = await fetch(`${BASE}/client.js`)
    const body = await response.text()
    return [response.status === 200 && body.includes("createRouter"), `status ${response.status}`]
  })
} catch(error) {
  console.error(`✖ dev server unavailable — ${error instanceof Error ? error.message : String(error)}`)
  results.push(["dev server starts", false])
} finally {
  child.kill("SIGTERM")
}

for(const [name, ok] of results) {
  if(!ok) {
    console.error(`docs dev smoke failed: ${name}`)
    process.exitCode = 1
  }
}
