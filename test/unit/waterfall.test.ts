import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import {
  axisTicks,
  findSpan,
  spanBar,
  spanCost,
  spanDurationMs,
  spanError,
  spanEventLabel,
  spanKindIcon,
  spanKindLabel,
  spanStatusLabel,
  spanTokens,
  traceWindow,
  visibleSpans,
} from "../../src/core/waterfall.ts"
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
const children: Record<string, OpenCodeMessage[]> = {
  ses_demo00000000000000000002: childMessages,
}
const NOW = 1796924040000

function fixtureTrace(): Span {
  return buildTrace(session, messages, children, NOW)
}

function span(overrides: Partial<Span> = {}): Span {
  return {
    kind: "tool",
    id: "tool:x",
    parentId: null,
    name: "bash echo ola",
    start: 1000,
    end: 2000,
    status: "ok",
    attributes: {},
    events: [],
    children: [],
    ...overrides,
  }
}

// --- traceWindow ---

test("traceWindow covers the fixture from first start to last end", () => {
  const root = fixtureTrace()
  const window = traceWindow(root)
  assert.equal(window.start, root.start)
  assert.equal(window.duration, window.end - window.start)
  assert.ok(window.end >= 1796924037555)
  assert.ok(window.duration > 0)
})

test("traceWindow tolerates missing and malformed traces", () => {
  assert.deepEqual(traceWindow(null), { start: 0, end: 0, duration: 0 })
  assert.deepEqual(traceWindow(undefined), { start: 0, end: 0, duration: 0 })
  const single = traceWindow(span())
  assert.equal(single.start, 1000)
  assert.equal(single.end, 2000)
  const instant = traceWindow(span({ end: undefined }))
  assert.equal(instant.start, 1000)
  assert.equal(instant.duration, 1)
})

// --- spanBar ---

test("spanBar positions bars relative to the window", () => {
  const window = { start: 0, end: 10_000, duration: 10_000 }
  assert.deepEqual(spanBar(span({ start: 0, end: 10_000 }), window), {
    offsetPct: 0,
    widthPct: 100,
  })
  assert.deepEqual(spanBar(span({ start: 2500, end: 5000 }), window), {
    offsetPct: 25,
    widthPct: 25,
  })
  // Running span without end extends to the window end.
  assert.deepEqual(spanBar(span({ start: 5000, end: undefined }), window), {
    offsetPct: 50,
    widthPct: 50,
  })
})

test("spanBar clamps to the window and keeps tiny bars visible", () => {
  const window = { start: 1000, end: 2000, duration: 1000 }
  // Before the window: clamped to the left edge.
  const before = spanBar(span({ start: 0, end: 500 }), window)
  assert.equal(before.offsetPct, 0)
  assert.ok(before.widthPct >= 0.5)
  // Tiny span inside: at least the minimum width.
  const tiny = spanBar(span({ start: 1500, end: 1501 }), window)
  assert.equal(tiny.offsetPct, 50)
  assert.ok(tiny.widthPct >= 0.5)
  // At the very end: no width left.
  assert.deepEqual(spanBar(span({ start: 2000, end: 3000 }), window), {
    offsetPct: 100,
    widthPct: 0,
  })
  assert.deepEqual(spanBar(null, window), { offsetPct: 0, widthPct: 0 })
  assert.deepEqual(spanBar(span(), { start: 0, end: 0, duration: 0 }), {
    offsetPct: 0,
    widthPct: 0,
  })
})

test("spanBar stays inside [0,100] for every fixture span", () => {
  const root = fixtureTrace()
  const window = traceWindow(root)
  for (const { span: node } of visibleSpans(root)) {
    const bar = spanBar(node, window)
    assert.ok(bar.offsetPct >= 0 && bar.offsetPct <= 100, node.id)
    assert.ok(bar.widthPct >= 0 && bar.offsetPct + bar.widthPct <= 100.01, node.id)
  }
})

// --- axisTicks ---

test("axisTicks labels offsets from zero to the full duration", () => {
  const ticks = axisTicks({ start: 1000, end: 11_000, duration: 10_000 }, 6)
  assert.ok(ticks.length >= 2 && ticks.length <= 8, JSON.stringify(ticks))
  assert.equal(ticks[0].offsetPct, 0)
  assert.equal(ticks[0].label, "0 ms")
  assert.equal(ticks[ticks.length - 1].offsetPct, 100)
  assert.equal(ticks[ticks.length - 1].label, "10 s")
  assert.equal(ticks[ticks.length - 1].time, 11_000)
  for (let i = 1; i < ticks.length; i += 1) {
    assert.ok(ticks[i].time > ticks[i - 1].time)
    assert.ok(ticks[i].offsetPct > ticks[i - 1].offsetPct)
  }
})

