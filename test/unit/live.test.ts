import assert from "node:assert/strict"
import { test } from "node:test"

import {
  changedSessions,
  liveRetryText,
  liveStatusText,
  liveStreamUrl,
  pruneCollapsedIds,
  reconnectDelayMs,
  resolveSelectedSpan,
  traceChangedSince,
  traceVersion,
} from "../../src/core/live.ts"
import type { LiveSessionLike } from "../../src/core/live.ts"
import { buildTrace } from "../../src/core/trace.ts"
import type { OpenCodeMessage, SessionInfo, Span } from "../../src/core/trace.ts"
import { readFileSync } from "node:fs"

// --- changedSessions ---

test("changedSessions returns [] when both lists are identical", () => {
  const list: LiveSessionLike[] = [
    { id: "a", time: { updated: 100 }, status: "idle" },
    { id: "b", time: { updated: 200 }, status: "running" },
  ]
  assert.deepEqual(changedSessions(list, list.map((s) => ({ ...s }))), [])
  assert.deepEqual(changedSessions([], []), [])
})

test("changedSessions detects added and removed ids, in deterministic order", () => {
  const prev: LiveSessionLike[] = [
    { id: "gone", time: { updated: 1 } },
    { id: "kept", time: { updated: 1 } },
  ]
  const next: LiveSessionLike[] = [
    { id: "new", time: { updated: 1 } },
    { id: "kept", time: { updated: 1 } },
  ]
  // Next-order changes first (new), then removals in prev order (gone).
  assert.deepEqual(changedSessions(prev, next), ["new", "gone"])
})

test("changedSessions detects updated-time bumps and status flips", () => {
  const prev: LiveSessionLike[] = [{ id: "a", time: { updated: 100 }, status: "idle" }]
  assert.deepEqual(
    changedSessions(prev, [{ id: "a", time: { updated: 101 }, status: "idle" }]),
    ["a"],
  )
  assert.deepEqual(
    changedSessions(prev, [{ id: "a", time: { updated: 100 }, status: "running" }]),
    ["a"],
  )
  // Case-insensitive status comparison.
  assert.deepEqual(
    changedSessions(prev, [{ id: "a", time: { updated: 100 }, status: "Idle" }]),
    [],
  )
})

test("changedSessions reads the flat `updated` shape used by /api/sessions", () => {
  const prev: LiveSessionLike[] = [{ id: "a", updated: 5, status: "idle" }]
  assert.deepEqual(changedSessions(prev, [{ id: "a", updated: 5, status: "idle" }]), [])
  assert.deepEqual(changedSessions(prev, [{ id: "a", updated: 6, status: "idle" }]), ["a"])
  // Mixed shapes compare equal when the effective stamps match.
  assert.deepEqual(
    changedSessions(
      [{ id: "a", time: { updated: 5 }, status: "idle" }],
      [{ id: "a", updated: 5, status: "idle" }],
    ),
    [],
  )
})

test("changedSessions ignores entries without a string id and tolerates null inputs", () => {
  const prev = [
    { id: "a", time: { updated: 1 } },
    { title: "sem id" },
    null,
    "texto",
    42,
  ] as unknown as LiveSessionLike[]
  const next = [{ id: "a", time: { updated: 1 } }] as LiveSessionLike[]
  assert.deepEqual(changedSessions(prev, next), [])
  assert.deepEqual(changedSessions(null, undefined), [])
  assert.deepEqual(changedSessions(undefined, [{ id: "x" }]), ["x"])
})

// --- traceVersion ---

function span(overrides: Partial<Span> = {}): Span {
  return {
    kind: "tool",
    id: "tool:1",
    parentId: "step:1",
    name: "bash",
    start: 100,
    end: 200,
    status: "ok",
    attributes: {},
    events: [],
    children: [],
    ...overrides,
  }
}

