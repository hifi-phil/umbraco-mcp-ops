// coordinate/: the core dispatch logic, dependency-injected (Deps) and
// tested with plain vitest. One file per job:
//
//   types.ts           Deps, rows, results, the shadow/enforce switches
//   apply.ts           the shared reduce -> labels -> fire -> log tail
//   webhook.ts         a GitHub webhook (and manual_override, check_suite)
//   merge-gate.ts      LABELS.AUTO_MERGING's hard block and CI-fix hand-off
//   review-gate.ts     LABELS.AI_REVIEWING's CI gate, and the review's caps
//   stages.ts          the issue's stages after its PR: hand-offs between items
//   release.ts         the release split: merge on approval, Slack on the Release
//   routine-signal.ts  a routine's heartbeat, completion, outcome, block or end
//   agent.ts           a specialist agent's outcome: the issue it proposes, its caps
//   agent-trigger.ts  an agent fired by a PR merged into its trigger's base, once per PR and line
//   agent-discuss.ts   that agent in the discussion on an issue it raised
//   outcome-dedupe.ts  one outcome, two carriers (signal and comment): applied once
//   watchdog.ts        the watchdog's expiry
//   reconcile.ts       the sweep's left-behind check
//
// The DO (issue-coordinator.ts) wires Deps to real storage, D1 and GitHub.

export * from "./types";
export { deriveState, labelsOf } from "./apply";
export { buildsInFlight } from "./build-triage";
export { releaseHeld } from "./agent-trigger";
export { fireBudgetWait, type BudgetDeps } from "./fire-budget";
export { coordinateWebhook, unapprovedHeadReason } from "./webhook";
export { MERGEABLE_RETRIES, MERGEABLE_RETRY_MS } from "./merge-gate";
export * from "./routine-signal";
export * from "./watchdog";
export * from "./reconcile";
