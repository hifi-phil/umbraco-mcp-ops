// The absolute list of every loop/routine the reducer can fire. Real skill
// names from plugins/*/skills/*/SKILL.md, not invented — see
// 09-phase-1-real-graph.md for the audit each one comes from.
//
// Before this, `Rule.run` was typed as a bare `string`, so a typo
// ("issue-buld-loop") would compile cleanly and only fail at runtime,
// against the real routines API. Same category of gap LABELS closed.

export const ROUTINES = {
  ISSUE_BUILD_LOOP: "issue-build-loop",
  AUTO_RELEASE_LOOP: "auto-release-loop",
  ISSUE_DISCUSS_LOOP: "issue-discuss-loop",
  REWORK_LOOP: "rework-loop",
  MERGE_FLOW: "merge-flow",
  // The adversarial PR review (15-agent-splits.md), fired by LABELS.AI_REVIEWING once
  // CI is green. Its skill lands with the skill changes; until then only
  // the e2e stub answers this route.
  REVIEW_LOOP: "review-loop",
  // The release's after part (17-release-flow.md): a skinny agent, fired once
  // the Worker has merged the release PR. It waits for the repo's own tag,
  // posts the release note, merges main back into dev, and reports
  // release_published with the tag.
  RELEASE_PUBLISH: "release-publish",
  // Rates a reviewed PR's blast radius (graph/merge-triage.ts) and reports
  // merge_triage_tiered; never reviews code, never writes labels. Fired from
  // LABELS.AI_MERGE_TRIAGING on repos with triage switched on.
  MERGE_TRIAGE: "merge-triage",
  // Judges whether a new issue may go straight to a build (graph/build-triage.ts)
  // and reports build_triage_rated; never writes code, never writes labels.
  // Fired from LABELS.AI_BUILD_TRIAGING on repos with build triage switched on.
  BUILD_TRIAGE: "build-triage",
  // A specialist agent (graph/agents.ts), fired daily from its own DO (LABELS.AI_AGENT) on
  // repos that switched it on, and by an event (a PR merged into its trigger's base). One routine for every agent: the fire text names
  // which (`route=agent agent=<id>`, plus `pr=` when an event fired it), and loop-dispatch runs the skill `agent-<id>`.
  AGENT: "agent",
} as const;

export type Routine = (typeof ROUTINES)[keyof typeof ROUTINES];

export const ALL_ROUTINES: readonly Routine[] = Object.values(ROUTINES);
