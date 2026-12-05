# t3-lite

A lite, local-first **multi-agent coding orchestrator** inspired by T3 Code.

Give it one job. It coordinates multiple coding agents — a planner, a builder, and one or more reviewers — until the work is implemented, reviewed, and approved. Agents talk to each other through a shared transcript and a shared workspace, not through hidden prompts.

> Status: working local implementation. Design: [`docs/DESIGN.md`](docs/DESIGN.md). Adapters: [`docs/ADAPTERS.md`](docs/ADAPTERS.md).

## Why

T3 Code is a control plane for the coding agents already on your machine. `t3-lite` keeps that idea, strips it to a single Node process, and makes the multi-agent loop explicit and hackable:

- **One job, many agents.** Planner, builder, and reviewers each get their own backend, model, and role prompt.
- **Real interaction.** Every agent sees the job goal, the current plan, review feedback, and the git diff.
- **Any CLI agent.** OpenCode works out of the box. Claude Code, Codex, Cursor, or your own script can be wired in with the command adapter.
- **Local-first.** No database, no cloud, no runtime dependencies. Jobs and transcripts are plain JSON on disk.
- **Observable.** A live SSE dashboard shows each phase, agent turn, tool call, review verdict, and diff.

## Quick start

```bash
# Node 22.18+ is required (native TypeScript type stripping)
git clone https://github.com/wenyuanw1/g3.code
cd g3.code
npm install
npm run demo
npm run serve
# open http://127.0.0.1:4317
```

Or run a job from the CLI:

```bash
npm run job -- "Add a health endpoint with a test" --workspace /path/to/repo
```

The default configuration uses OpenCode when it is installed and falls back to a deterministic mock backend for demos.

## How the loop works

```text
goal
  │
  ├─ planner ──────────────► plan
  │
  ├─ builder ──────────────► code changes in the workspace
  │
  ├─ reviewers (parallel) ─► approve / revise + issues
  │        │
  │        └─ revise ──────► builder fixes issues ──┐
  │                                                 │
  └─ approved ◄─────────────────────────────────────┘
```

The planner and reviewers are instructed to be read-only. The builder is the only writer, and builder turns are serialized. With `maxReviewRounds: 2` the flow is build → review → (if needed) build → review; the final review must approve.

See the [design document](docs/DESIGN.md) for the event model, agent protocol, API, and security boundaries.

## Commands

| Command | Description |
| --- | --- |
| `npm run serve` | Start the local dashboard and API. |
| `npm run job -- "<goal>" --workspace <path>` | Run a job and stream its events to the terminal. |
| `npm run demo` | Run an end-to-end job with the deterministic mock agent. |
| `npm run list` | List persisted jobs. |
| `npm run show -- <job-id> [--events]` | Show a job, optionally with its full event log. |
| `npm test` | Run the test suite with Node's built-in test runner. |
| `npm run typecheck` | Type-check without emitting. |

Useful flags:

| Flag | Applies to | Meaning |
| --- | --- | --- |
| `--config <path>` | all | Config file (default: `./t3lite.config.json`). |
| `--data-dir <path>` | all | Job storage (default: `~/.local/share/t3-lite`). |
| `--workspace <path>` | `job` | Workspace to edit; must be inside `workspaceRoots`. |
| `--rounds <1-10>` | `job` | Maximum review cycles. |
| `--mock` | `job` | Use deterministic mock agents. |
| `--keep` | `demo` | Keep the throwaway demo repo. |
| `--json` | `job`, `list`, `show` | Machine-readable output. |
| `--host <host>` / `--port <port>` | `serve` | Bind address; defaults to `127.0.0.1:4317`. |
| `--unsafe-public` | `serve` | Allow an unauthenticated non-loopback bind. |

## Dashboard and API

`npm run serve` starts a dependency-free dashboard at `/` and a JSON/SSE API:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Liveness, version, active/queued jobs. |
| `GET` | `/api/config` | Sanitized config and backend availability. |
| `GET` | `/api/jobs` | Job summaries, newest first. |
| `POST` | `/api/jobs` | Create and enqueue a job. |
| `GET` | `/api/jobs/:id` | Full job record. |
| `GET` | `/api/jobs/:id/events` | SSE transcript with replay. |
| `POST` | `/api/jobs/:id/cancel` | Cancel a running or queued job. |

Create request:

```json
{
  "goal": "Add a health endpoint with a test",
  "workspace": ".",
  "maxReviewRounds": 2,
  "roles": {
    "planner": { "backend": "opencode", "agent": "plan" },
    "builder": { "backend": "opencode", "agent": "build" },
    "reviewers": [{ "backend": "opencode", "agent": "plan" }]
  }
}
```

`workspace` is resolved relative to the server's working directory and must stay inside `workspaceRoots`. `roles` is optional; omitted fields fall back to the config.

## Configuration

Create `t3lite.config.json` in the directory where you start the app:

```json
{
  "dataDir": ".t3lite",
  "workspaceRoots": ["."],
  "maxReviewRounds": 2,
  "roles": {
    "planner": { "backend": "opencode", "agent": "plan" },
    "builder": { "backend": "opencode", "agent": "build" },
    "reviewers": [{ "backend": "opencode", "agent": "plan" }]
  }
}
```

Any role can use a generic command backend:

```json
{
  "backend": "command",
  "command": "claude",
  "args": ["-p"],
  "prompt": "stdin",
  "timeoutMs": 900000
}
```

See [`docs/ADAPTERS.md`](docs/ADAPTERS.md) for adapter authoring, prompt/verdict contracts, and examples for Claude Code and Codex.

## Security

`t3-lite` runs coding agents that can read and edit files and execute commands in the selected workspace. It is a local developer tool, not a sandbox and not a multi-user service. The server binds to `127.0.0.1` by default, validates workspace paths against `workspaceRoots`, never uses a shell for agent commands, and refuses to bind beyond localhost without `--unsafe-public`. Review the code before pointing it at sensitive repositories.

## License

MIT