test("traceVersion is stable for the same tree and changes with end/status/id", () => {
  const a = span({ children: [span({ id: "tool:2", status: "running", end: undefined })] })
  const b = span({ children: [span({ id: "tool:2", status: "running", end: undefined })] })
  assert.equal(traceVersion(a), traceVersion(b))

  const ended = structuredClone(b)
  ended.children[0].end = 300
  assert.notEqual(traceVersion(a), traceVersion(ended))

  const statusFlip = structuredClone(b)
  statusFlip.children[0].status = "ok"
  assert.notEqual(traceVersion(a), traceVersion(statusFlip))

  const renamed = structuredClone(b)
  renamed.children[0].id = "tool:other"
  assert.notEqual(traceVersion(a), traceVersion(renamed))
})

test("traceVersion ignores names, non-proxy attributes, events and inputs", () => {
  const a = span({ name: "bash echo ola", children: [span({ id: "tool:2" })] })
  const b = structuredClone(a)
  b.name = "renamed"
  b.attributes = { tokens: { total: 999 } }
  b.events = [{ type: "text", text: "oi" }]
  b.input = "algo"
  b.children[0].name = "outro nome"
  assert.equal(traceVersion(a), traceVersion(b))
})

test("traceVersion changes when proxy calls are joined to a span", () => {
  const a = span({ children: [span({ id: "step:2", kind: "step" })] })
  const joined = structuredClone(a)
  joined.children[0].attributes = { proxyCalls: 1, proxyCallIds: ["call-1"], realModel: "x" }
  assert.notEqual(traceVersion(a), traceVersion(joined))

  const more = structuredClone(joined)
  more.children[0].attributes = { proxyCalls: 2, proxyCallIds: ["call-1", "call-2"], realModel: "x" }
  assert.notEqual(traceVersion(joined), traceVersion(more))

  const sameCalls = structuredClone(joined)
  sameCalls.children[0].attributes = { proxyCalls: 1, proxyCallIds: ["call-1"], realModel: "y" }
  assert.equal(traceVersion(joined), traceVersion(sameCalls))
})

test("traceVersion walks deep trees and hashes null/empty as empty", () => {
  assert.equal(traceVersion(null), traceVersion(undefined))

  // Deep nesting must not overflow the stack. Build each tree fresh
  // (`structuredClone` itself overflows on trees this deep).
  const buildDeep = (leafStatus: Span["status"]): Span => {
    let tree: Span = span({ id: "leaf", status: leafStatus, end: undefined })
    for (let i = 0; i < 2000; i += 1) {
      tree = span({ id: `level:${i}`, children: [tree] })
    }
    return tree
  }
  const version = traceVersion(buildDeep("running"))
  assert.match(version, /^[0-9a-f]{8}$/)
  assert.notEqual(traceVersion(buildDeep("ok")), version)
})

test("traceVersion changes when a span's end appears (running -> completed)", () => {
  const fixtureSession = JSON.parse(
    readFileSync(new URL("../fixtures/session.json", import.meta.url), "utf8"),
  ) as SessionInfo
  const fixtureMessages = JSON.parse(
    readFileSync(new URL("../fixtures/messages.json", import.meta.url), "utf8"),
  ) as OpenCodeMessage[]
  const childMessages = JSON.parse(
    readFileSync(
      new URL("../fixtures/child-ses_demo00000000000000000002.json", import.meta.url),
      "utf8",
    ),
  ) as OpenCodeMessage[]
  const children: Record<string, OpenCodeMessage[]> = {
    ses_demo00000000000000000002: childMessages,
  }
  const NOW = 1796924040000
  const running = structuredClone(fixtureMessages)
  const last = running[2]
  delete (last.info.time as { completed?: number }).completed
  const runningTrace = buildTrace(fixtureSession, running, children, NOW)
  const doneTrace = buildTrace(fixtureSession, fixtureMessages, children, NOW)
  assert.notEqual(traceVersion(runningTrace), traceVersion(doneTrace))
})

// --- live SSE client helpers (T07) ---

