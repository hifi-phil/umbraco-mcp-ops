// Triage (21-triage-auto-merge.md): triage-loop rated a reviewed PR's blast
// radius; the Worker decides whether it merges itself (graph/triage.ts's
// decideTriage, on facts the Worker reads itself), then checks the merge
// gate as it does for a person's LABELS.AUTO_MERGING. Anything short of a
// clear yes goes to a person (LABELS.READY_FOR_REVIEW), with the reason.

import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { parseOutcomeArtifact } from "@orchestrator/graph/github/from-github";
import { deriveMergeGateOutcome, hardBlockReason } from "@orchestrator/graph/github/merge-gate";
import { decideTriage, type TriageDecision } from "@orchestrator/graph/triage";
import { depsFor, type CoordinateInput, type CoordinateResult, type Deps } from "./types";
import { applyEvent } from "./apply";
import { settledGateFacts } from "./merge-gate";
import { trustedAuthor } from "./release";

const BY = "(Automatic, from the orchestrator.)";

/** triage_tiered: end the triage run, decide, and merge or hold. */
export async function triageTiered(deps: Deps, input: CoordinateInput, currentLabels: string[]): Promise<CoordinateResult> {
  const outcome = parseOutcomeArtifact(input.payload.comment?.body);
  if (outcome?.outcome !== "triage_tiered") return { outcome: "no_event" };
  // It can merge code: only a trusted author's report counts.
  if (!(await trustedAuthor(deps, input))) return { outcome: "no_event" };
  const tiered = await applyEvent(deps, input, EVENTS.TRIAGE_TIERED, currentLabels);
  if (tiered.outcome !== "applied") return tiered;

  const where = { owner: input.owner, repo: input.repo, pr: input.issueNumber };
  const [{ policy }, paths, facts] = await Promise.all([
    deps.triageControls(),
    deps.getPullFiles(where.owner, where.repo, where.pr),
    settledGateFacts(deps, input),
  ]);
  let decision: TriageDecision = paths
    ? decideTriage({ reported: outcome.tier, paths, policy, ratedHead: outcome.head, head: facts.headSha ?? null })
    : { merge: false, tier: "a", why: "the Worker couldn't list the PR's files, so it counts as tier a" };
  if (decision.merge) {
    // The same gate a person's approval meets: conflicts and requested
    // changes stop it, and so does red CI (triage starts no CI fixes).
    const blocked = hardBlockReason(facts) ?? (deriveMergeGateOutcome(facts) === "soft" ? "CI is failing" : null);
    if (blocked) decision = { merge: false, tier: decision.tier, why: `the merge gate isn't clear (${blocked})` };
  }
  const driver = outcome.driver ? ` (${outcome.driver})` : "";

  if (decision.merge) {
    // merge-flow merges only the approved head: the commit the triage rated.
    if (deps.enforced(EVENTS.TRIAGE_MERGE)) await deps.setApprovedHead(outcome.head);
    const merged = await applyEvent(deps, input, EVENTS.TRIAGE_MERGE, currentLabels);
    if (merged.outcome === "applied") {
      await depsFor(deps, EVENTS.TRIAGE_MERGE).io.commentOnIssue(
        where.owner,
        where.repo,
        where.pr,
        `🤖 Triage: tier ${decision.tier}${driver}. This repo lets tier ${decision.tier} merge itself, so merge-flow is merging ` +
          `\`${outcome.head.slice(0, 7)}\`. ${BY}`,
      );
    }
    return merged;
  }
  const held = await applyEvent(deps, input, EVENTS.TRIAGE_HOLD, currentLabels);
  if (held.outcome === "applied") {
    await depsFor(deps, EVENTS.TRIAGE_HOLD).io.commentOnIssue(
      where.owner,
      where.repo,
      where.pr,
      `🧭 Triage: tier ${decision.tier}${driver}. Not merging itself: ${decision.why}. Waiting for a person ` +
        `(\`${LABELS.AUTO_MERGING}\` to merge, \`${LABELS.AUTO_REWORKING}\` for changes). ${BY}`,
    );
  }
  return held;
}
