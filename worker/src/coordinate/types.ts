// The core dispatch logic, as a dependency-injected pure(ish) function --
// no ctx.storage, no real fetch, nothing DO-specific. Tested with plain
// vitest (coordinate.test.ts), same as everything in graph/. The DO class
// (issue-coordinator.ts) is a thin wrapper that wires this to real
// storage/D1/GitHub calls; that wiring itself is NOT covered by these
// tests (no Miniflare/vitest-pool-workers in this pass — see
// issue-coordinator.ts's header for what that leaves unverified).

// This file: the shared vocabulary of coordinate/: the Deps every handler
// takes, the row and result types, and the mode switches (shadow/enforce).

import type { MergePolicy } from "@orchestrator/graph/merge-triage";
import type { BuildTriageControls } from "@orchestrator/graph/build-triage";
import type { Agent } from "@orchestrator/graph/agents";
import { LABELS, type Label } from "@orchestrator/graph/constants/labels";
import type { LogEntry } from "../db/log-entries";
import { type Rule, type State } from "@orchestrator/graph/graph";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { type WebhookPayload } from "@orchestrator/graph/github/from-github";
import { type MergeGateFacts } from "@orchestrator/graph/github/merge-gate";
import { EVENTS, type Event } from "@orchestrator/graph/constants/events";
import { type MergeMethod } from "@orchestrator/graph/outcomes";

// A GitHub label-add webhook is only delivered *after* the label already
// exists on the issue/PR — so a fresh getLabels() read for a "labelled_X"
// event always shows X already present. reduce()'s rules for these events
// are keyed on the state *before* X was added ("none"), so the label that
// this specific event just added has to be excluded before deriving
// `current`, or the rule with `from: "none"` never matches its own
// trigger. Must stay in sync with the label-name switches in
// graph/github/from-github.ts's translate() — completeness is checked in
// coordinate.test.ts.
export const LABEL_JUST_ADDED_BY: Partial<Record<Event, Label>> = {
  [EVENTS.LABELLED_AI_READY]: LABELS.AI_READY,
  [EVENTS.LABELLED_AUTO_RELEASING]: LABELS.AUTO_RELEASING,
  [EVENTS.LABELLED_AI_DISCUSSING]: LABELS.AI_DISCUSSING,
  [EVENTS.LABELLED_AUTO_REWORKING]: LABELS.AUTO_REWORKING,
  [EVENTS.LABELLED_AUTO_MERGING]: LABELS.AUTO_MERGING,
  [EVENTS.LABELLED_AI_REVIEWING]: LABELS.AI_REVIEWING,
};

/** The key of a specialist agent's own Durable Object on a repo (the same class as an issue's): its record, pending fire,
 * held triggers and fired PRs. Lowercased like an issue's key, since GitHub's names are case-insensitive. */
export const agentKey = (owner: string, repo: string, agent: string): string => `agent:${agent}:${owner}/${repo}`.toLowerCase();

/** A merged PR an event-triggered agent is waiting to be fired for. */
export type HeldTrigger = { pr: number; title: string };

export type TransitionRow = {
  // The GitHub delivery (X-GitHub-Delivery) that caused this row; null for
  // a row nothing delivered: the watchdog's own expiry, and the sweep's rows
  // (`sweep`, `reconcile_refire`, and what a re-fire or its gate applies).
  deliveryId: string | null;
  owner: string;
  repo: string;
  issueNumber: number;
  fromState: string;
  event: string;
  toEffect: string | null; // JSON.stringify(rule.to), or null if nothing fired
  run: string | null;
  droppedReason: string | null; // null only when a rule actually fired
  mode: Mode; // whether this event's writes were real (see Deps.enforced)
  // Who caused it: the webhook's sender, "watchdog" / "sweep" / "scheduler" for the
  // Worker's own, or "routine-signal" for a routine's explicit report; null
  // when unknown.
  actor?: string | null;
};

