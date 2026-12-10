// Pure formatting and session-list helpers for the web UI (task T05).
// No I/O and no Node APIs here, so the same code runs in the browser and
// in unit tests. User-facing strings are pt-PT; comments are English.

export type SessionStatus = "running" | "idle"

export type SessionStatusFilter = "all" | SessionStatus

/** One entry of `GET /api/sessions` (child sessions included, with `parentID`). */
export interface SessionEntry {
  id: string
  title?: string
  agent?: string
  model?: string
  /** `"running"` / `"idle"` from the API; other strings are tolerated. */
  status?: string
  created?: number
  updated?: number
  duration?: number
  cost?: number
  tokens?: {
    total?: number
    input?: number
    output?: number
    reasoning?: number
    cache?: { read?: number; write?: number }
    [key: string]: unknown
  }
  summary?: {
    duration?: number
    cost?: number
    tokens?: {
      total?: number
      input?: number
      output?: number
      reasoning?: number
      cacheRead?: number
      cacheWrite?: number
    }
  }
  parentID?: string
  directory?: string
  projectID?: string
  [key: string]: unknown
}

export interface SessionFilter {
  text?: string
  status?: SessionStatusFilter
}

/** Descendant counts for one root session (all generations, cycle-safe). */
export interface SubagentStats {
  count: number
  runningCount: number
  /** True when at least one descendant session is running. */
  hasRunning: boolean
}

const PLACEHOLDER = "—"

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

/** One-decimal number in pt-PT style: `1.5` -> `"1,5"`, `2` -> `"2"`. */
function formatDecimal(value: number): string {
  if (Number.isInteger(value)) return String(value)
  return value.toFixed(1).replace(".", ",")
}

/**
 * Human duration: `850 ms`, `1,5 s`, `45 s`, `1 min 15 s`, `1 h 05 min`,
 * `1 dia 2 h`, `3 dias`. Invalid or negative input yields `"—"`.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return PLACEHOLDER
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 10_000) {
    const seconds = Math.round((ms / 1000) * 10) / 10
    return `${formatDecimal(seconds)} s`
  }
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds} s`
  const days = Math.floor(totalSeconds / 86_400)
  const hours = Math.floor((totalSeconds % 86_400) / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (days > 0) {
    const dayText = days === 1 ? "1 dia" : `${days} dias`
    return hours > 0 ? `${dayText} ${hours} h` : dayText
  }
  if (hours > 0) return minutes > 0 ? `${hours} h ${pad2(minutes)} min` : `${hours} h`
  if (minutes > 0) return seconds > 0 ? `${minutes} min ${pad2(seconds)} s` : `${minutes} min`
  return `${seconds} s`
}

/**
 * Compact token count: `999`, `1 mil`, `16,4 mil`, `2,5 M`.
 * Invalid or negative input yields `"—"`.
 */
export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count < 0) return PLACEHOLDER
  const value = Math.round(count)
  if (value < 1000) return String(value)
  if (value < 999_950) {
    return `${formatDecimal(Math.round((value / 1000) * 10) / 10)} mil`
  }
  return `${formatDecimal(Math.round((value / 1_000_000) * 10) / 10)} M`
}

/**
 * Cost as reported by OpenCode (USD): `$0`, `$0,0012`, `$0,012`, `$1,50`.
 * Missing or invalid input yields `"—"`.
 */
export function formatCost(cost: number | undefined): string {
  if (cost === undefined || !Number.isFinite(cost) || cost < 0) return PLACEHOLDER
  if (cost === 0) return "$0"
  if (cost >= 1) return `$${cost.toFixed(2).replace(".", ",")}`
  const decimals = cost < 0.01 ? 4 : 3
  let text = cost.toFixed(decimals).replace(".", ",")
  if (text.includes(",")) text = text.replace(/0+$/, "").replace(/,$/, "")
  return `$${text}`
}

/** Absolute date `dd/mm/aaaa` (UTC, so results are timezone-independent). */
export function formatDate(timestamp: number): string {
  if (!Number.isFinite(timestamp)) return PLACEHOLDER
  const date = new Date(timestamp)
  return `${pad2(date.getUTCDate())}/${pad2(date.getUTCMonth() + 1)}/${date.getUTCFullYear()}`
}

/** Absolute date and time `dd/mm/aaaa hh:mm:ss` (UTC). */
export function formatDateTime(timestamp: number): string {
  if (!Number.isFinite(timestamp)) return PLACEHOLDER
  const date = new Date(timestamp)
  const time = `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}`
  return `${formatDate(timestamp)} ${time}`
}

