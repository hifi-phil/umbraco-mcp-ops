// A GitHub webhook, one issue or PR: dedupe, translate, the CI-fix and
// merge-gate cases, then apply. Also a person's label edit the table ignores
// (manual_override), and check_suite.completed.

import { ALL_LABELS, LABELS } from "@orchestrator/graph/constants/labels";
import { reduce, type State } from "@orchestrator/graph/graph";
import { translate } from "@orchestrator/graph/github/from-github";
import { deriveMergeGateOutcome, failedCheckNames, hardBlockReason } from "@orchestrator/graph/github/merge-gate";
import { EVENTS, type Event } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { actorOf, depsFor, type CoordinateInput, type CoordinateResult, type Deps, type PullDetails } from "./types";
import { applyEvent, deriveState } from "./apply";
import { blockMerge, handToRework, settledGateFacts } from "./merge-gate";
import { reviewFindings, reviewGate } from "./review-gate";
import { exportWorkLog, handOffMerged, handOffRelease, handOffReview, prMerged, released } from "./stages";
import { releaseApproved, retryReleasePublish, trustedAuthor } from "./release";
import { mergeTriageTiered } from "./merge-triage";
import { buildTriageAfterDiscussion, buildTriageRated, buildTriageRequest } from "./build-triage";
import { agentReported, handToAgent } from "./agent";
import { agentRunOut, agentTriggered, handOffAgentTriggers } from "./agent-trigger";
import { agentDiscussRequest, agentDiscussRequested, agentNeedsPerson, agentPlanAgreed, discussionAgreed } from "./agent-discuss";
import { parseOutcomeArtifact } from "@orchestrator/graph/github/from-github";
import { alreadyApplied, logDeduped, rememberApplied, reportedOutcome } from "./outcome-dedupe";
import { safeRef, targetsDefaultBranch } from "./base-guard";

/**
 * The literal implementation of translate() -> reduce() -> labelOps() +
 * fire, given the labels actually present right now (re-read fresh every
 * time via deps.getLabels — see graph/github/to-github.ts's labelOps()
 * doc comment for why that matters). This function IS the reducer's real
 * decision path; everything graph/ built is exercised here for real.
 *
 * check_suite.completed is special-cased before translate() ever runs:
 * deciding MERGE_GATE_FAILED_SOFT/HARD needs facts translate() can't see
 * (the full check-run list, review state, mergeability — not just the one
 * check_suite payload) — that's I/O, so it can't live in the deliberately
 * pure translate(). See graph/github/merge-gate.ts.
 */
export async function coordinateWebhook(
  deps: Deps,
  input: CoordinateInput,
): Promise<CoordinateResult> {
  if (!input.deliveryId) return processWebhook(deps, input);

  // Claim the delivery before processing, so a duplicate arriving while
  // this one is mid-flight is dropped. But release the claim if processing
  // throws: GitHub redelivers with the SAME delivery id, and a claim left
  // behind by a failed attempt would dedupe that redelivery, losing the
  // event for good (found 30-09-2026: a redelivered 500 came back
  // "deduped").
  if (await deps.hasSeenDelivery(input.deliveryId)) return { outcome: "deduped" };
  await deps.markSeenDelivery(input.deliveryId);
  try {
    const result = await processWebhook(deps, input);
    // A scheduled agent fire (scheduler.ts) is one a day under one id, and
    // "deduped" there means "already fired". A drop (the labels moved
    // between its check and this read) or a hold fired nothing, so release the claim:
    // otherwise the next alarm reads "deduped" and records a run that never was.
    // The same holds for the id of an agent_triggered forward (<delivery>:agent:<id>): a drop fired nothing, so its redelivery must be able to.
    if ((input.deliveryId.startsWith("agent:") || input.deliveryId.includes(":agent:")) && result.outcome !== "applied" && result.outcome !== "deduped") {
      await deps.unmarkSeenDelivery(input.deliveryId);
    }
    return result;
  } catch (e) {
    await deps.unmarkSeenDelivery(input.deliveryId);
    throw e;
  }
}

