// A specialist agent fired by an event on the repo (23-specialist-agents.md),
// not its schedule: today, a PR merged into the branch its `trigger` names
// (agents.json: {"event": "pr_merged", "base": "dev"}). The merged PR's item
// hands each such agent's home issue one `agent_triggered` per version line the
// repo lists for it (`repos["owner/repo"].lines`); the home issue fires the
// agent for that PR and line, once. Which agents exist and what they do on it
// is data and the skill's: nothing here names one.

import { linesOf, type Agent } from "@orchestrator/graph/agents";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { applyEvent } from "./apply";
import type { CoordinateInput, CoordinateResult, Deps } from "./types";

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

/** The home issue got an agent_triggered: fires the agent for that PR and line, unless it already was (the last MAX_TRIGGERED are kept), or the agent's trigger or switch has gone. */
export async function agentTriggered(deps: Deps, input: CoordinateInput, labels: string[]): Promise<CoordinateResult> {
  const agent = input.payload.agent;
  const trigger = input.payload.agentTrigger;
  if (!agent || !trigger) return { outcome: "no_event" };
  const config = await deps.agentConfig(agent);
  if (config?.trigger?.event !== "pr_merged" || !(await deps.agentSwitchedOn(agent))) return { outcome: "no_event" };
  if (!linesOf(config, input.owner, input.repo).includes(trigger.line)) return { outcome: "no_event" };
  const key = keyOf(trigger.pr, trigger.line);
  const fired = await deps.getTriggered(agent);
  if (fired.includes(key)) return { outcome: "deduped" };
  const result = await applyEvent(deps, input, EVENTS.AGENT_TRIGGERED, labels, { agent, pr: trigger.pr, line: trigger.line });
  // After the fire, so one that failed is tried again by its redelivery; a crash between the two repeats the fire. In shadow mode nothing was fired, so nothing is remembered: switching enforcement on must still fire it.
  if (result.outcome === "applied" && deps.enforced(EVENTS.AGENT_TRIGGERED)) await deps.setTriggered(agent, [...fired, key].slice(-MAX_TRIGGERED));
  return result;
}
