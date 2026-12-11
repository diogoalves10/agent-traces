import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { get as httpGet } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

import {
  createTraceServer,
  isAllowedHost,
  parseServerArgs,
  resolveStaticPath,
  toSessionListItem,
} from "../../src/server/http.ts"
import type { HttpOpencodeClient } from "../../src/server/http.ts"
import { OpencodeHttpError } from "../../src/server/opencode.ts"
import { buildTrace } from "../../src/core/trace.ts"
import type { OpenCodeMessage, SessionInfo, Span } from "../../src/core/trace.ts"
import { parseCallLog } from "../../src/core/join.ts"

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, "..", "..")
const fixturesDir = join(repoRoot, "test", "fixtures")

function readFixture<T>(name: string): T {
  const text = readFileSync(join(fixturesDir, name), "utf8")
  return JSON.parse(text) as T
}

function makeFakeClient(overrides: Partial<HttpOpencodeClient> = {}): HttpOpencodeClient {
  const sessionFixture = readFixture<SessionInfo>("session.json")
  const messagesFixture = readFixture<OpenCodeMessage[]>("messages.json")
  const childFixture = readFixture<OpenCodeMessage[]>(
    "child-ses_demo00000000000000000002.json",
  )
  const base: HttpOpencodeClient = {
    async listProjects() {
      return [{ id: "p1", name: "proj" }]
    },
    async listSessions() {
      return [sessionFixture]
    },
    async getSession(_dir, id) {
      if (id === sessionFixture.id) return sessionFixture
      throw new OpencodeHttpError(404, "not found")
    },
    async getMessages(_dir, id) {
      if (id === sessionFixture.id) return messagesFixture as unknown[]
      if (id === "ses_demo00000000000000000002") return childFixture as unknown[]
      throw new OpencodeHttpError(404, "not found")
    },
    async getStatus() {
      return { [sessionFixture.id]: { type: "busy" } }
    },
  }
  return { ...base, ...overrides }
}

interface StartedServer {
  base: string
  port: number
  close(): Promise<void>
}

async function startTestServer(
  client: HttpOpencodeClient,
  publicDir: string,
  loadTraceFn?: (dir: string, id: string, now: number) => Promise<Span>,
  getCalls?: () => readonly import("../../src/core/join.ts").ProxyCall[],
): Promise<StartedServer> {
  const traceServer = createTraceServer({
    defaultDir: "C:\\default-dir",
    publicDir,
    client,
    loadTraceFn,
    ...(getCalls !== undefined ? { getCalls } : {}),
    now: () => 1796924040000,
  })
  const port = await traceServer.listen(0)
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    close: () => traceServer.close(),
  }
}

/** Raw GET (fetch refuses to override the Host header). */
function rawGet(port: number, path: string, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpGet({ hostname: "127.0.0.1", port, path, headers: { host } }, (res) => {
      const chunks: Buffer[] = []
      res.on("data", (chunk: Buffer) => chunks.push(chunk))
      res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }))
    })
    req.on("error", rejectPromise)
  })
}

async function fetchJson(url: string, init?: RequestInit): Promise<{ status: number; body: unknown; headers: Headers }> {
  const res = await fetch(url, init)
  const text = await res.text()
  let body: unknown = null
  try {
    body = JSON.parse(text) as unknown
  } catch {
    body = text
  }
  return { status: res.status, body, headers: res.headers }
}

function makePublicDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-traces-http-test-"))
  writeFileSync(join(dir, "index.html"), "<!doctype html><html lang=\"pt-PT\"><title>test</title></html>\n", "utf8")
  writeFileSync(join(dir, "app.js"), "console.log(\"ola\");\n", "utf8")
  writeFileSync(join(dir, "app.css"), "body { color: red; }\n", "utf8")
  return dir
}

// --- pure helpers ---

