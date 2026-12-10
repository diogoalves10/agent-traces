// OpenCode process launcher and HTTP client (task T02).
//
// Spawns our own `opencode serve` on loopback with a random password, waits
// for it to become healthy, and talks to it with Basic auth. The password is
// never logged, never put on the returned client object, and is scrubbed out
// of error messages.

import { execFile, spawn } from "node:child_process"
import type { ChildProcess, SpawnOptions } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"

/** Maximum subagent recursion depth for `loadTrace` (root session is depth 0). */
export const MAX_TRACE_DEPTH = 4

const HEALTH_PATH = "/global/health"
const HEALTH_TIMEOUT_MS = 30_000
const HEALTH_POLL_MS = 250
const STOP_TIMEOUT_MS = 5_000
const ERROR_SNIPPET_LIMIT = 200

export type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>
export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess
export type ExecFileFn = (file: string, args: string[]) => Promise<unknown>
export type SleepFn = (ms: number) => Promise<void>
export type ExistsFn = (path: string) => boolean

/**
 * Resolve the OpenCode executable to spawn, without a shell.
 *
 * Order: `env.OPENCODE_BIN` if set; on win32, the first existing
 * `<PATH entry>\opencode.exe`, then `<APPDATA>\npm\node_modules\opencode-ai\bin\opencode.exe`;
 * otherwise the bare `"opencode"` (PATH lookup by the OS at spawn time).
 *
 * This matters on Windows where npm installs only `.cmd`/`.ps1` shims for
 * `opencode` in `%APPDATA%\npm`; `spawn` without a shell cannot run them
 * (`spawn opencode ENOENT`). The real binary is the `.exe` inside the
 * `opencode-ai` package. `exists` is injectable for unit tests.
 */
export function resolveOpencodeBinary(
  env: Record<string, string | undefined>,
  platform: string,
  exists: ExistsFn = existsSync,
): string {
  const fromEnv = env.OPENCODE_BIN
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv
  if (platform === "win32") {
    const pathValue = env.PATH ?? ""
    if (pathValue.length > 0) {
      for (const entry of pathValue.split(";")) {
        if (entry.length === 0) continue
        const candidate = `${entry}\\opencode.exe`
        if (exists(candidate)) return candidate
      }
    }
    const appdata = env.APPDATA
    if (appdata !== undefined && appdata.length > 0) {
      const candidate = `${appdata}\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe`
      if (exists(candidate)) return candidate
    }
  }
  return "opencode"
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function defaultExecFile(file: string, args: string[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(file, args, (error, stdout, stderr) => {
      if (error) reject(error)
      else resolve({ stdout, stderr })
    })
  })
}

/**
 * Error thrown for failed OpenCode calls. Carries the HTTP `status`
 * (0 for network/transport failures) and a short message. The password and
 * the Authorization header are never included.
 */
export class OpencodeHttpError extends Error {
  readonly status: number
  readonly path: string

  constructor(status: number, message: string, path = "") {
    super(message)
    this.name = "OpencodeHttpError"
    this.status = status
    this.path = path
  }
}

/** The slice of the OpenCode client that `loadTrace` needs. */
export interface TraceFetchingClient {
  getSession(dir: string, id: string): Promise<unknown>
  getMessages(dir: string, id: string): Promise<unknown[]>
}

export interface OpencodeClient extends TraceFetchingClient {
  readonly baseUrl: string
  /** List projects (`GET /project`). Pass `dir` to scope by directory. */
  listProjects(dir?: string): Promise<unknown>
  /** List sessions in a directory (`GET /session`). */
  listSessions(dir: string): Promise<unknown[]>
  /** Get one session (`GET /session/:id`). */
  getSession(dir: string, id: string): Promise<unknown>
  /** Get a session's messages (`GET /session/:id/message`). */
  getMessages(dir: string, id: string): Promise<unknown[]>
  /** Get a session's child sessions (`GET /session/:id/children`). */
  getChildren(dir: string, id: string): Promise<unknown[]>
  /** Get session status for a directory (`GET /session/status`). */
  getStatus(dir: string): Promise<unknown>
  /**
   * Stop the OpenCode process started by `startOpencode`. For a plain
   * client created with `createOpencodeClient` this is a no-op.
   */
  stop(): Promise<void>
}

