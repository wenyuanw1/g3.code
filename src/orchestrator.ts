import { createBackend } from "./agents/index.ts";
import type {
  AgentRole,
  AppConfig,
  JobEvent,
  JobEventType,
  JobRecord,
  JobResult,
  ReviewVerdict,
  RoleConfig,
} from "./types.ts";
import type { JobStore } from "./store.ts";
import { getWorkspaceSnapshot } from "./workspace.ts";
import {
  buildBuilderPrompt,
  buildPlannerPrompt,
  buildReviewerPrompt,
  formatTranscript,
} from "./prompts.ts";
import { allApproved, consolidateReviews, parseReview } from "./review.ts";
import { CancelledError, truncate, uniqueStrings } from "./util.ts";

type EventListener = (event: JobEvent) => void;

interface PendingJob {
  job: JobRecord;
  resolve: (job: JobRecord) => void;
}

export class Orchestrator {
  private readonly store: JobStore;
  private readonly config: AppConfig;
  private readonly pending: PendingJob[] = [];
  private readonly controllers = new Map<string, AbortController>();
  private readonly listeners = new Map<string, Set<EventListener>>();
  private idleWaiters: Array<() => void> = [];
  private running = 0;

  constructor(store: JobStore, config: AppConfig) {
    this.store = store;
    this.config = config;
  }

  enqueue(job: JobRecord): Promise<JobRecord> {
    return new Promise<JobRecord>((resolve) => {
      this.pending.push({ job, resolve });
      this.pump();
    });
  }

  cancel(jobId: string): boolean {
    const controller = this.controllers.get(jobId);
    if (controller) {
      controller.abort(new CancelledError("Cancelled by user"));
      return true;
    }

    const index = this.pending.findIndex((item) => item.job.id === jobId);
    if (index !== -1) {
      const [item] = this.pending.splice(index, 1);
      void this.cancelQueued(item);
      return true;
    }
    return false;
  }

  isActive(jobId: string): boolean {
    return this.controllers.has(jobId);
  }

  cancelAll(): void {
    for (const controller of this.controllers.values()) {
      controller.abort(new CancelledError("Server shutting down"));
    }
    const pending = this.pending.splice(0);
    for (const item of pending) {
      void this.cancelQueued(item);
    }
  }

