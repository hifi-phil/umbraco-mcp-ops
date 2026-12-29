// Shared fakes for the coordinate/ tests: an in-memory Deps, a webhook
// input, and merge-gate facts.
import type { MergePolicy } from "@orchestrator/graph/merge-triage";
import { vi } from "vitest";
import {
  DEFAULT_CAPS,
  watchdogMinutesFor,
  type AgentRecord,
  type HeldTrigger,
  type AppliedOutcome,
  type CiFix,
  type CoordinateInput,
  type Deps,
  type PendingFire,
  type ReviewLoop,
  type Shipped,
} from "../../src/coordinate";
import type { MergeGateFacts } from "@orchestrator/graph/github/merge-gate";

export function gateFacts(overrides: Partial<MergeGateFacts> = {}): MergeGateFacts {
  return {
    checkRuns: [{ status: "completed", conclusion: "success" }],
    latestReviewState: "approved",
    mergeable: true,
    ...overrides,
  };
}

export function fakeDeps(overrides: Partial<Deps> = {}): Deps {
  const seen = new Set<string>();
  let pendingFire: PendingFire | null = null;
  let ciFix: CiFix | null = null;
  let reviewReworks = 0;
  let reviewLoop: ReviewLoop | null = null;
  let reworkExpired = false;
  let leftStuck = false;
  let mergeFiredFor: string | null = null;
  let approvedHead: string | null = null;
  let shipped: Shipped | null = null;
  let releaseMerged: Shipped | null = null;
  let reconcileReported: string | null = null;
  let completed: string | null = null;
  const agentRecords = new Map<string, AgentRecord>();
  const triggered = new Map<string, string[]>();
  const held = new Map<string, HeldTrigger[]>();
  let reviewAgent: string | null = null;
  const reviewAgents = new Map<number, string>();
  const appliedOutcomes = new Map<string, AppliedOutcome>();
  return {
    getLabels: vi.fn(async () => []),
    getLabelAddedAt: vi.fn(async () => null),
    addLabel: vi.fn(async () => {}),
    removeLabel: vi.fn(async () => {}),
    closeIssue: vi.fn(async () => {}),
    commentOnIssue: vi.fn(async () => {}),
    getIssue: vi.fn(async () => null),
    createIssue: vi.fn(async () => 900),
    findRaisedIssue: vi.fn(async () => null),
    agentsConfig: vi.fn(async () => []),
    agentConfig: vi.fn(async () => null),
    agentHome: vi.fn(async () => null),
    getTriggered: vi.fn(async (id: string) => triggered.get(id) ?? []),
    setTriggered: vi.fn(async (id: string, keys: string[]) => {
      triggered.set(id, keys);
    }),
    getHeld: vi.fn(async (id: string) => held.get(id) ?? []),
    setHeld: vi.fn(async (id: string, h: HeldTrigger[]) => {
      held.set(id, h);
    }),
    fireBudget: vi.fn(async () => null),
    agentSwitchedOn: vi.fn(async () => false),
    anyAgentEverSet: vi.fn(async () => false),
    getReviewAgent: vi.fn(async () => reviewAgent),
    setReviewAgent: vi.fn(async (a: string) => {
      reviewAgent = a;
    }),
    reviewAgentOf: vi.fn(async (n: number) => reviewAgents.get(n) ?? null),
    setReviewAgentOf: vi.fn(async (n: number, a: string) => {
      reviewAgents.set(n, a);
    }),
    getAgentRecord: vi.fn(async (id: string) => agentRecords.get(id) ?? null),
    setAgentRecord: vi.fn(async (id: string, r: AgentRecord) => {
      agentRecords.set(id, r);
    }),
    commentsSince: vi.fn(async () => []),
    fireRoutine: vi.fn(async () => {}),
    logTransition: vi.fn(async () => {}),
    hasSeenDelivery: vi.fn(async (id: string) => seen.has(id)),
    markSeenDelivery: vi.fn(async (id: string) => {
      seen.add(id);
    }),
    unmarkSeenDelivery: vi.fn(async (id: string) => {
      seen.delete(id);
    }),
    setPendingFire: vi.fn(async (info: PendingFire) => {
      pendingFire = info;
    }),
    clearPendingFire: vi.fn(async () => {
      pendingFire = null;
    }),
    getPendingFire: vi.fn(async () => pendingFire),
    watchdogArmed: vi.fn(async () => pendingFire !== null),
    recordStatus: vi.fn(async () => {}),
    getMergeGateFacts: vi.fn(async () => gateFacts()),
    getCiFix: vi.fn(async () => ciFix),
    getReviewReworks: vi.fn(async () => reviewReworks),
    setReviewReworks: vi.fn(async (n: number) => {
      reviewReworks = n;
    }),
    setCiFix: vi.fn(async (state: CiFix | null) => {
      ciFix = state;
    }),
    forward: vi.fn(async () => {}),
    openWithLabel: vi.fn(async () => []),
    openPullBodies: vi.fn(async () => []),
    commitInTag: vi.fn(async () => true),
    getPullDetails: vi.fn(async () => ({ headRef: "claude/build", headSha: "abc1234def", baseRef: "dev", defaultBranch: "main", merged: false, open: true })),
    mergeTriageControls: vi.fn(async () => ({ on: false, policy: new Set() as MergePolicy })),
    buildTriageControls: vi.fn(async () => ({ on: false, autoBuild: false, autoDiscuss: false })),
    mergePull: vi.fn(async () => {}),
    workLogFor: vi.fn(async () => []),
    builtByLoop: vi.fn(async () => []),
    getShipped: vi.fn(async () => shipped),
    setShipped: vi.fn(async (s: Shipped) => {
      shipped = s;
    }),
    getReleaseMerged: vi.fn(async () => releaseMerged),
    setReleaseMerged: vi.fn(async (m: Shipped | null) => {
      releaseMerged = m;
    }),
    getApprovedHead: vi.fn(async () => approvedHead),
    setApprovedHead: vi.fn(async (sha: string | null) => {
      approvedHead = sha;
    }),
    getCommitParents: vi.fn(async () => null),
    isInPrBase: vi.fn(async () => false),
    mergeAddsOnlyBase: vi.fn(async () => false),
    getMergeFiredFor: vi.fn(async () => mergeFiredFor),
    setMergeFiredFor: vi.fn(async (sha: string) => {
      mergeFiredFor = sha;
    }),
    getReviewLoop: vi.fn(async () => reviewLoop),
    setReviewLoop: vi.fn(async (state: ReviewLoop | null) => {
      reviewLoop = state;
    }),
    getLeftStuck: vi.fn(async () => leftStuck),
    setLeftStuck: vi.fn(async (stuck: boolean) => {
      leftStuck = stuck;
    }),
    getReworkExpired: vi.fn(async () => reworkExpired),
    setReworkExpired: vi.fn(async (expired: boolean) => {
      reworkExpired = expired;
    }),
    // These tests are about the write path; shadow and per-event
    // enforcement have their own describe blocks.
    enforced: () => true,
    watchdogMinutes: watchdogMinutesFor,
    watchdogRetry: false,
    caps: DEFAULT_CAPS,
    botLogin: async () => null,
    lastActivityAt: async () => null,
    markCompleted: vi.fn(async (at: string) => {
      completed = at;
    }),
    completedAt: vi.fn(async () => completed),
    getAppliedOutcome: vi.fn(async (run: string) => appliedOutcomes.get(run) ?? null),
    setAppliedOutcome: vi.fn(async (run: string, a: AppliedOutcome | null) => {
      if (a) appliedOutcomes.set(run, a);
      else appliedOutcomes.delete(run);
    }),
    getReconcileReported: vi.fn(async () => reconcileReported),
    setReconcileReported: vi.fn(async (s: string) => {
      reconcileReported = s;
    }),
    ...overrides,
  };
}

export function input(overrides: Partial<CoordinateInput> = {}): CoordinateInput {
  return {
    deliveryId: "delivery-1",
    owner: "hifi-phil",
    repo: "umbraco-mcp-ops",
    issueNumber: 412,
    payload: { action: "unknown" },
    ...overrides,
  };
}
