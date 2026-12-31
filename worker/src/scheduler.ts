// The Scheduler: one Durable Object (the "scheduler" instance) whose alarm
// runs the reconciliation sweep (Phase 7), then the specialist agents' daily
// fires (agents(), 23-specialist-agents.md). A DO
// alarm rather than a Cron Trigger: alarms are guaranteed at-least-once and
// retried on failure, while Cron Triggers have no retries or alerts and have
// been seen to stop silently.
//
// It only runs while there's something to watch:
// - each alarm sets the next one before doing any work, so a sweep that
//   fails (or throws) keeps the chain going;
// - a sweep that finds no candidates (no open issue with a trigger label,
//   and no errors) slows the next one to SWEEP_IDLE_MINUTES (60), not a
//   stop: a lost webhook is exactly when no /ensure would come to restart
//   it, so a quiet repo is still checked hourly;
// - every webhook calls /ensure (index.ts), which arms a missing alarm and
//   brings a slow one back to the normal interval;
// - a sweep that checked something writes a `sweep` row to D1.
// /ensure never waits on a sweep (webhooks would queue behind it, past
// GitHub's 10 s timeout). Instead a sweep only slows the chain if no
// /ensure arrived while it ran.

import { agentControl, copenhagen, homeIssue, homeMarker, isDue, type Agent } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { agentKey, deriveState, fireBudgetWait, type HeldTrigger, resolveMode, TRIGGER_LABELS, type CoordinateInput, type CoordinateResult, type ReconcileResult } from "./coordinate";
import { createIssue, getIssue, issuesWithMarker, openWithLabel, type GitHubEnv } from "./github-client";
import { reposWithControlOff, reposWithControlOn } from "./controls";
import { agentsConfig, type AgentsEnv, type CachedAgents } from "./agents-config";
import * as transitions from "./db/transitions";

export type SchedulerEnv = GitHubEnv & AgentsEnv & {
  ISSUE_COORDINATOR: DurableObjectNamespace;
  DB: D1Database;
  REPO_ROUTINES_JSON: string;
  // The Worker's own switch (coordinate/types.ts): in shadow no home issue is made.
  MODE?: string;
  // Minutes between sweeps (default 15).
  SWEEP_MINUTES?: string;
  // "enforce" re-fires for real; anything else only logs what would be
  // re-fired. SWEEP_ENFORCE_REPOS (comma-separated owner/repo) enforces for
  // just those, e.g. the e2e sandbox.
  SWEEP_MODE?: string;
  SWEEP_ENFORCE_REPOS?: string;
  // Minutes to the next sweep after a quiet one (default 60).
  SWEEP_IDLE_MINUTES?: string;
  // At most this many re-fires per sweep (default 3). The rest are asked in
  // shadow and come round again next sweep, so a backlog (say when a repo
  // first goes to enforce) drains a few at a time, not all at once.
  SWEEP_MAX_REFIRES?: string;
};

// checked: every candidate asked. live: those that could still need the
// sweep soon (running, recently active, or acted on / newly reported now);
// a settled one (completed, not triggered, already reported) isn't.
// wouldRefire: only newly reported ones, not every sweep's repeat.
export type SweepSummary = {
  repos: string[];
  // Repos skipped because their sweep is switched off (controls.ts).
  paused: string[];
  checked: number;
  live: number;
  refired: string[];
  wouldRefire: string[];
  errors: string[];
};

// One agent pass: "owner/repo#n <agent>" fired, "owner/repo <agent>: why" for the rest.
export type AgentSummary = { fired: string[]; skipped: string[]; errors: string[] };

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const DEFAULT_SWEEP_MINUTES = 15;
export const DEFAULT_SWEEP_IDLE_MINUTES = 60;
export const DEFAULT_SWEEP_MAX_REFIRES = 3;

/** The issue DO's key, as index.ts builds it. */
const doKey = (owner: string, repo: string, n: number) => `${owner}/${repo}`.toLowerCase() + `#${n}`;

