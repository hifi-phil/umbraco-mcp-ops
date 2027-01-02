// The real aggregation from-github.ts's check_suite.completed case always
// deferred: "this table has no rule consuming a bare checks_passed/failed
// event today... kept here as the aggregation point once/if CI-driving
// moves out of the loop and into something the reducer watches directly."
// For merge-flow specifically, that time has come — MERGE_GATE_FAILED_SOFT/
// HARD need deciding from several independently-fetched facts (the full
// check-run list for the head SHA, not just the one check_suite payload
// that triggered the webhook; review state; mergeability), not a single
// webhook field. That's I/O, so it can't live in translate() (deliberately
// pure) — this file is the pure DECISION over already-fetched facts;
// worker/src/coordinate/webhook.ts's handleCheckSuiteCompleted does the fetching
// and calls this.
//
// Mirrors merge-flow/SKILL.md's real Step 2/Step 4 exactly for the three
// dimensions a check-suite completing actually motivates re-checking:
// - CI genuinely green (every check-run's conclusion, not just one suite)
// - human approval still holds (no unresolved "changes requested")
// - mergeable / no conflicts
// Deliberately excludes the fourth Step 2 gate ("right base") — that's a
// static PR property check_suite completing doesn't change or motivate
// re-checking; a PR on the wrong base was already wrong before any CI
// ran, so it's out of scope for this specific event-triggered path.

import type { LABELS } from "../constants/labels"; // for the {@link LABELS.…} references in its doc comments

export type CheckRunStatus = "queued" | "in_progress" | "completed";
export type CheckRunConclusion =
  | "success"
  | "failure"
  | "neutral"
  | "cancelled"
  | "skipped"
  | "timed_out"
  | "action_required"
  | null;

export type CheckRun = { status: CheckRunStatus; conclusion: CheckRunConclusion; name?: string };

// Deliberately simplified vs. github-ops's real "Get reviews + review
// comments" operation: this takes the single most recent review's state
// across all reviewers, not each reviewer's own latest state collapsed
// individually. A reasonable approximation (the most recent submission is
// usually what a maintainer means to have stand), not exact parity —
// flagged rather than silently assumed identical.
export type LatestReviewState = "approved" | "changes_requested" | "commented" | "none";

export type MergeGateFacts = {
  // The commit the check runs are for, so a green re-fire happens once per
  // commit. Absent in older fakes; nothing is re-fired without it.
  headSha?: string;
  checkRuns: readonly CheckRun[];
  latestReviewState: LatestReviewState;
  mergeable: boolean | null; // null = GitHub is still computing it
};

const NON_FAILING_CONCLUSIONS: readonly CheckRunConclusion[] = ["success", "neutral", "skipped"];

/**
 * One rule for "this check run is done": GitHub sometimes leaves a finished
 * run at `status: "in_progress"` while it already carries a `conclusion`
 * (and `completed_at`), so a conclusion counts as finished whatever the status
 * says. No conclusion and a status other than "completed" is still running.
 */
export function isCheckFinished(c: { status: CheckRunStatus | string; conclusion?: CheckRunConclusion | string }): boolean {
  return c.status === "completed" || (c.conclusion !== null && c.conclusion !== undefined);
}

/** Names of the completed checks that failed, for the rework hand-off
 * comment ("unnamed check" when GitHub didn't send one). */
export function failedCheckNames(facts: MergeGateFacts): string[] {
  return facts.checkRuns
    .filter((c) => isCheckFinished(c) && !NON_FAILING_CONCLUSIONS.includes(c.conclusion))
    .map((c) => c.name ?? "unnamed check");
}

export type MergeGateOutcome = "still_pending" | "soft" | "hard" | null;

/**
 * null means the gate genuinely passes right now — not this function's
 * job to report (merge-flow's own Step 3 does the actual merge; the
 * reducer only ever needs to hear about a *failure*).
 */
/**
 * The blocks that need a human, checked on their own, without waiting for
 * CI: used when {@link LABELS.AUTO_MERGING} is added (CI is usually still running then) and
 * to word the block comment. null also covers "mergeable not computed yet":
 * too early to call a conflict, so it isn't treated as one.
 */
export function hardBlockReason(facts: MergeGateFacts): "merge conflict" | "changes requested" | null {
  if (facts.mergeable === false) return "merge conflict";
  if (facts.latestReviewState === "changes_requested") return "changes requested";
  return null;
}

export function deriveMergeGateOutcome(facts: MergeGateFacts): MergeGateOutcome {
  if (facts.checkRuns.some((c) => !isCheckFinished(c))) return "still_pending";
  if (facts.mergeable === null) return "still_pending";

  // Hard: needs a human, per Step 4's own two named cases.
  if (facts.mergeable === false) return "hard";
  if (facts.latestReviewState === "changes_requested") return "hard";

  // Soft: a required check genuinely failed — retryable, leave the label on.
  const anyCheckFailed = facts.checkRuns.some((c) => !NON_FAILING_CONCLUSIONS.includes(c.conclusion));
  if (anyCheckFailed) return "soft";

  return null;
}