// The routines API limits how often one routine can be fired (21-10-2026: a
// 429 "This routine's fire rate limit has been reached. Try again in 30m21s.").
// Every loop for a repo shares its one routine, so a busy spell stalls them all.
// The fire isn't lost, only early: callers defer it to retryAt (apply.ts).
// Thrown by routines-client.ts; here so coordinate/ needn't import the I/O.
export class FireRateLimited extends Error {
  constructor(
    message: string,
    readonly retryAt: number,
  ) {
    super(message);
    this.name = "FireRateLimited";
  }
}

/** A comment on an issue or PR, as the watchdog's recovery reads it. */
export type IssueComment = {
  body: string;
  createdAt: string; // ISO timestamp
  login: string;
  authorAssociation: string;
  userType: "Bot" | "User";
};

export type PendingFire = {
  owner: string;
  repo: string;
  issueNumber: number;
  run: string;
  // Which specialist agent an agent fire is for (graph/agents.ts): the fire text names it.
  agent?: string;
  // The id of the log_token an agent's raise run was fired with (work-log.ts), set by the DO's fireRoutine: only a
  // report carrying that token is this run's (routine-signal.ts).
  jti?: string;
  // The merged PR an event-triggered agent fire is for (agent-trigger.ts): the fire text names it as `pr=`.
  trigger?: { pr: number };
  // The specialist agent a review-loop fire asks for a review (agent-review.ts): the fire text names it as `agent=`.
  reviewer?: string;
  // The last "process" heartbeat for this attempt (03-components.md §3.4),
  // so a watchdog expiry can say where the run got to, not just "timed out".
  lastStep?: string;
  lastStepAt?: string; // ISO timestamp
  // When its watchdog is due (epoch ms), set by the DO's setPendingFire. A
  // watchdog alarm that started before a newer fire (or heartbeat) replaced
  // this one finds it not yet due, and leaves it to that fire's own alarm.
  dueAt?: number;
  // When the run was fired (epoch ms), set by the DO's setPendingFire and kept
  // by heartbeats: an expiry looks for the outcome comment posted since then
  // (watchdog.ts's recoverOutcome).
  firedAt?: number;
  // Set when the watchdog has already fired this run once more (watchdog.ts):
  // a second silent expiry goes to LABELS.AI_STUCK. A new fire starts clean.
  retried?: boolean;
  // Set once the run has said it's waiting on a permission it can't get
  // unattended (routine-signal.ts's "blocked"), so that's commented once per fire.
  // Its dueAt is then at most the blocked signal + BLOCKED_WATCHDOG_MINUTES (an earlier one stays; the DO keeps it).
  blocked?: boolean;
  // A fire the routines API rate-limited (FireRateLimited): not sent yet. The
  // alarm is set for deferUntil instead of the watchdog's timeout, and sends
  // it then (watchdog.ts). unwatched: once sent, don't watch it (a discussion).
  deferUntil?: number;
  unwatched?: boolean;
};

// returnTo: where the fix's push goes back to, LABELS.AUTO_MERGING (the default) or
// LABELS.AI_REVIEWING (CI red before the review).
export type Shipped = { pr: number; sha: string };

export type PullDetails = { headRef: string; headSha: string; baseRef: string; defaultBranch: string; merged: boolean; open: boolean };

export type CiFix = { attempts: number; pending: boolean; returnTo?: Label };

// The review's own rounds on this PR: how many times review-loop has asked
// for changes, and whether rework-loop is out fixing them now.
export type ReviewLoop = { botRounds: number; fixPending: boolean };

/**
 * A change to the issue's live-status row (03-components.md §3.6, the
 * dashboard's table). Side effect only: nothing reads it back to decide.
 * - transition: an enforced rule applied (or a sweep re-fire); `run` is the
 *   routine it fired, if any, and `running` whether that run is watched
 * - step: a heartbeat; done: the run reported completion
 * - rework: a CI-fix rework was handed out (its new count)
 * - gone: the issue closed, or has nothing left to show; reopened: it can
 *   show again
 */
export type StatusUpdate =
  | { kind: "transition"; state: string; run: string | null; running: boolean }
  | { kind: "step"; step: string; at: string }
  | { kind: "done" }
  | { kind: "rework"; count: number }
  // closed: it was closed on GitHub, so nothing re-creates its row until a
  // reopened clears that
  | { kind: "gone"; closed?: boolean }
  | { kind: "reopened" };

