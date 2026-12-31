// The shared tail every handler ends in: an Event against the live labels ->
// reduce() -> labelOps() -> fire and watch -> log -> live-status row. And
// deriveState, reading the tracked state from the labels.

import { ALL_LABELS, LABELS, type Label } from "@orchestrator/graph/constants/labels";
import { CONTEXTUAL_EVENTS, isWatched, reduce, type Rule, type State } from "@orchestrator/graph/graph";
import { labelOps } from "@orchestrator/graph/github/to-github";
import { EVENTS, type Event } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import {
  LABEL_JUST_ADDED_BY,
  actorOf,
  depsFor,
  type Acting,
  type CoordinateInput,
  type CoordinateResult,
  type Deps,
  type IssueRef,
  FireRateLimited,
  type PendingFire,
  type StatusUpdate,
} from "./types";

/**
 * Every watched fire goes through here: a rule's run (applyEvent), the
 * sweep's re-fire (reconcile.ts) and the watchdog's one retry (watchdog.ts).
 * The watchdog is armed BEFORE the fire (Phase 9), so a crash between
 * deciding to fire and firing leaves it to notice, never a silent lost
 * attempt. A refused fire wasn't lost: nothing's running, so it disarms
 * (the sweep re-fires a trigger left with nothing watching it) and throws.
 * The exception is a rate limit ({@link FireRateLimited}): that stays armed
 * with `deferUntil`, returns "deferred" instead of throwing, and the
 * watchdog's alarm sends it (its fourth caller, with `redeferral`). A caller
 * that reports "running" must check for "deferred" first. An agent's daily
 * fire is refused like any other instead: the Scheduler tries it again.
 */
export async function fireWatched(
  deps: Deps,
  ref: IssueRef,
  run: string,
  extra: Partial<PendingFire> = {},
  redeferral = false,
): Promise<FireOutcome> {
  await forgetAppliedOutcome(deps, run);
  const alreadyDeferred = await deferredFor(deps, run);
  await deps.setPendingFire({ owner: ref.owner, repo: ref.repo, issueNumber: ref.issueNumber, run, ...extra });
  try {
    // A watched agent run is a raise: its fire names no issue (a discussion's, unwatched, does).
    await send(deps, ref, run, extra, run === ROUTINES.AGENT);
  } catch (e) {
    if (e instanceof FireRateLimited && run !== ROUTINES.AGENT) return deferFire(deps, ref, run, e, extra, redeferral || alreadyDeferred);
    await deps.clearPendingFire();
    throw e;
  }
  return "sent";
}

/** The fire itself, naming the agent it is for (an agent's run, or a review's specialist) only when there is one. */
function send(deps: Deps, { owner, repo, issueNumber }: IssueRef, run: string, { agent, reviewer, trigger }: Pick<PendingFire, "agent" | "reviewer" | "trigger">, noNumber = false): Promise<void> {
  const named = agent ?? reviewer;
  if (noNumber) return deps.fireRoutine(owner, repo, issueNumber, run, named, trigger, true);
  if (trigger) return deps.fireRoutine(owner, repo, issueNumber, run, named, trigger);
  return named ? deps.fireRoutine(owner, repo, issueNumber, run, named) : deps.fireRoutine(owner, repo, issueNumber, run);
}

/** A new run of `run` starts: the outcome its last run reported
 * (outcome-dedupe.ts) no longer dedupes, so this run's own outcome applies. */
async function forgetAppliedOutcome(deps: Deps, run: string): Promise<void> {
  await deps.setAppliedOutcome(run, null);
}

/** Whether a fire went out, or was rate-limited and is waiting for its alarm. */
export type FireOutcome = "sent" | "deferred";

/** Whether `run` is already deferred on this issue, so a second rate-limited
 * fire of it needn't say so again. */
async function deferredFor(deps: Deps, run: string): Promise<boolean> {
  const pending = await deps.getPendingFire();
  return pending?.run === run && pending.deferUntil !== undefined;
}

/** An unwatched fire (a discussion): no watchdog, but a rate-limited one is
 * still deferred, and disarmed again once it's out. `agent`: whose, when `run`
 * is the agents' routine. Unlike an agent's daily fire this one is deferred:
 * nothing else would try it again. */