test("liveStreamUrl encodes dir/session and omits empty params", () => {
  assert.equal(liveStreamUrl(), "/api/live")
  assert.equal(liveStreamUrl(""), "/api/live")
  assert.equal(liveStreamUrl("C:\\work"), "/api/live?dir=C%3A%5Cwork")
  assert.equal(liveStreamUrl(undefined, "ses_1"), "/api/live?session=ses_1")
  assert.equal(
    liveStreamUrl("C:\\a b", "ses x/y"),
    "/api/live?dir=C%3A%5Ca+b&session=ses+x%2Fy",
  )
  assert.equal(liveStreamUrl("C:\\work", ""), "/api/live?dir=C%3A%5Cwork")
})

test("reconnectDelayMs grows exponentially and is capped", () => {
  assert.equal(reconnectDelayMs(0), 1000)
  assert.equal(reconnectDelayMs(1), 2000)
  assert.equal(reconnectDelayMs(2), 4000)
  assert.equal(reconnectDelayMs(3), 8000)
  assert.equal(reconnectDelayMs(4), 16_000)
  assert.equal(reconnectDelayMs(5), 30_000)
  assert.equal(reconnectDelayMs(20), 30_000)
  // Tolerant of odd input: negative/NaN count as the first retry.
  assert.equal(reconnectDelayMs(-3), 1000)
  assert.equal(reconnectDelayMs(Number.NaN), 1000)
  assert.equal(reconnectDelayMs(1.9), 2000)
})

test("liveStatusText gives pt-PT labels for every connection state", () => {
  assert.equal(liveStatusText("connected"), "Em direto")
  assert.equal(liveStatusText("connecting"), "A ligar…")
  assert.equal(liveStatusText("reconnecting"), "A reconectar…")
  assert.equal(liveStatusText("offline"), "Sem ligação")
})

test("liveRetryText rounds up to whole seconds, at least 1 s", () => {
  assert.equal(liveRetryText(1000), "nova tentativa em 1 s")
  assert.equal(liveRetryText(400), "nova tentativa em 1 s")
  assert.equal(liveRetryText(1500), "nova tentativa em 2 s")
  assert.equal(liveRetryText(30_000), "nova tentativa em 30 s")
  assert.equal(liveRetryText(Number.NaN), "")
})

test("resolveSelectedSpan keeps a surviving selection, else falls back to the root", () => {
  const tree = span({ id: "session:1", children: [span({ id: "tool:1" })] })
  assert.equal(resolveSelectedSpan("tool:1", tree), "tool:1")
  assert.equal(resolveSelectedSpan("gone", tree), "session:1")
  assert.equal(resolveSelectedSpan(null, tree), "session:1")
  assert.equal(resolveSelectedSpan("", tree), "session:1")
  assert.equal(resolveSelectedSpan("tool:1", null), null)
  assert.equal(resolveSelectedSpan("tool:1", undefined), null)
})

test("pruneCollapsedIds keeps only ids present in the new trace", () => {
  const tree = span({ id: "session:1", children: [span({ id: "tool:1" })] })
  assert.deepEqual(pruneCollapsedIds(new Set(["tool:1", "gone"]), tree), ["tool:1"])
  assert.deepEqual(pruneCollapsedIds(["session:1"], tree), ["session:1"])
  assert.deepEqual(pruneCollapsedIds(new Set(["tool:1"]), null), [])
  assert.deepEqual(pruneCollapsedIds(undefined, tree), [])
  assert.deepEqual(pruneCollapsedIds(null, tree), [])
})

test("traceChangedSince compares against the last pushed version", () => {
  const a = span({ end: 200 })
  const b = structuredClone(a)
  assert.equal(traceChangedSince(traceVersion(a), b), false)
  b.end = 300
  assert.equal(traceChangedSince(traceVersion(a), b), true)
  assert.equal(traceChangedSince(traceVersion(null), b), true)
  assert.equal(traceChangedSince(traceVersion(null), null), false)
})