/** After this many CI-fix reworks on one PR, stop and ask a human. */
export const MAX_CI_FIX_ATTEMPTS = 3;

/** After this many review rework rounds on one PR ({@link LABELS.AUTO_REWORKING} added by a
 * reviewer outside the orchestrator: a person, or another bot), the next
 * goes to {@link LABELS.AI_STUCK} instead of looping (Phase 9, 05-technical-elements.md's
 * default). Tune from real data. */
export const MAX_REVIEW_REWORKS = 3;

/** The same cap for review-loop's own findings, counted separately so the
 * bot can't use up a person's rounds (15-agent-splits.md). */
export const MAX_BOT_REVIEW_REWORKS = 3;

/** The loop caps in force for one repo (Deps.caps): the defaults above,
 * unless CAP_OVERRIDES_JSON sets them for it (capsFor). agentRaisesPerDay, only
 * ever an override, replaces every agent's own raisesPerDay budget there. */
export type Caps = { ciFixAttempts: number; reviewReworks: number; botReviewReworks: number; agentRaisesPerDay?: number };

export const DEFAULT_CAPS: Caps = {
  ciFixAttempts: MAX_CI_FIX_ATTEMPTS,
  reviewReworks: MAX_REVIEW_REWORKS,
  botReviewReworks: MAX_BOT_REVIEW_REWORKS,
};

/**
 * Per-repo caps, keyed "owner/repo" (any case), from CAP_OVERRIDES_JSON,
 * over DEFAULT_CAPS. Only the e2e sandbox uses it today: a cap of 1 lets a
 * cap scenario run one round instead of three. Only whole numbers of 1 or
 * more count; anything else keeps the default. Unset or `{}` means none.
 */
export function capsFor(raw: string | undefined, owner: string, repo: string): Caps {
  if (!raw) return DEFAULT_CAPS;
  let map: Record<string, Partial<Caps>>;
  try {
    map = JSON.parse(raw);
  } catch {
    throw new Error("CAP_OVERRIDES_JSON is not valid JSON");
  }
  const want = `${owner}/${repo}`.toLowerCase();
  const override = Object.entries(map).find(([key]) => key.toLowerCase() === want)?.[1] ?? {};
  const pick = (v: unknown, fallback: number) => (Number.isInteger(v) && (v as number) >= 1 ? (v as number) : fallback);
  // Not a whole number >= 1: left out, so the agent's own raisesPerDay applies.
  const raises = Number.isInteger(override.agentRaisesPerDay) && (override.agentRaisesPerDay as number) >= 1 ? (override.agentRaisesPerDay as number) : undefined;
  return {
    ciFixAttempts: pick(override.ciFixAttempts, DEFAULT_CAPS.ciFixAttempts),
    reviewReworks: pick(override.reviewReworks, DEFAULT_CAPS.reviewReworks),
    botReviewReworks: pick(override.botReviewReworks, DEFAULT_CAPS.botReviewReworks),
    ...(raises === undefined ? {} : { agentRaisesPerDay: raises }),
  };
}

/**
 * The last outcome applied for a fire (outcome-dedupe.ts): which run, when
 * it was fired, and the outcome's name. A routine's explicit outcome signal
 * and its outcome comment carry the same fact: whichever comes second finds
 * this and is a logged no-op. Kept until the next fire of that run.
 */
export type AppliedOutcome = {
  run: string;
  firedAt: number | null;
  outcome: string;
  // An agent run's outcome applied and the next held trigger was fired at once (agent-trigger.ts): that fire's firedAt.
  // The outcome's other carrier is still to come, and is this run's, not the next one's.
  releasedFire?: number;
};

/** How an agent's last run ended: an outcome it reported, its proposal
 * refused over a cap, or no outcome at all. */
export type AgentLastOutcome = {
  outcome: "agent_issue_proposed" | "agent_noop" | "agent_cap_refused" | "watchdog_expired";
  reason?: string; // on agent_issue_proposed: why some of its issues weren't raised
  at: string; // ISO timestamp
};

/** The issue an agent's proposal (or one item of its `issues`) became, step by step, so a retry after a crash
 * goes on from there instead of raising a second one. */
