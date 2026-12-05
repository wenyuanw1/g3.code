import assert from "node:assert/strict";
import test from "node:test";
import { allApproved, consolidateReviews, parseReview } from "../src/review.ts";

test("parseReview reads a structured approval", () => {
  const verdict = parseReview('Looks good.\n<review>{"decision":"approve","summary":"Ready","issues":[]}</review>');
  assert.equal(verdict.decision, "approve");
  assert.equal(verdict.summary, "Ready");
  assert.deepEqual(verdict.issues, []);
});

test("parseReview reads a fenced revision request", () => {
  const verdict = parseReview(`Please fix these.

<review>
\`\`\`json
{"decision":"revise","summary":"Missing test","issues":["Add a test","Handle empty input"]}
\`\`\`
</review>`);
  assert.equal(verdict.decision, "revise");
  assert.deepEqual(verdict.issues, ["Add a test", "Handle empty input"]);
});

test("parseReview falls back to keywords", () => {
  assert.equal(parseReview("LGTM, ship it").decision, "approve");
  assert.equal(parseReview("I request changes: the test does not cover the bug.").decision, "revise");
});

test("parseReview never silently approves malformed output", () => {
  const verdict = parseReview("I have thoughts but no verdict.");
  assert.equal(verdict.decision, "revise");
  assert.match(verdict.issues[0], /missing a valid/i);
});

test("allApproved requires every reviewer to approve", () => {
  const approve = parseReview('<review>{"decision":"approve","summary":"ok","issues":[]}</review>');
  const revise = parseReview('<review>{"decision":"revise","summary":"no","issues":["x"]}</review>');
  assert.equal(allApproved([approve, approve]), true);
  assert.equal(allApproved([approve, revise]), false);
  assert.equal(allApproved([]), false);
});

test("consolidateReviews deduplicates and labels issues", () => {
  const feedback = consolidateReviews([
    {
      decision: "revise",
      summary: "needs work",
      issues: ["Add a test"],
      label: "reviewer-1",
    },
    {
      decision: "revise",
      summary: "also needs work",
      issues: ["add a test", "Handle errors"],
      label: "reviewer-2",
    },
  ]);
  assert.equal(feedback.issues.length, 2);
  assert.match(feedback.issues[0], /reviewer-1/);
  assert.match(feedback.issues[1], /reviewer-2/);
});
