// The Durable Object: one instance per issue/PR (addressed by
// `${owner}/${repo}#${number}` — see index.ts), and one per specialist agent and
// repo (`agent:<id>:<owner>/<repo>`, coordinate/types.ts's agentKey), serializing every webhook
// for that entity and owning its watchdog alarm. Thin on purpose — all the
// actual decision logic lives in coordinate/ (dependency-injected, unit
// tested); this class only wires that logic to real ctx.storage, D1, and
// the GitHub/routines API clients. Two request shapes reach fetch(): the
// default path is a GitHub webhook (coordinateWebhook, authoritative);
// POST .../routine-signal is the direct routine-to-DO channel
// (coordinateRoutineSignal: heartbeats and completions are timing only; an
// explicit outcome is applied, as its comment would be — see
// graph/routines/from-routine.ts and coordinate/routine-signal.ts's doc comment on it).
//
// This class's own wiring is covered by test/issue-coordinator.test.ts —
// a fake ctx.storage/D1 plus a stubbed global fetch, same fake-deps shape
// as coordinate/*.test.ts, deliberately not @cloudflare/vitest-pool-workers
// (see README.md for why). Covers: dedup, a real rule applying + logging
// to D1 + scheduling the alarm, the alarm actually *firing* (not just
// being set), and that two instances (standing in for two issues' real
// DOs) never share state. NOT covered: `wrangler dev --local`'s real
// Miniflare storage/D1 behaving exactly like these fakes assume, and a
// real elapsed-time alarm fire (vs. calling alarm() directly) — see
// README.md.

import { agentSwitchedOn, anyAgentEverSet, buildTriageControls, mergeTriageControls } from "./controls";
import { fetchAgentsConfig, type AgentsEnv } from "./agents-config";
import {
  agentKey,
  coordinateWebhook,
  coordinateReconcile,
  fireBudgetWait,
  labelsOf,
  releaseHeld,
  coordinateRoutineSignal,
  coordinateWatchdogExpired,
  resolveEnforced,
  watchdogOverrideFor,
  capsFor,
  DEFAULT_CAPS,
  type AgentRecord,
  type AppliedOutcome,
  type CiFix,
  type CoordinateInput,
  type Deps,
  type HeldTrigger,
  type IssueRef,
  type PendingFire,
  type ReviewLoop,
  type Shipped,
  type StatusUpdate,
  type RoutineSignalInput,
  type TransitionRow,
  watchdogMinutesFor,
} from "./coordinate";
import * as githubClient from "./github-client";
import { recordLogged } from "./db/items";
import * as issueStatus from "./db/issue-status";
import * as transitions from "./db/transitions";
import { appBotLogin, appConfigured } from "./github-app";
import { fireRoutine } from "./routines-client";
import * as runs from "./db/runs";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import type { GitHubEnv } from "./github-client";
import type { RoutinesEnv } from "./routines-client";
import { mintLogToken, newTokenId, routineGetsLogToken } from "./work-log";
import * as logEntries from "./db/log-entries";
import type { MergeGateFacts } from "@orchestrator/graph/github/merge-gate";
import { LABELS } from "@orchestrator/graph/constants/labels";

export type IssueCoordinatorEnv = GitHubEnv &
  AgentsEnv &
  RoutinesEnv & {
    DB: D1Database;
    // "enforce" to write labels / fire routines for real; anything else
    // (including unset) is shadow — see coordinate/types.ts's resolveEnforced.
    MODE?: string;
    // The watchdog's own switch, only honoured under MODE=enforce: "enforce"
    // makes expiries move issues to LABELS.AI_STUCK and comment; else they only log.
    WATCHDOG?: string;
    // {"owner/repo": {"mode"?, "minutes"?}}: a repo's own watchdog switch and
    // timeout, over WATCHDOG and watchdogMinutesFor. See coordinate/.
    WATCHDOG_OVERRIDES_JSON?: string;
    // Per-repo loop caps (coordinate/types.ts's capsFor); the e2e sandbox's.
    CAP_OVERRIDES_JSON?: string;
    // Its own namespace, for handing an event to another item (Deps.forward).
    ISSUE_COORDINATOR?: DurableObjectNamespace;
    // Signs each fire's log_token (work-log.ts); unset, fires carry none.
    ROUTINE_SIGNAL_SECRET?: string;
  };