export type AgentRaise = {
  proposalId: string; // the delivery that started it
  firedAt: number | null; // the fire it answered: one issue per fire and `index`
  index?: number; // its place in the report's `issues`; absent (a record from before lists): 0
  title: string;
  // triaged: triage asked for, its line kept in `note`; recorded: that line is in the record's `notes`
  state: "creating" | "created" | "triaged" | "recorded";
  issueNumber?: number; // from "created" on
  note?: string; // what became of it, from "triaged" on
};

/** What the Worker says about a raise run (raised, refused, over a cap, blocked): kept here, not on GitHub. */
export type AgentNote = { text: string; at: string };
export const MAX_AGENT_NOTES = 20;

/** What the Worker keeps per specialist agent and repo, in its own DO (agentKey): its
 * caps' counts and what the dashboard shows. */
export type AgentRecord = {
  date: string; // the Copenhagen date `raises` counts
  raises: number;
  openIssues: number[]; // the issues it raised, open when last checked (at a proposal)
  homeIssue: number | null;
  lastOutcome: AgentLastOutcome | null;
  // How far the last report's raises got: `raise` when there is one, `raiseList` when there are more. Read and
  // written through raisesOf and withRaises (agent.ts).
  raise?: AgentRaise;
  raiseList?: AgentRaise[];
  notes?: AgentNote[]; // newest last, the last MAX_AGENT_NOTES
};

