import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { EventEmitter } from "node:events"
import type { ChildProcess } from "node:child_process"

import {
  MAX_TRACE_DEPTH,
  OpencodeHttpError,
  collectTaskSessionIds,
  createOpencodeClient,
  loadTrace,
  resolveOpencodeBinary,
  startOpencode,
} from "../../src/server/opencode.ts"
import type { FetchFn, TraceFetchingClient } from "../../src/server/opencode.ts"

const PASSWORD = "s3cr3t-test-password"
const BASE = "http://127.0.0.1:4311"
const NOW = 1_796_924_040_000

interface RecordedCall {
  url: string
  init: RequestInit | undefined
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function fakeFetch(handler: (url: string, init: RequestInit | undefined) => Promise<Response> | Response) {
  const calls: RecordedCall[] = []
  const fn: FetchFn = async (input, init) => {
    const url = String(input)
    calls.push({ url, init })
    return handler(url, init)
  }
  return { fn, calls }
}

function authHeader(call: RecordedCall): string {
  const headers = (call.init?.headers ?? {}) as Record<string, string>
  return headers.authorization ?? ""
}

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8")) as unknown
}

const sessionFixture = fixture("session.json")
const messagesFixture = fixture("messages.json") as unknown[]
const childMessagesFixture = fixture("child-ses_demo00000000000000000002.json") as unknown[]

const messagesWithTask = (childID: string): unknown[] => [
  {
    info: { id: "m1", role: "assistant" },
    parts: [
      {
        type: "tool",
        tool: "task",
        callID: "c1",
        state: {
          status: "completed",
          input: { prompt: "hi" },
          metadata: { sessionId: childID },
          time: { start: 1, end: 2 },
        },
      },
    ],
  },
]

test("client sends Basic auth and encodes the directory query on every call", async () => {
  const dir = "C:\\work\\my dir & co"
  const { fn, calls } = fakeFetch(() => jsonResponse([]))
  const client = createOpencodeClient({ baseUrl: BASE, password: PASSWORD, fetch: fn })

  await client.listProjects(dir)
  await client.listSessions(dir)
  await client.getSession(dir, "ses_1")
  await client.getMessages(dir, "ses_1")
  await client.getChildren(dir, "ses_1")
  await client.getStatus(dir)

  assert.equal(calls.length, 6)
  const expectedAuth = `Basic ${Buffer.from(`opencode:${PASSWORD}`, "utf8").toString("base64")}`
  for (const call of calls) {
    assert.equal(authHeader(call), expectedAuth, call.url)
    const parsed = new URL(call.url)
    assert.equal(parsed.searchParams.get("directory"), dir, call.url)
    assert.ok(!call.url.includes(PASSWORD), "password must not appear in the URL")
  }
  assert.deepEqual(
    calls.map((c) => new URL(c.url).pathname),
    ["/project", "/session", "/session/ses_1", "/session/ses_1/message", "/session/ses_1/children", "/session/status"],
  )
})

test("client percent-encodes path segments and omits directory when not given", async () => {
  const { fn, calls } = fakeFetch(() => jsonResponse([]))
  const client = createOpencodeClient({ baseUrl: BASE, password: PASSWORD, fetch: fn })

  await client.getMessages("d", "ses/with space?&=")
  assert.ok(calls[0]?.url.includes("/session/ses%2Fwith%20space%3F%26%3D/message"), calls[0]?.url)

  await client.listProjects()
  const url = new URL(calls[1]?.url ?? "")
  assert.equal(url.pathname, "/project")
  assert.equal(url.searchParams.has("directory"), false)
})

test("client maps HTTP errors to OpencodeHttpError with status and never leaks the password", async () => {
  const { fn } = fakeFetch(() => new Response(`boom ${PASSWORD} happened`, { status: 503 }))
  const client = createOpencodeClient({ baseUrl: BASE, password: PASSWORD, fetch: fn })

  await assert.rejects(client.getSession("d", "ses_1"), (error: unknown) => {
    assert.ok(error instanceof OpencodeHttpError)
    assert.equal(error.status, 503)
    assert.match(error.message, /503/)
    assert.ok(!error.message.includes(PASSWORD), error.message)
    return true
  })
})

test("client maps network failures to status 0 errors", async () => {
  const { fn } = fakeFetch(() => {
    throw new TypeError("fetch failed")
  })
  const client = createOpencodeClient({ baseUrl: BASE, password: PASSWORD, fetch: fn })

  await assert.rejects(client.listSessions("d"), (error: unknown) => {
    assert.ok(error instanceof OpencodeHttpError)
    assert.equal(error.status, 0)
    assert.match(error.message, /fetch failed/)
    return true
  })
})

