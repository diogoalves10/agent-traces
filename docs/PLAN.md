# Plan v0.1: agent trace viewer for OpenCode

Revision: 2026-12-10. Hard deadline for the free worker model: **2026-12-15 23:59 PT** (end of free Muse Ember).

## Goal

A local web page, in the style of the Google Cloud Agent Engine trace view, that shows exactly what the agents of the OpenCode chat are doing: which session is running, every LLM step, every tool call and subagent, how long each took, tokens, cost, inputs, outputs and errors. Live while it runs, and for past sessions.

## How it is executed

- **Workers:** each task is done by a headless **OpenCode** worker (`opencode run` with a free model through a local OpenAI-compatible proxy). Its permissions are limited: bash restricted to npm/node/read-only git/file listing, no network, nothing outside the work folder, no skills. The worker sessions show up in agent-traces itself (session title `worker <ID>`).
- **Harness:** `harness/run-task.ps1 -Task <ID>` (add `-Worktree` to run tasks in parallel). It runs the worker, then the gates (`typecheck`, `build`, `test`) outside the worker, and stores the JSON events and the log in `harness/runs/`.
- **Orchestrator:** the main session. It does not write task code. It picks the next task, reviews the diff and the report, and accepts (local commit) or sends it back with `-Feedback`.
- **Worker rules:** `AGENTS.md`.

## Trace model (shared by every task)

```
Session span         (session title, agent, model, status, total time/tokens/cost)
└─ Turn span         (one per user message: the prompt text; ends when its last assistant message completes)
   └─ Step span      (one per step-start..step-finish = one LLM call: model, tokens, cost, finish reason, text/reasoning as events)
      ├─ Tool span   (tool name, title, input, output, status, exit code, time.start..time.end)
      └─ Subagent span (a `task` tool: its child session, expanded recursively as Turn/Step/Tool spans)
```

Times are epoch milliseconds from OpenCode. A span without an end (still running) ends at "now" and is marked running.

## Phase 1: OpenCode data only

### T01 Trace model and builder (core)
- Create `src/core/trace.ts` with the span types (`kind: "session" | "turn" | "step" | "tool" | "subagent"`, `id`, `parentId`, `name`, `start`, `end?`, `status: "running" | "ok" | "warning" | "error"`, `attributes` (model, agent, tokens, cost, finish, exit code, …), `events` (text and reasoning snippets with time), `input?`, `output?`, `children`).
- `buildTrace(session, messages, children: Record<sessionID, messages>, now)` returns the root Session span, following the "Trace model" above. Steps are delimited by `step-start`/`step-finish` parts inside each assistant message; parts outside a step go to the message's last step. A `task` tool becomes a Subagent span linked by `state.metadata.sessionId` to `children`; a missing child stays a Tool span with a note.
- Status: tool `error` -> error; `bash` with `metadata.exit` non-zero -> warning; `retry` parts -> warning event on the step; running tool or message without `time.completed` -> running.
- `summarize(span)` returns totals for a span subtree: duration, tokens (input, output, reasoning, cache read/write), cost, number of tool calls, errors, warnings.
- Truncate `input`/`output` strings to 20 000 characters with a marker.
- **Accepted when:** tests use `test/fixtures/` (real data: 2 bash tools, one with exit 3, a `task` subagent with its child session) and check the tree shape, the subagent link, the warning on exit 3, the totals, and a synthetic running case. Gates pass.

### T02 OpenCode process and client (server)
- `src/server/opencode.ts`: `startOpencode({ port, cwd })` spawns `opencode serve --port <port>` with `OPENCODE_SERVER_PASSWORD` set to a random value, waits for `GET /global/health` (timeout 30 s), and returns a client. `stop()` kills the whole process tree (Windows: `taskkill /pid <pid> /T /F`).
- The client uses `fetch` with Basic auth (`opencode:<password>`) and the `directory` query on every call: `listProjects()` (`GET /project`), `listSessions(dir)` (`GET /session`), `getSession(dir, id)`, `getMessages(dir, id)` (`GET /session/:id/message`), `getChildren(dir, id)` (`GET /session/:id/children`), `getStatus(dir)` (`GET /session/status`).
- `loadTrace(client, dir, sessionID, now)`: fetches the session, its messages and, recursively, child sessions referenced by `task` tools (max depth 4), then calls `buildTrace` from T01 (if T01 is not merged yet, keep the call behind an interface and test the fetching only).
- Errors carry the HTTP status and a short message; never the password.
- **Accepted when:** unit tests run against a fake `fetch` (no real server): auth header present, `directory` query encoded, recursion stops at depth 4, errors are mapped. Gates pass.

