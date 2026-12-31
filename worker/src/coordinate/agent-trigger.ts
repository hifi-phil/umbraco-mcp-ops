// A specialist agent fired by an event on the repo (23-specialist-agents.md),
// not its schedule: today, a PR merged into the branch its `trigger` names
// (agents.json: {"event": "pr_merged", "base": "dev"}). The merged PR's item
// hands each such agent's own DO (types.ts's agentKey) one `agent_triggered`, which fires
// the agent for that PR, once. Which agents exist and what they do on a PR
// (including which ones need no work) is data and the skill's: nothing here names one.

import type { Agent } from "@orchestrator/graph/agents";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { applyEvent } from "./apply";
import type { CoordinateInput, CoordinateResult, Deps, HeldTrigger } from "./types";

/** How many fired PR numbers, and how many held triggers, an agent's DO remembers. */
export const MAX_TRIGGERED = 200;

/** A PR merged: each agent it triggers has its own DO handed one fire, which dedupes a repeat. One agent's failure is logged and doesn't stop the next; the caller contains the rest (it must not fail the merged PR's other work). */
export async function handOffAgentTriggers(deps: Deps, input: CoordinateInput): Promise<void> {
  const pr = input.payload.pull_request;
  const base = pr?.base_ref;
  if (!pr?.merged || !base) return;
  const number = pr.number ?? input.issueNumber; // the item is the PR
  if (!(await deps.anyAgentEverSet())) return;
  for (const agent of await triggeredBy(deps, base)) {
    try {
      if (!(await deps.agentSwitchedOn(agent.id))) continue;
      const home = await deps.agentHome(agent.id);
      if (home === null) {
        console.error(`${input.owner}/${input.repo}: ${agent.id} is triggered by PR #${number} but has no open home issue; not fired`);
        continue;
      }
      await deps.forward(
        { owner: input.owner, repo: input.repo, issueNumber: home },
        { action: "orchestrator.agent_triggered", agent: agent.id, agentTrigger: { pr: number, title: pr.title ?? "" } },
        `${input.deliveryId || "worker"}:agent:${agent.id}`,
        agent.id,
      );
    } catch (e) {
      console.error(`${input.owner}/${input.repo}: handing PR #${number} to ${agent.id} failed; not retried`, e);
    }
  }
}

/** The agents in agents.json with a pr_merged trigger on `base`. */
async function triggeredBy(deps: Deps, base: string): Promise<Agent[]> {
  return (await deps.agentsConfig()).filter((a) => a.trigger?.event === "pr_merged" && a.trigger.base === base);
}

/** The agent's DO got an agent_triggered: fires the agent for that PR, unless it already was (the last MAX_TRIGGERED are kept), or the agent's trigger or switch has gone. The fire waits (held, behind any older held one) when a run of the agent is already out on the repo, the fire budget has no room, or the home issue can't take it now; the end of the run out or the Scheduler's pass fires it. */
export async function agentTriggered(deps: Deps, input: CoordinateInput, labels: string[]): Promise<CoordinateResult> {
  const agent = input.payload.agent;
  const trigger = input.payload.agentTrigger;
  if (!agent || !trigger) return { outcome: "no_event" };
  if (!(await stillTriggers(deps, agent))) {
    console.error(`${input.owner}/${input.repo}: PR #${trigger.pr} no longer triggers ${agent} (trigger or switch gone); not fired`);
    return { outcome: "no_event" };
  }
  const [fired, held] = await Promise.all([deps.getTriggered(agent), deps.getHeld(agent)]);
  if (fired.includes(trigger.pr) || held.some((h) => h.pr === trigger.pr)) return { outcome: "deduped" };
  const next: HeldTrigger = { pr: trigger.pr, title: trigger.title ?? "" };
  // Shadow mode sends nothing, so there is no budget to spend and nothing to hold.
  if (!deps.enforced(EVENTS.AGENT_TRIGGERED)) return applyEvent(deps, input, EVENTS.AGENT_TRIGGERED, labels, { agent, pr: next.pr });
  return fireHeld(deps, input, labels, agent, [...held, next], next);
}

