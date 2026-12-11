import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import {
  attachCallsToTrace,
  matchCallToStep,
  parseCallLog,
  parseCallTime,
  parseProxyCall,
  spanHasProxyBadge,
  spanProxyBadgeLabel,
  spanProxyCalls,
  spanProxyFallback,
  spanProxyRetries,
  spanProxyTokens,
  spanRealModel,
  spanUpstreamError,
  summarizeCalls,
} from "../../src/core/join.ts"
import type { ProxyCall } from "../../src/core/join.ts"
import { buildTrace } from "../../src/core/trace.ts"
import type { OpenCodeMessage, SessionInfo, Span } from "../../src/core/trace.ts"

const session = JSON.parse(
  readFileSync(new URL("../fixtures/session.json", import.meta.url), "utf8"),
) as SessionInfo
const messages = JSON.parse(
  readFileSync(new URL("../fixtures/messages.json", import.meta.url), "utf8"),
) as OpenCodeMessage[]
const childMessages = JSON.parse(
  readFileSync(
    new URL("../fixtures/child-ses_demo00000000000000000002.json", import.meta.url),
    "utf8",
  ),
) as OpenCodeMessage[]
const callsText = readFileSync(new URL("../fixtures/calls.jsonl", import.meta.url), "utf8")
const NOW = 1796924040000

function fixtureTrace(): Span {
  const children: Record<string, OpenCodeMessage[]> = {
    ses_demo00000000000000000002: childMessages,
  }
  return buildTrace(session, messages, children, NOW)
}

function stepsOf(span: Span): Span[] {
  const result: Span[] = []
  const walk = (node: Span): void => {
    if (node.kind === "step") result.push(node)
    for (const child of node.children) walk(child)
  }
  walk(span)
  return result
}

function stepByCall(trace: Span, callId: string): Span | undefined {
  return stepsOf(trace).find(
    (step) =>
      Array.isArray(step.attributes.proxyCallIds) &&
      (step.attributes.proxyCallIds as string[]).includes(callId),
  )
}

// --- parsing ---

test("parseCallTime reads ISO-8601 UTC and rejects junk", () => {
  assert.equal(parseCallTime("2026-12-10T17:33:47.800Z"), 1796924027800)
  assert.equal(parseCallTime("lixo"), undefined)
  assert.equal(parseCallTime(1796924027800), undefined)
})

test("parseProxyCall maps the verified fields and tolerates missing ones", () => {
  const call = parseProxyCall(
    '{"start":"2026-12-10T17:33:47.800Z","end":"2026-12-10T17:33:51.300Z","session":"ses_demo00000000000000000001","alias":"demo-model","routed":"executor@offpeak","model_group":"demo-group","model":"demo/deepseek-v4-flash","provider":"demo","status":"success","latency_ms":3500,"tokens":{"prompt_tokens":8061,"completion_tokens":210,"total_tokens":8542},"cost":0,"stream":true,"call_id":"call_demo2000000000000000002","offpeak":true,"fallback":true,"retries":0}',
  )
  assert.ok(call)
  assert.equal(call.start, 1796924027800)
  assert.equal(call.end, 1796924031300)
  assert.equal(call.session, "ses_demo00000000000000000001")
  assert.equal(call.model, "demo/deepseek-v4-flash")
  assert.equal(call.alias, "demo-model")
  assert.equal(call.routed, "executor@offpeak")
  assert.equal(call.modelGroup, "demo-group")
  assert.equal(call.provider, "demo")
  assert.equal(call.status, "success")
  assert.equal(call.latencyMs, 3500)
  assert.deepEqual(call.tokens, { prompt: 8061, completion: 210, total: 8542 })
  assert.equal(call.callId, "call_demo2000000000000000002")
  assert.equal(call.fallback, true)
  assert.equal(call.offpeak, true)
  assert.equal(call.stream, true)
  assert.equal(call.retries, 0)

  // Missing fields stay absent; no start => no call.
  assert.equal(parseProxyCall("{}"), undefined)
  assert.equal(parseProxyCall("nao-json"), undefined)
  assert.equal(parseProxyCall(""), undefined)
  const minimal = parseProxyCall('{"start":"2026-12-10T17:33:47.800Z"}')
  assert.ok(minimal)
  assert.equal(minimal.session, undefined)
  assert.equal(minimal.fallback, undefined)
})

