import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import {
  buildTrace,
  summarize,
  truncateText,
  MAX_TEXT_LENGTH,
  type OpenCodeMessage,
  type SessionInfo,
  type Span,
} from "../../src/core/trace.ts"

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

function build(): Span {
  return buildTrace(session, messages, children, NOW)
}

function childrenOf(span: Span, kind: Span["kind"]): Span[] {
  return span.children.filter((child) => child.kind === kind)
}

function checkTreeInvariants(span: Span, parentId: string | null): void {
  assert.equal(span.parentId, parentId, span.id)
  assert.ok(span.end === undefined || span.end >= span.start, span.id)
  for (const child of span.children) checkTreeInvariants(child, span.id)
}

test("fixture builds the session -> turn -> step -> tool/subagent tree", () => {
  const root = build()
  assert.equal(root.kind, "session")
  assert.equal(root.parentId, null)
  assert.equal(root.name, "fixture")
  assert.equal(root.start, 1796924026724)

  const turns = childrenOf(root, "turn")
  assert.equal(turns.length, 1)
  const turn = turns[0]
  assert.ok(turn.start <= 1796924027711)
  assert.equal(turn.end, 1796924037555)
  assert.match(turn.input ?? "", /Corre com a tool bash: echo ola/)

  const steps = childrenOf(turn, "step")
  assert.equal(steps.length, 2)
  assert.equal(steps[0].status, "warning")
  assert.equal(steps[1].status, "ok")

  const firstStepChildren = steps[0].children
  assert.deepEqual(
    firstStepChildren.map((child) => child.kind),
    ["tool", "tool", "subagent"],
  )
  const [echoTool, exitTool, subagent] = firstStepChildren
  assert.equal(echoTool.name, "bash echo ola")
  assert.equal(echoTool.attributes.exitCode, 0)
  assert.equal(exitTool.attributes.exitCode, 3)
  assert.match(subagent.attributes.sessionId as string, /^ses_demo0000/)
  assert.equal(subagent.parentId, steps[0].id)

  const subTurns = childrenOf(subagent, "turn")
  assert.equal(subTurns.length, 1)
  const subSteps = childrenOf(subTurns[0], "step")
  assert.equal(subSteps.length, 2)
  const subTools = subSteps.flatMap((step) => childrenOf(step, "tool"))
  assert.equal(subTools.length, 1)
  assert.equal(subTools[0].name, "bash echo subagente")
  assert.equal(subTools[0].attributes.exitCode, 0)

  assert.equal(steps[1].children.length, 0)
  assert.deepEqual(
    steps[1].events.map((event) => event.type),
    ["text"],
  )
  assert.equal(steps[1].events[0].text, "feito")

  checkTreeInvariants(root, null)
})

test("bash exit 3 is a warning and propagates to turn and session", () => {
  const root = build()
  const turn = childrenOf(root, "turn")[0]
  const firstStep = childrenOf(turn, "step")[0]
  const [echoTool, exitTool] = firstStep.children
  assert.equal(echoTool.status, "ok")
  assert.equal(exitTool.status, "warning")
  assert.equal(turn.status, "warning")
  assert.equal(root.status, "warning")
})

test("summarize totals cover nested subagent steps, tools and warnings", () => {
  const summary = summarize(build())
  assert.equal(summary.tokens.input, 8061 + 8362 + 6123 + 6207)
  assert.equal(summary.tokens.output, 210 + 11 + 67 + 12)
  assert.equal(summary.tokens.reasoning, 271 + 52 + 128 + 83)
  assert.equal(summary.tokens.cacheRead, 0)
  assert.equal(summary.tokens.cacheWrite, 0)
  assert.equal(summary.tokens.total, 8542 + 8425 + 6318 + 6302)
  assert.equal(summary.cost, 0)
  assert.equal(summary.toolCalls, 4)
  assert.equal(summary.errors, 0)
  assert.equal(summary.warnings, 1)
  assert.ok(summary.duration > 0)
})

