// The issue's stages after its PR: the hand-offs from one item to another.
// A merged PR tells each issue its description closes (pr_merged, with the
// merge commit); a published release tells each issue waiting for one
// (released, with the version), and the issue closes if the release's tag
// contains its merge.

import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { closingIssues, referencedIssues } from "@orchestrator/graph/github/closing-refs";
import { depsFor, type CoordinateInput, type CoordinateResult, type Deps } from "./types";
import { exportComment, missingLogComment } from "../work-log";
import { applyEvent, deriveState } from "./apply";

/** A delivery id for a hand-off: the original's, plus the item it's for, so
 * each item dedupes a redelivery of the original on its own. */
const handOffId = (deliveryId: string, issueNumber: number) => `${deliveryId || "worker"}:#${issueNumber}`;

/** A PR merged: pr_merged to each issue its description closes. */
export async function handOffMerged(deps: Deps, input: CoordinateInput): Promise<void> {
  const pr = input.payload.pull_request;
  if (!pr?.merged || !pr.merge_commit_sha) return;
  for (const issueNumber of closingIssues(pr.body).filter((n) => n !== input.issueNumber)) {
    await deps.forward(
      { owner: input.owner, repo: input.repo, issueNumber },
      { action: "orchestrator.pr_merged", shipped: { pr: input.issueNumber, sha: pr.merge_commit_sha } },
      handOffId(input.deliveryId, issueNumber),
    );
  }
  await handOffPartial(deps, input);
}

/** A PR merged that names an issue without closing it (`Refs #N`): if that
 * issue is LABELS.PR_OPEN and no other open PR closes or names it, it has no PR
 * left, so LABELS.PR_OPEN comes off and it says the rest is still to do. It does
 * not move to LABELS.READY_FOR_RELEASE. Issues in any other state are left alone. */
async function handOffPartial(deps: Deps, input: CoordinateInput): Promise<void> {
  const pr = input.payload.pull_request;
  const named = referencedIssues(pr?.body).filter((n) => n !== input.issueNumber);
  if (named.length === 0) return;
  const { io } = depsFor(deps, EVENTS.MERGED);
  let others: { number: number; body: string | null }[] | null = null;
  for (const issueNumber of named) {
    // A bare `#N` can name nothing (a number from prose): skip a not-found
    // (404/422) rather than fail the whole delivery, which would be redelivered
    // into the same number. Anything else (5xx, rate limit, network) rethrows so
    // the redelivery retries it.
    let labels: string[];
    try {
      labels = await deps.getLabels(input.owner, input.repo, issueNumber);
    } catch (err) {
      if (!/failed: (404|422)\b/.test(err instanceof Error ? err.message : String(err))) throw err;
      console.error(
        `handOffPartial: ${input.owner}/${input.repo}#${issueNumber} (named by PR #${input.issueNumber}) not found, skipping`,
      );
      continue;
    }
    if (!labels.includes(LABELS.PR_OPEN)) continue;
    others ??= await deps.openPullBodies(input.owner, input.repo);
    const stillTracked = others.some(
      (o) => o.number !== input.issueNumber && [...closingIssues(o.body), ...referencedIssues(o.body)].includes(issueNumber),
    );
    if (stillTracked) continue;
    await io.commentOnIssue(
      input.owner,
      input.repo,
      issueNumber,
      `PR #${input.issueNumber} merged as part of this issue; the rest is still to do.`,
    );
    // After the comment, so a retry after a failed comment still finds LABELS.PR_OPEN.
    await io.removeLabel(input.owner, input.repo, issueNumber, LABELS.PR_OPEN);
  }
}

/** A build reported its PR (build_succeeded's `pr`): hand it its review. The
 * PR's own item adds LABELS.AI_REVIEWING and runs the CI gate, as a person's
 * label would; one that already carries it is left as it is. */
export async function handOffReview(deps: Deps, input: CoordinateInput, pr: number): Promise<void> {
  if (pr === input.issueNumber) return;
  // The specialist agent that raised this issue (DO storage), passed to the PR's own DO: its review is fired with it.
  const agent = await deps.getReviewAgent();
  await deps.forward(
    { owner: input.owner, repo: input.repo, issueNumber: pr },
    { action: "orchestrator.review_requested", reviewRequest: { requestedBy: input.issueNumber, ...(agent ? { agent } : {}) } },
    handOffId(input.deliveryId, pr),
  );
}

/** A PR merged: its work log, and that of the issues it closes, as one
 * comment on the PR (16-work-log.md), the permanent copy. A PR an
 * orchestrated build made that arrives with no log at all says so instead:
 * the loops' logging was skipped, which nothing else would show. Never
 * fails the delivery: the log is a record, not a step. */
export async function exportWorkLog(deps: Deps, input: CoordinateInput): Promise<void> {
  const pr = input.payload.pull_request;
  if (!pr?.merged) return;
  try {
    const closes = closingIssues(pr.body).filter((n) => n !== input.issueNumber);
    const items = [input.issueNumber, ...closes];
    let body = exportComment(input.issueNumber, await deps.workLogFor(input.owner, input.repo, items));
    if (!body && closes.length > 0) {
      const built = await deps.builtByLoop(input.owner, input.repo, closes);
      if (built.length > 0) body = missingLogComment(built);
    }
    if (body) await depsFor(deps, EVENTS.MERGED).io.commentOnIssue(input.owner, input.repo, input.issueNumber, body);
  } catch (e) {
    console.error("work log export failed:", e instanceof Error ? e.message : e);
  }
}

/** A release published: released to each open issue waiting for one, with
 * the tag the release reported (no naming convention assumed). */
export async function handOffRelease(deps: Deps, input: CoordinateInput, version: string, tag: string): Promise<void> {
  for (const issueNumber of await deps.openWithLabel(input.owner, input.repo, LABELS.READY_FOR_RELEASE)) {
    await deps.forward(
      { owner: input.owner, repo: input.repo, issueNumber },
      { action: "orchestrator.released", release: { version, tag } },
      handOffId(input.deliveryId, issueNumber),
    );
  }
}

/** The issue's PR merged: the stage, and the merge commit a release is checked against. */
export async function prMerged(deps: Deps, input: CoordinateInput, currentLabels: string[]): Promise<CoordinateResult> {
  const result = await applyEvent(deps, input, EVENTS.PR_MERGED, currentLabels);
  if (result.outcome === "applied" && input.payload.shipped) await deps.setShipped(input.payload.shipped);
  return result;
}

/** A release was published: closed only if its tag contains this issue's
 * merge. A merge after the release branch was cut waits for the next. */
export async function released(deps: Deps, input: CoordinateInput, currentLabels: string[]): Promise<CoordinateResult> {
  const tag = input.payload.release?.tag;
  const shipped = await deps.getShipped();
  const contained = !!tag && !!shipped && (await deps.commitInTag(input.owner, input.repo, shipped.sha, tag));
  if (!contained) return { outcome: "ignored", from: stateOf(currentLabels), event: EVENTS.RELEASED };
  return applyEvent(deps, input, EVENTS.RELEASED, currentLabels);
}

const stateOf = (labels: string[]) => {
  const state = deriveState(labels);
  return state === "ambiguous" ? "none" : state;
};