async function processWebhook(deps: Deps, input: CoordinateInput): Promise<CoordinateResult> {
  // Before the dedupe below: an agent's report is deduped where its run is, in the agent's own DO.
  const handed = await handToAgent(deps, input);
  if (handed) return handed;
  // An outcome can come twice: its comment, and the routine's explicit
  // outcome signal (routine-signal.ts, which comes through here too). The
  // first to apply is remembered against the fire it ended; the second is a
  // logged no-op.
  const reported = reportedOutcome(input.payload);
  // An agent's own signal was matched to its run by the token's id already (routine-signal.ts), so it is never the
  // other carrier: that check could take it for the comment of the run before.
  const bound = input.actor === "routine-signal" && input.agent !== undefined;
  if (reported && !bound && (await alreadyApplied(deps, reported))) return logDeduped(deps, input, reported);
  const pending = reported ? await deps.getPendingFire() : null;
  const result = await processEvent(deps, input);
  if (reported && result.outcome === "applied") {
    // Applied already: failing here would fail the delivery and apply it
    // again on redelivery. At worst its other carrier isn't deduped.
    try {
      await rememberApplied(deps, reported, pending);
    } catch (e) {
      console.error(`remembering ${reported.routine}'s ${reported.outcome} on #${input.issueNumber} failed:`, e instanceof Error ? e.message : e);
    }
  }
  // Merged (by anyone, labelled or not): the issues its description closes
  // move to their next stage. Failing in handOffMerged fails the delivery, so
  // it can be redelivered; each issue dedupes its hand-off. The agent hand-off
  // is contained: it must not cost the work-log export or the close below.
  if (input.payload.action === "pull_request.closed") {
    await handOffMerged(deps, input);
    try {
      await handOffAgentTriggers(deps, input);
    } catch (e) {
      // Not redelivered by GitHub, and not worth losing the work-log export or the close handling below.
      console.error(`handing off ${input.owner}/${input.repo}#${input.issueNumber}'s agent triggers failed:`, e instanceof Error ? e.message : e);
    }
    await exportWorkLog(deps, input);
  }
  // Closed by anyone (a merge, a person, a release): off the dashboard,
  // which shows open issues. Last, so the close's own rule (issue_closed is
  // a noop that would otherwise re-write the row) can't put it back.
  // It stays gone: a late outcome or a watchdog expiry on the closed issue
  // doesn't put it back (the DO remembers the close until it's reopened).
  if (input.payload.action === "issues.closed" || input.payload.action === "pull_request.closed") {
    await deps.recordStatus(input, { kind: "gone", closed: true });
    // A fire still deferred by the rate limit would start on a closed issue.
    if ((await deps.getPendingFire())?.deferUntil !== undefined) await deps.clearPendingFire();
  }
  if (input.payload.action === "issues.reopened" || input.payload.action === "pull_request.reopened") {
    await deps.recordStatus(input, { kind: "reopened" });
  }
  return result;
}

