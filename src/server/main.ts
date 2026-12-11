// Entry point: start our own OpenCode server, wire the HTTP API, and
// serve the local UI on 127.0.0.1 (task T03).
//
// Flags: --port <n> (default 4310), --dir <path> (default: current
// directory, used when a request has no ?dir=), --calls <path> (proxy
// call log for the T09 join; no default path is baked in). The OpenCode
// process is spawned on 127.0.0.1:4311 with a random password, which is
// never logged or sent to the browser. On SIGINT/SIGTERM/exit the
// OpenCode process tree is stopped.

import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { dirname } from "node:path"
import { startOpencode } from "./opencode.ts"
import { createTraceServer, parseServerArgs, DEFAULT_PORT, OPENCODE_PORT } from "./http.ts"

const here = dirname(fileURLToPath(import.meta.url))
const publicDir = resolve(here, "..", "..", "public")

async function main(): Promise<void> {
  const { port, dir, calls } = parseServerArgs(process.argv.slice(2), process.cwd())

  const started = await startOpencode({ port: OPENCODE_PORT, cwd: dir })

  const traceServer = createTraceServer({
    defaultDir: dir,
    publicDir,
    client: started.client,
    listenPort: port,
    ...(calls !== undefined ? { callsPath: calls } : {}),
  })

  let stopping = false
  const shutdown = async (): Promise<void> => {
    if (stopping) return
    stopping = true
    await traceServer.close().catch(() => {})
    await started.stop().catch(() => {})
  }

  process.once("SIGINT", () => {
    void shutdown().then(() => process.exit(0))
  })
  process.once("SIGTERM", () => {
    void shutdown().then(() => process.exit(0))
  })
  process.once("exit", () => {
    // Best effort on a hard exit: fire the tree kill without awaiting.
    void started.stop().catch(() => {})
  })

  const boundPort = await traceServer.listen(port)
  console.log(`agent-traces: http://127.0.0.1:${boundPort} (pasta: ${dir})`)
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`agent-traces: erro ao arrancar: ${message}`)
    process.exit(1)
  })
}

export { DEFAULT_PORT }
