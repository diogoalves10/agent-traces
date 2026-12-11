// Local HTTP server and JSON API for agent-traces (tasks T03, T04).
//
// Binds only to 127.0.0.1, rejects requests whose Host header is not
// 127.0.0.1:<port> / localhost:<port> (DNS rebinding protection), serves
// the static UI from public/, and proxies session data from OpenCode
// through the injected client and trace loader. UI-facing error messages
// are pt-PT JSON { "error": "<message>" }; the OpenCode password is never
// logged or sent to the browser. `GET /api/live?dir=&session=` streams
// Server-Sent Events (`sessions` and `trace` events) while at least one
// client is connected, polling OpenCode every 1.5 s and heartbeating
// every 15 s (both injectable for tests).

import { createServer } from "node:http"
import type { IncomingMessage, Server, ServerResponse } from "node:http"
import { readFile } from "node:fs/promises"
import { extname, join, resolve, sep } from "node:path"
import { loadTrace, OpencodeHttpError } from "./opencode.ts"
import type { OpencodeClient } from "./opencode.ts"
import { buildTrace, summarize } from "../core/trace.ts"
import type { OpenCodeMessage, SessionInfo, Span } from "../core/trace.ts"
import { changedSessions, traceVersion } from "../core/live.ts"
import type { LiveSessionLike } from "../core/live.ts"
import { attachCallsToTrace } from "../core/join.ts"
import type { ProxyCall } from "../core/join.ts"
import { CallsReader } from "./calls.ts"

export const DEFAULT_PORT = 4310
export const DEFAULT_OPENCODE_PORT = 4311

/** Port of the OpenCode server this process spawns (fixed, per AGENTS.md). */
export const OPENCODE_PORT = 4311

const JSON_CONTENT_TYPE = "application/json; charset=utf-8"
const CACHE_CONTROL = "no-cache"

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
}

/** The slice of the OpenCode client this server needs. */
export interface HttpOpencodeClient {
  listProjects(dir?: string): Promise<unknown>
  listSessions(dir: string): Promise<unknown[]>
  getSession(dir: string, id: string): Promise<unknown>
  getMessages(dir: string, id: string): Promise<unknown[]>
  getStatus(dir: string): Promise<unknown>
}

/**
 * Loads a built trace for one session. Injectable so unit tests can fake
 * OpenCode. The default wraps `loadTrace(client, dir, id, now, buildTrace)`
 * from `opencode.ts`/`trace.ts`.
 */
export type LoadTraceFn = (dir: string, sessionID: string, now: number) => Promise<Span>