async function processEvent(deps: Deps, input: CoordinateInput): Promise<CoordinateResult> {
  if (input.payload.action === "check_suite.completed") {
    return handleCheckSuiteCompleted(deps, input);
  }
  // A new issue, on a repo with build triage switched on: handed to
  // build-triage when its author has write access and no lane is chosen yet.
  if (input.payload.action === "issues.opened") {
    const requested = await buildTriageRequest(deps, input);
    if (!requested) return { outcome: "no_event" };
    input = requested;
  }
  // A discussion ended (a person took LABELS.AI_DISCUSSING off): triage the agreed body.
  if (input.payload.action === "issues.unlabeled" && input.payload.label?.name === LABELS.AI_DISCUSSING) {
    input = (await buildTriageAfterDiscussion(deps, input)) ?? input;
  }
  // issue-discuss-loop spoke on an issue a specialist agent raised: the agent answers.
  if (input.payload.action === "issue_comment.created") {
    input = (await agentDiscussRequest(deps, input)) ?? input;
  }

  const botLogin = await deps.botLogin();
  let event = translate(input.payload, botLogin ? { botLogin } : {});
  const human = humanLabelChange(input.payload, botLogin);
  if (!event) return human ? logManualOverride(deps, input, human) : { outcome: "no_event" };
  // A label added to a closed issue starts nothing: a closed release issue
  // re-labelled would otherwise run (and merge) the whole release again
  // (e2e #826, 06-10-2026). Reopen it first to retry.
  if (input.payload.action === "issues.labeled" && input.payload.issue?.state === "closed") return { outcome: "closed_issue", event };

  // A label added to a closed or merged PR starts nothing and sets no state
  // label (#721): a rework on a merged PR has nothing to do, and its watchdog
  // then left LABELS.AI_STUCK on it. Logged with the reason; LABELS.AUTO_MERGING kept
  // on a merged PR as the record of the merge lands here too: no fire, no error.
  const pr = input.payload.pull_request;
  if (input.payload.action === "pull_request.labeled" && (pr?.merged || pr?.state === "closed")) {
    await deps.logTransition({
      deliveryId: input.deliveryId || null,
      actor: actorOf(input),
      owner: input.owner,
      repo: input.repo,
      issueNumber: input.issueNumber,
      fromState: "none",
      event,
      toEffect: null,
      run: null,
      droppedReason: pr.merged ? "pr merged" : "pr closed",
      mode: depsFor(deps, event).mode,
    });
    return { outcome: "closed_issue", event };
  }

  // These outcomes take a label off or swap it, so only a trusted author's
  // report counts (as for release_published).
  if (
    (event === EVENTS.REWORK_NO_CHANGE || event === EVENTS.MERGE_BLOCKED || event === EVENTS.DISCUSSION_CAPPED) &&
    !(await trustedAuthor(deps, input))
  ) {
    return { outcome: "no_event" };
  }

  // Fresh, per §3.4/to-github.ts's "never cache" principle -- and the one
  // set labelOps() below must see in full (including a label this event
  // itself just added), even though deriveState() below needs it filtered.
  let currentLabels = await deps.getLabels(input.owner, input.repo, input.issueNumber);
  // A comment is a reply only if it was made after LABELS.AI_DISCUSSING was last added:
  // the live labels already hold a label added straight after the comment, which
  // would start a second round alongside the label's own (umbraco-mcp-ops#649).
  // The delivery's own label snapshot can't tell: GitHub fills it at send time.
  if (event === EVENTS.DISCUSSION_REPLY && currentLabels.includes(LABELS.AI_DISCUSSING)) {
    const commentAt = input.payload.comment?.created_at;
    if (commentAt) {
      try {
        const labelledAt = await deps.getLabelAddedAt(input.owner, input.repo, input.issueNumber, LABELS.AI_DISCUSSING);
        // Same second counts as before: a real reply waits for a posted round.
        if (labelledAt && Date.parse(commentAt) <= Date.parse(labelledAt)) {
          currentLabels = currentLabels.filter((l) => l !== LABELS.AI_DISCUSSING);
        }
      } catch (e) {
        // Events unreadable: the live labels stand, so a hiccup never silences a reply.
        console.error(`reading when ${LABELS.AI_DISCUSSING} was added on ${input.owner}/${input.repo}#${input.issueNumber} failed:`, e instanceof Error ? e.message : e);
      }
    }
  }

  // A PR loop asked for on a PR into the default branch runs nothing (#578). A
  // build's hand-off to review is checked where it reads the PR, below.
  if (input.payload.action !== "orchestrator.review_requested") {
    const offBase = await wrongBaseGuard(deps, input, event, currentLabels);
    if (offBase) return offBase;
  }

  // A push by a rework this Worker started: for failing CI, back to
  // LABELS.AUTO_MERGING (or LABELS.AI_REVIEWING, if CI failed before the review); for the
  // review's findings, back to LABELS.AI_REVIEWING. Instead of just clearing
  // LABELS.AUTO_REWORKING, as a person's rework outside the review flow does
  // (one inside it sets fixPending in the LABELLED_AUTO_REWORKING block below).
  // rework_no_change is the same end, reported while the label is still on:
  // only meaningful (and only touching the CI-fix and review state) in a
  // rework state.
  const reworkState = deriveState(currentLabels);
  const reworkEnded =
    event === EVENTS.REWORK_NO_CHANGE
      ? reworkState === LABELS.AUTO_REWORKING || reworkState === LABELS.AI_STUCK
      : event === EVENTS.REWORK_PUSHED || event === EVENTS.UNLABELLED_AUTO_REWORKING;
  let reworkWasPending = false;
  // From LABELS.AI_STUCK a late push's pending flag is cleared only once the
  // label is off: if the write throws, the redelivery must still find it set.
  let clearAfterApply: (() => Promise<void>) | null = null;
  const lateFromStuck = event === EVENTS.REWORK_PUSHED && reworkState === LABELS.AI_STUCK;
  if (reworkEnded) {
    const ciFix = await deps.getCiFix();
    const reviewLoop = ciFix?.pending ? null : await deps.getReviewLoop();
    const reworkExpired = lateFromStuck && (await deps.getReworkExpired());
    reworkWasPending = Boolean(ciFix?.pending || reviewLoop?.fixPending || reworkExpired);
    if (ciFix?.pending) {
      // LABELS.AUTO_REWORKING removed without a push (nothing to fix) ends the CI-fix
      // too, so a later review rework isn't mistaken for one.
      // As below, only while the PR is still in rework: from LABELS.AI_STUCK
      // there is no CI_FIX_PUSHED rule, and the late push clears the label.
      if (event === EVENTS.REWORK_PUSHED && deriveState(currentLabels) === LABELS.AUTO_REWORKING) {
        event = ciFix.returnTo === LABELS.AI_REVIEWING ? EVENTS.REVIEW_FIX_PUSHED : EVENTS.CI_FIX_PUSHED;
      }
      const clear = () => deps.setCiFix({ ...ciFix, pending: false });
      if (lateFromStuck) clearAfterApply = clear;
      else await clear();
    } else if (reviewLoop?.fixPending) {
      // Only while the PR is still in rework: after the watchdog moved it to
      // LABELS.AI_STUCK a late push has no REVIEW_FIX_PUSHED rule to land on.
      if (event === EVENTS.REWORK_PUSHED && deriveState(currentLabels) === LABELS.AUTO_REWORKING) event = EVENTS.REVIEW_FIX_PUSHED;
      const clear = () => deps.setReviewLoop({ ...reviewLoop, fixPending: false });
      if (lateFromStuck) clearAfterApply = clear;
      else await clear();
    }
    if (reworkExpired) {
      const clearPending = clearAfterApply;
      clearAfterApply = async () => {
        await clearPending?.();
        await deps.setReworkExpired(false);
      };
    }
  }

  // A push to a PR in LABELS.AI_STUCK clears the label only as a late outcome:
  // a rework the watchdog gave up on that pushed after all. With no rework
  // pending it is a person's push, and the PR stays stuck (they leave through
  // LABELS.AI_REVIEWING, LABELS.AUTO_REWORKING or LABELS.AUTO_MERGING); it is
  // logged as dropped so it shows in the log.
  if (event === EVENTS.REWORK_PUSHED && !reworkWasPending && deriveState(currentLabels) === LABELS.AI_STUCK) {
    const io = depsFor(deps, event);
    await io.io.logTransition({
      deliveryId: input.deliveryId || null,
      actor: actorOf(input),
      owner: input.owner,
      repo: input.repo,
      issueNumber: input.issueNumber,
      fromState: LABELS.AI_STUCK,
      event,
      toEffect: null,
      run: null,
      droppedReason: `push with no rework pending: ${LABELS.AI_STUCK} stays on`,
      mode: io.mode,
    });
    return { outcome: "dropped_no_rule", from: LABELS.AI_STUCK, event };
  }

  // A push to a PR in LABELS.AUTO_MERGING: commits nobody approved, unless it is a
  // merge of the base into the approved head (merge-flow updating the branch).
  if (event === EVENTS.REWORK_PUSHED && deriveState(currentLabels) === LABELS.AUTO_MERGING) {
    return pushUnderAutoMerging(deps, input, currentLabels);
  }

  // A review rework round (LABELS.AUTO_REWORKING added by a reviewer: the Worker's own
  // label changes never arrive as events). Counted per PR; past
  // caps.reviewReworks it goes to a person instead of looping. A person
  // retrying from LABELS.AI_STUCK starts a fresh count.
  let restartReview = false;
  if (event === EVENTS.LABELLED_AUTO_REWORKING) {
    const before = deriveState(currentLabels.filter((l) => l !== LABELS.AUTO_REWORKING));
    const retry = await retryFromStuck(deps, before);
    // A person's rework on a PR from the review flow goes back to review after
    // its push, as a rework the review handed out does (REVIEW_FIX_PUSHED). From
    // LABELS.AI_STUCK that's only so when the PR was stuck in the review flow: a
    // findings round left review state, or its CI fixes returned to review. The graph
    // also reaches it from a rework cap or the watchdog elsewhere, and there the push
    // just clears the label. Read before the fresh count below clears the review's state. A
    // retry counts as from LABELS.AI_STUCK even once the label is off (retryFromStuck);
    // otherwise from "none" the PR isn't in the review flow now. A CI fix still pending
    // takes the CI-fix path on its push instead.
    const stuckInReview =
      retry &&
      ((await deps.getReviewLoop()) !== null || (await deps.getCiFix())?.returnTo === LABELS.AI_REVIEWING);
    const inReview = before === LABELS.READY_FOR_REVIEW || stuckInReview;
    if (before === "none" || retry) {
      const rounds = retry ? 1 : (await deps.getReviewReworks()) + 1;
      if (rounds > deps.caps.reviewReworks) return capReviewRework(deps, input, currentLabels, rounds - 1);
      await deps.setReviewReworks(rounds);
      // From LABELS.AI_STUCK, the review's own count starts fresh too.
      if (retry) {
        await deps.setReviewLoop(null);
        await deps.setReworkExpired(false);
      }
    }
    restartReview = inReview && !(await deps.getCiFix())?.pending;
    // Written before the rule runs, so a refused fire that is redelivered (the
    // labels then read "none") still sends the PR back to review on its push. From
    // LABELS.READY_FOR_REVIEW and LABELS.AI_STUCK the rule always exists, so it applies.
    if (restartReview) {
      await deps.setReviewLoop({ botRounds: 0, fixPending: true });
      await deps.setCiFix(null);
    }
  }

  // LABELS.AI_REVIEWING added (by the build or a person): the label, then the CI gate,
  // which fires review-loop now if CI is already green. From LABELS.AI_STUCK, both
  // the review's counts start fresh.
  if (event === EVENTS.LABELLED_AI_REVIEWING) {
    // A build's PR handed over (stages.ts's handOffReview): the label isn't
    // on yet, so the Worker adds it and carries on as for a person's label.
    // One already there was handled when it was added; a state with no rule
    // for it is logged as dropped, with nothing added.
    if (input.payload.action === "orchestrator.review_requested") {
      // The specialist agent the build was raised by, kept in this PR's DO before any early return
      // below, so it is there when review is already on, or the hand-off is later dropped or redelivered.
      const raisedBy = input.payload.reviewRequest?.agent;
      if (typeof raisedBy === "string" && raisedBy !== "") await deps.setReviewAgent(raisedBy);
      if (currentLabels.includes(LABELS.AI_REVIEWING)) {
        // On with nothing else tracked: either handled already (a review is
        // pending, below) or added by a delivery that failed before its rule
        // ran, which this redelivery completes. Anything else is left as it is.
        if (deriveState(currentLabels.filter((l) => l !== LABELS.AI_REVIEWING)) !== "none") return { outcome: "stale_label", event };
      } else {
        // Only an open PR is handed a review: the number comes from a
        // session's report, and a late or redelivered one can name a PR
        // that has since merged, or not a PR at all.
        // Only a 404 (no such PR) is a drop; any other read error throws, so the
        // delivery fails and is redelivered rather than losing the hand-off.
        const target = await deps.getPullDetails(input.owner, input.repo, input.issueNumber).catch((e) => {
          if (e instanceof Error && / failed: 404 /.test(e.message)) return null;
          throw e;
        });
        const io = depsFor(deps, event);
        const dropped = async (reason: string, from: State | null): Promise<CoordinateResult> => {
          await io.io.logTransition({
            deliveryId: input.deliveryId || null,
            actor: actorOf(input),
            owner: input.owner,
            repo: input.repo,
            issueNumber: input.issueNumber,
            fromState: from ?? "none",
            event,
            toEffect: null,
            run: null,
            droppedReason: reason,
            mode: io.mode,
          });
          return from ? { outcome: "dropped_no_rule", from, event } : { outcome: "stale_label", event };
        };
        if (!target) return dropped("review hand-off names no such pull request", null);
        if (!target.open) return dropped("review hand-off names a pull request that is not open", null);
        const offBase = await wrongBaseGuard(deps, input, event, currentLabels, target);
        if (offBase) return offBase;
        // Only a PR with nothing else tracked is handed a review: the other states
        // that have a rule for the label serve a person re-running a review.
        const state = deriveState(currentLabels);
        if (state === "ambiguous") return applyEvent(deps, input, event, currentLabels);
        if (state !== "none") return dropped(`review hand-off to a PR in state ${state}`, state);
        if (!reduce(state, event)) return applyEvent(deps, input, event, currentLabels);
        await depsFor(deps, event).io.addLabel(input.owner, input.repo, input.issueNumber, LABELS.AI_REVIEWING);
        currentLabels = [...currentLabels, LABELS.AI_REVIEWING];
      }
    }
    if (!currentLabels.includes(LABELS.AI_REVIEWING)) return { outcome: "stale_label", event };
    // The label's check suite can be handled first (CI finishing as it went
    // on) and have fired the review already. Applying the label's rule now
    // would clear that pending fire and fire a second review (e2e #729,
    // 05-10-2026), so the label is already handled.
    if ((await deps.getPendingFire())?.run === ROUTINES.REVIEW_LOOP) return { outcome: "stale_label", event };
    if (await retryFromStuck(deps, deriveState(currentLabels.filter((l) => l !== LABELS.AI_REVIEWING)))) {
      await deps.setReviewLoop(null);
      await deps.setCiFix(null);
      await deps.setReworkExpired(false);
    }
    const labelled = await applyEvent(deps, input, event, currentLabels);
    if (labelled.outcome !== "applied") return labelled;
    // What's on the PR now: the rule took off whichever state it came from,
    // LABELS.AI_STUCK, LABELS.AI_BLOCKED, LABELS.READY_FOR_REVIEW or
    // LABELS.AI_MERGE_TRIAGING (a person asking for another review of a passed PR). Leaving one in would read as
    // two states, and the gate would never fire the review.
    const now = currentLabels.filter((l) => l !== LABELS.AI_STUCK && l !== LABELS.AI_BLOCKED && l !== LABELS.READY_FOR_REVIEW && l !== LABELS.AI_MERGE_TRIAGING);
    const gated = await reviewGate(deps, input, now);
    return gated.outcome === "no_event" ? labelled : gated;
  }

  // review-loop's verdict. Findings are a counted round; a pass starts the
  // PR's next stage (LABELS.AUTO_MERGING) with fresh counts.
  if (event === EVENTS.REVIEW_FINDINGS && deriveState(currentLabels) === LABELS.AI_REVIEWING) {
    return reviewFindings(deps, input, currentLabels);
  }
  // The issue's stages after its PR (coordinate/stages.ts).
  if (event === EVENTS.PR_MERGED) return prMerged(deps, input, currentLabels);
  if (event === EVENTS.RELEASED) return released(deps, input, currentLabels);
  // The release split: the review passed (the Worker merges, then fires
  // release-publish), and release_published (from release-publish, or from
  // an agent that still publishes itself) closes the issue and hands
  // released to the issues it ships, with the tag it reported.
  if (event === EVENTS.RELEASE_APPROVED) return releaseApproved(deps, input, currentLabels);
  if (event === EVENTS.LABELLED_AUTO_RELEASING && (await deps.getReleaseMerged())) {
    if (!currentLabels.includes(LABELS.AUTO_RELEASING)) return { outcome: "stale_label", event };
    return retryReleasePublish(deps, input, currentLabels);
  }
  if (event === EVENTS.RELEASE_PUBLISHED) {
    // It closes issues: only a trusted author's report counts.
    if (!(await trustedAuthor(deps, input))) return { outcome: "no_event" };
    const published = await applyEvent(deps, input, event, currentLabels);
    const outcome = parseOutcomeArtifact(input.payload.comment?.body);
    if (published.outcome === "applied" && outcome?.outcome === "release_published") {
      await deps.setReleaseMerged(null);
      await handOffRelease(deps, input, outcome.version, outcome.tag ?? `v${outcome.version}`);
    }
    return published;
  }

  // merge-flow's own hard block: the swap and the reason, as the gate's.
  if (event === EVENTS.MERGE_BLOCKED) {
    const outcome = parseOutcomeArtifact(input.payload.comment?.body);
    if (outcome?.outcome !== "merge_blocked") return { outcome: "no_event" };
    return blockMerge(deps, input, currentLabels, outcome.reason.slice(0, 500), event);
  }

  // build_succeeded names the PR: it's handed its review once the issue's
  // own move applied (a retry after a failed hand-off applies again, and
  // each PR dedupes the hand-off).
  if (event === EVENTS.BUILD_SUCCEEDED && input.payload.action === "issue_comment.created") {
    const built = await applyEvent(deps, input, event, currentLabels);
    const outcome = parseOutcomeArtifact(input.payload.comment?.body);
    if (built.outcome === "applied" && outcome?.outcome === "build_succeeded" && (await trustedAuthor(deps, input))) {
      await handOffReview(deps, input, outcome.pr);
    }
    return built;
  }

  if (event === EVENTS.MERGE_TRIAGE_TIERED) return mergeTriageTiered(deps, input, currentLabels);
  if (event === EVENTS.AGENT_ISSUE_PROPOSED || event === EVENTS.AGENT_NOOP) return agentReported(deps, input, event, currentLabels);
  if (event === EVENTS.AGENT_TRIGGERED) return agentTriggered(deps, input, currentLabels);
  // An agent's runs on a repo are one at a time (agent-trigger.ts): the daily fire waits for a triggered run, and the other way round.
  if (event === EVENTS.AGENT_SCHEDULED && (await agentRunOut(deps))) {
    return { outcome: "held", reason: "an agent run is already out on this home issue" };
  }
  if (event === EVENTS.AGENT_DISCUSS_REQUESTED) return agentDiscussRequested(deps, input, currentLabels);
  if (event === EVENTS.DISCUSSION_AGREED) return discussionAgreed(deps, input, currentLabels);
  if (event === EVENTS.AGENT_PLAN_AGREED) return agentPlanAgreed(deps, input, currentLabels);
  if (event === EVENTS.AGENT_NEEDS_PERSON) return agentNeedsPerson(deps, input, currentLabels);
  if (event === EVENTS.BUILD_TRIAGE_RATED) return buildTriageRated(deps, input, currentLabels);

  if (event === EVENTS.REVIEW_PASSED) {
    // On a repo with triage switched on, a pass goes to merge-triage instead
    // of straight to a person (graph/merge-triage.ts).
    const passEvent = (await deps.mergeTriageControls()).on ? EVENTS.REVIEW_PASSED_MERGE_TRIAGE : event;
    const passed = await applyEvent(deps, input, passEvent, currentLabels);
    if (passed.outcome === "applied") {
      await deps.setReviewLoop(null);
      await deps.setCiFix(null);
      await deps.setReworkExpired(false);
    }
    return passed;
  }

  // LABELS.AUTO_MERGING added: check the PR before firing merge-flow. Reviews aren't
  // expected once the label is on, so this is where requested changes are
  // caught; conflicts are caught here and again each time CI finishes
  // (handleCheckSuiteCompleted). CI that has already failed goes straight
  // to rework.
  if (event === EVENTS.LABELLED_AUTO_MERGING) {
    // Run after LABELS.AUTO_MERGING has already gone (swapped out by CI finishing red
    // a moment earlier, found by e2e on PR #246), there's no gate left to check.
    if (!currentLabels.includes(LABELS.AUTO_MERGING)) return { outcome: "stale_label", event };
    // A human re-adding LABELS.AUTO_MERGING after LABELS.MERGE_BLOCKED, or
    // retrying from LABELS.AI_STUCK, starts a fresh count.
    const retry = await retryFromStuck(deps, deriveState(currentLabels.filter((l) => l !== LABELS.AUTO_MERGING)));
    if (currentLabels.includes(LABELS.MERGE_BLOCKED) || retry) await deps.setCiFix(null);
    // A retry that moves the PR on also ends a watchdog expiry's claim on the
    // next push, as the other loop labels' retries do. One that leaves it
    // LABELS.AI_STUCK (CI red with the label still on: no rule) keeps the claim.
    // The write runs after the labels moved, so a failed write is not repaired on
    // redelivery (the label is already off: stale_label). Accepted: whether the
    // retry moves the PR on is only known once the rule has applied, and clearing
    // early would drop the claim for a retry that stays stuck. The cost is a later
    // push read as the expired run's late outcome, until the next label move.
    const endExpiry = async (r: CoordinateResult) => {
      if (retry && r.outcome === "applied") await deps.setReworkExpired(false);
      return r;
    };
    const facts = await settledGateFacts(deps, input);
    // What the person approved is the head as this label event saw it (#594).
    const approved = input.payload.pull_request?.head_sha ?? facts.headSha ?? null;
    await deps.setApprovedHead(approved);
    const reason = hardBlockReason(facts) ?? unapprovedHeadReason(approved, facts.headSha);
    if (reason) return endExpiry(await blockMerge(deps, input, currentLabels, reason));
    if (deriveMergeGateOutcome(facts) === "soft") return endExpiry(await handToRework(deps, input, currentLabels, facts));
    return endExpiry(await applyEvent(deps, input, event, currentLabels));
  }

  const result = await applyEvent(deps, input, event, currentLabels);
  if (clearAfterApply && result.outcome === "applied") await clearAfterApply();
  // The Worker's own CI fix moves the approved head on: the person approved
  // merging once CI is green, and that push is what makes it green.
  const pushed = input.payload.pull_request?.head_sha;
  if (event === EVENTS.CI_FIX_PUSHED && result.outcome === "applied" && pushed) await deps.setApprovedHead(pushed);
  // Any other way out of AI_STUCK (a late rework outcome, a verdict) ends the
  // expiry's claim on the next push too. A no-op rule (a trigger label removed
  // while the PR stays stuck) leaves it, so it keeps the claim.
  if (reworkState === LABELS.AI_STUCK && result.outcome === "applied" && result.rule.to.kind !== "noop") {
    await deps.setReworkExpired(false);
  }
  if (restartReview && result.outcome === "applied") {
    try {
      await depsFor(deps, EVENTS.LABELLED_AUTO_REWORKING).io.commentOnIssue(
        input.owner,
        input.repo,
        input.issueNumber,
        `🔁 A person's rework on a PR in review: after its push this goes back to \`${LABELS.AI_REVIEWING}\`, with fresh review counts. (Automatic, from the orchestrator.)`,
      );
    } catch (e) {
      console.error("review restart comment failed", e);
    }
  }
  // A contextual event the table ignores here (say LABELS.AUTO_MERGING removed from
  // a LABELS.MERGE_BLOCKED PR) is still a person's edit worth a row.
  return result.outcome === "ignored" && human ? logManualOverride(deps, input, human, currentLabels) : result;
}

