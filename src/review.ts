import type { ReviewVerdict } from "./types.ts";
import { truncate, uniqueStrings } from "./util.ts";

const APPROVE = /^(approve|approved|lgtm|pass|passed|ship|ship it|no changes)$/i;
const REVISE =
  /^(revise|revision|request[ _-]?changes|changes[ _-]?requested|reject|rejected|block|blocked|fail|failed)$/i;

export function parseReview(text: string): ReviewVerdict {
  const raw = text.trim();
  const blocks = [...raw.matchAll(/<review>([\s\S]*?)<\/review>/gi)];
  const lastBlock = blocks.length > 0 ? blocks[blocks.length - 1][1] : undefined;

  if (lastBlock !== undefined) {
    const candidate = stripFences(lastBlock).trim();
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const decision = normalizeDecision(record.decision) ?? inferFromKeywords(raw);
        if (decision) {
          return {
            decision,
            summary:
              typeof record.summary === "string" && record.summary.trim() !== ""
                ? record.summary.trim()
                : decision === "approve"
                  ? "Approved"
                  : "Changes requested",
            issues: normalizeIssues(record.issues),
            raw: truncate(raw, 8_000),
          };
        }
      }
    } catch {
      // Fall through to the keyword heuristic below.
    }
  }

  const decision = inferFromKeywords(raw);
  if (decision) {
    return {
      decision,
      summary: firstMeaningfulLine(raw) || (decision === "approve" ? "Approved" : "Changes requested"),
      issues: decision === "revise" ? extractBullets(raw) : [],
      raw: truncate(raw, 8_000),
    };
  }

  return {
    decision: "revise",
    summary: "Reviewer did not return a structured verdict; treating this as changes requested.",
    issues: [
      "Reviewer output was missing a valid <review>{\"decision\":\"approve|revise\"}</review> block.",
    ],
    raw: truncate(raw, 8_000),
  };
}

function stripFences(value: string): string {
  return value
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
}

function normalizeDecision(value: unknown): "approve" | "revise" | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  if (APPROVE.test(normalized)) return "approve";
  if (REVISE.test(normalized)) return "revise";
  return null;
}

function inferFromKeywords(text: string): "approve" | "revise" | null {
  const lastLines = text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-20)
    .join("\n");

  if (/\b(request(?:ed)? changes|changes requested|revise|revision required|do not approve|block(?:ed|ing)? (?:this|the) (?:change|pr|patch))\b/i.test(lastLines)) {
    return "revise";
  }
  if (/\b(approve|approved|lgtm|looks good to me|ship it|no (?:blocking )?issues)\b/i.test(lastLines)) {
    return "approve";
  }
  return null;
}

function normalizeIssues(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    return uniqueStrings(
      value.map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") return JSON.stringify(item);
        return String(item);
      }),
    );
  }
  if (typeof value === "string") {
    return value
      .split(/\n+/)
      .map((line) => line.replace(/^\s*[-*]\s*/, ""))
      .filter((line) => line.trim() !== "");
  }
  return [String(value)];
}

function extractBullets(text: string): string[] {
  const issues = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^[-*]\s+/.test(line))
    .map((line) => line.replace(/^[-*]\s+/, "").trim())
    .filter(Boolean);
  return uniqueStrings(issues).slice(0, 20);
}

function firstMeaningfulLine(text: string): string {
  for (const line of text.split("\n")) {
    const clean = line.replace(/<[^>]+>/g, "").trim();
    if (clean && !clean.startsWith("```")) return truncate(clean, 300);
  }
  return "";
}

export function consolidateReviews(reviews: ReviewVerdict[]): {
  summary: string;
  issues: string[];
} {
  const seen = new Set<string>();
  const issues: string[] = [];
  for (const review of reviews) {
    const label = review.label ?? review.role ?? "reviewer";
    for (const issue of review.issues) {
      const key = issue.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      issues.push(`[${label}] ${issue}`);
    }
  }
  const summary = reviews
    .map((review) => `${review.label ?? review.role ?? "reviewer"}: ${review.summary}`)
    .join("\n");
  return {
    summary: truncate(summary || "Changes requested", 4_000),
    issues,
  };
}

export function allApproved(reviews: ReviewVerdict[]): boolean {
  return reviews.length > 0 && reviews.every((review) => review.decision === "approve");
}