export interface TraceServerOptions {
  /** Directory used when a request has no `?dir=` (default: server's cwd). */
  defaultDir: string
  /** Public directory for static files. Required. */
  publicDir: string
  /** OpenCode client (faked in tests). */
  client: HttpOpencodeClient
  /** Trace loader. Defaults to `loadTrace(client, …, buildTrace)`. */
  loadTraceFn?: LoadTraceFn
  /**
   * Proxy calls log path (`--calls`, task T09). No default path is baked
   * in: without it (or with an unreadable file) traces are served exactly
   * as before, just without proxy attributes on steps.
   */
  callsPath?: string
  /**
   * Proxy calls for the join. When given (tests), this list is used
   * instead of tailing `callsPath`; re-read on every trace request so a
   * test can change it between requests.
   */
  getCalls?: () => readonly ProxyCall[] | Promise<readonly ProxyCall[]>
  /** When given, the Host check requires this exact port. */
  listenPort?: number
  /** Clock, injectable for tests. Defaults to `Date.now`. */
  now?: () => number
  /** Poll interval for `/api/live` while clients are connected (default 1500 ms). */
  livePollMs?: number
  /** Heartbeat comment interval for `/api/live` (default 15000 ms). */
  liveHeartbeatMs?: number
  /**
   * Timer factory for `/api/live`, injectable so tests can drive polling
   * and heartbeats with a fake clock. Defaults to the real timers.
   */
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface TraceServer {
  /** The underlying node:http server (listening or not). */
  readonly server: Server
  /** Bound port (valid after `listen()` resolves). */
  readonly port: number
  /** Start listening on 127.0.0.1:`port` (default 4310). Resolves when ready. */
  listen(port?: number): Promise<number>
  /** Stop listening and close. Resolves when closed. */
  close(): Promise<void>
}

// --- pt-PT error messages (UI-facing) ---

function msgNotFound(what: string): string {
  return `Não foi encontrado: ${what}`
}

const MSG_FORBIDDEN_HOST = "Acesso recusado: cabeçalho Host inválido."
const MSG_BAD_REQUEST = "Pedido inválido."
const MSG_NOT_FOUND = "Não foi encontrado."
const MSG_METHOD_NOT_ALLOWED = "Método não permitido."
const MSG_UPSTREAM = "Não foi possível contactar o OpenCode."
const MSG_INTERNAL = "Erro interno do servidor."

// --- small helpers for untrusted JSON values ---

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

/**
 * Validate the Host header (DNS rebinding protection, AGENTS.md rule 5).
 * Only `127.0.0.1:<port>` and `localhost:<port>` are accepted. When the
 * server is listening, the port must match the bound port; before that,
 * the port just has to be a valid TCP port number. A missing Host header
 * is rejected.
 */
export function isAllowedHost(host: string | undefined, expectedPort?: number): boolean {
  if (host === undefined || host.length === 0) return false
  const colon = host.lastIndexOf(":")
  if (colon <= 0) return false
  const name = host.slice(0, colon).toLowerCase()
  if (name !== "127.0.0.1" && name !== "localhost") return false
  const portText = host.slice(colon + 1)
  if (!/^\d+$/.test(portText)) return false
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return false
  if (expectedPort !== undefined) return port === expectedPort
  return true
}

/**
 * Resolve a raw (still percent-encoded) URL pathname against the public
 * directory. Returns the absolute file path, or `null` when the request
 * is malformed or tries to escape the public directory (traversal,
 * encoded `..`, absolute paths, backslashes on any platform). `"/"` and
 * `""` map to `index.html`.
 */
export function resolveStaticPath(publicDir: string, rawPathname: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    return null
  }
  if (decoded.length === 0 || decoded === "/") decoded = "/index.html"
  // Reject anything that could escape on Windows or POSIX, before joining.
  if (decoded.includes("\\") || decoded.includes("\0")) return null
  const segments = decoded.split("/").filter((s) => s.length > 0)
  for (const segment of segments) {
    if (segment === "." || segment === "..") return null
  }
  const root = resolve(publicDir)
  const target = resolve(join(root, ...segments))
  if (target !== root && !target.startsWith(root + sep)) return null
  return target
}

function isInsidePublicDir(publicDir: string, target: string): boolean {
  const root = resolve(publicDir)
  const resolved = resolve(target)
  return resolved === root || resolved.startsWith(root + sep)
}

function contentTypeFor(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream"
}

// --- session list shaping ---

interface SessionListItem {
  id: string
  title?: string
  agent?: string
  model?: string
  status: "running" | "idle"
  created?: number
  updated?: number
  // Cheap totals from the session's own counters; undefined when OpenCode
  // did not report them. `duration` is updated - created, when known.
  summary?: ReturnType<typeof summarize>
  duration?: number
  tokens?: unknown
  cost?: number
  parentID?: string
  directory?: string
  projectID?: string
  [key: string]: unknown
}

interface SessionStatusMap {
  [sessionID: string]: unknown
}

/**
 * Normalise `GET /session/status` output into an id -> status record.
 * Tolerates a couple of plausible shapes: an object map (the documented
 * one), a bare array of session ids, or an array of `{id, status}`-like
 * objects. Anything else yields an empty map (everything reads idle).
 */
function normalizeStatusMap(raw: unknown): SessionStatusMap {
  if (Array.isArray(raw)) {
    const map: SessionStatusMap = {}
    for (const entry of raw) {
      if (typeof entry === "string") map[entry] = "running"
      else if (isRecord(entry) && typeof entry.id === "string") map[entry.id] = entry
    }
    return map
  }
  if (isRecord(raw)) return raw as SessionStatusMap
  return {}
}

