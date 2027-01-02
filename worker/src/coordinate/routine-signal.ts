// A routine's direct signal: a heartbeat extends the watchdog and a
// completion ends it (timing only, never applied); an explicit outcome is
// applied like the outcome's comment; blocked is said once on the item;
// ended is the watchdog's expiry, at once. A specialist agent's raise outcome
// counts only with the log_token its own run was fired with (tokenRefusal).

import { parseRoutineSignal, type RoutineSignal, type RoutineUpdate } from "@orchestrator/graph/routines/from-routine";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { EVENTS, type Event } from "@orchestrator/graph/constants/events";
import { BLOCKED_WATCHDOG_MINUTES, depsFor, type CoordinateResult, type Deps, type PendingFire } from "./types";
import { coordinateWebhook } from "./webhook";
import { alreadyApplied, logDeduped } from "./outcome-dedupe";
import { noteOnAgent } from "./agent";
import { expirePendingFire, lastStepSentence, recoverOutcome, type WatchdogResult } from "./watchdog";

/** `agent`: a specialist agent's raise run, which has no issue (signal.issue is 0): the signal is for its own DO (agentKey). */
export type RoutineSignalInput = { owner: string; repo: string; agent?: string; signal: RoutineSignal; token?: AgentToken };

/** What an agent's verified log_token was issued for (work-log.ts), set by index.ts when it was the request's bearer. */
export type AgentToken = { owner: string; repo: string; agent: string; jti: string };

export type RoutineSignalResult =
  | { outcome: "invalid_signal" }
  | { outcome: "no_pending_fire" } // nothing running for this issue right now — a stray/late signal, harmless
  | { outcome: "agent_token_refused"; reason: string } // an agent's outcome without a token, or with one issued for something else
  | { outcome: "mismatched_routine"; expected: string; got: string } // a different routine currently owns this issue
  | { outcome: "heartbeat_extended" }
  | { outcome: "completion_acknowledged" }
  // The explicit outcome went through the webhook path: `result` is what it
  // did there (applied, dropped, …).
  | { outcome: "outcome_reported"; result: CoordinateResult }
  | { outcome: "deduped" } // its comment already applied this outcome
  | { outcome: "blocked_noted" }
  | { outcome: "blocked_already_noted" } // said once per fire
  | { outcome: "ended_expired"; result: WatchdogResult }; // the expiry, or an outcome comment recovered first

/**
 * The direct routine-to-DO channel — see graph/routines/from-routine.ts's
 * header for the kinds. Only an explicit "outcome" changes state through
 * reduce(): it goes through coordinateWebhook as the outcome comment it
 * stands for, so every outcome's own handling applies (the review hand-off,
 * the release merge, the caps), and whichever of it and the real comment
 * comes second is a logged no-op (outcome-dedupe.ts). "completion" stays a
 * watchdog-timing optimization: losing one costs a slightly-later alarm.
 * "ended" applies {@link EVENTS.WATCHDOG_EXPIRED} at once, as the alarm would.
 */