export class Scheduler {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: SchedulerEnv,
  ) {}

  private intervalMs(): number {
    const m = Number(this.env.SWEEP_MINUTES);
    return (Number.isFinite(m) && m > 0 ? m : DEFAULT_SWEEP_MINUTES) * 60_000;
  }

  private idleIntervalMs(): number {
    const m = Number(this.env.SWEEP_IDLE_MINUTES);
    return Math.max((Number.isFinite(m) && m > 0 ? m : DEFAULT_SWEEP_IDLE_MINUTES) * 60_000, this.intervalMs());
  }

  // When /ensure last ran (this instance is the only one, so in memory is
  // enough; an evicted instance has no sweep in flight).
  private lastEnsure = 0;

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/ensure") {
      this.lastEnsure = Date.now();
      // Missing, or slowed for a quiet spell: back to the normal interval.
      const next = Date.now() + this.intervalMs();
      const alarm = await this.ctx.storage.getAlarm();
      if (alarm === null || alarm > next) await this.ctx.storage.setAlarm(next);
      return Response.json({ ok: true });
    }
    if (path === "/agents" && request.method === "GET") {
      // The agents.json as cached (the dashboard's switches); a failed read is no agents, not an error.
      return Response.json({ agents: await this.agentList().catch(() => []) });
    }
    if (path === "/agent-records" && request.method === "POST") {
      // What the dashboard shows per agent: each one's home issue (as remembered here) and its record in
      // its own DO. One coordinator read per agent that has a home issue; no D1, no GitHub. An agent that can't
      // be read is marked `unavailable` (keeping its home issue when that was read), not an error.
      const { owner, repo, ids } = ((await request.json().catch(() => ({}))) ?? {}) as { owner?: string; repo?: string; ids?: string[] };
      if (!owner || !repo || !Array.isArray(ids)) return new Response("bad request", { status: 400 });
      const records = await Promise.all(
        ids.map(async (id) => {
          let home: number | null = null;
          try {
            home = (await this.ctx.storage.get<number>(this.homeKey(owner, repo, id))) ?? null;
            if (home === null) return [id, { home: null, record: null }] as const;
            const res = await this.agentCoordinator(owner, repo, id).fetch("https://issue-coordinator/agent-record", { method: "POST", body: JSON.stringify({ agent: id }) });
            if (!res.ok) throw new Error(`status ${res.status}`);
            return [id, { home, record: ((await res.json()) as { record: unknown }).record }] as const;
          } catch (e) {
            console.error(`agent record ${owner}/${repo} ${id}:`, errorText(e));
            return [id, { home, record: null, unavailable: true }] as const;
          }
        }),
      );
      return Response.json({ records: Object.fromEntries(records) });
    }
    if (path === "/sweep" && request.method === "POST") {
      // An on-demand sweep (e2e), optionally just some repos. forceAgents: the
      // agent pass too, whatever the hour and whether or not they ran today.
      const { repos, forceAgents } = ((await request.json().catch(() => ({}))) ?? {}) as { repos?: string[]; forceAgents?: boolean };
      const summary = await this.sweep(repos);
      return Response.json(forceAgents ? { ...summary, agents: await this.agents(repos, { force: true }) } : summary);
    }
    return new Response("not found", { status: 404 });
  }

  async alarm(): Promise<void> {
    const started = Date.now();
    // Next one first: a failure below keeps the chain going.
    await this.ctx.storage.setAlarm(started + this.intervalMs());
    try {
      const summary = await this.sweep();
      // Nothing live to watch, and no webhook arrived meanwhile: slow down.
      if (summary.live === 0 && summary.errors.length === 0 && this.lastEnsure < started) {
        await this.ctx.storage.setAlarm(started + this.idleIntervalMs());
      }
    } catch (e) {
      console.error("sweep failed:", e instanceof Error ? e.message : e);
    }
    // On its own: a failed sweep doesn't cost the agents their day.
    try {
      const { errors } = await this.agents();
      if (errors.length > 0) console.error("agent pass:", errors.join("; "));
    } catch (e) {
      console.error("agent pass failed:", errorText(e));
    }
  }

  /** The agents.json, from the hour's cache or a fresh read (agents-config.ts); a skipped entry is logged when it is read. */
  private async agentList(now = Date.now()): Promise<Agent[]> {
    const { config, fresh, readError } = await agentsConfig(this.env, await this.ctx.storage.get<CachedAgents>("agentsConfig"), now);
    if (fresh) {
      await this.ctx.storage.put("agentsConfig", config);
      for (const e of config.errors) console.error("agents.json:", e);
    }
    if (readError) console.error("agents.json: not re-read, using the cached copy:", readError);
    return config.agents;
  }

  private repos(only?: string[]): string[] {
    const all = Object.keys(JSON.parse(this.env.REPO_ROUTINES_JSON) as Record<string, unknown>);
    return only ? all.filter((r) => only.some((o) => o.toLowerCase() === r.toLowerCase())) : all;
  }

  private coordinator(owner: string, repo: string, issueNumber: number): DurableObjectStub {
    return this.env.ISSUE_COORDINATOR.get(this.env.ISSUE_COORDINATOR.idFromName(doKey(owner, repo, issueNumber)));
  }

  /** An agent's own DO on a repo: what it is fired from, and where its state is. */
  private agentCoordinator(owner: string, repo: string, id: string): DurableObjectStub {
    return this.env.ISSUE_COORDINATOR.get(this.env.ISSUE_COORDINATOR.idFromName(agentKey(owner, repo, id)));
  }

  private maxRefires(): number {
    const n = Number(this.env.SWEEP_MAX_REFIRES);
    return Number.isInteger(n) && n >= 0 ? n : DEFAULT_SWEEP_MAX_REFIRES;
  }

  private enforcedFor(repo: string): boolean {
    if (this.env.SWEEP_MODE === "enforce") return true;
    return (this.env.SWEEP_ENFORCE_REPOS ?? "")
      .split(",")
      .map((r) => r.trim().toLowerCase())
      .includes(repo.toLowerCase());
  }

  async sweep(only?: string[]): Promise<SweepSummary> {
    const repos = this.repos(only);
    const summary: SweepSummary = { repos, paused: [], checked: 0, live: 0, refired: [], wouldRefire: [], errors: [] };

    // A repo whose sweep someone switched off on the dashboard is skipped.
    // Can't read the switches: sweep nothing this time rather than one that
    // was turned off (the error keeps the normal pace, so it's retried soon).
    let off: Set<string>;
    try {
      off = await reposWithControlOff(this.env.DB, "sweep");
    } catch (e) {
      summary.errors.push(`controls: ${e instanceof Error ? e.message : e}`);
      off = new Set(repos.map((r) => r.toLowerCase()));
    }

    for (const full of repos) {
      if (off.has(full.toLowerCase())) {
        summary.paused.push(full);
        continue;
      }
      const [owner, repo] = full.split("/") as [string, string];
      let candidates: Map<number, string>;
      try {
        const found = (await Promise.all(TRIGGER_LABELS.map((l) => openWithLabel(this.env, owner, repo, l)))).flat();
        candidates = new Map(found.map((c) => [c.number, c.updatedAt]));
      } catch (e) {
        summary.errors.push(`${full}: ${e instanceof Error ? e.message : e}`);
        continue;
      }
      for (const [issueNumber, updatedAt] of candidates) {
        summary.checked++;
        // One failing issue is recorded and skipped, not the end of the sweep.
        try {
          const res = await this.coordinator(owner, repo, issueNumber).fetch("https://issue-coordinator/reconcile", {
            method: "POST",
            body: JSON.stringify({
              owner,
              repo,
              issueNumber,
              updatedAt,
              enforced: this.enforcedFor(full),
              budget: summary.refired.length < this.maxRefires(),
            }),
          });
          const result = (await res.json().catch(() => null)) as ReconcileResult | { outcome: "error"; error: string } | null;
          const acted = result?.outcome === "refired" || (result?.outcome === "gated" && result.result.outcome === "applied");
          const fresh = result?.outcome === "would_refire" && !result.alreadyLogged;
          if (acted) summary.refired.push(`${full}#${issueNumber}`);
          else if (fresh) summary.wouldRefire.push(`${full}#${issueNumber}`);
          else if (!res.ok) summary.errors.push(`${full}#${issueNumber}: ${(result as { error?: string } | null)?.error ?? res.status}`);
          if (acted || fresh || result?.outcome === "watched" || result?.outcome === "recent") summary.live++;
        } catch (e) {
          summary.errors.push(`${full}#${issueNumber}: ${e instanceof Error ? e.message : e}`);
        }
      }
    }

    // Log only a sweep with something new: a re-fire, a newly reported
    // would-re-fire, or an error. Repeats of a settled issue aren't news.
    if (summary.refired.length === 0 && summary.wouldRefire.length === 0 && summary.errors.length === 0) return summary;
    await transitions.insert(this.env.DB, {
      deliveryId: null,
      owner: "_scheduler",
      repo: "_",
      issueNumber: 0,
      fromState: "-",
      event: "sweep",
      toEffect: JSON.stringify(summary),
      run: null,
      droppedReason: null,
      // enforce when anything was really re-fired (SWEEP_ENFORCE_REPOS too),
      // so real re-fires never count in the shadow numbers.
      mode: summary.refired.length > 0 || this.env.SWEEP_MODE === "enforce" ? "enforce" : "shadow",
      actor: "sweep",
    });
    return summary;
  }

  /**
   * The specialist agents' daily fires: each agent, on each repo that switched
   * it on, once its hour has passed and it hasn't run today (Copenhagen). The
   * fire is the agent's own DO's (it applies the rule, fires and watches),
   * and only an accepted one counts as today's: anything else (a rate limit
   * included) is tried again at the next alarm. `force` (e2e) ignores the hour
   * and today's run, nothing else.
   */
  async agents(only?: string[], { force = false, now = Date.now() }: { force?: boolean; now?: number } = {}): Promise<AgentSummary> {
    const summary: AgentSummary = { fired: [], skipped: [], errors: [] };
    const today = copenhagen(now).date;
    let agents: Agent[];
    try {
      agents = await this.agentList(now);
    } catch (e) {
      summary.errors.push(`agents.json: ${errorText(e)}`);
      return summary;
    }
    for (const agent of agents) {
      let on: Set<string>;
      try {
        on = await reposWithControlOn(this.env.DB, agentControl(agent.id));
      } catch (e) {
        summary.errors.push(`${agent.id}: controls: ${errorText(e)}`);
        continue;
      }
      for (const full of this.repos(only).filter((r) => on.has(r.toLowerCase()))) {
        const ranKey = `agentRan:${full.toLowerCase()}:${agent.id}`;
        // One failing repo is recorded and skipped, not the end of the pass.
        try {
          // Held triggers go first, every pass and whatever the agent's hour: they were merged already.
          if (agent.trigger) {
            const [o, r] = full.split("/") as [string, string];
            try {
              for (const h of await this.releaseHeld(o, r, agent)) summary.fired.push(`${full} ${agent.id} PR #${h.pr}`);
            } catch (e) {
              // Not the daily fire's loss: it is recorded, and the next pass releases them.
              summary.errors.push(`${full} ${agent.id}: held triggers: ${errorText(e)}`);
            }
          }
          // The home issue is made for every agent switched on, due or not, scheduled or not: a trigger-only agent
          // (no schedule) would otherwise never get one, and a merge trigger would have nowhere to land. After the
          // held triggers, so a failure here can't cost their release.
          const noHome = await this.ensureHome(full, agent.id);
          if (noHome !== null) {
            // The same skip agentReady would give a due agent, logged here so a trigger-only one isn't silent.
            summary.skipped.push(`${full} ${agent.id}: ${noHome}`);
            await this.logAgentSkip(...(full.split("/") as [string, string]), agent, noHome, today);
            continue;
          }
          if (!force && !isDue(agent.schedule, now, await this.ctx.storage.get<string>(ranKey))) continue;
          const [owner, repo] = full.split("/") as [string, string];
          const ready = await this.agentReady(owner, repo, agent.id);
          if ("skip" in ready) {
            summary.skipped.push(`${full} ${agent.id}: ${ready.skip}`);
            await this.logAgentSkip(owner, repo, agent, ready.skip, today);
            continue;
          }
          const held = await this.fireAgent(owner, repo, ready.home, agent.id, force ? `${today}:forced:${now}` : today);
          if (held !== null) {
            // An agent run is already out (its DO says so): not an error, and not the day's run; the next pass tries again.
            summary.skipped.push(`${full} ${agent.id}: ${held}`);
            await this.logAgentSkip(owner, repo, agent, held, today);
            continue;
          }
          await this.ctx.storage.put(ranKey, today);
          summary.fired.push(`${full}#${ready.home} ${agent.id}`);
        } catch (e) {
          summary.errors.push(`${full} ${agent.id}: ${errorText(e)}`);
        }
      }
    }
    return summary;
  }

  /** Makes the agent's home issue if it never had one; an existing open one is only remembered. Never fires. Returns why there is none to use (makeHome's skip, or a closed one), or null; null too when the mode isn't enforce, which agentReady reports for a due agent. */
  private async ensureHome(full: string, id: string): Promise<string | null> {
    const [owner, repo] = full.split("/") as [string, string];
    const homes = await issuesWithMarker(this.env, owner, repo, LABELS.AI_AGENT, homeMarker(id));
    const open = homes.find((h) => h.open);
    if (open) {
      await this.knowHome(owner, repo, id, open.number);
      return null;
    }
    if (homes.length > 0) return "home issue closed";
    const made = await this.makeHome(owner, repo, id);
    return "skip" in made && resolveMode(this.env.MODE) === "enforce" ? made.skip : null;
  }

  /** The agent's open home issue (made if it never had one), if the repo has room for a fire now; else why not. */
  private async agentReady(owner: string, repo: string, id: string): Promise<{ home: number } | { skip: string }> {
    const homes = await issuesWithMarker(this.env, owner, repo, LABELS.AI_AGENT, homeMarker(id));
    let home = homes.find((h) => h.open);
    if (home) await this.knowHome(owner, repo, id, home.number);
    else if (homes.length > 0) return { skip: "home issue closed" };
    else {
      const made = await this.makeHome(owner, repo, id);
      if ("skip" in made) return made;
      home = { number: made.home, open: true, labels: [LABELS.AI_AGENT] };
    }
    if (deriveState(home.labels) !== LABELS.AI_AGENT) return { skip: `home issue #${home.number} carries another loop label` };

    // The routine is shared with every lane, and builds and a rate limit come first.
    const wait = await this.fireBudget(owner, repo);
    if (wait !== null) return { skip: wait };
    return { home: home.number };
  }

  /** Why the repo has no room for an agent fire now (coordinate/fire-budget.ts, the rule merge-triggered fires follow too), or null. */
  private async fireBudget(owner: string, repo: string): Promise<string | null> {
    return fireBudgetWait(
      {
        openWithLabel: async (o, r, label) => (await openWithLabel(this.env, o, r, label)).map((i) => i.number),
        deferred: async (n) => {
          const res = await this.coordinator(owner, repo, n).fetch("https://issue-coordinator/deferred", { method: "POST" });
          // Unknown isn't "none": no fire this time.
          if (!res.ok) throw new Error(`reading #${n}'s pending fire failed: ${res.status}`);
          return ((await res.json()) as { deferred: boolean }).deferred;
        },
      },
      owner,
      repo,
    );
  }

  /** An event-triggered agent's held triggers (merged PRs the fire budget made wait): its DO fires what the budget now allows, oldest first. The ones it fired. */
  private async releaseHeld(owner: string, repo: string, agent: Agent): Promise<HeldTrigger[]> {
    // The home issue as remembered, else looked up: a merge can come before the agent's first daily pass has met it.
    let home = await this.ctx.storage.get<number>(this.homeKey(owner, repo, agent.id));
    if (home === undefined) {
      home = (await issuesWithMarker(this.env, owner, repo, LABELS.AI_AGENT, homeMarker(agent.id))).find((h) => h.open)?.number;
      if (home === undefined) return [];
      await this.knowHome(owner, repo, agent.id, home);
    }
    const input: CoordinateInput = { deliveryId: "", owner, repo, issueNumber: home, agent: agent.id, actor: "scheduler", payload: { action: "orchestrator.agent_held_release", agent: agent.id } };
    const res = await this.agentCoordinator(owner, repo, agent.id).fetch("https://issue-coordinator/release-held", { method: "POST", body: JSON.stringify(input) });
    if (!res.ok) throw new Error(`#${home}: releasing held triggers failed: ${res.status} ${await res.text()}`);
    return ((await res.json()) as { released: HeldTrigger[] }).released;
  }

  private homeKey(owner: string, repo: string, id: string): string {
    return `agentHome:${owner}/${repo}:${id}`.toLowerCase();
  }

  /** Remembers the agent's home issue, so one that loses its label or marker isn't replaced by a second. */
  private async knowHome(owner: string, repo: string, id: string, home: number): Promise<void> {
    const key = this.homeKey(owner, repo, id);
    if ((await this.ctx.storage.get<number>(key)) !== home) await this.ctx.storage.put(key, home);
  }

  /** Creates the agent's home issue, unless it had one that is still there. The
   * label goes on with it: there's no moment without one, and nothing waits for
   * the label's event, which the self-trigger guard drops as the App's own. */
  private async makeHome(owner: string, repo: string, id: string): Promise<{ home: number } | { skip: string }> {
    if (resolveMode(this.env.MODE) !== "enforce") return { skip: "no home issue" };
    const known = await this.ctx.storage.get<number>(this.homeKey(owner, repo, id));
    const had = known === undefined ? null : await getIssue(this.env, owner, repo, known);
    if (had) return { skip: had.state === "open" ? `home issue #${known} has lost its label or marker` : "home issue closed" };
    const home = await createIssue(this.env, owner, repo, { ...homeIssue(id), labels: [LABELS.AI_AGENT] });
    await this.knowHome(owner, repo, id, home);
    await transitions.insert(this.env.DB, {
      deliveryId: null,
      owner,
      repo,
      issueNumber: 0,
      fromState: "-",
      event: "agent_home_created",
      toEffect: JSON.stringify({ agent: id, issue: home }),
      run: null,
      droppedReason: null,
      mode: "enforce",
      actor: "scheduler",
    });
    return { home };
  }

  /** Hands the agent's DO its fire, once per `run` (the date, or a forced pass's own id); throws unless it was accepted or held (the reason, when a run is already out). */
  private async fireAgent(owner: string, repo: string, home: number, id: string, run: string): Promise<string | null> {
    const input: CoordinateInput = {
      // One a day: if this pass dies before recording the run, the next one's
      // fire is a duplicate there. A refused fire releases the id.
      deliveryId: `agent:${id}:${run}`,
      owner,
      repo,
      issueNumber: home,
      agent: id,
      actor: "scheduler",
      payload: { action: "orchestrator.agent_scheduled", agent: id },
    };
    const res = await this.agentCoordinator(owner, repo, id).fetch("https://issue-coordinator/", { method: "POST", body: JSON.stringify(input) });
    const result = (await res.json().catch(() => null)) as CoordinateResult | { outcome: "error"; error: string } | null;
    if (res.ok && (result?.outcome === "applied" || result?.outcome === "deduped")) return null;
    if (res.ok && result?.outcome === "held") return result.reason;
    throw new Error(`#${home}: ${result?.outcome === "error" ? result.error : (result?.outcome ?? res.status)}`);
  }

  /** A skipped agent, in the repo's own activity (issue 0): once a day per reason, not every alarm. */
  private async logAgentSkip(owner: string, repo: string, agent: Agent, reason: string, today: string): Promise<void> {
    const key = `agentSkip:${owner}/${repo}:${agent.id}`.toLowerCase();
    const last = await this.ctx.storage.get<{ date: string; reasons: string[] }>(key);
    const reasons = last?.date === today ? last.reasons : [];
    if (reasons.includes(reason)) return;
    await transitions.insert(this.env.DB, {
      deliveryId: null,
      owner,
      repo,
      issueNumber: 0,
      fromState: "-",
      event: "agent_skipped",
      toEffect: JSON.stringify({ agent: agent.id, skipped: reason }),
      run: ROUTINES.AGENT,
      droppedReason: reason,
      mode: "enforce",
      actor: "scheduler",
    });
    await this.ctx.storage.put(key, { date: today, reasons: [...reasons, reason] });
  }
}