test("isAllowedHost accepts only 127.0.0.1/localhost with a matching port", () => {
  assert.equal(isAllowedHost("127.0.0.1:4310", 4310), true)
  assert.equal(isAllowedHost("localhost:4310", 4310), true)
  assert.equal(isAllowedHost("127.0.0.1:4310"), true)
  assert.equal(isAllowedHost("127.0.0.1:9999", 4310), false)
  assert.equal(isAllowedHost("evil.example.com:4310", 4310), false)
  assert.equal(isAllowedHost("192.168.1.5:4310", 4310), false)
  assert.equal(isAllowedHost("127.0.0.1", 4310), false)
  assert.equal(isAllowedHost("127.0.0.1:", 4310), false)
  assert.equal(isAllowedHost("127.0.0.1:abc", 4310), false)
  assert.equal(isAllowedHost("127.0.0.1:0", 4310), false)
  assert.equal(isAllowedHost("127.0.0.1:99999", 4310), false)
  assert.equal(isAllowedHost(undefined, 4310), false)
  assert.equal(isAllowedHost("", 4310), false)
  assert.equal(isAllowedHost("[::1]:4310", 4310), false)
})

test("resolveStaticPath maps / to index.html and rejects traversal", () => {
  const pub = makePublicDir()
  try {
    assert.equal(resolveStaticPath(pub, "/"), join(resolve(pub), "index.html"))
    assert.equal(resolveStaticPath(pub, "/app.js"), join(resolve(pub), "app.js"))
    assert.equal(resolveStaticPath(pub, "/../package.json"), null)
    assert.equal(resolveStaticPath(pub, "/%2e%2e/package.json"), null)
    assert.equal(resolveStaticPath(pub, "/%2E%2E%2Fpackage.json"), null)
    assert.equal(resolveStaticPath(pub, "/..\\package.json"), null)
    assert.equal(resolveStaticPath(pub, "/a/../../package.json"), null)
    assert.equal(resolveStaticPath(pub, "/%zz"), null)
  } finally {
    rmSync(pub, { recursive: true, force: true })
  }
})

test("parseServerArgs handles --port/--dir, = forms, and defaults", () => {
  assert.deepEqual(parseServerArgs([], "C:\\work"), { port: 4310, dir: "C:\\work" })
  assert.deepEqual(parseServerArgs(["--port", "5000", "--dir", "C:\\proj"], "C:\\work"), {
    port: 5000,
    dir: "C:\\proj",
  })
  assert.deepEqual(parseServerArgs(["--port=5001", "--dir=D:\\x"], "C:\\work"), {
    port: 5001,
    dir: "D:\\x",
  })
  assert.deepEqual(parseServerArgs(["--port", "abc"], "C:\\work"), { port: 4310, dir: "C:\\work" })
  assert.deepEqual(parseServerArgs(["--unknown", "1"], "C:\\work"), { port: 4310, dir: "C:\\work" })
})

test("parseServerArgs parses --calls (both forms, no default path baked in)", () => {
  assert.deepEqual(parseServerArgs(["--calls", "C:\\logs\\calls.jsonl"], "C:\\work"), {
    port: 4310,
    dir: "C:\\work",
    calls: "C:\\logs\\calls.jsonl",
  })
  assert.deepEqual(parseServerArgs(["--calls=D:\\logs\\calls.jsonl"], "C:\\work"), {
    port: 4310,
    dir: "C:\\work",
    calls: "D:\\logs\\calls.jsonl",
  })
  assert.equal(parseServerArgs([], "C:\\work").calls, undefined)
})

test("toSessionListItem shapes title/agent/model/status/created/updated and cheap totals", () => {
  const session = readFixture<Record<string, unknown>>("session.json")
  const item = toSessionListItem(session, { [session.id as string]: { type: "busy" } })
  assert.ok(item)
  assert.equal(item.id, session.id)
  assert.equal(item.title, "fixture")
  assert.equal(item.agent, "build")
  assert.equal(item.model, "demo-model")
  assert.equal(item.status, "running")
  assert.equal(item.created, 1796924026724)
  assert.equal(item.updated, 1796924037560)
  assert.equal(item.summary?.tokens.input, 16423)
  assert.equal(item.summary?.tokens.output, 221)
  assert.equal(item.cost, 0)
})