export async function coordinateRoutineSignal(
  deps: Deps,
  input: RoutineSignalInput,
): Promise<RoutineSignalResult> {
  const notItsToken = tokenRefusal(input);
  if (notItsToken) {
    await logAgentRefused(deps, input, notItsToken);
    return { outcome: "agent_token_refused", reason: notItsToken };
  }
  const update = parseRoutineSignal(input.signal);
  if (!update) {
    if (input.signal?.kind === "outcome") await logInvalidOutcome(deps, input);
    return { outcome: "invalid_signal" };
  }

  // A run with no issue: what is logged about it goes under 0, the repo's own activity.
  if (input.agent) update.issue = 0;

  // Its comment got here first: the fire is already over. Not asked of an agent's token: its id says which run it is.
  if (update.kind === "outcome" && !input.token) {
    const reported = { routine: update.routine, outcome: update.outcome.outcome };
    if (await alreadyApplied(deps, reported)) {
      await logDeduped(deps, { owner: input.owner, repo: input.repo, issueNumber: update.issue, actor: "routine-signal" }, reported);
      return { outcome: "deduped" };
    }
  }

  const pending = await deps.getPendingFire();
  // A fire waiting out a rate limit has no run yet: a signal can only be from
  // an earlier run of the same routine, and must not clear or extend it.
  const live = pending && pending.deferUntil === undefined ? pending : null;
  if (!live || live.run !== update.routine) {
    const refused = live
      ? ({ outcome: "mismatched_routine", expected: live.run, got: update.routine } as const)
      : ({ outcome: "no_pending_fire" } as const);
    // An authoritative report turned away: leave a row, not only a response.
    if (update.kind === "outcome") {
      await logOutcomeRefused(deps, input, update, live ? `a different routine is running: ${live.run}` : "no pending fire");
    }
    return refused;
  }
  // The run this token was issued for is over: a replay, or a report that came after the watchdog.
  if (update.kind === "outcome" && input.token && !isRunOf(live, input.token)) {
    await logOutcomeRefused(deps, input, update, "no pending fire for this token's run");
    return { outcome: "no_pending_fire" };
  }

  switch (update.kind) {
    case "process": {
      // Records the step (so an expiry can quote it) and, because the DO's
      // setPendingFire always re-schedules the alarm, extends the watchdog.
      const at = new Date().toISOString();
      await deps.setPendingFire({ ...live, lastStep: update.step, lastStepAt: at });
      await deps.recordStatus(live, { kind: "step", step: update.step, at });
      return { outcome: "heartbeat_extended" };
    }
    case "completion":
      await deps.clearPendingFire();
      await deps.markCompleted(new Date().toISOString());
      await deps.recordStatus(live, { kind: "done" });
      return { outcome: "completion_acknowledged" };
    case "outcome":
      return applyOutcome(deps, live, update);
    case "blocked":
      return noteBlocked(deps, live, update.detail);
    case "ended":
      return { outcome: "ended_expired", result: await endFire(deps, live, update.detail) };
  }
}

/**
 * The explicit outcome, as the comment it stands for, through
 * coordinateWebhook (which also remembers it, so the real comment dedupes).
 * Its delivery id is the fire and the outcome, so a resent signal is a
 * duplicate delivery. Applied, the rule has cleared or replaced the fire;
 * one still this fire (a rule that left it) is ended here. Not applied
 * (dropped, …), the watchdog stays armed and still decides.
 */