export type Deps = {
  getLabels(owner: string, repo: string, issueNumber: number): Promise<string[]>;
  // When `label` was last added to the issue (its newest `labeled` event), as an
  // ISO time, or null if the events show none.
  getLabelAddedAt(owner: string, repo: string, issueNumber: number, label: string): Promise<string | null>;
  addLabel(owner: string, repo: string, issueNumber: number, label: string): Promise<void>;
  removeLabel(owner: string, repo: string, issueNumber: number, label: string): Promise<void>;
  closeIssue(owner: string, repo: string, issueNumber: number): Promise<void>;
  commentOnIssue(owner: string, repo: string, issueNumber: number, body: string): Promise<void>;
  // The comments updated on an issue or PR since `sinceIso` (GitHub's `since`
  // filters on last update, so callers filter on `createdAt` themselves),
  // oldest first: the watchdog's look for an outcome whose webhook was lost.
  commentsSince(owner: string, repo: string, issueNumber: number, sinceIso: string): Promise<IssueComment[]>;
  // An issue as GitHub has it now, or null if it's gone. `author` is who opened it (null if unknown).
  getIssue(owner: string, repo: string, issueNumber: number): Promise<{ state: string; body: string; author?: string | null } | null>;
  // Creates an issue with no labels, as the App; its number.
  createIssue(owner: string, repo: string, issue: { title: string; body: string }): Promise<number>;
  // The App's own recent open issue with this title and marker, or null.
  findRaisedIssue(owner: string, repo: string, title: string, marker: string): Promise<number | null>;
  // Every agent in agents.json as it is now. Throws if it can't be read.
  agentsConfig(): Promise<Agent[]>;
  // One specialist agent's agents.json entry as it is now, or null if it isn't there. Throws if it can't be read.
  agentConfig(id: string): Promise<Agent | null>;
  // Whether that agent is switched on for this item's repo.
  agentSwitchedOn(id: string): Promise<boolean>;
  /** Whether the repo has a switch row for any agent, on or off (the Worker's own D1, no GitHub call). */
  anyAgentEverSet(): Promise<boolean>;
  // The specialist agent that raised this issue, or whose raised issue this PR was built for (DO storage;
  // 23-specialist-agents.md): what the review is fired with. Set on raise, passed on with the build's PR.
  getReviewAgent(): Promise<string | null>;
  setReviewAgent(agent: string): Promise<void>;
  // The same, in another issue's or PR's DO: a read and a write that skip that DO's queue, so a DO
  // that is itself waiting on a hand-off can be asked (as the dashboard's /agent-record is).
  reviewAgentOf(issueNumber: number): Promise<string | null>;
  setReviewAgentOf(issueNumber: number, agent: string): Promise<void>;
  // The agent's open home issue in this item's repo, or null if it has none (GitHub: its label and marker).
  agentHome(id: string): Promise<number | null>;
  // The PR numbers an event-triggered agent was last fired for, newest last, in the agent's own DO: the last MAX_TRIGGERED.
  getTriggered(id: string): Promise<number[]>;
  setTriggered(id: string, prs: number[]): Promise<void>;
  // The triggers held back (by the fire budget, a run already out, or a fire the rules rejected), oldest first, in the agent's own DO: the last MAX_TRIGGERED.
  getHeld(id: string): Promise<HeldTrigger[]>;
  setHeld(id: string, held: HeldTrigger[]): Promise<void>;
  // Why the repo has no room for an agent fire now (fire-budget.ts), or null when it has. Throws if it can't be read.
  fireBudget(): Promise<string | null>;
  // The agent's record, in its own DO.
  getAgentRecord(id: string): Promise<AgentRecord | null>;
  setAgentRecord(id: string, record: AgentRecord): Promise<void>;
  // Fires the repo's loop-dispatch routine with this route (routines-client.ts). `agent`: whose run it is, or the specialist that also reviews the PR.
  // `trigger`: the merged PR an event-triggered agent run is for. `noNumber`: an agent's raise run, whose fire text names no
  // issue, and whose log_token names the agent instead of `issueNumber` (its home issue).
  fireRoutine(owner: string, repo: string, issueNumber: number, routine: string, agent?: string, trigger?: { pr: number }, noNumber?: boolean): Promise<void>;
  logTransition(row: TransitionRow): Promise<void>;
  hasSeenDelivery(deliveryId: string): Promise<boolean>;
  markSeenDelivery(deliveryId: string): Promise<void>;
  unmarkSeenDelivery(deliveryId: string): Promise<void>;
  setPendingFire(info: PendingFire): Promise<void>;
  clearPendingFire(): Promise<void>;
  getPendingFire(): Promise<PendingFire | null>;
  // Whether the watchdog alarm behind a pending fire is still armed. A
  // watchdog whose alarm gave up after its retries (GitHub down when it
  // fired) leaves the pending fire with nothing behind it.
  watchdogArmed(): Promise<boolean>;
  // The real, independently-fetched facts behind MERGE_GATE_FAILED_SOFT/
  // HARD — see graph/github/merge-gate.ts's header for why this needs to
  // be a Dep (I/O) rather than living in translate() (pure).
  getMergeGateFacts(owner: string, repo: string, prNumber: number): Promise<MergeGateFacts>;
  // The CI-fix cycle for this PR (DO storage): how many times CI failure
  // has been handed to rework-loop, and whether one is running now.
  getCiFix(): Promise<CiFix | null>;
  setCiFix(state: CiFix | null): Promise<void>;
  // Whether the watchdog gave up on a rework-loop run for this PR (DO
  // storage): a push after that is a late outcome, not a person's push.
  getReworkExpired(): Promise<boolean>;
  setReworkExpired(expired: boolean): Promise<void>;
  // How many review rework rounds this PR has had (DO storage).
  getReviewReworks(): Promise<number>;
  setReviewReworks(rounds: number): Promise<void>;
  // Hands an event to another item's coordinator (a merged PR to the issues
  // it closes; a release to the issues waiting for one). It runs there, as
  // that item's own event, deduped on `deliveryId`. With `agent`, it runs in that
  // agent's own DO instead (agentKey); `ref` is then the agent's home issue.
  forward(ref: IssueRef, payload: WebhookPayload, deliveryId: string, agent?: string): Promise<void>;
  // The open issues or PRs carrying `label` in a repo.
  openWithLabel(owner: string, repo: string, label: string): Promise<number[]>;
  // The open PRs of a repo with their descriptions, for finding whether
  // another PR still closes or names an issue.
  openPullBodies(owner: string, repo: string): Promise<{ number: number; body: string | null }[]>;
  // Whether `ref` (a tag) contains commit `sha`.
  commitInTag(owner: string, repo: string, sha: string, tag: string): Promise<boolean>;
  // The merged PR, and its merge commit, that moved this issue to
  // LABELS.READY_FOR_RELEASE (DO storage), for checking a release against.
  // The decision log and build log's entries for some items (D1), for the
  // export a merged PR gets.
  workLogFor(owner: string, repo: string, items: number[]): Promise<LogEntry[]>;
  // Which of these issues an orchestrated build finished (D1): their PR
  // should come with a work log, so its absence is worth saying.
  builtByLoop(owner: string, repo: string, issues: number[]): Promise<number[]>;
  getShipped(): Promise<Shipped | null>;
  setShipped(shipped: Shipped): Promise<void>;
  // The release PR the Worker merged for this release issue (DO storage):
  // once set, LABELS.AUTO_RELEASING's routine is release-publish, not
  // auto-release-loop (the sweep, a person re-adding the label). Cleared
  // when release_published closes the issue.
  getReleaseMerged(): Promise<Shipped | null>;
  setReleaseMerged(merged: Shipped | null): Promise<void>;
  // A PR's branches, head and merge state, and the repo's default branch:
  // what the release split checks before (and instead of) merging.
  getPullDetails(owner: string, repo: string, pr: number): Promise<PullDetails>;
  // Whether triage is on for this item's repo, and which tiers may merge
  // themselves (repo controls; both off unless a person switched them on).
  mergeTriageControls(): Promise<{ on: boolean; policy: MergePolicy }>;
  // Whether build triage is on for this item's repo, and which lanes it may
  // start itself (repo controls; all off unless a person switched them on).
  buildTriageControls(): Promise<BuildTriageControls>;
  // The release split: merge a PR the way the project says, pinned to `sha`
  // (GitHub refuses if the head moved); throws with GitHub's reason.
  mergePull(owner: string, repo: string, pr: number, sha: string, method: MergeMethod): Promise<void>;
  // The head commit merge-flow was last re-fired for on green CI (DO
  // storage), so each green commit gets one re-fire, not one per check suite.
  getMergeFiredFor(): Promise<string | null>;
  setMergeFiredFor(sha: string): Promise<void>;
  // The head a person approved by adding LABELS.AUTO_MERGING (DO storage), moved
  // on only by the Worker's own CI fix and by a merge of the base into it.
  // merge-flow is fired with it and merges only that commit (#594).
  getApprovedHead(): Promise<string | null>;
  setApprovedHead(sha: string | null): Promise<void>;
  // A commit's parents in merge order (the branch merged into first); null when
  // GitHub can't say.
  getCommitParents(owner: string, repo: string, sha: string): Promise<string[] | null>;
  // Whether `sha` is already in the base branch of PR `pr` (an ancestor of, or
  // the tip of, the base); null when GitHub can't say.
  isInPrBase(owner: string, repo: string, pr: number, sha: string): Promise<boolean | null>;
  // Whether the merge commit `head` (first parent `approved`) changes only files
  // that match `baseParent`'s version of them; null when GitHub can't say.
  mergeAddsOnlyBase(owner: string, repo: string, approved: string, head: string, baseParent: string): Promise<boolean | null>;
  // Whether the last rule the Worker applied here put the PR in
  // LABELS.AI_STUCK (DO storage). A loop label a person adds then is a retry
  // even if LABELS.AI_STUCK is already off: one edit that swaps the labels
  // sends two events, and they can be handled in either order (#580).
  getLeftStuck(): Promise<boolean>;
  setLeftStuck(stuck: boolean): Promise<void>;
  // review-loop's own rounds on this PR (DO storage).
  getReviewLoop(): Promise<ReviewLoop | null>;
  setReviewLoop(state: ReviewLoop | null): Promise<void>;
  // The CI-fix and review-round caps for this issue's repo (capsFor).
  caps: Caps;
  // Phase 4: whether this event's writes and fire are real. Everything not
  // enforced runs in shadow (see resolveEnforced).
  enforced(event: Event): boolean;
  // The Worker's own GitHub identity (its App's `<slug>[bot]`), so
  // translate() drops the label changes it made itself; null without an App.
  botLogin(): Promise<string | null>;
  // When this issue last had a row in the D1 log (its created_at), or null
  // if it never has: how long it's been idle, for the reconciliation sweep.
  lastActivityAt(): Promise<string | null>;
  // The last activity a shadow sweep already logged a "would re-fire" for
  // (DO storage), so an issue that stays left behind is logged once, not
  // every sweep.
  getReconcileReported(): Promise<string | null>;
  setReconcileReported(lastActivity: string): Promise<void>;
  // When the running routine last reported completion (routine-signal); any
  // new fire (setPendingFire) clears it. A run that reported its outcome but
  // whose trigger label is still on (the outcome's label change lost) isn't
  // left behind, as long as nothing happened since (coordinateReconcile).
  markCompleted(at: string): Promise<void>;
  completedAt(): Promise<string | null>;
  // The last outcome applied for a routine's fire (DO storage; AppliedOutcome),
  // one record per routine so another routine's outcome doesn't replace it.
  getAppliedOutcome(run: string): Promise<AppliedOutcome | null>;
  setAppliedOutcome(run: string, applied: AppliedOutcome | null): Promise<void>;
  // How long a fired routine has before the watchdog expires, for this
  // issue's repo (watchdogMinutesFor, unless the repo overrides it).
  watchdogMinutes(routine: string): number;
  // Whether the watchdog may re-fire a run that never reported a step, for
  // this issue's repo (its WATCHDOG_OVERRIDES_JSON `retry`; off by default).
  watchdogRetry: boolean;
  // The live-status row (StatusUpdate). Never throws: a failed write is
  // logged and the transition goes on.
  recordStatus(ref: IssueRef, update: StatusUpdate): Promise<void>;
};

