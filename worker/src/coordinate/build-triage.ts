// Build triage (22-build-triage.md): a trusted author's new issue goes to
// build-triage on a repo with build triage switched on. The Worker only checks
// GitHub facts (the switch, the author's write access, no lane label yet) and
// looks the reported verdict up in the repo's switches: start the build or the
// discussion, recommend it with the label left to a person, or hold it
// (LABELS.AI_BLOCKED). The judgement is the skill's.

import { LABELS, ALL_LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { parseOutcomeArtifact } from "@orchestrator/graph/github/from-github";
import { AUTO_BUILD_CAP, stepFor } from "@orchestrator/graph/build-triage";
import { depsFor, type CoordinateInput, type CoordinateResult, type Deps, type IssueRef } from "./types";
import { applyEvent } from "./apply";
import { TRUSTED_ASSOCIATIONS, trustedAuthor } from "./release";

const BY = "(Automatic, from the orchestrator.)";

/** A discussion ended: a person took LABELS.AI_DISCUSSING off, leaving no lane chosen.
 * Triage runs again on the agreed body, so an agreed plan can build without an
 * LABELS.AI_READY step. Not when the Worker took it off (at the round cap the issue
 * goes to a person), and not when a person chose a lane in the same move. Only
 * someone with triage access can remove a label, so the actor needs no other check. */
export async function buildTriageAfterDiscussion(deps: Deps, input: CoordinateInput): Promise<CoordinateInput | null> {
  const { issue, labels, sender } = input.payload;
  if (!issue || issue.is_pr || sender?.type === "Bot") return null;
  if (labels?.some((l) => (ALL_LABELS as readonly string[]).includes(l))) return null;
  if (!(await deps.buildTriageControls()).on) return null;
  return { ...input, payload: { ...input.payload, action: "orchestrator.build_triage_requested" } };
}

/** Builds in flight on a repo: an issue building, or a PR in review or rework. */
export async function buildsInFlight(deps: Pick<Deps, "openWithLabel">, owner: string, repo: string): Promise<number> {
  const lists = await Promise.all([LABELS.AI_READY, LABELS.AI_REVIEWING, LABELS.AUTO_REWORKING].map((l) => deps.openWithLabel(owner, repo, l)));
  return new Set(lists.flat()).size;
}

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

/** An issue the Worker itself just raised for a specialist agent (agent.ts, the
 * only caller): handed to build triage as a trusted author's would be. There is
 * no author check, since its author is the App; the agent's proposal was
 * checked instead. The issue's own item dedupes a repeat. */
export async function triageRaisedIssue(deps: Deps, issue: IssueRef): Promise<void> {
  await deps.forward(issue, { action: "orchestrator.build_triage_requested" }, `agent-raised:#${issue.issueNumber}`);
}

const STEP_EVENT = {
  build: EVENTS.BUILD_TRIAGE_BUILD,
  discuss: EVENTS.BUILD_TRIAGE_DISCUSS,
  recommend: EVENTS.BUILD_TRIAGE_RECOMMENDED,
  full: EVENTS.BUILD_TRIAGE_RECOMMENDED,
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
  const controls = await deps.buildTriageControls();
  // Only counted when the switch would start a build: a GitHub fact, not a re-check of the verdict.
  const inFlight = verdict === "build" && controls.autoBuild ? await buildsInFlight(deps, input.owner, input.repo) : 0;
  const step = stepFor(verdict, controls, inFlight);
  const event = STEP_EVENT[step];
  const applied = await applyEvent(deps, input, event, currentLabels);
  if (applied.outcome !== "applied") return applied;

  const lane = verdict === "build" ? LABELS.AI_READY : LABELS.AI_DISCUSSING;
  const text = {
    build: `🤖 Build triage: build. ${reason} This repo lets triage start builds, so issue-build-loop is starting.`,
    discuss: `🤖 Build triage: discuss. ${reason} This repo lets triage start discussions, so issue-discuss-loop is starting.`,
    recommend: `🧭 Build triage recommends \`${lane}\`: ${reason} This repo doesn't let triage add it, so add \`${lane}\` to go ahead.`,
    full:
      `🧭 Build triage recommends \`${lane}\`: ${reason} This repo already has ${inFlight} builds in flight ` +
      `(triage starts at most ${AUTO_BUILD_CAP}), so it didn't start this one: add \`${lane}\` when one finishes.`,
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