/** A loop label on a PR is a person's retry from LABELS.AI_STUCK: the label is
 * on, or the Worker left the PR there and nothing it applied since moved it
 * on. A person swapping LABELS.AI_STUCK for a loop label in one edit sends
 * two events, and the removal can be handled first (#580). */
async function retryFromStuck(deps: Deps, before: State | "ambiguous"): Promise<boolean> {
  return before === LABELS.AI_STUCK || (before === "none" && (await deps.getLeftStuck()));
}

/** The PR loops' trigger labels: each starts a loop on a PR's code. */
const PR_TRIGGER_LABEL: Partial<Record<Event, string>> = {
  [EVENTS.LABELLED_AI_REVIEWING]: LABELS.AI_REVIEWING,
  [EVENTS.LABELLED_AUTO_REWORKING]: LABELS.AUTO_REWORKING,
  [EVENTS.LABELLED_AUTO_MERGING]: LABELS.AUTO_MERGING,
};

/**
 * #578: before a PR loop runs (a person's trigger label, or a build's PR
 * handed to review), check the PR's base. On the repo's default branch, WRONG_BASE moves
 * the PR to {@link LABELS.AI_STUCK} in place of the label's own rule, the
 * trigger label comes off, and a comment says why. Null when the guard
 * doesn't apply (another event, a stale label, not an open PR) or the base
 * isn't the default branch, so the event carries on as before.
 */