/**
 * Phase 3 (07-build-phases.md): "shadow" runs the exact same decision path
 * but turns every GitHub/routines write into a no-op, so the only lasting
 * effect is the D1 row saying what the reducer *would* have done. Reads
 * (labels, merge-gate facts) and DO-internal storage (dedupe, pendingFire)
 * stay real, so the watchdog still measures whether the routine the
 * existing dispatch fired actually reports back. Anything other than
 * exactly "enforce" means shadow: a missing or typo'd MODE must never
 * start writing labels next to loops that still swap their own.
 */
export type Mode = "shadow" | "enforce";

export function resolveMode(raw: string | undefined): Mode {
  return raw === "enforce" ? "enforce" : "shadow";
}

/**
 * Phase 4: MODE=enforce makes every event real except the watchdog, which
 * has its own WATCHDOG switch (shadow unless exactly "enforce"). Its
 * timeouts are still guesses, and a wrong expiry would move a live issue to
 * {@link LABELS.AI_STUCK}, so it goes live separately.
 */
export function resolveEnforced(
  mode: string | undefined,
  watchdog: string | undefined,
): (event: Event) => boolean {
  const all = resolveMode(mode) === "enforce";
  const watchdogToo = all && resolveMode(watchdog) === "enforce";
  return (event) => (event === EVENTS.WATCHDOG_EXPIRED ? watchdogToo : all);
}