test("a task tool without its child session stays a tool span with a note", () => {
  const root = buildTrace(session, messages, {}, NOW)
  const turn = childrenOf(root, "turn")[0]
  const step = childrenOf(turn, "step")[0]
  assert.deepEqual(
    step.children.map((child) => child.kind),
    ["tool", "tool", "tool"],
  )
  const taskTool = step.children[2]
  assert.equal(taskTool.attributes.missingChild, true)
  assert.match(String(taskTool.attributes.sessionId), /^ses_demo0000/)
  assert.ok(taskTool.events.some((event) => event.type === "note"))
})

test("an assistant message without time.completed is running, ending at now", () => {
  const runningMessages = structuredClone(messages) as OpenCodeMessage[]
  const last = runningMessages[2]
  delete (last.info.time as { completed?: number }).completed
  const root = buildTrace(session, runningMessages, children, NOW)
  const turn = childrenOf(root, "turn")[0]
  const steps = childrenOf(turn, "step")
  assert.equal(steps[1].status, "running")
  assert.equal(steps[1].end, NOW)
  assert.equal(turn.status, "running")
  assert.equal(root.status, "running")
  assert.equal(root.end, NOW)
})

test("a running tool keeps the step running and ends at now", () => {
  const runningMessages = structuredClone(messages) as OpenCodeMessage[]
  const toolPart = runningMessages[1].parts.find((part) => part.type === "tool")
  assert.ok(toolPart)
  toolPart.state = { ...toolPart.state, status: "running", time: { start: 1796924031493 } }
  const root = buildTrace(session, runningMessages, children, NOW)
  const turn = childrenOf(root, "turn")[0]
  const step = childrenOf(turn, "step")[0]
  assert.equal(step.children[0].status, "running")
  assert.equal(step.children[0].end, NOW)
  assert.equal(step.status, "running")
  assert.equal(root.status, "running")
})

test("parts outside a step join the step they follow; a retry warns the step", () => {
  const synthetic: OpenCodeMessage[] = [
    {
      info: { id: "u1", role: "user", time: { created: 1000 } },
      parts: [{ type: "text", text: "prompt" }],
    },
    {
      info: {
        id: "a1",
        role: "assistant",
        time: { created: 1100, completed: 3000 },
        modelID: "m",
        providerID: "p",
      },
      parts: [
        { type: "step-start", time: { start: 1100, end: 1200 } },
        { type: "retry", time: { start: 1300, end: 1400 } },
        { type: "text", text: "working", time: { start: 1500, end: 1600 } },
        {
          type: "step-finish",
          reason: "stop",
          cost: 1.5,
          tokens: { total: 10, input: 6, output: 3, reasoning: 1, cache: { read: 2, write: 1 } },
          time: { start: 2900, end: 3000 },
        },
        { type: "text", text: "after-the-step", time: { start: 3050, end: 3100 } },
      ],
    },
  ]
  const root = buildTrace({ id: "s1", title: "synthetic" }, synthetic, {}, 5000)
  const turn = childrenOf(root, "turn")[0]
  assert.equal(turn.status, "warning")
  const steps = childrenOf(turn, "step")
  assert.equal(steps.length, 1)
  assert.equal(steps[0].status, "warning")
  assert.equal(steps[0].events.length, 3)
  assert.equal(steps[0].events[0].type, "retry")
  assert.equal(steps[0].events[2].text, "after-the-step")
  const summary = summarize(root)
  assert.equal(summary.cost, 1.5)
  assert.equal(summary.tokens.input, 6)
  assert.equal(summary.tokens.cacheRead, 2)
  assert.equal(summary.warnings, 1)
})

test("truncateText caps input/output at 20000 characters with a marker", () => {
  const long = "x".repeat(MAX_TEXT_LENGTH + 5000)
  const truncated = truncateText(long)
  assert.ok(truncated.startsWith("x".repeat(MAX_TEXT_LENGTH)))
  assert.match(truncated, /\.\.\. \(truncated, 5000 more characters\)/)
  assert.equal(truncateText("short"), "short")
})