async function wrongBaseGuard(
  deps: Deps,
  input: CoordinateInput,
  event: Event,
  currentLabels: string[],
  known?: PullDetails,
): Promise<CoordinateResult | null> {
  const trigger = PR_TRIGGER_LABEL[event];
  if (!trigger) return null;
  // A person's label already gone is stale: the event's own path says so.
  if (!known && !currentLabels.includes(trigger)) return null;
  // A 404 (not a PR) is left to the event's own path; any other read error
  // throws, so the delivery is redelivered rather than skipping the check.
  const pr =
    known ??
    (await deps.getPullDetails(input.owner, input.repo, input.issueNumber).catch((e) => {
      if (e instanceof Error && / failed: 404 /.test(e.message)) return null;
      throw e;
    }));
  if (!pr?.open) return null;
  if (!targetsDefaultBranch(pr)) return null;

  const before = currentLabels.filter((l) => l !== trigger);
  const result = await applyEvent(deps, input, EVENTS.WRONG_BASE, before);
  if (result.outcome !== "applied") return result;
  const { io } = depsFor(deps, EVENTS.WRONG_BASE);
  // Comment first, trigger label last: if the comment throws, the redelivery
  // still sees the trigger label and re-runs the guard (WRONG_BASE from
  // AI_STUCK is a valid, repeatable transition).
  await io.commentOnIssue(
    input.owner,
    input.repo,
    input.issueNumber,
    `🛑 This PR targets \`${safeRef(pr.baseRef)}\`, the repo's default branch, which a loop PR never targets ` +
      `(the \`release-and-branching\` skill says which branch it should). Nothing was started, and it's moved to \`${LABELS.AI_STUCK}\`. ` +
      `Change its base (and bring the branch up to date with the new base), then re-add \`${trigger}\`. (Automatic, from the orchestrator.)`,
  );
  if (currentLabels.includes(trigger)) await io.removeLabel(input.owner, input.repo, input.issueNumber, trigger);
  return result;
}

