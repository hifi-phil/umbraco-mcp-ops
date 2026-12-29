// A specialist agent fired by an event on the repo (23-specialist-agents.md),
// not its schedule: today, a PR merged into the branch its `trigger` names
// (agents.json: {"event": "pr_merged", "base": "dev"}). The merged PR's item
// hands each such agent's home issue one `agent_triggered` per version line the
// repo lists for it (`repos["owner/repo"].lines`); the home issue fires the
// agent for that PR and line, once. Which agents exist and what they do on it
// is data and the skill's: nothing here names one.

import { linesOf, type Agent } from "@orchestrator/graph/agents";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { applyEvent } from "./apply";
import type { CoordinateInput, CoordinateResult, Deps, HeldTrigger } from "./types";

/** The head branch of the main -> dev sync PR (.github/workflows/sync-main-to-dev.yml): a merge, not work. */
export const SYNC_BRANCH = "chore/merge-main-to-dev";
/** How many fired (PR, line) keys a home issue remembers. */
export const MAX_TRIGGERED = 200;

const keyOf = (pr: number, line: string) => `${pr}:${line}`;

/** A PR merged: the agents it triggers, each home issue handed one fire per line. The home issue dedupes a repeat. A failure is the caller's to contain (it must not fail the merged PR's other work). */
export async function handOffAgentTriggers(deps: Deps, input: CoordinateInput): Promise<void> {
  const pr = input.payload.pull_request;
  const base = pr?.base_ref;
  if (!pr?.merged || !base || pr.head_ref === SYNC_BRANCH) return;
  const number = pr.number ?? input.issueNumber; // the item is the PR
  if (!(await deps.anyAgentEverSet())) return;
  for (const agent of await triggeredBy(deps, base)) {
    if (!(await deps.agentSwitchedOn(agent.id))) continue;
    const lines = linesOf(agent, input.owner, input.repo);
    if (lines.length === 0) continue;
    const home = await deps.agentHome(agent.id);
    if (home === null) {
      console.error(`${input.owner}/${input.repo}: ${agent.id} is triggered by PR #${number} but has no open home issue; not fired`);
      continue;
    }
    for (const line of lines) {
      await deps.forward(
        { owner: input.owner, repo: input.repo, issueNumber: home },
        { action: "orchestrator.agent_triggered", agent: agent.id, agentTrigger: { pr: number, title: pr.title ?? "", line } },
        `${input.deliveryId || "worker"}:agent:${agent.id}:${line}`,
      );
    }
  }
}

/** The agents in agents.json with a pr_merged trigger on `base`. */
async function triggeredBy(deps: Deps, base: string): Promise<Agent[]> {
  return (await deps.agentsConfig()).filter((a) => a.trigger?.event === "pr_merged" && a.trigger.base === base);
}

/** The home issue got an agent_triggered: fires the agent for that PR and line, unless it already was (the last MAX_TRIGGERED are kept), or the agent's trigger or switch has gone. Under the fire budget it is held instead, behind any older held one, and fired once the budget allows. */
export async function agentTriggered(deps: Deps, input: CoordinateInput, labels: string[]): Promise<CoordinateResult> {
  const agent = input.payload.agent;
  const trigger = input.payload.agentTrigger;
  if (!agent || !trigger) return { outcome: "no_event" };
  const config = await deps.agentConfig(agent);
  if (!stillTriggers(config, input, trigger.line, await deps.agentSwitchedOn(agent))) return { outcome: "no_event" };
  const key = keyOf(trigger.pr, trigger.line);
  const [fired, held] = await Promise.all([deps.getTriggered(agent), deps.getHeld(agent)]);
  if (fired.includes(key) || held.some((h) => keyOf(h.pr, h.line) === key)) return { outcome: "deduped" };
  const next = { pr: trigger.pr, title: trigger.title ?? "", line: trigger.line };
  // Shadow mode sends nothing, so there is no budget to spend and nothing to hold.
  if (!deps.enforced(EVENTS.AGENT_TRIGGERED)) return applyEvent(deps, input, EVENTS.AGENT_TRIGGERED, labels, { agent, pr: next.pr, line: next.line });
  return fireHeld(deps, input, labels, agent, [...held, next], next);
}

