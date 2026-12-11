// Pure helpers for live updates (task T04): detect session-list changes and
// trace changes without any I/O, so the same code can run on the server (to
// decide what to push over SSE) and in the browser (to decide what to
// re-render). No Node APIs here.

import type { Span } from "./trace.ts"

/**
 * The slice of a session record that live change detection looks at.
 * Accepts both the raw OpenCode session shape (`time.updated`, as in
 * `test/fixtures/session.json`) and the shaped list item served by
 * `GET /api/sessions` (flat `updated` plus a `status` of
 * `"running"`/`"idle"`).
 */
export interface LiveSessionLike {
  id: string
  status?: string
  updated?: number
  time?: { updated?: number }
  [key: string]: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function updatedOf(session: LiveSessionLike): number | undefined {
  const fromTime = isRecord(session.time) ? finiteNumber(session.time.updated) : undefined
  if (fromTime !== undefined) return fromTime
  return finiteNumber(session.updated)
}

function statusOf(session: LiveSessionLike): string {
  return typeof session.status === "string" ? session.status.toLowerCase() : ""
}

interface SessionStamp {
  updated: number | undefined
  status: string
}

function stampSessions(
  sessions: readonly LiveSessionLike[] | null | undefined,
): Map<string, SessionStamp> {
  const map = new Map<string, SessionStamp>()
  if (!Array.isArray(sessions)) return map
  for (const session of sessions) {
    if (!isRecord(session)) continue
    const rawId = (session as Record<string, unknown>).id
    if (typeof rawId !== "string" || rawId.length === 0) continue
    // Last occurrence wins for a duplicated id; insertion order of the
    // first occurrence is kept by Map.
    map.set(rawId, {
      updated: updatedOf(session as LiveSessionLike),
      status: statusOf(session as LiveSessionLike),
    })
  }
  return map
}

/**
 * Ids whose session changed between two lists, compared by `time.updated`
 * (or the flat `updated`) and `status` only.
 *
 * The result contains, in `next` order, every id that is new in `next` or
 * whose updated/status stamp differs from `prev`, followed (in `prev`
 * order) by ids present in `prev` but removed from `next`. The result is
 * empty exactly when both lists hold the same ids with the same stamps
 * (order alone does not count as a change). Entries without a string `id`
 * are ignored, as are non-array inputs (treated as empty lists).
 */
export function changedSessions(
  prev: readonly LiveSessionLike[] | null | undefined,
  next: readonly LiveSessionLike[] | null | undefined,
): string[] {
  const prevMap = stampSessions(prev)
  const nextMap = stampSessions(next)
  const changed: string[] = []

  for (const [id, stamp] of nextMap) {
    const before = prevMap.get(id)
    if (before === undefined || before.updated !== stamp.updated || before.status !== stamp.status) {
      changed.push(id)
    }
  }
  for (const id of prevMap.keys()) {
    if (!nextMap.has(id)) changed.push(id)
  }
  return changed
}

// FNV-1a (32-bit): tiny, dependency-free, and stable across runs/platforms.
const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193

function hashText(text: string): string {
  let hash = FNV_OFFSET_BASIS
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, FNV_PRIME) >>> 0
  }
  return hash.toString(16).padStart(8, "0")
}

/**
 * A cheap version stamp for a trace tree: a hash over every span's `id`,
 * `end` and `status`, walked depth-first in tree order. Two traces with
 * the same ids, ends and statuses (names, attributes, events and inputs
 * aside) produce the same version; any span appearing, ending, or changing
 * status changes it. `null`/`undefined` and malformed trees hash as empty.
 */
/**
 * Lifecycle of the browser's live (SSE) connection (task T07):
 * `connecting` (first attempt in flight), `connected` (stream open),
 * `reconnecting` (a retry is scheduled after a drop) and `offline`
 * (retries exhausted / disabled). The UI dot and badge mirror this.
 */
export type LiveConnectionState = "connecting" | "connected" | "reconnecting" | "offline"

/** Delay before the first reconnect attempt (ms). */
export const LIVE_RECONNECT_BASE_MS = 1000

/** Upper bound for the reconnect delay (ms). */
export const LIVE_RECONNECT_MAX_MS = 30_000

/**
 * URL of the live SSE stream (`GET /api/live`), with `dir` and the watched
 * `session` encoded as query parameters when present. Empty strings count
 * as absent, matching the server (which then uses the default directory
 * and watches no session).
 */
export function liveStreamUrl(dir?: string, session?: string): string {
  const params = new URLSearchParams()
  if (dir !== undefined && dir.length > 0) params.set("dir", dir)
  if (session !== undefined && session.length > 0) params.set("session", session)
  const query = params.toString()
  return query.length > 0 ? `/api/live?${query}` : "/api/live"
}