test("parseCallLog parses every fixture line, skipping blanks/junk", () => {
  const calls = parseCallLog(callsText)
  assert.equal(calls.length, 7)
  assert.deepEqual(
    calls.map((call) => call.callId),
    [
      "call_demo1000000000000000001",
      "call_demo2000000000000000002",
      "call_demo5000000000000000005",
      "call_demo7000000000000000007",
      "call_demo6000000000000000006",
      "call_demo3000000000000000003",
      "call_demo4000000000000000004",
    ],
  )
  assert.deepEqual(parseCallLog(""), [])
  assert.deepEqual(parseCallLog("\n\nlixo\n"), [])
})

// --- matching ---

test("fixture calls join by session id first, then by window", () => {
  const trace = fixtureTrace()
  const calls = parseCallLog(callsText)
  const byId = new Map(calls.map((call) => [call.callId, call]))

  // Title call (alias `fast`) sits before the first step window but names
  // the root session, so it still joins the first step.
  const titleStep = matchCallToStep(byId.get("call_demo1000000000000000001"), trace)
  assert.ok(titleStep)
  assert.equal(titleStep.attributes.stepIndex, 0)

  // Child-session call joins the child step, not the overlapping parent.
  const childStep = matchCallToStep(byId.get("call_demo5000000000000000005"), trace)
  assert.ok(childStep)
  assert.equal(childStep.attributes.messageId, "msg_demo00050000000000000000")

  // Another session's call never joins this trace.
  assert.equal(matchCallToStep(byId.get("call_demo7000000000000000007"), trace), undefined)

  // Gateway call (no OpenCode session) joins by time/model.
  const gwStep = matchCallToStep(byId.get("call_demo6000000000000000006"), trace)
  assert.ok(gwStep)
  assert.equal(gwStep.attributes.stepIndex, 0)

  // Failure + success both land on the second root step.
  for (const id of ["call_demo3000000000000000003", "call_demo4000000000000000004"]) {
    const step = matchCallToStep(byId.get(id), trace)
    assert.ok(step, id)
    assert.equal(step.attributes.stepIndex, 0)
    // stepIndex is per message; the second message's step is discriminated
    // by its message id below.
    assert.equal(step.attributes.messageId, "msg_demo00030000000000000000")
  }
})

test("session-less calls join by time overlap and nearest start", () => {
  const trace = fixtureTrace()
  const otherSession: ProxyCall = {
    start: 1796924050000,
    session: "ses_demo99999999999999999999",
    model: "demo-model",
  }
  assert.equal(matchCallToStep(otherSession, trace), undefined)

  const gw: ProxyCall = { start: 1796924035495, session: "gw-demo0000000000000000001", model: "demo-model" }
  const step = matchCallToStep(gw, trace)
  assert.ok(step)
  assert.equal(step.attributes.messageId, "msg_demo00030000000000000000")
})

test("summarizeCalls aggregates counts, fallback, retries and tokens", () => {
  const calls = parseCallLog(callsText).filter(
    (call) => call.callId === "call_demo3000000000000000003" || call.callId === "call_demo4000000000000000004",
  )
  const summary = summarizeCalls(calls)
  assert.equal(summary.callCount, 2)
  assert.equal(summary.failureCount, 1)
  assert.equal(summary.lastFailure?.callId, "call_demo3000000000000000003")
  assert.equal(summary.totalRetries, 3)
  assert.equal(summary.anyFallback, false)
  assert.deepEqual(summary.tokens, { prompt: 1300, completion: 30, total: 1330 })
  assert.deepEqual(summary.realModels, ["demo/deepseek-v4-flash"])
})

// --- attach + attributes + badge ---

