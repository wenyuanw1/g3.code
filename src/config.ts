import { readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AdapterOption,
  AppConfig,
  BackendName,
  PromptMode,
  RoleConfig,
  WorkflowConfig,
} from "./types.ts";
import { BACKENDS } from "./types.ts";
import {
  asStringArray,
  findExecutable,
  isRecord,
  ValidationError,
} from "./util.ts";

const CONFIG_FILENAME = "t3lite.config.json";
const MAX_ROUNDS = 10;
const MAX_CONCURRENCY = 8;

export interface LoadConfigOptions {
  cwd?: string;
  configPath?: string;
  dataDir?: string;
  host?: string;
  port?: number;
  unsafePublic?: boolean;
}

export function defaultDataDir(): string {
  const base =
    process.env.XDG_DATA_HOME && process.env.XDG_DATA_HOME.trim() !== ""
      ? process.env.XDG_DATA_HOME
      : path.join(os.homedir(), ".local", "share");
  return path.join(base, "t3-lite");
}

export function defaultRoles(hasOpenCode: boolean): WorkflowConfig {
  if (!hasOpenCode) {
    return {
      planner: { backend: "mock", label: "mock-planner" },
      builder: { backend: "mock", label: "mock-builder" },
      reviewers: [{ backend: "mock", label: "mock-reviewer" }],
    };
  }
  return {
    planner: { backend: "opencode", agent: "plan", label: "opencode-planner" },
    builder: { backend: "opencode", agent: "build", label: "opencode-builder" },
    reviewers: [
      { backend: "opencode", agent: "plan", label: "opencode-reviewer-1" },
    ],
  };
}

function asBackend(value: unknown, field: string): BackendName {
  if (typeof value !== "string" || !(BACKENDS as readonly string[]).includes(value)) {
    throw new ValidationError(`${field} must be one of: ${BACKENDS.join(", ")}`);
  }
  return value as BackendName;
}

function asPromptMode(value: unknown, field: string): PromptMode {
  if (value === undefined) return "stdin";
  if (value !== "stdin" && value !== "arg") {
    throw new ValidationError(`${field} must be "stdin" or "arg"`);
  }
  return value;
}

function asPositiveInt(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new ValidationError(`${field} must be an integer between 1 and ${max}`);
  }
  return value;
}

function asOptions(value: unknown, field: string): Record<string, AdapterOption> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new ValidationError(`${field} must be an object`);
  const result: Record<string, AdapterOption> = {};
  for (const [key, item] of Object.entries(value)) {
    if (
      typeof item !== "string" &&
      typeof item !== "number" &&
      typeof item !== "boolean"
    ) {
      throw new ValidationError(`${field}.${key} must be a string, number, or boolean`);
    }
    result[key] = item;
  }
  return result;
}

function normalizeRole(
  value: unknown,
  fallback: RoleConfig,
  field: string,
): RoleConfig {
  if (value === undefined) return { ...fallback };
  if (!isRecord(value)) throw new ValidationError(`${field} must be an object`);

  const backend = value.backend === undefined ? fallback.backend : asBackend(value.backend, `${field}.backend`);
  const role: RoleConfig = { backend };

  if (value.agent !== undefined) {
    if (typeof value.agent !== "string" || value.agent.trim() === "") {
      throw new ValidationError(`${field}.agent must be a non-empty string`);
    }
    role.agent = value.agent.trim();
  } else if (fallback.agent !== undefined && value.backend === undefined) {
    role.agent = fallback.agent;
  }

  if (value.model !== undefined) {
    if (typeof value.model !== "string" || value.model.trim() === "") {
      throw new ValidationError(`${field}.model must be a non-empty string`);
    }
    role.model = value.model.trim();
  } else if (fallback.model !== undefined && value.backend === undefined) {
    role.model = fallback.model;
  }

  if (value.label !== undefined) {
    if (typeof value.label !== "string" || value.label.trim() === "") {
      throw new ValidationError(`${field}.label must be a non-empty string`);
    }
    role.label = value.label.trim();
  } else if (fallback.label !== undefined && value.backend === undefined) {
    role.label = fallback.label;
  }

  if (value.timeoutMs !== undefined) {
    role.timeoutMs = asPositiveInt(value.timeoutMs, `${field}.timeoutMs`, 60 * 60 * 1000);
  } else if (fallback.timeoutMs !== undefined && value.backend === undefined) {
    role.timeoutMs = fallback.timeoutMs;
  }

  const options = asOptions(value.options, `${field}.options`);
  if (options !== undefined) role.options = options;
  else if (fallback.options !== undefined && value.backend === undefined) role.options = { ...fallback.options };

  if (backend === "command") {
    const command =
      value.command !== undefined
        ? value.command
        : value.backend === undefined
          ? fallback.command
          : undefined;
    if (typeof command !== "string" || command.trim() === "") {
      throw new ValidationError(`${field}.command is required for the command backend`);
    }
    role.command = command.trim();
    role.args = value.args === undefined ? (fallback.args ?? []) : asStringArray(value.args, `${field}.args`);
    role.prompt = asPromptMode(value.prompt ?? (value.backend === undefined ? fallback.prompt : undefined), `${field}.prompt`);
  } else if (value.command !== undefined || value.args !== undefined || value.prompt !== undefined) {
    throw new ValidationError(`${field}: command/args/prompt are only valid for the command backend`);
  }

  return role;
}

