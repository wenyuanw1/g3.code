# Changelog

## 0.1.0

Initial working release of `t3-lite`, a lite multi-agent coding control plane.

### Orchestration

- Planner → builder → parallel reviewers → builder revision loop.
- Structured `<review>` verdicts, with malformed output treated as a revision request.
- Configurable review budget, job queue, per-job cancellation, and process-group aborts.
- Shell-free process runner with timeouts, output caps, and bounded git diffs.
- Git workspace jail with symlink-safe path resolution.

### Agents

- `opencode` backend using `opencode run --format json --auto` with agent/model selection.
- `command` backend for any CLI agent, prompt via stdin or an `{prompt}` argument placeholder.
- Deterministic `mock` backend for offline demos and tests.

### Surfaces

- Local HTTP API for jobs, config, health, SSE transcripts, and cancellation.
- Dependency-free live dashboard with phases, agent turns, tool calls, reviews, and diffs.
- CLI: `serve`, `run`, `demo`, `list`, `show`, plus `--json` output.
- Durable JSON job records and append-only per-job event logs.

### Safety

- Loopback-only server by default; non-loopback binds require `--unsafe-public`.
- 1 MiB request body limit, CSP and security headers, size-capped event text.
- Workspaces must resolve inside configured `workspaceRoots`.
- Job records never store credentials or environment variables.

### Quality

- 19 tests covering config, workspace jail, orchestration, cancellation, process limits, review parsing, and HTTP/SSE behavior.
- End-to-end mock demo and GitHub Actions CI.
