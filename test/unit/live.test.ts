import assert from "node:assert/strict"
import { test } from "node:test"

import { changedSessions, traceVersion } from "../../src/core/live.ts"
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

test("traceVersion ignores names, attributes, events and inputs", () => {
  const a = span({ name: "bash echo ola", children: [span({ id: "tool:2" })] })
  const b = structuredClone(a)
  b.name = "renamed"
  b.attributes = { tokens: { total: 999 } }
  b.events = [{ type: "text", text: "oi" }]
  b.input = "algo"
  b.children[0].name = "outro nome"
  assert.equal(traceVersion(a), traceVersion(b))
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
