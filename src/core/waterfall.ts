// Pure layout maths and span helpers for the trace waterfall (task T06).
// No I/O and no Node/DOM APIs here, so the same code runs in the browser
// and in unit tests. User-facing labels are pt-PT; comments are English.

import { formatDuration } from "./format.ts"
import type { Span, SpanEvent, SpanKind, SpanStatus, TokenUsage } from "./trace.ts"

/** Time window covered by a trace, in epoch milliseconds. */
export interface TraceWindow {
  start: number
  end: number
  duration: number
}

/** Horizontal position of a span bar inside the waterfall track, in %. */
export interface SpanBar {
  offsetPct: number
  /** At least {@link MIN_WIDTH_PCT} unless the bar starts at the very end. */
  widthPct: number
}

/** One labelled tick of the time axis. */
export interface AxisTick {
  time: number
  offsetPct: number
  /** pt-PT offset from the window start, e.g. `"0 ms"`, `"2,5 s"`. */
  label: string
}

/** A span together with its indentation depth in the visible tree. */
export interface VisibleSpan {
  span: Span
  depth: number
}

export const MIN_WIDTH_PCT = 0.5

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

/** Every span of a tree, depth-first in tree order (iterative, cycle is
 *  impossible for trees built by `buildTrace`; malformed input is tolerated). */
function walkSpans(root: Span | null | undefined): Span[] {
  if (!isRecord(root)) return []
  const result: Span[] = []
  const stack: Span[] = [root]
  while (stack.length > 0) {
    const span = stack.pop() as Span
    result.push(span)
    const children = Array.isArray(span.children) ? span.children : []
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i]
      if (isRecord(child)) stack.push(child as Span)
    }
  }
  return result
}

/**
 * The window a trace occupies: earliest span start to latest span end
 * (spans without an end count until their start). A trace whose spans all
 * sit on one instant gets a 1 ms window so bars still have room. A missing
 * or malformed trace yields the empty window `{start: 0, end: 0}`.
 */
export function traceWindow(root: Span | null | undefined): TraceWindow {
  let start: number | undefined
  let end: number | undefined
  for (const span of walkSpans(root)) {
    const spanStart = finite(span.start)
    if (spanStart !== undefined && (start === undefined || spanStart < start)) {
      start = spanStart
    }
    const spanEnd = finite(span.end) ?? spanStart
    if (spanEnd !== undefined && (end === undefined || spanEnd > end)) end = spanEnd
  }
  if (start === undefined) return { start: 0, end: 0, duration: 0 }
  const finalEnd = end !== undefined && end > start ? end : start + 1
  return { start, end: finalEnd, duration: finalEnd - start }
}

/**
 * Horizontal bar for one span relative to a window, as percentages of the
 * track width. Spans outside the window are clamped; spans without an end
 * (still running) extend to the window end. Very short spans get at least
 * {@link MIN_WIDTH_PCT}% width so they stay visible and clickable.
 */
export function spanBar(span: Span | null | undefined, window: TraceWindow): SpanBar {
  const start = span !== null && span !== undefined ? finite(span.start) : undefined
  const winStart = finite(window?.start)
  const winDuration = finite(window?.duration)
  const winEnd = finite(window?.end)
  if (start === undefined || winStart === undefined || winEnd === undefined) {
    return { offsetPct: 0, widthPct: 0 }
  }
  if (winDuration === undefined || winDuration <= 0) return { offsetPct: 0, widthPct: 0 }

  const offsetPct = clampPercent(((start - winStart) / winDuration) * 100)
  const rawEnd = finite(span?.end) ?? winEnd
  const spanEnd = Math.max(rawEnd, start)
  if (offsetPct >= 100) return { offsetPct: 100, widthPct: 0 }

  let widthPct = clampPercent(((spanEnd - start) / winDuration) * 100)
  widthPct = Math.min(widthPct, 100 - offsetPct)
  if (widthPct < MIN_WIDTH_PCT) widthPct = Math.min(MIN_WIDTH_PCT, 100 - offsetPct)
  return { offsetPct, widthPct }
}

/** Smallest "nice" step (1/2/5 × a power of ten) that is >= `targetMs`. */
function niceStepMs(targetMs: number): number {
  if (!Number.isFinite(targetMs) || targetMs <= 0) return 1000
  const steps = [
    1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 20_000, 30_000,
    60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000,
    21_600_000, 86_400_000,
  ]
  for (const step of steps) {
    if (step >= targetMs) return step
  }
  const exponent = Math.floor(Math.log10(targetMs))
  const base = 10 ** exponent
  for (const multiplier of [1, 2, 5, 10]) {
    if (multiplier * base >= targetMs) return multiplier * base
  }
  return 10 * base
}

/**
 * Axis ticks for the waterfall header: roughly `maxTicks` labels, starting
 * at the window start and stepping by a nice round interval. Labels are
 * pt-PT offsets from the start (`"0 ms"`, `"1,5 s"`, `"1 min"`), formatted
 * by `formatDuration`. An empty window yields a single tick at its start.
 */
