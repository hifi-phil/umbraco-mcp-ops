// Triage (21-triage-auto-merge.md): triage-loop rated a reviewed PR's blast
// radius. The Worker only looks the tier up in the repo's switches: allowed,
// LABELS.AUTO_MERGING and merge-flow, pinned to the commit the triage rated;
// otherwise a person (LABELS.READY_FOR_REVIEW).

import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { parseOutcomeArtifact } from "@orchestrator/graph/github/from-github";
import { mayMerge } from "@orchestrator/graph/triage";
import { depsFor, type CoordinateInput, type CoordinateResult, type Deps } from "./types";
import { applyEvent } from "./apply";
import { trustedAuthor } from "./release";

const BY = "(Automatic, from the orchestrator.)";

/** triage_tiered: end the triage run, then merge or hold by the repo's switch for the tier. */
export async function triageTiered(deps: Deps, input: CoordinateInput, currentLabels: string[]): Promise<CoordinateResult> {
  const outcome = parseOutcomeArtifact(input.payload.comment?.body);
  if (outcome?.outcome !== "triage_tiered") return { outcome: "no_event" };
  // It can merge code: only a trusted author's report counts.
  if (!(await trustedAuthor(deps, input))) return { outcome: "no_event" };
  const tiered = await applyEvent(deps, input, EVENTS.TRIAGE_TIERED, currentLabels);
  if (tiered.outcome !== "applied") return tiered;

  const { tier, head } = outcome;
  const driver = outcome.driver ? ` (${outcome.driver})` : "";
  const { policy } = await deps.triageControls();
  const say = (event: typeof EVENTS.TRIAGE_MERGE | typeof EVENTS.TRIAGE_HOLD, text: string) =>
    depsFor(deps, event).io.commentOnIssue(input.owner, input.repo, input.issueNumber, `${text} ${BY}`);

  if (mayMerge(tier, policy)) {
    // merge-flow merges only the approved head: the commit the triage rated.
    if (deps.enforced(EVENTS.TRIAGE_MERGE)) await deps.setApprovedHead(head);
    const merged = await applyEvent(deps, input, EVENTS.TRIAGE_MERGE, currentLabels);
    if (merged.outcome === "applied") {
      await say(EVENTS.TRIAGE_MERGE, `🤖 Triage: tier ${tier}${driver}. This repo lets tier ${tier} merge itself, so merge-flow is merging \`${head.slice(0, 7)}\`.`);
    }
    return merged;
  }
  const held = await applyEvent(deps, input, EVENTS.TRIAGE_HOLD, currentLabels);
  if (held.outcome === "applied") {
    const why = tier === "a" ? "tier a never merges itself" : `this repo doesn't let tier ${tier} merge itself`;
    await say(
      EVENTS.TRIAGE_HOLD,
      `🧭 Triage: tier ${tier}${driver}. Not merging itself: ${why}. Waiting for a person ` +
        `(\`${LABELS.AUTO_MERGING}\` to merge, \`${LABELS.AUTO_REWORKING}\` for changes).`,
    );
  }
  return held;
}