export interface StartedOpencode extends OpencodeClient {
  /** The same client, for callers that destructured `{ client, stop }`. */
  readonly client: OpencodeClient
  readonly port: number
  readonly pid: number | undefined
  stop(): Promise<void>
}

export interface CreateOpencodeClientOptions {
  baseUrl: string
  password: string
  fetch?: FetchFn
  stop?: () => Promise<void>
}

export interface StartOpencodeOptions {
  port: number
  cwd?: string
  /** Password for the spawned server. Random when omitted (normal case). */
  password?: string
  /** How long to wait for `GET /global/health`. Default 30_000 ms. */
  timeoutMs?: number
  /** Delay between health polls. Default 250 ms. */
  pollIntervalMs?: number
  /** How long `stop()` waits for the process to exit. Default 5_000 ms. */
  stopTimeoutMs?: number
  fetch?: FetchFn
  spawn?: SpawnFn
  execFile?: ExecFileFn
  sleep?: SleepFn
  /** Injectable executable-existence check (tests). Defaults to `fs.existsSync`. */
  exists?: ExistsFn
  /** Injectable platform for binary resolution (tests). Defaults to `process.platform`. */
  platform?: string
  /**
   * Executable to spawn. When omitted, resolved by
   * {@link resolveOpencodeBinary} (`OPENCODE_BIN`, then the win32
   * `.exe` candidates, else `"opencode"`).
   */
  command?: string
}

/** Bundle returned by `loadTrace` when no trace builder is supplied. */
export interface LoadedTrace {
  session: unknown
  messages: unknown[]
  /** Child session id -> that child's messages, recursively (depth <= 4). */
  children: Record<string, unknown[]>
  now: number
}

/**
 * The T01 trace builder, kept behind an interface because T01
 * (`src/core/trace.ts`) is not merged yet. Once it lands, pass its
 * `buildTrace(session, messages, children, now)` here.
 */
export type TraceBuilder<TResult> = (
  session: unknown,
  messages: unknown[],
  children: Record<string, unknown[]>,
  now: number,
) => TResult

function scrubSecret(text: string, secret: string): string {
  if (secret.length === 0) return text
  return text.split(secret).join("***")
}

function shortSnippet(body: string, secret: string): string {
  const collapsed = scrubSecret(body, secret).replace(/\s+/g, " ").trim()
  if (collapsed.length <= ERROR_SNIPPET_LIMIT) return collapsed
  return `${collapsed.slice(0, ERROR_SNIPPET_LIMIT)}...`
}

/**
 * Create a client for an already-running OpenCode server. Every call uses
 * Basic auth (`opencode:<password>`) and, when a directory is given, the
 * `directory` query parameter (URL-encoded).
 */
export function createOpencodeClient(options: CreateOpencodeClientOptions): OpencodeClient {
  const { baseUrl, password } = options
  const fetchFn: FetchFn = options.fetch ?? ((input, init) => fetch(input, init))
  const stop = options.stop ?? (async (): Promise<void> => {})
  // Validate eagerly so a bad base URL fails at construction, not mid-request.
  new URL(baseUrl)
  const authorization = `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`

  async function readBodySnippet(res: Response): Promise<string> {
    try {
      if (typeof res.text === "function") return shortSnippet(await res.text(), password)
    } catch {
      // Fall through to an empty snippet.
    }
    return ""
  }

  async function request(path: string, directory?: string): Promise<unknown> {
    const url = new URL(path, baseUrl)
    if (directory !== undefined) url.searchParams.set("directory", directory)

    let res: Response
    try {
      res = await fetchFn(url.toString(), {
        method: "GET",
        headers: { authorization, accept: "application/json" },
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new OpencodeHttpError(
        0,
        `GET ${path} failed: ${shortSnippet(detail, password)}`,
        path,
      )
    }

    if (!res.ok) {
      const snippet = await readBodySnippet(res)
      const where = snippet.length > 0 ? `: ${snippet}` : ""
      throw new OpencodeHttpError(res.status, `GET ${path} failed with HTTP ${res.status}${where}`, path)
    }

    try {
      if (typeof res.json === "function") return await res.json()
      const text = typeof res.text === "function" ? await res.text() : ""
      return text.length > 0 ? JSON.parse(text) : null
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new OpencodeHttpError(
        res.status,
        `GET ${path} returned invalid JSON: ${shortSnippet(detail, password)}`,
        path,
      )
    }
  }

  async function requestArray(path: string, directory?: string): Promise<unknown[]> {
    const data = await request(path, directory)
    if (!Array.isArray(data)) {
      throw new OpencodeHttpError(0, `GET ${path} returned an unexpected non-array response`, path)
    }
    return data
  }

  const sessionPath = (id: string): string => `/session/${encodeURIComponent(id)}`

  return {
    baseUrl,
    listProjects: (dir?: string) => request("/project", dir),
    listSessions: (dir: string) => requestArray("/session", dir),
    getSession: (dir: string, id: string) => request(sessionPath(id), dir),
    getMessages: (dir: string, id: string) => requestArray(`${sessionPath(id)}/message`, dir),
    getChildren: (dir: string, id: string) => requestArray(`${sessionPath(id)}/children`, dir),
    getStatus: (dir: string) => request("/session/status", dir),
    stop,
  }
}

function isExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function waitForExit(child: ChildProcess, timeoutMs: number, sleep: SleepFn): Promise<void> {
  if (isExited(child)) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const finish = (): void => {
      if (!settled) {
        settled = true
        resolve()
      }
    }
    if (typeof child.once === "function") child.once("exit", finish)
    void sleep(timeoutMs).then(finish, finish)
  })
}

