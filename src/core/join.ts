// Pure join between proxy call-log entries and trace step spans (task T09).
// No I/O and no Node APIs here, so the same code runs on the server and in
// unit tests. The verified log format is in docs/PLAN.md (T09): one JSON
// object per line with ISO-8601 `start`/`end`, `session`, `alias`, `routed`,
// `model_group`, `model`, `provider`, `status`, `latency_ms`, `tokens`,
// `cost`, `stream`, `call_id`, `offpeak`, `fallback`, `error_class`,
// `error` and `retries` (any field may be missing).

import type { Span, TokenUsage } from "./trace.ts"

/** One parsed line of the proxy `calls.jsonl` log (verified fields). */
export interface ProxyCall {
  start: number
  end?: number
  session?: string
  callId?: string
  alias?: string
  routed?: string
  modelGroup?: string
  model?: string
  provider?: string
  status?: string
  latencyMs?: number
  tokens?: { prompt: number; completion: number; total: number }
  cost?: number
  stream?: boolean
  offpeak?: boolean
  fallback?: boolean
  retries?: number
  errorClass?: string
  error?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/** Parse an ISO-8601 timestamp to epoch ms; `undefined` when unreadable. */
export function parseCallTime(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * Parse one `calls.jsonl` line (already-split text, or a raw JSON value from
 * an already-parsed object). Returns `undefined` for blank/malformed lines
 * and for entries without a readable `start` — those can never be placed on
 * a step window. Booleans follow the verified format (`fallback`/`offpeak`/
 * `stream`); non-boolean values are ignored rather than guessed.
 */
export function parseProxyCall(line: string | unknown): ProxyCall | undefined {
  let record: Record<string, unknown>
  if (typeof line === "string") {
    const trimmed = line.trim()
    if (trimmed.length === 0) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return undefined
    }
    if (!isRecord(parsed)) return undefined
    record = parsed
  } else if (isRecord(line)) {
    record = line
  } else {
    return undefined
  }

  const start = parseCallTime(record.start)
  if (start === undefined) return undefined

  const call: ProxyCall = { start }
  const end = parseCallTime(record.end)
  if (end !== undefined && end >= start) call.end = end
  const session = str(record.session)
  if (session !== undefined) call.session = session
  const callId = str(record.call_id) ?? str(record.callId)
  if (callId !== undefined) call.callId = callId
  const alias = str(record.alias)
  if (alias !== undefined) call.alias = alias
  const routed = str(record.routed)
  if (routed !== undefined) call.routed = routed
  const modelGroup = str(record.model_group) ?? str(record.modelGroup)
  if (modelGroup !== undefined) call.modelGroup = modelGroup
  const model = str(record.model)
  if (model !== undefined) call.model = model
  const provider = str(record.provider)
  if (provider !== undefined) call.provider = provider
  const status = str(record.status)
  if (status !== undefined) call.status = status
  const latencyMs = num(record.latency_ms) ?? num(record.latencyMs)
  if (latencyMs !== undefined) call.latencyMs = latencyMs
  if (isRecord(record.tokens)) {
    const raw = record.tokens
    const prompt = num(raw.prompt_tokens) ?? num(raw.prompt) ?? num(raw.input) ?? 0
    const completion = num(raw.completion_tokens) ?? num(raw.completion) ?? num(raw.output) ?? 0
    const total = num(raw.total_tokens) ?? num(raw.total) ?? prompt + completion
    call.tokens = { prompt, completion, total }
  }
  const cost = num(record.cost)
  if (cost !== undefined) call.cost = cost
  if (typeof record.stream === "boolean") call.stream = record.stream
  if (typeof record.offpeak === "boolean") call.offpeak = record.offpeak
  if (typeof record.fallback === "boolean") call.fallback = record.fallback
  const retries = num(record.retries)
  if (retries !== undefined) call.retries = retries
  const errorClass = str(record.error_class) ?? str(record.errorClass)
  if (errorClass !== undefined) call.errorClass = errorClass
  const error = str(record.error)
  if (error !== undefined) call.error = error
  return call
}

/** Parse a whole `calls.jsonl` text (one JSON object per line). */
export function parseCallLog(text: string | null | undefined): ProxyCall[] {
  if (typeof text !== "string" || text.length === 0) return []
  const calls: ProxyCall[] = []
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseProxyCall(line)
    if (parsed !== undefined) calls.push(parsed)
  }
  return calls
}