export function shadowDeps(deps: Deps): Deps {
  const skip = async () => {};
  return {
    ...deps,
    addLabel: skip,
    removeLabel: skip,
    closeIssue: skip,
    commentOnIssue: skip,
    createIssue: async () => 0,
    fireRoutine: skip,
    mergePull: skip,
    enforced: () => false,
  };
}

/** The deps to use for one event: real writes if it's enforced, else shadow. */
export function depsFor(deps: Deps, event: Event): { io: Deps; mode: Mode } {
  return deps.enforced(event) ? { io: deps, mode: "enforce" } : { io: shadowDeps(deps), mode: "shadow" };
}

/** How long a watched routine gets to report an outcome (or a heartbeat,
 * which re-arms it) before the watchdog moves the issue to {@link LABELS.AI_STUCK}. */
export const WATCHDOG_MINUTES = 30;

// Per-routine overrides, from umbraco-mcp-ops's D1 log (01-10-2026, via
// worker/queries/routine-durations.sql). Slowest real run per routine:
// build 23 min (most under 3), release 7 (run 1's, before the release
// loop's fixes, 36), rework 2.4, merge-flow 3.3. Each timeout keeps a wide
// margin over that; builds on the MCP repos run full test suites, so they
// may need more (per repo: WATCHDOG_OVERRIDES_JSON). Re-run the query as
// more runs land.
const WATCHDOG_MINUTES_BY_ROUTINE: Partial<Record<string, number>> = {
  [ROUTINES.AUTO_RELEASE_LOOP]: 60,
  [ROUTINES.ISSUE_BUILD_LOOP]: 60,
};

