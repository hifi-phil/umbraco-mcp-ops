// The review's gate (15-agent-splits.md): a PR in LABELS.AI_REVIEWING gets review-loop
// once its CI is green, rework-loop first if it's red. And the caps: CI
// fixes at caps.ciFixAttempts, the review's own findings at
// caps.botReviewReworks, then LABELS.AI_STUCK.

import { LABELS } from "@orchestrator/graph/constants/labels";
import { failedCheckNames, type MergeGateFacts } from "@orchestrator/graph/github/merge-gate";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { actorOf, DEPENDABOT, depsFor, REVIEW_ROUTINES, type Acting, type CoordinateInput, type CoordinateResult, type Deps, type IssueRef } from "./types";
import { applyEvent } from "./apply";
import { settledGateFacts } from "./merge-gate";

/**
 * Reads the PR's CI and moves it on: green fires review-loop, red hands it to
 * rework-loop, still running (or nothing reported yet) waits for the next
 * check suite to finish. Called when {@link LABELS.AI_REVIEWING} is added, each time a check
 * suite finishes, and by the sweep. A review already out leaves CI alone:
 * its verdict decides what's next.
 */
export async function reviewGate(deps: Deps, input: IssueRef & Acting, currentLabels: string[]): Promise<CoordinateResult> {
  const pending = (await deps.getPendingFire())?.run;
  if (pending && REVIEW_ROUTINES.has(pending)) {
    // Logged so a gate that was dropped (a lost fire or delivery) shows in D1,
    // not only the ones that fired.
    await deps.logTransition({
      deliveryId: (input as Partial<CoordinateInput>).deliveryId || null,
      actor: actorOf(input),
      owner: input.owner,
      repo: input.repo,
      issueNumber: input.issueNumber,
      fromState: LABELS.AI_REVIEWING,
      event: "review_gate_skipped",
      toEffect: null,
      run: null,
      droppedReason: `a ${pending} fire is already pending`,
      mode: deps.enforced(EVENTS.REVIEW_CI_PASSED) ? "enforce" : "shadow",
    });
    return { outcome: "no_event" };
  }
  let facts = await deps.getMergeGateFacts(input.owner, input.repo, input.issueNumber);
  // A PR that conflicts with its base gets no CI at all (GitHub builds no
  // merge ref), so waiting for checks would wait for good: Forms #63 sat in
  // LABELS.AI_REVIEWING with no comment (#579). With no checks yet, let
  // `mergeable` settle before deciding it's only CI not having started.
  if (facts.checkRuns.length === 0 && facts.mergeable === null) facts = await settledGateFacts(deps, input);
  if (facts.mergeable === false) return handReviewToRework(deps, input, currentLabels, facts, "conflict");
  // No checks yet is "CI hasn't started", not "CI passed": a PR labelled the
  // moment it opens would otherwise be reviewed before CI ran.
  if (facts.checkRuns.length === 0 || facts.checkRuns.some((c) => c.status !== "completed")) return { outcome: "no_event" };
  if (failedCheckNames(facts).length > 0) return handReviewToRework(deps, input, currentLabels, facts, "ci");
  // A PR Dependabot opened gets its own reviewer (the bump and its changelog, not a diff review).
  const { author } = await deps.getPullDetails(input.owner, input.repo, input.issueNumber);
  return applyEvent(deps, input, author === DEPENDABOT ? EVENTS.REVIEW_CI_PASSED_DEPENDABOT : EVENTS.REVIEW_CI_PASSED, currentLabels);
}

/** What the PR is handed to rework for: its hand-off comment's opening, and
 * why it stops once the count is spent. */
const REWORK_REASON = {
  ci: {
    handOff: (failed: string) => `🔧 CI failing: ${failed}. Handing this to rework-loop to fix`,
    capped: (attempts: number, failed: string) => `CI is still failing after ${attempts} fix attempts (${failed})`,
  },
  conflict: {
    handOff: () => "🔀 This PR conflicts with its base, so CI can't run. Handing it to rework-loop to merge the base in and resolve the conflicts",
    capped: (attempts: number) => `the PR still conflicts with its base after ${attempts} fix attempts`,
  },
};