/**
 * Spawn `opencode serve --port <port>` with `OPENCODE_SERVER_PASSWORD` set
 * to a random value, wait for `GET /global/health` (timeout 30 s), and
 * return the client. The returned handle's `stop()` kills the whole
 * process tree (`taskkill /pid <pid> /T /F` on Windows).
 */
export async function startOpencode(options: StartOpencodeOptions): Promise<StartedOpencode> {
  const { port } = options
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`startOpencode: port must be an integer in 1..65535, got ${port}`)
  }
  const cwd = options.cwd ?? process.cwd()
  const password = options.password ?? randomBytes(24).toString("base64url")
  const baseUrl = `http://127.0.0.1:${port}`
  const fetchFn: FetchFn = options.fetch ?? ((input, init) => fetch(input, init))
  const spawnFn: SpawnFn = options.spawn ?? ((command, args, opts) => spawn(command, args, opts))
  const execFileFn: ExecFileFn = options.execFile ?? defaultExecFile
  const sleep: SleepFn = options.sleep ?? defaultSleep
  const timeoutMs = options.timeoutMs ?? HEALTH_TIMEOUT_MS
  const pollIntervalMs = options.pollIntervalMs ?? HEALTH_POLL_MS
  const stopTimeoutMs = options.stopTimeoutMs ?? STOP_TIMEOUT_MS
  // No shell: the args must not be re-parsed. On win32, resolve the real
  // `.exe` instead of the npm `.cmd`/`.ps1` shims that spawn cannot run.
  const command =
    options.command ??
    resolveOpencodeBinary(process.env, options.platform ?? process.platform, options.exists ?? existsSync)

  const child = spawnFn(command, ["serve", "--port", String(port)], {
    cwd,
    env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
    stdio: "ignore",
  })

  let spawnError: Error | null = null
  let exitCode: number | null = null
  let exitSignal: string | null = null
  child.on("error", (error: Error) => {
    spawnError = error
  })
  child.on("exit", (code: number | null, signal: string | null) => {
    exitCode = code
    exitSignal = signal
  })

  const authorization = `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`

  let stopPromise: Promise<void> | null = null
  const stop = (): Promise<void> => {
    if (stopPromise === null) {
      stopPromise = (async (): Promise<void> => {
        if (isExited(child)) return
        if (process.platform === "win32" && child.pid !== undefined) {
          try {
            await execFileFn("taskkill", ["/pid", String(child.pid), "/T", "/F"])
          } catch {
            // Already gone, or taskkill unavailable: fall through to kill().
            try {
              child.kill()
            } catch {
              // Process already gone.
            }
          }
        } else {
          try {
            child.kill("SIGTERM")
          } catch {
            // Process already gone.
          }
        }
        await waitForExit(child, stopTimeoutMs, sleep)
        if (!isExited(child)) {
          try {
            child.kill("SIGKILL")
          } catch {
            // Process already gone.
          }
          await waitForExit(child, stopTimeoutMs, sleep)
        }
      })()
    }
    return stopPromise
  }

  const client = createOpencodeClient({ baseUrl, password, fetch: fetchFn, stop })

  const failIfChildEnded = (): void => {
    if (spawnError !== null) {
      throw new OpencodeHttpError(
        0,
        `Failed to start OpenCode (${command}): ${shortSnippet(spawnError.message, password)}`,
        HEALTH_PATH,
      )
    }
    if (exitCode !== null || exitSignal !== null) {
      const how = exitCode !== null ? `code ${exitCode}` : `signal ${exitSignal}`
      throw new OpencodeHttpError(0, `OpenCode process exited early (${how})`, HEALTH_PATH)
    }
  }

  try {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      failIfChildEnded()
      let healthy = false
      try {
        const res = await fetchFn(`${baseUrl}${HEALTH_PATH}`, {
          method: "GET",
          headers: { authorization, accept: "application/json" },
        })
        healthy = res.ok
      } catch {
        healthy = false
      }
      if (healthy) break
      failIfChildEnded()
      if (Date.now() >= deadline) {
        throw new OpencodeHttpError(
          0,
          `OpenCode did not become healthy within ${timeoutMs} ms`,
          HEALTH_PATH,
        )
      }
      await sleep(pollIntervalMs)
    }
  } catch (error) {
    // Never leave a half-started server behind.
    await stop().catch(() => {})
    throw error
  }

  return {
    ...client,
    client,
    port,
    pid: child.pid,
    stop,
  }
}