/** Review rework asked for past the cap: say so, and move the PR to
 * {@link LABELS.AI_STUCK} (the table's REWORK_CAP_REACHED rule) without firing. */
async function capReviewRework(deps: Deps, input: CoordinateInput, currentLabels: string[], rounds: number): Promise<CoordinateResult> {
  const result = await applyEvent(deps, input, EVENTS.REWORK_CAP_REACHED, currentLabels);
  if (result.outcome === "applied") {
    await deps.setReworkExpired(false);
    await depsFor(deps, EVENTS.REWORK_CAP_REACHED).io.commentOnIssue(
      input.owner,
      input.repo,
      input.issueNumber,
      `🛑 This PR has had ${rounds} review rework rounds, the most rework-loop is given (${deps.caps.reviewReworks}), so it's moved to \`${LABELS.AI_STUCK}\` ` +
        `for a person to look at. Re-add \`${LABELS.AUTO_REWORKING}\` to try again; that starts a fresh count. ` +
        `(Automatic, from the orchestrator.)`,
    );
  }
  return result;
}

/** A person (anyone but the Worker's own App bot) adding or removing a label
 * the table tracks. */
type LabelChange = { sign: "+" | "-"; label: string };

function humanLabelChange(payload: CoordinateInput["payload"], botLogin: string | null): LabelChange | null {
  const m = payload.action.match(/^(issues|pull_request)\.(labeled|unlabeled)$/);
  const label = payload.label?.name;
  if (!m || !label || !(ALL_LABELS as readonly string[]).includes(label)) return null;
  if (botLogin && payload.sender?.login === botLogin) return null;
  return { sign: m[2] === "labeled" ? "+" : "-", label };
}