/** CI red, or a conflict with the base, under {@link LABELS.AI_REVIEWING}: rework-loop
 * fixes it (its push comes back to {@link LABELS.AI_REVIEWING}), up to caps.ciFixAttempts,
 * then {@link LABELS.AI_STUCK}. A conflict takes the same rule (REVIEW_CI_FAILED) and the
 * same count: the PR can't be reviewed until it's fixed, and its comment says which. */
async function handReviewToRework(
  deps: Deps,
  input: IssueRef & Acting,
  currentLabels: string[],
  facts: MergeGateFacts,
  why: keyof typeof REWORK_REASON,
): Promise<CoordinateResult> {
  const failed = failedCheckNames(facts).join(", ");
  const attempts = (await deps.getCiFix())?.attempts ?? 0;
  if (attempts >= deps.caps.ciFixAttempts) {
    return capReview(deps, input, currentLabels, REWORK_REASON[why].capped(attempts, failed));
  }
  const result = await applyEvent(deps, input, EVENTS.REVIEW_CI_FAILED, currentLabels);
  if (result.outcome === "applied") {
    await deps.setCiFix({ attempts: attempts + 1, pending: true, returnTo: LABELS.AI_REVIEWING });
    if (deps.enforced(EVENTS.REVIEW_CI_FAILED)) await deps.recordStatus(input, { kind: "rework", count: attempts + 1 });
    await depsFor(deps, EVENTS.REVIEW_CI_FAILED).io.commentOnIssue(
      input.owner,
      input.repo,
      input.issueNumber,
      `${REWORK_REASON[why].handOff(failed)} before the review (attempt ${attempts + 1} of ` +
        `${deps.caps.ciFixAttempts}); \`${LABELS.AI_REVIEWING}\` comes back when it pushes the fix. (Automatic, from the orchestrator.)`,
    );
  }
  return result;
}

/** review-loop found things to fix: a round for rework-loop, counted per PR,
 * up to caps.botReviewReworks, then {@link LABELS.AI_STUCK}. */
export async function reviewFindings(deps: Deps, input: IssueRef & Acting, currentLabels: string[]): Promise<CoordinateResult> {
  const rounds = ((await deps.getReviewLoop())?.botRounds ?? 0) + 1;
  const cap = deps.caps.botReviewReworks;
  if (rounds > cap) {
    return capReview(deps, input, currentLabels, `the review has asked for changes ${rounds - 1} times, the most it's given (${cap})`);
  }
  const result = await applyEvent(deps, input, EVENTS.REVIEW_FINDINGS, currentLabels);
  if (result.outcome === "applied") {
    await deps.setReviewLoop({ botRounds: rounds, fixPending: true });
    await depsFor(deps, EVENTS.REVIEW_FINDINGS).io.commentOnIssue(
      input.owner,
      input.repo,
      input.issueNumber,
      `🔍 Review round ${rounds} of ${cap} found things to fix: handing them to rework-loop; ` +
        `\`${LABELS.AI_REVIEWING}\` comes back when it pushes. (Automatic, from the orchestrator.)`,
    );
  }
  return result;
}

/** {@link LABELS.AI_REVIEWING} -> {@link LABELS.AI_STUCK} (the table's REWORK_CAP_REACHED rule), saying why. */
async function capReview(deps: Deps, input: IssueRef & Acting, currentLabels: string[], why: string): Promise<CoordinateResult> {
  const result = await applyEvent(deps, input, EVENTS.REWORK_CAP_REACHED, currentLabels);
  if (result.outcome === "applied") {
    await deps.setReworkExpired(false);
    await depsFor(deps, EVENTS.REWORK_CAP_REACHED).io.commentOnIssue(
      input.owner,
      input.repo,
      input.issueNumber,
      `🛑 Stopping: ${why}, so it's moved to \`${LABELS.AI_STUCK}\` for a person to look at. ` +
        `Re-add \`${LABELS.AI_REVIEWING}\` to try again; that starts fresh counts. (Automatic, from the orchestrator.)`,
    );
  }
  return result;
}