/**
 * Relative time in pt-PT: `agora mesmo`, `há 30 s`, `há 3 min`, `há 1 h`,
 * `há 1 dia`, `há 2 dias`. Older than 30 days falls back to {@link formatDate}.
 * Future timestamps (clock skew) read as `agora mesmo`.
 */
export function formatRelativeTime(timestamp: number, now: number): string {
  if (!Number.isFinite(timestamp) || !Number.isFinite(now)) return PLACEHOLDER
  const diff = now - timestamp
  if (diff < 0) return "agora mesmo"
  const seconds = Math.floor(diff / 1000)
  if (seconds < 10) return "agora mesmo"
  if (seconds < 60) return `há ${seconds} s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `há ${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `há ${hours} h`
  const days = Math.floor(hours / 24)
  if (days < 30) return days === 1 ? "há 1 dia" : `há ${days} dias`
  return formatDate(timestamp)
}

/** Last activity of a session entry: `updated`, falling back to `created`. */
export function sessionLastActivity(session: SessionEntry): number | undefined {
  return finiteOrUndefined(session.updated) ?? finiteOrUndefined(session.created)
}

/**
 * Total tokens of a session entry: the summary total when present, else the
 * raw `tokens.total`, else the sum of the token parts. `undefined` when the
 * API reported no token counters for the entry.
 */
export function sessionTokenTotal(session: SessionEntry): number | undefined {
  // The API summary always carries a total (summarize() zeroes missing
  // counters), so a summary with no positive counters means "unknown",
  // especially once real session counters are also present.
  const summaryTokens = session.summary?.tokens
  const summaryTotal = finiteOrUndefined(summaryTokens?.total)
  if (summaryTotal !== undefined && summaryTotal > 0) return summaryTotal
  const tokens = session.tokens
  if (tokens !== undefined && tokens !== null) {
    const total = finiteOrUndefined(tokens.total)
    if (total !== undefined && total > 0) return total
    const parts: unknown[] = [
      tokens.input,
      tokens.output,
      tokens.reasoning,
      tokens.cache?.read,
      tokens.cache?.write,
    ]
    if (!parts.some((part) => finiteOrUndefined(part) !== undefined)) return undefined
    const sum = parts.reduce<number>((partSum, part) => partSum + (finiteOrUndefined(part) ?? 0), 0)
    if (sum > 0) return sum
    // All-zero raw counters carry no information; fall through to the
    // summary parts before giving up.
    if (summaryTotal !== undefined) return summaryTotal
    return undefined
  }
  if (summaryTotal !== undefined) return summaryTotal
  const summaryParts: unknown[] = [
    summaryTokens?.input,
    summaryTokens?.output,
    summaryTokens?.reasoning,
    summaryTokens?.cacheRead,
    summaryTokens?.cacheWrite,
  ]
  if (!summaryParts.some((part) => finiteOrUndefined(part) !== undefined)) return undefined
  return summaryParts.reduce<number>((sum, part) => sum + (finiteOrUndefined(part) ?? 0), 0)
}

/** Cost of a session entry: top-level `cost`, else the cheap summary cost. */
export function sessionCost(session: SessionEntry): number | undefined {
  const cost = finiteOrUndefined(session.cost)
  if (cost !== undefined && cost >= 0) return cost
  const summaryCost = finiteOrUndefined(session.summary?.cost)
  return summaryCost !== undefined && summaryCost >= 0 ? summaryCost : undefined
}

/**
 * Duration of a session entry in milliseconds: `updated - created` (or
 * `now - created` while running), falling back to the reported `duration`.
 */
export function sessionDurationMs(session: SessionEntry, now?: number): number | undefined {
  const created = finiteOrUndefined(session.created)
  const updated = finiteOrUndefined(session.updated)
  if (created !== undefined) {
    if (typeof session.status === "string" && session.status.toLowerCase() === "running") {
      const end = finiteOrUndefined(now) ?? updated
      if (end !== undefined) return Math.max(0, end - created)
    } else if (updated !== undefined) {
      return Math.max(0, updated - created)
    }
  }
  const duration = finiteOrUndefined(session.duration)
  if (duration !== undefined) return Math.max(0, duration)
  const summaryDuration = finiteOrUndefined(session.summary?.duration)
  if (summaryDuration !== undefined) return Math.max(0, summaryDuration)
  return undefined
}

/**
 * Search normalization: lowercase, accent-insensitive (NFD, combining marks
 * stripped), whitespace collapsed. `"Execução"` -> `"execucao"`.
 */
export function normalizeForSearch(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ")
}

/**
 * Is this entry running? Accepts the API's `"running"` (any casing) and
 * tolerates missing/non-string statuses as idle.
 */
export function isSessionRunning(entry: SessionEntry): boolean {
  return typeof entry?.status === "string" && entry.status.toLowerCase() === "running"
}

/** One project entry of `GET /api/projects` (OpenCode pass-through shape). */
export interface ProjectEntry {
  id: string
  name?: string
  worktree?: string
  directory?: string
  [key: string]: unknown
}

function projectString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/**
 * Display label for a project entry: its name when present, else the last
 * path segment of its worktree/directory. Falls back to the id.
 */
export function projectLabel(project: ProjectEntry): string {
  const name = projectString(project.name)
  if (name !== undefined) return name
  const path = projectString(project.worktree) ?? projectString(project.directory)
  if (path !== undefined) {
    const segments = path.split(/[\\/]+/).filter((segment) => segment.length > 0)
    const last = segments[segments.length - 1]
    if (last !== undefined) return last
    return path
  }
  return String(project.id ?? "")
}

/**
 * Directory to request for a project entry: its worktree/directory when
 * present, else undefined (server default directory).
 */
export function projectDirectory(project: ProjectEntry): string | undefined {
  return projectString(project.worktree) ?? projectString(project.directory)
}

/**
 * Filter session entries by free text (title, agent, model, id;
 * case- and accent-insensitive) and by status. Returns a new array; the
 * input is not mutated. Entries without a readable status only match the
 * `"all"` status filter.
 */
export function filterSessions<T extends SessionEntry>(
  sessions: readonly T[],
  filter: SessionFilter = {},
): T[] {
  const query = filter.text !== undefined ? normalizeForSearch(filter.text) : ""
  const wanted: SessionStatusFilter = filter.status ?? "all"
  return sessions.filter((entry) => {
    if (wanted !== "all") {
      if (typeof entry.status !== "string" || entry.status.toLowerCase() !== wanted) {
        return false
      }
    }
    if (query.length === 0) return true
    const fields = [entry.title, entry.agent, entry.model, entry.id]
    const haystack = normalizeForSearch(
      fields.filter((field): field is string => typeof field === "string").join(" "),
    )
    return haystack.includes(query)
  })
}

/**
 * Root sessions only: entries with no `parentID`, plus orphans whose parent
 * is not in the list (so they stay reachable instead of vanishing).
 * Order is preserved.
 */
export function rootSessions<T extends SessionEntry>(sessions: readonly T[]): T[] {
  const ids = new Set<string>()
  for (const entry of sessions) {
    if (entry !== null && entry !== undefined && typeof entry.id === "string") {
      ids.add(entry.id)
    }
  }
  return sessions.filter((entry) => {
    if (entry === null || entry === undefined || typeof entry.id !== "string") return false
    const parentID = typeof entry.parentID === "string" ? entry.parentID : ""
    return parentID.length === 0 || !ids.has(parentID)
  })
}

/**
 * For each root session id, how many descendant (subagent) sessions hang
 * from it across all generations, and how many of them are running.
 * Cycle-safe: each descendant is counted once.
 */
export function subagentStats(
  sessions: readonly SessionEntry[],
): Record<string, SubagentStats> {
  const byId = new Map<string, SessionEntry>()
  for (const entry of sessions) {
    if (
      entry !== null &&
      entry !== undefined &&
      typeof entry.id === "string" &&
      !byId.has(entry.id)
    ) {
      byId.set(entry.id, entry)
    }
  }
  const childrenByParent = new Map<string, string[]>()
  for (const entry of byId.values()) {
    const parentID = typeof entry.parentID === "string" ? entry.parentID : ""
    if (parentID.length > 0 && byId.has(parentID)) {
      const siblings = childrenByParent.get(parentID)
      if (siblings !== undefined) siblings.push(entry.id)
      else childrenByParent.set(parentID, [entry.id])
    }
  }
  const result: Record<string, SubagentStats> = {}
  for (const root of rootSessions([...byId.values()])) {
    let count = 0
    let runningCount = 0
    const visited = new Set<string>([root.id])
    const stack: string[] = [...(childrenByParent.get(root.id) ?? [])]
    while (stack.length > 0) {
      const id = stack.pop()
      if (id === undefined || visited.has(id)) continue
      visited.add(id)
      count += 1
      const node = byId.get(id)
      if (
        node !== undefined &&
        typeof node.status === "string" &&
        node.status.toLowerCase() === "running"
      ) {
        runningCount += 1
      }
      for (const childID of childrenByParent.get(id) ?? []) stack.push(childID)
    }
    result[root.id] = { count, runningCount, hasRunning: runningCount > 0 }
  }
  return result
}