export function normalizeWorkflow(
  value: unknown,
  fallback: WorkflowConfig,
  field = "roles",
): WorkflowConfig {
  if (value === undefined) {
    return cloneWorkflow(fallback);
  }
  if (!isRecord(value)) throw new ValidationError(`${field} must be an object`);

  const planner = normalizeRole(value.planner, fallback.planner, `${field}.planner`);
  const builder = normalizeRole(value.builder, fallback.builder, `${field}.builder`);

  let reviewers: RoleConfig[];
  if (value.reviewers === undefined) {
    reviewers = fallback.reviewers.map((item) => ({ ...item, options: item.options ? { ...item.options } : undefined }));
  } else {
    if (!Array.isArray(value.reviewers) || value.reviewers.length === 0) {
      throw new ValidationError(`${field}.reviewers must be a non-empty array`);
    }
    reviewers = value.reviewers.map((item, index) =>
      normalizeRole(item, fallback.reviewers[index] ?? fallback.reviewers[0], `${field}.reviewers[${index}]`),
    );
  }

  return { planner, builder, reviewers };
}

export function cloneWorkflow(workflow: WorkflowConfig): WorkflowConfig {
  return {
    planner: cloneRole(workflow.planner),
    builder: cloneRole(workflow.builder),
    reviewers: workflow.reviewers.map(cloneRole),
  };
}

