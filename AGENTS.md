# AGENTS.md: instructions for agents working on agent-traces

Read by Claude Code (via `CLAUDE.md`) and by OpenCode. Applies to every harness worker.

## What this is

A local web page that shows exactly what OpenCode agents are doing, in the style of the Google Cloud Agent Engine trace view: a list of sessions, a span tree with a timing waterfall (session, turns, LLM steps, tool calls, subagents), and a details panel (input, output, tokens, cost, errors).

- **Server** (`src/server/`): a Node 24 HTTP server on `127.0.0.1:4310`. It starts its **own** `opencode serve` (OpenCode CLI **1.19.6**, API v1) on `127.0.0.1:4311` with a random password and reads sessions through it. All OpenCode processes share the same storage, so this server sees sessions written by the VS Code extension and the CLI within a few seconds (verified 2026-12-10). Live updates are done by polling, not by the OpenCode SSE (events are per process).
- **Core** (`src/core/`): pure logic (no I/O): turns OpenCode JSON into a trace tree.
- **Web UI** (`web/` -> bundled by esbuild into `public/app.js`; `public/index.html`, `public/app.css`): plain TypeScript and DOM, no framework.

The goals and tasks are in `docs/PLAN.md`. The task IDs and acceptance criteria are what matter.

## Commands

```powershell
npm run typecheck   # tsc --noEmit (strict)
npm run build       # esbuild: web/app.ts -> public/app.js
npm test            # unit tests (node:test, TypeScript run directly by Node 24)
npm start           # build, then run the server
```

The harness gates run `typecheck`, `build` and `test`. A task is done only when all three pass.

## Rules

1. **No runtime dependencies.** Node built-ins only (`node:http`, `node:child_process`, `fetch`). Do not add packages; dev dependencies only if the task asks.
2. **TypeScript run by Node directly.** Server and core code must use only erasable syntax (`erasableSyntaxOnly`): no `enum`, no `namespace`, no constructor parameter properties. Relative imports end in `.ts`. Type-only imports use `import type`.
3. **Pure logic in `src/core/`.** No `node:` imports and no I/O there. Every core function has unit tests in `test/unit/*.test.ts`.
4. **Real data first.** `test/fixtures/` holds real OpenCode 1.19.6 responses (`session.json`, `messages.json`, `children.json`, `child-<id>.json`). Build and test against them. Do not invent fields: confirm them in the fixtures or in `node_modules`-free docs inside this repo. Facts already verified:
   - assistant message `info`: `time.created`, `time.completed`, `modelID`, `providerID`, `agent`, `mode`, `cost`, `tokens {total,input,output,reasoning,cache{read,write}}`, `finish`;
   - parts: `step-start`, `step-finish` (`tokens`, `cost`, `reason`), `text`, `reasoning`, `tool` (`tool`, `callID`, `state {status, input, output, title, metadata, time{start,end}}`), `retry`, `patch`, `agent`, `compaction`;
   - a `task` tool links to its subagent session by `state.metadata.sessionId`; child sessions have `parentID`;
   - a `bash` tool that exits non-zero still has `status: "completed"`, with `state.metadata.exit` set: show it as a warning.
5. **Security.** Bind only to `127.0.0.1`. Reject requests whose `Host` header is not `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding). Never log or send the OpenCode password to the browser. The UI never uses `innerHTML` with data: build nodes with `textContent`. No remote resources (fonts, CDNs).
6. **UI text in European Portuguese (pt-PT)**, post-1990 spelling (`ativo`, `atual`, `ficheiro`, `ecrã`). Code, comments and reports in English. Files are UTF-8 without BOM, LF line endings (`.ps1`: CRLF).
7. **Scope.** Do only the requested task. If you find another bug, record it in the report and do not fix it.
8. **Git.** No commit, push, `git checkout` or `git reset`. The orchestrator handles git.
9. **Secrets.** Do not read or copy `.env`, `.gateway-key` or `~/.claude/settings.json`.
10. **Real-server scripts** (`test/e2e/`) run in a temporary folder outside any git repo (`os.tmpdir()`), on ports from `OPENCODE_E2E_PORT` (default 4197), and always stop the server process tree on exit.

## Report at the end of every task

Write `harness/runs/<ID>.md` (in English) with:
- what changed (one line per file, and why);
- the result of `npm run typecheck`, `npm run build` and `npm test`;
- what is left undone or unverified;
- bugs found outside the scope.
