#!/usr/bin/env node
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { loadConfig, resolveWorkspace } from "./config.ts";
import { Orchestrator } from "./orchestrator.ts";
import { startServer } from "./server.ts";
import { JobStore } from "./store.ts";
import type { AppConfig, JobEvent, JobRecord, WorkflowConfig } from "./types.ts";
import { ValidationError } from "./util.ts";
import { VERSION } from "./version.ts";

const execFileAsync = promisify(execFile);

interface Runtime {
  config: AppConfig;
  store: JobStore;
  orchestrator: Orchestrator;
}

interface ParsedFlags {
  values: Map<string, string>;
  bools: Set<string>;
  positionals: string[];
}

const VALUE_FLAGS = new Set([
  "config",
  "data-dir",
  "workspace",
  "rounds",
  "port",
  "host",
]);

const BOOL_FLAGS = new Set(["mock", "json", "keep", "events", "unsafe-public", "help"]);

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] === "--version" || argv[0] === "-v") {
    console.log(`t3-lite ${VERSION}`);
    return 0;
  }
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "help";
  const rest = command === "help" ? argv.slice(argv[0] === "help" ? 1 : 0) : argv.slice(1);
  const flags = parseFlags(rest);

  if (flags.bools.has("help")) {
    usage();
    return 0;
  }

  switch (command) {
    case "help":
      usage();
      return 0;
    case "version":
      console.log(`t3-lite ${VERSION}`);
      return 0;
    case "serve":
      return serve(flags);
    case "run":
      return run(flags);
    case "demo":
      return demo(flags);
    case "list":
      return list(flags);
    case "show":
      return show(flags);
    default:
      usage();
      throw new ValidationError(`Unknown command: ${command}`);
  }
}

async function serve(flags: ParsedFlags): Promise<number> {
  const port = flags.values.has("port") ? parseInteger(flags.values.get("port"), "port", 0, 65535) : undefined;
  const runtime = await createRuntime(flags, { host: flags.values.get("host"), port });
  const running = await startServer(runtime);
  console.log(`t3-lite ${VERSION}`);
  console.log(`  dashboard: ${running.url}`);
  console.log(`  data:      ${runtime.config.dataDir}`);
  console.log(`  config:    ${runtime.config.configPath ?? "(defaults)"}`);
  console.log(`  backends:  ${runtime.config.roles.builder.backend} builder, ${runtime.config.roles.reviewers.length} reviewer(s)`);
  console.log("  press Ctrl+C to stop");

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    console.log(`\n[t3-lite] ${signal}: cancelling active jobs…`);
    await runtime.orchestrator.cancelAll();
    await Promise.race([
      runtime.orchestrator.waitForIdle(),
      new Promise((resolve) => setTimeout(resolve, 5_000)),
    ]);
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await new Promise<void>(() => {});
  return 0;
}

async function run(flags: ParsedFlags): Promise<number> {
  const goal = flags.positionals.join(" ").trim();
  if (!goal) throw new ValidationError('Usage: t3-lite run "<goal>" --workspace <path>');

  const runtime = await createRuntime(flags);
  const workspace = await resolveWorkspace(runtime.config, flags.values.get("workspace") ?? ".");
  const maxReviewRounds = flags.values.has("rounds")
    ? parseInteger(flags.values.get("rounds"), "rounds", 1, 10)
    : runtime.config.maxReviewRounds;
  const workflow = flags.bools.has("mock") ? mockWorkflow() : runtime.config.roles;
  const final = await runJob(runtime, {
    goal,
    workspace,
    workflow,
    maxReviewRounds,
    json: flags.bools.has("json"),
  });
  return final.status === "approved" ? 0 : 1;
}

async function demo(flags: ParsedFlags): Promise<number> {
  const keep = flags.bools.has("keep");
  const workspace = await mkdtemp(path.join(os.tmpdir(), "t3lite-demo-"));
  await execFileAsync("git", ["init", "-q"], { cwd: workspace });
  await writeFile(path.join(workspace, ".git", "info", "exclude"), ".data/\n", "utf8");

  const runtime = await createRuntime(flags, {
    cwd: workspace,
    dataDir: path.join(workspace, ".data"),
    port: 0,
  });

  console.log("t3-lite demo");
  console.log(`  workspace: ${workspace}`);
  console.log("  backend:   deterministic mock agents (no model calls)");
  console.log("  loop:      plan -> build -> review -> revise -> approve\n");

  const final = await runJob(runtime, {
    goal: "Prove the multi-agent loop can plan, build, review, revise, and approve.",
    workspace,
    workflow: mockWorkflow(),
    maxReviewRounds: 2,
    json: false,
  });

  if (keep) {
    console.log(`\nDemo workspace kept at ${workspace}`);
  } else {
    await rm(workspace, { recursive: true, force: true });
  }
  return final.status === "approved" ? 0 : 1;
}

