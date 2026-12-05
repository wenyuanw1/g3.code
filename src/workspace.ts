import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { truncate } from "./util.ts";

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;

export interface WorkspaceSnapshot {
  isGit: boolean;
  status: string;
  diffStat: string;
  diff: string;
  untracked: string[];
  summary: string;
}

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function git(workspace: string, args: string[]): Promise<GitResult> {
  try {
    const result = await execFileAsync("git", ["-C", workspace, ...args], {
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      encoding: "utf8",
    });
    return { ok: true, stdout: String(result.stdout), stderr: String(result.stderr) };
  } catch (error) {
    const value = error as { stdout?: string; stderr?: string };
    return {
      ok: false,
      stdout: typeof value.stdout === "string" ? value.stdout : "",
      stderr: typeof value.stderr === "string" ? value.stderr : "",
    };
  }
}

export async function getWorkspaceSnapshot(
  workspace: string,
  maxChars: number,
  ignoredPaths: string[] = [],
): Promise<WorkspaceSnapshot> {
  const inside = await git(workspace, ["rev-parse", "--is-inside-work-tree"]);
  const isGit = inside.ok && inside.stdout.trim() === "true";
  const ignored = ignoredPaths
    .map((item) => path.relative(workspace, item))
    .filter((item) => item !== "" && !item.startsWith("..") && !path.isAbsolute(item));

  if (!isGit) {
    const files = (await listFiles(workspace)).filter((file) => !isIgnored(file, ignored));
    const summary = [
      "Git repository: no",
      "A git repository is recommended so reviewers can see a reliable diff.",
      "",
      "Files (bounded):",
      ...files.map((file) => `- ${file}`),
    ].join("\n");
    return {
      isGit: false,
      status: "",
      diffStat: "",
      diff: "",
      untracked: files,
      summary: truncate(summary, maxChars),
    };
  }

  const status = await git(workspace, ["status", "--short", "--untracked-files=all"]);
  const head = await git(workspace, ["rev-parse", "--verify", "HEAD"]);
  const hasHead = head.ok;
  const diffArgs = ["diff", "--no-ext-diff", "--no-color"];
  const statArgs = ["diff", "--no-ext-diff", "--no-color", "--stat"];
  if (hasHead) {
    diffArgs.push("HEAD");
    statArgs.push("HEAD");
  }

  const diff = await git(workspace, diffArgs);
  const diffStat = await git(workspace, statArgs);
  const untrackedResult = await git(workspace, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  const untracked = untrackedResult.ok
    ? untrackedResult.stdout.split("\0").filter(Boolean).filter((file) => !isIgnored(file, ignored))
    : [];

  const pieces: string[] = [
    "Git repository: yes",
    "",
    "Status:",
    status.stdout.trim() || "(clean)",
    "",
    "Diff stat:",
    diffStat.stdout.trim() || "(no tracked changes)",
  ];

  if (untracked.length > 0) {
    pieces.push("", "Untracked files:", ...untracked.map((file) => `- ${file}`));
    const contents: string[] = [];
    for (const file of untracked.slice(0, 20)) {
      const text = await readTextFile(path.join(workspace, file), 8_000);
      if (text !== null) {
        contents.push(`--- ${file} ---`, text);
      }
    }
    if (contents.length > 0) {
      pieces.push("", "Untracked file contents (bounded):", ...contents);
    }
  }

  if (diff.stdout.trim()) {
    pieces.push("", "Diff:", diff.stdout);
  }

  return {
    isGit: true,
    status: status.stdout,
    diffStat: diffStat.stdout,
    diff: diff.stdout,
    untracked,
    summary: truncate(pieces.join("\n"), maxChars),
  };
}

async function readTextFile(file: string, maxChars: number): Promise<string | null> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 512 * 1024) return null;
    const content = await readFile(file, "utf8");
    if (content.includes("\0")) return null;
    return truncate(content, maxChars);
  } catch {
    return null;
  }
}

function isIgnored(relativeFile: string, ignored: string[]): boolean {
  const file = relativeFile.split(path.sep).join("/");
  return ignored.some((item) => {
    const prefix = item.split(path.sep).join("/");
    return file === prefix || file.startsWith(`${prefix}/`);
  });
}

async function listFiles(root: string, maxFiles = 200): Promise<string[]> {
  const result: string[] = [];
  const ignored = new Set([".git", "node_modules", "dist", "coverage", ".t3lite"]);

  async function walk(directory: string): Promise<void> {
    if (result.length >= maxFiles) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (result.length >= maxFiles) return;
      if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
      if (entry.isDirectory() && ignored.has(entry.name)) continue;
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute);
      if (entry.isDirectory()) {
        await walk(absolute);
      } else if (entry.isFile()) {
        result.push(relative);
      }
    }
  }

  await walk(root);
  return result;
}