export async function fireUnwatched(deps: Deps, ref: IssueRef, run: string, { agent }: Pick<PendingFire, "agent"> = {}, redeferral = false): Promise<FireOutcome> {
  await forgetAppliedOutcome(deps, run);
  const alreadyDeferred = await deferredFor(deps, run);
  await deps.clearPendingFire();
  try {
    await send(deps, ref, run, { agent });
  } catch (e) {
    if (e instanceof FireRateLimited) return deferFire(deps, ref, run, e, { unwatched: true, ...(agent ? { agent } : {}) }, redeferral || alreadyDeferred);
    throw e;
  }
  return "sent";
}

/**
 * The routines API rate-limited the fire: it wasn't sent, but it isn't lost.
 * Keep it pending with its alarm at the time the API gave (watchdog.ts sends
 * it then), and say so on the issue, since nothing runs until then. A later
 * event for the issue replaces or clears the pending fire as usual; a label
 * removed without an event (the discussion one) is caught by the watchdog's
 * `stillWanted` check before it sends.
 *
 * Said once: a re-deferral at the alarm stays quiet, and so does a second
 * fire of a run that is already deferred on the issue. Every issue shares the
 * repo's one routine, so each is nudged a few seconds apart (by its number)
 * instead of all re-tripping the limit at the same instant.
 */
async function deferFire(
  deps: Deps,
  ref: IssueRef,
  run: string,
  e: FireRateLimited,
  extra: Partial<PendingFire>,
  redeferral: boolean,
): Promise<FireOutcome> {
  const deferUntil = e.retryAt + (ref.issueNumber % 30) * 1000;
  await deps.setPendingFire({ owner: ref.owner, repo: ref.repo, issueNumber: ref.issueNumber, run, ...extra, deferUntil });
  if (redeferral) return "deferred";
  const at = new Date(deferUntil).toISOString().slice(11, 16);
  try {
    await deps.commentOnIssue(
      ref.owner,
      ref.repo,
      ref.issueNumber,
      `⏳ The routines API is rate-limiting this repo's routine, so \`${run}\` couldn't start now. ` +
        `It will start automatically at about ${at} UTC. Nothing to do. (Automatic, from the orchestrator.)`,
    );
  } catch (report) {
    console.error("deferred-fire comment failed:", report instanceof Error ? report.message : report);
  }
  return "deferred";
}

/** Whose run this is, for a log row's effect, when it is in an agent's own DO. */
const agentOf = (input: IssueRef & { agent?: string }): { agent?: string } => (input.agent ? { agent: input.agent } : {});

/** The shared reduce() -> labelOps() -> fire/log tail, once an Event has
 * been decided (however it was decided) and the current labels are
 * already in hand. `detail` goes in the log row, beside the rule's effect;
 * `reviewers` on the rule's fire. */
