# t3-lite

A lite, local-first **multi-agent coding orchestrator** inspired by T3 Code.

Give it one job. It coordinates multiple coding agents — a planner, a builder, and one or more reviewers — until the work is implemented, reviewed, and approved. Agents talk to each other through a shared transcript and a shared workspace, not through hidden prompts.

> Status: early implementation. The design is in [`docs/DESIGN.md`](docs/DESIGN.md).

## Why

T3 Code is a control plane for the coding agents already on your machine. `t3-lite` keeps that idea, strips it to a single Node process, and makes the multi-agent loop explicit and hackable:

- **One job, many agents.** Planner, builder, and reviewers each get their own backend, model, and role prompt.
- **Real interaction.** Every agent sees the job goal, the current plan, the review feedback, and the git diff.
- **Any CLI agent.** OpenCode works out of the box. Claude Code, Codex, Cursor, or your own script can be wired in with a command adapter.
- **Local-first.** No database, no cloud, no runtime dependencies. Jobs and transcripts are plain JSON on disk.
- **Observable.** A live SSE dashboard shows each phase, agent turn, tool call, review verdict, and diff.

## Quick start

```bash
# Node 24+ is required (native TypeScript type stripping)
git clone https://github.com/wenyuanw1/g3.code
cd g3.code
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

See the [design document](docs/DESIGN.md) for the event model, agent protocol, API, and security boundaries.

## Commands

| Command | Description |
| --- | --- |
| `npm run serve` | Start the local dashboard and API. |
| `npm run job -- "<goal>" --workspace <path>` | Run a job and stream its events to the terminal. |
| `npm run demo` | Run an end-to-end job with the deterministic mock agent. |
| `npm test` | Run the test suite with Node's built-in test runner. |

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

## Security

`t3-lite` runs coding agents that can read and edit files and execute commands in the selected workspace. It is a local developer tool, not a sandbox and not a multi-user service. The server binds to `127.0.0.1` by default, validates workspace paths against `workspaceRoots`, never uses a shell for agent commands, and refuses to run outside an allowlisted root. Review the code before pointing it at sensitive repositories.

## License

MIT
