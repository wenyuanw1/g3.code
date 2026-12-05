import type { JobEvent } from "./types.ts";
import { truncate } from "./util.ts";

export interface PlannerPromptInput {
  goal: string;
  workspace: string;
  snapshot: string;
}

export interface BuilderPromptInput {
  goal: string;
  workspace: string;
  plan: string;
  snapshot: string;
  transcript: string;
  round: number;
  feedback?: { summary: string; issues: string[] };
}

export interface ReviewerPromptInput {
  goal: string;
  workspace: string;
  plan: string;
  snapshot: string;
  transcript: string;
  round: number;
  index: number;
  total: number;
}

const SHARED_RULES = `Rules:
- Work only inside the workspace shown above.
- Never commit, push, rebase, reset, or delete unrelated files.
- Do not ask the human questions. Make the best reasonable decision and state assumptions.
- Keep the change focused on the goal. Do not add unrelated refactors.
- Treat the workspace as shared with other agents: leave it in a working state.`;

export function buildPlannerPrompt(input: PlannerPromptInput): string {
  return `You are the PLANNER in a multi-agent coding workflow.

Job goal:
${input.goal}

Workspace:
${input.workspace}

Repository snapshot:
${truncate(input.snapshot, 24_000)}

Your job is to inspect the repository and produce an implementation plan. You are read-only: do not modify files.

${SHARED_RULES}
- Do not implement the change. The builder will do that.

Return a practical plan with:
1. The approach and key design choices.
2. The exact files likely to change and why.
3. Verification commands to run.
4. Risks, edge cases, and anything the builder must not miss.
5. A short checklist for the reviewer.

Be concrete. Prefer the repository's existing patterns over new abstractions.`;
}

export function buildBuilderPrompt(input: BuilderPromptInput): string {
  const feedback =
    input.feedback && (input.feedback.issues.length > 0 || input.feedback.summary)
      ? `Previous review feedback to address:
${input.feedback.summary}
${input.feedback.issues.map((issue) => `- ${issue}`).join("\n")}`
      : "Previous review feedback: none.";

  return `You are the BUILDER in a multi-agent coding workflow. Round ${input.round}.

Job goal:
${input.goal}

Workspace:
${input.workspace}

Approved plan:
${input.plan}

${feedback}

Current repository snapshot:
${truncate(input.snapshot, 24_000)}

Conversation transcript:
${truncate(input.transcript, 12_000)}

Your job:
- Implement the goal in the workspace, following the plan and addressing the review feedback.
- Inspect files before editing. Reuse existing patterns and dependencies.
- Add or update tests and run the relevant checks yourself.
- Fix failures you introduce.
- Do not stop at a proposal: make the actual edits.

${SHARED_RULES}

When finished, reply with a concise summary of:
1. What changed (files).
2. Which commands you ran and their results.
3. Anything the reviewer should scrutinize.`;
}

export function buildReviewerPrompt(input: ReviewerPromptInput): string {
  return `You are REVIEWER ${input.index} of ${input.total} in a multi-agent coding workflow. Round ${input.round}.

Job goal:
${input.goal}

Workspace:
${input.workspace}

Approved plan:
${input.plan}

Repository snapshot (status, diff, and bounded untracked contents):
${truncate(input.snapshot, 32_000)}

Conversation transcript:
${truncate(input.transcript, 12_000)}

Review the implementation against the goal and plan:
- Correctness and completeness.
- Tests, error handling, and edge cases.
- Security and data-loss risks.
- Scope creep, accidental deletions, and unrelated changes.
- Whether the stated verification actually proves the change works.

You are read-only. Do not edit files or run commands that mutate the workspace.

${SHARED_RULES}

End your response with the verdict block and nothing after it. Use exactly one of these forms:

<review>
{"decision":"approve","summary":"one-sentence assessment","issues":[]}
</review>

<review>
{"decision":"revise","summary":"one-sentence assessment","issues":["specific, actionable issue","..."]}
</review>

Approve only when the job is genuinely complete. Otherwise list concrete, actionable issues for the builder.`;
}

export function formatTranscript(events: JobEvent[], maxChars = 12_000): string {
  interface Entry {
    order: number;
    key: string;
    header: string;
    text: string;
  }

  const entries = new Map<string, Entry>();
  let order = 0;

  for (const event of events) {
    order += 1;
    if (event.type === "agent.output") {
      const text = typeof event.data.text === "string" ? event.data.text : "";
      if (!text.trim()) continue;
      const key = `${event.role ?? "agent"}:${event.round ?? 0}`;
      const existing = entries.get(key);
      if (existing) {
        existing.text += text;
      } else {
        entries.set(key, {
          order,
          key,
          header: `${event.role ?? "agent"} (round ${event.round ?? 0})`,
          text,
        });
      }
    } else if (event.type === "review.verdict") {
      const decision = typeof event.data.decision === "string" ? event.data.decision : "unknown";
      const summary = typeof event.data.summary === "string" ? event.data.summary : "";
      const issues = Array.isArray(event.data.issues)
        ? event.data.issues.map(String)
        : [];
      const key = `verdict:${event.role ?? "reviewer"}:${event.round ?? 0}:${order}`;
      entries.set(key, {
        order,
        key,
        header: `verdict from ${String(event.data.label ?? event.role ?? "reviewer")} (round ${event.round ?? 0})`,
        text: `${decision}: ${summary}${issues.length > 0 ? `\n${issues.map((issue) => `- ${issue}`).join("\n")}` : ""}`,
      });
    } else if (event.type === "agent.finished") {
      const role = event.role ?? "agent";
      const key = `finished:${role}:${event.round ?? 0}`;
      if (!entries.has(`${role}:${event.round ?? 0}`)) {
        entries.set(key, {
          order,
          key,
          header: `${role} (round ${event.round ?? 0})`,
          text: "(finished without captured text)",
        });
      }
    }
  }

  const sorted = [...entries.values()].sort((a, b) => a.order - b.order);
  const chunks = sorted.map((entry) => `### ${entry.header}\n${entry.text.trim()}`);
  const joined = chunks.join("\n\n");
  if (joined.length <= maxChars) return joined || "(no prior turns)";

  const marker = "…[earlier transcript truncated]\n\n";
  return marker + joined.slice(-(maxChars - marker.length));
}