async function list(flags: ParsedFlags): Promise<number> {
  const runtime = await createRuntime(flags);
  const jobs = await runtime.store.listJobs();
  if (flags.bools.has("json")) {
    console.log(JSON.stringify(jobs, null, 2));
    return 0;
  }
  if (jobs.length === 0) {
    console.log(`No jobs yet. Data dir: ${runtime.config.dataDir}`);
    return 0;
  }
  console.log(`Jobs in ${runtime.config.dataDir}\n`);
  for (const job of jobs) {
    const status = job.status.padEnd(10);
    const goal = job.goal.replace(/\s+/g, " ").slice(0, 72);
    console.log(`  ${job.id}  ${status}  ${goal}`);
  }
  return 0;
}

async function show(flags: ParsedFlags): Promise<number> {
  const id = flags.positionals[0];
  if (!id) throw new ValidationError("Usage: t3-lite show <job-id>");
  const runtime = await createRuntime(flags);
  const job = await runtime.store.findJob(id);

  if (flags.bools.has("json")) {
    console.log(JSON.stringify(job, null, 2));
    return 0;
  }

  printJob(job);
  if (flags.bools.has("events")) {
    console.log("\nEvents:");
    for (const event of await runtime.store.readEvents(job.id)) printEvent(event);
  }
  return 0;
}

interface RunJobOptions {
  goal: string;
  workspace: string;
  workflow: WorkflowConfig;
  maxReviewRounds: number;
  json: boolean;
}

async function runJob(runtime: Runtime, options: RunJobOptions): Promise<JobRecord> {
  const job = await runtime.store.createJob({
    goal: options.goal,
    workspace: options.workspace,
    roles: options.workflow,
    maxReviewRounds: options.maxReviewRounds,
  });

  if (!options.json) {
    console.log(`Job ${job.id}`);
    console.log(`  goal:      ${job.goal}`);
    console.log(`  workspace: ${job.workspace}`);
    console.log(`  rounds:    ${job.maxReviewRounds}`);
    console.log("  watching…\n");
  }

  const unsubscribe = runtime.orchestrator.onEvent(job.id, (event) => {
    if (!options.json) printEvent(event);
  });

  const onSigint = () => {
    if (!options.json) console.log("\n[cancel] cancelling job…");
    runtime.orchestrator.cancel(job.id);
  };
  process.on("SIGINT", onSigint);

  try {
    const final = await runtime.orchestrator.enqueue(job);
    if (options.json) {
      console.log(JSON.stringify(final, null, 2));
    } else {
      printFinal(final);
    }
    return final;
  } finally {
    process.off("SIGINT", onSigint);
    unsubscribe();
  }
}

function printEvent(event: JobEvent): void {
  switch (event.type) {
    case "job.phase":
      console.log(`\n── ${String(event.data.from)} → ${String(event.data.to)} ──`);
      break;
    case "job.plan":
      if (typeof event.data.plan === "string") {
        console.log(`\n[plan]\n${event.data.plan}\n`);
      }
      break;
    case "job.diff":
      console.log("[diff]");
      if (event.data.diffStat) console.log(String(event.data.diffStat).trimEnd());
      if (event.data.status) console.log(String(event.data.status).trimEnd());
      break;
    case "agent.started":
      console.log(
        `\n[${event.role ?? "agent"}] ${String(event.data.label ?? "")} via ${String(event.data.backend ?? "")}${event.data.agent ? ` (${String(event.data.agent)})` : ""} · round ${event.round ?? 0}`,
      );
      break;
    case "agent.output":
      if (typeof event.data.text === "string") process.stdout.write(event.data.text);
      break;
    case "agent.tool":
      console.log(
        `  · tool ${String(event.data.tool ?? "unknown")} ${String(event.data.status ?? "")}${event.data.title ? `: ${String(event.data.title)}` : ""}`,
      );
      break;
    case "agent.log":
      console.log(`  · log ${String(event.data.stream ?? "")}: ${String(event.data.text ?? "")}`);
      break;
    case "agent.finished":
      console.log(
        `\n[${event.role ?? "agent"}] ${event.data.ok ? "finished" : "failed"} in ${String(event.data.durationMs ?? "?")}ms`,
      );
      break;
    case "review.verdict": {
      const decision = String(event.data.decision ?? "unknown");
      console.log(`\n[review:${String(event.data.label ?? "")}] ${decision.toUpperCase()} — ${String(event.data.summary ?? "")}`);
      if (Array.isArray(event.data.issues)) {
        for (const issue of event.data.issues) console.log(`  - ${String(issue)}`);
      }
      break;
    }
    case "job.completed":
      console.log(`\n[completed] ${String(event.data.summary ?? "approved")}`);
      break;
    case "job.failed":
      console.log(`\n[failed] ${String(event.data.error ?? "unknown error")}`);
      break;
    case "job.cancelled":
      console.log(`\n[cancelled] ${String(event.data.reason ?? "cancelled")}`);
      break;
    default:
      break;
  }
}

