// The record of one build: an issue and the PRs that close it, with every
// decision, work log entry, label change and run on them, and what each is
// waiting for now. Plain data: the page (views/record.tsx) only renders it,
// so another reader can return exactly the same thing.
//
// Every read is by item, through an index. Each part is read on its own: one
// that fails is named in `failed` (or is a null `live`) and the rest is still
// here. Nothing is guessed: a PR with no stored links is a record of its own.

import * as issueStatus from "../db/issue-status";
import type { StatusRow } from "../db/issue-status";
import * as itemsDb from "../db/items";
import * as logEntries from "../db/log-entries";
import type { LogEntry } from "../db/log-entries";
import * as prCloses from "../db/pr-closes";
import * as runs from "../db/runs";
import type { Run } from "../db/runs";
import * as transitions from "../db/transitions";
import type { LogRow } from "../db/transitions";
import type { LiveState } from "../issue-coordinator";
import { githubState, toMs, type DashboardEnv } from "./model";

/** The most issues and PRs one record covers. */
export const MAX_RECORD_ITEMS = 30;
/** The most transitions one record holds: the newest. */
export const MAX_TRANSITIONS = 300;

/** The parts read on their own. `links`: which issues and PRs belong together. */
export type RecordPart = "links" | "items" | "status" | "workLog" | "transitions" | "runs";

export type RecordItem = {
  n: number;
  kind: "issue" | "pr" | null; // null: not known
  title: string | null;
  closed: boolean;
  merged: boolean;
  status: StatusRow | null; // its live status row, while it's open
  live: LiveState | null; // null: couldn't be read
};

/** One row of the timeline; `item` is the issue or PR it came from. */
export type TimelineRow = { at: string; item: number } & (
  | { type: "entry"; entry: LogEntry }
  // noSession: it fired a routine, and no run of that routine on this item was recorded.
  | { type: "transition"; transition: LogRow; noSession: boolean }
  | { type: "run"; run: Run } // session_id and session_url are "" when none was recorded
);

export type BuildRecord = {
  owner: string;
  repo: string;
  items: RecordItem[]; // issues, then PRs, each by number
  /** A PR that closes several issues, when it's what the record was built from: those issues' other PRs aren't followed. */
  severalIssuesOf: number | null;
  decisions: LogEntry[]; // oldest first
  timeline: TimelineRow[]; // oldest first; the decisions aren't repeated in it
  failed: RecordPart[];
  cut: { items: boolean; transitions: boolean }; // true: there are more than the limits above
};

type Links = { numbers: number[]; prs: Set<number>; severalIssuesOf: number | null; cut: boolean };

/** The items of `n`'s record. An issue: itself, the PRs that close it, and
 * everything those close. A PR that closes one issue: that issue's. A PR that
 * closes several: itself and them. It stops there. */
async function linked(db: D1Database, owner: string, repo: string, n: number): Promise<Links> {
  const max = MAX_RECORD_ITEMS + 1; // one more than fits, to know there are more
  const own = await prCloses.ofPrs(db, owner, repo, [n], max);
  const result = (numbers: number[], prs: number[], severalIssuesOf: number | null): Links => {
    const all = [...new Set(numbers)];
    return { numbers: all.slice(0, MAX_RECORD_ITEMS), prs: new Set(prs), severalIssuesOf, cut: all.length > MAX_RECORD_ITEMS };
  };
  const [first, second] = own;
  if (first && second) return result([n, ...own.map((l) => l.issue)], [n], n);
  const issue = first?.issue ?? n;
  const prs = (await prCloses.ofIssue(db, owner, repo, issue, max)).map((l) => l.pr);
  const others = await prCloses.ofPrs(db, owner, repo, prs, max + prs.length);
  // The opened one comes early, so a cut never drops it.
  return result([issue, n, ...prs, ...others.map((l) => l.issue)], prs, null);
}

/** What an item's DO holds of it; null (and logged) if it can't be read. */
async function liveState(env: DashboardEnv, owner: string, repo: string, n: number): Promise<LiveState | null> {
  const key = `${owner}/${repo}#${n}`;
  try {
    const ns = env.ISSUE_COORDINATOR;
    if (!ns) throw new Error("no ISSUE_COORDINATOR binding");
    const res = await ns.get(ns.idFromName(key)).fetch("https://issue-coordinator/live", { method: "POST" });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return (await res.json()) as LiveState;
  } catch (e) {
    console.error(`live state read failed for ${key}:`, e instanceof Error ? e.message : e);
    return null;
  }
}