### T03 HTTP server and JSON API
- `src/server/main.ts` + `src/server/http.ts`: `node:http` server on `127.0.0.1:4310` (flag `--port`), with `--dir <path>` for the default project (default: current directory).
- Endpoints: `GET /api/projects`, `GET /api/sessions?dir=` (title, agent, model of the last assistant message, status running/idle, created/updated, totals from `summarize` when cheap, children excluded), `GET /api/sessions/:id/trace?dir=`, and static files from `public/` (`index.html`, `app.js`, `app.css`, correct content types, no directory traversal).
- Host header check (AGENTS.md rule 5): other hosts get 403. JSON errors: `{ "error": "<pt-PT message>" }` with the right status.
- On SIGINT/exit, stop the OpenCode process.
- **Accepted when:** unit tests cover routing, Host check, traversal attempts (`/../package.json`, encoded `%2e%2e`) and error shapes, with the OpenCode client faked. Gates pass.

### T04 Live updates (polling + SSE)
- `src/core/live.ts` (pure): `changedSessions(prev, next)` from session lists (by `time.updated` and status) and `traceVersion(trace)` (a cheap hash of span ids, ends and statuses, plus the joined proxy call ids since T09).
- `GET /api/live?dir=&session=` is a Server-Sent Events stream: the server polls OpenCode every 1.5 s while at least one client is connected (stops when none), sends `sessions` events when the list changes and `trace` events when the watched session's trace version changes. Heartbeat comment every 15 s.
- **Accepted when:** pure functions have tests; the SSE endpoint is tested with a fake client and fake timers (or an injectable clock). Gates pass.

### T05 UI shell and session list
- `web/app.ts` + `public/app.css`: layout with a top bar (project picker, live indicator), a left session list, a main trace area and a right details panel; responsive down to 900 px (details panel moves under the trace).
- The API (T03) also returns child sessions (subagents) with `parentID`: list only root sessions, with the number of subagents and a running marker if any child is running.
- Session list: title, agent, model, status dot (running = animated), relative time ("há 3 min"), duration, tokens, cost; filter by text and by status; click selects and updates the URL (`?dir=&session=`), so a reload keeps the selection.
- Light and dark themes via `prefers-color-scheme`. All text pt-PT. No `innerHTML` with data.
- **Accepted when:** the pure parts of the UI (formatting of durations, tokens, cost, relative times, filtering) live in `src/core/format.ts` with tests; the page builds. Gates pass.

### T06 Trace waterfall and details panel
- Trace area: a tree of spans with indentation and expand/collapse, and on the right of each row a timing bar positioned relative to the session start (waterfall), with a time axis. Colours by kind (step, tool, subagent) and status (error red, warning amber, running animated).
- Row text: kind icon, name (tool name + short argument, e.g. `bash  echo ola`), duration, tokens for steps.
- Details panel for the selected span: attributes table, tokens and cost, events (text/reasoning snippets), input and output in `<pre>` with copy buttons, error message. Keyboard: arrows move, Enter/Space expand.
- **Accepted when:** layout maths (bar offset/width, axis ticks) live in `src/core/waterfall.ts` with tests; the page renders the fixture trace (served by a test route or a static JSON in `test/fixtures`). Gates pass.

### T07 Live mode, e2e and start script
- The UI subscribes to `/api/live`: the session list and the open trace update in place, keeping expanded rows, selection and scroll. A "Em direto" badge while connected; reconnect with backoff.
- `test/e2e/live-smoke.mjs`: in a temp folder, start agent-traces with `--dir`, start a separate `opencode serve`, send a prompt with the model from `AGENT_TRACES_E2E_MODEL` (`provider/model`) that runs `bash echo ola`, and check that `/api/sessions/:id/trace` shows a running and then a completed tool span. Not part of `npm test`.
- `scripts/start.ps1`: runs `npm run build`, starts the server hidden (survives the shell) and opens `http://127.0.0.1:4310`. Follow the PowerShell rules (no `Stop` around native calls with redirected stderr).
- `README.md` in pt-PT: what it is, how to start, what each part of the screen means, limits (polling delay of a few seconds).
- **Accepted when:** gates pass; the e2e script exits 0 against the real server (run by the orchestrator).

## Phase 2: what the proxy did on each LLM call

### T08 Proxy call log (done by the orchestrator, outside this repo)
- In the local proxy, log one JSON line per LLM call to a calls log: start/end time, session id when present, requested alias, routed group, real deployment model, fallback used, status, latency, tokens, error class and short message. Rotate at 10 MB.
- First check which session header OpenCode sends to the proxy provider; if none, record it and rely on T09's time matching.

