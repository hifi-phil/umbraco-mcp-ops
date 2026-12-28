// Build triage (22-build-triage.md): build-triage judges whether a new issue
// may go straight to a build and reports build_triage_rated with a verdict.
// The judgement is the skill's; the orchestrator only looks the verdict up in
// the repo's switches (coordinate/build-triage.ts).
//
//   build    clear, one problem, nothing for a person to decide: LABELS.AI_READY
//   discuss  unclear or several problems: LABELS.AI_DISCUSSING
//   person   needs a decision only a person can make: LABELS.AI_BLOCKED
//   hold     a duplicate, or overlaps open work: LABELS.AI_BLOCKED

export const VERDICTS = ["build", "discuss", "person", "hold"] as const;
export type Verdict = (typeof VERDICTS)[number];

export const isVerdict = (v: unknown): v is Verdict => typeof v === "string" && (VERDICTS as readonly string[]).includes(v);

/** The repo's build-triage switches (worker/src/controls.ts). */
export type BuildTriageControls = { on: boolean; autoBuild: boolean; autoDiscuss: boolean };

export type BuildTriageStep = "build" | "discuss" | "recommend" | "full" | "held";

/** At most this many builds in flight on a repo (an issue building, or its PR
 * in review or rework) before triage stops starting more: each build fires
 * reviews, reworks and a merge, and too many at once trip the routine fire
 * limit, which stalls every loop on the repo. */
export const AUTO_BUILD_CAP = 2;

/** What the Worker does with a verdict: start the lane the switches allow,
 * recommend it with the label left to a person (`full`: the switch allows it,
 * but the repo already has {@link AUTO_BUILD_CAP} builds in flight), or hold
 * for a person. */
export function stepFor(verdict: Verdict, c: Pick<BuildTriageControls, "autoBuild" | "autoDiscuss">, buildsInFlight = 0): BuildTriageStep {
  if (verdict === "build") return !c.autoBuild ? "recommend" : buildsInFlight >= AUTO_BUILD_CAP ? "full" : "build";
  if (verdict === "discuss") return c.autoDiscuss ? "discuss" : "recommend";
  return "held";
}
