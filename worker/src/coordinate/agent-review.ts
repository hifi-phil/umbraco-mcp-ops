// The specialist agent a PR's review is fired with (23-specialist-agents.md):
// the one that raised the issue the PR closes. review-loop runs one fresh
// review for it, after its own review passes. What to look for is that
// agent's skill's; the Worker only names it.

import { closingIssues } from "@orchestrator/graph/github/closing-refs";
import type { Deps, IssueRef } from "./types";

const MAX_CLOSING_ISSUES = 10;

/** The agent that reviews this PR, or null when none does. Its name is looked for, in order:
 *  1. the PR's own DO (saved when the build reported the PR, from the issue's DO);
 *  2. the DO of each issue the PR closes (a review that fires before the build's report, or a report
 *     that never comes).
 * Nowhere else: the marker in an issue's body is text anyone can edit.
 * The agent must have the review hook in agents.json. Its switch is not checked: the switch stops new work, not
 * reviews of the agent's own issues. A PR whose closing
 * issues have no name saved, or that closes none, gets no specialist, whatever is on. A failed read throws, as the
 * review gate's others do: the sweep tries again, rather than the PR passing without a review it should have had. */
export async function agentReviewing(deps: Deps, pr: IssueRef): Promise<string | null> {
  // No agent switch row for the repo, on or off: no lookup at all, so a failed GitHub read can't delay a plain review.
  if (!(await deps.anyAgentEverSet())) return null;
  const ref = `${pr.owner}/${pr.repo}#${pr.issueNumber}`;
  const skip = (reason: string): null => {
    console.warn(`specialist review skipped for ${ref}: ${reason}`);
    return null;
  };
  // The agent must have the hook, whatever its switch says now; otherwise, why not.
  const reviews = async (agent: string): Promise<string | null> => {
    return (await deps.agentConfig(agent))?.hooks.includes("review") ? null : `agent ${agent} has no review hook`;
  };

  const own = await deps.getReviewAgent();
  if (own) {
    const why = await reviews(own);
    return why === null ? own : skip(`the PR's agent was passed over (${why})`);
  }

  const pull = await deps.getIssue(pr.owner, pr.repo, pr.issueNumber);
  if (!pull) throw new Error(`${ref}: PR not readable`);
  // Capped: the body is a PR author's, and each ref costs a GitHub read.
  const refs = closingIssues(pull.body).slice(0, MAX_CLOSING_ISSUES);
  if (refs.length === 0) return skip("the PR closes no issue");
  const passedOver: string[] = [];
  for (const n of refs) {
    const agent = await deps.reviewAgentOf(n);
    if (!agent) continue;
    const why = await reviews(agent);
    if (why === null) return agent;
    passedOver.push(`#${n}: ${why}`);
  }
  return skip(
    passedOver.length
      ? `closing issues passed over (${passedOver.join("; ")})`
      : "no closing issue has an agent's name saved",
  );
}
