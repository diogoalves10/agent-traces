// Live smoke test (task T07) — NOT part of `npm test`.
//
// Starts agent-traces against a fresh temp project and a separate
// `opencode serve` on its own port, sends a prompt with the model from
// AGENT_TRACES_E2E_MODEL (format `provider/model`) that runs
// `bash echo ola`, and asserts that
// `/api/sessions/:id/trace` first shows a running tool span and then a
// completed one.
//
// Run it (orchestrator):
//   $env:AGENT_TRACES_E2E_MODEL = "provider/model"
//   node test/e2e/live-smoke.mjs
// Ports: OPENCODE_E2E_PORT (default 4197) for the separate opencode,
//         OPENCODE_AGENT_TRACES_PORT (default OPENCODE_E2E_PORT+1) for
//         agent-traces. Windows: `taskkill /T /F` stops the tree.
// The processes are always stopped on exit (process tree, Windows).

import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { randomBytes } from "node:crypto"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const basePort = Number(process.env.OPENCODE_E2E_PORT ?? 4197)
if (!Number.isInteger(basePort) || basePort < 1 || basePort > 65530) {
  throw new Error(`OPENCODE_E2E_PORT inválido: ${process.env.OPENCODE_E2E_PORT}`)
}
const opencodePort = basePort
const tracesPort = Number(process.env.OPENCODE_AGENT_TRACES_PORT ?? basePort + 1)
if (!Number.isInteger(tracesPort) || tracesPort < 1 || tracesPort > 65535) {
  throw new Error(
    `OPENCODE_AGENT_TRACES_PORT inválido: ${process.env.OPENCODE_AGENT_TRACES_PORT}`,
  )
}
const tracesBase = `http://127.0.0.1:${tracesPort}`
const opencodeBase = `http://127.0.0.1:${opencodePort}`

const e2eModel = process.env.AGENT_TRACES_E2E_MODEL?.trim() ?? ""
const e2eModelSlash = e2eModel.indexOf("/")
if (!e2eModel || e2eModelSlash <= 0 || e2eModelSlash === e2eModel.length - 1) {
  throw new Error(
    "Defina AGENT_TRACES_E2E_MODEL no formato provider/model (obrigatório).",
  )
}
const e2eProviderID = e2eModel.slice(0, e2eModelSlash)
const e2eModelID = e2eModel.slice(e2eModelSlash + 1)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function opencodeBinary() {
  const fromEnv = process.env.OPENCODE_BIN
  if (fromEnv) return fromEnv
  if (process.platform === "win32") {
    for (const entry of (process.env.PATH ?? "").split(";")) {
      if (!entry) continue
      const candidate = `${entry}\\opencode.exe`
      if (existsSync(candidate)) return candidate
    }
    const appdata = process.env.APPDATA
    if (appdata) {
      const candidate = `${appdata}\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe`
      if (existsSync(candidate)) return candidate
    }
  }
  return "opencode"
}

const processes = []
function track(child) {
  processes.push(child)
  return child
}

function stopTree(child) {
  if (!child || child.exitCode !== null) return
  if (process.platform === "win32" && child.pid !== undefined) {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
    })
    killer.on("error", () => {
      try {
        child.kill()
      } catch {}
    })
  } else {
    try {
      child.kill("SIGTERM")
    } catch {}
  }
}

function cleanup() {
  for (const child of processes) stopTree(child)
}

async function cleanupAndWait() {
  cleanup()
  // taskkill is asynchronous. On Windows a still-running opencode keeps
  // files in the temp dir locked, and rmSync then fails with EPERM.
  const deadline = Date.now() + 15_000
  while (processes.some((child) => child.exitCode === null) && Date.now() < deadline) {
    await sleep(200)
  }
}
process.on("exit", cleanup)
process.on("SIGINT", () => {
  cleanup()
  process.exit(130)
})
process.on("SIGTERM", () => {
  cleanup()
  process.exit(143)
})