function statusOf(statusMap: SessionStatusMap, id: string): "running" | "idle" {
  const entry = statusMap[id]
  if (entry === undefined) return "idle"
  if (typeof entry === "string") return entry.toLowerCase() === "idle" ? "idle" : "running"
  if (isRecord(entry)) {
    const type = str(entry.type) ?? str(entry.status)
    if (type !== undefined) return type.toLowerCase() === "idle" ? "idle" : "running"
  }
  // An entry exists in the map but has no readable status: treat the
  // presence of the entry itself as "busy" (OpenCode only lists sessions
  // with a live status).
  return "running"
}

/**
 * Shape one session record for `GET /api/sessions`.
 *
 * - `title`/`agent` come from the session itself (then `model` below).
 * - `model` is the `modelID` of the last assistant message when messages
 *   are given, falling back to the session's own model. Callers pass
 *   messages only when cheap data is already at hand; this server layers
 *   `GET /api/sessions` stays free of per-session message fetches, so in
 *   practice the session model is used. The parameter keeps the helper
 *   testable and ready for a future cheap path.
 * - `status` is `running` when the status map marks the session busy
 *   (or unreadable), else `idle`.
 * - `summary` exposes the session's own counters (tokens/cost) in the
 *   same shape as `summarize()`, without fetching messages.
 * - Child sessions (`parentID` set) are still returned (the UI filters
 *   them out); `children` data is never fetched in the list call.
 */
export function toSessionListItem(
  rawSession: unknown,
  statusMap: SessionStatusMap = {},
  messages?: unknown[],
): SessionListItem | null {
  if (!isRecord(rawSession)) return null
  const id = str(rawSession.id)
  if (id === undefined) return null

  let model: string | undefined
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i]
      if (!isRecord(message)) continue
      const info = message.info
      if (!isRecord(info) || info.role !== "assistant") continue
      model = str(info.modelID) ?? str(isRecord(info.model) ? info.model.modelID : undefined)
      if (model !== undefined) break
    }
  }
  if (model === undefined) {
    model =
      str(isRecord(rawSession.model) ? rawSession.model.id : undefined) ??
      str(rawSession.modelID)
  }

  const created = num(isRecord(rawSession.time) ? rawSession.time.created : undefined)
  const updated = num(isRecord(rawSession.time) ? rawSession.time.updated : undefined)

  const item: SessionListItem = {
    id,
    status: statusOf(statusMap, id),
  }
  const title = str(rawSession.title)
  if (title !== undefined) item.title = title
  const agent = str(rawSession.agent)
  if (agent !== undefined) item.agent = agent
  if (model !== undefined) item.model = model
  if (created !== undefined) item.created = created
  if (updated !== undefined) item.updated = updated
  if (created !== undefined && updated !== undefined) {
    item.duration = Math.max(0, updated - created)
  }
  const parentID = str(rawSession.parentID)
  if (parentID !== undefined) item.parentID = parentID
  const directory = str(rawSession.directory)
  if (directory !== undefined) item.directory = directory
  const projectID = str(rawSession.projectID)
  if (projectID !== undefined) item.projectID = projectID

  // Cheap totals from the session's own counters (no message fetch).
  const tokens = isRecord(rawSession.tokens) ? rawSession.tokens : undefined
  const cost = num(rawSession.cost)
  if (cost !== undefined) item.cost = cost
  if (tokens !== undefined) item.tokens = tokens
  if (tokens !== undefined || cost !== undefined) {
    item.summary = {
      duration: item.duration ?? 0,
      tokens: {
        total: num(tokens?.total) ?? 0,
        input: num(tokens?.input) ?? 0,
        output: num(tokens?.output) ?? 0,
        reasoning: num(tokens?.reasoning) ?? 0,
        cacheRead: num(isRecord(tokens?.cache) ? tokens.cache.read : undefined) ?? 0,
        cacheWrite: num(isRecord(tokens?.cache) ? tokens.cache.write : undefined) ?? 0,
      },
      cost: cost ?? 0,
      toolCalls: 0,
      errors: 0,
      warnings: 0,
    }
  } else if (Array.isArray(messages)) {
    // No session counters, but messages are already in hand: build a
    // trace just for its totals. This path is not used by the list
    // endpoint (which avoids per-session fetches); it keeps the helper
    // complete for callers that already hold the messages.
    try {
      const trace = buildTrace(
        rawSession as unknown as SessionInfo,
        messages as OpenCodeMessage[],
        {},
        Date.now(),
      )
      item.summary = summarize(trace)
    } catch {
      // Shaping must never fail the whole list.
    }
  }

  return item
}