export function axisTicks(window: TraceWindow, maxTicks: number = 6): AxisTick[] {
  const start = finite(window?.start) ?? 0
  const duration = finite(window?.duration) ?? 0
  const limit = Number.isFinite(maxTicks) ? Math.min(12, Math.max(2, Math.round(maxTicks))) : 6
  if (duration <= 0) return [{ time: start, offsetPct: 0, label: formatDuration(0) }]

  const step = niceStepMs(duration / (limit - 1))
  const ticks: AxisTick[] = []
  for (let offset = 0; offset <= duration; offset += step) {
    ticks.push({
      time: start + offset,
      offsetPct: clampPercent((offset / duration) * 100),
      label: formatDuration(offset),
    })
  }
  if (ticks.length === 0) {
    ticks.push({ time: start, offsetPct: 0, label: formatDuration(0) })
  }
  if (ticks[ticks.length - 1].offsetPct < 100) {
    ticks.push({
      time: start + duration,
      offsetPct: 100,
      label: formatDuration(duration),
    })
  }
  return ticks
}

/**
 * Spans to render as rows, depth-first, skipping the children of any span
 * whose id is in `collapsedIds`. The root is depth 0.
 */
export function visibleSpans(
  root: Span | null | undefined,
  collapsedIds?: ReadonlySet<string> | readonly string[],
): VisibleSpan[] {
  if (!isRecord(root)) return []
  const collapsed = collapsedIds instanceof Set ? collapsedIds : new Set(collapsedIds ?? [])
  const result: VisibleSpan[] = []
  const stack: Array<{ span: Span; depth: number }> = [{ span: root, depth: 0 }]
  while (stack.length > 0) {
    const current = stack.pop() as { span: Span; depth: number }
    result.push({ span: current.span, depth: current.depth })
    if (collapsed.has(current.span.id)) continue
    const children = Array.isArray(current.span.children) ? current.span.children : []
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i]
      if (isRecord(child)) stack.push({ span: child as Span, depth: current.depth + 1 })
    }
  }
  return result
}

/** Find a span by id anywhere in the tree. `undefined` when absent. */
export function findSpan(root: Span | null | undefined, id: string): Span | undefined {
  for (const span of walkSpans(root)) {
    if (span.id === id) return span
  }
  return undefined
}

/** pt-PT label for a span kind. */
export function spanKindLabel(kind: SpanKind): string {
  switch (kind) {
    case "session":
      return "Sessão"
    case "turn":
      return "Turno"
    case "step":
      return "Passo"
    case "tool":
      return "Ferramenta"
    case "subagent":
      return "Subagente"
    default:
      return String(kind)
  }
}

/** Small geometric marker used as the kind icon in trace rows. */
export function spanKindIcon(kind: SpanKind): string {
  switch (kind) {
    case "session":
      return "◉"
    case "turn":
      return "↳"
    case "step":
      return "◆"
    case "tool":
      return "■"
    case "subagent":
      return "⬣"
    default:
      return "•"
  }
}

/** pt-PT label for a span status. */
export function spanStatusLabel(status: SpanStatus): string {
  switch (status) {
    case "running":
      return "Em execução"
    case "ok":
      return "Concluído"
    case "warning":
      return "Aviso"
    case "error":
      return "Erro"
    default:
      return String(status)
  }
}

/** pt-PT label for a span event type. */
export function spanEventLabel(type: SpanEvent["type"]): string {
  switch (type) {
    case "text":
      return "Texto"
    case "reasoning":
      return "Raciocínio"
    case "retry":
      return "Nova tentativa"
    case "note":
      return "Nota"
    default:
      return String(type)
  }
}

/**
 * Token usage carried by a span (steps), tolerating both the normalized
 * shape from `buildTrace` (`cacheRead`/`cacheWrite`) and the raw OpenCode
 * shape (`cache.read`/`cache.write`). `undefined` when the span carries no
 * numeric token counters.
 */
export function spanTokens(span: Span | null | undefined): TokenUsage | undefined {
  const raw = span?.attributes?.tokens
  if (!isRecord(raw)) return undefined
  const cache = isRecord(raw.cache) ? raw.cache : {}
  const input = finite(raw.input)
  const output = finite(raw.output)
  const reasoning = finite(raw.reasoning)
  const cacheRead = finite(raw.cacheRead) ?? finite(cache.read)
  const cacheWrite = finite(raw.cacheWrite) ?? finite(cache.write)
  const total = finite(raw.total)
  const parts = [input, output, reasoning, cacheRead, cacheWrite]
  if (total === undefined && !parts.some((part) => part !== undefined)) return undefined
  const normalized = {
    input: input ?? 0,
    output: output ?? 0,
    reasoning: reasoning ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite: cacheWrite ?? 0,
  }
  return {
    ...normalized,
    total: total ?? parts.reduce<number>((sum, part) => sum + (part ?? 0), 0),
  }
}

/** Cost carried by a span, when finite and non-negative. */
export function spanCost(span: Span | null | undefined): number | undefined {
  const cost = finite(span?.attributes?.cost)
  return cost !== undefined && cost >= 0 ? cost : undefined
}

/** Duration of a span in ms; a span without an end runs until `now`. */
export function spanDurationMs(span: Span | null | undefined, now?: number): number {
  const start = span !== null && span !== undefined ? finite(span.start) : undefined
  if (start === undefined) return 0
  const end = finite(span?.end) ?? finite(now) ?? start
  return Math.max(0, end - start)
}

/** Error message carried by a span, when the builder recorded one. */
export function spanError(span: Span | null | undefined): string | undefined {
  const error = span?.attributes?.error
  return typeof error === "string" && error.length > 0 ? error : undefined
}