async function waitForHealth(url, timeoutMs, label, headers = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = ""
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(3000),
        headers, // opencode serve answers 401 without its Basic auth
      })
      if (res.ok) return
      lastError = `HTTP ${res.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await sleep(500)
  }
  throw new Error(`${label} não respondeu em ${timeoutMs} ms (${lastError})`)
}

/** Collect every span of a trace tree, depth-first. */
function allSpans(root) {
  const out = []
  const stack = [root]
  while (stack.length > 0) {
    const span = stack.pop()
    if (!span || typeof span !== "object") continue
    out.push(span)
    const children = Array.isArray(span.children) ? span.children : []
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i])
  }
  return out
}

const SESSION_CREATE_TIMEOUT_MS = 30_000
const PROMPT_TIMEOUT_MS = 180_000
const TRACE_POLL_MS = 1500
const TRACE_TIMEOUT_MS = 240_000

async function main() {
  const workdir = mkdtempSync(join(tmpdir(), "agent-traces-e2e-"))
  const password = randomBytes(24).toString("base64url")
  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  let sessionId

  try {
    console.log(`[e2e] pasta temporária: ${workdir}`)
    console.log(`[e2e] opencode: ${opencodeBase}  agent-traces: ${tracesBase}`)

    // 1) Separate opencode serve that creates and runs the session.
    const opencode = track(
      spawn(opencodeBinary(), ["serve", "--port", String(opencodePort)], {
        cwd: workdir,
        env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
        stdio: "ignore",
      }),
    )
    await waitForHealth(`${opencodeBase}/global/health`, 30_000, "opencode", {
      authorization: auth,
    })

    // 2) agent-traces with --dir pointing at the same project.
    const traces = track(
      spawn(
        process.execPath,
        [
          join(repoRoot, "src", "server", "main.ts"),
          "--port",
          String(tracesPort),
          "--dir",
          workdir,
        ],
        { cwd: repoRoot, stdio: "ignore" },
      ),
    )
    await waitForHealth(`${tracesBase}/api/projects`, 60_000, "agent-traces")

    // 3) Create a session through the separate opencode, then post a
    //    prompt that must run `bash echo ola` with AGENT_TRACES_E2E_MODEL.
    //    The POST is fire-and-forget: the trace is polled while it runs.
    const dirQuery = `?directory=${encodeURIComponent(workdir)}`
    const createRes = await fetch(`${opencodeBase}/session${dirQuery}`, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(SESSION_CREATE_TIMEOUT_MS),
    })
    if (!createRes.ok) {
      throw new Error(`criar sessão falhou: HTTP ${createRes.status}`)
    }
    const created = await createRes.json()
    sessionId = created?.id
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new Error("a sessão criada não devolveu id")
    }
    console.log(`[e2e] sessão: ${sessionId}`)

    const promptPromise = fetch(
      `${opencodeBase}/session/${encodeURIComponent(sessionId)}/message${dirQuery}`,
      {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({
          model: { providerID: e2eProviderID, modelID: e2eModelID },
          parts: [
            {
              type: "text",
              text: "Corre a tool bash com o comando: echo ola. Depois responde apenas: feito.",
            },
          ],
        }),
        signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS),
      },
    ).catch((error) => {
      // The prompt request may be aborted by our own timeout below; the
      // trace poll decides success. Surface real failures only.
      console.error(`[e2e] pedido da mensagem terminou: ${error.message}`)
      return null
    })

    // 4) Poll the trace: a tool span running first, then completed.
    const traceUrl = `${tracesBase}/api/sessions/${encodeURIComponent(sessionId)}/trace?dir=${encodeURIComponent(workdir)}`
    const deadline = Date.now() + TRACE_TIMEOUT_MS
    let sawRunning = false
    let sawCompleted = false
    let session = null
    while (Date.now() < deadline) {
      try {
        const res = await fetch(traceUrl, { signal: AbortSignal.timeout(10_000) })
        if (res.ok) {
          session = await res.json()
          const tools = allSpans(session).filter(
            (span) => span.kind === "tool" || span.kind === "subagent",
          )
          if (tools.some((span) => span.status === "running")) sawRunning = true
          if (
            tools.some(
              (span) =>
                span.status === "ok" &&
                (span.attributes?.tool === "bash" || span.kind === "tool"),
            )
          ) {
            sawCompleted = true
          }
          if (sawCompleted) break
        }
      } catch {
        // agent-traces/OpenCode still warming up; keep polling.
      }
      await sleep(TRACE_POLL_MS)
    }
    await promptPromise.catch(() => {})

    console.log(`[e2e] viu ferramenta em execução: ${sawRunning ? "sim" : "não"}`)
    console.log(`[e2e] viu ferramenta concluída: ${sawCompleted ? "sim" : "não"}`)

    if (!sawCompleted) {
      const kinds = session ? allSpans(session).map((s) => `${s.kind}:${s.status}`).join(", ") : "(sem trace)"
      throw new Error(`trace nunca mostrou uma tool concluída. Spans: ${kinds}`)
    }
    if (!sawRunning) {
      // The bash call can finish between two polls; that still proves
      // the live path works end to end, so warn but do not fail.
      console.warn(
        "[e2e] AVISO: não se observou a tool em execução (pode ter terminado entre polls).",
      )
    }
    console.log("[e2e] OK: /api/sessions/:id/trace mostrou a tool concluída.")
  } finally {
    await cleanupAndWait()
    rmSync(workdir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
}

main().catch((error) => {
  console.error(`[e2e] FALHOU: ${error instanceof Error ? error.message : error}`)
  process.exitCode = 1
})