// --- HTTP plumbing ---

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": JSON_CONTENT_TYPE,
    "content-length": Buffer.byteLength(text),
    "cache-control": CACHE_CONTROL,
  })
  res.end(text)
}

function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message })
}

function sendFile(res: ServerResponse, filePath: string, body: Buffer): void {
  res.writeHead(200, {
    "content-type": contentTypeFor(filePath),
    "content-length": body.length,
    "cache-control": CACHE_CONTROL,
  })
  res.end(body)
}

function upstreamStatus(error: unknown): number {
  if (error instanceof OpencodeHttpError && error.status >= 400 && error.status < 600) {
    return error.status
  }
  return 502
}

function upstreamErrorMessage(error: unknown): string {
  // Never echo the OpenCode error verbatim (it may contain paths or the
  // scrubbed password marker based on upstream data); keep it pt-PT and
  // generic. A 404 from OpenCode means the session does not exist.
  if (error instanceof OpencodeHttpError && error.status === 404) {
    return MSG_NOT_FOUND
  }
  return MSG_UPSTREAM
}

export function createTraceServer(options: TraceServerOptions): TraceServer {
  const { defaultDir, publicDir, client } = options
  const nowFn: () => number = options.now ?? (() => Date.now())
  const baseLoadTraceFn: LoadTraceFn =
    options.loadTraceFn ??
    ((dir, sessionID, now) =>
      loadTrace(
        client,
        dir,
        sessionID,
        now,
        (session, messages, children, at) =>
          buildTrace(
            session as SessionInfo,
            messages as OpenCodeMessage[],
            children as Record<string, OpenCodeMessage[]>,
            at,
          ),
      ))

  // Proxy-call join (T09). The reader tails `--calls` (+ `.1`) with a
  // kept offset and a 50 MB cap; any failure leaves the trace untouched.
  const callsReader =
    options.callsPath !== undefined && options.callsPath.length > 0
      ? new CallsReader({ path: options.callsPath })
      : undefined
  async function currentCalls(): Promise<ProxyCall[]> {
    try {
      if (options.getCalls !== undefined) {
        const list = await options.getCalls()
        return Array.isArray(list) ? [...list] : []
      }
      if (callsReader !== undefined) return await callsReader.readCalls()
    } catch {
      // Missing/unreadable log: the trace works as before.
    }
    return []
  }
  const loadTraceFn: LoadTraceFn = async (dir, sessionID, now) => {
    const trace = await baseLoadTraceFn(dir, sessionID, now)
    const calls = await currentCalls()
    if (calls.length === 0) return trace
    try {
      attachCallsToTrace(trace, calls)
    } catch {
      // Joining must never fail the trace itself.
    }
    return trace
  }

  let boundPort: number | undefined = options.listenPort

  const livePollMs =
    options.livePollMs !== undefined && Number.isFinite(options.livePollMs) && options.livePollMs > 0
      ? options.livePollMs
      : 1500
  const liveHeartbeatMs =
    options.liveHeartbeatMs !== undefined &&
    Number.isFinite(options.liveHeartbeatMs) &&
    options.liveHeartbeatMs > 0
      ? options.liveHeartbeatMs
      : 15000
  const setTimer: (fn: () => void, ms: number) => unknown =
    options.setTimer ?? ((fn, ms) => setInterval(fn, ms))
  const clearTimer: (handle: unknown) => void =
    options.clearTimer ??
    ((handle) => {
      clearInterval(handle as ReturnType<typeof setInterval>)
    })

  function dirFrom(url: URL): string {
    const dir = url.searchParams.get("dir")
    return dir !== null && dir.length > 0 ? dir : defaultDir
  }

  async function handleProjects(res: ServerResponse, url: URL): Promise<void> {
    const dir = url.searchParams.get("dir")
    try {
      const projects = await client.listProjects(dir !== null && dir.length > 0 ? dir : undefined)
      sendJson(res, 200, projects)
    } catch (error) {
      sendError(res, upstreamStatus(error), upstreamErrorMessage(error))
    }
  }

  async function handleSessions(res: ServerResponse, url: URL): Promise<void> {
    const dir = dirFrom(url)
    let sessions: unknown[]
    try {
      sessions = await client.listSessions(dir)
    } catch (error) {
      sendError(res, upstreamStatus(error), upstreamErrorMessage(error))
      return
    }
    // Status is best-effort: a failure here must not fail the list.
    let statusMap: SessionStatusMap = {}
    try {
      statusMap = normalizeStatusMap(await client.getStatus(dir))
    } catch {
      statusMap = {}
    }
    const items = sessions
      .map((session) => toSessionListItem(session, statusMap))
      .filter((item): item is SessionListItem => item !== null)
    sendJson(res, 200, items)
  }

  async function handleTrace(res: ServerResponse, url: URL, sessionID: string): Promise<void> {
    if (sessionID.length === 0) {
      sendError(res, 404, MSG_NOT_FOUND)
      return
    }
    const dir = dirFrom(url)
    try {
      const trace = await loadTraceFn(dir, sessionID, nowFn())
      sendJson(res, 200, trace)
    } catch (error) {
      sendError(res, upstreamStatus(error), upstreamErrorMessage(error))
    }
  }

  async function handleStatic(res: ServerResponse, rawPathname: string): Promise<void> {
    const filePath = resolveStaticPath(publicDir, rawPathname)
    if (filePath === null || !isInsidePublicDir(publicDir, filePath)) {
      sendError(res, 403, MSG_BAD_REQUEST)
      return
    }
    let body: Buffer
    try {
      body = await readFile(filePath)
    } catch {
      sendError(res, 404, MSG_NOT_FOUND)
      return
    }
    sendFile(res, filePath, body)
  }

  // --- live updates over SSE (T04) ---
  //
  // One shared poll loop serves every connected client. It starts when the
  // first client connects and stops when the last one leaves (or when the
  // server closes). Each tick lists the sessions of every watched
  // directory, pushes a `sessions` event to the clients watching that
  // directory when the shaped list changed, and pushes a `trace` event to
  // the clients watching a session whose trace version changed. A
  // heartbeat comment keeps proxies/browsers from timing the stream out.

  interface LiveClient {
    res: ServerResponse
    dir: string
    session: string | undefined
    closed: boolean
  }

  const liveClients = new Set<LiveClient>()
  let livePollTimer: unknown = undefined
  let liveHeartbeatTimer: unknown = undefined
  let livePolling = false
  let liveClosed = false
  // Last sent list per directory (shaped items, for SSE consumers and to
  // seed late joiners) plus stamps built from those items for change
  // detection. Stamps come from the shaped items so the status derived
  // from the status map participates (raw OpenCode records have no
  // `status` field). Cleared once the last client disconnects, so a
  // reconnecting client always gets a fresh snapshot.
  const liveSessionsCache = new Map<string, { items: unknown[]; stamps: LiveSessionLike[] }>()
  // Last pushed trace version per directory+session key.
  const liveTraceVersions = new Map<string, string>()
  const liveKey = (dir: string, sessionID: string): string => `${dir} ${sessionID}`

  function writeSse(res: ServerResponse, text: string): void {
    try {
      res.write(text)
    } catch {
      // Client went away mid-write; the close handler cleans up.
    }
  }

  function writeSseEvent(res: ServerResponse, event: string, data: unknown): void {
    writeSse(res, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  async function liveTick(): Promise<void> {
    if (liveClosed || livePolling) return
    livePolling = true
    try {
      const dirs = new Set<string>()
      for (const c of liveClients) dirs.add(c.dir)

      for (const dir of dirs) {
        if (liveClosed) break
        let sessions: unknown[]
        try {
          sessions = await client.listSessions(dir)
        } catch {
          continue
        }
        let statusMap: SessionStatusMap = {}
        try {
          statusMap = normalizeStatusMap(await client.getStatus(dir))
        } catch {
          statusMap = {}
        }
        const items = sessions
          .map((session) => toSessionListItem(session, statusMap))
          .filter((item): item is SessionListItem => item !== null)
        // Change detection runs on stamps built from the shaped items
        // (`updated` + status), so status flips from the status map count
        // as changes even when `time.updated` is unchanged.
        const stamps = items.map((item) => ({
          id: item.id,
          updated: item.updated,
          status: item.status,
        }))
        const previous = liveSessionsCache.get(dir)
        liveSessionsCache.set(dir, { items, stamps })
        const changed = changedSessions(previous?.stamps ?? [], stamps)
        if (previous === undefined || changed.length > 0) {
          for (const c of liveClients) {
            if (c.dir === dir && !c.closed) writeSseEvent(c.res, "sessions", items)
          }
        }

        // Trace events for the sessions watched in this directory.
        const watched = new Set<string>()
        for (const c of liveClients) {
          if (c.dir === dir && c.session !== undefined && c.session.length > 0) {
            watched.add(c.session)
          }
        }
        for (const sessionID of watched) {
          if (liveClosed) break
          let trace: Span
          try {
            trace = await loadTraceFn(dir, sessionID, nowFn())
          } catch {
            continue
          }
          const version = traceVersion(trace)
          const key = liveKey(dir, sessionID)
          if (liveTraceVersions.get(key) !== version) {
            liveTraceVersions.set(key, version)
            for (const c of liveClients) {
              if (c.dir === dir && c.session === sessionID && !c.closed) {
                writeSseEvent(c.res, "trace", trace)
              }
            }
          }
        }
      }
    } finally {
      livePolling = false
    }
  }

  function startLiveLoop(): void {
    if (liveClosed || livePollTimer !== undefined) return
    livePollTimer = setTimer(() => {
      void liveTick()
    }, livePollMs)
    liveHeartbeatTimer = setTimer(() => {
      for (const c of liveClients) {
        if (!c.closed) writeSse(c.res, ": heartbeat\n\n")
      }
    }, liveHeartbeatMs)
    void liveTick()
  }

  function stopLiveLoop(): void {
    if (livePollTimer !== undefined) {
      clearTimer(livePollTimer)
      livePollTimer = undefined
    }
    if (liveHeartbeatTimer !== undefined) {
      clearTimer(liveHeartbeatTimer)
      liveHeartbeatTimer = undefined
    }
  }

  function handleLive(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const dir = dirFrom(url)
    const sessionParam = url.searchParams.get("session")
    const session = sessionParam !== null && sessionParam.length > 0 ? sessionParam : undefined

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    })
    // Flush headers immediately so the client sees the stream is open.
    if (typeof res.flushHeaders === "function") res.flushHeaders()

    const entry: LiveClient = { res, dir, session, closed: false }
    liveClients.add(entry)
    startLiveLoop()

    // Seed a client that joins an already-running poll loop with the
    // last sent snapshot; otherwise it would wait for the next change
    // (and the poll loop only ticks again after `livePollMs`).
    const cached = liveSessionsCache.get(dir)
    if (cached !== undefined) writeSseEvent(res, "sessions", cached.items)

    const detach = (): void => {
      if (entry.closed) return
      entry.closed = true
      liveClients.delete(entry)
      if (liveClients.size === 0) {
        stopLiveLoop()
        // Forget cached snapshots: the next client that connects starts a
        // fresh poll loop and must receive an initial snapshot even
        // though nothing changed since the previous disconnect.
        liveSessionsCache.clear()
        liveTraceVersions.clear()
      }
    }
    res.on("close", detach)
    req.on("close", detach)
  }

  const server = createServer((req, res) => {
    void (async (): Promise<void> => {
      try {
        // Host check first (AGENTS.md rule 5): DNS rebinding protection.
        const host = req.headers.host
        if (!isAllowedHost(host, boundPort)) {
          sendError(res, 403, MSG_FORBIDDEN_HOST)
          return
        }

        const method = req.method ?? "GET"
        if (method !== "GET" && method !== "HEAD") {
          res.setHeader("allow", "GET, HEAD")
          sendError(res, 405, MSG_METHOD_NOT_ALLOWED)
          return
        }

        let url: URL
        try {
          url = new URL(req.url ?? "/", "http://127.0.0.1")
        } catch {
          sendError(res, 400, MSG_BAD_REQUEST)
          return
        }

        const pathname = url.pathname

        if (pathname === "/api/projects") {
          await handleProjects(res, url)
          return
        }
        if (pathname === "/api/sessions") {
          await handleSessions(res, url)
          return
        }
        if (pathname === "/api/live") {
          handleLive(req, res, url)
          return
        }
        const traceMatch = /^\/api\/sessions\/([^/]+)\/trace$/.exec(pathname)
        if (traceMatch !== null) {
          let sessionID: string
          try {
            sessionID = decodeURIComponent(traceMatch[1])
          } catch {
            sendError(res, 400, MSG_BAD_REQUEST)
            return
          }
          await handleTrace(res, url, sessionID)
          return
        }
        if (pathname.startsWith("/api/")) {
          sendError(res, 404, MSG_NOT_FOUND)
          return
        }

        await handleStatic(res, pathname)
      } catch {
        if (!res.headersSent) sendError(res, 500, MSG_INTERNAL)
        else res.end()
      }
    })()
  })

  const traceServer: TraceServer = {
    server,
    get port(): number {
      const address = server.address()
      if (address !== null && typeof address === "object") return address.port
      return boundPort ?? DEFAULT_PORT
    },
    listen(port: number = DEFAULT_PORT): Promise<number> {
      return new Promise((resolvePromise, rejectPromise) => {
        const onError = (error: Error): void => rejectPromise(error)
        server.once("error", onError)
        server.listen(port, "127.0.0.1", () => {
          server.removeListener("error", onError)
          const address = server.address()
          boundPort =
            address !== null && typeof address === "object" ? address.port : port
          resolvePromise(boundPort)
        })
      })
    },
    close(): Promise<void> {
      return new Promise((resolvePromise, rejectPromise) => {
        if (!server.listening) {
          liveClosed = true
          stopLiveLoop()
          for (const c of [...liveClients]) {
            c.closed = true
            try {
              c.res.end()
            } catch {
              // Already closed.
            }
          }
          liveClients.clear()
          resolvePromise()
          return
        }
        liveClosed = true
        stopLiveLoop()
        for (const c of [...liveClients]) {
          c.closed = true
          try {
            c.res.end()
          } catch {
            // Already closed.
          }
        }
        liveClients.clear()
        server.close((error) => {
          if (error) rejectPromise(error)
          else resolvePromise()
        })
        // Drop idle keep-alive sockets so close() does not hang.
        if (typeof server.closeIdleConnections === "function") {
          server.closeIdleConnections()
        }
      })
    },
  }

  return traceServer
}

