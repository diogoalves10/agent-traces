// Pure trace builder: turns OpenCode session/message JSON into a span tree.
// No I/O and no Node APIs here, so the same code can run in the browser.

export type SpanKind = "session" | "turn" | "step" | "tool" | "subagent"

export type SpanStatus = "running" | "ok" | "warning" | "error"

export interface TokenUsage {
  total: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface SpanEvent {
  type: "text" | "reasoning" | "retry" | "note"
  text: string
  time?: number
}

export interface Span {
  kind: SpanKind
  id: string
  parentId: string | null
  name: string
  start: number
  end?: number
  status: SpanStatus
  attributes: Record<string, unknown>
  events: SpanEvent[]
  input?: string
  output?: string
  children: Span[]
}

export interface TraceSummary {
  duration: number
  tokens: TokenUsage
  cost: number
  toolCalls: number
  errors: number
  warnings: number
}

// --- OpenCode input shapes (confirmed in test/fixtures, CLI 1.19.6, API v1) ---

export interface RawTokenUsage {
  total?: number
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
  [key: string]: unknown
}

export interface SessionInfo {
  id: string
  title?: string
  slug?: string
  agent?: string
  model?: { id?: string; providerID?: string; variant?: string }
  directory?: string
  projectID?: string
  parentID?: string
  version?: string
  cost?: number
  tokens?: RawTokenUsage
  time?: { created?: number; updated?: number }
  [key: string]: unknown
}

export interface MessageInfo {
  id: string
  sessionID?: string
  role: string
  time?: { created?: number; completed?: number }
  parentID?: string
  agent?: string
  mode?: string
  modelID?: string
  providerID?: string
  model?: { providerID?: string; modelID?: string }
  cost?: number
  tokens?: RawTokenUsage
  finish?: string
  [key: string]: unknown
}

export interface ToolState {
  status?: string
  input?: unknown
  output?: unknown
  title?: string
  metadata?: Record<string, unknown>
  time?: { start?: number; end?: number }
  [key: string]: unknown
}

export interface OpenCodePart {
  id?: string
  type: string
  text?: string
  time?: { start?: number; end?: number }
  tool?: string
  callID?: string
  state?: ToolState
  reason?: string
  cost?: number
  tokens?: RawTokenUsage
  [key: string]: unknown
}

export interface OpenCodeMessage {
  info: MessageInfo
  parts: OpenCodePart[]
}

export const MAX_TEXT_LENGTH = 20_000

const EVENT_TEXT_LIMIT = 2_000
const NAME_LIMIT = 120
const ARG_LIMIT = 60
const MAX_SUBAGENT_DEPTH = 32

export function truncateText(text: string, limit: number = MAX_TEXT_LENGTH): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}\n... (truncated, ${text.length - limit} more characters)`
}

// --- small helpers for untrusted JSON values ---

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function stringifyValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === "string") return value
  try {
    const text = JSON.stringify(value, null, 2)
    if (text !== undefined) return text
  } catch {
    return undefined
  }
  return undefined
}

function shortText(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat.length <= limit) return flat
  return `${flat.slice(0, limit)}...`
}

function normalizeTokens(raw: unknown): TokenUsage | undefined {
  if (!isRecord(raw)) return undefined
  const cache = isRecord(raw.cache) ? raw.cache : {}
  const input = num(raw.input) ?? 0
  const output = num(raw.output) ?? 0
  const reasoning = num(raw.reasoning) ?? 0
  const cacheRead = num(cache.read) ?? num(raw.cacheRead) ?? 0
  const cacheWrite = num(cache.write) ?? num(raw.cacheWrite) ?? 0
  const total = num(raw.total) ?? input + output + reasoning + cacheRead + cacheWrite
  return { total, input, output, reasoning, cacheRead, cacheWrite }
}

// Error outranks running, which outranks warning: a session that is still
// going reads as running even if an earlier tool already warned.
const SEVERITY: Record<SpanStatus, number> = {
  ok: 0,
  warning: 1,
  running: 2,
  error: 3,
}

function rollupStatus(own: SpanStatus, children: Span[]): SpanStatus {
  let result = own
  for (const child of children) {
    if (SEVERITY[child.status] > SEVERITY[result]) result = child.status
  }
  return result
}

interface BuildCtx {
  children: Record<string, OpenCodeMessage[]>
  now: number
  stack: Set<string>
}

function partStart(part: OpenCodePart): number | undefined {
  if (part.type === "tool") {
    const fromState = num(part.state?.time?.start)
    if (fromState !== undefined) return fromState
  }
  return num(part.time?.start)
}

function partEnd(part: OpenCodePart): number | undefined {
  if (part.type === "tool") {
    const fromState = num(part.state?.time?.end)
    if (fromState !== undefined) return fromState
  }
  return num(part.time?.end)
}

function makeEvent(type: SpanEvent["type"], text: string, time: number | undefined): SpanEvent {
  const event: SpanEvent = { type, text: truncateText(text, EVENT_TEXT_LIMIT) }
  if (time !== undefined) event.time = time
  return event
}

// --- step segmentation ---

interface Segment {
  parts: OpenCodePart[]
  startPart?: OpenCodePart
  finishPart?: OpenCodePart
}

// Parts outside a step go to the last step; parts before the first
// step-start have no last step yet, so they join the first one.
function segmentParts(parts: OpenCodePart[]): Segment[] {
  const segments: Segment[] = []
  const preamble: OpenCodePart[] = []
  let current: Segment | null = null

  for (const part of parts) {
    if (part.type === "step-start") {
      current = { parts: [], startPart: part }
      segments.push(current)
    } else if (part.type === "step-finish") {
      if (current !== null) {
        current.finishPart = part
        current = null
      } else if (segments.length > 0) {
        segments[segments.length - 1].finishPart = part
      } else {
        segments.push({ parts: [], finishPart: part })
      }
    } else if (current !== null) {
      current.parts.push(part)
    } else if (segments.length > 0) {
      segments[segments.length - 1].parts.push(part)
    } else {
      preamble.push(part)
    }
  }

  if (preamble.length > 0) {
    if (segments.length > 0) {
      segments[0].parts.unshift(...preamble)
    } else {
      segments.push({ parts: preamble })
    }
  }
  return segments
}

function retryText(part: OpenCodePart): string {
  const record: Record<string, unknown> = part
  const attempt =
    num(record.attempt) ?? num(record.attempts) ?? num(record.retryCount) ?? num(record.count)
  let message =
    str(record.message) ??
    str(record.text) ??
    str(record.error) ??
    (isRecord(record.error) ? str(record.error.message) : undefined)
  if (message === undefined) message = stringifyValue(record.error)
  const base = attempt !== undefined ? `Retry ${attempt}` : "Retry"
  return message !== undefined ? `${base}: ${message}` : base
}

// --- tool / subagent spans ---

function toolShortArg(toolName: string, state: ToolState): string {
  const title = str(state.title)
  if (title !== undefined) return shortText(title, ARG_LIMIT)
  const input = state.input
  if (isRecord(input)) {
    for (const key of ["command", "description", "path", "filePath", "pattern", "query", "url", "prompt"]) {
      const value = input[key]
      if (typeof value === "string" && value.length > 0) {
        return shortText(toolName === "task" && key === "prompt" ? value.split("\n")[0] : value, ARG_LIMIT)
      }
      if (typeof value === "number") return String(value)
    }
  }
  const serialized = stringifyValue(input)
  return serialized !== undefined ? shortText(serialized, ARG_LIMIT) : ""
}

function buildToolSpan(
  part: OpenCodePart,
  parentId: string,
  ctx: BuildCtx,
  fallbackStart: number,
): Span {
  const toolName = str(part.tool) ?? "tool"
  const state: ToolState = isRecord(part.state) ? part.state : {}
  const metadata: Record<string, unknown> = isRecord(state.metadata) ? state.metadata : {}
  const title = str(state.title)
  const rawStatus = str(state.status)
  const exitCode = num(metadata.exit) ?? num(metadata.exitCode)
  const sessionId = toolName === "task" ? str(metadata.sessionId) : undefined

  const start = num(state.time?.start) ?? num(part.time?.start) ?? fallbackStart
  const endRaw = num(state.time?.end) ?? num(part.time?.end)
  const isRunning = rawStatus === "running" || rawStatus === "pending"
  const end = endRaw ?? (isRunning ? ctx.now : undefined)

  const inputText = state.input !== undefined ? stringifyValue(state.input) : undefined
  const outputRaw = state.output ?? metadata.output ?? state.error
  const outputText = outputRaw !== undefined ? stringifyValue(outputRaw) : undefined

  let ownStatus: SpanStatus
  if (rawStatus === "error") {
    ownStatus = "error"
  } else if (isRunning) {
    ownStatus = "running"
  } else if (toolName === "bash" && exitCode !== undefined && exitCode !== 0) {
    ownStatus = "warning"
  } else if (rawStatus === "completed") {
    ownStatus = "ok"
  } else {
    ownStatus = endRaw !== undefined ? "ok" : "running"
  }

  const callId = str(part.callID) ?? str(part.id)
  const arg = toolShortArg(toolName, state)
  const attributes: Record<string, unknown> = {
    tool: toolName,
    toolStatus: rawStatus ?? "",
  }
  if (callId !== undefined) attributes.callID = callId
  if (title !== undefined) attributes.title = title
  if (exitCode !== undefined) attributes.exitCode = exitCode
  if (metadata.truncated !== undefined) attributes.truncated = metadata.truncated
  if (typeof state.error === "string") attributes.error = state.error

  const input = inputText !== undefined ? truncateText(inputText) : undefined
  const output = outputText !== undefined ? truncateText(outputText) : undefined

  // A task tool with a loaded child session becomes a subagent span.
  if (sessionId !== undefined) {
    const childMessages = ctx.children[sessionId]
    const hasChild = Array.isArray(childMessages) && childMessages.length > 0
    const circular = ctx.stack.has(sessionId)
    if (hasChild && !circular && ctx.stack.size < MAX_SUBAGENT_DEPTH) {
      const subagentId = `subagent:${callId ?? sessionId}`
      const childCtx: BuildCtx = {
        children: ctx.children,
        now: ctx.now,
        stack: new Set([...ctx.stack, sessionId]),
      }
      const children = buildTurns(childMessages, subagentId, childCtx)
      const description = isRecord(state.input) ? str(state.input.description) : undefined
      const childStart = children.length > 0 ? children[0].start : start
      const turnsEnd = children.reduce(
        (max, turn) => Math.max(max, turn.end ?? turn.start),
        Number.NEGATIVE_INFINITY,
      )
      const subagentEnd = end ?? (Number.isFinite(turnsEnd) ? turnsEnd : undefined)
      attributes.sessionId = sessionId
      const span: Span = {
        kind: "subagent",
        id: subagentId,
        parentId,
        name: title ?? description ?? `Subagent ${sessionId.slice(-6)}`,
        start,
        status: rollupStatus(ownStatus, children),
        attributes,
        events: [],
        children,
      }
      if (end !== undefined) span.end = Math.max(end, span.start)
      else if (subagentEnd !== undefined) span.end = Math.max(subagentEnd, span.start)
      else span.end = Math.max(childStart, span.start)
      if (input !== undefined) span.input = input
      if (output !== undefined) span.output = output
      return span
    }
  }

  const span: Span = {
    kind: "tool",
    id: `tool:${callId ?? `${parentId}:${toolName}:${start}`}`,
    parentId,
    name: arg.length > 0 ? `${toolName} ${arg}` : toolName,
    start,
    status: ownStatus,
    attributes,
    events: [],
    children: [],
  }
  if (end !== undefined) span.end = Math.max(end, start)
  if (input !== undefined) span.input = input
  if (output !== undefined) span.output = output
  if (sessionId !== undefined) {
    attributes.sessionId = sessionId
    const childMessages = ctx.children[sessionId]
    if (ctx.stack.has(sessionId)) {
      span.events.push(
        makeEvent("note", `Circular subagent reference to session ${sessionId} ignored`, start),
      )
    } else if (!Array.isArray(childMessages) || childMessages.length === 0) {
      attributes.missingChild = true
      span.events.push(
        makeEvent("note", `Subagent session ${sessionId} not loaded`, start),
      )
    }
  }
  return span
}

// --- steps ---

function buildAssistantSteps(
  message: OpenCodeMessage,
  turnId: string,
  ctx: BuildCtx,
  counter: { value: number },
  messageIndex: number,
): Span[] {
  const info: MessageInfo = isRecord(message.info) ? message.info : { id: "", role: "assistant" }
  const parts = Array.isArray(message.parts) ? message.parts : []
  const segments = segmentParts(parts)
  const msgKey = str(info.id) ?? `${turnId}:assistant-${messageIndex}`
  const msgCreated = num(info.time?.created) ?? ctx.now
  const msgCompleted = num(info.time?.completed)
  const modelID = str(info.modelID) ?? str(info.model?.modelID)
  const providerID = str(info.providerID) ?? str(info.model?.providerID)

  const firstStarts = segments.map((seg) => {
    let first: number | undefined
    const consider = (value: number | undefined): void => {
      if (value !== undefined && (first === undefined || value < first)) first = value
    }
    consider(num(seg.startPart?.time?.start))
    for (const part of seg.parts) consider(partStart(part))
    return first
  })
  const contentEnds = segments.map((seg) => {
    let last: number | undefined
    for (const part of seg.parts) {
      const value = partEnd(part)
      if (value !== undefined && (last === undefined || value > last)) last = value
    }
    return last
  })

  const steps: Span[] = []
  let prevEnd: number | undefined

  segments.forEach((seg, index) => {
    counter.value += 1
    const stepId = `step:${msgKey}:${index}`
    const explicitStart = num(seg.startPart?.time?.start)
    let start: number
    if (explicitStart !== undefined) {
      start = explicitStart
    } else if (index === 0) {
      const first = firstStarts[index]
      start = first !== undefined ? Math.min(msgCreated, first) : msgCreated
    } else if (prevEnd !== undefined) {
      start = prevEnd
    } else {
      start = firstStarts[index] ?? msgCreated
    }

    const finishPart = seg.finishPart
    const hasFinish = finishPart !== undefined
    const finishTime = hasFinish ? (num(finishPart.time?.end) ?? num(finishPart.time?.start)) : undefined
    const stepHasContent = seg.startPart !== undefined || seg.parts.length > 0
    const messageRunning = msgCompleted === undefined
    const isLast = index === segments.length - 1
    const children: Span[] = []
    const events: SpanEvent[] = []
    let hasRetry = false

    for (const part of seg.parts) {
      if (part.type === "text") {
        const text = str(part.text)
        if (text !== undefined) events.push(makeEvent("text", text, num(part.time?.start)))
      } else if (part.type === "reasoning") {
        const text = str(part.text) ?? str((part as Record<string, unknown>).reasoning)
        if (text !== undefined) events.push(makeEvent("reasoning", text, num(part.time?.start)))
      } else if (part.type === "retry") {
        hasRetry = true
        events.push(makeEvent("retry", retryText(part), num(part.time?.start)))
      } else if (part.type === "tool") {
        children.push(buildToolSpan(part, stepId, ctx, start))
      }
      // Remaining part types (patch, agent, compaction) carry no span of
      // their own in this model and are ignored.
    }

    const finishEnd = finishTime
    const contentEnd = contentEnds[index]
    const runningStep =
      messageRunning && isLast && (stepHasContent || (hasFinish && finishTime !== undefined))
    let end: number
    if (runningStep) {
      end = ctx.now
      if (finishEnd !== undefined) end = Math.max(end, finishEnd)
      if (contentEnd !== undefined) end = Math.max(end, contentEnd)
    } else if (finishEnd !== undefined || contentEnd !== undefined) {
      end = Math.max(finishEnd ?? Number.NEGATIVE_INFINITY, contentEnd ?? Number.NEGATIVE_INFINITY)
    } else if (!isLast) {
      end = firstStarts[index + 1] ?? msgCompleted ?? start
    } else {
      end = msgCompleted ?? start
    }
    end = Math.max(end, start)

    const finishReason = str(finishPart?.reason) ?? str(info.finish)
    let ownStatus: SpanStatus = "ok"
    if (runningStep) {
      ownStatus = "running"
    } else if (finishReason !== undefined && finishReason.toLowerCase().includes("error")) {
      ownStatus = "error"
    } else if (hasRetry) {
      ownStatus = "warning"
    }

    const attributes: Record<string, unknown> = {
      messageId: str(info.id) ?? msgKey,
      stepIndex: index,
    }
    if (modelID !== undefined) {
      attributes.modelID = modelID
      attributes.model = modelID
    }
    if (providerID !== undefined) attributes.providerID = providerID
    if (str(info.agent) !== undefined) attributes.agent = info.agent
    if (str(info.mode) !== undefined) attributes.mode = info.mode
    if (finishReason !== undefined) attributes.finish = finishReason

    const tokensRaw =
      (hasFinish ? finishPart.tokens : undefined) ??
      (segments.length === 1 ? info.tokens : undefined)
    const tokens = normalizeTokens(tokensRaw)
    if (tokens !== undefined) attributes.tokens = tokens
    const stepCost =
      (hasFinish ? num(finishPart.cost) : undefined) ??
      (segments.length === 1 ? num(info.cost) : undefined)
    if (stepCost !== undefined) attributes.cost = stepCost

    steps.push({
      kind: "step",
      id: stepId,
      parentId: turnId,
      name: `Step ${counter.value}`,
      start,
      end,
      status: rollupStatus(ownStatus, children),
      attributes,
      events,
      children,
    })
    prevEnd = end
  })

  return steps
}

// --- turns ---

interface TurnBucket {
  user?: OpenCodeMessage
  assistants: OpenCodeMessage[]
  first: OpenCodeMessage
}

function userPromptText(message: OpenCodeMessage): string {
  const parts = Array.isArray(message.parts) ? message.parts : []
  const texts: string[] = []
  for (const part of parts) {
    if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      texts.push(part.text)
    }
  }
  return texts.join("\n")
}

function buildTurns(
  messages: OpenCodeMessage[],
  parentId: string,
  ctx: BuildCtx,
): Span[] {
  const list = Array.isArray(messages) ? messages : []
  const buckets: TurnBucket[] = []
  let current: TurnBucket | null = null

  for (const message of list) {
    if (!isRecord(message) || !isRecord(message.info)) continue
    const role = message.info.role
    if (role === "user" || current === null) {
      current = {
        user: role === "user" ? message : undefined,
        assistants: role === "user" ? [] : [message],
        first: message,
      }
      buckets.push(current)
    } else {
      current.assistants.push(message)
    }
  }

  return buckets.map((bucket, turnIndex) => {
    const userId = bucket.user !== undefined ? str(bucket.user.info.id) : undefined
    const firstId = str(bucket.first.info.id)
    const turnId = `turn:${userId ?? firstId ?? `${parentId}:${turnIndex}`}`
    const counter = { value: 0 }
    const steps: Span[] = []
    bucket.assistants.forEach((assistant, assistantIndex) => {
      steps.push(...buildAssistantSteps(assistant, turnId, ctx, counter, assistantIndex))
    })

    const userCreated = bucket.user !== undefined ? num(bucket.user.info.time?.created) : undefined
    const firstAssistantCreated =
      bucket.assistants.length > 0 ? num(bucket.assistants[0].info.time?.created) : undefined
    const start = userCreated ?? firstAssistantCreated ?? steps[0]?.start ?? ctx.now

    const completions = bucket.assistants.map((a) => num(a.info.time?.completed))
    const allCompleted =
      bucket.assistants.length > 0 && completions.every((value) => value !== undefined)
    let end: number
    if (bucket.assistants.length === 0 || !allCompleted) {
      end = ctx.now
    } else {
      end = Math.max(...(completions as number[]))
    }
    end = Math.max(end, start)

    const firstAssistantInfo =
      bucket.assistants.length > 0 ? bucket.assistants[0].info : undefined
    const attributes: Record<string, unknown> = {}
    if (userId !== undefined) attributes.messageId = userId
    const agent = str(bucket.user?.info.agent) ?? str(firstAssistantInfo?.agent)
    if (agent !== undefined) attributes.agent = agent
    const modelID =
      str(bucket.user?.info.model?.modelID) ??
      str(bucket.user?.info.modelID) ??
      str(firstAssistantInfo?.modelID) ??
      str(firstAssistantInfo?.model?.modelID)
    if (modelID !== undefined) attributes.modelID = modelID
    const providerID =
      str(bucket.user?.info.model?.providerID) ??
      str(bucket.user?.info.providerID) ??
      str(firstAssistantInfo?.providerID) ??
      str(firstAssistantInfo?.model?.providerID)
    if (providerID !== undefined) attributes.providerID = providerID

    const prompt = bucket.user !== undefined ? userPromptText(bucket.user) : ""
    const ownStatus: SpanStatus =
      bucket.assistants.length === 0 || !allCompleted ? "running" : "ok"

    const span: Span = {
      kind: "turn",
      id: turnId,
      parentId,
      name: prompt.length > 0 ? shortText(prompt, NAME_LIMIT) : (agent ?? "Turn"),
      start,
      end,
      status: rollupStatus(ownStatus, steps),
      attributes,
      events: [],
      children: steps,
    }
    if (prompt.length > 0) span.input = truncateText(prompt)
    return span
  })
}

// --- public entry point ---

export function buildTrace(
  session: SessionInfo,
  messages: OpenCodeMessage[],
  children: Record<string, OpenCodeMessage[]>,
  now: number,
): Span {
  const safeNow = Number.isFinite(now) ? now : 0
  const list = Array.isArray(messages) ? messages : []
  const childMap: Record<string, OpenCodeMessage[]> = children ?? {}
  const sessionId = str(session?.id) ?? "unknown"
  const rootId = `session:${sessionId}`
  const ctx: BuildCtx = {
    children: childMap,
    now: safeNow,
    stack: new Set([sessionId]),
  }
  const turns = buildTurns(list, rootId, ctx)

  const start =
    num(session?.time?.created) ??
    turns[0]?.start ??
    (list.length > 0 ? num(list[0]?.info?.time?.created) : undefined) ??
    safeNow

  const status = rollupStatus("ok", turns)
  let end: number
  if (status === "running") {
    end = safeNow
  } else if (turns.length > 0) {
    end = turns.reduce((max, turn) => Math.max(max, turn.end ?? turn.start), start)
  } else {
    end = num(session?.time?.updated) ?? start
  }
  end = Math.max(end, start)

  const attributes: Record<string, unknown> = { sessionId }
  if (str(session?.slug) !== undefined) attributes.slug = session.slug
  if (str(session?.title) !== undefined) attributes.title = session.title
  if (str(session?.agent) !== undefined) attributes.agent = session.agent
  const modelID = str(session?.model?.id) ?? str((session as Record<string, unknown>)?.modelID)
  if (modelID !== undefined) {
    attributes.modelID = modelID
    attributes.model = modelID
  }
  const providerID =
    str(session?.model?.providerID) ??
    str((session as Record<string, unknown>)?.providerID)
  if (providerID !== undefined) attributes.providerID = providerID
  if (str(session?.directory) !== undefined) attributes.directory = session.directory
  if (str(session?.projectID) !== undefined) attributes.projectID = session.projectID
  if (str(session?.parentID) !== undefined) attributes.parentID = session.parentID
  if (str(session?.version) !== undefined) attributes.version = session.version

  return {
    kind: "session",
    id: rootId,
    parentId: null,
    name: str(session?.title) ?? sessionId,
    start,
    end,
    status,
    attributes,
    events: [],
    children: turns,
  }
}

// --- summary ---

function readTokens(raw: unknown): TokenUsage {
  const normalized = normalizeTokens(raw)
  if (normalized !== undefined) return normalized
  return { total: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}

/**
 * Totals for a span subtree. Duration is the span's own duration (with
 * the end materialised at build time for running spans). Tokens and cost
 * are summed over every span that carries them (steps do). A task tool
 * expanded as a subagent still counts as one tool call, on top of the
 * calls made inside it. Errors and warnings count leaf spans carrying
 * that status (typically tools, or a step with only a retry warning),
 * so one bad tool does not multiply up through its ancestors.
 */
export function summarize(span: Span): TraceSummary {
  const tokens: TokenUsage = {
    total: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  }
  let cost = 0
  let toolCalls = 0
  let errors = 0
  let warnings = 0

  const walk = (node: Span): void => {
    const own = readTokens(node.attributes?.tokens)
    tokens.total += own.total
    tokens.input += own.input
    tokens.output += own.output
    tokens.reasoning += own.reasoning
    tokens.cacheRead += own.cacheRead
    tokens.cacheWrite += own.cacheWrite
    cost += num(node.attributes?.cost) ?? 0
    if (node.kind === "tool" || node.kind === "subagent") toolCalls += 1
    if (node.children.length === 0) {
      if (node.status === "error") errors += 1
      else if (node.status === "warning") warnings += 1
    }
    for (const child of node.children) walk(child)
  }
  walk(span)

  return {
    duration: Math.max(0, (span.end ?? span.start) - span.start),
    tokens,
    cost,
    toolCalls,
    errors,
    warnings,
  }
}
