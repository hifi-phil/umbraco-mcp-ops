// The specialist agents a PR's review is fired with (23-specialist-agents.md):
// review-loop runs one fresh review per agent, after its own review passes.
// What to look for is each agent's skill's; the Worker only matches.

import { reviewsPull } from "@orchestrator/graph/agents";
import type { Deps, IssueRef } from "./types";

/** The switched-on agents that review this PR, in agents.json's order. With none
 * on for the review hook, GitHub isn't asked about the PR. A failed read throws,
 * as the review gate's others do: the sweep tries again, rather than the PR
 * passing without a review it should have had. */
export async function agentsReviewing(deps: Deps, pr: IssueRef): Promise<string[]> {
  const agents = (await deps.agentsSwitchedOn()).filter((a) => a.hooks.includes("review"));
  if (agents.length === 0) return [];
  const [files, { baseRef }] = await Promise.all([
    deps.getChangedFiles(pr.owner, pr.repo, pr.issueNumber),
    deps.getPullDetails(pr.owner, pr.repo, pr.issueNumber),
  ]);
  return agents.filter((a) => reviewsPull(a, files, baseRef)).map((a) => a.id);
}
