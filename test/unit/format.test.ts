import assert from "node:assert/strict"
import { test } from "node:test"

import {
  filterSessions,
  formatCost,
  formatDate,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
  formatTokens,
  isSessionRunning,
  normalizeForSearch,
  projectDirectory,
  projectLabel,
  rootSessions,
  sessionCost,
  sessionDurationMs,
  sessionLastActivity,
  sessionTokenTotal,
  subagentStats,
} from "../../src/core/format.ts"
import type { ProjectEntry, SessionEntry } from "../../src/core/format.ts"

const T0 = Date.UTC(2026, 11, 10, 12, 0, 0) // 2026-12-10T12:00:00Z

function entry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    id: "ses_root",
    title: "Execução da tarefa",
    agent: "build",
    model: "demo-model",
    status: "idle",
    created: T0,
    updated: T0 + 60_000,
    ...overrides,
  }
}

// --- formatDuration ---

test("formatDuration covers ms, seconds, minutes, hours and days", () => {
  assert.equal(formatDuration(0), "0 ms")
  assert.equal(formatDuration(450), "450 ms")
  assert.equal(formatDuration(999), "999 ms")
  assert.equal(formatDuration(1000), "1 s")
  assert.equal(formatDuration(1500), "1,5 s")
  assert.equal(formatDuration(2500), "2,5 s")
  assert.equal(formatDuration(9999), "10 s")
  assert.equal(formatDuration(45_000), "45 s")
  assert.equal(formatDuration(60_000), "1 min")
  assert.equal(formatDuration(75_000), "1 min 15 s")
  assert.equal(formatDuration(3_600_000), "1 h")
  assert.equal(formatDuration(3_900_000), "1 h 05 min")
  assert.equal(formatDuration(86_400_000), "1 dia")
  assert.equal(formatDuration(93_600_000), "1 dia 2 h")
  assert.equal(formatDuration(259_200_000), "3 dias")
})

test("formatDuration rejects invalid input", () => {
  assert.equal(formatDuration(-1), "—")
  assert.equal(formatDuration(Number.NaN), "—")
  assert.equal(formatDuration(Number.POSITIVE_INFINITY), "—")
})

// --- formatTokens ---

test("formatTokens uses plain, mil and M forms", () => {
  assert.equal(formatTokens(0), "0")
  assert.equal(formatTokens(999), "999")
  assert.equal(formatTokens(1000), "1 mil")
  assert.equal(formatTokens(16423), "16,4 mil")
  assert.equal(formatTokens(1500), "1,5 mil")
  assert.equal(formatTokens(2_500_000), "2,5 M")
  assert.equal(formatTokens(1_000_000), "1 M")
})

test("formatTokens rounds and rejects invalid input", () => {
  assert.equal(formatTokens(999.6), "1 mil")
  assert.equal(formatTokens(-5), "—")
  assert.equal(formatTokens(Number.NaN), "—")
})

// --- formatCost ---

test("formatCost formats USD amounts in pt-PT", () => {
  assert.equal(formatCost(undefined), "—")
  assert.equal(formatCost(0), "$0")
  assert.equal(formatCost(0.0012), "$0,0012")
  assert.equal(formatCost(0.01), "$0,01")
  assert.equal(formatCost(0.012), "$0,012")
  assert.equal(formatCost(0.5), "$0,5")
  assert.equal(formatCost(1.5), "$1,50")
  assert.equal(formatCost(12.345), "$12,35")
})

test("formatCost rejects invalid input", () => {
  assert.equal(formatCost(-1), "—")
  assert.equal(formatCost(Number.NaN), "—")
})

// --- formatDate / formatDateTime ---

test("formatDate and formatDateTime use UTC dd/mm/aaaa", () => {
  assert.equal(formatDate(T0), "10/12/2026")
  assert.equal(formatDateTime(T0), "10/12/2026 12:00:00")
  assert.equal(formatDate(Number.NaN), "—")
  assert.equal(formatDateTime(Number.POSITIVE_INFINITY), "—")
})

// --- formatRelativeTime ---

test("formatRelativeTime covers agora, seconds, minutes, hours and days", () => {
  assert.equal(formatRelativeTime(T0, T0), "agora mesmo")
  assert.equal(formatRelativeTime(T0, T0 + 9_000), "agora mesmo")
  assert.equal(formatRelativeTime(T0, T0 + 30_000), "há 30 s")
  assert.equal(formatRelativeTime(T0, T0 + 3 * 60_000), "há 3 min")
  assert.equal(formatRelativeTime(T0, T0 + 3_600_000), "há 1 h")
  assert.equal(formatRelativeTime(T0, T0 + 5 * 3_600_000), "há 5 h")
  assert.equal(formatRelativeTime(T0, T0 + 86_400_000), "há 1 dia")
  assert.equal(formatRelativeTime(T0, T0 + 2 * 86_400_000), "há 2 dias")
})

