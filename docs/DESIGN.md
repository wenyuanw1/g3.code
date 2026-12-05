# t3-lite design

## 1. Goal

Build a lite, self-hosted control plane that takes one coding job and drives multiple coding agents through a plan → implement → review → revise loop until the job is approved or the revision budget is exhausted.

It should feel like a small T3 Code: agents already installed on the machine do the work, the orchestrator coordinates them, and a local dashboard makes the interaction observable. It should be possible to understand the whole system in one sitting.

### Non-goals

- Multi-user auth, tenancy, or a hosted service.
- Full parity with T3 Code (desktop/mobile apps, provider marketplace, remote machines).
- Sandboxing untrusted agents. Coding agents need local file and process access by design.
- A replacement for git review. The orchestrator produces a reviewable workspace and transcript; humans still merge.

## 2. Principles

1. **Zero runtime dependencies.** Node's standard library only. TypeScript runs through Node's native type stripping; the frontend is plain HTML/CSS/JS.
2. **Explicit coordination.** Every agent turn is a recorded event. There are no hidden subagent conversations.
3. **One writer.** Only the builder mutates the workspace. Planner and reviewers are instructed to be read-only, and the builder is serialized.
4. **Local-first state.** Jobs and transcripts are JSON files. A crashed process leaves readable history.
5. **Adapter boundary.** The orchestrator knows roles and prompts, not vendors. Backends are small adapters.
6. **Fail visibly.** Timeouts, non-zero exits, malformed review output, and cancellation all become job events.

## 3. Architecture

```text
┌──────────────────────────── browser ────────────────────────────┐
│  static dashboard (vanilla JS)   SSE event stream               │
└───────────────▲──────────────────────────────▲──────────────────┘
                │ HTTP/JSON                    │ text/event-stream
┌───────────────┴──────────────────────────────┴──────────────────┐
│                         node:http server                         │
│  /api/jobs  /api/jobs/:id  /api/jobs/:id/events  /api/config     │
└───────────────▲──────────────────────────────▲──────────────────┘
                │                              │
        ┌───────┴────────┐            ┌────────┴─────────┐
        │ JobStore       │            │ Orchestrator     │
        │ JSON on disk   │◄──────────►│ phase state machine
        └────────────────┘            └────────┬─────────┘
                                               │ AgentTask
                          ┌────────────────────┼────────────────────┐
                          │                    │                    │
                    planner role         builder role        reviewer role(s)
                          │                    │                    │
                    ┌─────▼─────┐        ┌─────▼─────┐        ┌─────▼─────┐
                    │  backend  │        │  backend  │        │  backend  │
                    │ opencode  │        │ opencode  │        │ command   │
                    │ command   │        │ mock      │        │ mock      │
                    └───────────┘        └───────────┘        └───────────┘
                                               │
                                        shared workspace
```

### Modules

| Path | Responsibility |
| --- | --- |
| `src/types.ts` | Shared domain types and constants. |
| `src/config.ts` | Config discovery, defaults, validation, safe path resolution. |
| `src/store.ts` | Durable job records and append-only event logs. |
| `src/agents/*` | Backend adapters that turn a prompt into text/tool events. |
| `src/orchestrator.ts` | Phase machine, agent turns, parallel reviewers, cancellation. |
| `src/prompts.ts` | Pure prompt builders so they can be tested and audited. |
| `src/review.ts` | Structured verdict parser and multi-reviewer consolidation. |
| `src/workspace.ts` | Bounded git status/diff snapshots for prompts and events. |
| `src/process.ts` | Shell-free child process runner with timeout and abort. |
| `src/server.ts` | HTTP API, SSE, static dashboard. |
| `src/cli.ts` | `serve`, `run`, `demo`, `list`, `show`. |
| `public/*` | Dependency-free dashboard. |

## 4. Job lifecycle

