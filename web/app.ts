// UI shell and session list (task T05). The trace waterfall is T06 and the
// live SSE updates are T07; this file builds the layout (top bar, session
// list, trace area, details panel) and the session list behaviour against
// the T03 JSON API. All user-facing text is pt-PT. Nodes are built with
// textContent only — never innerHTML with data (AGENTS.md rule 5).

import {
  filterSessions,
  formatCost,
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

type FetchJson = (url: string) => Promise<unknown>

interface AppState {
  dir: string | undefined
  projects: ProjectEntry[]
  sessions: SessionEntry[]
  selectedId: string | null
  /** Session id taken from the URL before the first list load. */
  initialId: string | null
  trace: unknown
  traceLoading: boolean
  traceError: string | null
  filterText: string
  filterStatus: SessionStatusFilter
  loading: boolean
  error: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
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

function renderTraceArea(container: HTMLElement, state: AppState): void {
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
  if (state.trace !== null && state.trace !== undefined) {
    container.appendChild(
      el("p", "trace-placeholder", "O trace será apresentado aqui (tarefa T06)."),
    )
    return
  }
  container.appendChild(el("p", "empty-state", "Selecione uma sessão para ver o trace."))
}

function renderDetailsPanel(container: HTMLElement, state: AppState): void {
  container.replaceChildren()
  if (state.selectedId === null) {
    container.appendChild(el("p", "empty-state", "Selecione uma sessão para ver detalhes."))
    return
  }
  const session = state.sessions.find((entry) => entry.id === state.selectedId)
  if (session === undefined) {
    container.appendChild(el("p", "empty-state", "Selecione uma sessão para ver detalhes."))
    return
  }
  const now = Date.now()
  const titleText =
    typeof session.title === "string" && session.title.length > 0 ? session.title : session.id
  container.appendChild(el("h2", "details-title", titleText))
  container.appendChild(el("p", "details-panel-note", "Os detalhes do span selecionado aparecem aqui (tarefa T06)."))
  const meta = statsLine(session, now)
  if (meta.length > 0) container.appendChild(el("p", "session-stats", meta))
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

function renderAll(state: AppState, refs: UiRefs): void {
  renderSessionList(
    refs.sessionList,
    state,
    (id) => {
      void selectSession(state, refs, id)
    },
    () => {
      void loadSessions(state, fetchJsonDefault, () => renderAll(state, refs))
    },
  )
  renderTraceArea(refs.traceArea, state)
  renderDetailsPanel(refs.detailsPanel, state)
  updateUrl(state)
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
    state.trace = await fetchJson(tracePath(state, state.selectedId))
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

async function selectSession(state: AppState, refs: UiRefs, id: string): Promise<void> {
  state.selectedId = id
  state.initialId = null
  renderAll(state, refs)
  await loadTrace(state, fetchJsonDefault)
  renderAll(state, refs)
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
    filterText: "",
    filterStatus: "all",
    loading: false,
    error: null,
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
  const liveBadge = el("span", "live-badge", "Em direto")
  liveBadge.title = "A ligação em direto é ativada na tarefa T07"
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

  projectSelect.addEventListener("change", () => {
    const option = projectSelect.selectedOptions[0]
    const dir =
      option !== undefined && typeof option.dataset.dir === "string" && option.dataset.dir.length > 0
        ? option.dataset.dir
        : undefined
    state.dir = dir
    state.selectedId = null
    state.initialId = null
    state.trace = null
    state.traceError = null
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
}

void main().catch(() => {
  const appRoot = document.getElementById("app")
  if (appRoot !== null) {
    appRoot.replaceChildren()
    appRoot.appendChild(el("p", "error-text", "Não foi possível iniciar a aplicação."))
  }
})