test("attachCallsToTrace stamps realModel/fallback/routing/latency/upstreamError", () => {
  const trace = fixtureTrace()
  const calls = parseCallLog(callsText)
  const returned = attachCallsToTrace(trace, calls)
  assert.equal(returned, trace)

  // First root step: title call + main call + gateway call.
  const first = stepByCall(trace, "call_demo2000000000000000002")
  assert.ok(first)
  assert.equal(first.attributes.realModel, "demo/deepseek-v4-flash")
  assert.equal(first.attributes.realModelID, "deepseek-v4-flash")
  assert.equal(first.attributes.fallback, true)
  assert.equal(first.attributes.routing, "executor@offpeak")
  assert.equal(first.attributes.proxyCalls, 3)
  assert.equal(typeof first.attributes.latency, "number")
  assert.equal(spanRealModel(first), "demo/deepseek-v4-flash")
  assert.equal(spanProxyFallback(first), true)
  assert.equal(spanHasProxyBadge(first), true)
  assert.equal(spanProxyBadgeLabel(first), "fallback do proxy")

  // Child step: same model as requested, so no badge.
  const child = stepByCall(trace, "call_demo5000000000000000005")
  assert.ok(child)
  assert.equal(child.attributes.realModel, "demo-model")
  assert.equal(spanHasProxyBadge(child), false)
  assert.equal(spanProxyBadgeLabel(child), undefined)

  // Second root step: upstream failure recorded, retries summed.
  const second = stepByCall(trace, "call_demo4000000000000000004")
  assert.ok(second)
  assert.equal(second.attributes.proxyErrorCount, 1)
  assert.match(String(second.attributes.upstreamError), /demo_upstream_error/)
  assert.match(String(second.attributes.upstreamError), /demo upstream unavailable/)
  assert.equal(spanUpstreamError(second)?.includes("demo upstream unavailable"), true)
  assert.equal(spanProxyRetries(second), 3)
  assert.equal(spanProxyCalls(second), 2)
  assert.equal(spanProxyTokens(second)?.total, 1330)
  assert.equal(spanHasProxyBadge(second), true)
  assert.equal(spanProxyBadgeLabel(second), "tentativa do proxy")

  // The other session's call is attached nowhere.
  assert.equal(stepByCall(trace, "call_demo7000000000000000007"), undefined)

  // A leaf step whose only matched call failed reads as error (its
  // successful retry call rides along in the same step, so the step is
  // error here because a failure joined it; see join.ts rules).
  assert.equal(second.status, "error")
})

test("a call with the same model as requested gets no badge", () => {
  const trace = fixtureTrace()
  attachCallsToTrace(trace, [
    { start: 1796924027800, end: 1796924031300, session: "ses_demo00000000000000000001", model: "demo-model" },
  ])
  const changed = stepsOf(trace).find((step) => step.attributes.proxyCalls !== undefined)
  assert.ok(changed)
  assert.equal(changed.attributes.realModel, "demo-model")
  assert.equal(spanHasProxyBadge(changed), false)
})

test("attachCallsToTrace tolerates empty/garbage input", () => {
  const trace = fixtureTrace()
  assert.equal(attachCallsToTrace(trace, []), trace)
  assert.equal(attachCallsToTrace(null, []), undefined)
  assert.equal(matchCallToStep(null, trace), undefined)
  assert.equal(matchCallToStep({ start: 123 }, null), undefined)
  assert.equal(spanHasProxyBadge(null), false)
})

// --- incremental file reader (server side, via core-independent I/O) ---

test("CallsReader tails appends and reads the rotated file, capped", async () => {
  const { CallsReader } = await import("../../src/server/calls.ts")
  const dir = mkdtempSync(join(tmpdir(), "agent-traces-calls-test-"))
  try {
    const path = join(dir, "calls.jsonl")
    writeFileSync(`${path}.1`, '{"start":"2026-12-10T17:33:47.800Z","call_id":"call_old"}\n', "utf8")
    writeFileSync(path, '{"start":"2026-12-10T17:33:48.800Z","call_id":"call_new"}\n', "utf8")
    const reader = new CallsReader({ path })
    const first = await reader.readCalls()
    assert.deepEqual(
      first.map((call) => call.callId),
      ["call_old", "call_new"],
    )

    // Append: only the new line is picked up (offset kept).
    writeFileSync(
      path,
      '{"start":"2026-12-10T17:33:48.800Z","call_id":"call_new"}\n{"start":"2026-12-10T17:33:49.800Z","call_id":"call_more"}\n',
      "utf8",
    )
    const second = await reader.readCalls()
    assert.deepEqual(
      second.map((call) => call.callId),
      ["call_old", "call_new", "call_more"],
    )

    // Partial trailing line is held back until it completes.
    writeFileSync(
      path,
      '{"start":"2026-12-10T17:33:48.800Z","call_id":"call_new"}\n{"start":"2026-12-10T17:33:49.800Z","call_id":"call_more"}\n{"start":"2026-12-10T17:33:50.800Z","call_id":"call_part',
      "utf8",
    )
    const third = await reader.readCalls()
    assert.equal(third.length, 3)

    // Missing file: empty, never throws.
    const missing = await new CallsReader({ path: join(dir, "nao-existe.jsonl") }).readCalls()
    assert.deepEqual(missing, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
