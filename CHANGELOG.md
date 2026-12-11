# Changelog

All notable changes to this project are documented here.
Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Fixed

- `traceVersion` now hashes the proxy calls joined to each span (`proxyCalls`, `proxyCallIds`), so a new line in `calls.jsonl` pushes a live `trace` event without an OpenCode change.

## [0.1.0] - 2026-12-10

### Added

- T01: trace model and builder in `src/core/trace.ts` — session / turn / step / tool / subagent spans built from real OpenCode 1.19.6 messages, with `summarize()` totals (tokens, cost, tool calls, warnings/errors) and 20 000-character truncation of inputs/outputs.
- T02: OpenCode process and client in `src/server/opencode.ts` — starts its own `opencode serve` with a random password, Basic-auth `fetch` client with the `directory` query, and recursive `loadTrace()` (max depth 4) following `task` tool session links.
- T03: HTTP server and JSON API in `src/server/main.ts` / `src/server/http.ts` — `GET /api/projects`, `GET /api/sessions`, `GET /api/sessions/:id/trace`, static files from `public/`, Host-header check (403 for non-loopback), path-traversal protection, and pt-PT JSON errors.
- T04: live updates via SSE (`GET /api/live`) with pure change detection in `src/core/live.ts` — the server polls OpenCode every 1.5 s while clients are connected and emits `sessions`/`trace` events plus a 15 s heartbeat.
- T05: UI shell and session list (`web/app.ts`, `public/app.css`) — top bar with project picker and live indicator, root-session list with status dot, relative time, duration, tokens and cost, text/status filters, child-session counts, URL selection state, light/dark themes; pure formatting/filtering helpers in `src/core/format.ts`.
- T06: trace waterfall and details panel — expandable span tree with a timing bar per row and a time axis, colours by kind/status, keyboard navigation (arrows, Enter/Space), and a details panel with attributes, tokens/cost, text/reasoning events, input/output in `<pre>` with copy buttons; layout maths in `src/core/waterfall.ts`.
- T07: live mode in the UI (SSE subscription keeping expanded rows, selection and scroll, "Em direto" badge, reconnect with backoff), `test/e2e/live-smoke.mjs` end-to-end smoke test against the real server, `scripts/start.ps1` start script, and the pt-PT `README.md`.

### Changed

- E2E smoke test now takes the model from the `AGENT_TRACES_E2E_MODEL` environment variable (`provider/model`, required) instead of a hardcoded provider/model.

### Fixed

- E2E: authenticate the `opencode serve` health check (Basic auth) and await process-tree teardown so the temporary folder is not removed while OpenCode still holds files open.
- Harness: send the worker prompt message before `--file` and fail when the worker exits non-zero.
