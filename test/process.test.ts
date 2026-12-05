import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { runChild } from "../src/process.ts";

test("runChild caps output and keeps the beginning", async () => {
  const result = await runChild({
    command: process.execPath,
    args: ["-e", "process.stdout.write('abcdefghij')"],
    cwd: path.dirname(process.execPath),
    signal: new AbortController().signal,
    timeoutMs: 5_000,
    maxOutputChars: 4,
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /^abcd/);
  assert.match(result.stdout, /truncated/);
});

test("runChild enforces a timeout and reports it", async () => {
  const result = await runChild({
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 10_000)"],
    cwd: path.dirname(process.execPath),
    signal: new AbortController().signal,
    timeoutMs: 150,
    maxOutputChars: 1_000,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.aborted, true);
});