function printFinal(job: JobRecord): void {
  console.log("\n" + "─".repeat(60));
  printJob(job);
}

function printJob(job: JobRecord): void {
  console.log(`Job:       ${job.id}`);
  console.log(`Status:    ${job.status}`);
  console.log(`Goal:      ${job.goal}`);
  console.log(`Workspace: ${job.workspace}`);
  console.log(`Rounds:    ${job.rounds}/${job.maxReviewRounds}`);
  if (job.error) console.log(`Error:     ${job.error}`);
  if (job.result?.summary) console.log(`Summary:   ${job.result.summary}`);
  if (job.plan) {
    console.log("\nPlan:");
    console.log(job.plan);
  }
  if (job.result?.reviews.length) {
    console.log("\nReviews:");
    for (const review of job.result.reviews) {
      console.log(`  [${review.label ?? review.role ?? "reviewer"}] ${review.decision}: ${review.summary}`);
      for (const issue of review.issues) console.log(`    - ${issue}`);
    }
  }
}

async function createRuntime(
  flags: ParsedFlags,
  overrides: { cwd?: string; dataDir?: string; host?: string; port?: number } = {},
): Promise<Runtime> {
  const config = await loadConfig({
    cwd: overrides.cwd ?? process.cwd(),
    configPath: flags.values.get("config"),
    dataDir: overrides.dataDir ?? flags.values.get("data-dir"),
    host: overrides.host,
    port: overrides.port,
    unsafePublic: flags.bools.has("unsafe-public"),
  });
  const store = new JobStore(config.dataDir, { maxEventChars: config.agent.maxOutputChars });
  await store.init();
  const orchestrator = new Orchestrator(store, config);
  return { config, store, orchestrator };
}

function parseFlags(args: string[]): ParsedFlags {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  const positionals: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "-h") {
      bools.add("help");
      continue;
    }
    if (!argument.startsWith("--")) {
      positionals.push(argument);
      continue;
    }
    const withoutPrefix = argument.slice(2);
    const equals = withoutPrefix.indexOf("=");
    const name = equals === -1 ? withoutPrefix : withoutPrefix.slice(0, equals);
    const inlineValue = equals === -1 ? undefined : withoutPrefix.slice(equals + 1);

    if (VALUE_FLAGS.has(name)) {
      const value = inlineValue ?? args[index + 1];
      if (value === undefined || (inlineValue === undefined && value.startsWith("--"))) {
        throw new ValidationError(`--${name} requires a value`);
      }
      if (inlineValue === undefined) index += 1;
      values.set(name, value);
    } else if (BOOL_FLAGS.has(name)) {
      if (inlineValue !== undefined) throw new ValidationError(`--${name} does not take a value`);
      bools.add(name);
    } else {
      throw new ValidationError(`Unknown flag: --${name}`);
    }
  }

  return { values, bools, positionals };
}

function parseInteger(
  value: string | undefined,
  name: string,
  min: number,
  max: number,
): number {
  if (value === undefined) throw new ValidationError(`--${name} requires a value`);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new ValidationError(`--${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function mockWorkflow(): WorkflowConfig {
  return {
    planner: { backend: "mock", label: "mock-planner" },
    builder: { backend: "mock", label: "mock-builder" },
    reviewers: [
      {
        backend: "mock",
        label: "mock-reviewer",
        options: { approveAfterRound: 2 },
      },
    ],
  };
}

function usage(): void {
  console.log(`t3-lite ${VERSION} — a lite multi-agent coding orchestrator

Usage:
  t3-lite serve [--host 127.0.0.1] [--port 4317] [--config path] [--data-dir path]
  t3-lite run "<goal>" [--workspace path] [--rounds 2] [--mock] [--json]
  t3-lite demo [--keep]
  t3-lite list [--json]
  t3-lite show <job-id> [--events] [--json]

Options:
  --config <path>        Config file (default: ./t3lite.config.json)
  --data-dir <path>      Job storage (default: ~/.local/share/t3-lite)
  --unsafe-public        Allow binding the unauthenticated server beyond localhost
  --mock                 Use deterministic mock agents
  --json                 Print machine-readable output

The default agent is OpenCode when installed. See docs/DESIGN.md for the protocol.`);
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