test("formatRelativeTime handles future, old and invalid timestamps", () => {
  assert.equal(formatRelativeTime(T0, T0 - 60_000), "agora mesmo")
  assert.equal(formatRelativeTime(T0, T0 + 40 * 86_400_000), "10/12/2026")
  assert.equal(formatRelativeTime(Number.NaN, T0), "—")
  assert.equal(formatRelativeTime(T0, Number.NaN), "—")
})

// --- session derived values ---

test("sessionLastActivity prefers updated and falls back to created", () => {
  assert.equal(sessionLastActivity(entry()), T0 + 60_000)
  assert.equal(sessionLastActivity({ id: "x", created: T0 }), T0)
  assert.equal(sessionLastActivity({ id: "x" }), undefined)
})

test("sessionTokenTotal prefers summary, then tokens.total, then the parts", () => {
  assert.equal(
    sessionTokenTotal(
      entry({ summary: { tokens: { total: 42 } }, tokens: { total: 9 } }),
    ),
    42,
  )
  assert.equal(sessionTokenTotal(entry({ tokens: { total: 9 } })), 9)
  assert.equal(
    sessionTokenTotal(
      entry({ tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 4 } } }),
    ),
    20,
  )
  assert.equal(sessionTokenTotal(entry()), undefined)
  assert.equal(sessionTokenTotal(entry({ tokens: {} })), undefined)
  // T03 always attaches a zeroed summary when cheap counters exist: a real
  // session counter must win over that placeholder summary.
  assert.equal(
    sessionTokenTotal(
      entry({ summary: { tokens: { total: 0 } }, tokens: { input: 100, output: 23 } }),
    ),
    123,
  )
  assert.equal(sessionTokenTotal(entry({ summary: { tokens: { total: 0 } } })), 0)
  assert.equal(
    sessionTokenTotal(entry({ summary: { tokens: { input: 7, output: 1 } } })),
    8,
  )
})

test("sessionCost prefers the top-level cost, then the summary cost", () => {
  assert.equal(sessionCost(entry({ cost: 1.5, summary: { cost: 9 } })), 1.5)
  assert.equal(sessionCost(entry({ summary: { cost: 0.25 } })), 0.25)
  assert.equal(sessionCost(entry()), undefined)
  assert.equal(sessionCost(entry({ cost: -1 })), undefined)
})

test("isSessionRunning tolerates casing and missing status", () => {
  assert.equal(isSessionRunning(entry({ status: "running" })), true)
  assert.equal(isSessionRunning(entry({ status: "RUNNING" })), true)
  assert.equal(isSessionRunning(entry({ status: "idle" })), false)
  assert.equal(isSessionRunning({ id: "x" }), false)
})

test("projectLabel and projectDirectory use name, then path tail, then id", () => {
  const named: ProjectEntry = { id: "p1", name: "agent-traces", worktree: "C:\\work\\agent-traces" }
  assert.equal(projectLabel(named), "agent-traces")
  assert.equal(projectDirectory(named), "C:\\work\\agent-traces")
  assert.equal(projectLabel({ id: "p2", worktree: "C:\\work\\repo" }), "repo")
  assert.equal(projectDirectory({ id: "p2", directory: "/srv/repo" }), "/srv/repo")
  assert.equal(projectLabel({ id: "p3" }), "p3")
  assert.equal(projectDirectory({ id: "p3" }), undefined)
})

test("sessionDurationMs uses updated-created, now while running, then fallbacks", () => {
  assert.equal(sessionDurationMs(entry()), 60_000)
  assert.equal(
    sessionDurationMs(entry({ status: "running" }), T0 + 120_000),
    120_000,
  )
  assert.equal(sessionDurationMs(entry({ updated: undefined, duration: 5_000 })), 5_000)
  assert.equal(
    sessionDurationMs(entry({ updated: undefined, summary: { duration: 7_000 } })),
    7_000,
  )
  assert.equal(sessionDurationMs({ id: "x" }), undefined)
  // updated before created clamps to zero
  assert.equal(sessionDurationMs(entry({ updated: T0 - 1000 })), 0)
})