test("axisTicks handles empty windows and minute-scale durations", () => {
  assert.deepEqual(axisTicks({ start: 5000, end: 5000, duration: 0 }), [
    { time: 5000, offsetPct: 0, label: "0 ms" },
  ])
  const ticks = axisTicks({ start: 0, end: 600_000, duration: 600_000 })
  assert.equal(ticks[ticks.length - 1].label, "10 min")
})

// --- visibleSpans / findSpan ---

test("visibleSpans lists the fixture depth-first with depths", () => {
  const root = fixtureTrace()
  const rows = visibleSpans(root)
  assert.equal(rows[0].span.id, root.id)
  assert.equal(rows[0].depth, 0)
  assert.deepEqual(
    rows.map((row) => row.span.kind),
    [
      "session",
      "turn",
      "step",
      "tool",
      "tool",
      "subagent",
      "turn",
      "step",
      "tool",
      "step",
      "step",
    ],
  )
  const subagent = rows.find((row) => row.span.kind === "subagent")
  assert.ok(subagent)
  assert.equal(subagent.depth, 3)
})

test("visibleSpans honours collapsed ids", () => {
  const root = fixtureTrace()
  const rows = visibleSpans(root, new Set([root.id]))
  assert.deepEqual(rows.map((row) => row.span.kind), ["session"])
  const turn = root.children[0]
  const collapsedTurn = visibleSpans(root, [turn.id])
  assert.deepEqual(
    collapsedTurn.map((row) => row.span.kind),
    ["session", "turn"],
  )
  assert.deepEqual(visibleSpans(null), [])
})

test("findSpan locates nested spans and misses unknown ids", () => {
  const root = fixtureTrace()
  const firstTool = root.children[0].children[0].children[0]
  assert.equal(findSpan(root, firstTool.id)?.name, "bash echo ola")
  assert.equal(findSpan(root, "nao-existe"), undefined)
  assert.equal(findSpan(null, "x"), undefined)
})

// --- labels and span readers ---

test("span kind, status and event labels are pt-PT", () => {
  assert.equal(spanKindLabel("session"), "Sessão")
  assert.equal(spanKindLabel("turn"), "Turno")
  assert.equal(spanKindLabel("step"), "Passo")
  assert.equal(spanKindLabel("tool"), "Ferramenta")
  assert.equal(spanKindLabel("subagent"), "Subagente")
  assert.equal(spanKindIcon("session"), "◉")
  assert.equal(spanKindIcon("step"), "◆")
  assert.equal(spanKindIcon("tool"), "■")
  assert.equal(spanKindIcon("subagent"), "⬣")
  assert.equal(spanStatusLabel("running"), "Em execução")
  assert.equal(spanStatusLabel("ok"), "Concluído")
  assert.equal(spanStatusLabel("warning"), "Aviso")
  assert.equal(spanStatusLabel("error"), "Erro")
  assert.equal(spanEventLabel("text"), "Texto")
  assert.equal(spanEventLabel("reasoning"), "Raciocínio")
  assert.equal(spanEventLabel("retry"), "Nova tentativa")
  assert.equal(spanEventLabel("note"), "Nota")
})

test("spanTokens normalizes both token shapes and spanCost reads cost", () => {
  const normalized = span({
    kind: "step",
    attributes: {
      tokens: { total: 100, input: 60, output: 30, reasoning: 5, cacheRead: 3, cacheWrite: 2 },
      cost: 0.012,
    },
  })
  assert.deepEqual(spanTokens(normalized), {
    total: 100,
    input: 60,
    output: 30,
    reasoning: 5,
    cacheRead: 3,
    cacheWrite: 2,
  })
  assert.equal(spanCost(normalized), 0.012)

  const raw = span({
    kind: "step",
    attributes: { tokens: { input: 10, output: 4, cache: { read: 1, write: 1 } } },
  })
  assert.deepEqual(spanTokens(raw), {
    total: 16,
    input: 10,
    output: 4,
    reasoning: 0,
    cacheRead: 1,
    cacheWrite: 1,
  })
  assert.equal(spanTokens(span()), undefined)
  assert.equal(spanCost(span()), undefined)
  assert.equal(spanCost(span({ attributes: { cost: -1 } })), undefined)
})

test("spanDurationMs and spanError read span fields", () => {
  assert.equal(spanDurationMs(span({ start: 1000, end: 2500 })), 1500)
  assert.equal(spanDurationMs(span({ start: 1000, end: undefined }), 4000), 3000)
  assert.equal(spanDurationMs(span({ start: 1000, end: 500 })), 0)
  assert.equal(spanError(span({ attributes: { error: "falhou" } })), "falhou")
  assert.equal(spanError(span()), undefined)
})
