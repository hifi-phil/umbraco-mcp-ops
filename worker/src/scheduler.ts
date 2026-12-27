// The Scheduler: one Durable Object (the "scheduler" instance) whose alarm
// runs the reconciliation sweep (Phase 7), and later scheduled agents. A DO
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
//
// The same alarm runs the daily merge summary (21-triage-auto-merge.md):
// with SUMMARY_REPO set, the alarm is never set later than the next 08:00
// Europe/Copenhagen. Once that's passed, the PRs triage sent to merge-flow
// since the last summary (D1, one indexed read) go to SUMMARY_REPO's
// routine as a merge-summary fire, which posts them to Slack. None, no fire.

import { TRIGGER_LABELS, type ReconcileResult } from "./coordinate";
import { openWithLabel, type GitHubEnv } from "./github-client";
import { fireSummary, type RoutinesEnv } from "./routines-client";
import { reposWithControlOff } from "./controls";
import * as transitions from "./db/transitions";

export type SchedulerEnv = GitHubEnv & RoutinesEnv & {
  // owner/repo whose routine posts the daily merge summary; unset, no summary.
  SUMMARY_REPO?: string;
  ISSUE_COORDINATOR: DurableObjectNamespace;
  DB: D1Database;
  REPO_ROUTINES_JSON: string;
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

export const DEFAULT_SWEEP_MINUTES = 15;
export const DEFAULT_SWEEP_IDLE_MINUTES = 60;
export const DEFAULT_SWEEP_MAX_REFIRES = 3;

/** Copenhagen's offset from UTC at `t`, in minutes (60 in winter, 120 in summer). */
export function copenhagenOffsetMinutes(t: number): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Copenhagen",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(t));
  const get = (k: string) => Number(parts.find((p) => p.type === k)?.value);
  const local = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return Math.round((local - Math.floor(t / 60_000) * 60_000) / 60_000);
}

export const SUMMARY_HOUR = 8;

/** The first SUMMARY_HOUR:00 Europe/Copenhagen strictly after `now`, as epoch ms. */
export function nextSummaryAt(now: number): number {
  const local = new Date(now + copenhagenOffsetMinutes(now) * 60_000);
  for (let day = 0; ; day++) {
    const wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + day, SUMMARY_HOUR);
    // The offset that applies at that moment, not now (a DST change in between).
    const at = wall - copenhagenOffsetMinutes(wall - copenhagenOffsetMinutes(now) * 60_000) * 60_000;
    if (at > now) return at;
  }
}

/** Epoch ms as D1's datetime('now') text: `YYYY-MM-DD HH:MM:SS`, UTC. */
export const d1Text = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");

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
      if (alarm === null || alarm > next) await this.arm(next);
      return Response.json({ ok: true });
    }
    if (path === "/summary" && request.method === "POST") {
      // An on-demand summary (e2e, or a person checking it): the window since the last one.
      return Response.json(await this.summary(Date.now()));
    }
    if (path === "/sweep" && request.method === "POST") {
      // An on-demand sweep (e2e), optionally just some repos.
      const { repos } = ((await request.json().catch(() => ({}))) ?? {}) as { repos?: string[] };
      return Response.json(await this.sweep(repos));
    }
    return new Response("not found", { status: 404 });
  }

  async alarm(): Promise<void> {
    const started = Date.now();
    // Next one first: a failure below keeps the chain going.
    await this.arm(started + this.intervalMs());
    try {
      const summary = await this.sweep();
      // Nothing live to watch, and no webhook arrived meanwhile: slow down.
      if (summary.live === 0 && summary.errors.length === 0 && this.lastEnsure < started) {
        await this.arm(started + this.idleIntervalMs());
      }
    } catch (e) {
      console.error("sweep failed:", e instanceof Error ? e.message : e);
    }
    const due = this.env.SUMMARY_REPO ? await this.ctx.storage.get<number>("summaryDue") : undefined;
    if (due !== undefined && started >= due) {
      try {
        await this.summary(started);
      } catch (e) {
        // Not marked done: the next alarm tries again, with the same window.
        console.error("merge summary failed:", e instanceof Error ? e.message : e);
      }
    }
  }

  /** Sets the alarm to `at`, or to the next summary if that's sooner (SUMMARY_REPO set). */
  private async arm(at: number): Promise<void> {
    if (!this.env.SUMMARY_REPO) return this.ctx.storage.setAlarm(at);
    let due = await this.ctx.storage.get<number>("summaryDue");
    if (due === undefined) {
      due = nextSummaryAt(Date.now());
      await this.ctx.storage.put("summaryDue", due);
    }
    // A due time already passed (a summary that failed) waits for the normal cadence:
    // arming to it would fire the alarm again at once, over and over.
    await this.ctx.storage.setAlarm(due > Date.now() ? Math.min(at, due) : at);
  }

  /**
   * The daily merge summary: the PRs triage sent to merge-flow since the last one, fired to
   * SUMMARY_REPO's routine. Then the next is due at the next 08:00. A failed read or fire
   * throws before that, so the window is kept and tried again.
   */
  async summary(now: number): Promise<{ since: string; prs: string[] }> {
    const repo = this.env.SUMMARY_REPO;
    const since = (await this.ctx.storage.get<number>("summaryLast")) ?? now - 24 * 3_600_000;
    if (!repo) return { since: d1Text(since), prs: [] };
    const merges = await transitions.selfMerges(this.env.DB, d1Text(since));
    const prs = [...new Set(merges.map((m) => `${m.owner}/${m.repo}#${m.issueNumber}`))];
    const [owner, name] = repo.split("/") as [string, string];
    if (prs.length > 0) {
      await fireSummary(this.env, owner, name, new Date(since).toISOString(), prs);
      await transitions.insert(this.env.DB, {
        deliveryId: null,
        owner: "_scheduler",
        repo: "_",
        issueNumber: 0,
        fromState: "-",
        event: "merge_summary",
        toEffect: JSON.stringify({ since: d1Text(since), prs }),
        run: "merge-summary",
        droppedReason: null,
        mode: "enforce",
        actor: "sweep",
      });
    }
    await this.ctx.storage.put("summaryLast", now);
    await this.ctx.storage.put("summaryDue", nextSummaryAt(now));
    return { since: d1Text(since), prs };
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
    const all = Object.keys(JSON.parse(this.env.REPO_ROUTINES_JSON) as Record<string, unknown>);
    const repos = only ? all.filter((r) => only.some((o) => o.toLowerCase() === r.toLowerCase())) : all;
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
          const stub = this.env.ISSUE_COORDINATOR.get(this.env.ISSUE_COORDINATOR.idFromName(doKey(owner, repo, issueNumber)));
          const res = await stub.fetch("https://issue-coordinator/reconcile", {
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
}