test("client rejects a non-array response where an array is expected", async () => {
  const { fn } = fakeFetch(() => jsonResponse({ not: "an array" }))
  const client = createOpencodeClient({ baseUrl: BASE, password: PASSWORD, fetch: fn })

  await assert.rejects(client.getMessages("d", "ses_1"), (error: unknown) => {
    assert.ok(error instanceof OpencodeHttpError)
    assert.match(error.message, /non-array/)
    return true
  })
})

test("collectTaskSessionIds finds task links in the real fixtures only", () => {
  assert.deepEqual(collectTaskSessionIds(messagesFixture), ["ses_demo00000000000000000002"])
  assert.deepEqual(collectTaskSessionIds(childMessagesFixture), [])
  assert.deepEqual(collectTaskSessionIds(undefined), [])
  assert.deepEqual(collectTaskSessionIds([null, { parts: "nope" }, { parts: [null, { type: "tool", tool: "bash", state: { metadata: { sessionId: "x" } } }] }]), [])
})

test("loadTrace fetches the session, root messages and the referenced child session", async () => {
  const seen: string[] = []
  const client: TraceFetchingClient = {
    async getSession(_dir, id) {
      seen.push(`session:${id}`)
      return sessionFixture
    },
    async getMessages(_dir, id) {
      seen.push(`messages:${id}`)
      return id === "ses_root" ? messagesFixture : childMessagesFixture
    },
  }

  const loaded = await loadTrace(client, "C:\\work", "ses_root", NOW)

  assert.equal(loaded.session, sessionFixture)
  assert.equal(loaded.messages, messagesFixture)
  assert.deepEqual(Object.keys(loaded.children), ["ses_demo00000000000000000002"])
  assert.equal(loaded.children["ses_demo00000000000000000002"], childMessagesFixture)
  assert.equal(loaded.now, NOW)
  assert.deepEqual(seen, [
    "session:ses_root",
    "messages:ses_root",
    "messages:ses_demo00000000000000000002",
  ])
})

test("loadTrace stops recursing at depth 4 and tolerates cycles", async () => {
  const fetched: string[] = []
  const client: TraceFetchingClient = {
    async getSession() {
      return { id: "root" }
    },
    async getMessages(_dir, id) {
      fetched.push(id)
      const n = Number(id.replace("ses_", ""))
      // Each session spawns the next; ses_9 also links back to the root.
      const links = n >= 9 ? ["ses_0"] : [`ses_${n + 1}`]
      return links.flatMap((childID) => messagesWithTask(childID))
    },
  }

  const loaded = await loadTrace(client, "d", "ses_0", NOW)

  assert.equal(MAX_TRACE_DEPTH, 4)
  assert.deepEqual(fetched, ["ses_0", "ses_1", "ses_2", "ses_3", "ses_4"])
  assert.deepEqual(Object.keys(loaded.children).sort(), ["ses_1", "ses_2", "ses_3", "ses_4"])
})

test("loadTrace passes the fetched bundle to the injected builder", async () => {
  const client: TraceFetchingClient = {
    async getSession() {
      return sessionFixture
    },
    async getMessages(_dir, id) {
      return id === "ses_root" ? messagesFixture : childMessagesFixture
    },
  }

  let received: unknown[] | null = null
  const trace = await loadTrace(client, "d", "ses_root", NOW, (session, messages, children, now) => {
    received = [session, messages, children, now]
    return { built: true }
  })

  assert.deepEqual(trace, { built: true })
  assert.equal(received?.[0], sessionFixture)
  assert.equal(received?.[1], messagesFixture)
  assert.deepEqual(Object.keys((received?.[2] as Record<string, unknown>) ?? {}), ["ses_demo00000000000000000002"])
  assert.equal(received?.[3], NOW)
})

class FakeChild extends EventEmitter {
  pid = 4242
  exitCode: number | null = null
  signalCode: string | null = null
  killedWith: Array<string | number | undefined> = []

  kill(signal?: string | number): boolean {
    this.killedWith.push(signal)
    this.exitCode = 0
    this.emit("exit", 0, null)
    return true
  }
}

async function fakeChildProcess(): Promise<{ child: FakeChild; spawnArgs: unknown[][] }> {
  const child = new FakeChild()
  return { child, spawnArgs: [] }
}