// --- matching ---

interface StepCandidate {
  span: Span
  sessionId: string | undefined
  model: string | undefined
  provider: string | undefined
  start: number
  end: number
}

function sessionIdOf(span: Span): string | undefined {
  const attributes = isRecord(span.attributes) ? span.attributes : {}
  const sessionId = str(attributes.sessionId)
  if (sessionId !== undefined) return sessionId
  const fromId = str(span.id)
  if (fromId !== undefined && fromId.startsWith("session:") && fromId.length > "session:".length) {
    return fromId.slice("session:".length)
  }
  return undefined
}

function stepModelOf(span: Span): string | undefined {
  const attributes = isRecord(span.attributes) ? span.attributes : {}
  return str(attributes.model) ?? str(attributes.modelID)
}

function stepProviderOf(span: Span): string | undefined {
  const attributes = isRecord(span.attributes) ? span.attributes : {}
  return str(attributes.providerID)
}

/**
 * Collect every step span in tree order, remembering which session each
 * step belongs to (subagent steps belong to their child session, not the
 * root). A step's effective end is its own end (or its start when it has
 * none), extended only so it never ends before it starts.
 */
function collectSteps(root: Span | null | undefined): StepCandidate[] {
  const result: StepCandidate[] = []
  if (!isRecord(root)) return result
  const stack: Array<{ span: Span; sessionId: string | undefined }> = [
    { span: root, sessionId: undefined },
  ]
  while (stack.length > 0) {
    const current = stack.pop() as { span: Span; sessionId: string | undefined }
    const span = current.span
    let sessionId = current.sessionId
    if (span.kind === "session") sessionId = sessionIdOf(span) ?? sessionId
    if (span.kind === "subagent") {
      const own = str(isRecord(span.attributes) ? span.attributes.sessionId : undefined)
      if (own !== undefined) sessionId = own
    }
    if (span.kind === "step") {
      const start = typeof span.start === "number" && Number.isFinite(span.start) ? span.start : 0
      const rawEnd = typeof span.end === "number" && Number.isFinite(span.end) ? span.end : start
      result.push({
        span,
        sessionId,
        model: stepModelOf(span),
        provider: stepProviderOf(span),
        start,
        end: Math.max(rawEnd, start),
      })
    }
    const children = Array.isArray(span.children) ? span.children : []
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i]
      if (isRecord(child)) stack.push({ span: child as Span, sessionId })
    }
  }
  return result
}

function overlaps(call: ProxyCall, step: StepCandidate): boolean {
  const callEnd = call.end ?? call.start
  return call.start <= step.end && callEnd >= step.start
}

function distanceToStep(call: ProxyCall, step: StepCandidate): number {
  if (call.start < step.start) return step.start - call.start
  if (call.start > step.end) return call.start - step.end
  return 0
}

/** Rank: session match first, then time hit, then model match, then distance. */
function modelsEqual(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false
  if (a === b) return true
  const short = (value: string): string =>
    value.includes("/") ? value.slice(value.lastIndexOf("/") + 1) : value
  return short(a) === short(b)
}

function rankCall(call: ProxyCall, step: StepCandidate): [number, number, number, number] {
  const sessionMatch = call.session !== undefined && step.sessionId !== undefined && call.session === step.sessionId ? 0 : 1
  const timeHit = overlaps(call, step) ? 0 : 1
  const modelMatch = modelsEqual(call.model, step.model) ? 0 : 1
  return [sessionMatch, timeHit, modelMatch, distanceToStep(call, step)]
}