async function applyOutcome(
  deps: Deps,
  pending: PendingFire,
  update: Extract<RoutineUpdate, { kind: "outcome" }>,
): Promise<RoutineSignalResult> {
  // translate() reads the comment up to the first closing fence, so a backtick in a free-text field must not reach it raw; JSON.parse restores it.
  const json = JSON.stringify(update.outcome).replace(/`/g, "\\u0060");
  const body = `<!-- agent-outcome:${pending.run} -->\n\`\`\`json\n${json}\n\`\`\``;
  const result = await coordinateWebhook(deps, {
    deliveryId: `routine-signal:${pending.run}:${pending.firedAt ?? "unknown"}:${update.outcome.outcome}`,
    owner: pending.owner,
    repo: pending.repo,
    issueNumber: pending.issueNumber,
    actor: "routine-signal",
    ...(pending.agent ? { agent: pending.agent } : {}),
    payload: {
      action: "issue_comment.created",
      sender: { login: "routine-signal", type: "Bot" },
      comment: { body, user_type: "Bot" },
      issue: { state: "open", is_pr: false },
    },
  });
  if (result.outcome !== "applied") return { outcome: "outcome_reported", result };
  await sayBlockedReason(deps, pending, update.outcome);
  const now = await deps.getPendingFire();
  if (now?.run === pending.run && now.firedAt === pending.firedAt && now.dueAt === pending.dueAt) {
    await deps.clearPendingFire();
    await deps.recordStatus(pending, { kind: "done" });
  }
  // Unless the rule fired a new run (which a mark would hide from the sweep).
  if (!(await deps.getPendingFire())) await deps.markCompleted(new Date().toISOString());
  return { outcome: "outcome_reported", result };
}

const BLOCKED_OUTCOMES: readonly string[] = [EVENTS.BUILD_BLOCKED, EVENTS.REVIEW_BLOCKED, EVENTS.RELEASE_BLOCKED];

/**
 * A blocked outcome that arrived by signal has no comment of the agent's own
 * on the item, so the Worker says the reason. Once the outcome applied, so a
 * deduped or dropped signal says nothing; a comment that fails to post is
 * logged and leaves the label change standing.
 */
async function sayBlockedReason(deps: Deps, pending: PendingFire, outcome: { outcome: string }): Promise<void> {
  if (!BLOCKED_OUTCOMES.includes(outcome.outcome)) return;
  const reason = (outcome as { reason?: unknown }).reason;
  if (typeof reason !== "string") return;
  try {
    await depsFor(deps, outcome.outcome as Event).io.commentOnIssue(
      pending.owner,
      pending.repo,
      pending.issueNumber,
      `🛑 \`${pending.run}\` reported \`${outcome.outcome}\`: \`${quote(reason)}\`. (Automatic, from the orchestrator.)`,
    );
  } catch (e) {
    console.error(`blocked reason comment failed for ${pending.owner}/${pending.repo}#${pending.issueNumber}:`, e instanceof Error ? e.message : e);
  }
}

/**
 * The run is waiting on a permission prompt nobody is there to answer. Said
 * once per fire (the pending fire carries `blocked`), on the item; recorded
 * as its step. No label moves: the watchdog still decides.
 */
async function noteBlocked(deps: Deps, pending: PendingFire, detail: string): Promise<RoutineSignalResult> {
  const step = `blocked: ${quote(detail)}`;
  const at = new Date().toISOString();
  const already = pending.blocked === true;
  // The record first: a comment that fails to post isn't retried into a second.
  // Due BLOCKED_WATCHDOG_MINUTES from this signal, never later than it already was; the DO's
  // setPendingFire keeps a blocked fire's dueAt, so its alarm follows and heartbeats don't push it out.
  const blockedDue = Date.now() + BLOCKED_WATCHDOG_MINUTES * 60_000;
  const dueAt = pending.dueAt !== undefined ? Math.min(pending.dueAt, blockedDue) : blockedDue;
  await deps.setPendingFire({ ...pending, lastStep: step, lastStepAt: at, blocked: true, dueAt: already ? pending.dueAt ?? dueAt : dueAt });
  await deps.recordStatus(pending, { kind: "step", step, at });
  if (already) return { outcome: "blocked_already_noted" };
  // An agent's raise run has no issue to say it on: its record.
  if (pending.agent) {
    await noteOnAgent(deps, pending.agent, `⏸️ The run is waiting for a permission it can't get unattended: \`${quote(detail)}\`.`);
    return { outcome: "blocked_noted" };
  }
  try {
    await depsFor(deps, "routine_blocked" as Event).io.commentOnIssue(
      pending.owner,
      pending.repo,
      pending.issueNumber,
      `⏸️ \`${pending.run}\` is waiting for a permission it can't get unattended: \`${quote(detail)}\`. ` +
        `The session may still be running at its prompt: stop it, and don't approve the prompt, before re-adding the trigger label, or two sessions end up on one branch. ` +
        `If nothing changes, the watchdog checks in ${BLOCKED_WATCHDOG_MINUTES} minutes. (Automatic, from the orchestrator.)`,
    );
  } catch (e) {
    console.error("blocked comment failed:", e instanceof Error ? e.message : e);
  }
  return { outcome: "blocked_noted" };
}

/**
 * The session ended without an outcome: as the watchdog's alarm would, an
 * outcome comment whose webhook was lost is applied first; otherwise the
 * expiry now, its one comment naming what the routine said.
 */
async function endFire(deps: Deps, pending: PendingFire, detail: string): Promise<WatchdogResult> {
  // Only where the watchdog is enforced, as at the alarm: recovery writes labels.
  if (deps.enforced(EVENTS.WATCHDOG_EXPIRED)) {
    const recovered = await recoverOutcome(deps, pending);
    if (recovered) {
      // An earlier attempt may have recorded the expiry before its label write failed.
      await deps.setReworkExpired(false);
      return recovered;
    }
  }
  return expirePendingFire(
    deps,
    pending,
    (next) => `⚠️ The \`${pending.run}\` routine's session ended without reporting an outcome: \`${quote(detail)}\`.${lastStepSentence(pending)}${next} (Automatic, from the orchestrator.)`,
    "routine-signal",
  );
}

const RAISE_OUTCOMES: readonly unknown[] = [EVENTS.AGENT_ISSUE_PROPOSED, EVENTS.AGENT_NOOP];

/** The outcome a signal names and whose, before it is validated. */
function named(signal: RoutineSignal): { outcome?: unknown; agent?: unknown } {
  const outcome = signal.kind === "outcome" ? signal.outcome : null;
  return typeof outcome === "object" && outcome !== null ? outcome : {};
}

/**
 * Why an outcome may not be reported this way, or null if it may. A
 * specialist agent's raise outcome (or anything sent to an agent's own DO, or
 * with an agent's token) needs the log_token of a run of that agent on that
 * repo: the bearer every routine shares isn't enough. Whether that run is
 * still out is checked against the pending fire ({@link isRunOf}).
 */
function tokenRefusal(input: RoutineSignalInput): string | null {
  if (input.signal?.kind !== "outcome") return null;
  const { token } = input;
  const said = named(input.signal);
  const raise = RAISE_OUTCOMES.includes(said.outcome);
  if (!token) return raise || input.agent !== undefined ? "an agent's outcome needs its run's log_token" : null;
  if (!raise) return "an agent's log_token reports agent_issue_proposed or agent_noop only";
  if (!sameRepo(token, input)) return "the log_token is for another repo";
  if (said.agent === undefined) return "the outcome has no `agent` field";
  if (token.agent !== input.agent || token.agent !== said.agent) return "the log_token is for another agent";
  return null;
}

const sameRepo = (a: { owner: string; repo: string }, b: { owner: string; repo: string }) =>
  `${a.owner}/${a.repo}`.toLowerCase() === `${b.owner}/${b.repo}`.toLowerCase();

const isRunOf = (pending: PendingFire, token: AgentToken) =>
  pending.run === ROUTINES.AGENT && pending.jti === token.jti && pending.agent === token.agent && sameRepo(pending, token);

/** An agent's outcome turned away for its token: a row, where the agent's other rows are. */
async function logAgentRefused(deps: Deps, input: RoutineSignalInput, reason: string): Promise<void> {
  const { outcome } = named(input.signal);
  const event = RAISE_OUTCOMES.includes(outcome) ? (outcome as Event) : ("outcome_invalid" as Event);
  await deps.logTransition({
    deliveryId: null,
    actor: "routine-signal",
    owner: input.owner,
    repo: input.repo,
    issueNumber: 0,
    fromState: "none",
    event,
    toEffect: input.agent ? JSON.stringify({ agent: input.agent }) : null,
    run: ROUTINES.AGENT,
    droppedReason: `outcome signal refused: ${reason}`,
    mode: depsFor(deps, event).mode,
  });
}

/** An explicit outcome turned away (no fire, or another routine's): a row. */
async function logOutcomeRefused(
  deps: Deps,
  { owner, repo, agent }: RoutineSignalInput,
  update: Extract<RoutineUpdate, { kind: "outcome" }>,
  reason: string,
): Promise<void> {
  await deps.logTransition({
    deliveryId: null,
    actor: "routine-signal",
    owner,
    repo,
    issueNumber: update.issue,
    fromState: "none",
    event: update.outcome.outcome,
    toEffect: agent ? JSON.stringify({ agent }) : null,
    run: update.routine,
    droppedReason: `outcome signal refused: ${reason}`,
    mode: depsFor(deps, update.outcome.outcome as Event).mode,
  });
}

/** An outcome signal whose outcome isn't one the catalog knows: a row,
 * nothing else. The outcome's comment, if valid, can still apply. */
async function logInvalidOutcome(deps: Deps, input: RoutineSignalInput): Promise<void> {
  const signal = input.signal as Extract<RoutineSignal, { kind: "outcome" }>;
  if (typeof signal.issue !== "number") return;
  const shown = JSON.stringify(signal.outcome ?? null) ?? "undefined";
  await deps.logTransition({
    deliveryId: null,
    actor: "routine-signal",
    owner: input.owner,
    repo: input.repo,
    issueNumber: signal.issue,
    fromState: "none",
    event: "outcome_invalid",
    toEffect: null,
    run: typeof signal.routine === "string" ? signal.routine : null,
    droppedReason: `outcome signal failed validation: ${shown.slice(0, 300)}`,
    mode: depsFor(deps, "outcome_invalid" as Event).mode,
  });
}

/** A routine's own text, one line in backticks: no backticks of its own, and short. */
function quote(text: string): string {
  return text.replace(/[`\r\n]+/g, " ").trim().slice(0, 300);
}
