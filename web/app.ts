// UI shell, session list (task T05), trace waterfall with details panel
// (task T06) and live SSE updates (task T07). All user-facing text is
// pt-PT. Nodes are built with textContent only — never innerHTML with
// data (AGENTS.md rule 5).

import {
  changedSessions,
  liveRetryText,
  liveStatusText,
  liveStreamUrl,
  pruneCollapsedIds,
  reconnectDelayMs,
  resolveSelectedSpan,
} from "../src/core/live.ts"
import type { LiveConnectionState, LiveSessionLike } from "../src/core/live.ts"
import {
  filterSessions,
  formatCost,
  formatDateTime,
  formatDuration,
  formatRelativeTime,
  formatTokens,
  isSessionRunning,
  projectDirectory,
  projectLabel,
  rootSessions,
  sessionCost,
  sessionDurationMs,
  sessionLastActivity,
  sessionTokenTotal,
  subagentStats,
} from "../src/core/format.ts"
import type {
  ProjectEntry,
  SessionEntry,
  SessionStatusFilter,
} from "../src/core/format.ts"
import { summarize } from "../src/core/trace.ts"
import type { Span } from "../src/core/trace.ts"
import { spanProxyBadgeLabel, spanHasProxyBadge } from "../src/core/join.ts"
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
} from "../src/core/waterfall.ts"

type FetchJson = (url: string) => Promise<unknown>

/** Consecutive SSE failures tolerated before the badge reads offline. */
const LIVE_MAX_ATTEMPTS = 8

/** Scroll/focus snapshot taken before a live re-render and restored after. */
interface LiveViewSnapshot {
  sessionScrollTop: number
  traceScrollTop: number
  detailsScrollTop: number
  focusSpanId: string | null
  focusSessionId: string | null
}

interface AppState {
  dir: string | undefined
  projects: ProjectEntry[]
  sessions: SessionEntry[]
  selectedId: string | null
  /** Session id taken from the URL before the first list load. */
  initialId: string | null
  trace: Span | null
  traceLoading: boolean
  traceError: string | null
  /** Span ids collapsed in the trace tree. */
  collapsedSpanIds: Set<string>
  /** Currently selected span in the trace tree. */
  selectedSpanId: string | null
  filterText: string
  filterStatus: SessionStatusFilter
  loading: boolean
  error: string | null
  /** UI live connection state (T07). */
  liveState: LiveConnectionState
  /** Consecutive SSE failures since the last successful connection. */
  liveFailures: number
  /** MS until the next reconnect attempt (0 while connected/connecting). */
  liveRetryDelayMs: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isSpanLike(value: unknown): value is Span {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.kind === "string" &&
    typeof value.start === "number" &&
    Array.isArray(value.children)
  )
}

