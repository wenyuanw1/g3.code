import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, rm, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { loadConfig } from "../src/config.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { JobStore } from "../src/store.ts";
import type { RoleConfig, WorkflowConfig } from "../src/types.ts";

const execFileAsync = promisify(execFile);

function roles(roundsBeforeApproval: number, delayMs = 0): WorkflowConfig {
  const reviewer: RoleConfig = {
    backend: "mock",
    label: "mock-reviewer",
    options: { approveAfterRound: roundsBeforeApproval, delayMs },
  };
  return {
    planner: { backend: "mock", label: "mock-planner" },
    builder: { backend: "mock", label: "mock-builder", options: { delayMs } },
    reviewers: [reviewer],
  };
}

async function setup(t: TestContext, maxReviewRounds: number, workflow = roles(2)) {
  const root = await mkdtemp(path.join(os.tmpdir(), "t3lite-job-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await execFileAsync("git", ["init", "-q"], { cwd: root });
  const config = await loadConfig({
    cwd: root,
    dataDir: path.join(root, ".data"),
    port: 0,
  });
  const store = new JobStore(config.dataDir);
  await store.init();
  const job = await store.createJob({
    goal: "Create a demo file that proves the loop works",
    workspace: root,
    roles: workflow,
    maxReviewRounds,
  });
  const orchestrator = new Orchestrator(store, config);
  return { root, config, store, job, orchestrator };
}

test("mock workflow plans, builds, revises, and approves", async (t) => {
  const { root, store, job, orchestrator } = await setup(t, 2, roles(2));
  const final = await orchestrator.enqueue(job);

  assert.equal(final.status, "approved");
  assert.equal(final.rounds, 2);
  assert.ok(final.plan?.includes("Plan for"));
  assert.equal(final.result?.reviews.length, 2);
  assert.equal(final.result?.reviews[0].decision, "revise");
  assert.equal(final.result?.reviews[1].decision, "approve");

  const content = await readFile(path.join(root, "t3lite-demo.md"), "utf8");
  assert.match(content, /Round: 2/);

  const events = await store.readEvents(job.id);
  const types = events.map((event) => event.type);
  assert.equal(types[0], "job.created");
  assert.ok(types.includes("job.diff"));
  assert.equal(types.filter((type) => type === "review.verdict").length, 2);
  assert.equal(types.at(-1), "job.completed");
  assert.ok(events.some((event) => event.type === "job.phase" && event.data.to === "revising"));
});

test("review budget exhaustion fails the job with feedback", async (t) => {
  const { job, orchestrator } = await setup(t, 1, roles(2));
  const final = await orchestrator.enqueue(job);

  assert.equal(final.status, "failed");
  assert.match(final.error ?? "", /Review budget exhausted/);
  assert.equal(final.result?.rounds, 1);
  assert.equal(final.result?.reviews[0].decision, "revise");
});

test("cancelling a running job aborts the active agent", async (t) => {
  const { job, orchestrator, store } = await setup(t, 2, roles(2, 5_000));
  const started = Date.now();
  const promise = orchestrator.enqueue(job);

  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(orchestrator.cancel(job.id), true);
  const final = await promise;

  assert.equal(final.status, "cancelled");
  assert.ok(Date.now() - started < 4_000);
  const events = await store.readEvents(job.id);
  assert.equal(events.at(-1)?.type, "job.cancelled");
});