  onEvent(jobId: string, listener: EventListener): () => void {
    let set = this.listeners.get(jobId);
    if (!set) {
      set = new Set();
      this.listeners.set(jobId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(jobId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(jobId);
    };
  }

  activeCount(): number {
    return this.running;
  }

  pendingCount(): number {
    return this.pending.length;
  }

  waitForIdle(): Promise<void> {
    if (this.running === 0 && this.pending.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  private pump(): void {
    while (this.running < this.config.jobConcurrency && this.pending.length > 0) {
      const item = this.pending.shift();
      if (!item) break;
      const controller = new AbortController();
      this.controllers.set(item.job.id, controller);
      this.running += 1;

      void this.execute(item.job, controller.signal)
        .then((job) => item.resolve(job))
        .catch((error: unknown) => {
          item.resolve({
            ...item.job,
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          this.controllers.delete(item.job.id);
          this.running -= 1;
          this.pump();
          this.resolveIdle();
        });
    }
  }

  private resolveIdle(): void {
    if (this.running > 0 || this.pending.length > 0) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private async cancelQueued(item: PendingJob): Promise<void> {
    let final = item.job;
    try {
      final = await this.store.updateJob(item.job.id, {
        status: "cancelled",
        error: "Cancelled before start",
      });
      const event = await this.store.appendEvent(item.job.id, {
        type: "job.cancelled",
        data: { reason: "Cancelled before start" },
      });
      this.deliver(event);
    } catch {
      // If persistence fails there is nothing useful left to do.
    }
    item.resolve(final);
    this.resolveIdle();
  }

  private deliver(event: JobEvent): void {
    const listeners = this.listeners.get(event.jobId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // A broken dashboard connection must not break a job.
      }
    }
  }

  private async execute(job: JobRecord, signal: AbortSignal): Promise<JobRecord> {
    let current = job;
    const tracked = new Set<Promise<JobEvent>>();

    const emit = async (
      type: JobEventType,
      data: Record<string, unknown> = {},
      extra: { role?: AgentRole; round?: number } = {},
    ): Promise<JobEvent> => {
      const event = await this.store.appendEvent(job.id, { type, data, ...extra });
      this.deliver(event);
      return event;
    };

    const emitTracked = (
      type: JobEventType,
      data: Record<string, unknown>,
      extra: { role?: AgentRole; round?: number },
    ): void => {
      const promise = emit(type, data, extra);
      tracked.add(promise);
      void promise.then(
        () => tracked.delete(promise),
        () => tracked.delete(promise),
      );
    };

    const flush = async (): Promise<void> => {
      while (tracked.size > 0) {
        await Promise.allSettled([...tracked]);
      }
    };

    const setStatus = async (status: JobRecord["status"]): Promise<void> => {
      const from = current.status;
      current = await this.store.updateJob(job.id, { status });
      await emit("job.phase", { from, to: status });
    };

    const save = async (patch: Parameters<JobStore["updateJob"]>[1]): Promise<void> => {
      current = await this.store.updateJob(job.id, patch);
    };

    const runTurn = async (
      role: AgentRole,
      roleConfig: RoleConfig,
      prompt: string,
      round: number,
      fallbackLabel: string,
    ): Promise<string> => {
      const backend = createBackend(roleConfig.backend);
      const label = roleConfig.label ?? fallbackLabel;
      const timeoutMs = roleConfig.timeoutMs ?? this.config.agent.timeoutMs;

      await emit(
        "agent.started",
        {
          backend: roleConfig.backend,
          label,
          agent: roleConfig.agent,
          model: roleConfig.model,
          promptChars: prompt.length,
        },
        { role, round },
      );

      let result;
      try {
        result = await backend.run({
          role,
          round,
          goal: job.goal,
          prompt,
          workspace: job.workspace,
          config: roleConfig,
          signal,
          timeoutMs,
          maxOutputChars: this.config.agent.maxOutputChars,
          onEvent: (streamEvent) => {
            const type = `agent.${streamEvent.type}` as JobEventType;
            emitTracked(type, { ...streamEvent.data, label }, { role, round });
          },
        });
      } catch (error) {
        await flush();
        await emit(
          "agent.finished",
          {
            backend: roleConfig.backend,
            label,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            aborted: signal.aborted,
          },
          { role, round },
        );
        throw error;
      }

      await flush();
      await emit(
        "agent.finished",
        {
          backend: roleConfig.backend,
          label,
          ok: result.exitCode === 0 && !result.aborted && !result.timedOut,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          chars: result.text.length,
          aborted: result.aborted,
          timedOut: result.timedOut,
        },
        { role, round },
      );

      if (signal.aborted) throw new CancelledError("Job cancelled");
      if (result.timedOut) throw new Error(`${label} timed out after ${timeoutMs}ms`);
      if (result.aborted) throw new Error(`${label} was aborted`);
      if (result.exitCode !== 0) {
        const detail = result.stderr?.trim() || result.text.trim();
        throw new Error(
          `${label} exited with code ${result.exitCode}${detail ? `: ${truncate(detail, 2_000)}` : ""}`,
        );
      }
      if (!result.text.trim()) throw new Error(`${label} returned no output`);
      return result.text.trim();
    };

    try {
      await setStatus("planning");

      const initial = await getWorkspaceSnapshot(job.workspace, this.config.agent.maxDiffChars);
      const plan = await runTurn(
        "planner",
        job.roles.planner,
        buildPlannerPrompt({
          goal: job.goal,
          workspace: job.workspace,
          snapshot: initial.summary,
        }),
        0,
        "planner",
      );
      await save({ plan });
      await emit("job.plan", { plan }, { role: "planner", round: 0 });

      let feedback: { summary: string; issues: string[] } | undefined;
      let round = 1;
      const reviews: ReviewVerdict[] = [];

      for (;;) {
        await setStatus("building");
        await save({ rounds: round });

        const beforeBuild = await getWorkspaceSnapshot(
          job.workspace,
          this.config.agent.maxDiffChars,
        );
        const transcript = formatTranscript(await this.store.readEvents(job.id));
        const builderText = await runTurn(
          "builder",
          job.roles.builder,
          buildBuilderPrompt({
            goal: job.goal,
            workspace: job.workspace,
            plan,
            snapshot: beforeBuild.summary,
            transcript,
            round,
            feedback,
          }),
          round,
          "builder",
        );

        const afterBuild = await getWorkspaceSnapshot(
          job.workspace,
          this.config.agent.maxDiffChars,
        );
        await emit(
          "job.diff",
          {
            isGit: afterBuild.isGit,
            status: truncate(afterBuild.status, 8_000),
            diffStat: truncate(afterBuild.diffStat, 12_000),
            summary: afterBuild.summary,
            builderSummary: builderText,
          },
          { round },
        );

        await setStatus("reviewing");
        const reviewRound = round;
        const reviewResults = await Promise.allSettled(
          job.roles.reviewers.map(async (roleConfig, index) => {
            const label = roleConfig.label ?? `reviewer-${index + 1}`;
            const text = await runTurn(
              "reviewer",
              roleConfig,
              buildReviewerPrompt({
                goal: job.goal,
                workspace: job.workspace,
                plan,
                snapshot: afterBuild.summary,
                transcript,
                round: reviewRound,
                index: index + 1,
                total: job.roles.reviewers.length,
              }),
              reviewRound,
              label,
            );
            const verdict = parseReview(text);
            verdict.role = "reviewer";
            verdict.label = label;
            verdict.round = reviewRound;
            await emit(
              "review.verdict",
              {
                decision: verdict.decision,
                summary: verdict.summary,
                issues: verdict.issues,
                label,
              },
              { role: "reviewer", round: reviewRound },
            );
            return verdict;
          }),
        );

        const failures = reviewResults.filter(
          (result): result is PromiseRejectedResult => result.status === "rejected",
        );
        if (failures.length > 0) {
          const first = failures[0].reason;
          throw first instanceof Error ? first : new Error(String(first));
        }

        const roundReviews = reviewResults.map(
          (result) => (result as PromiseFulfilledResult<ReviewVerdict>).value,
        );
        reviews.push(...roundReviews);

        if (allApproved(roundReviews)) {
          const summary = roundReviews.map((review) => review.summary).join(" ");
          const result: JobResult = {
            summary: summary || "Approved",
            rounds: round,
            reviews,
            plan,
          };
          await save({ status: "approved", result, rounds: round });
          await emit(
            "job.completed",
            {
              status: "approved",
              summary: result.summary,
              rounds: round,
              reviews: roundReviews.map((review) => ({
                label: review.label,
                decision: review.decision,
                summary: review.summary,
                issues: review.issues,
              })),
            },
            { round },
          );
          await flush();
          return current;
        }

        feedback = consolidateReviews(roundReviews);

        if (round >= job.maxReviewRounds) {
          const result: JobResult = {
            summary: "Review budget exhausted",
            rounds: round,
            reviews,
            plan,
          };
          const error = `Review budget exhausted after ${round} round(s). ${truncate(feedback.summary, 1_500)}`;
          await save({ status: "failed", result, error, rounds: round });
          await emit(
            "job.failed",
            {
              error,
              phase: "reviewing",
              issues: feedback.issues,
              summary: feedback.summary,
              reviews: roundReviews.length,
            },
            { round },
          );
          await flush();
          return current;
        }

        await setStatus("revising");
        round += 1;
      }
    } catch (error) {
      await flush();
      const cancelled =
        signal.aborted || error instanceof CancelledError || isCancellation(error);
      const message = error instanceof Error ? error.message : String(error);

      if (cancelled) {
        const reason = message || "Job cancelled";
        await save({ status: "cancelled", error: reason });
        await emit("job.cancelled", { reason, phase: current.status });
      } else {
        await save({ status: "failed", error: message });
        await emit("job.failed", { error: message, phase: current.status });
      }
      await flush();
      return current;
    }
  }
}

function isCancellation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  const issues = uniqueStrings([error.name, message]);
  return issues.some((value) => value.includes("cancel") || value.includes("abort"));
}