export async function applyEvent(
  allDeps: Deps,
  input: IssueRef & Acting,
  event: Event,
  currentLabels: string[],
  detail: Record<string, unknown> = {},
  reviewers: Pick<PendingFire, "reviewer"> = {},
): Promise<CoordinateResult> {
  const { io: deps, mode } = depsFor(allDeps, event);
  // Present when a webhook caused this; the watchdog passes its pending fire.
  const deliveryId = (input as Partial<CoordinateInput>).deliveryId || null;
  const actor = actorOf(input);
  // Every agent's rows are under issue 0: say whose this one is.
  const whose = agentOf(input);
  const justAdded = LABEL_JUST_ADDED_BY[event];
  const labelsBeforeThisEvent = justAdded
    ? currentLabels.filter((l) => l !== justAdded)
    : currentLabels;
  const current = deriveState(labelsBeforeThisEvent);
  if (current === "ambiguous") {
    await deps.logTransition({
      deliveryId,
      actor,
      owner: input.owner,
      repo: input.repo,
      issueNumber: input.issueNumber,
      fromState: "ambiguous",
      event,
      toEffect: null,
      run: null,
      droppedReason: "ambiguous current state — multiple tracked labels present",
      mode,
    });
    return { outcome: "ambiguous_state" };
  }

  const rule = reduce(current, event);
  if (!rule && CONTEXTUAL_EVENTS.has(event)) return { outcome: "ignored", from: current, event };
  if (!rule) {
    await deps.logTransition({
      deliveryId,
      actor,
      owner: input.owner,
      repo: input.repo,
      issueNumber: input.issueNumber,
      fromState: current,
      event,
      toEffect: null,
      run: null,
      droppedReason: "no matching rule for this (state, event) pair",
      mode,
    });
    return { outcome: "dropped_no_rule", from: current, event };
  }

  for (const op of labelOps(currentLabels, rule)) {
    if (op.op === "add") await deps.addLabel(input.owner, input.repo, input.issueNumber, op.label);
    else if (op.op === "remove") {
      await deps.removeLabel(input.owner, input.repo, input.issueNumber, op.label);
    } else {
      await deps.closeIssue(input.owner, input.repo, input.issueNumber);
    }
  }
  // Which state the Worker left the PR in, for a retry whose events come in
  // either order (#580): set as the labels move, so a failure later in this
  // delivery (the fire, the log) can't leave LABELS.AI_STUCK on unrecorded. Every rule
  // that moves the labels writes it, a removal too (a late push or
  // rework_no_change leaving LABELS.AI_STUCK); a noop moves nothing and keeps it.
  // Only in enforce, when the labels really move.
  if (mode === "enforce" && rule.to.kind !== "noop") {
    await allDeps.setLeftStuck(rule.to.kind === "label" && rule.to.value === LABELS.AI_STUCK);
  }

  let fired: FireOutcome = "sent";
  if (rule.run) {
    // Only arm the watchdog where the table says what an expiry means —
    // see graph.ts's watchdog section (issue-discuss-loop never reports an
    // outcome, so watching it would only ever raise false alarms).
    const target = rule.to.kind === "label" ? rule.to.value : current;
    const watched = isWatched(target);
    // Armed before the fire (Phase 9): a crash between deciding to fire and
    // firing leaves the watchdog to notice, never a silent lost attempt.
    try {
      // An agent's fire names which agent (the event's payload; translate() checked it).
      const agent = rule.run === ROUTINES.AGENT ? (input as Partial<CoordinateInput>).payload?.agent : undefined;
      const triggered = agent ? (input as Partial<CoordinateInput>).payload?.agentTrigger : undefined;
      const extra = { ...(agent ? { agent } : {}), ...(triggered ? { trigger: { pr: triggered.pr } } : {}), ...reviewers };
      fired = watched ? await fireWatched(deps, input, rule.run, extra) : await fireUnwatched(deps, input, rule.run, extra);
    } catch (e) {
      await reportRefusedFire(deps, input, { deliveryId, actor, mode, current, event, rule }, e);
      throw e;
    }
  } else {
    await deps.clearPendingFire();
  }

  await deps.logTransition({
    deliveryId,
    actor,
    owner: input.owner,
    repo: input.repo,
    issueNumber: input.issueNumber,
    fromState: current,
    event,
    toEffect: JSON.stringify({ ...rule.to, ...whose, ...detail }),
    run: rule.run ?? null,
    droppedReason: null,
    mode,
  });

  // Only what really happened: a shadow event's labels never moved.
  // A deferred fire isn't running yet: the status says so until the alarm sends it.
  if (mode === "enforce") await allDeps.recordStatus(input, statusAfter(current, rule, fired));

  return { outcome: "applied", from: current, event, rule };
}

/**
 * A fire the routines API refused (e.g. a 403 "Request not allowed"; the
 * client already retried a 5xx) leaves the trigger label on with nothing
 * running, and the sweep may not re-fire it for hours. So it's said where a
 * person looks: a log row with the reason, and a comment on the issue. The
 * delivery still fails (the caller rethrows), so it can be redelivered.
 * The comment is the webhook path's only: the sweep, the Scheduler and other retries keep
 * the log row but stay quiet, or a persistent refusal would repeat it.
 * Reporting never masks the refusal: its own errors are only logged.
 */
