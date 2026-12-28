// Build triage (22-build-triage.md): a trusted author's new issue goes to
// build-triage on a repo with build triage switched on. The Worker only checks
// GitHub facts (the switch, the author's write access, no lane label yet) and
// looks the reported verdict up in the repo's switches: start the build or the
// discussion, recommend it with the label left to a person, or hold it
// (LABELS.AI_BLOCKED). The judgement is the skill's.

import { LABELS, ALL_LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { parseOutcomeArtifact } from "@orchestrator/graph/github/from-github";
import { stepFor } from "@orchestrator/graph/build-triage";
import { depsFor, type CoordinateInput, type CoordinateResult, type Deps } from "./types";
import { applyEvent } from "./apply";
import { TRUSTED_ASSOCIATIONS, trustedAuthor } from "./release";

const BY = "(Automatic, from the orchestrator.)";

/** issues.opened: the hand-off to build triage, or null when it doesn't apply. */
export async function buildTriageRequest(deps: Deps, input: CoordinateInput): Promise<CoordinateInput | null> {
  const { issue, labels } = input.payload;
  // Its text becomes an agent's instructions: only someone with write access.
  if (!issue || issue.is_pr || !TRUSTED_ASSOCIATIONS.includes(issue.author_association ?? "")) return null;
  // A person already chose a lane (or any tracked state): theirs wins.
  if (labels?.some((l) => (ALL_LABELS as readonly string[]).includes(l))) return null;
  if (!(await deps.buildTriageControls()).on) return null;
  return { ...input, payload: { ...input.payload, action: "orchestrator.build_triage_requested" } };
}

const STEP_EVENT = {
  build: EVENTS.BUILD_TRIAGE_BUILD,
  discuss: EVENTS.BUILD_TRIAGE_DISCUSS,
  recommend: EVENTS.BUILD_TRIAGE_RECOMMENDED,
  held: EVENTS.BUILD_TRIAGE_HELD,
} as const;

/** build_triage_rated: end the triage run, then apply the step the repo's switches allow. */
export async function buildTriageRated(deps: Deps, input: CoordinateInput, currentLabels: string[]): Promise<CoordinateResult> {
  const outcome = parseOutcomeArtifact(input.payload.comment?.body);
  if (outcome?.outcome !== "build_triage_rated") return { outcome: "no_event" };
  // It can start a build: only a trusted author's report counts.
  if (!(await trustedAuthor(deps, input))) return { outcome: "no_event" };
  const rated = await applyEvent(deps, input, EVENTS.BUILD_TRIAGE_RATED, currentLabels);
  if (rated.outcome !== "applied") return rated;

  const { verdict, reason } = outcome;
  const step = stepFor(verdict, await deps.buildTriageControls());
  const event = STEP_EVENT[step];
  const applied = await applyEvent(deps, input, event, currentLabels);
  if (applied.outcome !== "applied") return applied;

  const lane = verdict === "build" ? LABELS.AI_READY : LABELS.AI_DISCUSSING;
  const text = {
    build: `🤖 Build triage: build. ${reason} This repo lets triage start builds, so issue-build-loop is starting.`,
    discuss: `🤖 Build triage: discuss. ${reason} This repo lets triage start discussions, so issue-discuss-loop is starting.`,
    recommend: `🧭 Build triage recommends \`${lane}\`: ${reason} This repo doesn't let triage add it, so add \`${lane}\` to go ahead.`,
    held:
      verdict === "hold"
        ? `🧭 Build triage: on hold. ${reason}${outcome.overlap ? ` Overlaps: ${outcome.overlap}.` : ""} ` +
          `Add \`${LABELS.AI_READY}\` or \`${LABELS.AI_DISCUSSING}\` once that's resolved.`
        : `🧭 Build triage: needs a person. ${reason}${outcome.decision ? ` To decide: ${outcome.decision}.` : ""} ` +
          `Add \`${LABELS.AI_READY}\` or \`${LABELS.AI_DISCUSSING}\` once it's decided.`,
  }[step];
  await depsFor(deps, event).io.commentOnIssue(input.owner, input.repo, input.issueNumber, `${text} ${BY}`);
  return applied;
}