test("startOpencode spawns opencode serve with a random password env and waits for health", async () => {
  const { child } = await fakeChildProcess()
  const execCalls: Array<{ file: string; args: string[] }> = []
  const spawnCalls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = []
  let healthAttempts = 0
  const { fn, calls } = fakeFetch((url) => {
    if (url.endsWith("/global/health")) {
      healthAttempts += 1
      return healthAttempts < 3
        ? new Response("starting", { status: 503 })
        : jsonResponse({ status: "ok" })
    }
    return jsonResponse([])
  })

  const started = await startOpencode({
    port: 4311,
    cwd: "C:\\work",
    // Deterministic fallback to bare "opencode" regardless of the host machine.
    exists: () => false,
    fetch: fn,
    spawn: (command, args, options) => {
      spawnCalls.push({ command, args, options: options as Record<string, unknown> })
      return child as unknown as ChildProcess
    },
    execFile: async (file, args) => {
      execCalls.push({ file, args })
      child.exitCode = 0
      child.emit("exit", 0, null)
      return undefined
    },
    sleep: async () => {},
  })

  assert.equal(spawnCalls.length, 1)
  assert.equal(spawnCalls[0]?.command, "opencode")
  assert.deepEqual(spawnCalls[0]?.args, ["serve", "--port", "4311"])
  assert.equal(spawnCalls[0]?.options.cwd, "C:\\work")
  const env = spawnCalls[0]?.options.env as Record<string, string>
  assert.equal(typeof env.OPENCODE_SERVER_PASSWORD, "string")
  assert.ok((env.OPENCODE_SERVER_PASSWORD ?? "").length >= 16)
  assert.equal(healthAttempts, 3)
  assert.equal(started.port, 4311)
  assert.equal(started.pid, 4242)
  assert.equal(started.baseUrl, "http://127.0.0.1:4311")
  // Health polls carry auth but never leak the password into the URL.
  for (const call of calls) assert.ok(!call.url.includes(env.OPENCODE_SERVER_PASSWORD ?? "\0"))

  await started.stop()
  await started.stop()
  if (process.platform === "win32") {
    assert.deepEqual(execCalls, [{ file: "taskkill", args: ["/pid", "4242", "/T", "/F"] }])
  } else {
    assert.ok(child.killedWith.includes("SIGTERM"))
  }
})

test("startOpencode times out, stops the child and hides the password", async () => {
  const { child } = await fakeChildProcess()
  const { fn } = fakeFetch(() => new Response("no", { status: 503 }))

  await assert.rejects(
    startOpencode({
      port: 4312,
      password: PASSWORD,
      timeoutMs: 1,
      fetch: fn,
      spawn: () => child as unknown as ChildProcess,
      sleep: async () => {},
      execFile: async () => undefined,
    }),
    (error: unknown) => {
      assert.ok(error instanceof OpencodeHttpError)
      assert.match(error.message, /healthy/)
      assert.ok(!error.message.includes(PASSWORD), error.message)
      return true
    },
  )
  assert.ok(child.killedWith.length > 0 || child.exitCode === 0)
})

test("resolveOpencodeBinary prefers OPENCODE_BIN over everything", () => {
  const exists = (): boolean => true
  assert.equal(
    resolveOpencodeBinary(
      { OPENCODE_BIN: "C:\\tools\\my-opencode.exe", PATH: "C:\\a", APPDATA: "C:\\Users\\x\\AppData\\Roaming" },
      "win32",
      exists,
    ),
    "C:\\tools\\my-opencode.exe",
  )
  // Even on non-win32 platforms the env override wins.
  assert.equal(resolveOpencodeBinary({ OPENCODE_BIN: "/opt/oc", PATH: "/usr/bin" }, "linux", exists), "/opt/oc")
})

test("resolveOpencodeBinary finds opencode.exe on the win32 PATH, splitting on ';'", () => {
  const existing = new Set(["C:\\second\\opencode.exe"])
  const exists = (p: string): boolean => existing.has(p)
  assert.equal(
    resolveOpencodeBinary({ PATH: "C:\\first;C:\\second;C:\\third" }, "win32", exists),
    "C:\\second\\opencode.exe",
  )
  // First PATH hit wins when several exist.
  const allExist = (): boolean => true
  assert.equal(
    resolveOpencodeBinary({ PATH: "C:\\first;C:\\second" }, "win32", allExist),
    "C:\\first\\opencode.exe",
  )
})