/** The Scheduler's pass (via the agent's DO), and the end of a run: fires the next of the agent's held triggers if no run is out and the budget allows. The ones it fired. */
export async function releaseHeld(deps: Deps, input: CoordinateInput, labels: string[], agent: string): Promise<HeldTrigger[]> {
  const held = await deps.getHeld(agent);
  if (held.length === 0 || !deps.enforced(EVENTS.AGENT_TRIGGERED)) return [];
  await fireHeld(deps, input, labels, agent, held, null);
  const fired = new Set(await deps.getTriggered(agent));
  return held.filter((h) => fired.has(h.pr));
}

/** Whether the agent's trigger and switch are still there. */
async function stillTriggers(deps: Deps, agent: string): Promise<boolean> {
  const config = await deps.agentConfig(agent);
  return config?.trigger?.event === "pr_merged" && (await deps.agentSwitchedOn(agent));
}

/**
 * Fires at most one of `queue` (the held triggers, oldest first, with a new one last): once one is fired its run is out,
 * and the rest stay held until its end. A trigger stays held, in order, while a run of the agent is out, when the budget has no room (or can't be read: unknown is not "none") and when the rules
 * didn't apply the fire (the home issue carries another loop's label); the rest of the queue still gets its turn, so one
 * stuck trigger blocks none. One whose agent trigger or switch has gone is dropped, with a log line. Held ones are
 * bounded to MAX_TRIGGERED, oldest dropped with a log line. `fresh` is the trigger this call was made for: the result is
 * its own, and its holding is logged once, here.
 */
async function fireHeld(deps: Deps, input: CoordinateInput, labels: string[], agent: string, queue: HeldTrigger[], fresh: HeldTrigger | null): Promise<CoordinateResult> {
  const fired = await deps.getTriggered(agent);
  const where = `${input.owner}/${input.repo}: ${agent}`;
  const pending = [...queue];
  const kept: HeldTrigger[] = [];
  let result: CoordinateResult = { outcome: "no_event" };
  let wait: string | null = null; // why nothing more can be fired this pass
  let freshWhy: string | null = null; // why the fresh trigger is held
  try {
    while (pending.length > 0) {
      const next = pending[0] as HeldTrigger; // taken off only once dealt with, so a throw loses nothing
      const isFresh = next === fresh;
      if (!(await stillTriggers(deps, agent))) {
        console.error(`${where}: PR #${next.pr} no longer triggers it (trigger or switch gone); dropped`);
        pending.shift();
        continue;
      }
      if (wait === null) {
        wait = await runOutWait(deps);
        if (wait === null) wait = await budgetWait(deps);
        // Logged for every pass, the Scheduler's included: a budget read that keeps failing must leave a trace.
        if (wait?.startsWith(BUDGET_UNREADABLE)) console.error(`${where}: ${wait}; triggers stay held`);
      }
      if (wait !== null) {
        pending.shift();
        kept.push(next);
        if (isFresh) freshWhy = wait;
        continue;
      }
      // The fire reads the PR from the payload (apply.ts): each held one gets its own.
      const own: CoordinateInput = { ...input, payload: { ...input.payload, agent, agentTrigger: next } };
      const applied = await applyEvent(deps, own, EVENTS.AGENT_TRIGGERED, labels, { agent, pr: next.pr });
      pending.shift();
      if (applied.outcome === "applied") {
        fired.push(next.pr);
        // After the fire, so one that failed is tried again. If this write throws, the fire went out but the PR is in neither list, so a redelivery of that merge is not deduped and fires a second run.
        await deps.setTriggered(agent, fired.slice(-MAX_TRIGGERED));
        if (isFresh) result = applied;
        wait = RUN_OUT; // its run is out now: the rest wait for its outcome
        continue;
      }
      // Nothing was fired and nothing will redeliver: keep it for the next pass.
      console.error(`${where}: PR #${next.pr} not fired (${applied.outcome}); held`);
      kept.push(next);
      if (isFresh) freshWhy = `not fired: ${applied.outcome}`;
    }
  } finally {
    // Whatever stopped us (a throw included), what was kept or not yet reached stays held. Not covered: a PR whose fire went out but whose `setTriggered` threw.
    const all = [...kept, ...pending];
    if (all.length > MAX_TRIGGERED) console.error(`${where} holds more than ${MAX_TRIGGERED} triggers; dropping the oldest`);
    await deps.setHeld(agent, all.slice(-MAX_TRIGGERED));
  }
  if (fresh && freshWhy !== null) {
    await deps.logTransition({
      deliveryId: input.deliveryId || null,
      owner: input.owner,
      repo: input.repo,
      issueNumber: 0,
      fromState: "-",
      event: "agent_skipped",
      toEffect: JSON.stringify({ agent, skipped: freshWhy, pr: fresh.pr, held: true }),
      run: ROUTINES.AGENT,
      droppedReason: freshWhy,
      mode: "enforce",
      actor: "worker",
    });
    return { outcome: "held", reason: freshWhy };
  }
  return result;
}

