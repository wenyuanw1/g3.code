import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentBackend, AgentRunInput, AgentRunResult } from "../types.ts";
import { isInside } from "../config.ts";
import { sleep, truncate } from "../util.ts";

const DEFAULT_FILE = "t3lite-demo.md";

export const mockBackend: AgentBackend = {
  name: "mock",
  async run(input: AgentRunInput): Promise<AgentRunResult> {
    const started = Date.now();
    const delayMs = Number(input.config.options?.delayMs ?? 0);
    if (delayMs > 0) await sleep(delayMs, input.signal);

    let text: string;
    if (input.role === "planner") {
      text = [
        `Plan for: ${firstLine(input.prompt)}`,
        "",
        `1. Inspect the workspace and confirm the mock demo file target.`,
        `2. Create ${DEFAULT_FILE} with a small, verifiable change.`,
        `3. Ask the reviewer to verify the file and the recorded revision.`,
        "",
        `Verification: read ${DEFAULT_FILE}.`,
        "Risk: the mock backend is for demos and tests; it does not call an LLM.",
      ].join("\n");
    } else if (input.role === "builder") {
      const file = resolveMockFile(input);
      const content = [
        "# t3-lite mock implementation",
        "",
        `Round: ${input.round}`,
        `Updated: ${new Date().toISOString()}`,
        "",
        "This file was written by the deterministic mock builder.",
        "The mock builder exercises the same orchestration path as a real coding agent.",
        "",
        "## Checks",
        "",
        "- [x] workspace writable",
        `- [x] round ${input.round} recorded`,
        "",
      ].join("\n");
      await writeFile(file, content, "utf8");
      text = [
        `Mock builder round ${input.round}: wrote ${DEFAULT_FILE}.`,
        "Verification: file content includes the current round.",
      ].join("\n");
    } else {
      const file = resolveMockFile(input);
      const exists = await pathExists(file);
      const approveAfter = Number(input.config.options?.approveAfterRound ?? 2);
      const approve = exists && input.round >= approveAfter;
      const review = approve
        ? {
            decision: "approve",
            summary: "Mock reviewer verified the demo file and round marker.",
            issues: [] as string[],
          }
        : {
            decision: "revise",
            summary: "Mock reviewer wants a second pass to exercise the revise loop.",
            issues: [
              exists
                ? `Demo file exists, but the mock reviewer requires round ${approveAfter} before approval.`
                : `Expected ${DEFAULT_FILE} to exist.`,
            ],
          };
      text = `<review>\n${JSON.stringify(review)}\n</review>`;
    }

    input.onEvent({ type: "output", data: { text } });

    return {
      text,
      exitCode: 0,
      durationMs: Date.now() - started,
      aborted: false,
      timedOut: false,
    };
  },
};

function resolveMockFile(input: AgentRunInput): string {
  const configured = input.config.options?.file;
  const relative = typeof configured === "string" ? configured : DEFAULT_FILE;
  const file = path.resolve(input.workspace, relative);
  if (!isInside(input.workspace, file)) {
    throw new Error("Mock output file must stay inside the workspace");
  }
  return file;
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function firstLine(text: string): string {
  const line = text.split("\n").map((item) => item.trim()).find(Boolean) ?? "mock job";
  return truncate(line, 160);
}
