import { spawn } from "node:child_process";

export interface RunChildOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  signal: AbortSignal;
  timeoutMs: number;
  maxOutputChars: number;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface RunChildResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  aborted: boolean;
  timedOut: boolean;
}

export async function runChild(options: RunChildOptions): Promise<RunChildResult> {
  const started = Date.now();
  let stdout = "";
  let stderr = "";
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let aborted = false;
  let timedOut = false;
  let settled = false;
  let killTimer: NodeJS.Timeout | undefined;

  return new Promise<RunChildResult>((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: process.platform !== "win32",
    });

    const cleanup = () => {
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      options.signal.removeEventListener("abort", onAbort);
    };

    const terminate = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (process.platform !== "win32" && child.pid) {
          process.kill(-child.pid, "SIGTERM");
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // process already gone
        }
      }
      killTimer = setTimeout(() => {
        try {
          if (process.platform !== "win32" && child.pid) {
            process.kill(-child.pid, "SIGKILL");
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // process already gone
        }
      }, 2_000);
      killTimer.unref();
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };

    const timeout = setTimeout(() => {
      timedOut = true;
      aborted = true;
      terminate();
    }, options.timeoutMs);
    timeout.unref();

    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });

    const stdoutLines = createLineSplitter((line) => options.onStdoutLine?.(line));
    const stderrLines = createLineSplitter((line) => options.onStderrLine?.(line));

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    child.stdout?.on("data", (chunk: string) => {
      const appended = appendCapped(stdout, chunk, options.maxOutputChars);
      stdout = appended.value;
      stdoutTruncated ||= appended.truncated;
      stdoutLines.push(chunk);
    });

    child.stderr?.on("data", (chunk: string) => {
      const appended = appendCapped(stderr, chunk, options.maxOutputChars);
      stderr = appended.value;
      stderrTruncated ||= appended.truncated;
      stderrLines.push(chunk);
    });

    child.stdin?.on("error", () => {
      // Agents that do not read stdin can close the pipe early.
    });

    if (options.input !== undefined) {
      child.stdin?.write(options.input);
    }
    child.stdin?.end();

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        reject(
          new Error(
            `Agent command not found: ${options.command}. Install it, adjust the role config, or use the mock backend.`,
          ),
        );
      } else {
        reject(error);
      }
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      stdoutLines.flush();
      stderrLines.flush();
      if (stdoutTruncated) stdout += "\n…[stdout truncated]";
      if (stderrTruncated) stderr += "\n…[stderr truncated]";
      resolve({
        stdout,
        stderr,
        exitCode: code ?? (timedOut ? 124 : aborted ? 130 : 1),
        durationMs: Date.now() - started,
        aborted,
        timedOut,
      });
    });
  });
}

interface AppendResult {
  value: string;
  truncated: boolean;
}

function appendCapped(current: string, chunk: string, max: number): AppendResult {
  if (current.length >= max) return { value: current, truncated: true };
  const remaining = max - current.length;
  if (chunk.length <= remaining) return { value: current + chunk, truncated: false };
  return { value: current + chunk.slice(0, remaining), truncated: true };
}

function createLineSplitter(onLine: (line: string) => void): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let buffer = "";
  return {
    push(chunk: string) {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, "");
        buffer = buffer.slice(index + 1);
        onLine(line);
        index = buffer.indexOf("\n");
      }
    },
    flush() {
      if (buffer.trim() !== "") onLine(buffer.replace(/\r$/, ""));
      buffer = "";
    },
  };
}