export interface ServerArgs {
  port: number
  dir: string
  /** Proxy calls log path (`--calls`); no default is baked in. */
  calls?: string
}

/**
 * Parse `--port` / `--dir` / `--calls` flags (also accepts `--port=<n>` /
 * `--dir=<p>` / `--calls=<p>`). Unknown flags are ignored. Defaults:
 * port 4310, dir = current directory, no calls log.
 */
export function parseServerArgs(
  argv: string[] = process.argv.slice(2),
  cwd: string = process.cwd(),
): ServerArgs {
  let port = DEFAULT_PORT
  let dir = cwd
  let calls: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--port") {
      const value = argv[i + 1]
      const parsed = value !== undefined ? Number(value) : NaN
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535) {
        port = parsed
        i += 1
      }
    } else if (arg.startsWith("--port=")) {
      const parsed = Number(arg.slice("--port=".length))
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65_535) port = parsed
    } else if (arg === "--dir") {
      const value = argv[i + 1]
      if (value !== undefined && value.length > 0) {
        dir = value
        i += 1
      }
    } else if (arg.startsWith("--dir=")) {
      const value = arg.slice("--dir=".length)
      if (value.length > 0) dir = value
    } else if (arg === "--calls") {
      const value = argv[i + 1]
      if (value !== undefined && value.length > 0) {
        calls = value
        i += 1
      }
    } else if (arg.startsWith("--calls=")) {
      const value = arg.slice("--calls=".length)
      if (value.length > 0) calls = value
    }
  }
  const result: ServerArgs = { port, dir }
  if (calls !== undefined) result.calls = calls
  return result
}
