// The absolute list of every domain event the reducer understands.
//
// Unlike LABELS, this one isn't closing a safety gap — translate()'s return
// type is already declared `Event | null`, so the compiler already rejects
// a typo'd event name at the return statement. It exists anyway so every
// fixed-vocabulary string in this system is named once, not just the ones
// the type checker happened to leave exposed — a readability choice, not a
// correctness one.

export const EVENTS = {
  // issue lifecycle
  LABELLED_AI_READY: "labelled_ai_ready",
  BUILD_SUCCEEDED: "build_succeeded",
  BUILD_BLOCKED: "build_blocked",
  LABELLED_AUTO_RELEASING: "labelled_auto_releasing",
  RELEASE_BLOCKED: "release_blocked",
  RELEASE_PUBLISHED: "release_published",
  // The pre-publish review passed: the Worker merges the release PR.
  RELEASE_APPROVED: "release_approved",
  // The Worker merged it (raised by the Worker itself): the after part runs.
  RELEASE_MERGED: "release_merged",
  LABELLED_AI_DISCUSSING: "labelled_ai_discussing",
  // A trusted human's reply on an open LABELS.AI_DISCUSSING issue: loop-dispatch fires
  // the next discussion round on it (route-event.sh's issue_comment case).
  DISCUSSION_REPLY: "discussion_reply",
  // The loop (or a human) taking its trigger label off. Native, and the
  // loops do it every time, unlike the outcome comment (shadow run 1, see
  // 13-shadow-results.md), so it's what tells the watchdog a run is over.
  UNLABELLED_AI_READY: "unlabelled_ai_ready",
  UNLABELLED_AUTO_RELEASING: "unlabelled_auto_releasing",
  // auto-release-loop's Step 4 closes the issue on publish.
  ISSUE_CLOSED: "issue_closed",
  // PR lifecycle
  LABELLED_AUTO_REWORKING: "labelled_auto_reworking",
  REWORK_PUSHED: "rework_pushed",
  // A push by a rework the Worker started because CI failed under
  // LABELS.AUTO_MERGING (coordinate/ tells it apart from a review rework).
  CI_FIX_PUSHED: "ci_fix_pushed",
  UNLABELLED_AUTO_REWORKING: "unlabelled_auto_reworking",
  // A PR asked for review rework once more than the cap allows (Phase 9):
  // raised by the Worker from its own count of rounds, not by GitHub.
  REWORK_CAP_REACHED: "rework_cap_reached",
  LABELLED_AUTO_MERGING: "labelled_auto_merging",
  MERGE_GATE_FAILED_SOFT: "merge_gate_failed_soft",
  MERGE_GATE_FAILED_HARD: "merge_gate_failed_hard",
  // CI finished green on a LABELS.AUTO_MERGING PR (the Worker's own re-check):
  // merge-flow is fired again, since one that ran while a check was still
  // queued finished without merging (PR #228, 05-10-2026).
  MERGE_GATE_PASSED: "merge_gate_passed",
  UNLABELLED_AUTO_MERGING: "unlabelled_auto_merging",
  MERGED: "merged",
  // The review (15-agent-splits.md). LABELS.AI_REVIEWING added (by the build or a
  // person) or removed; then the Worker's own reading of the PR's CI:
  // green fires review-loop, red hands the PR to rework-loop first.
  LABELLED_AI_REVIEWING: "labelled_ai_reviewing",
  UNLABELLED_AI_REVIEWING: "unlabelled_ai_reviewing",
  REVIEW_CI_PASSED: "review_ci_passed",
  REVIEW_CI_FAILED: "review_ci_failed",
  // A push by a rework started from LABELS.AI_REVIEWING (a CI fix or the review's
  // findings): back to LABELS.AI_REVIEWING, to wait for CI and be reviewed again.
  REVIEW_FIX_PUSHED: "review_fix_pushed",
  // review-loop's outcomes (agent-outcomes artifacts).
  REVIEW_PASSED: "review_passed",
  REVIEW_FINDINGS: "review_findings",
  REVIEW_BLOCKED: "review_blocked",
  // review_passed on a repo with triage switched on (coordinate/ reads the
  // repo's control and raises this in place of REVIEW_PASSED): to
  // LABELS.AI_MERGE_TRIAGING, firing merge-triage.
  REVIEW_PASSED_MERGE_TRIAGE: "review_passed_merge_triage",
  // merge-triage's outcome: the PR's tier and the head it rated.
  MERGE_TRIAGE_TIERED: "merge_triage_tiered",
  // The Worker's decision on it (coordinate/merge-triage.ts): the repo allows this
  // tier to merge itself and the merge gate is clear, or it goes to a person.
  MERGE_TRIAGE_ALLOWED: "merge_triage_allowed",
  MERGE_TRIAGE_HELD: "merge_triage_held",
  // A trusted author opened an issue on a repo with build triage switched on
  // (coordinate/ turns issues.opened into this): to LABELS.AI_BUILD_TRIAGING,
  // firing build-triage.
  BUILD_TRIAGE_REQUESTED: "build_triage_requested",
  // build-triage's outcome: its verdict on the issue.
  BUILD_TRIAGE_RATED: "build_triage_rated",
  // The Worker's step on it (coordinate/build-triage.ts, graph/build-triage.ts):
  // start the build or the discussion the repo's switches allow, recommend it
  // with the label left to a person, or hold it for a person.
  BUILD_TRIAGE_BUILD: "build_triage_build",
  BUILD_TRIAGE_DISCUSS: "build_triage_discuss",
  BUILD_TRIAGE_RECOMMENDED: "build_triage_recommended",
  BUILD_TRIAGE_HELD: "build_triage_held",
  // Outcomes that replace a session's own last label write (the Worker is the
  // only thing that writes a lane label): rework-loop with nothing to push,
  // merge-flow's hard block the gate missed, issue-discuss-loop at its cap.
  REWORK_NO_CHANGE: "rework_no_change",
  MERGE_BLOCKED: "merge_blocked",
  DISCUSSION_CAPPED: "discussion_capped",
  // issue-discuss-loop: a person agreed the plan (coordinate/agent-discuss.ts).
  DISCUSSION_AGREED: "discussion_agreed",
  // the watchdog — the one event NOT sourced from GitHub. The DO raises it
  // itself when a routine it fired hasn't produced an outcome within the
  // watchdog window (worker/src/coordinate/watchdog.ts's coordinateWatchdogExpired).
  // Still a directly-observed fact, not a guess: "no outcome seen for
  // attempt X by time T" is exactly what the DO knows first-hand.
  WATCHDOG_EXPIRED: "watchdog_expired",
  // A PR trigger label (AI_REVIEWING, AUTO_REWORKING, AUTO_MERGING), or the
  // review hand-off (orchestrator.review_requested), on a PR into the repo's
  // default branch, which a loop PR never targets (#578). Not from
  // GitHub as such: coordinate/webhook.ts reads the PR's base and raises this
  // in place of the label's own rule, so nothing fires.
  WRONG_BASE: "wrong_base",
  // The issue's stages after its PR (07: issue stages). Not from GitHub
  // either: the Worker hands them from one item to another. pr_merged, from
  // a merged PR to each issue its description closes; released, from a
  // published release to each issue waiting for one.
  PR_MERGED: "pr_merged",
  RELEASED: "released",
  // A specialist agent's daily fire (graph/agents.ts). Not from GitHub: the
  // Worker's Scheduler hands it to the agent's home issue.
  AGENT_SCHEDULED: "agent_scheduled",
  // Or by an event on the repo (a `trigger` in agents.json): a PR merged into
  // the trigger's base. Not from GitHub as such: the merged PR's DO hands it to
  // the home issue, once per (PR, line).
  AGENT_TRIGGERED: "agent_triggered",
  // Its run's outcomes, on that home issue: an issue to raise, or nothing.
  AGENT_ISSUE_PROPOSED: "agent_issue_proposed",
  AGENT_NOOP: "agent_noop",
  // The discussion on an issue an agent raised (coordinate/agent-discuss.ts).
  // Raised by the Worker: issue-discuss-loop commented, so the agent answers;
  // or the agent has used up its replies, so a person takes over.
  AGENT_DISCUSS_REQUESTED: "agent_discuss_requested",
  AGENT_DISCUSS_CAPPED: "agent_discuss_capped",
  // Its run's outcomes there. A plain answer (`agent_reply`) has no event of its
  // own: it is a DISCUSSION_REPLY, like a person's.
  AGENT_PLAN_AGREED: "agent_plan_agreed",
  AGENT_NEEDS_PERSON: "agent_needs_person",
} as const;

export type Event = (typeof EVENTS)[keyof typeof EVENTS];

export const ALL_EVENTS: readonly Event[] = Object.values(EVENTS);
