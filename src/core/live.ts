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
    text += `${id}\u001f${end === undefined ? "" : String(end)}\u001f${status}\u001e`
    const children = Array.isArray(span.children) ? span.children : []
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i]
      if (isRecord(child)) stack.push(child as Span)
    }
  }
  return hashText(text)
}