function compareRank(a: [number, number, number, number], b: [number, number, number, number]): number {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

/**
 * Which step a call belongs to. Session id wins first (verified: OpenCode
 * requests carry the real `ses_...` session id), then time overlap, then a
 * real-model match, then nearest step start. Calls whose `session` names a
 * different session are never attached when the target session is known;
 * session-less calls (`gw-<hash>` / absent) only join by time/model inside
 * this trace. Returns `undefined` when no step is a plausible home.
 */
export function matchCallToStep(
  call: ProxyCall | null | undefined,
  root: Span | null | undefined,
): Span | undefined {
  if (!isRecord(call) || !isRecord(root)) return undefined
  const start = num((call as Record<string, unknown>).start)
  if (start === undefined) return undefined
  const steps = collectSteps(root)
  if (steps.length === 0) return undefined

  const rawSession = str((call as Record<string, unknown>).session)
  // Gateway ids (`gw-<hash>`) identify other clients, not an OpenCode
  // session: treat them as session-less (join by time/model only).
  const session = rawSession !== undefined && rawSession.startsWith("gw-") ? undefined : rawSession
  const rootSpan = root as Span
  const traceSessionId = sessionIdOf(rootSpan)

  let best: StepCandidate | undefined
  let bestRank: [number, number, number, number] | undefined
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index] as StepCandidate
    // A call that names another session never belongs to this trace.
    if (session !== undefined && traceSessionId !== undefined && session !== traceSessionId) {
      // Child-session calls (subagent steps) still match their own steps.
      if (step.sessionId === undefined || step.sessionId !== session) continue
    }
    // Parent/child steps overlap in time (a subagent runs inside its
    // parent step). Session-first ranking prefers a child step for a
    // child-session call; the root-session call inside the parent window
    // keeps the parent step (session match outranks the child steps).
    const rank = rankCall({ ...call, session } as ProxyCall, step)
    // The best candidate must be a session hit or a time hit; a call that
    // merely sits near a step at a different time is not attached.
    const plausible = rank[0] === 0 || rank[1] === 0
    if (!plausible) continue
    if (best === undefined || bestRank === undefined || compareRank(rank, bestRank) < 0) {
      best = step
      bestRank = rank
    }
  }
  return best?.span
}

// --- attributes / badge ---

export interface ProxyCallSummary {
  callCount: number
  calls: ProxyCall[]
  failureCount: number
  lastFailure?: ProxyCall
  anyFallback: boolean
  totalRetries: number
  realModels: string[]
  aliases: string[]
  routedGroups: string[]
  latencyMs?: number
  tokens?: { prompt: number; completion: number; total: number }
  cost: number
  hasCost: boolean
}

/** Aggregate calls attached to one step. */
export function summarizeCalls(calls: readonly ProxyCall[]): ProxyCallSummary {
  const summary: ProxyCallSummary = {
    callCount: calls.length,
    calls: [...calls],
    failureCount: 0,
    anyFallback: false,
    totalRetries: 0,
    realModels: [],
    aliases: [],
    routedGroups: [],
    cost: 0,
    hasCost: false,
  }
  let latencyTotal = 0
  let latencyCount = 0
  let prompt = 0
  let completion = 0
  let total = 0
  let hasTokens = false
  const seenModels = new Set<string>()
  const seenAliases = new Set<string>()
  const seenRouted = new Set<string>()
  for (const call of calls) {
    if (call.status === "failure") {
      summary.failureCount += 1
      summary.lastFailure = call
    }
    if (call.fallback === true) summary.anyFallback = true
    summary.totalRetries += call.retries ?? 0
    if (call.model !== undefined && !seenModels.has(call.model)) {
      seenModels.add(call.model)
      summary.realModels.push(call.model)
    }
    if (call.alias !== undefined && !seenAliases.has(call.alias)) {
      seenAliases.add(call.alias)
      summary.aliases.push(call.alias)
    }
    if (call.routed !== undefined && !seenRouted.has(call.routed)) {
      seenRouted.add(call.routed)
      summary.routedGroups.push(call.routed)
    }
    if (call.latencyMs !== undefined) {
      latencyTotal += call.latencyMs
      latencyCount += 1
    }
    if (call.tokens !== undefined) {
      hasTokens = true
      prompt += call.tokens.prompt
      completion += call.tokens.completion
      total += call.tokens.total
    }
    if (call.cost !== undefined) {
      summary.cost += call.cost
      summary.hasCost = true
    }
  }
  summary.latencyMs = latencyCount > 0 ? latencyTotal : undefined
  summary.tokens = hasTokens ? { prompt, completion, total } : undefined
  return summary
}

