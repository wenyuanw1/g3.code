import type { AgentBackend, AgentRunInput, AgentRunResult } from "../types.ts";
import { runChild } from "../process.ts";
import { truncate, ValidationError } from "../util.ts";

export const commandBackend: AgentBackend = {
  name: "command",
  async run(input: AgentRunInput): Promise<AgentRunResult> {
    const command = input.config.command;
    if (!command) {
      throw new ValidationError("The command backend requires a command");
    }
    const promptMode = input.config.prompt ?? "stdin";
    const baseArgs = input.config.args ?? [];
    const args = [...baseArgs];

    if (promptMode === "arg") {
      const placeholderIndex = args.findIndex((arg) => arg.includes("{prompt}"));
      if (placeholderIndex === -1) args.push(input.prompt);
      else args[placeholderIndex] = args[placeholderIndex].replaceAll("{prompt}", input.prompt);
    }

    const result = await runChild({
      command,
      args,
      cwd: input.workspace,
      input: promptMode === "stdin" ? input.prompt : undefined,
      signal: input.signal,
      timeoutMs: input.timeoutMs,
      maxOutputChars: input.maxOutputChars,
      onStderrLine: (line) => {
        if (line.trim()) {
          input.onEvent({ type: "log", data: { stream: "stderr", text: truncate(line, 2_000) } });
        }
      },
    });

    const text = (result.stdout.trim() || result.stderr.trim()).trim();
    if (text) input.onEvent({ type: "output", data: { text } });

    return {
      text,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      aborted: result.aborted,
      timedOut: result.timedOut,
      stderr: result.stderr,
    };
  },
};