test("resolveOpencodeBinary falls back to the npm global opencode-ai binary on win32", () => {
  const appdataBinary = "C:\\Users\\example\\AppData\\Roaming\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe"
  const exists = (p: string): boolean => p === appdataBinary
  assert.equal(
    resolveOpencodeBinary(
      { PATH: "C:\\Windows;C:\\nope", APPDATA: "C:\\Users\\example\\AppData\\Roaming" },
      "win32",
      exists,
    ),
    appdataBinary,
  )
  // PATH is tried before APPDATA.
  const bothExist = (): boolean => true
  assert.equal(
    resolveOpencodeBinary({ PATH: "C:\\bin", APPDATA: "C:\\Users\\example\\AppData\\Roaming" }, "win32", bothExist),
    "C:\\bin\\opencode.exe",
  )
})

test("resolveOpencodeBinary falls back to bare 'opencode' when nothing exists", () => {
  const never = (): boolean => false
  assert.equal(resolveOpencodeBinary({ PATH: "C:\\a;C:\\b", APPDATA: "C:\\Users\\x\\AppData\\Roaming" }, "win32", never), "opencode")
  assert.equal(resolveOpencodeBinary({}, "win32", never), "opencode")
  // Empty OPENCODE_BIN is ignored, then PATH still applies.
  assert.equal(
    resolveOpencodeBinary({ OPENCODE_BIN: "", PATH: "C:\\bin" }, "win32", (p) => p === "C:\\bin\\opencode.exe"),
    "C:\\bin\\opencode.exe",
  )
  // Empty PATH entries are skipped.
  assert.equal(
    resolveOpencodeBinary({ PATH: ";C:\\bin;" }, "win32", (p) => p === "C:\\bin\\opencode.exe"),
    "C:\\bin\\opencode.exe",
  )
})

test("resolveOpencodeBinary ignores PATH/APPDATA off win32", () => {
  const always = (): boolean => true
  assert.equal(resolveOpencodeBinary({ PATH: "/usr/bin;/opt/bin", APPDATA: "C:\\x" }, "linux", always), "opencode")
  assert.equal(resolveOpencodeBinary({ PATH: "/usr/bin" }, "darwin", always), "opencode")
})

test("startOpencode resolves the win32 binary when no command is given (and never uses a shell)", async () => {
  const { child } = await fakeChildProcess()
  const spawnCalls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = []
  const { fn } = fakeFetch((url) => (url.endsWith("/global/health") ? jsonResponse({ status: "ok" }) : jsonResponse([])))

  const savedPath = process.env.PATH
  const savedOpen = process.env.OPENCODE_BIN
  process.env.PATH = "C:\\first;C:\\second"
  delete process.env.OPENCODE_BIN
  try {
    await startOpencode({
      port: 4313,
      fetch: fn,
      platform: "win32",
      exists: (p) => p === "C:\\second\\opencode.exe",
      spawn: (command, args, options) => {
        spawnCalls.push({ command, args, options: options as Record<string, unknown> })
        return child as unknown as ChildProcess
      },
      sleep: async () => {},
    })
  } finally {
    if (savedPath === undefined) delete process.env.PATH
    else process.env.PATH = savedPath
    if (savedOpen === undefined) delete process.env.OPENCODE_BIN
    else process.env.OPENCODE_BIN = savedOpen
  }

  assert.equal(spawnCalls.length, 1)
  assert.equal(spawnCalls[0]?.command, "C:\\second\\opencode.exe")
  assert.deepEqual(spawnCalls[0]?.args, ["serve", "--port", "4313"])
  assert.equal(spawnCalls[0]?.options.shell, undefined)
})

test("startOpencode honors an explicit command over resolution", async () => {
  const { child } = await fakeChildProcess()
  const spawnCalls: string[] = []
  const { fn } = fakeFetch((url) => (url.endsWith("/global/health") ? jsonResponse({ status: "ok" }) : jsonResponse([])))

  await startOpencode({
    port: 4314,
    command: "my-custom-opencode",
    fetch: fn,
    platform: "win32",
    exists: () => {
      throw new Error("must not be consulted when command is given")
    },
    spawn: (command) => {
      spawnCalls.push(command)
      return child as unknown as ChildProcess
    },
    sleep: async () => {},
  })

  assert.deepEqual(spawnCalls, ["my-custom-opencode"])
})

test("startOpencode rejects an invalid port without spawning", async () => {
  let spawned = false
  await assert.rejects(
    startOpencode({
      port: 0,
      spawn: () => {
        spawned = true
        throw new Error("must not spawn")
      },
    }),
    /port/,
  )
  assert.equal(spawned, false)
})