const BUDGET_UNREADABLE = "fire budget unreadable";
const RUN_OUT = "an agent run is already out on this home issue";

/** How long past its watchdog's due time a pending fire still counts as a run that is out: a watchdog that never came is not a run. */
const OVERDUE_MS = 10 * 60_000;

/**
 * Whether a watched run of this agent is out on the repo. The agent's DO tracks one pending fire, so a second fire would
 * replace the first run's and drop its outcome. Not a run: an unwatched fire (a discussion's answer, which nothing
 * expires), and one long past its watchdog's due time (logged, so it doesn't block the agent for good).
 */
export async function agentRunOut(deps: Deps): Promise<boolean> {
  const pending = await deps.getPendingFire();
  if (pending?.run !== ROUTINES.AGENT || pending.unwatched) return false;
  if (pending.dueAt !== undefined && Date.now() > pending.dueAt + OVERDUE_MS) {
    console.error(`${pending.owner}/${pending.repo}#${pending.issueNumber}: ${pending.agent ?? "an agent"}'s run is long past its watchdog; not waiting for it`);
    return false;
  }
  return true;
}

async function runOutWait(deps: Deps): Promise<string | null> {
  return (await agentRunOut(deps)) ? RUN_OUT : null;
}

/** An agent run on this home issue has ended (its outcome applied, or the watchdog expired it): fires the next held trigger, if any. Returns the `firedAt` of the run now pending, or null when none is: nothing was held, nothing fired, the fire carries no `firedAt`, or the release failed before any fire went out. A release that throws after its fire went out still returns that fire's `firedAt` (re-read from the pending fire), so the caller records it. Contained: the Scheduler's pass releases it otherwise (while the agent still has a trigger and a switch on). */
export async function releaseAfterRun(deps: Deps, input: CoordinateInput, labels: string[], agent: string): Promise<number | null> {
  try {
    if ((await deps.getHeld(agent)).length === 0) return null;
    await releaseHeld(deps, input, labels, agent);
    const next = await deps.getPendingFire();
    return next?.run === ROUTINES.AGENT ? (next.firedAt ?? null) : null;
  } catch (e) {
    console.error(`${input.owner}/${input.repo}: releasing ${agent}'s held triggers after its run failed; the Scheduler's pass retries`, e instanceof Error ? e.message : e);
    // The throw may have come after the fire went out. The ended run's pending fire is already cleared, so an agent fire pending now is the new run's.
    try {
      const next = await deps.getPendingFire();
      return next?.run === ROUTINES.AGENT ? (next.firedAt ?? null) : null;
    } catch {
      return null;
    }
  }
}

/** Why the repo has no room for a fire now, or null. An unreadable budget is a wait too: the trigger is held, not lost. */
async function budgetWait(deps: Deps): Promise<string | null> {
  try {
    return await deps.fireBudget();
  } catch (e) {
    return `${BUDGET_UNREADABLE}: ${e instanceof Error ? e.message : String(e)}`;
  }
}