async function reportRefusedFire(
  deps: Deps,
  input: IssueRef,
  at: Pick<Parameters<Deps["logTransition"]>[0], "deliveryId" | "actor" | "mode"> & { current: State; event: Event; rule: Rule },
  e: unknown,
): Promise<void> {
  const reason = (e instanceof Error ? e.message : String(e)).slice(0, 300);
  try {
    await deps.logTransition({
      deliveryId: at.deliveryId,
      actor: at.actor,
      owner: input.owner,
      repo: input.repo,
      issueNumber: input.issueNumber,
      fromState: at.current,
      event: at.event,
      toEffect: JSON.stringify({ ...at.rule.to, ...agentOf(input) }),
      run: at.rule.run ?? null,
      droppedReason: `fire refused: ${reason}`,
      mode: at.mode,
    });
  } catch (report) {
    console.error("refused-fire log failed:", report instanceof Error ? report.message : report);
  }
  if (!at.deliveryId || at.actor === "sweep" || at.actor === "scheduler") return;
  // An agent's raise run has nothing to say on GitHub: the row above is enough (a held trigger is tried again).
  if (at.event === EVENTS.AGENT_TRIGGERED || at.event === EVENTS.AGENT_SCHEDULED) return;
  // Only the label this event's webhook added can be re-added to retry; a
  // rule's target (e.g. AUTO_REWORKING after a failed gate) would start a
  // different transition.
  const trigger = LABEL_JUST_ADDED_BY[at.event];
  const retry = trigger ? `Re-add the \`${trigger}\` label to try again.` : "Ask for it to be run again.";
  try {
    await deps.commentOnIssue(
      input.owner,
      input.repo,
      input.issueNumber,
      `⚠️ Couldn't start the \`${at.rule.run}\` routine: the routines API refused it (\`${reason}\`). ` +
        `Nothing is running for this. ${retry} (Automatic, from the orchestrator.)`,
    );
  } catch (report) {
    console.error("refused-fire comment failed:", report instanceof Error ? report.message : report);
  }
}

/** The live-status change an applied rule makes. */
function statusAfter(current: State, rule: Rule, fired: FireOutcome): StatusUpdate {
  if (rule.to.kind === "close") return { kind: "gone" };
  const state = rule.to.kind === "label" ? rule.to.value : rule.to.kind === "unlabel" ? "none" : current;
  const running = !!rule.run && fired === "sent" && isWatched(rule.to.kind === "label" ? rule.to.value : current);
  // Untracked, and nothing out for it: nothing to show.
  if (state === "none" && !rule.run) return { kind: "gone" };
  return { kind: "transition", state, run: rule.run ?? null, running };
}


/** The labels a run's state is read from: the issue's, read fresh. A specialist agent's own DO (agentKey)
 * has no issue, so its state is always {@link LABELS.AI_AGENT}. */
export async function labelsOf(deps: Deps, { owner, repo, issueNumber, agent }: IssueRef & { agent?: string }): Promise<string[]> {
  return agent ? [LABELS.AI_AGENT] : deps.getLabels(owner, repo, issueNumber);
}

/**
 * The real label set (freshly read) -> our tracked State. "none" means no
 * tracked label is present. Deliberately doesn't guess when more than one
 * tracked label is present at once — that's a real anomaly (nothing in
 * this system's design expects it), not something to silently resolve by
 * picking one.
 */
export function deriveState(labels: readonly string[]): State | "ambiguous" {
  const trackedSet: readonly string[] = ALL_LABELS;
  const tracked = labels.filter((l) => trackedSet.includes(l)) as Label[];
  if (tracked.length === 0) return "none";
  const [first] = tracked;
  if (tracked.length === 1 && first) return first;
  // The one expected pairing: LABELS.AI_STUCK plus a label a late routine swapped
  // in itself after the watchdog had already fired (e.g. LABELS.AI_STUCK +
  // LABELS.PR_OPEN, just before its outcome comment arrives). A known race
  // with a defined answer — the issue is still LABELS.AI_STUCK, and graph.ts's
  // "leaving LABELS.AI_STUCK" rules decide what the late outcome does with it.
  if (tracked.length === 2 && tracked.includes(LABELS.AI_STUCK)) return LABELS.AI_STUCK;
  // A human re-added LABELS.AUTO_MERGING to a LABELS.MERGE_BLOCKED PR that's still blocked:
  // read it as LABELS.AUTO_MERGING, so the hard-block rule swaps it back to
  // LABELS.MERGE_BLOCKED (which is already there, so only LABELS.AUTO_MERGING comes off).
  if (tracked.length === 2 && tracked.includes(LABELS.MERGE_BLOCKED) && tracked.includes(LABELS.AUTO_MERGING)) {
    return LABELS.AUTO_MERGING;
  }
  return "ambiguous";
}
