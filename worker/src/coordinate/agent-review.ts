// The specialist agent a PR's review is fired with (23-specialist-agents.md):
// the one that raised the issue the PR closes. review-loop runs one fresh
// review for it, after its own review passes. What to look for is that
// agent's skill's; the Worker only names it.

import { raisedBy } from "@orchestrator/graph/agents";
import { closingIssues } from "@orchestrator/graph/github/closing-refs";
import type { Deps, IssueRef } from "./types";

const MAX_CLOSING_ISSUES = 10;

/** The agent that reviews this PR, or null when none does: its closing issue was
 * opened by the App and carries an agent's marker, that agent is switched on for
 * the repo, and its agents.json entry has the review hook. A PR whose issue a
 * person opened, or that closes none, gets no specialist, whatever is on. A failed
 * read throws, as the review gate's others do: the sweep tries again, rather than
 * the PR passing without a review it should have had. */
export async function agentReviewing(deps: Deps, pr: IssueRef): Promise<string | null> {
  // No agent on for the repo: no lookup at all, so a failed GitHub read can't delay a plain review.
  if (!(await deps.anyAgentSwitchedOn())) return null;
  const ref = `${pr.owner}/${pr.repo}#${pr.issueNumber}`;
  const skip = (reason: string): null => {
    console.warn(`specialist review skipped for ${ref}: ${reason}`);
    return null;
  };
  const bot = await deps.botLogin();
  if (bot === null) return skip("the App's login is unknown");
  const pull = await deps.getIssue(pr.owner, pr.repo, pr.issueNumber);
  if (!pull) throw new Error(`${ref}: PR not readable`);
  // Capped: the body is a PR author's, and each ref costs a GitHub read.
  const refs = closingIssues(pull.body).slice(0, MAX_CLOSING_ISSUES);
  if (refs.length === 0) return skip("the PR closes no issue");
  const passedOver: string[] = [];
  for (const n of refs) {
    const issue = await deps.getIssue(pr.owner, pr.repo, n);
    // The marker is text anyone can write: only an issue the App opened counts as an agent's.
    const agent = issue?.author && issue.author === bot ? raisedBy(issue.body) : null;
    if (!agent) continue;
    if (!(await deps.agentSwitchedOn(agent))) {
      passedOver.push(`#${n}: agent ${agent} is off`);
      continue;
    }
    if ((await deps.agentConfig(agent))?.hooks.includes("review")) return agent;
    passedOver.push(`#${n}: agent ${agent} has no review hook`);
  }
  return skip(passedOver.length ? `closing issues passed over (${passedOver.join("; ")})` : "no closing issue the App opened with an agent marker");
}