// What happened in the same second: the label change, the run it started, then what was written.
const SAME_SECOND = { transition: 0, run: 1, entry: 2 };
const rowId = (r: TimelineRow) => (r.type === "entry" ? r.entry.id : r.type === "run" ? r.run.id : r.transition.id);

/** The record that holds this issue or PR. Never throws for a failed read. */
export async function buildRecord(env: DashboardEnv, rawOwner: string, rawRepo: string, n: number): Promise<BuildRecord> {
  const db = env.DB;
  // As the item's DO is keyed and every table stores them.
  const [owner, repo] = [rawOwner.toLowerCase(), rawRepo.toLowerCase()];
  const failed: RecordPart[] = [];
  const part = async <T,>(name: RecordPart, read: () => Promise<T>, without: T): Promise<T> => {
    try {
      return await read();
    } catch (e) {
      console.error(`record ${owner}/${repo}#${n}: ${name} read failed:`, e instanceof Error ? e.message : e);
      failed.push(name);
      return without;
    }
  };

  const links = await part("links", () => linked(db, owner, repo, n), { numbers: [n], prs: new Set<number>(), severalIssuesOf: null, cut: false });
  const { numbers } = links;
  const [known, statuses, entries, newest, fired, live] = await Promise.all([
    part("items", () => itemsDb.forItems(db, owner, repo, numbers), []),
    part("status", () => issueStatus.forItems(db, owner, repo, numbers), []),
    part("workLog", () => logEntries.forItems(db, owner, repo, numbers), []),
    part("transitions", () => transitions.forItems(db, owner, repo, numbers, MAX_TRANSITIONS + 1), []),
    part("runs", () => runs.forItems(db, owner, repo, numbers), []),
    Promise.all(numbers.map((x) => liveState(env, owner, repo, x))),
  ]);

  const items = numbers.map((x, i): RecordItem => {
    const meta = known.find((k) => k.issue_number === x);
    const status = statuses.find((s) => s.issue_number === x) ?? null;
    const { closed, merged } = githubState(meta?.gh_state, meta?.last_event ?? null, !!status);
    const kind = links.prs.has(x) || meta?.pr_hint ? "pr" : meta?.kind === "pr" || meta?.kind === "issue" ? meta.kind : null;
    return { n: x, kind, title: meta?.title ?? null, closed, merged, status: closed ? null : status, live: live[i] ?? null };
  });
  const isPr = (i: RecordItem) => (i.kind === "pr" ? 1 : 0);
  items.sort((a, b) => isPr(a) - isPr(b) || a.n - b.n);

  const recorded = new Set(fired.map((r) => `${r.item} ${r.routine}`));
  // A row that was dropped, or only shadowed, names a routine it didn't fire.
  const noSession = (t: LogRow & { item: number }) =>
    !!t.run && !t.dropped_reason && t.mode === "enforce" && !failed.includes("runs") && !recorded.has(`${t.item} ${t.run}`);
  const timeline: TimelineRow[] = [
    ...newest.slice(0, MAX_TRANSITIONS).map(({ item, ...t }): TimelineRow => ({ type: "transition", at: t.created_at, item, transition: t, noSession: noSession({ item, ...t }) })),
    ...fired.map((run): TimelineRow => ({ type: "run", at: run.fired_at, item: run.item, run })),
    ...entries.filter((e) => e.kind !== "decision").map((entry): TimelineRow => ({ type: "entry", at: entry.created_at, item: entry.item, entry })),
  ];
  timeline.sort((a, b) => toMs(a.at) - toMs(b.at) || SAME_SECOND[a.type] - SAME_SECOND[b.type] || rowId(a) - rowId(b));

  return {
    owner,
    repo,
    items,
    severalIssuesOf: links.severalIssuesOf,
    decisions: entries.filter((e) => e.kind === "decision"),
    timeline,
    failed: failed.sort(),
    cut: { items: links.cut, transitions: newest.length > MAX_TRANSITIONS },
  };
}
