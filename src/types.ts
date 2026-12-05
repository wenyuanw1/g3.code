export const JOB_STATUSES = [
  "queued",
  "planning",
  "building",
  "reviewing",
  "revising",
  "approved",
  "failed",
  "cancelled",
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

export const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set([
  "approved",
  "failed",
  "cancelled",
]);

export type AgentRole = "planner" | "builder" | "reviewer";

export const BACKENDS = ["opencode", "command", "mock"] as const;
export type BackendName = (typeof BACKENDS)[number];

export type PromptMode = "stdin" | "arg";

export type AdapterOption = string | number | boolean;

export interface RoleConfig {
  backend: BackendName;
  agent?: string;
  model?: string;
  command?: string;
  args?: string[];
  prompt?: PromptMode;
  timeoutMs?: number;
  label?: string;
  /** Adapter-specific switches, never secrets. */
  options?: Record<string, AdapterOption>;
}

export interface WorkflowConfig {
  planner: RoleConfig;
  builder: RoleConfig;
  reviewers: RoleConfig[];
}

export interface ServerConfig {
  host: string;
  port: number;
}

export interface AgentLimits {
  timeoutMs: number;
  maxOutputChars: number;
  maxDiffChars: number;
}

export interface AppConfig {
  cwd: string;
  configPath?: string;
  dataDir: string;
  workspaceRoots: string[];
  maxReviewRounds: number;
  jobConcurrency: number;
  server: ServerConfig;
  agent: AgentLimits;
  roles: WorkflowConfig;
  unsafePublic: boolean;
}

export interface ReviewVerdict {
  decision: "approve" | "revise";
  summary: string;
  issues: string[];
  role?: AgentRole;
  label?: string;
  round?: number;
  raw?: string;
}

export interface JobResult {
  summary: string;
  rounds: number;
  reviews: ReviewVerdict[];
  plan?: string;
}

export interface JobRecord {
  id: string;
  goal: string;
  workspace: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  maxReviewRounds: number;
  rounds: number;
  roles: WorkflowConfig;
  plan?: string;
  result?: JobResult;
  error?: string;
  eventsCount: number;
}

export interface JobSummary {
  id: string;
  goal: string;
  workspace: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  rounds: number;
  maxReviewRounds: number;
}

export type JobEventType =
  | "job.created"
  | "job.phase"
  | "job.plan"
  | "job.diff"
  | "job.completed"
  | "job.failed"
  | "job.cancelled"
  | "agent.started"
  | "agent.output"
  | "agent.tool"
  | "agent.log"
  | "agent.finished"
  | "review.verdict";

export interface JobEvent {
  seq: number;
  id: string;
  jobId: string;
  type: JobEventType;
  timestamp: string;
  role?: AgentRole;
  round?: number;
  data: Record<string, unknown>;
}

export interface AgentStreamEvent {
  type: "output" | "tool" | "log";
  data: Record<string, unknown>;
}

export interface AgentRunInput {
  role: AgentRole;
  round: number;
  goal: string;
  prompt: string;
  workspace: string;
  config: RoleConfig;
  signal: AbortSignal;
  timeoutMs: number;
  maxOutputChars: number;
  onEvent: (event: AgentStreamEvent) => void;
}

export interface AgentRunResult {
  text: string;
  exitCode: number;
  durationMs: number;
  aborted: boolean;
  timedOut: boolean;
  stderr?: string;
}

export interface AgentBackend {
  name: BackendName;
  run(input: AgentRunInput): Promise<AgentRunResult>;
}

export interface CreateJobInput {
  goal: string;
  workspace: string;
  roles: WorkflowConfig;
  maxReviewRounds: number;
}
