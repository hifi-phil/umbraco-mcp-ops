// The repo's fire budget (23-specialist-agents.md, *The fire budget*): one routine is shared by every
// lane and takes about 30 runs an hour, and work a person is waiting for comes first. One copy of the
// rule, for the Scheduler's daily agent fire and for a merge-triggered one (agent-trigger.ts).

import { AUTO_BUILD_CAP } from "@orchestrator/graph/build-triage";
import { FIRING_LABELS } from "@orchestrator/graph/graph";
import { buildsInFlight } from "./build-triage";
import type { Deps } from "./types";

/** What the budget reads: the repo's open items by label, and whether an item's fire is waiting out a rate limit. */
export type BudgetDeps = Pick<Deps, "openWithLabel"> & { deferred(issueNumber: number): Promise<boolean> };

/** Why an agent mustn't fire on the repo now, or null when the budget allows one. Throws if it can't be read: unknown isn't "none". */
export async function fireBudgetWait(deps: BudgetDeps, owner: string, repo: string): Promise<string | null> {
  if ((await buildsInFlight(deps, owner, repo)) >= AUTO_BUILD_CAP) return `${AUTO_BUILD_CAP} or more builds in flight`;
  const items = new Set((await Promise.all(FIRING_LABELS.map((l) => deps.openWithLabel(owner, repo, l)))).flat());
  const deferred = await Promise.all([...items].map((n) => deps.deferred(n)));
  return deferred.includes(true) ? "a rate-limited fire is still waiting" : null;
}