/**
 * 03-components.md's human escape hatch: a person moved a tracked label in a
 * way the table doesn't act on (cleared {@link LABELS.AI_BLOCKED}, added {@link LABELS.MERGE_BLOCKED},
 * removed {@link LABELS.AI_STUCK}, …). Nothing is decided or written to GitHub; a
 * `manual_override` row records it, so the log stays the issue's whole
 * history. The App is what makes this possible: the Worker's own label
 * changes come from its bot, so any other one is a person's (or a loop
 * acting outside the table).
 */
async function logManualOverride(
  deps: Deps,
  input: CoordinateInput,
  change: LabelChange,
  labels?: string[],
): Promise<CoordinateResult> {
  // The event's own snapshot first: the live labels already hold a person's
  // next quick change too, which would read the state they left as ambiguous.
  const now = input.payload.labels ?? labels ?? (await deps.getLabels(input.owner, input.repo, input.issueNumber));
  const before = change.sign === "+" ? now.filter((l) => l !== change.label) : [...now, change.label];
  const by = input.payload.sender?.login ?? null;
  const summary = `${change.sign}${change.label}`;
  await deps.logTransition({
    deliveryId: input.deliveryId || null,
    owner: input.owner,
    repo: input.repo,
    issueNumber: input.issueNumber,
    fromState: deriveState(before),
    event: "manual_override",
    actor: by,
    toEffect: JSON.stringify({ kind: "manual", change: summary, by, now: deriveState(now) }),
    run: null,
    droppedReason: null,
    mode: depsFor(deps, "manual_override" as Event).mode,
  });
  return { outcome: "manual_override", change: summary, by };
}