/**
 * Exponential backoff before a reconnect attempt: 1 s, 2 s, 4 s, 8 s, …
 * capped at {@link LIVE_RECONNECT_MAX_MS}. `attempt` is the number of
 * consecutive failures/errors so far (0 = first retry). Negative and
 * non-finite attempts count as 0. Deterministic (no jitter) so the UI
 * countdown and tests agree exactly.
 */
export function reconnectDelayMs(attempt: number): number {
  const safe = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0
  const delay = LIVE_RECONNECT_BASE_MS * 2 ** safe
  return Math.min(delay, LIVE_RECONNECT_MAX_MS)
}

/** pt-PT badge label for a live connection state. */
export function liveStatusText(state: LiveConnectionState): string {
  switch (state) {
    case "connected":
      return "Em direto"
    case "connecting":
      return "A ligar…"
    case "reconnecting":
      return "A reconectar…"
    case "offline":
      return "Sem ligação"
    default:
      return "Sem ligação"
  }
}

/**
 * pt-PT countdown shown while a reconnect is scheduled, e.g.
 * `"nova tentativa em 3 s"`. Sub-second delays read as `"nova tentativa
 * em 1 s"` so the text never says 0 s. Invalid input yields "".
 */
export function liveRetryText(delayMs: number): string {
  if (!Number.isFinite(delayMs)) return ""
  const seconds = Math.max(1, Math.ceil(delayMs / 1000))
  return `nova tentativa em ${seconds} s`
}

function allSpanIds(trace: Span | null | undefined): Set<string> {
  const ids = new Set<string>()
  if (!isRecord(trace)) return ids
  const stack: Span[] = [trace as Span]
  while (stack.length > 0) {
    const span = stack.pop() as Span
    if (typeof span.id === "string" && span.id.length > 0) ids.add(span.id)
    const children = Array.isArray(span.children) ? span.children : []
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i]
      if (isRecord(child)) stack.push(child as Span)
    }
  }
  return ids
}

/**
 * Which span stays selected after a live trace refresh: the previous
 * selection when a span with that id still exists, otherwise the root.
 * `null` when there is no (valid) trace.
 */
export function resolveSelectedSpan(
  selectedId: string | null,
  trace: Span | null | undefined,
): string | null {
  if (!isRecord(trace)) return null
  const rootId = typeof (trace as Span).id === "string" ? (trace as Span).id : ""
  if (rootId.length === 0) return null
  if (selectedId !== null && selectedId.length > 0 && allSpanIds(trace).has(selectedId)) {
    return selectedId
  }
  return rootId
}

/**
 * Collapsed span ids that still exist in `trace`, in their original
 * order. Lets a live refresh keep the user's expand/collapse state while
 * forgetting spans that disappeared (e.g. a session that was replaced).
 */
export function pruneCollapsedIds(
  collapsedIds: Iterable<string> | null | undefined,
  trace: Span | null | undefined,
): string[] {
  if (collapsedIds === null || collapsedIds === undefined) return []
  const ids = allSpanIds(trace)
  const kept: string[] = []
  for (const id of collapsedIds) {
    if (typeof id === "string" && ids.has(id)) kept.push(id)
  }
  return kept
}

/** True when two trace versions differ (i.e. the trace must be re-rendered). */
export function traceChangedSince(previousVersion: string, trace: Span | null | undefined): boolean {
  return traceVersion(trace ?? null) !== previousVersion
}

/**
 * Stamp of the proxy calls joined to a span (T09 join attributes). A new
 * line in `calls.jsonl` changes the trace without touching OpenCode, so the
 * version must see it. Other attributes stay out of the hash.
 */
function proxyStamp(span: Span): string {
  const attributes = isRecord(span.attributes) ? span.attributes : undefined
  if (attributes === undefined) return ""
  const ids = Array.isArray(attributes.proxyCallIds)
    ? attributes.proxyCallIds.filter((value): value is string => typeof value === "string").join(",")
    : ""
  const count = finiteNumber(attributes.proxyCalls)
  return `${count === undefined ? "" : String(count)}:${ids}`
}

export function traceVersion(trace: Span | null | undefined): string {
  let text = ""
  const stack: Span[] = []
  if (isRecord(trace)) stack.push(trace as Span)
  // Iterative DFS so very deep trees cannot overflow the call stack.
  // Children are pushed in reverse so they pop in tree order.
  while (stack.length > 0) {
    const span = stack.pop() as Span
    const end = finiteNumber(span.end)
    const status = typeof span.status === "string" ? span.status : ""
    const id = typeof span.id === "string" ? span.id : ""
    text += `${id}\u001f${end === undefined ? "" : String(end)}\u001f${status}\u001f${proxyStamp(span)}\u001e`
    const children = Array.isArray(span.children) ? span.children : []
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i]
      if (isRecord(child)) stack.push(child as Span)
    }
  }
  return hashText(text)
}