```text
queued ──► planning ──► building ──► reviewing ──► approved
                                      │  ▲
                                      │  └── revising ──► building
                                      └──► failed / cancelled
```

1. **queued** — job persisted, waiting for a worker slot.
2. **planning** — planner inspects the workspace and returns a plan.
3. **building** — builder receives the goal, plan, prior review feedback, and transcript; it edits the workspace and runs checks.
4. **reviewing** — one or more reviewers inspect the goal, plan, `git status`, `git diff`, and transcript. Each returns a structured verdict.
5. **revising** — if any reviewer requests changes and the revision budget remains, the builder gets consolidated feedback and returns to building.
6. **approved** — every reviewer approved.
7. **failed** — backend error, timeout, invalid workspace, or review budget exhausted without approval.
8. **cancelled** — user aborted the job; the active child process is killed.

`maxReviewRounds` counts review cycles, not individual reviewer calls. With `maxReviewRounds: 2`, the flow is build → review → (if needed) build → review, where the final review must approve.

### Concurrency

- Jobs run through a small in-process queue (`JOB_CONCURRENCY`, default 1) because multiple writers in one workspace would corrupt reviews.
- Reviewers within a round run concurrently. They are read-only and each gets its own backend process.
- Every job has an `AbortController`. Cancellation kills the current process group and prevents the next phase.

## 5. Agent roles and protocol

Each role gets a purpose-built prompt containing:

- the job goal and the agreed plan (when available);
- the workspace path and a warning that it is shared;
- a compact transcript of prior turns;
- current `git status` and a bounded diff;
- strict output instructions.

### Planner

Input: goal + repository summary. Output: a numbered implementation plan, files likely to change, verification commands, and risks. It must not edit files.

### Builder

Input: goal + plan + consolidated review issues + transcript. Output: changes in the workspace plus a short summary of what was done and how it was verified. It is the only role allowed to write.

### Reviewer

Input: goal + plan + diff + transcript. Output must end with a machine-readable verdict block:

```text
<review>
{"decision":"approve","summary":"...","issues":[]}
</review>
```

or

```text
<review>
{"decision":"revise","summary":"...","issues":["...","..."]}
</review>
```

The parser accepts the last `<review>...</review>` block, tolerates whitespace and markdown fences, and falls back to a keyword heuristic (`REVISE` / `REQUEST CHANGES` / `BLOCK`) only when structured output is absent. Malformed output is recorded and treated as a revise request, never as silent approval.

### Backend adapters

An adapter receives:

```ts
{
  role: "planner" | "builder" | "reviewer",
  round: number,
  goal: string,
  prompt: string,
  workspace: string,
  config: RoleConfig,
  signal: AbortSignal,
  timeoutMs: number,
  maxOutputChars: number,
  onEvent: (event: AgentStreamEvent) => void
}
```

and returns `{ text, exitCode, durationMs, aborted, timedOut, stderr? }`.

Built-ins:

- **opencode** — spawns `opencode run --format json --auto`, parses JSONL text/tool parts, supports `agent` and `model`.
- **command** — spawns an arbitrary executable with an args array, prompt via stdin or an `{prompt}` placeholder; no shell.
- **mock** — deterministic planner/builder/reviewer for tests and offline demos.

New vendors should be added as adapters, not conditionals in the orchestrator.

## 6. Event model

Events are append-only, monotonically sequenced per job, and persisted as `events.jsonl`.

| Type | Payload |
| --- | --- |
| `job.created` | goal, workspace, config snapshot |
| `job.phase` | from, to |
| `job.plan` | planner output |
| `agent.started` | role, backend, label, round |
| `agent.output` | role, streamed text chunk |
| `agent.tool` | role, tool name, title/status |
| `agent.log` | role, stream, message |
| `agent.finished` | role, ok, exit code, duration |
| `review.verdict` | role, decision, summary, issues |
| `job.diff` | bounded `git status` + `git diff --stat` |
| `job.completed` | status, summary, rounds used |
| `job.failed` | error message, phase |
| `job.cancelled` | reason |