/**
 * Collect the session ids linked from `task` tool parts in a message list
 * (`state.metadata.sessionId`, as in the real 1.19.6 fixtures). Tolerates
 * malformed entries by skipping them.
 */
export function collectTaskSessionIds(messages: unknown): string[] {
  if (!Array.isArray(messages)) return []
  const ids: string[] = []
  const seen = new Set<string>()
  for (const message of messages) {
    if (message === null || typeof message !== "object") continue
    const parts = (message as { parts?: unknown }).parts
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      if (part === null || typeof part !== "object") continue
      const record = part as { type?: unknown; tool?: unknown; state?: unknown }
      if (record.type !== "tool" || record.tool !== "task") continue
      if (record.state === null || typeof record.state !== "object") continue
      const metadata = (record.state as { metadata?: unknown }).metadata
      if (metadata === null || typeof metadata !== "object") continue
      const sessionId = (metadata as { sessionId?: unknown }).sessionId
      if (typeof sessionId === "string" && sessionId.length > 0 && !seen.has(sessionId)) {
        seen.add(sessionId)
        ids.push(sessionId)
      }
    }
  }
  return ids
}

export function loadTrace<TResult>(
  client: TraceFetchingClient,
  dir: string,
  sessionID: string,
  now: number,
  builder: TraceBuilder<TResult>,
): Promise<TResult>
export function loadTrace(
  client: TraceFetchingClient,
  dir: string,
  sessionID: string,
  now?: number,
): Promise<LoadedTrace>
/**
 * Fetch a session, its messages and, recursively, the child sessions
 * referenced by its `task` tools (max depth {@link MAX_TRACE_DEPTH}).
 * With a `builder` (the T01 `buildTrace`, when available) the built trace
 * is returned; without one, the fetched bundle is returned.
 */
export async function loadTrace<TResult>(
  client: TraceFetchingClient,
  dir: string,
  sessionID: string,
  now?: number,
  builder?: TraceBuilder<TResult>,
): Promise<TResult | LoadedTrace> {
  const at = now ?? Date.now()
  const session = await client.getSession(dir, sessionID)
  const messages = await client.getMessages(dir, sessionID)

  const children: Record<string, unknown[]> = {}
  const visited = new Set<string>([sessionID])
  let level: unknown[][] = [messages]
  for (let depth = 1; depth <= MAX_TRACE_DEPTH; depth += 1) {
    const nextLevel: unknown[][] = []
    for (const levelMessages of level) {
      for (const childID of collectTaskSessionIds(levelMessages)) {
        if (visited.has(childID)) continue
        visited.add(childID)
        const childMessages = await client.getMessages(dir, childID)
        children[childID] = childMessages
        nextLevel.push(childMessages)
      }
    }
    if (nextLevel.length === 0) break
    level = nextLevel
  }

  if (builder !== undefined) return builder(session, messages, children, at)
  return { session, messages, children, now: at }
}