/** How long a run that signalled `blocked` gets before the watchdog expires it,
 * counted from the blocked signal: it is waiting on a prompt nobody will answer,
 * so the rest of the full timeout would only wait. */
export const BLOCKED_WATCHDOG_MINUTES = 10;

export function watchdogMinutesFor(routine: string): number {
  return WATCHDOG_MINUTES_BY_ROUTINE[routine] ?? WATCHDOG_MINUTES;
}

/**
 * Per-repo watchdog settings, keyed "owner/repo" (any case), from
 * WATCHDOG_OVERRIDES_JSON. Only the e2e sandbox uses it today: `mode` makes
 * its watchdog real while every other repo's stays on WATCHDOG, and
 * `minutes` shortens every routine's timeout so a scenario can watch an
 * expiry happen. Unset or `{}` means no overrides.
 */
// retry: the watchdog's one re-fire of a run that never reported a step
// (watchdog.ts). Off unless a repo sets it: it relies on heartbeats, and a
// repo whose routines don't send them would have every quiet run re-fired.
export type WatchdogOverride = { mode?: string; minutes?: number; retry?: boolean };

export function watchdogOverrideFor(
  raw: string | undefined,
  owner: string,
  repo: string,
): WatchdogOverride | undefined {
  if (!raw) return undefined;
  let map: Record<string, WatchdogOverride>;
  try {
    map = JSON.parse(raw);
  } catch {
    throw new Error("WATCHDOG_OVERRIDES_JSON is not valid JSON");
  }
  const want = `${owner}/${repo}`.toLowerCase();
  return Object.entries(map).find(([key]) => key.toLowerCase() === want)?.[1];
}

export type CoordinateInput = {
  deliveryId: string;
  owner: string;
  repo: string;
  issueNumber: number;
  payload: WebhookPayload;
  // What the Worker was doing, when that is what caused this: the watchdog
  // replaying a lost outcome sets it alongside a webhook-shaped payload.
  actor?: Acting["actor"];
  // Set when this runs in a specialist agent's own DO (agentKey): whose. issueNumber is then its home issue,
  // where the run's outcome is posted and its rows are logged.
  agent?: string;
};

export type IssueRef = Pick<CoordinateInput, "owner" | "repo" | "issueNumber">;

/** What the Worker was doing when no webhook caused a row. "routine-signal":
 * a routine's explicit outcome or end (routine-signal.ts). "scheduler": an
 * agent's daily fire (scheduler.ts). */
export type Acting = { actor?: "watchdog" | "sweep" | "routine-signal" | "scheduler" };

/** Who caused a row: what the Worker was doing (`actor`, e.g. the watchdog
 * replaying a lost outcome) if set, else the webhook's sender. */
export function actorOf(input: IssueRef & Acting): string | null {
  return input.actor ?? (input as Partial<CoordinateInput>).payload?.sender?.login ?? null;
}

export type CoordinateResult =
  | { outcome: "deduped" }
  | { outcome: "held"; reason: string } // an agent fire waiting for the fire budget or for the run already out; fired by the next release (a run's end, or the Scheduler's pass)
  | { outcome: "no_event" }
  | { outcome: "handed_to_agent"; agent: string } // an agent's report on its home issue: its own DO decides
  | { outcome: "ambiguous_state" }
  | { outcome: "dropped_no_rule"; from: State; event: Event }
  | { outcome: "ignored"; from: State; event: Event } // a CONTEXTUAL_EVENT outside its states; not logged
  | { outcome: "stale_label"; event: Event } // the label was already gone when its webhook ran; not logged
  | { outcome: "closed_issue"; event: Event } // a label added to a closed issue: nothing starts; not logged. On a closed or merged PR: nothing starts; logged as dropped
  | { outcome: "manual_override"; change: string; by: string | null } // a person edited a tracked label; logged
  | { outcome: "applied"; from: State; event: Event; rule: Rule };

