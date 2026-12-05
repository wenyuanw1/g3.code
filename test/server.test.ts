import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { loadConfig } from "../src/config.ts";
import { Orchestrator } from "../src/orchestrator.ts";
import { startServer } from "../src/server.ts";
import { JobStore } from "../src/store.ts";
import type { RunningServer } from "../src/server.ts";

const execFileAsync = promisify(execFile);

async function start(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "t3lite-http-"));
  await execFileAsync("git", ["init", "-q"], { cwd: root });
  const config = await loadConfig({
    cwd: root,
    dataDir: path.join(root, ".data"),
    port: 0,
  });
  const store = new JobStore(config.dataDir);
  await store.init();
  const orchestrator = new Orchestrator(store, config);
  const running: RunningServer = await startServer({ config, store, orchestrator });
  t.after(async () => {
    await running.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, config, store, orchestrator, running };
}

async function json(url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const response = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = await response.json();
  return { status: response.status, body };
}

test("HTTP API creates a job, streams it to approval, and serves the dashboard", async (t) => {
  const { running } = await start(t);

  const dashboard = await fetch(`${running.url}/`);
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /t3-lite/);
  assert.match(dashboard.headers.get("content-security-policy") ?? "", /default-src 'self'/);

  const health = await json(`${running.url}/api/health`);
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);

  const created = await json(`${running.url}/api/jobs`, {
    method: "POST",
    body: JSON.stringify({
      goal: "Exercise the HTTP orchestration path",
      workspace: ".",
      maxReviewRounds: 2,
      roles: {
        planner: { backend: "mock", label: "http-planner" },
        builder: { backend: "mock", label: "http-builder" },
        reviewers: [
          {
            backend: "mock",
            label: "http-reviewer",
            options: { approveAfterRound: 2 },
          },
        ],
      },
    }),
  });
  assert.equal(created.status, 201);
  const jobId = created.body.job.id as string;

  const eventsResponse = await fetch(`${running.url}/api/jobs/${jobId}/events`, {
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(eventsResponse.status, 200);
  assert.match(eventsResponse.headers.get("content-type") ?? "", /text\/event-stream/);

  const reader = eventsResponse.body?.getReader();
  assert.ok(reader);
  const decoder = new TextDecoder();
  let stream = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    stream += decoder.decode(value, { stream: true });
  }
  assert.match(stream, /"type":"job.completed"/);
  assert.match(stream, /"decision":"revise"/);
  assert.match(stream, /"decision":"approve"/);

  const fetched = await json(`${running.url}/api/jobs/${jobId}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.job.status, "approved");
  assert.equal(fetched.body.job.rounds, 2);
  assert.equal(fetched.body.active, false);

  const list = await json(`${running.url}/api/jobs`);
  assert.equal(list.body.jobs.length, 1);
  assert.equal(list.body.jobs[0].id, jobId);
});

test("HTTP API rejects workspaces outside the jail", async (t) => {
  const { running } = await start(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), "t3lite-http-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));

  const response = await json(`${running.url}/api/jobs`, {
    method: "POST",
    body: JSON.stringify({ goal: "escape", workspace: outside }),
  });
  assert.equal(response.status, 400);
  assert.match(response.body.error, /outside the allowed roots/);
});

test("HTTP API cancels an active job and aborts its agent", async (t) => {
  const { running } = await start(t);

  const created = await json(`${running.url}/api/jobs`, {
    method: "POST",
    body: JSON.stringify({
      goal: "Cancel this job",
      workspace: ".",
      maxReviewRounds: 2,
      roles: {
        planner: { backend: "mock", label: "slow-planner", options: { delayMs: 1_000 } },
        builder: { backend: "mock", label: "slow-builder" },
        reviewers: [{ backend: "mock", label: "slow-reviewer" }],
      },
    }),
  });
  assert.equal(created.status, 201);
  const jobId = created.body.job.id as string;

  const cancelled = await json(`${running.url}/api/jobs/${jobId}/cancel`, { method: "POST" });
  assert.equal(cancelled.status, 202);
  assert.equal(cancelled.body.ok, true);

  let job: any;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    job = (await json(`${running.url}/api/jobs/${jobId}`)).body.job;
    if (job.status === "cancelled") break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(job.status, "cancelled");

  const again = await json(`${running.url}/api/jobs/${jobId}/cancel`, { method: "POST" });
  assert.equal(again.status, 409);
});

test("HTTP API returns useful 404s and 405s", async (t) => {
  const { running } = await start(t);
  const missing = await json(`${running.url}/api/jobs/job_missing`);
  assert.equal(missing.status, 404);

  const wrongMethod = await json(`${running.url}/api/jobs`, {
    method: "PUT",
    body: "{}",
  });
  assert.equal(wrongMethod.status, 405);
});