// --- normalize / filter ---

test("normalizeForSearch folds case, accents and whitespace", () => {
  assert.equal(normalizeForSearch("  Execução  RÁPIDA "), "execucao rapida")
  assert.equal(normalizeForSearch("AÇÃO"), "acao")
  assert.equal(normalizeForSearch(""), "")
})

const LIST: SessionEntry[] = [
  entry({ id: "ses_1", title: "Execução da tarefa", agent: "build", model: "demo-model", status: "running" }),
  entry({ id: "ses_2", title: "Revisão de código", agent: "plan", model: "gpt-5", status: "idle" }),
  entry({ id: "ses_3", title: null as unknown as string, agent: "explore", model: "demo-model", status: "idle" }),
]

test("filterSessions matches by text across title/agent/model/id, accent-insensitively", () => {
  assert.deepEqual(
    filterSessions(LIST, { text: "execucao" }).map((s) => s.id),
    ["ses_1"],
  )
  assert.deepEqual(
    filterSessions(LIST, { text: "REVISÃO" }).map((s) => s.id),
    ["ses_2"],
  )
  assert.deepEqual(
    filterSessions(LIST, { text: "demo-model" }).map((s) => s.id),
    ["ses_1", "ses_3"],
  )
  assert.deepEqual(
    filterSessions(LIST, { text: "ses_2" }).map((s) => s.id),
    ["ses_2"],
  )
  assert.deepEqual(filterSessions(LIST, { text: "nao-existe" }), [])
})

test("filterSessions combines text and status, tolerates missing status", () => {
  assert.deepEqual(
    filterSessions(LIST, { status: "running" }).map((s) => s.id),
    ["ses_1"],
  )
  assert.deepEqual(
    filterSessions(LIST, { status: "idle" }).map((s) => s.id),
    ["ses_2", "ses_3"],
  )
  assert.deepEqual(
    filterSessions(LIST, { text: "demo", status: "idle" }).map((s) => s.id),
    ["ses_3"],
  )
  const noStatus: SessionEntry[] = [{ id: "ses_x", title: "sem estado" }]
  assert.deepEqual(filterSessions(noStatus, {}).map((s) => s.id), ["ses_x"])
  assert.deepEqual(filterSessions(noStatus, { status: "running" }), [])
})

test("filterSessions does not mutate the input", () => {
  const before = LIST.map((s) => s.id)
  filterSessions(LIST, { text: "build", status: "running" })
  assert.deepEqual(LIST.map((s) => s.id), before)
})

// --- roots and subagents ---

test("rootSessions keeps roots and orphans, drops children", () => {
  const sessions: SessionEntry[] = [
    entry({ id: "ses_root" }),
    entry({ id: "ses_child", parentID: "ses_root" }),
    entry({ id: "ses_grandchild", parentID: "ses_child" }),
    entry({ id: "ses_orphan", parentID: "ses_missing" }),
  ]
  assert.deepEqual(
    rootSessions(sessions).map((s) => s.id),
    ["ses_root", "ses_orphan"],
  )
})

test("subagentStats counts descendants across generations and running ones", () => {
  const sessions: SessionEntry[] = [
    entry({ id: "ses_root", status: "idle" }),
    entry({ id: "ses_child", parentID: "ses_root", status: "running" }),
    entry({ id: "ses_grandchild", parentID: "ses_child", status: "running" }),
    entry({ id: "ses_child2", parentID: "ses_root", status: "idle" }),
    entry({ id: "ses_other" }),
  ]
  const stats = subagentStats(sessions)
  assert.deepEqual(stats.ses_root, { count: 3, runningCount: 2, hasRunning: true })
  assert.deepEqual(stats.ses_other, { count: 0, runningCount: 0, hasRunning: false })
})

test("subagentStats is cycle-safe and tolerates duplicates/missing parents", () => {
  const sessions: SessionEntry[] = [
    entry({ id: "a", parentID: "b", status: "running" }),
    entry({ id: "b", parentID: "a", status: "idle" }),
    entry({ id: "c", parentID: "ghost", status: "idle" }),
    entry({ id: "c", parentID: "ghost", status: "running" }),
  ]
  const stats = subagentStats(sessions)
  // Pure cycles have no root: the traversal must terminate without hanging
  // or throwing, and the orphan (parent missing from the list) still counts.
  assert.equal(stats.c?.count, 0)
  assert.deepEqual(stats.c, { count: 0, runningCount: 0, hasRunning: false })
})