SSE replays events after `Last-Event-ID` so a reconnecting dashboard does not lose the transcript. Event text is capped before persistence to keep disk usage bounded; full agent output up to a configurable limit is retained in the event.

## 7. HTTP API

All JSON APIs are local-only by default and enforce a 1 MiB request body limit.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Liveness/version. |
| `GET` | `/api/config` | Sanitized effective config and available backends. |
| `GET` | `/api/jobs` | Job summaries, newest first. |
| `POST` | `/api/jobs` | Create and enqueue a job. |
| `GET` | `/api/jobs/:id` | Full job record. |
| `GET` | `/api/jobs/:id/events` | SSE stream with replay. |
| `POST` | `/api/jobs/:id/cancel` | Abort an active job. |
| `GET` | `/` | Dashboard. |

Create request:

```json
{
  "goal": "Add a health endpoint with a test",
  "workspace": "/absolute/or/relative/path",
  "maxReviewRounds": 2,
  "roles": {
    "planner": { "backend": "opencode", "agent": "plan" },
    "builder": { "backend": "opencode", "agent": "build" },
    "reviewers": [{ "backend": "opencode", "agent": "plan" }]
  }
}
```

Role overrides are optional and validated against the backend registry.

## 8. Persistence layout

```text
<dataDir>/
  jobs/
    <job-id>/
      job.json        # record, status, config snapshot, result
      events.jsonl    # append-only event stream
  index.json          # optional fast listing cache, rebuilt on demand
```

Default `dataDir`:

1. `--data-dir` CLI flag / `T3LITE_DATA_DIR`;
2. `dataDir` in config;
3. `~/.local/share/t3-lite` (`XDG_DATA_HOME` aware).

`.t3lite/` is gitignored when the user opts into a project-local data directory.

## 9. Security and safety

- Server binds to `127.0.0.1` unless explicitly configured otherwise; there is no authentication, so exposing it is unsupported.
- Workspace paths are resolved with `realpath` and must be inside one of `workspaceRoots` (after resolving those too). Symlink escapes are rejected.
- Agent processes use `spawn` with an argv array and `shell: false`. Prompts are never interpolated into shell strings.
- The command backend requires an explicit executable; there is no shell evaluation.
- Timeouts default to 15 minutes per turn and are enforced with `AbortController` plus `SIGTERM`, escalating to `SIGKILL`.
- Request bodies, event text, and diffs are size-capped. The diff sent to agents is bounded (default 40k characters).
- Job records store a config snapshot but never environment variables or credentials.
- The app refuses to start if `host` is non-loopback without `--unsafe-public`.

## 10. Testing

- Unit: config validation, workspace jail, review parser, and process limits.
- Integration: mock-backed orchestrator end to end (plan → build → revise → approve), budget exhaustion, and cancellation.
- HTTP: create/list/get/cancel, SSE transcript to completion, workspace-jail rejection, and error status codes against an ephemeral server.
- Demo: `npm run demo` uses the mock backend and a throwaway git repo.
- CI: GitHub Actions runs typecheck, tests, and the demo on Node 24.

## 11. Implementation phases

1. **Design** — this document, README, license.
2. **Scaffold** — package scripts, TypeScript config, gitignore, config example.
3. **Engine** — types, config, store, adapters, prompts, orchestrator, tests.
4. **Surface** — HTTP API, SSE, dashboard, CLI.
5. **Hardening** — end-to-end demo, docs, test pass, release notes.

## 12. Future work

- Parallel independent worktrees per builder for competing implementations.
- A human approval gate before merging.
- Session resume after process restart.
- MCP-based tool sharing instead of CLI subprocesses.
- Per-agent cost/token accounting and budgets.
- A `t3-lite review <pr>` mode for reviewing existing diffs.
