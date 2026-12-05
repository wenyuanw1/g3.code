import type { AgentBackend, AgentRunInput, AgentRunResult } from "../types.ts";
import { runChild } from "../process.ts";
import { truncate } from "../util.ts";

export const openCodeBackend: AgentBackend = {
  name: "opencode",
  async run(input: AgentRunInput): Promise<AgentRunResult> {
    const args = ["run", "--format", "json", "--auto"];
    if (input.config.agent) args.push("--agent", input.config.agent);
    if (input.config.model) args.push("--model", input.config.model);
    args.push(input.prompt);

    let text = "";
    let sawStructured = false;
    let structuredError = "";

    const result = await runChild({
      command: "opencode",
      args,
      cwd: input.workspace,
      signal: input.signal,
      timeoutMs: input.timeoutMs,
      maxOutputChars: input.maxOutputChars,
      onStdoutLine: (line) => {
        if (!line.trim()) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          if (!sawStructured) text += line + "\n";
          return;
        }
        sawStructured = true;
        handleOpenCodeEvent(parsed, input, (chunk) => {
          text += chunk;
        }, (error) => {
          structuredError = error;
        });
      },
      onStderrLine: (line) => {
        if (line.trim()) {
          input.onEvent({ type: "log", data: { stream: "stderr", text: truncate(line, 2_000) } });
        }
      },
    });

    if (structuredError && result.exitCode === 0) {
      throw new Error(`OpenCode reported an error: ${structuredError}`);
    }
    if (!text.trim() && result.stderr.trim()) {
      text = result.stderr.trim();
    }

    return {
      text: text.trim(),
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      aborted: result.aborted,
      timedOut: result.timedOut,
      stderr: result.stderr,
    };
  },
};

function handleOpenCodeEvent(
  parsed: unknown,
  input: AgentRunInput,
  appendText: (text: string) => void,
  reportError: (message: string) => void,
): void {
  if (!parsed || typeof parsed !== "object") return;
  const event = parsed as Record<string, unknown>;
  const part =
    event.part && typeof event.part === "object"
      ? (event.part as Record<string, unknown>)
      : undefined;

  if (event.type === "text" && typeof part?.text === "string" && part.text !== "") {
    appendText(part.text);
    input.onEvent({ type: "output", data: { text: part.text } });
    return;
  }

  if (part?.type === "tool" || event.type === "tool_use") {
    const tool = typeof part?.tool === "string" ? part.tool : "tool";
    const state = part?.state && typeof part.state === "object" ? (part.state as Record<string, unknown>) : {};
    const status = typeof state.status === "string" ? state.status : "unknown";
    const title = typeof state.title === "string" ? state.title : tool;
    const rawInput = state.input;
    input.onEvent({
      type: "tool",
      data: {
        tool,
        status,
        title,
        input:
          rawInput === undefined
            ? undefined
            : truncate(typeof rawInput === "string" ? rawInput : safeJson(rawInput), 2_000),
      },
    });
    return;
  }

  if (event.type === "error") {
    const error = event.error;
    const message =
      typeof error === "string"
        ? error
        : error && typeof error === "object" && "message" in error
          ? String((error as { message?: unknown }).message)
          : "OpenCode failed";
    reportError(message);
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