test("toSessionListItem reads idle when the session is absent from the status map", () => {
  const session = readFixture<Record<string, unknown>>("session.json")
  const idle = toSessionListItem(session, {})
  assert.equal(idle?.status, "idle")
  const busyString = toSessionListItem(session, { [session.id as string]: "busy" })
  assert.equal(busyString?.status, "running")
  const idleString = toSessionListItem(session, { [session.id as string]: "idle" })
  assert.equal(idleString?.status, "idle")
  assert.equal(toSessionListItem(null), null)
  assert.equal(toSessionListItem({ title: "sem id" }), null)
})

test("toSessionListItem prefers the last assistant message model when messages are given", () => {
  const session = readFixture<Record<string, unknown>>("session.json")
  const messages = readFixture<unknown[]>("messages.json")
  const item = toSessionListItem(session, {}, messages)
  assert.equal(item?.model, "demo-model")
})

// --- HTTP behaviour ---

test("GET / serves index.html with the HTML content type", async () => {
  const pub = makePublicDir()
  const server = await startTestServer(makeFakeClient(), pub)
  try {
    const res = await fetch(`${server.base}/`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type") ?? "", /text\/html/)
    const body = await res.text()
    assert.match(body, /test/)
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("GET /app.js and /app.css serve the right content types", async () => {
  const pub = makePublicDir()
  const server = await startTestServer(makeFakeClient(), pub)
  try {
    const js = await fetch(`${server.base}/app.js`)
    assert.equal(js.status, 200)
    assert.match(js.headers.get("content-type") ?? "", /javascript/)
    assert.match(await js.text(), /ola/)

    const css = await fetch(`${server.base}/app.css`)
    assert.equal(css.status, 200)
    assert.match(css.headers.get("content-type") ?? "", /text\/css/)
    assert.match(await css.text(), /color: red/)
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("a bad Host header gets 403 with a pt-PT JSON error", async () => {
  const pub = makePublicDir()
  const server = await startTestServer(makeFakeClient(), pub)
  try {
    const { status, body } = await rawGet(server.port, "/", "evil.example.com:4310")
    assert.equal(status, 403)
    const parsed = JSON.parse(body) as Record<string, unknown>
    assert.deepEqual(Object.keys(parsed), ["error"])
    assert.match(parsed.error as string, /Host/)
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("a Host header with the wrong port gets 403", async () => {
  const pub = makePublicDir()
  const server = await startTestServer(makeFakeClient(), pub)
  try {
    const { status } = await rawGet(server.port, "/", `127.0.0.1:${server.port + 1}`)
    assert.equal(status, 403)
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("traversal attempts (/../package.json and %2e%2e) never escape public/", async () => {
  const pub = makePublicDir()
  const server = await startTestServer(makeFakeClient(), pub)
  try {
    for (const path of ["/../package.json", "/%2e%2e/package.json", "/%2E%2E%2Fpackage.json"]) {
      const res = await fetch(`${server.base}${path}`)
      assert.ok(res.status >= 400, `${path} -> ${res.status}`)
      const text = await res.text()
      assert.ok(!text.includes("agent-traces"), `${path} leaked package.json: ${text.slice(0, 80)}`)
    }
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("GET /api/projects passes through the client result", async () => {
  const pub = makePublicDir()
  const server = await startTestServer(makeFakeClient(), pub)
  try {
    const { status, body } = await fetchJson(`${server.base}/api/projects`)
    assert.equal(status, 200)
    assert.deepEqual(body, [{ id: "p1", name: "proj" }])
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("GET /api/sessions shapes the list, running from the status map", async () => {
  const pub = makePublicDir()
  const server = await startTestServer(makeFakeClient(), pub)
  try {
    const { status, body } = await fetchJson(`${server.base}/api/sessions?dir=C%3A%5Cwork`)
    assert.equal(status, 200)
    const items = body as Array<Record<string, unknown>>
    assert.equal(items.length, 1)
    assert.equal(items[0]?.title, "fixture")
    assert.equal(items[0]?.agent, "build")
    assert.equal(items[0]?.model, "demo-model")
    assert.equal(items[0]?.status, "running")
    assert.equal(typeof items[0]?.created, "number")
    assert.equal(typeof items[0]?.summary, "object")
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("GET /api/sessions still lists sessions (idle) when the status call fails", async () => {
  const pub = makePublicDir()
  const client = makeFakeClient({
    async getStatus() {
      throw new OpencodeHttpError(0, "falhou")
    },
  })
  const server = await startTestServer(client, pub)
  try {
    const { status, body } = await fetchJson(`${server.base}/api/sessions`)
    assert.equal(status, 200)
    const items = body as Array<Record<string, unknown>>
    assert.equal(items[0]?.status, "idle")
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("GET /api/sessions/:id/trace builds the trace from the fixtures", async () => {
  const pub = makePublicDir()
  const sessionFixture = readFixture<SessionInfo>("session.json")
  const messagesFixture = readFixture<OpenCodeMessage[]>("messages.json")
  const childFixture = readFixture<OpenCodeMessage[]>("child-ses_demo00000000000000000002.json")
  const children: Record<string, OpenCodeMessage[]> = {
    ses_demo00000000000000000002: childFixture,
  }
  const loadTraceFn = async (_dir: string, _id: string, now: number): Promise<Span> =>
    buildTrace(sessionFixture, messagesFixture, children, now)
  const server = await startTestServer(makeFakeClient(), pub, loadTraceFn)
  try {
    const { status, body } = await fetchJson(
      `${server.base}/api/sessions/${sessionFixture.id}/trace?dir=C%3A%5Cwork`,
    )
    assert.equal(status, 200)
    const trace = body as Span
    assert.equal(trace.kind, "session")
    assert.equal(trace.name, "fixture")
    assert.equal(trace.children.length, 1)
    assert.equal(trace.children[0]?.kind, "turn")
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("GET /api/sessions/:id/trace joins proxy calls onto steps (T09)", async () => {
  const pub = makePublicDir()
  const sessionFixture = readFixture<SessionInfo>("session.json")
  const messagesFixture = readFixture<OpenCodeMessage[]>("messages.json")
  const childFixture = readFixture<OpenCodeMessage[]>("child-ses_demo00000000000000000002.json")
  const children: Record<string, OpenCodeMessage[]> = {
    ses_demo00000000000000000002: childFixture,
  }
  const loadTraceFn = async (_dir: string, _id: string, now: number): Promise<Span> =>
    buildTrace(sessionFixture, messagesFixture, children, now)
  const callsText = readFileSync(join(fixturesDir, "calls.jsonl"), "utf8")
  const calls = parseCallLog(callsText)
  const server = await startTestServer(makeFakeClient(), pub, loadTraceFn, () => calls)
  try {
    const { status, body } = await fetchJson(
      `${server.base}/api/sessions/${sessionFixture.id}/trace?dir=C%3A%5Cwork`,
    )
    assert.equal(status, 200)
    const trace = body as Span
    const findSteps = (node: Span): Span[] => {
      const out: Span[] = node.kind === "step" ? [node] : []
      for (const child of node.children) out.push(...findSteps(child))
      return out
    }
    const steps = findSteps(trace)
    const withReal = steps.filter((step) => step.attributes.realModel !== undefined)
    assert.ok(withReal.length >= 2, "at least the two root steps carry a real model")
    const fallbackStep = steps.find((step) => step.attributes.fallback === true)
    assert.ok(fallbackStep)
    assert.equal(fallbackStep.attributes.realModel, "demo/deepseek-v4-flash")
    assert.equal(fallbackStep.attributes.routing, "executor@offpeak")
    const failedStep = steps.find((step) => step.attributes.upstreamError !== undefined)
    assert.ok(failedStep)
    assert.match(String(failedStep.attributes.upstreamError), /demo_upstream_error/)
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("upstream 404 on the trace endpoint maps to a pt-PT 404 JSON error", async () => {
  const pub = makePublicDir()
  const loadTraceFn = async (): Promise<Span> => {
    throw new OpencodeHttpError(404, "GET /session/nope failed with HTTP 404: secret")
  }
  const server = await startTestServer(makeFakeClient(), pub, loadTraceFn)
  try {
    const { status, body } = await fetchJson(`${server.base}/api/sessions/nope/trace`)
    assert.equal(status, 404)
    assert.deepEqual(Object.keys(body as object), ["error"])
    assert.ok(!(body as { error: string }).error.includes("secret"))
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("upstream failures map to 502 with a generic pt-PT message (no leak)", async () => {
  const pub = makePublicDir()
  const client = makeFakeClient({
    async listSessions() {
      throw new OpencodeHttpError(0, "GET /session failed: boom s3cr3t")
    },
  })
  const server = await startTestServer(client, pub)
  try {
    const { status, body } = await fetchJson(`${server.base}/api/sessions`)
    assert.equal(status, 502)
    const error = (body as { error: string }).error
    assert.match(error, /OpenCode/)
    assert.ok(!error.includes("s3cr3t"))
    assert.ok(!error.includes("boom"))
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("unknown /api/ paths and missing static files are JSON 404s in pt-PT", async () => {
  const pub = makePublicDir()
  const server = await startTestServer(makeFakeClient(), pub)
  try {
    const api = await fetchJson(`${server.base}/api/nao-existe`)
    assert.equal(api.status, 404)
    assert.equal(typeof (api.body as { error?: unknown }).error, "string")

    const missing = await fetchJson(`${server.base}/nao-existe.html`)
    assert.equal(missing.status, 404)
    assert.equal(typeof (missing.body as { error?: unknown }).error, "string")
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("non-GET methods are rejected with 405", async () => {
  const pub = makePublicDir()
  const server = await startTestServer(makeFakeClient(), pub)
  try {
    const { status, body } = await fetchJson(`${server.base}/api/sessions`, { method: "POST" })
    assert.equal(status, 405)
    assert.equal(typeof (body as { error?: unknown }).error, "string")
  } finally {
    await server.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

test("server binds only to 127.0.0.1", async () => {
  const pub = makePublicDir()
  const traceServer = createTraceServer({
    defaultDir: "C:\\d",
    publicDir: pub,
    client: makeFakeClient(),
  })
  const port = await traceServer.listen(0)
  try {
    const address = traceServer.server.address()
    assert.ok(address !== null && typeof address === "object")
    assert.equal(address.address, "127.0.0.1")
    assert.equal(port, address.port)
  } finally {
    await traceServer.close()
    rmSync(pub, { recursive: true, force: true })
  }
})

// --- live SSE endpoint (T04) ---
//
// The poll/heartbeat timers are injected, so these tests never wait on
// real time: every tick is driven by invoking the captured timer
// callbacks. Between ticks, a few `setImmediate` yields let the in-flight
// async poll (fake client promises) settle before asserting.

interface FakeTimers {
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
  /** Fire every live poll timer once (intervals re-arm themselves). */
  tickPolls(): void
  tickHeartbeats(): void
  /** Milliseconds of every interval that was created, in order. */
  created: number[]
  /** Number of intervals not yet cleared. */
  active(): number
  pollInterval: number
  heartbeatInterval: number
}

function makeFakeTimers(pollInterval: number, heartbeatInterval: number): FakeTimers {
  interface Entry {
    fn: () => void
    ms: number
    active: boolean
  }
  const entries: Entry[] = []
  const created: number[] = []
  return {
    setTimer: (fn, ms) => {
      const entry: Entry = { fn, ms, active: true }
      entries.push(entry)
      created.push(ms)
      return entry
    },
    clearTimer: (handle) => {
      ;(handle as Entry).active = false
    },
    tickPolls: () => {
      for (const entry of entries) {
        if (entry.active && entry.ms === pollInterval) entry.fn()
      }
    },
    tickHeartbeats: () => {
      for (const entry of entries) {
        if (entry.active && entry.ms === heartbeatInterval) entry.fn()
      }
    },
    created,
    active: () => entries.filter((entry) => entry.active).length,
    pollInterval,
    heartbeatInterval,
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise))
  }
}

interface SseEvent {
  event: string
  data: string
}

interface SseClient {
  /** Raw text received so far. */
  text(): string
  /** Parsed `event:`/`data:` pairs received so far. */
  events(): SseEvent[]
  /** Number of `: heartbeat` comment lines received so far. */
  heartbeats(): number
  close(): void
}

function connectSse(port: number, path: string): Promise<SseClient> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpGet(
      { hostname: "127.0.0.1", port, path, headers: { accept: "text/event-stream" } },
      (res) => {
        let buf = ""
        res.setEncoding("utf8")
        res.on("data", (chunk: string) => {
          buf += chunk
        })
        const client: SseClient = {
          text: () => buf,
          events: () => {
            const out: SseEvent[] = []
            let current: string | undefined
            for (const line of buf.split("\n")) {
              if (line.startsWith("event: ")) current = line.slice("event: ".length)
              else if (line.startsWith("data: ") && current !== undefined) {
                out.push({ event: current, data: line.slice("data: ".length) })
                current = undefined
              }
            }
            return out
          },
          heartbeats: () => (buf.match(/^: heartbeat$/gm) ?? []).length,
          close: () => {
            res.destroy()
            req.destroy()
          },
        }
        resolvePromise(client)
      },
    )
    req.on("error", rejectPromise)
  })
}

interface LiveMutableState {
  sessions: unknown[]
  status: unknown
  listCalls: number
}

const LIVE_POLL_MS = 1000
const LIVE_HEARTBEAT_MS = 15_000

async function startLiveTestServer(
  state: LiveMutableState,
  loadTraceFn?: (dir: string, id: string, now: number) => Promise<Span>,
): Promise<{ base: string; port: number; timers: FakeTimers; close(): Promise<void> }> {
  const pub = makePublicDir()
  const timers = makeFakeTimers(LIVE_POLL_MS, LIVE_HEARTBEAT_MS)
  const client = makeFakeClient({
    async listSessions() {
      state.listCalls += 1
      return state.sessions
    },
    async getStatus() {
      return state.status
    },
  })
  const traceServer = createTraceServer({
    defaultDir: "C:\\default-dir",
    publicDir: pub,
    client,
    loadTraceFn,
    now: () => 1796924040000,
    livePollMs: LIVE_POLL_MS,
    liveHeartbeatMs: LIVE_HEARTBEAT_MS,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
  const port = await traceServer.listen(0)
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    timers,
    async close() {
      await traceServer.close()
      rmSync(pub, { recursive: true, force: true })
    },
  }
}

test("GET /api/live streams the initial sessions snapshot with SSE headers", async () => {
  const sessionFixture = readFixture<SessionInfo>("session.json")
  const state: LiveMutableState = {
    sessions: [sessionFixture],
    status: { [sessionFixture.id]: { type: "busy" } },
    listCalls: 0,
  }
  const server = await startLiveTestServer(state)
  let sse: SseClient | undefined
  try {
    sse = await connectSse(server.port, "/api/live?dir=C%3A%5Cwork")
    await settle()
    const events = sse.events()
    const sessionsEvents = events.filter((e) => e.event === "sessions")
    assert.equal(sessionsEvents.length, 1)
    const items = JSON.parse(sessionsEvents[0].data) as Array<Record<string, unknown>>
    assert.equal(items.length, 1)
    assert.equal(items[0]?.title, "fixture")
    assert.equal(items[0]?.status, "running")
  } finally {
    sse?.close()
    await settle()
    await server.close()
  }
})

test("GET /api/live returns text/event-stream headers", async () => {
  const sessionFixture = readFixture<SessionInfo>("session.json")
  const state: LiveMutableState = { sessions: [sessionFixture], status: {}, listCalls: 0 }
  const server = await startLiveTestServer(state)
  try {
    const res = await fetch(`${server.base}/api/live`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/)
    res.body?.cancel()
  } finally {
    await settle()
    await server.close()
  }
})

test("GET /api/live pushes updated sessions only when the list changes", async () => {
  const sessionFixture = readFixture<SessionInfo>("session.json")
  const state: LiveMutableState = {
    sessions: [sessionFixture],
    status: { [sessionFixture.id]: { type: "busy" } },
    listCalls: 0,
  }
  const server = await startLiveTestServer(state)
  let sse: SseClient | undefined
  try {
    sse = await connectSse(server.port, "/api/live")
    await settle()
    const initial = sse.events().filter((e) => e.event === "sessions").length
    assert.equal(initial, 1)

    // No change: the next poll must not emit another sessions event.
    server.timers.tickPolls()
    await settle()
    assert.equal(sse.events().filter((e) => e.event === "sessions").length, 1)

    // `time.updated` bump: the next poll pushes the new list.
    state.sessions = [
      {
        ...(sessionFixture as unknown as Record<string, unknown>),
        time: { created: 1796924026724, updated: 1796924039999 },
      },
    ]
    server.timers.tickPolls()
    await settle()
    const bumped = sse.events().filter((e) => e.event === "sessions")
    assert.equal(bumped.length, 2)
    const items = JSON.parse(bumped[1].data) as Array<Record<string, unknown>>
    assert.equal(items[0]?.updated, 1796924039999)
  } finally {
    sse?.close()
    await settle()
    await server.close()
  }
})

test("GET /api/live pushes sessions when only the status flips", async () => {
  const sessionFixture = readFixture<SessionInfo>("session.json")
  const state: LiveMutableState = {
    sessions: [sessionFixture],
    status: { [sessionFixture.id]: { type: "busy" } },
    listCalls: 0,
  }
  const server = await startLiveTestServer(state)
  let sse: SseClient | undefined
  try {
    sse = await connectSse(server.port, "/api/live")
    await settle()
    assert.equal(sse.events().filter((e) => e.event === "sessions").length, 1)

    // Same `time.updated`, but the session goes idle.
    state.status = {}
    server.timers.tickPolls()
    await settle()
    const events = sse.events().filter((e) => e.event === "sessions")
    assert.equal(events.length, 2)
    const items = JSON.parse(events[1].data) as Array<Record<string, unknown>>
    assert.equal(items[0]?.status, "idle")
  } finally {
    sse?.close()
    await settle()
    await server.close()
  }
})

test("GET /api/live emits trace events only when the watched trace changes", async () => {
  const sessionFixture = readFixture<SessionInfo>("session.json")
  const messagesFixture = readFixture<OpenCodeMessage[]>("messages.json")
  const childFixture = readFixture<OpenCodeMessage[]>(
    "child-ses_demo00000000000000000002.json",
  )
  const children: Record<string, OpenCodeMessage[]> = {
    ses_demo00000000000000000002: childFixture,
  }
  const NOW = 1796924040000
  const runningMessages = structuredClone(messagesFixture)
  const last = runningMessages[2]
  delete (last.info.time as { completed?: number }).completed
  let currentMessages = runningMessages
  const loadTraceFn = async (_dir: string, _id: string, now: number): Promise<Span> =>
    buildTrace(sessionFixture, currentMessages, children, now)

  const state: LiveMutableState = {
    sessions: [sessionFixture],
    status: { [sessionFixture.id]: { type: "busy" } },
    listCalls: 0,
  }
  const server = await startLiveTestServer(state, loadTraceFn)
  let sse: SseClient | undefined
  try {
    sse = await connectSse(server.port, `/api/live?session=${sessionFixture.id}`)
    await settle()
    const traces = () => sse?.events().filter((e) => e.event === "trace") ?? []
    assert.equal(traces().length, 1)
    const first = JSON.parse(traces()[0].data) as Span
    assert.equal(first.kind, "session")
    assert.equal(first.status, "running")

    // Same trace on the next poll: no new trace event.
    server.timers.tickPolls()
    await settle()
    assert.equal(traces().length, 1)

    // The message completes: the trace version changes and is pushed.
    currentMessages = messagesFixture
    server.timers.tickPolls()
    await settle()
    assert.equal(traces().length, 2)
    const done = JSON.parse(traces()[1].data) as Span
    assert.equal(done.status, "warning")
  } finally {
    sse?.close()
    await settle()
    await server.close()
  }
})

test("GET /api/live heartbeats every interval and stops polling after disconnect", async () => {
  const sessionFixture = readFixture<SessionInfo>("session.json")
  const state: LiveMutableState = { sessions: [sessionFixture], status: {}, listCalls: 0 }
  const server = await startLiveTestServer(state)
  let sse: SseClient | undefined
  try {
    sse = await connectSse(server.port, "/api/live")
    await settle()
    assert.ok(server.timers.active() >= 2, "poll and heartbeat intervals are running")

    server.timers.tickHeartbeats()
    await settle()
    assert.equal(sse.heartbeats(), 1)
    server.timers.tickHeartbeats()
    await settle()
    assert.equal(sse.heartbeats(), 2)

    sse.close()
    sse = undefined
    await settle()
    assert.equal(server.timers.active(), 0, "polling stops when the last client leaves")
    const callsAtStop = state.listCalls
    server.timers.tickPolls()
    await settle()
    assert.equal(state.listCalls, callsAtStop)
  } finally {
    sse?.close()
    await settle()
    await server.close()
  }
})

test("GET /api/live seeds a late joiner with the current snapshot", async () => {
  const sessionFixture = readFixture<SessionInfo>("session.json")
  const state: LiveMutableState = { sessions: [sessionFixture], status: {}, listCalls: 0 }
  const server = await startLiveTestServer(state)
  let first: SseClient | undefined
  let second: SseClient | undefined
  try {
    first = await connectSse(server.port, "/api/live")
    await settle()
    assert.equal(first.events().filter((e) => e.event === "sessions").length, 1)

    second = await connectSse(server.port, "/api/live")
    await settle()
    const seeded = second.events().filter((e) => e.event === "sessions")
    assert.equal(seeded.length, 1)
    const items = JSON.parse(seeded[0].data) as Array<Record<string, unknown>>
    assert.equal(items[0]?.title, "fixture")
  } finally {
    second?.close()
    first?.close()
    await settle()
    await server.close()
  }
})

test("GET /api/live rejects a bad Host header like every other route", async () => {
  const sessionFixture = readFixture<SessionInfo>("session.json")
  const state: LiveMutableState = { sessions: [sessionFixture], status: {}, listCalls: 0 }
  const server = await startLiveTestServer(state)
  try {
    const { status } = await rawGet(server.port, "/api/live", "evil.example.com:4310")
    assert.equal(status, 403)
  } finally {
    await settle()
    await server.close()
  }
})