/** The Scheduler's pass (via the home issue's DO): fires what the budget now allows of the agent's held triggers. The ones it fired. */
export async function releaseHeld(deps: Deps, input: CoordinateInput, labels: string[], agent: string): Promise<HeldTrigger[]> {
  const held = await deps.getHeld(agent);
  if (held.length === 0 || !deps.enforced(EVENTS.AGENT_TRIGGERED)) return [];
  await fireHeld(deps, input, labels, agent, held, null);
  const fired = new Set(await deps.getTriggered(agent));
  return held.filter((h) => fired.has(keyOf(h.pr, h.line)));
}

/** Whether the agent's trigger, switch and this line are still there. */
function stillTriggers(config: Agent | null, input: CoordinateInput, line: string, on: boolean): config is Agent {
  return config?.trigger?.event === "pr_merged" && on && linesOf(config, input.owner, input.repo).includes(line);
}

/**
 * Fires `queue` (the held triggers, oldest first, with a new one last) one at a time, re-checking the budget before each.
 * Stops at the first that must wait (it and the rest stay held, bounded to MAX_TRIGGERED), or that the rules didn't
 * apply (nothing was fired). One whose agent trigger, switch or line has gone is dropped. `fresh` is
 * the trigger this call was made for: the result is its own, and its holding is logged once, here.
 */
async function fireHeld(deps: Deps, input: CoordinateInput, labels: string[], agent: string, queue: HeldTrigger[], fresh: HeldTrigger | null): Promise<CoordinateResult> {
  const fired = await deps.getTriggered(agent);
  const config = await deps.agentConfig(agent);
  const on = await deps.agentSwitchedOn(agent);
  let result: CoordinateResult = { outcome: "no_event" };
  const freshKey = fresh && keyOf(fresh.pr, fresh.line);
  const rest = [...queue];
  const save = async () => {
    if (rest.length > MAX_TRIGGERED) console.error(`${input.owner}/${input.repo}: ${agent} holds more than ${MAX_TRIGGERED} triggers; dropping the oldest`);
    await deps.setHeld(agent, rest.slice(-MAX_TRIGGERED));
  };
  while (rest.length > 0) {
    const next = rest[0];
    if (!next) break;
    const key = keyOf(next.pr, next.line);
    if (!stillTriggers(config, input, next.line, on)) {
      rest.shift(); // its trigger, switch or line has gone
      continue;
    }
    const wait = await deps.fireBudget();
    if (wait !== null) {
      await save();
      if (fresh && freshKey !== null && rest.some((h) => keyOf(h.pr, h.line) === freshKey)) {
        await deps.logTransition({
          deliveryId: input.deliveryId || null,
          owner: input.owner,
          repo: input.repo,
          issueNumber: 0,
          fromState: "-",
          event: "agent_skipped",
          toEffect: JSON.stringify({ agent, skipped: wait, pr: fresh.pr, line: fresh.line, held: true }),
          run: ROUTINES.AGENT,
          droppedReason: wait,
          mode: "enforce",
          actor: "worker",
        });
        return { outcome: "held", reason: wait };
      }
      return result;
    }
    // The fire reads the PR and line from the payload (apply.ts): each held one gets its own.
    const own: CoordinateInput = { ...input, payload: { ...input.payload, agent, agentTrigger: next } };
    const applied = await applyEvent(deps, own, EVENTS.AGENT_TRIGGERED, labels, { agent, pr: next.pr, line: next.line });
    if (key === freshKey) result = applied;
    if (applied.outcome !== "applied") {
      // Nothing was fired. One already held stays held for the next pass; the new one isn't kept, as before
      // the budget: the rules dropped it, so its redelivery (the claim is released) must be able to fire it.
      if (freshKey !== null) rest.splice(0, rest.length, ...rest.filter((h) => keyOf(h.pr, h.line) !== freshKey));
      await save();
      return key === freshKey ? applied : result.outcome === "no_event" ? applied : result;
    }
    rest.shift();
    fired.push(key);
    // After the fire, so one that failed is tried again; a crash between the two repeats the fire.
    await deps.setTriggered(agent, fired.slice(-MAX_TRIGGERED));
    await save();
  }
  await save();
  return result;
}