/** One DO per issue/PR, as index.ts routes them (lowercased owner/repo). */
const itemKey = (owner: string, repo: string, issueNumber: number) => `${owner}/${repo}`.toLowerCase() + `#${issueNumber}`;

/**
 * A thrown error becomes a 500 carrying its message, instead of escaping to
 * Cloudflare, which replaces it with a bare "error code: 1101". The message
 * (e.g. "GitHub API PATCH …/issues/152 failed: 403 …") then shows in the
 * webhook's Recent Deliveries. Only signed senders get this far (index.ts
 * checks the signature first), and the messages carry API statuses and
 * bodies, never tokens. Still a 500, so GitHub marks the delivery failed and
 * it can be redelivered (coordinateWebhook releases its dedupe claim first).
 */
async function respond(run: () => Promise<unknown>): Promise<Response> {
  try {
    return Response.json(await run());
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error("coordinator failed:", error);
    return Response.json({ outcome: "error", error }, { status: 500 });
  }
}

/** What the dashboard's record shows of an item that only its DO holds (POST /live). Times are ISO. */
export type LiveState = {
  /** The run it waits for: one the routines API rate-limited, to be started at `startsAt`, or one that's out now. */
  waiting:
    | { kind: "rate_limited"; routine: string; startsAt: string }
    | { kind: "running"; routine: string; watchdogDueAt: string | null; blocked: boolean }
    | null;
  approvedHead: string | null; // the commit approved for merging
  ciFixes: number; // CI fixes and review-loop's rounds: since the review last passed (or started over)
  reviewLoopReworks: number;
  requestedReworks: number; // rounds asked for from outside the orchestrator
};

const PENDING_FIRE_KEY = "pendingFire";
const CI_FIX_KEY = "ciFix";
const REVIEW_REWORKS_KEY = "reviewReworks"; // review rework rounds on this PR (MAX_REVIEW_REWORKS)
const SHIPPED_KEY = "shipped"; // the merged PR and commit that moved this issue to LABELS.READY_FOR_RELEASE
const RELEASE_MERGED_KEY = "releaseMerged"; // the release PR and commit the Worker merged (the release split)
const MERGE_FIRED_FOR_KEY = "mergeFiredFor"; // the head commit merge-flow was re-fired for on green CI
const APPROVED_HEAD_KEY = "approvedHead"; // the head a person approved with LABELS.AUTO_MERGING (#594)
const LEFT_STUCK_KEY = "leftStuck"; // the Worker's last rule here left the PR stuck (#580)
const REWORK_EXPIRED_KEY = "reworkExpired"; // the watchdog gave up on a rework-loop run on this PR
const REVIEW_LOOP_KEY = "reviewLoop"; // review-loop's own rounds on this PR (MAX_BOT_REVIEW_REWORKS)
const RECONCILE_REPORTED_KEY = "reconcileReported";
const COMPLETED_KEY = "completed";
const APPLIED_OUTCOME_KEY = "appliedOutcome"; // per routine ("appliedOutcome:<run>"): the last outcome applied for its fire (outcome-dedupe.ts)
const AGENT_RECORD_KEY = "agentRecord"; // per agent ("agentRecord:<id>"), in its own DO: its caps' counts and last outcome
const TRIGGERED_KEY = "agentTriggered"; // per agent ("agentTriggered:<id>"), in its own DO: the PR numbers it was last fired for
const HELD_KEY = "agentHeld"; // per agent ("agentHeld:<id>"), in its own DO: the triggers held back by the fire budget, oldest first
const REVIEW_AGENT_KEY = "reviewAgent"; // the specialist agent that raised this issue, or whose issue this PR was built for
const CLOSED_KEY = "closedOnGitHub"; // its status row stays gone until reopened
const seenKeyFor = (deliveryId: string) => `seen:${deliveryId}`;