function failureOf(call: ProxyCall): string | undefined {
  if (call.errorClass !== undefined && call.error !== undefined) return `${call.errorClass}: ${call.error}`
  return call.errorClass ?? call.error
}

/**
 * Step attributes recorded by the join (PLAN T09): `realModel` (full
 * `provider/model` deployment string, plus `realModelID` without the
 * provider prefix), `fallback`, `routing` (routed group), `latency`
 * (total proxy latency in ms) and `upstreamError` when a matched call
 * failed. Counts and call ids ride along as `proxyCalls`, `proxyCallIds`
 * and `proxyErrorCount` so the details panel can show what joined.
 */
export function proxyAttributesForCalls(calls: readonly ProxyCall[]): Record<string, unknown> {
  const attributes: Record<string, unknown> = {}
  if (calls.length === 0) return attributes
  const summary = summarizeCalls(calls)
  attributes.proxyCalls = summary.callCount
  const ids = calls.map((call) => call.callId).filter((id): id is string => id !== undefined)
  if (ids.length > 0) attributes.proxyCallIds = ids
  if (summary.failureCount > 0) attributes.proxyErrorCount = summary.failureCount

  // The step's LLM call is the last successful call that answered (a
  // failed attempt may have been retried into a success); when every
  // call failed, the last failure is the reported real model. Prefer a
  // session-identified call over a time-only guess (`gw-…`/absent
  // session) — the step's own answer outranks a coincidental overlap.
  // Call order here is log/file order, which for one step is call order.
  const isSessionCall = (call: ProxyCall): boolean =>
    call.session !== undefined && !call.session.startsWith("gw-")
  const sessionCalls = summary.calls.filter(isSessionCall)
  const pool = sessionCalls.length > 0 ? sessionCalls : summary.calls
  const successful = pool.filter((call) => call.status !== "failure")
  const primary = successful.length > 0 ? successful[successful.length - 1] : pool[pool.length - 1]
  if (primary?.model !== undefined) {
    attributes.realModel = primary.model
    const slash = primary.model.lastIndexOf("/")
    const modelId = slash >= 0 && slash + 1 < primary.model.length ? primary.model.slice(slash + 1) : primary.model
    attributes.realModelID = modelId
  }
  if (summary.realModels.length > 1) attributes.realModels = summary.realModels
  if (summary.anyFallback) attributes.fallback = true
  if (primary?.routed !== undefined) attributes.routing = primary.routed
  if (summary.routedGroups.length > 1) attributes.routingGroups = summary.routedGroups
  if (summary.latencyMs !== undefined) attributes.latency = summary.latencyMs
  if (primary?.alias !== undefined) attributes.alias = primary.alias
  if (summary.lastFailure !== undefined) {
    const message = failureOf(summary.lastFailure)
    if (message !== undefined) attributes.upstreamError = message
    if (summary.lastFailure.errorClass !== undefined) attributes.upstreamErrorClass = summary.lastFailure.errorClass
  }
  if (summary.totalRetries > 0) attributes.proxyRetries = summary.totalRetries
  if (summary.hasCost) attributes.proxyCost = summary.cost
  if (summary.tokens !== undefined) {
    attributes.proxyTokens = {
      prompt: summary.tokens.prompt,
      completion: summary.tokens.completion,
      total: summary.tokens.total,
    }
  }
  if (primary?.provider !== undefined) attributes.provider = primary.provider
  if (primary?.modelGroup !== undefined) attributes.modelGroup = primary.modelGroup
  if (summary.calls.some((call) => call.offpeak === true)) attributes.offpeak = true
  if (summary.calls.some((call) => call.stream === true)) attributes.stream = true
  return attributes
}

/**
 * Attach each proxy call to a step span of `root`, mutating the step
 * attributes in place and returning the same root. Join order (verified):
 * by session id first (child steps keep their own session), else by time
 * overlap and model, nearest start. Calls naming another session never
 * join this trace; session-less calls join by time/model only. Calls
 * matching no step are ignored. A step that received a failed call is
 * marked `error` when it has no children (a parent step keeps its own
 * rollup: a child tool error already outranks it, an upstream failure
 * alone should not flip a whole turn to error).
 */