function cloneRole(role: RoleConfig): RoleConfig {
  return {
    ...role,
    args: role.args ? [...role.args] : undefined,
    options: role.options ? { ...role.options } : undefined,
  };
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<AppConfig> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  let configPath: string | undefined;

  if (options.configPath) {
    configPath = path.resolve(cwd, options.configPath);
  } else {
    const candidate = path.join(cwd, CONFIG_FILENAME);
    try {
      const info = await stat(candidate);
      if (info.isFile()) configPath = candidate;
    } catch {
      // no config file, defaults apply
    }
  }

  let raw: Record<string, unknown> = {};
  if (configPath) {
    try {
      raw = JSON.parse(await readFile(configPath, "utf8")) as unknown as Record<string, unknown>;
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new ValidationError(`Invalid JSON in ${configPath}: ${error.message}`);
      }
      throw error;
    }
    if (!isRecord(raw)) throw new ValidationError(`${configPath} must contain a JSON object`);
  }

  const configDir = configPath ? path.dirname(configPath) : cwd;
  const hasOpenCode = (await findExecutable("opencode")) !== null;
  const fallbackRoles = defaultRoles(hasOpenCode);

  const serverRaw = raw.server === undefined ? {} : raw.server;
  if (!isRecord(serverRaw)) throw new ValidationError("server must be an object");

  const agentRaw = raw.agent === undefined ? {} : raw.agent;
  if (!isRecord(agentRaw)) throw new ValidationError("agent must be an object");

  const host =
    options.host ??
    (typeof serverRaw.host === "string" ? serverRaw.host : "127.0.0.1");
  if (typeof host !== "string" || host.trim() === "") {
    throw new ValidationError("server.host must be a non-empty string");
  }

  const port =
    options.port ??
    (serverRaw.port === undefined ? 4317 : serverRaw.port);
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ValidationError("server.port must be an integer between 0 and 65535");
  }

  const unsafePublic =
    options.unsafePublic === true || serverRaw.unsafePublic === true;
  if (!isLoopbackHost(host) && !unsafePublic) {
    throw new ValidationError(
      "Refusing to expose the unauthenticated server beyond localhost. Pass --unsafe-public to override.",
    );
  }

  const dataDirInput =
    options.dataDir ??
    process.env.T3LITE_DATA_DIR ??
    (typeof raw.dataDir === "string" ? raw.dataDir : defaultDataDir());
  if (typeof dataDirInput !== "string" || dataDirInput.trim() === "") {
    throw new ValidationError("dataDir must be a non-empty string");
  }
  const dataDir = path.resolve(configDir, dataDirInput);

  const rootsInput = raw.workspaceRoots === undefined ? ["."] : raw.workspaceRoots;
  if (!Array.isArray(rootsInput) || rootsInput.length === 0 || rootsInput.some((item) => typeof item !== "string")) {
    throw new ValidationError("workspaceRoots must be a non-empty array of strings");
  }
  const workspaceRoots: string[] = [];
  for (const root of rootsInput as string[]) {
    const resolved = path.resolve(configDir, root);
    try {
      const real = await realpath(resolved);
      const info = await stat(real);
      if (!info.isDirectory()) throw new ValidationError(`Workspace root is not a directory: ${resolved}`);
      workspaceRoots.push(real);
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      throw new ValidationError(`Workspace root does not exist: ${resolved}`);
    }
  }

  const maxReviewRounds =
    raw.maxReviewRounds === undefined
      ? 2
      : asPositiveInt(raw.maxReviewRounds, "maxReviewRounds", MAX_ROUNDS);
  const jobConcurrency =
    raw.jobConcurrency === undefined
      ? 1
      : asPositiveInt(raw.jobConcurrency, "jobConcurrency", MAX_CONCURRENCY);

  const timeoutMs =
    agentRaw.timeoutMs === undefined
      ? 15 * 60 * 1000
      : asPositiveInt(agentRaw.timeoutMs, "agent.timeoutMs", 2 * 60 * 60 * 1000);
  const maxOutputChars =
    agentRaw.maxOutputChars === undefined
      ? 200_000
      : asPositiveInt(agentRaw.maxOutputChars, "agent.maxOutputChars", 5_000_000);
  const maxDiffChars =
    agentRaw.maxDiffChars === undefined
      ? 40_000
      : asPositiveInt(agentRaw.maxDiffChars, "agent.maxDiffChars", 1_000_000);

  return {
    cwd,
    configPath,
    dataDir,
    workspaceRoots,
    maxReviewRounds,
    jobConcurrency,
    server: { host, port },
    agent: { timeoutMs, maxOutputChars, maxDiffChars },
    roles: normalizeWorkflow(raw.roles, fallbackRoles),
    unsafePublic,
  };
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    normalized === "localhost"
  );
}

export async function resolveWorkspace(config: AppConfig, input: string): Promise<string> {
  if (typeof input !== "string" || input.trim() === "") {
    throw new ValidationError("workspace must be a non-empty path");
  }
  const candidate = path.resolve(config.cwd, input);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    throw new ValidationError(`Workspace does not exist: ${candidate}`);
  }
  const info = await stat(real);
  if (!info.isDirectory()) throw new ValidationError(`Workspace is not a directory: ${real}`);

  for (const root of config.workspaceRoots) {
    if (isInside(root, real)) return real;
  }
  throw new ValidationError(
    `Workspace is outside the allowed roots: ${config.workspaceRoots.join(", ")}`,
  );
}

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function sanitizeConfig(config: AppConfig): Record<string, unknown> {
  return {
    cwd: config.cwd,
    configPath: config.configPath,
    dataDir: config.dataDir,
    workspaceRoots: [...config.workspaceRoots],
    maxReviewRounds: config.maxReviewRounds,
    jobConcurrency: config.jobConcurrency,
    server: { ...config.server },
    agent: { ...config.agent },
    roles: cloneWorkflow(config.roles),
  };
}