export class IssueCoordinator {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: IssueCoordinatorEnv,
  ) {}

  /**
   * One request at a time for this issue, start to finish. Cloudflare only
   * holds back the next request while a DO awaits its own storage, not while
   * it awaits GitHub or a routine, so two webhooks for one PR (say its
   * {@link LABELS.AUTO_MERGING} label and its CI finishing red) used to interleave mid-run:
   * one read labels the other was halfway through swapping (found by e2e on
   * sandbox PR #168). In memory is enough: a DO instance is the only one for
   * its issue, and an evicted instance has nothing in flight.
   */
  private queue: Promise<unknown> = Promise.resolve();
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => {});
    return run;
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405 });

    // The sweep (scheduler.ts) asking whether this issue was left behind.
    if (new URL(request.url).pathname === "/reconcile") {
      let input: { owner: string; repo: string; issueNumber: number; enforced: boolean; budget?: boolean; updatedAt?: string };
      try {
        input = await request.json();
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      return this.serial(() =>
        respond(() => coordinateReconcile(this.deps(input), input, { enforced: input.enforced, budget: input.budget, updatedAt: input.updatedAt })),
      );
    }

    // The Scheduler asking whether a fire here is waiting out a rate limit:
    // no agent is fired on the repo meanwhile. A read, so it doesn't queue.
    if (new URL(request.url).pathname === "/deferred") {
      const pending = await this.ctx.storage.get<PendingFire>(PENDING_FIRE_KEY);
      return Response.json({ deferred: pending?.deferUntil !== undefined });
    }

    // The Scheduler's pass asking an agent's DO to fire what the budget now allows of its held triggers.
    if (new URL(request.url).pathname === "/release-held") {
      let input: CoordinateInput;
      try {
        input = await request.json();
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      const agent = input.payload.agent;
      if (typeof agent !== "string" || agent === "") return new Response("agent required", { status: 400 });
      return this.serial(() =>
        respond(async () => {
          const deps = this.deps(input);
          return { released: await releaseHeld(deps, input, await labelsOf(deps, input), agent) };
        }),
      );
    }

    // The dashboard (through the Scheduler) reading one agent's record: a read, so it doesn't queue.
    if (new URL(request.url).pathname === "/agent-record") {
      const { agent } = ((await request.json().catch(() => ({}))) ?? {}) as { agent?: string };
      if (typeof agent !== "string" || agent === "") return new Response("agent required", { status: 400 });
      const record = (await this.ctx.storage.get<AgentRecord>(`${AGENT_RECORD_KEY}:${agent}`)) ?? null;
      const held = ((await this.ctx.storage.get<HeldTrigger[]>(`${HELD_KEY}:${agent}`)) ?? []).length;
      return Response.json({ record, held });
    }

    // The dashboard opening this item's record: a read, so it doesn't queue.
    if (new URL(request.url).pathname === "/live") return Response.json(await this.live());

    // Another item's DO reading or saving this item's specialist agent (Deps.reviewAgentOf / setReviewAgentOf).
    // Not queued: the caller may be in the middle of a hand-off while this item waits on it. Saving is idempotent.
    if (new URL(request.url).pathname === "/review-agent") {
      const { agent } = ((await request.json().catch(() => ({}))) ?? {}) as { agent?: unknown };
      if (agent !== undefined) {
        if (typeof agent !== "string" || agent === "") return new Response("agent must be a non-empty string", { status: 400 });
        await this.ctx.storage.put(REVIEW_AGENT_KEY, agent);
      }
      return Response.json({ agent: (await this.ctx.storage.get<string>(REVIEW_AGENT_KEY)) ?? null });
    }

    if (new URL(request.url).pathname === "/routine-signal") {
      let input: RoutineSignalInput;
      try {
        input = await request.json();
      } catch {
        return new Response("invalid JSON body", { status: 400 });
      }
      return this.serial(() => respond(() => coordinateRoutineSignal(this.deps(input), input)));
    }

    let input: CoordinateInput;
    try {
      input = await request.json();
    } catch {
      return new Response("invalid JSON body", { status: 400 });
    }

    return this.serial(() => respond(() => coordinateWebhook(this.deps(input), input)));
  }

  /** The watchdog: fires watchdogMinutesFor(run) after a watched routine was fired
   * (or after its last heartbeat), unless a later event for the same issue
   * cancelled it first. The expiry itself is a real event through the
   * reducer — see coordinate/watchdog.ts's coordinateWatchdogExpired, which also
   * owns the retry-safe ordering (no pendingFire -> a harmless race). */
  async alarm(): Promise<void> {
    // The repo comes from the pending fire; no pending fire, nothing to do
    // (coordinateWatchdogExpired no-ops on that too).
    await this.serial(async () => {
      const pending = await this.ctx.storage.get<PendingFire>(PENDING_FIRE_KEY);
      await coordinateWatchdogExpired(this.deps(pending ?? undefined));
    });
  }

  /** Named fields only: the pending fire also holds a token's id. */
  private async live(): Promise<LiveState> {
    const iso = (ms: number) => new Date(ms).toISOString();
    const pending = await this.ctx.storage.get<PendingFire>(PENDING_FIRE_KEY);
    const waiting = (): LiveState["waiting"] => {
      if (!pending) return null;
      if (pending.deferUntil !== undefined) return { kind: "rate_limited", routine: pending.run, startsAt: iso(pending.deferUntil) };
      return { kind: "running", routine: pending.run, watchdogDueAt: pending.dueAt === undefined ? null : iso(pending.dueAt), blocked: pending.blocked === true };
    };
    return {
      waiting: waiting(),
      approvedHead: (await this.ctx.storage.get<string>(APPROVED_HEAD_KEY)) ?? null,
      ciFixes: (await this.ctx.storage.get<CiFix>(CI_FIX_KEY))?.attempts ?? 0,
      reviewLoopReworks: (await this.ctx.storage.get<ReviewLoop>(REVIEW_LOOP_KEY))?.botRounds ?? 0,
      requestedReworks: (await this.ctx.storage.get<number>(REVIEW_REWORKS_KEY)) ?? 0,
    };
  }

  /** Reads (or, with `agent`, saves and reads) another item's specialist agent, straight in its DO. */
  private async reviewAgentCall(ref: { owner: string; repo: string }, issueNumber: number, agent?: string): Promise<string | null> {
    const ns = this.env.ISSUE_COORDINATOR;
    if (!ns) throw new Error("no ISSUE_COORDINATOR binding to reach another item");
    const res = await ns.get(ns.idFromName(itemKey(ref.owner, ref.repo, issueNumber))).fetch("https://issue-coordinator/review-agent", {
      method: "POST",
      body: JSON.stringify(agent === undefined ? {} : { agent }),
    });
    if (!res.ok) throw new Error(`reading #${issueNumber}'s specialist agent failed: ${res.status} ${await res.text()}`);
    return ((await res.json()) as { agent: string | null }).agent;
  }

  /** Real I/O; coordinate/ switches each event to shadow writes unless
   * `enforced` says otherwise. `ref` is the issue's repo, for its watchdog
   * override (a DO is one issue, so every call for it names the same repo). */
  private deps(ref?: { owner: string; repo: string; issueNumber?: number }): Deps {
    const override = ref ? watchdogOverrideFor(this.env.WATCHDOG_OVERRIDES_JSON, ref.owner, ref.repo) : undefined;
    const watchdogMinutes = (routine: string) => override?.minutes ?? watchdogMinutesFor(routine);
    const botLogin = async () => (appConfigured(this.env) ? appBotLogin(this.env) : null);
    return {
      enforced: resolveEnforced(this.env.MODE, override?.mode ?? this.env.WATCHDOG),
      watchdogMinutes,
      watchdogRetry: override?.retry === true,
      caps: ref ? capsFor(this.env.CAP_OVERRIDES_JSON, ref.owner, ref.repo) : DEFAULT_CAPS,
      botLogin,
      markCompleted: async (at: string) => {
        await this.ctx.storage.put(COMPLETED_KEY, at);
      },
      completedAt: async () => {
        const at = await this.ctx.storage.get<unknown>(COMPLETED_KEY);
        return typeof at === "string" ? at : null;
      },
      getAppliedOutcome: async (run: string) => (await this.ctx.storage.get<AppliedOutcome>(`${APPLIED_OUTCOME_KEY}:${run}`)) ?? null,
      setAppliedOutcome: async (run: string, applied: AppliedOutcome | null) => {
        if (applied) await this.ctx.storage.put(`${APPLIED_OUTCOME_KEY}:${run}`, applied);
        else await this.ctx.storage.delete(`${APPLIED_OUTCOME_KEY}:${run}`);
      },
      getReconcileReported: async () => (await this.ctx.storage.get<string>(RECONCILE_REPORTED_KEY)) ?? null,
      setReconcileReported: async (lastActivity: string) => {
        await this.ctx.storage.put(RECONCILE_REPORTED_KEY, lastActivity);
      },
      lastActivityAt: async () => (ref ? transitions.lastActivityAt(this.env.DB, ref.owner, ref.repo, ref.issueNumber ?? -1) : null),
      getLabels: (owner: string, repo: string, issueNumber: number) =>
        githubClient.getLabels(this.env, owner, repo, issueNumber),
      getLabelAddedAt: (owner: string, repo: string, issueNumber: number, label: string) =>
        githubClient.getLabelAddedAt(this.env, owner, repo, issueNumber, label),
      addLabel: (owner: string, repo: string, issueNumber: number, label: string) =>
        githubClient.addLabel(this.env, owner, repo, issueNumber, label),
      removeLabel: (owner: string, repo: string, issueNumber: number, label: string) =>
        githubClient.removeLabel(this.env, owner, repo, issueNumber, label),
      closeIssue: (owner: string, repo: string, issueNumber: number) =>
        githubClient.closeIssue(this.env, owner, repo, issueNumber),
      commentOnIssue: (owner: string, repo: string, issueNumber: number, body: string) =>
        githubClient.commentOnIssue(this.env, owner, repo, issueNumber, body),
      commentsSince: (owner: string, repo: string, issueNumber: number, sinceIso: string) =>
        githubClient.commentsSince(this.env, owner, repo, issueNumber, sinceIso),
      getIssue: async (owner: string, repo: string, issueNumber: number) => {
        const issue = await githubClient.getIssue(this.env, owner, repo, issueNumber);
        const user = issue?.user as { login?: unknown } | null | undefined;
        return issue && { state: String(issue.state), body: typeof issue.body === "string" ? issue.body : "", author: typeof user?.login === "string" ? user.login : null };
      },
      createIssue: (owner: string, repo: string, issue: { title: string; body: string }) => githubClient.createIssue(this.env, owner, repo, issue),
      findRaisedIssue: async (owner: string, repo: string, title: string, marker: string) =>
        githubClient.findRaisedIssue(this.env, owner, repo, { title, marker, author: await botLogin() }),
      agentsConfig: async () => (await fetchAgentsConfig(this.env)).agents,
      agentConfig: async (id: string) => (await fetchAgentsConfig(this.env)).agents.find((a) => a.id === id) ?? null,
      agentSwitchedOn: async (id: string) => (ref ? agentSwitchedOn(this.env.DB, ref.owner, ref.repo, id) : false),
      anyAgentEverSet: async () => (ref ? anyAgentEverSet(this.env.DB, ref.owner, ref.repo) : false),
      getReviewAgent: async () => (await this.ctx.storage.get<string>(REVIEW_AGENT_KEY)) ?? null,
      setReviewAgent: async (agent: string) => {
        await this.ctx.storage.put(REVIEW_AGENT_KEY, agent);
      },
      reviewAgentOf: async (n: number) => (ref ? this.reviewAgentCall(ref, n) : null),
      setReviewAgentOf: async (n: number, agent: string) => {
        if (ref) await this.reviewAgentCall(ref, n, agent);
      },
      getTriggered: async (id: string) => (await this.ctx.storage.get<number[]>(`${TRIGGERED_KEY}:${id}`)) ?? [],
      setTriggered: async (id: string, prs: number[]) => {
        await this.ctx.storage.put(`${TRIGGERED_KEY}:${id}`, prs);
      },
      getHeld: async (id: string) => (await this.ctx.storage.get<HeldTrigger[]>(`${HELD_KEY}:${id}`)) ?? [],
      setHeld: async (id: string, held: HeldTrigger[]) => {
        if (held.length > 0) await this.ctx.storage.put(`${HELD_KEY}:${id}`, held);
        else await this.ctx.storage.delete(`${HELD_KEY}:${id}`);
      },
      fireBudget: async () => {
        if (!ref) throw new Error("no repo to read the fire budget of");
        const ns = this.env.ISSUE_COORDINATOR;
        if (!ns) throw new Error("no ISSUE_COORDINATOR binding to read the fire budget");
        return fireBudgetWait(
          {
            openWithLabel: async (owner, repo, label) => (await githubClient.openWithLabel(this.env, owner, repo, label)).map((i) => i.number),
            deferred: async (n) => {
              if (n === ref.issueNumber) return (await this.ctx.storage.get<PendingFire>(PENDING_FIRE_KEY))?.deferUntil !== undefined;
              const res = await ns.get(ns.idFromName(itemKey(ref.owner, ref.repo, n))).fetch("https://issue-coordinator/deferred", { method: "POST" });
              // Unknown isn't "none": no fire this time.
              if (!res.ok) throw new Error(`reading #${n}'s pending fire failed: ${res.status}`);
              return ((await res.json()) as { deferred: boolean }).deferred;
            },
          },
          ref.owner,
          ref.repo,
        );
      },
      getAgentRecord: async (id: string) => (await this.ctx.storage.get<AgentRecord>(`${AGENT_RECORD_KEY}:${id}`)) ?? null,
      setAgentRecord: async (id: string, record: AgentRecord) => {
        await this.ctx.storage.put(`${AGENT_RECORD_KEY}:${id}`, record);
      },
      fireRoutine: async (owner: string, repo: string, issueNumber: number, routine: string, agent?: string, trigger?: { pr: number }, noNumber = false) => {
        // The run's log_token (work-log.ts), good for twice its watchdog. merge-flow gets none (routineGetsLogToken).
        const secret = this.env.ROUTINE_SIGNAL_SECRET;
        const ttl = 2 * watchdogMinutes(routine);
        let token: string | undefined;
        if (secret && noNumber && agent) {
          // An agent's raise run: its token names the agent, and the pending fire (armed before this) keeps the token's
          // id, so only this run can report on it (coordinate/routine-signal.ts).
          const jti = newTokenId();
          const pending = await this.ctx.storage.get<PendingFire>(PENDING_FIRE_KEY);
          if (pending) await this.ctx.storage.put(PENDING_FIRE_KEY, { ...pending, jti });
          token = await mintLogToken(secret, { owner, repo, agent, routine }, ttl, Date.now(), jti);
        } else if (secret && routineGetsLogToken(routine)) {
          token = await mintLogToken(secret, { owner, repo, item: issueNumber, routine }, ttl);
        }
        // merge-flow merges only the head a person approved (#594).
        const sha = routine === ROUTINES.MERGE_FLOW ? ((await this.ctx.storage.get<string>(APPROVED_HEAD_KEY)) ?? undefined) : undefined;
        const session = await fireRoutine(this.env, owner, repo, noNumber ? null : issueNumber, routine, token, sha, agent, trigger);
        // The run's session, for the work log's readers. The fire is out: a failed write must not fail it (a retry would
        // start a second run) nor the transition.
        const item = noNumber ? 0 : issueNumber;
        try {
          await runs.add(this.env.DB, { owner, repo, item, routine, sessionId: session.sessionId, sessionUrl: session.sessionUrl });
        } catch (e) {
          console.error(`run write failed for ${owner}/${repo}#${item} (${routine}):`, e instanceof Error ? e.message : e);
        }
      },
      workLogFor: (owner: string, repo: string, items: number[]) => logEntries.forItems(this.env.DB, owner, repo, items),
      builtByLoop: (owner: string, repo: string, issues: number[]) => transitions.builtByLoop(this.env.DB, owner, repo, issues),
      logTransition: async (row: TransitionRow) => {
        await this.insertTransition(row);
      },
      recordStatus: async (ref: IssueRef, update: StatusUpdate) => {
        // The table is one row per issue; an agent's run has none (its record and log rows show it).
        if (ref.issueNumber === 0) return;
        // The dashboard's table is a side effect: never fail a transition on it.
        try {
          await this.writeStatus(ref, update);
        } catch (e) {
          console.error("status write failed:", e instanceof Error ? e.message : e);
        }
      },
      hasSeenDelivery: async (deliveryId: string) => {
        const seen = await this.ctx.storage.get<boolean>(seenKeyFor(deliveryId));
        return seen === true;
      },
      markSeenDelivery: async (deliveryId: string) => {
        await this.ctx.storage.put(seenKeyFor(deliveryId), true);
      },
      unmarkSeenDelivery: async (deliveryId: string) => {
        await this.ctx.storage.delete(seenKeyFor(deliveryId));
      },
      setPendingFire: async (info: PendingFire) => {
        await this.ctx.storage.delete(COMPLETED_KEY); // a new fire (or heartbeat): not finished
        // A blocked fire keeps the (shorter) due time noteBlocked set: heartbeats don't push it out.
        const dueAt = info.deferUntil ?? (info.blocked && info.dueAt !== undefined ? info.dueAt : Date.now() + watchdogMinutes(info.run) * 60_000);
        await this.ctx.storage.put(PENDING_FIRE_KEY, { ...info, dueAt, firedAt: info.firedAt ?? Date.now() });
        await this.ctx.storage.setAlarm(dueAt);
      },
      clearPendingFire: async () => {
        await this.ctx.storage.delete(PENDING_FIRE_KEY);
        await this.ctx.storage.deleteAlarm();
      },
      watchdogArmed: async () => (await this.ctx.storage.getAlarm()) !== null,
      getPendingFire: async () => (await this.ctx.storage.get<PendingFire>(PENDING_FIRE_KEY)) ?? null,
      getReviewReworks: async () => (await this.ctx.storage.get<number>(REVIEW_REWORKS_KEY)) ?? 0,
      setReviewReworks: async (rounds: number) => {
        await this.ctx.storage.put(REVIEW_REWORKS_KEY, rounds);
      },
      forward: async (to, payload, deliveryId, agent) => {
        const ns = this.env.ISSUE_COORDINATOR;
        if (!ns) throw new Error("no ISSUE_COORDINATOR binding to hand an event to another item");
        const input: CoordinateInput = { deliveryId, owner: to.owner, repo: to.repo, issueNumber: to.issueNumber, payload, ...(agent ? { agent } : {}) };
        const key = agent ? agentKey(to.owner, to.repo, agent) : itemKey(to.owner, to.repo, to.issueNumber);
        const res = await ns.get(ns.idFromName(key)).fetch("https://issue-coordinator/", {
          method: "POST",
          body: JSON.stringify(input),
        });
        if (!res.ok) throw new Error(`hand-off to ${agent ? `agent ${agent}` : `#${to.issueNumber}`} failed: ${res.status} ${await res.text()}`);
      },
      openWithLabel: async (owner, repo, label) =>
        (await githubClient.openWithLabel(this.env, owner, repo, label)).map((i) => i.number),
      commitInTag: (owner, repo, sha, tag) => githubClient.commitInTag(this.env, owner, repo, sha, tag),
      openPullBodies: (owner, repo) => githubClient.openPullBodies(this.env, owner, repo),
      getPullDetails: (owner, repo, pr) => githubClient.getPullDetails(this.env, owner, repo, pr),
      mergeTriageControls: async () => (ref ? mergeTriageControls(this.env.DB, ref.owner, ref.repo) : { on: false, policy: new Set() }),
      buildTriageControls: async () =>
        ref ? buildTriageControls(this.env.DB, ref.owner, ref.repo) : { on: false, autoBuild: false, autoDiscuss: false },
      mergePull: (owner, repo, pr, sha, method) => githubClient.mergePull(this.env, owner, repo, pr, sha, method),
      getShipped: async () => (await this.ctx.storage.get<Shipped>(SHIPPED_KEY)) ?? null,
      setShipped: async (shipped: Shipped) => {
        await this.ctx.storage.put(SHIPPED_KEY, shipped);
      },
      getReleaseMerged: async () => (await this.ctx.storage.get<Shipped>(RELEASE_MERGED_KEY)) ?? null,
      setReleaseMerged: async (merged: Shipped | null) => {
        if (merged) await this.ctx.storage.put(RELEASE_MERGED_KEY, merged);
        else await this.ctx.storage.delete(RELEASE_MERGED_KEY);
      },
      getMergeFiredFor: async () => (await this.ctx.storage.get<string>(MERGE_FIRED_FOR_KEY)) ?? null,
      setMergeFiredFor: async (sha: string) => {
        await this.ctx.storage.put(MERGE_FIRED_FOR_KEY, sha);
      },
      getApprovedHead: async () => (await this.ctx.storage.get<string>(APPROVED_HEAD_KEY)) ?? null,
      setApprovedHead: async (sha: string | null) => {
        if (sha) await this.ctx.storage.put(APPROVED_HEAD_KEY, sha);
        else await this.ctx.storage.delete(APPROVED_HEAD_KEY);
      },
      getCommitParents: (owner: string, repo: string, sha: string) => githubClient.getCommitParents(this.env, owner, repo, sha),
      isInPrBase: (owner: string, repo: string, pr: number, sha: string) => githubClient.isInPrBase(this.env, owner, repo, pr, sha),
      mergeAddsOnlyBase: (owner: string, repo: string, approved: string, head: string, baseParent: string) =>
        githubClient.mergeAddsOnlyBase(this.env, owner, repo, approved, head, baseParent),
      getReviewLoop: async () => (await this.ctx.storage.get<ReviewLoop>(REVIEW_LOOP_KEY)) ?? null,
      setReviewLoop: async (state: ReviewLoop | null) => {
        if (state) await this.ctx.storage.put(REVIEW_LOOP_KEY, state);
        else await this.ctx.storage.delete(REVIEW_LOOP_KEY);
      },
      getCiFix: async () => (await this.ctx.storage.get<CiFix>(CI_FIX_KEY)) ?? null,
      setCiFix: async (state: CiFix | null) => {
        if (state) await this.ctx.storage.put(CI_FIX_KEY, state);
        else await this.ctx.storage.delete(CI_FIX_KEY);
      },
      getLeftStuck: async () => (await this.ctx.storage.get<boolean>(LEFT_STUCK_KEY)) ?? false,
      setLeftStuck: async (stuck: boolean) => {
        if (stuck) await this.ctx.storage.put(LEFT_STUCK_KEY, true);
        else await this.ctx.storage.delete(LEFT_STUCK_KEY);
      },
      getReworkExpired: async () => (await this.ctx.storage.get<boolean>(REWORK_EXPIRED_KEY)) ?? false,
      setReworkExpired: async (expired: boolean) => {
        if (expired) await this.ctx.storage.put(REWORK_EXPIRED_KEY, true);
        else await this.ctx.storage.delete(REWORK_EXPIRED_KEY);
      },
      getMergeGateFacts: async (owner: string, repo: string, prNumber: number): Promise<MergeGateFacts> => {
        // checkRuns depends on the PR's head SHA, so getPull has to
        // resolve first; getLatestReviewState doesn't, so it runs alongside it.
        const [pull, latestReviewState] = await Promise.all([
          githubClient.getPull(this.env, owner, repo, prNumber),
          githubClient.getLatestReviewState(this.env, owner, repo, prNumber),
        ]);
        const checkRuns = await githubClient.getCheckRuns(this.env, owner, repo, pull.headSha);
        return {
          headSha: pull.headSha,
          checkRuns: checkRuns as MergeGateFacts["checkRuns"],
          latestReviewState,
          mergeable: pull.mergeable,
        };
      },
    };
  }

  /** The issue's live-status row (db/issue-status.ts). */
  private async writeStatus(ref: IssueRef, update: StatusUpdate): Promise<void> {
    const db = this.env.DB;
    switch (update.kind) {
      case "gone":
        if (update.closed) await this.ctx.storage.put(CLOSED_KEY, true);
        return issueStatus.remove(db, ref);
      case "reopened":
        await this.ctx.storage.delete(CLOSED_KEY);
        return;
      case "step":
        return issueStatus.setStep(db, ref, update.step, update.at);
      case "done":
        return issueStatus.setDone(db, ref);
      case "rework":
        return issueStatus.setRework(db, ref, update.count);
      case "transition": {
        if (await this.ctx.storage.get<boolean>(CLOSED_KEY)) return;
        const reworkCount = (await this.ctx.storage.get<CiFix>(CI_FIX_KEY))?.attempts ?? 0;
        return issueStatus.upsertTransition(db, ref, { state: update.state, run: update.run, running: update.running, reworkCount });
      }
    }
  }

  /** A log row, and its item's summary (what the dashboard reads instead of
   * the log). The summary is display only: never fails the transition. */
  private async insertTransition(row: TransitionRow): Promise<void> {
    await transitions.insert(this.env.DB, row);
    if (row.issueNumber > 0) {
      try {
        await recordLogged(this.env.DB, row.owner, row.repo, row.issueNumber, row.event);
      } catch (e) {
        console.error("item summary write failed:", e instanceof Error ? e.message : e);
      }
    }
  }
}