export function attachCallsToTrace(root: Span | null | undefined, calls: readonly ProxyCall[]): Span | undefined {
  if (!isRecord(root)) return undefined
  const trace = root as Span
  const list = Array.isArray(calls) ? calls : []
  const byStep = new Map<Span, ProxyCall[]>()
  for (const call of list) {
    const step = matchCallToStep(call, trace)
    if (step === undefined) continue
    const existing = byStep.get(step)
    if (existing !== undefined) existing.push(call)
    else byStep.set(step, [call])
  }
  for (const [step, stepCalls] of byStep) {
    const attributes = isRecord(step.attributes) ? step.attributes : {}
    const extra = proxyAttributesForCalls(stepCalls)
    Object.assign(attributes, extra)
    step.attributes = attributes
    step.events = Array.isArray(step.events) ? step.events : []
    const failed = stepCalls.some((call) => call.status === "failure")
    if (failed && step.children.length === 0 && step.status !== "error") {
      step.status = "error"
    }
  }
  return trace
}

// --- badge helpers (shared with the UI) ---

function attrStr(span: Span | null | undefined, key: string): string | undefined {
  const attributes = span?.attributes
  if (!isRecord(attributes)) return undefined
  return str(attributes[key])
}

function attrNum(span: Span | null | undefined, key: string): number | undefined {
  const attributes = span?.attributes
  if (!isRecord(attributes)) return undefined
  return num(attributes[key])
}

function modelShort(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const slash = value.lastIndexOf("/")
  return slash >= 0 && slash + 1 < value.length ? value.slice(slash + 1) : value
}

/** The real deployment model recorded on a step, when joined. */
export function spanRealModel(span: Span | null | undefined): string | undefined {
  return attrStr(span, "realModel") ?? attrStr(span, "realModelID")
}

/** Did the proxy fall back for a step? */
export function spanProxyFallback(span: Span | null | undefined): boolean {
  const attributes = span?.attributes
  return isRecord(attributes) && attributes.fallback === true
}

/** Upstream error recorded on a step, when a matched call failed. */
export function spanUpstreamError(span: Span | null | undefined): string | undefined {
  return attrStr(span, "upstreamError")
}

/** Proxy retries recorded on a step. */
export function spanProxyRetries(span: Span | null | undefined): number | undefined {
  return attrNum(span, "proxyRetries")
}

/** Proxy calls recorded on a step. */
export function spanProxyCalls(span: Span | null | undefined): number | undefined {
  return attrNum(span, "proxyCalls")
}

/**
 * Whether the step row gets the T09 badge: the real model differs from
 * the requested one, or a fallback/retry happened.
 */
export function spanHasProxyBadge(span: Span | null | undefined): boolean {
  if (!isRecord(span) || span.kind !== "step") return false
  if (spanProxyFallback(span)) return true
  const retries = spanProxyRetries(span)
  if (retries !== undefined && retries > 0) return true
  const real = spanRealModel(span)
  if (real === undefined) return false
  const requested = attrStr(span, "model") ?? attrStr(span, "modelID")
  if (requested === undefined) return false
  return modelShort(real) !== modelShort(requested)
}

/** Short pt-PT badge label for a step row, or `undefined` without a badge. */
export function spanProxyBadgeLabel(span: Span | null | undefined): string | undefined {
  if (!spanHasProxyBadge(span)) return undefined
  if (spanProxyFallback(span)) return "fallback do proxy"
  const retries = spanProxyRetries(span)
  if (retries !== undefined && retries > 0) {
    return "tentativa do proxy"
  }
  return "modelo real"
}

/** Token usage recorded from proxy calls on a step, when present. */
export function spanProxyTokens(span: Span | null | undefined): TokenUsage | undefined {
  const attributes = span?.attributes
  if (!isRecord(attributes) || !isRecord(attributes.proxyTokens)) return undefined
  const raw = attributes.proxyTokens as Record<string, unknown>
  const prompt = num(raw.prompt) ?? 0
  const completion = num(raw.completion) ?? 0
  const total = num(raw.total) ?? prompt + completion
  return { total, input: prompt, output: completion, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}
