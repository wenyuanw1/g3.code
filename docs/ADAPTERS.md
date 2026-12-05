# Writing agent adapters

`t3-lite` keeps vendor details behind a tiny adapter boundary. The orchestrator knows roles, prompts, and review verdicts. It does not know how Claude Code, Codex, Cursor, or OpenCode are invoked.

## The interface

An adapter implements `AgentBackend` from `src/types.ts`:

```ts
interface AgentBackend {
  name: BackendName;
  run(input: AgentRunInput): Promise<AgentRunResult>;
}

interface AgentRunInput {
  role: "planner" | "builder" | "reviewer";
  round: number;
  goal: string;
  prompt: string;
  workspace: string;
  config: RoleConfig;
  signal: AbortSignal;
  timeoutMs: number;
  maxOutputChars: number;
  onEvent: (event: AgentStreamEvent) => void;
}
```

`run()` must:

- execute the agent in `workspace`;
- respect `signal` (abort) and `timeoutMs`;
- return the agent's final text in `text`;
- report streaming output with `onEvent({ type: "output", data: { text } })`;
- report tool calls with `onEvent({ type: "tool", ... })` when the CLI exposes them;
- return `aborted` / `timedOut` accurately so the orchestrator can classify the failure.

Do not use a shell. Use `spawn` with an argv array, as `src/process.ts` does.

## Built-in backends

### `opencode`

Runs:

```text
opencode run --format json --auto [--agent <agent>] [--model <model>] <prompt>
```

It parses the JSONL event stream for text and tool events. Example role:

```json
{
  "backend": "opencode",
  "agent": "plan",
  "model": "provider/model"
}
```

Use `plan` for planners/reviewers (read-only) and `build` for the builder. Use separate models if you want genuinely different reviewers.

### `mock`

A deterministic backend for tests and offline demos. It writes `t3lite-demo.md`, asks for one revision, then approves. Adapter options:

- `delayMs` — simulate a slow agent.
- `approveAfterRound` — default `2`, so the revise loop is exercised.
- `file` — output file relative to the workspace.

### `command`

Wraps any executable. The prompt is sent through stdin by default, or appended to argv in `arg` mode.

Claude Code (print mode):

```json
{
  "backend": "command",
  "command": "claude",
  "args": ["-p"],
  "prompt": "arg"
}
```

Codex CLI:

```json
{
  "backend": "command",
  "command": "codex",
  "args": ["exec"],
  "prompt": "arg"
}
```

A local wrapper script:

```json
{
  "backend": "command",
  "command": "/absolute/path/to/my-agent",
  "args": ["--role", "builder", "--prompt", "{prompt}"],
  "prompt": "arg",
  "timeoutMs": 900000
}
```

`args` is always an array and is never evaluated by a shell. `{prompt}` is replaced literally, so `$` and quotes in the prompt are safe. If no `{prompt}` placeholder exists in `arg` mode, the prompt is appended as the last argument.

## Role config reference

| Field | Applies to | Meaning |
| --- | --- | --- |
| `backend` | all | `opencode`, `command`, or `mock`. |
| `agent` | opencode | Agent name passed to `--agent`. |
| `model` | opencode | Model passed to `--model`. |
| `command` | command | Executable name or absolute path. |
| `args` | command | Argv array. |
| `prompt` | command | `stdin` (default) or `arg`. |
| `timeoutMs` | all | Per-turn timeout; falls back to `agent.timeoutMs`. |
| `label` | all | Display name in events and the dashboard. |
| `options` | mock | Adapter-specific switches. |

Per-job overrides are accepted by the HTTP API and the demo UI. Validation happens before a job is created.

## Review contract

Reviewers must end their output with exactly one block:

```text
<review>
{"decision":"approve","summary":"...","issues":[]}
</review>
```

or

```text
<review>
{"decision":"revise","summary":"...","issues":["specific issue"]}
</review>
```

The parser accepts fenced JSON, tolerates prose before the block, and treats a missing/malformed block as **revise** — never as an accidental approval. If you write a new adapter for a reviewer, preserve the reviewer's text verbatim; do not rewrite the verdict.

## Adding a new backend

1. Add the backend name to `BACKENDS` in `src/types.ts`.
2. Create `src/agents/<name>.ts` exporting an `AgentBackend`.
3. Register it in `src/agents/index.ts`.
4. Allow it in config validation if it needs vendor-specific fields.
5. Add an orchestrator test using the mock or a fake executable.

Prefer adapters over conditionals in the orchestrator. The core loop should stay vendor-neutral.

## Safety notes

Adapters run real tools with local file and process access. They are not sandboxed. Keep the server on localhost, use a disposable worktree for untrusted work, and review the agent's diff before merging. The orchestrator already:

- resolves and jails workspaces;
- uses `spawn` without a shell;
- enforces timeouts and kills process groups on cancellation;
- bounds captured output and the diff sent to agents;
- excludes the configured data directory from workspace snapshots.