### T09 Join proxy calls to steps
- `src/core/join.ts`: attach each `calls.jsonl` entry to a Step span: by session id when present, else by time overlap and model. Step attributes gain `realModel`, `fallback`, `routing`, `latency`, `upstreamError`.
- UI: a badge on the step row when the real model differs from the requested one, or when a fallback or retry happened.
- **Verified facts (2026-12-11):** the proxy writes one JSON object per line. Fields (any may be missing): `start`, `end` (ISO 8601 UTC), `session`, `alias` (requested), `routed` (group after routing, e.g. `executor@offpeak`), `model_group` (group that answered), `model` (real deployment, e.g. `opencode_go/deepseek-v4.1-flash`), `provider`, `status` (`success`/`failure`), `latency_ms`, `tokens` `{prompt_tokens, completion_tokens, total_tokens}`, `cost`, `stream`, `call_id`, `offpeak`, `fallback`, `error_class`, `error`, `retries`. For OpenCode requests `session` is the **real OpenCode session id** (`ses_...`), so join by session id first; other clients get `gw-<hash>`. One OpenCode step can make more than one call (e.g. a title call with alias `fast`), so match calls to steps by time window inside the session, nearest start.
- Input: setting/flag `--calls <path>` (no default path baked in; README explains it). Missing or unreadable file: the trace works as before. Read the file incrementally (keep offset), rotated file `calls.jsonl.1` too, and never load more than the last 50 MB.
- Test fixture: `test/fixtures/calls.jsonl` with fake ids that match the existing fixture session/steps, plus one failure line, one fallback line and one line from another session.
- **Accepted when:** join logic is tested with fixture lines; the UI shows the badge on the fixture. Gates pass.

## Order and dependencies

| Task | Depends on | Can run in parallel with |
|---|---|---|
| T01 | — | T02 |
| T02 | — (interface for T01) | T01 |
| T03 | T01, T02 | T05 |
| T04 | T03 | T05, T06 |
| T05 | T03 (API shape) | T04 |
| T06 | T01, T05 | T04 |
| T07 | T04, T06 | — |
| T08 | — | any |
| T09 | T06, T08 | — |

After T07: the VS Code extension adds an **Agentes** button that opens this page in a Simple Browser tab with `?dir=&session=` (opencode-vscode `docs/PLAN.md`, T44). Keep that URL contract stable.

## Publishing

### P01 Privacy audit before publishing (read-only)
- Audit **only this repo** (tracked files: `git ls-files`) for anything personal or machine-specific before it goes public on GitHub: absolute paths (`C:\Users\...`), user names, e-mails, session ids, project names, real prompts or outputs in `test/fixtures/`, tokens or keys, internal hostnames/ports that only make sense on this machine.
- Do **not** change any file except the report. For each finding give file:line, what it is, and a concrete fix (e.g. "replace with `C:\\work\\demo`", "regenerate fixture from a throwaway project", "keep: needed").
- Also check that `harness/runs/` and other local outputs are git-ignored, and that the README does not describe private setup that a stranger could not reproduce.
- **Accepted when:** `harness/runs/P01.md` lists every finding grouped by severity (must fix / should fix / fine), with a short plan for anonymizing `test/fixtures/` without losing what the tests rely on.

### P02 Prepare the public version (fixtures, e2e config, changelog, rewrite map)
Uses the findings in `harness/runs/P01.md` (copy it from the P01 worktree if missing: the orchestrator places it at `harness/runs/P01.md`).
- **Fixtures:** replace every real id 1:1 with a fake id of the same shape and length class (`ses_demo…`, `msg_demo…`, `prt_demo…`, `call_demo…`), consistently across all fixture files and every test that hardcodes them; rename `test/fixtures/child-ses_<real>.json` to `test/fixtures/child-ses_<fake>.json`; replace temp/user paths with `C:\work\demo` (and `work/demo` for slash paths). Fix the U+FFFD mojibake in `messages.json` if it is in text a test does not assert. Tests must keep passing with the same assertions.
- **Tests:** `test/unit/opencode.test.ts` APPDATA paths use `C:\Users\example\...`.
- **e2e:** `test/e2e/live-smoke.mjs` reads the model from `AGENT_TRACES_E2E_MODEL` (format `provider/model`, required; clear pt-PT error if missing). No provider names hardcoded.
- **PLAN.md:** keep it (it documents how the project was built), but make the worker setup generic: say workers ran headless `opencode run` with a free model through a local OpenAI-compatible proxy; drop the private repo name, alias names and header names.
- **CHANGELOG.md** (English, Keep a Changelog format): one `0.1.0` entry grouped Added/Changed/Fixed, one bullet per task T01–T07 plus the e2e fixes, written from `docs/PLAN.md`, `git log` and the task reports. No personal data.
- **Rewrite map for history:** write `harness/runs/P02-replace.txt` in `git filter-repo --replace-text` format (`literal:OLD==>NEW`, `regex:...==>...`), covering every real id, the user name in paths, the private repo names and absolute paths that appear in **any** commit (`git log -p --all`), with the same fake values used above so old commits stay consistent. Also list in the report the paths to drop from history (`harness/`) and any other file that should never be public.
- Do not commit. **Accepted when:** gates pass; `git grep -n -i "<username>"` over tracked files returns nothing except inside `harness/`; the report lists what was changed and what the history rewrite must still do.