function isValidTrace(value: unknown): value is Span {
  return isSpanLike(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function formatAttributeValue(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  try {
    const text = JSON.stringify(value)
    return text !== undefined ? text : ""
  } catch {
    return ""
  }
}

function spanHasChildren(span: Span): boolean {
  return Array.isArray(span.children) && span.children.length > 0
}

function spanDurationText(span: Span, now: number): string {
  return formatDuration(spanDurationMs(span, now))
}

function spanTokensText(span: Span): string | undefined {
  const tokens = spanTokens(span)
  if (tokens === undefined) return undefined
  return `${formatTokens(tokens.total)} tokens`
}

function spanRowMeta(span: Span, now: number): string {
  const parts: string[] = [spanDurationText(span, now)]
  const tokens = spanTokensText(span)
  if (tokens !== undefined) parts.push(tokens)
  const error = spanError(span)
  if (error !== undefined) parts.push(error)
  return parts.join(" · ")
}

function apiErrorMessage(payload: unknown, fallback: string): string {
  if (isRecord(payload) && typeof payload.error === "string" && payload.error.length > 0) {
    return payload.error
  }
  return fallback
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className !== undefined) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function sessionsPath(state: AppState): string {
  const params = new URLSearchParams()
  if (state.dir !== undefined && state.dir.length > 0) params.set("dir", state.dir)
  const query = params.toString()
  return query.length > 0 ? `/api/sessions?${query}` : "/api/sessions"
}

function tracePath(state: AppState, sessionId: string): string {
  const params = new URLSearchParams()
  if (state.dir !== undefined && state.dir.length > 0) params.set("dir", state.dir)
  const query = params.toString()
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/trace`
  return query.length > 0 ? `${path}?${query}` : path
}

function updateUrl(state: AppState): void {
  const params = new URLSearchParams(window.location.search)
  if (state.dir !== undefined && state.dir.length > 0) params.set("dir", state.dir)
  else params.delete("dir")
  if (state.selectedId !== null) params.set("session", state.selectedId)
  else params.delete("session")
  const query = params.toString()
  const next = query.length > 0 ? `?${query}` : window.location.pathname
  const current = `${window.location.pathname}${window.location.search}`
  if (next !== current) window.history.replaceState(null, "", next)
}

function parseProjects(payload: unknown): ProjectEntry[] {
  if (!Array.isArray(payload)) return []
  const projects: ProjectEntry[] = []
  for (const item of payload) {
    if (!isRecord(item) || typeof item.id !== "string") continue
    projects.push(item as ProjectEntry)
  }
  return projects
}

function parseSessions(payload: unknown): SessionEntry[] {
  if (!Array.isArray(payload)) return []
  const sessions: SessionEntry[] = []
  for (const item of payload) {
    if (!isRecord(item) || typeof item.id !== "string") continue
    sessions.push(item as SessionEntry)
  }
  return sessions
}

function metaLine(session: SessionEntry, now: number): string {
  const parts: string[] = []
  const agent = typeof session.agent === "string" && session.agent.length > 0 ? session.agent : undefined
  const model = typeof session.model === "string" && session.model.length > 0 ? session.model : undefined
  if (agent !== undefined) parts.push(agent)
  if (model !== undefined) parts.push(model)
  if (parts.length === 0) parts.push(session.id)
  return parts.join(" · ")
}

function statsLine(session: SessionEntry, now: number): string {
  const parts: string[] = []
  const activity = sessionLastActivity(session)
  if (activity !== undefined) parts.push(formatRelativeTime(activity, now))
  const duration = sessionDurationMs(session, now)
  if (duration !== undefined) parts.push(formatDuration(duration))
  const tokens = sessionTokenTotal(session)
  if (tokens !== undefined) parts.push(`${formatTokens(tokens)} tokens`)
  const cost = sessionCost(session)
  if (cost !== undefined) parts.push(formatCost(cost))
  return parts.join(" · ")
}

function buildSessionRow(
  session: SessionEntry,
  stats: { count: number; runningCount: number; hasRunning: boolean },
  selected: boolean,
  now: number,
  onSelect: (id: string) => void,
): HTMLButtonElement {
  const running = isSessionRunning(session)
  const row = el("button", "session-row")
  row.type = "button"
  row.setAttribute("aria-pressed", selected ? "true" : "false")
  if (selected) row.classList.add("selected")
  row.dataset.sessionId = session.id
  row.addEventListener("click", () => onSelect(session.id))

  const dot = el("span", running ? "status-dot running" : "status-dot idle")
  dot.setAttribute("aria-hidden", "true")
  dot.title = running ? "Em execução" : "Concluída"
  row.appendChild(dot)

  const body = el("span", "session-body")
  const titleText =
    typeof session.title === "string" && session.title.length > 0 ? session.title : session.id
  const title = el("span", "session-title", titleText)
  title.title = titleText
  body.appendChild(title)
  body.appendChild(el("span", "session-meta", metaLine(session, now)))
  const statsText = statsLine(session, now)
  if (statsText.length > 0) body.appendChild(el("span", "session-stats", statsText))
  row.appendChild(body)

  const badges = el("span", "session-badges")
  if (stats.count > 0) {
    const label =
      stats.count === 1 ? "1 subagente" : `${stats.count} subagentes`
    badges.appendChild(el("span", "badge subagents", label))
  }
  if (stats.hasRunning) {
    badges.appendChild(el("span", "badge running-badge", "a correr"))
  }
  if (badges.childNodes.length > 0) row.appendChild(badges)

  return row
}

function renderSessionList(
  container: HTMLElement,
  state: AppState,
  onSelect: (id: string) => void,
  onRetry: () => void,
): void {
  container.replaceChildren()
  const now = Date.now()

  if (state.loading) {
    container.appendChild(el("p", "empty-state", "A carregar sessões…"))
    return
  }
  if (state.error !== null) {
    const box = el("div", "error-box")
    box.appendChild(el("p", "error-text", state.error))
    const retry = el("button", "retry-button", "Tentar novamente")
    retry.type = "button"
    retry.addEventListener("click", () => onRetry())
    box.appendChild(retry)
    container.appendChild(box)
    return
  }

  const roots = rootSessions(state.sessions)
  const visible = filterSessions(roots, {
    text: state.filterText,
    status: state.filterStatus,
  })
  const stats = subagentStats(state.sessions)

  if (roots.length === 0) {
    container.appendChild(el("p", "empty-state", "Sem sessões neste projeto."))
    return
  }
  if (visible.length === 0) {
    container.appendChild(el("p", "empty-state", "Sem sessões para este filtro."))
    return
  }

  const list = el("div", "session-list-items")
  list.setAttribute("role", "list")
  for (const session of visible) {
    const entryStats = stats[session.id] ?? { count: 0, runningCount: 0, hasRunning: false }
    const row = buildSessionRow(session, entryStats, state.selectedId === session.id, now, onSelect)
    row.setAttribute("role", "listitem")
    list.appendChild(row)
  }
  container.appendChild(list)
}

const KIND_LABELS: Record<string, string> = {
  session: "Sessão",
  turn: "Turno",
  step: "Passo",
  tool: "Ferramenta",
  subagent: "Subagente",
}

function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? spanKindLabel(kind as Span["kind"])
}

function buildTraceSummaryLine(trace: Span, now: number): string {
  const summary = summarize(trace)
  const parts: string[] = [
    `Duração ${formatDuration(summary.duration)}`,
    `${formatTokens(summary.tokens.total)} tokens`,
    formatCost(summary.cost),
    summary.toolCalls === 1 ? "1 chamada de ferramenta" : `${summary.toolCalls} chamadas de ferramenta`,
  ]
  if (summary.errors > 0) {
    parts.push(summary.errors === 1 ? "1 erro" : `${summary.errors} erros`)
  }
  if (summary.warnings > 0) {
    parts.push(summary.warnings === 1 ? "1 aviso" : `${summary.warnings} avisos`)
  }
  return parts.join(" · ")
}

function buildTraceHeader(trace: Span, now: number): HTMLElement {
  const header = el("div", "trace-header")
  const title = el("h2", "trace-title", trace.name)
  title.title = trace.name
  header.appendChild(title)
  header.appendChild(el("p", "trace-summary", buildTraceSummaryLine(trace, now)))
  const status = spanStatusLabel(trace.status)
  const statusBadge = el("span", `badge status-${trace.status}`, status)
  statusBadge.title = status
  header.appendChild(statusBadge)
  return header
}

function buildTraceRow(
  rowSpan: Span,
  depth: number,
  window: ReturnType<typeof traceWindow>,
  state: AppState,
  now: number,
  callbacks: {
    onSelect: (id: string) => void
    onToggle: (id: string) => void
  },
): HTMLElement {
  const selected = state.selectedSpanId === rowSpan.id
  const row = el("div", "trace-row")
  row.dataset.spanId = rowSpan.id
  row.setAttribute("role", "treeitem")
  row.setAttribute("aria-selected", selected ? "true" : "false")
  const expanded = !state.collapsedSpanIds.has(rowSpan.id)
  if (spanHasChildren(rowSpan)) {
    row.setAttribute("aria-expanded", expanded ? "true" : "false")
  }
  if (selected) row.classList.add("selected")
  row.tabIndex = selected ? 0 : -1

  const nameCell = el("span", "trace-name-cell")
  nameCell.style.paddingLeft = `${depth * 18}px`
  row.appendChild(nameCell)

  if (spanHasChildren(rowSpan)) {
    const toggle = el("button", "trace-toggle", expanded ? "▾" : "▸")
    toggle.type = "button"
    toggle.setAttribute(
      "aria-label",
      expanded ? "Recolher ramo" : "Expandir ramo",
    )
    toggle.dataset.spanId = rowSpan.id
    toggle.addEventListener("click", (event) => {
      event.stopPropagation()
      callbacks.onToggle(rowSpan.id)
    })
    nameCell.appendChild(toggle)
  } else {
    nameCell.appendChild(el("span", "trace-toggle-placeholder", ""))
  }

  const icon = el("span", `trace-kind-icon kind-${rowSpan.kind}`, spanKindIcon(rowSpan.kind))
  icon.setAttribute("aria-hidden", "true")
  icon.title = kindLabel(rowSpan.kind)
  nameCell.appendChild(icon)

  const label = el("span", "trace-name", rowSpan.name)
  label.title = rowSpan.name
  nameCell.appendChild(label)

  const status = spanStatusLabel(rowSpan.status)
  const statusDot = el("span", `trace-status-dot status-${rowSpan.status}`)
  statusDot.setAttribute("aria-hidden", "true")
  statusDot.title = status
  nameCell.appendChild(statusDot)

  // Proxy badge (T09): real model differs, or a fallback/retry happened.
  if (spanHasProxyBadge(rowSpan)) {
    const badgeLabel = spanProxyBadgeLabel(rowSpan) ?? "modelo real"
    const realModel =
      typeof rowSpan.attributes?.realModel === "string"
        ? (rowSpan.attributes.realModel as string)
        : undefined
    const badge = el("span", "badge proxy-badge", badgeLabel)
    badge.title =
      realModel !== undefined
        ? `Modelo real do proxy: ${realModel}`
        : "Chamada do proxy com fallback ou nova tentativa"
    nameCell.appendChild(badge)
  }

  row.appendChild(el("span", "trace-meta", spanRowMeta(rowSpan, now)))

  const barTrack = el("span", "trace-bar-track")
  const bar = spanBar(rowSpan, window)
  const barFill = el("span", `trace-bar kind-${rowSpan.kind} status-${rowSpan.status}`)
  barFill.style.left = `${bar.offsetPct}%`
  barFill.style.width = `${bar.widthPct}%`
  barFill.title = `${rowSpan.name} · ${spanDurationText(rowSpan, now)} · ${status}`
  barTrack.appendChild(barFill)
  row.appendChild(barTrack)

  row.addEventListener("click", () => callbacks.onSelect(rowSpan.id))
  row.addEventListener("keydown", (event) => {
    handleTraceRowKeydown(event, state, callbacks)
  })

  return row
}

function renderTraceArea(
  container: HTMLElement,
  state: AppState,
  callbacks: { onSelectSpan: (id: string) => void; onToggleSpan: (id: string) => void },
): void {
  container.replaceChildren()
  if (state.selectedId === null) {
    container.appendChild(el("p", "empty-state", "Selecione uma sessão para ver o trace."))
    return
  }
  if (state.traceError !== null) {
    container.appendChild(el("p", "error-text", state.traceError))
    return
  }
  if (state.traceLoading) {
    container.appendChild(el("p", "empty-state", "A carregar o trace…"))
    return
  }
  if (!isValidTrace(state.trace)) {
    container.appendChild(el("p", "empty-state", "Selecione uma sessão para ver o trace."))
    return
  }
  const trace = state.trace
  const now = Date.now()
  container.appendChild(buildTraceHeader(trace, now))

  const window = traceWindow(trace)
  const axis = el("div", "trace-axis")
  axis.setAttribute("aria-hidden", "true")
  for (const tick of axisTicks(window)) {
    const tickEl = el("span", "trace-axis-tick", tick.label)
    tickEl.style.left = `${tick.offsetPct}%`
    axis.appendChild(tickEl)
  }
  const axisSpacer = el("span", "trace-axis-spacer")
  const axisTrack = el("span", "trace-axis-track")
  axisTrack.appendChild(axis)
  axisSpacer.appendChild(axisTrack)
  container.appendChild(axisSpacer)

  const tree = el("div", "trace-tree")
  tree.setAttribute("role", "tree")
  tree.setAttribute("aria-label", "Árvore de spans")
  const rows = visibleSpans(trace, state.collapsedSpanIds)
  for (const visible of rows) {
    tree.appendChild(
      buildTraceRow(visible.span, visible.depth, window, state, now, {
        onSelect: callbacks.onSelectSpan,
        onToggle: callbacks.onToggleSpan,
      }),
    )
  }
  container.appendChild(tree)
}

function handleTraceRowKeydown(
  event: KeyboardEvent,
  state: AppState,
  callbacks: { onSelect: (id: string) => void; onToggle: (id: string) => void },
): void {
  if (state.trace === null) return
  const rows = visibleSpans(state.trace, state.collapsedSpanIds)
  const currentIndex = rows.findIndex((row) => row.span.id === state.selectedSpanId)
  const key = event.key

  if (key === "ArrowDown" || key === "ArrowUp") {
    event.preventDefault()
    const nextIndex =
      key === "ArrowDown"
        ? Math.min(rows.length - 1, currentIndex + 1)
        : Math.max(0, currentIndex - 1)
    const next = rows[nextIndex]
    if (next !== undefined) callbacks.onSelect(next.span.id)
    return
  }
  if (key === "ArrowRight" || key === "ArrowLeft") {
    event.preventDefault()
    if (state.selectedSpanId === null) return
    const current = findSpan(state.trace, state.selectedSpanId)
    if (current === undefined || !spanHasChildren(current)) return
    const collapsed = state.collapsedSpanIds.has(current.id)
    if (key === "ArrowRight" && collapsed) callbacks.onToggle(current.id)
    else if (key === "ArrowLeft" && !collapsed) callbacks.onToggle(current.id)
    return
  }
  if (key === "Enter" || key === " ") {
    event.preventDefault()
    if (state.selectedSpanId !== null) callbacks.onToggle(state.selectedSpanId)
  }
}

function copyTextToClipboard(text: string, button: HTMLButtonElement): void {
  const done = (): void => {
    button.textContent = "Copiado!"
  }
  const clipboard = navigator.clipboard
  if (clipboard !== undefined && typeof clipboard.writeText === "function") {
    void clipboard
      .writeText(text)
      .then(done)
      .catch(() => {
        button.textContent = "Não foi possível copiar"
      })
    return
  }
  button.textContent = "Não foi possível copiar"
}

function buildCopyableBlock(
  label: string,
  text: string,
): HTMLElement {
  const block = el("section", "details-block")
  const heading = el("div", "details-block-heading")
  heading.appendChild(el("h3", "details-block-title", label))
  const copyButton = el("button", "copy-button", "Copiar")
  copyButton.type = "button"
  heading.appendChild(copyButton)
  block.appendChild(heading)
  const pre = el("pre", "details-pre")
  pre.textContent = text
  block.appendChild(pre)
  copyButton.addEventListener("click", () => copyTextToClipboard(text, copyButton))
  return block
}

function buildAttributesTable(span: Span, now: number): HTMLElement {
  const table = el("table", "details-table")
  const body = el("tbody")
  table.appendChild(body)

  const addRow = (key: string, value: string): void => {
    const row = el("tr")
    const keyCell = el("td", "details-key", key)
    const valueCell = el("td", "details-value", value)
    row.appendChild(keyCell)
    row.appendChild(valueCell)
    body.appendChild(row)
  }

  addRow("Tipo", kindLabel(span.kind))
  addRow("Estado", spanStatusLabel(span.status))
  addRow("Duração", spanDurationText(span, now))
  const start = finiteNumber(span.start)
  if (start !== undefined) addRow("Início", formatDateTime(start))
  const end = finiteNumber(span.end)
  if (end !== undefined) addRow("Fim", formatDateTime(end))

  const tokens = spanTokens(span)
  if (tokens !== undefined) {
    addRow("Tokens (total)", String(tokens.total))
    addRow("Tokens (entrada)", String(tokens.input))
    addRow("Tokens (saída)", String(tokens.output))
    addRow("Tokens (raciocínio)", String(tokens.reasoning))
    addRow("Tokens (cache de leitura)", String(tokens.cacheRead))
    addRow("Tokens (cache de escrita)", String(tokens.cacheWrite))
  }
  const cost = spanCost(span)
  if (cost !== undefined) addRow("Custo", formatCost(cost))

  const attributes = isRecord(span.attributes) ? span.attributes : {}
  const preferred: Array<[string, string]> = [
    ["agent", "Agente"],
    ["model", "Modelo"],
    ["modelID", "Modelo"],
    ["realModel", "Modelo real (proxy)"],
    ["alias", "Alias pedido (proxy)"],
    ["routing", "Rota (proxy)"],
    ["fallback", "Fallback (proxy)"],
    ["latency", "Latência do proxy"],
    ["upstreamError", "Erro a montante (proxy)"],
    ["providerID", "Fornecedor"],
    ["mode", "Modo"],
    ["finish", "Motivo de conclusão"],
    ["tool", "Ferramenta"],
    ["toolStatus", "Estado da ferramenta"],
    ["callID", "ID da chamada"],
    ["title", "Título"],
    ["exitCode", "Código de saída"],
    ["sessionId", "ID da sessão"],
    ["truncated", "Truncado"],
    ["missingChild", "Subagente em falta"],
    ["messageId", "ID da mensagem"],
    ["stepIndex", "Índice do passo"],
    ["slug", "Slug"],
    ["directory", "Diretório"],
    ["projectID", "ID do projeto"],
    ["parentID", "ID do pai"],
    ["version", "Versão"],
  ]
  const seen = new Set<string>()
  for (const [key, label] of preferred) {
    if (key === "tokens" || key === "cost") continue
    const value = attributes[key]
    if (value === undefined) continue
    const text = formatAttributeValue(value)
    if (text.length === 0) continue
    addRow(label, text)
    seen.add(key)
  }
  for (const key of Object.keys(attributes)) {
    if (seen.has(key) || key === "tokens" || key === "cost") continue
    const text = formatAttributeValue(attributes[key])
    if (text.length === 0) continue
    addRow(key, text)
  }
  table.appendChild(body)
  return table
}

function renderDetailsPanel(container: HTMLElement, state: AppState): void {
  container.replaceChildren()
  if (state.selectedId === null) {
    container.appendChild(el("p", "empty-state", "Selecione uma sessão para ver detalhes."))
    return
  }
  if (state.traceError !== null) {
    container.appendChild(el("p", "error-text", state.traceError))
    return
  }
  if (state.traceLoading || state.trace === null) {
    container.appendChild(el("p", "empty-state", "A carregar detalhes…"))
    return
  }
  const selected =
    state.selectedSpanId !== null ? findSpan(state.trace, state.selectedSpanId) : undefined
  const span = selected ?? state.trace
  const now = Date.now()

  container.appendChild(el("h2", "details-title", span.name))
  const kind = el("p", "details-kind", kindLabel(span.kind))
  container.appendChild(kind)
  container.appendChild(el("p", "details-status", spanStatusLabel(span.status)))

  const error = spanError(span)
  if (error !== undefined) {
    container.appendChild(el("p", "details-error", error))
  }

  container.appendChild(buildAttributesTable(span, now))

  if (typeof span.input === "string" && span.input.length > 0) {
    container.appendChild(buildCopyableBlock("Entrada", span.input))
  }
  if (typeof span.output === "string" && span.output.length > 0) {
    container.appendChild(buildCopyableBlock("Saída", span.output))
  }

  const events = Array.isArray(span.events) ? span.events : []
  if (events.length > 0) {
    const section = el("section", "details-block")
    section.appendChild(el("h3", "details-block-title", "Eventos"))
    const list = el("ul", "details-events")
    for (const eventItem of events) {
      const item = el("li", "details-event")
      const heading = el("span", "details-event-heading", spanEventLabel(eventItem.type))
      item.appendChild(heading)
      const text = el("pre", "details-event-text")
      text.textContent = eventItem.text
      item.appendChild(text)
      if (eventItem.time !== undefined) {
        item.appendChild(
          el("span", "details-event-time", formatDateTime(eventItem.time)),
        )
      }
      list.appendChild(item)
    }
    section.appendChild(list)
    container.appendChild(section)
  }
}

interface UiRefs {
  projectSelect: HTMLSelectElement
  liveBadge: HTMLSpanElement
  searchInput: HTMLInputElement
  statusSelect: HTMLSelectElement
  sessionList: HTMLElement
  traceArea: HTMLElement
  detailsPanel: HTMLElement
  refreshButton: HTMLButtonElement
}

function renderLiveBadge(state: AppState, badge: HTMLSpanElement): void {
  const text = liveStatusText(state.liveState)
  const retry =
    state.liveState === "reconnecting" && state.liveRetryDelayMs > 0
      ? ` · ${liveRetryText(state.liveRetryDelayMs)}`
      : ""
  badge.textContent = `${text}${retry}`
  badge.classList.remove(
    "live-connecting",
    "live-connected",
    "live-reconnecting",
    "live-offline",
  )
  badge.classList.add(`live-${state.liveState}`)
  badge.title =
    state.liveState === "connected"
      ? "Ligação em direto: a lista e o trace atualizam automaticamente"
      : "Ligação em direto indisponível: use o botão Atualizar"
  badge.setAttribute("aria-label", badge.textContent)
}

function snapshotLiveView(refs: UiRefs): LiveViewSnapshot {
  const active = document.activeElement as HTMLElement | null
  let focusSpanId: string | null = null
  let focusSessionId: string | null = null
  if (active !== null && active instanceof HTMLElement) {
    const spanId = active.dataset.spanId
    if (typeof spanId === "string" && spanId.length > 0 && refs.traceArea.contains(active)) {
      focusSpanId = spanId
    }
    const sessionId = active.dataset.sessionId
    if (
      typeof sessionId === "string" &&
      sessionId.length > 0 &&
      refs.sessionList.contains(active)
    ) {
      focusSessionId = sessionId
    }
  }
  return {
    sessionScrollTop: refs.sessionList.scrollTop,
    traceScrollTop: refs.traceArea.scrollTop,
    detailsScrollTop: refs.detailsPanel.scrollTop,
    focusSpanId,
    focusSessionId,
  }
}

function restoreLiveView(refs: UiRefs, snapshot: LiveViewSnapshot): void {
  refs.sessionList.scrollTop = snapshot.sessionScrollTop
  refs.traceArea.scrollTop = snapshot.traceScrollTop
  refs.detailsPanel.scrollTop = snapshot.detailsScrollTop
  if (snapshot.focusSpanId !== null) {
    const row = refs.traceArea.querySelector<HTMLElement>(
      `[data-span-id="${CSS.escape(snapshot.focusSpanId)}"]`,
    )
    row?.focus()
  }
  if (snapshot.focusSessionId !== null) {
    const row = refs.sessionList.querySelector<HTMLElement>(
      `[data-session-id="${CSS.escape(snapshot.focusSessionId)}"]`,
    )
    row?.focus()
  }
}

/**
 * Apply an SSE list/trace push in place: swap the data, keep collapsed
 * rows, the selected span and the scroll position, and only redraw the
 * panels that actually changed. `rerender` is `renderAll`, but narrowed
 * here so the live wiring can live next to the renderer.
 */
function applyLiveSessions(
  state: AppState,
  refs: UiRefs,
  rerender: () => void,
  items: SessionEntry[],
): void {
  const previous = state.sessions
  const stamps = (list: SessionEntry[]): LiveSessionLike[] =>
    list.map((entry) => ({
      id: entry.id,
      updated: entry.updated,
      status: entry.status,
    }))
  if (changedSessions(stamps(previous), stamps(items)).length === 0) return
  state.sessions = items
  state.error = null
  const snapshot = snapshotLiveView(refs)
  rerender()
  restoreLiveView(refs, snapshot)
}

function applyLiveTrace(
  state: AppState,
  refs: UiRefs,
  rerender: () => void,
  trace: Span,
): void {
  // The trace is for the session the user was watching when the stream
  // request was made; if they have since picked another session, ignore
  // it (a reconnect with the new session param will follow).
  if (state.selectedId === null) return
  const isForSelected = trace.id === `session:${state.selectedId}`
  const hasSelected = state.trace !== null && state.trace.id === trace.id
  if (!isForSelected && !hasSelected) return
  adoptTrace(state, trace)
  const snapshot = snapshotLiveView(refs)
  rerender()
  restoreLiveView(refs, snapshot)
}

/** The live manager for this screen; set by `main()` before first render. */
let currentLive: LiveManager | undefined

function renderAll(state: AppState, refs: UiRefs): void {
  renderLiveBadge(state, refs.liveBadge)
  renderSessionList(
    refs.sessionList,
    state,
    (id) => {
      if (currentLive !== undefined) selectSessionAndWatch(state, refs, id, currentLive)
      else void selectSession(state, refs, id)
    },
    () => {
      void loadSessions(state, fetchJsonDefault, () => renderAll(state, refs))
    },
  )
  renderTraceArea(refs.traceArea, state, {
    onSelectSpan: (id) => selectSpan(state, refs, id),
    onToggleSpan: (id) => toggleSpan(state, refs, id),
  })
  renderDetailsPanel(refs.detailsPanel, state)
  updateUrl(state)
}

function selectSpan(state: AppState, refs: UiRefs, id: string): void {
  state.selectedSpanId = id
  renderAll(state, refs)
  const row = refs.traceArea.querySelector<HTMLElement>(`[data-span-id="${CSS.escape(id)}"]`)
  row?.focus()
}

function toggleSpan(state: AppState, refs: UiRefs, id: string): void {
  if (state.collapsedSpanIds.has(id)) state.collapsedSpanIds.delete(id)
  else state.collapsedSpanIds.add(id)
  renderAll(state, refs)
  const row = refs.traceArea.querySelector<HTMLElement>(`[data-span-id="${CSS.escape(id)}"]`)
  row?.focus()
}

async function fetchJsonDefault(url: string): Promise<unknown> {
  const response = await fetch(url, { headers: { accept: "application/json" } })
  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok) {
    throw new Error(apiErrorMessage(payload, "Não foi possível carregar os dados."))
  }
  return payload
}

async function loadProjects(state: AppState, fetchJson: FetchJson): Promise<void> {
  try {
    const payload = await fetchJson("/api/projects")
    state.projects = parseProjects(payload)
  } catch {
    state.projects = []
  }
}

async function loadSessions(
  state: AppState,
  fetchJson: FetchJson,
  rerender: () => void,
): Promise<void> {
  state.loading = true
  state.error = null
  rerender()
  try {
    const payload = await fetchJson(sessionsPath(state))
    state.sessions = parseSessions(payload)
  } catch (error) {
    state.error =
      error instanceof Error && error.message.length > 0
        ? error.message
        : "Não foi possível carregar as sessões."
  } finally {
    state.loading = false
  }
  rerender()
}

/**
 * Adopt a freshly loaded (or SSE-pushed) trace without disturbing the
 * user's tree state: keep the selected span when it still exists (else
 * fall back to the root) and prune collapsed ids that are gone. Used by
 * the initial load (where the sets are empty, so behaviour is unchanged)
 * and by live updates.
 */
function adoptTrace(state: AppState, trace: Span): void {
  state.traceError = null
  const previousSelected = state.selectedSpanId
  state.trace = trace
  state.collapsedSpanIds = new Set(pruneCollapsedIds(state.collapsedSpanIds, trace))
  state.selectedSpanId = resolveSelectedSpan(previousSelected, trace) ?? trace.id
}

async function loadTrace(state: AppState, fetchJson: FetchJson): Promise<void> {
  if (state.selectedId === null) {
    state.trace = null
    state.traceError = null
    state.traceLoading = false
    return
  }
  state.traceLoading = true
  state.traceError = null
  try {
    const payload = await fetchJson(tracePath(state, state.selectedId))
    if (!isValidTrace(payload)) {
      state.trace = null
      state.traceError = "O trace recebido não é válido."
    } else {
      adoptTrace(state, payload)
    }
  } catch (error) {
    state.trace = null
    state.traceError =
      error instanceof Error && error.message.length > 0
        ? error.message
        : "Não foi possível carregar o trace."
  } finally {
    state.traceLoading = false
  }
}

/** Live SSE (EventSource) manager for the current dir/session. */
interface LiveManager {
  /** (Re)connect with the current `state.dir` / `state.selectedId`. */
  restart(): void
  /** Close the stream and cancel any pending reconnect. */
  close(): void
}

function createLiveManager(state: AppState, refs: UiRefs, rerender: () => void): LiveManager {
  let source: EventSource | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let closed = false

  const clearRetry = (): void => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
  }

  const teardown = (): void => {
    if (source !== undefined) {
      source.close()
      source = undefined
    }
    clearRetry()
  }

  const scheduleRetry = (): void => {
    clearRetry()
    const failure = state.liveFailures
    state.liveFailures = failure + 1
    if (state.liveFailures > LIVE_MAX_ATTEMPTS) {
      state.liveState = "offline"
      state.liveRetryDelayMs = 0
      rerender()
      return
    }
    const delay = reconnectDelayMs(failure)
    state.liveState = "reconnecting"
    state.liveRetryDelayMs = delay
    rerender()
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      connect()
    }, delay)
  }

  function connect(): void {
    if (closed) return
    teardown()
    state.liveState =
      state.liveFailures > 0 ? "reconnecting" : "connecting"
    state.liveRetryDelayMs = 0
    rerender()
    if (typeof EventSource === "undefined") {
      scheduleRetry()
      return
    }
    const url = liveStreamUrl(state.dir, state.selectedId ?? undefined)
    const stream = new EventSource(url)
    source = stream

    stream.onopen = () => {
      if (source !== stream) return
      state.liveFailures = 0
      state.liveRetryDelayMs = 0
      state.liveState = "connected"
      rerender()
    }
    stream.onerror = () => {
      if (source !== stream) return
      stream.close()
      source = undefined
      scheduleRetry()
    }
    stream.addEventListener("sessions", (event) => {
      if (source !== stream || !(event instanceof MessageEvent)) return
      try {
        const payload: unknown = JSON.parse(String(event.data))
        if (!Array.isArray(payload)) return
        const items = parseSessions(payload)
        applyLiveSessions(state, refs, rerender, items)
      } catch {
        // Malformed push: keep the current list.
      }
    })
    stream.addEventListener("trace", (event) => {
      if (source !== stream || !(event instanceof MessageEvent)) return
      try {
        const payload: unknown = JSON.parse(String(event.data))
        if (!isValidTrace(payload)) return
        applyLiveTrace(state, refs, rerender, payload)
      } catch {
        // Malformed push: keep the current trace.
      }
    })
  }

  return {
    restart() {
      // A new dir/session is a new stream; reset the failure counter so a
      // long-offline badge does not stick across a project switch.
      state.liveFailures = 0
      state.liveRetryDelayMs = 0
      state.liveState = "connecting"
      connect()
    },
    close() {
      closed = true
      teardown()
    },
  }
}

async function selectSession(state: AppState, refs: UiRefs, id: string): Promise<void> {
  state.selectedId = id
  state.initialId = null
  renderAll(state, refs)
  await loadTrace(state, fetchJsonDefault)
  renderAll(state, refs)
}

/**
 * Select a session and (re)watch its trace over SSE. The stream is
 * restarted only when the id actually changes; clicking the already
 * selected row keeps the live connection (and its failure counter).
 * `live` is the manager created by `main()` and attached before the
 * first render.
 */
function selectSessionAndWatch(state: AppState, refs: UiRefs, id: string, live: LiveManager): void {
  const changed = state.selectedId !== id
  void (async (): Promise<void> => {
    await selectSession(state, refs, id)
    if (changed) live.restart()
  })()
}

function fillProjectSelect(
  select: HTMLSelectElement,
  projects: ProjectEntry[],
  currentDir: string | undefined,
): void {
  select.replaceChildren()
  const placeholder = el("option", undefined, "Projeto atual")
  placeholder.value = ""
  select.appendChild(placeholder)
  for (const project of projects) {
    const dir = projectDirectory(project)
    const option = el("option", undefined, projectLabel(project))
    option.value = dir ?? project.id
    option.dataset.projectId = project.id
    if (dir !== undefined) option.dataset.dir = dir
    select.appendChild(option)
  }
  if (currentDir !== undefined && currentDir.length > 0) {
    let matched = false
    for (const option of Array.from(select.options)) {
      if (option.dataset.dir === currentDir) {
        option.selected = true
        matched = true
        break
      }
    }
    if (!matched) select.value = ""
  }
}

async function main(): Promise<void> {
  const appRoot = document.getElementById("app")
  if (appRoot === null) return

  const params = new URLSearchParams(window.location.search)
  const initialDir = params.get("dir")
  const initialSession = params.get("session")

  const state: AppState = {
    dir: initialDir !== null && initialDir.length > 0 ? initialDir : undefined,
    projects: [],
    sessions: [],
    selectedId: null,
    initialId: initialSession !== null && initialSession.length > 0 ? initialSession : null,
    trace: null,
    traceLoading: false,
    traceError: null,
    collapsedSpanIds: new Set(),
    selectedSpanId: null,
    filterText: "",
    filterStatus: "all",
    loading: false,
    error: null,
    liveState: "connecting",
    liveFailures: 0,
    liveRetryDelayMs: 0,
  }

  // --- layout shell (built with DOM APIs; static labels via textContent) ---
  appRoot.replaceChildren()
  const shell = el("div", "app-shell")

  const topBar = el("header", "top-bar")
  topBar.appendChild(el("span", "app-title", "Agent Traces"))
  const topBarControls = el("div", "top-bar-controls")
  const projectSelect = el("select", "project-select")
  projectSelect.setAttribute("aria-label", "Projeto")
  topBarControls.appendChild(projectSelect)
  const liveBadge = el("span", "live-badge live-connecting", "A ligar…")
  liveBadge.title = "A ligar à vista em direto…"
  topBarControls.appendChild(liveBadge)
  topBar.appendChild(topBarControls)
  shell.appendChild(topBar)

  const mainLayout = el("div", "main-layout")

  const sidebar = el("aside", "session-panel")
  sidebar.setAttribute("aria-label", "Sessões")
  const filterBar = el("div", "filter-bar")
  const searchInput = el("input", "search-input")
  searchInput.type = "search"
  searchInput.placeholder = "Pesquisar sessões"
  searchInput.setAttribute("aria-label", "Pesquisar sessões")
  filterBar.appendChild(searchInput)

  const statusSelect = el("select", "status-select")
  statusSelect.setAttribute("aria-label", "Estado da sessão")
  const statusOptions: Array<[SessionStatusFilter, string]> = [
    ["all", "Todas"],
    ["running", "Em execução"],
    ["idle", "Concluídas"],
  ]
  for (const [value, label] of statusOptions) {
    const option = el("option", undefined, label)
    option.value = value
    statusSelect.appendChild(option)
  }
  filterBar.appendChild(statusSelect)

  const refreshButton = el("button", "refresh-button", "Atualizar")
  refreshButton.type = "button"
  filterBar.appendChild(refreshButton)
  sidebar.appendChild(filterBar)

  const sessionList = el("div", "session-list")
  sidebar.appendChild(sessionList)
  mainLayout.appendChild(sidebar)

  const content = el("div", "content-layout")
  const traceArea = el("main", "trace-area")
  traceArea.setAttribute("aria-label", "Trace")
  const detailsPanel = el("aside", "details-panel")
  detailsPanel.setAttribute("aria-label", "Detalhes")
  content.appendChild(traceArea)
  content.appendChild(detailsPanel)
  mainLayout.appendChild(content)

  shell.appendChild(mainLayout)
  appRoot.appendChild(shell)

  const refs: UiRefs = {
    projectSelect,
    liveBadge,
    searchInput,
    statusSelect,
    sessionList,
    traceArea,
    detailsPanel,
    refreshButton,
  }
  const rerender = (): void => renderAll(state, refs)
  const live = createLiveManager(state, refs, rerender)
  currentLive = live

  projectSelect.addEventListener("change", () => {
    const option = projectSelect.selectedOptions[0]
    const dir =
      option !== undefined && typeof option.dataset.dir === "string" && option.dataset.dir.length > 0
        ? option.dataset.dir
        : undefined
    const previousDir = state.dir
    state.dir = dir
    state.selectedId = null
    state.initialId = null
    state.trace = null
    state.traceError = null
    state.traceLoading = false
    state.collapsedSpanIds = new Set()
    state.selectedSpanId = null
    rerender()
    if (previousDir !== dir) live.restart()
    void loadSessions(state, fetchJsonDefault, rerender)
  })

  searchInput.addEventListener("input", () => {
    state.filterText = searchInput.value
    rerender()
  })

  statusSelect.addEventListener("change", () => {
    const value = statusSelect.value
    state.filterStatus =
      value === "running" || value === "idle" ? value : "all"
    rerender()
  })

  refreshButton.addEventListener("click", () => {
    void (async (): Promise<void> => {
      await loadSessions(state, fetchJsonDefault, rerender)
      if (state.selectedId !== null) {
        await loadTrace(state, fetchJsonDefault)
        rerender()
      }
      // A manual refresh is also a chance to revive a dead live stream.
      if (state.liveState === "offline") live.restart()
    })()
  })

  rerender()
  await loadProjects(state, fetchJsonDefault)
  fillProjectSelect(projectSelect, state.projects, state.dir)
  await loadSessions(state, fetchJsonDefault, rerender)

  // Restore the selection from the URL (or keep the first root selected).
  if (state.initialId !== null) {
    const wanted = state.initialId
    state.initialId = null
    const exists = state.sessions.some((entry) => entry.id === wanted)
    if (exists) {
      state.selectedId = wanted
    }
  }
  if (state.selectedId === null) {
    const roots = rootSessions(state.sessions)
    const first = roots[0]
    if (first !== undefined) state.selectedId = first.id
  }
  if (state.selectedId !== null) {
    await loadTrace(state, fetchJsonDefault)
  }
  rerender()
  live.restart()
}

void main().catch(() => {
  const appRoot = document.getElementById("app")
  if (appRoot !== null) {
    appRoot.replaceChildren()
    appRoot.appendChild(el("p", "error-text", "Não foi possível iniciar a aplicação."))
  }
})