/** Why the head isn't the one approved with LABELS.AUTO_MERGING, or null when it
 * is, or when either is unknown (a PR labelled before the Worker kept it). */
export function unapprovedHeadReason(approved: string | null, head: string | null | undefined): string | null {
  if (!approved || !head || approved === head) return null;
  return (
    `commits were pushed after \`${LABELS.AUTO_MERGING}\` was added (approved \`${approved.slice(0, 7)}\`, ` +
    `head now \`${head.slice(0, 7)}\`), and nobody has approved them`
  );
}

/**
 * A push while LABELS.AUTO_MERGING is on (#594). A merge of the base into the
 * approved head (merge-flow's own branch update: first parent the approved head,
 * second parent already in the base, and only the base's file changes in it) moves the approved head on;
 * any other new head is blocked, since a merge would ship it unseen.
 */
async function pushUnderAutoMerging(deps: Deps, input: CoordinateInput, currentLabels: string[]): Promise<CoordinateResult> {
  const approved = await deps.getApprovedHead();
  const head = input.payload.pull_request?.head_sha ?? null;
  if (!approved || !head || approved === head) return { outcome: "no_event" };
  const parents = await deps.getCommitParents(input.owner, input.repo, head);
  if (!parents) {
    return blockMerge(deps, input, currentLabels, `couldn't verify that the push after \`${LABELS.AUTO_MERGING}\` was added is a merge of the base (GitHub didn't answer); nobody has approved it`);
  }
  if (parents.length === 2 && parents[0] === approved) {
    // The second parent must already be in the base: a merge of anything else
    // would carry unreviewed commits in under the approved first parent.
    const inBase = await deps.isInPrBase(input.owner, input.repo, input.issueNumber, parents[1] as string);
    if (inBase) {
      // And the merge must hold only what that base commit has: a hand-built tree
      // under those parents would otherwise carry unseen content in.
      const onlyBase = await deps.mergeAddsOnlyBase(input.owner, input.repo, approved, head, parents[1] as string);
      if (onlyBase) {
        await deps.setApprovedHead(head);
        return { outcome: "no_event" };
      }
      if (onlyBase === null) {
        return blockMerge(deps, input, currentLabels, `couldn't verify that the push after \`${LABELS.AUTO_MERGING}\` was added holds only the base's changes (GitHub didn't answer); nobody has approved it`);
      }
    } else if (inBase === null) {
      return blockMerge(deps, input, currentLabels, `couldn't verify that the push after \`${LABELS.AUTO_MERGING}\` was added only merges in the base (GitHub didn't answer); nobody has approved it`);
    }
  }
  return blockMerge(deps, input, currentLabels, unapprovedHeadReason(approved, head) as string);
}

/**
 * check_suite.completed's own real aggregation path: only matters for a
 * PR currently in {@link LABELS.AI_REVIEWING} (the review's CI gate) or {@link LABELS.AUTO_MERGING}
 * (mirrors merge-flow's own gate), and only once the suite has actually
 * finished (a mid-flight `status: "in_progress"` webhook has nothing to
 * decide yet).
 */
async function handleCheckSuiteCompleted(deps: Deps, input: CoordinateInput): Promise<CoordinateResult> {
  if (input.payload.check_suite?.status !== "completed") return { outcome: "no_event" };

  const currentLabels = await deps.getLabels(input.owner, input.repo, input.issueNumber);
  if (deriveState(currentLabels) === LABELS.AI_REVIEWING) return reviewGate(deps, input, currentLabels);
  if (!currentLabels.includes(LABELS.AUTO_MERGING)) return { outcome: "no_event" };

  // Same reading as when LABELS.AUTO_MERGING is added. CI often fails within seconds
  // of a push, before GitHub has computed `mergeable`; waiting on that here
  // dropped the red CI for good (nothing else re-checks it), so an unknown
  // `mergeable` counts as "no known conflict", as hardBlockReason reads it.
  const facts = await settledGateFacts(deps, input);
  if (facts.checkRuns.some((c) => c.status !== "completed")) return { outcome: "no_event" };

  const reason = hardBlockReason(facts) ?? unapprovedHeadReason(await deps.getApprovedHead(), facts.headSha);
  if (reason) return blockMerge(deps, input, currentLabels, reason);
  if (failedCheckNames(facts).length > 0) return handToRework(deps, input, currentLabels, facts);

  // Green: merge-flow again, once per head commit. merge-flow never signals
  // completion (its result is the merge itself), so a pending fire can't say
  // whether one is still running; a second alongside a slow first is
  // harmless, a merge being idempotent.
  if (facts.checkRuns.length > 0 && facts.headSha && (await deps.getMergeFiredFor()) !== facts.headSha) {
    const result = await applyEvent(deps, input, EVENTS.MERGE_GATE_PASSED, currentLabels);
    if (result.outcome === "applied") await deps.setMergeFiredFor(facts.headSha);
    return result;
  }
  return { outcome: "no_event" };
}
