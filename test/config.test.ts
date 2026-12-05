import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  loadConfig,
  normalizeWorkflow,
  resolveWorkspace,
} from "../src/config.ts";
import type { WorkflowConfig } from "../src/types.ts";

const mockRoles: WorkflowConfig = {
  planner: { backend: "mock" },
  builder: { backend: "mock" },
  reviewers: [{ backend: "mock" }],
};

test("workspace jail rejects paths outside the configured roots", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "t3lite-root-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "t3lite-outside-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  const config = await loadConfig({ cwd: root, dataDir: path.join(root, "data") });
  assert.equal(await resolveWorkspace(config, "."), root);
  await assert.rejects(() => resolveWorkspace(config, outside), /outside the allowed roots/);
});

test("config validation rejects an incomplete command backend", () => {
  assert.throws(
    () => normalizeWorkflow({ builder: { backend: "command" } }, mockRoles),
    /command is required/,
  );
});

test("config validation rejects non-loopback hosts without unsafe opt-in", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "t3lite-host-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "data"), { recursive: true });

  await assert.rejects(
    () => loadConfig({ cwd: root, host: "0.0.0.0", dataDir: path.join(root, "data") }),
    /Refusing to expose/,
  );
  const config = await loadConfig({
    cwd: root,
    host: "0.0.0.0",
    unsafePublic: true,
    dataDir: path.join(root, "data"),
  });
  assert.equal(config.server.host, "0.0.0.0");
});

test("config discovers a project file and resolves relative paths", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "t3lite-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    path.join(root, "t3lite.config.json"),
    JSON.stringify({
      dataDir: "state",
      maxReviewRounds: 3,
      roles: {
        planner: { backend: "mock" },
        builder: { backend: "mock" },
        reviewers: [{ backend: "mock" }],
      },
    }),
    "utf8",
  );

  const config = await loadConfig({ cwd: root });
  assert.equal(config.dataDir, path.join(root, "state"));
  assert.equal(config.maxReviewRounds, 3);
  assert.equal(config.roles.builder.backend, "mock");
});
