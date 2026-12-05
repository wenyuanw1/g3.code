import { appendFile, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  CreateJobInput,
  JobEvent,
  JobEventType,
  JobRecord,
  JobSummary,
  JobStatus,
  AgentRole,
} from "./types.ts";
import { assertJobId, createJobId, nowIso, NotFoundError } from "./util.ts";

interface EventInput {
  type: JobEventType;
  data?: Record<string, unknown>;
  role?: AgentRole;
  round?: number;
}

interface JobPatch {
  status?: JobStatus;
  plan?: string;
  result?: JobRecord["result"];
  error?: string;
  rounds?: number;
}

export interface JobStoreOptions {
  maxEventChars?: number;
}

export class JobStore {
  readonly dataDir: string;
  private readonly jobsDir: string;
  private readonly maxEventChars: number;
  private readonly chains = new Map<string, Promise<void>>();

  constructor(dataDir: string, options: JobStoreOptions = {}) {
    this.dataDir = dataDir;
    this.jobsDir = path.join(dataDir, "jobs");
    this.maxEventChars = options.maxEventChars ?? 200_000;
  }

  async init(): Promise<void> {
    await mkdir(this.jobsDir, { recursive: true });
  }

  private jobDir(jobId: string): string {
    return path.join(this.jobsDir, assertJobId(jobId));
  }

  private jobPath(jobId: string): string {
    return path.join(this.jobDir(jobId), "job.json");
  }

  private eventsPath(jobId: string): string {
    return path.join(this.jobDir(jobId), "events.jsonl");
  }

  async createJob(input: CreateJobInput): Promise<JobRecord> {
    const now = nowIso();
    const id = createJobId();
    const job: JobRecord = {
      id,
      goal: input.goal,
      workspace: input.workspace,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      maxReviewRounds: input.maxReviewRounds,
      rounds: 0,
      roles: input.roles,
      eventsCount: 1,
    };
    const created: JobEvent = {
      seq: 1,
      id: `${id}:1`,
      jobId: id,
      type: "job.created",
      timestamp: now,
      data: {
        goal: input.goal,
        workspace: input.workspace,
        maxReviewRounds: input.maxReviewRounds,
        roles: input.roles,
      },
    };
    await mkdir(this.jobDir(id), { recursive: true });
    await writeFile(this.eventsPath(id), `${JSON.stringify(created)}\n`, "utf8");
    await this.writeJson(this.jobPath(id), job);
    return job;
  }

  async getJob(jobId: string): Promise<JobRecord> {
    const file = this.jobPath(jobId);
    try {
      const raw = await readFile(file, "utf8");
      return JSON.parse(raw) as JobRecord;
    } catch (error) {
      if (isNotFound(error)) throw new NotFoundError(`Job not found: ${jobId}`);
      throw error;
    }
  }

  async updateJob(jobId: string, patch: JobPatch): Promise<JobRecord> {
    return this.serialized(jobId, async () => {
      const job = await this.getJob(jobId);
      const updated: JobRecord = {
        ...job,
        ...stripUndefined(patch),
        updatedAt: nowIso(),
      };
      await this.writeJson(this.jobPath(jobId), updated);
      return updated;
    });
  }

  async appendEvent(jobId: string, input: EventInput): Promise<JobEvent> {
    return this.serialized(jobId, async () => {
      const job = await this.getJob(jobId);
      const seq = job.eventsCount + 1;
      const timestamp = nowIso();
      const event: JobEvent = {
        seq,
        id: `${jobId}:${seq}`,
        jobId,
        type: input.type,
        timestamp,
        role: input.role,
        round: input.round,
        data: this.capData(input.data ?? {}),
      };
      await appendFile(this.eventsPath(jobId), `${JSON.stringify(event)}\n`, "utf8");
      const updated: JobRecord = {
        ...job,
        eventsCount: seq,
        updatedAt: timestamp,
      };
      await this.writeJson(this.jobPath(jobId), updated);
      return event;
    });
  }

  async readEvents(jobId: string, afterSeq = 0): Promise<JobEvent[]> {
    // Read job first so an invalid id is rejected consistently.
    await this.getJob(jobId);
    let raw: string;
    try {
      raw = await readFile(this.eventsPath(jobId), "utf8");
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const events: JobEvent[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line) as JobEvent;
        if (event.seq > afterSeq) events.push(event);
      } catch {
        // Ignore a torn final line left by a crash; the rest of the log stays readable.
      }
    }
    return events;
  }

  async listJobs(): Promise<JobSummary[]> {
    let entries;
    try {
      entries = await readdir(this.jobsDir, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
    const jobs: JobSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("job_")) continue;
      try {
        const job = await this.getJob(entry.name);
        jobs.push({
          id: job.id,
          goal: job.goal,
          workspace: job.workspace,
          status: job.status,
          createdAt: job.createdAt,
          updatedAt: job.updatedAt,
          rounds: job.rounds,
          maxReviewRounds: job.maxReviewRounds,
        });
      } catch {
        // A half-written or manually removed directory should not break the list.
      }
    }
    jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return jobs;
  }

  async findJob(prefixOrId: string): Promise<JobRecord> {
    if (prefixOrId.startsWith("job_") && /^job_[a-z0-9_]+$/.test(prefixOrId)) {
      try {
        return await this.getJob(prefixOrId);
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      }
    }
    const jobs = await this.listJobs();
    const matches = jobs.filter((job) => job.id.startsWith(prefixOrId));
    if (matches.length === 1) return this.getJob(matches[0].id);
    if (matches.length > 1) throw new NotFoundError(`Job id is ambiguous: ${prefixOrId}`);
    throw new NotFoundError(`Job not found: ${prefixOrId}`);
  }

  private capData(data: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      if (typeof value === "string" && value.length > this.maxEventChars) {
        result[key] = value.slice(0, this.maxEventChars) + "\n…[event truncated]";
      } else {
        result[key] = value;
      }
    }
    return result;
  }

  private async serialized<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(jobId) ?? Promise.resolve();
    const current = previous.then(fn, fn);
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(jobId, tail);
    void tail.finally(() => {
      if (this.chains.get(jobId) === tail) this.chains.delete(jobId);
    });
    return current;
  }

  private async writeJson(file: string, value: unknown): Promise<void> {
    const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(temporary, file);
  }
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "ENOENT"
  );
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  const result: Partial<T> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      (result as Record<string, unknown>)[key] = item;
    }
  }
  return result;
}
