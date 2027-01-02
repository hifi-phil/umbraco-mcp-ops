// The record of one build (dashboard/record.ts) and the page that shows it,
// against a real SQLite database. The model is a real build: issue #747, built
// as PR #751.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dashboard } from "../../src/dashboard/app";
import type { DashboardEnv } from "../../src/dashboard/model";
import { MAX_RECORD_ITEMS, MAX_TRANSITIONS, buildRecord, type TimelineRow } from "../../src/dashboard/record";
import * as issueStatus from "../../src/db/issue-status";
import * as items from "../../src/db/items";
import * as logEntries from "../../src/db/log-entries";
import * as prCloses from "../../src/db/pr-closes";
import * as transitions from "../../src/db/transitions";
import type { LiveState } from "../../src/issue-coordinator";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { testDb, type TestDb } from "../db/sqlite-d1";

const OWNER = "hifi-phil";
const REPO = "umbraco-mcp-ops";
const FULL = `${OWNER}/${REPO}`;
const ISSUE = 747;
const PR = 751;

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => errors.mockRestore());

const IDLE: LiveState = { waiting: null, approvedHead: null, ciFixes: 0, reviewLoopReworks: 0, requestedReworks: 0 };

/** The dashboard's env; `live` is what each item's DO answers (a number: that status). */
function env(db: D1Database, live: Record<number, LiveState | number> = {}): DashboardEnv {
  return {
    DB: db,
    STATUS_SECRET: "s3cret",
    REPO_ROUTINES_JSON: JSON.stringify({ [FULL]: {} }),
    ISSUE_COORDINATOR: {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        fetch: async () => {
          const state = live[Number(name.split("#")[1])] ?? IDLE;
          return typeof state === "number" ? new Response("no", { status: state }) : Response.json(state);
        },
      }),
    } as unknown as DurableObjectNamespace,
  };
}
const record = (db: D1Database, n: number, live?: Record<number, LiveState | number>) => buildRecord(env(db, live), OWNER, REPO, n);
const page = async (db: D1Database, n: number, live?: Record<number, LiveState | number>) =>
  (await dashboard.request(`/status?open=${FULL}/${n}`, { headers: { Authorization: "Bearer s3cret" } }, env(db, live))).text();
/** The panel beside the list (the page also has it under the row). */
const side = (html: string) => html.slice(html.indexOf('<div class="detail">'));

const closes = (db: D1Database, pr: number, issues: number[]) => prCloses.set(db, OWNER, REPO, pr, issues);
const numbers = async (db: D1Database, n: number) => (await record(db, n)).items.map((i) => i.n);

async function moved(db: TestDb, n: number, event: string, at: string, run: string | null = null, o: Partial<Parameters<typeof transitions.insert>[1]> = {}) {
  await transitions.insert(db, { deliveryId: null, owner: OWNER, repo: REPO, issueNumber: n, fromState: "none", event, toEffect: null, run, droppedReason: null, mode: "enforce", ...o });
  await items.recordLogged(db, OWNER, REPO, n, event);
  db.exec(`UPDATE transitions SET created_at = '${at}' WHERE id = (SELECT MAX(id) FROM transitions)`);
}
async function wrote(db: TestDb, item: number, kind: logEntries.LogEntryKind, body: string, at: string, refs?: number[]) {
  const id = await logEntries.add(db, { owner: OWNER, repo: REPO, item, kind, category: kind === "build" ? null : "judgment-call", refs, routine: item === PR ? "review-loop" : "issue-build-loop", body, tokenId: "t" });
  db.exec(`UPDATE log_entries SET created_at = '${at}' WHERE id = ${id}`);
  return id;
}
const ran = (db: TestDb, item: number, routine: string, at: string, session = `session_${item}`) =>
  db.exec(`INSERT INTO runs (owner, repo, item, routine, session_id, session_url, fired_at)
           VALUES ('${OWNER}', '${REPO}', ${item}, '${routine}', '${session}', '${session && `https://claude.ai/code/${session}`}', '${at}')`);

/** #747 built as #751: the build's entries are on the issue, the review's on the PR. */
async function build() {
  const db = testDb();
  await items.upsertMeta(db, OWNER, REPO, ISSUE, { kind: "issue", title: "List every agent", state: "closed" });
  await items.upsertMeta(db, OWNER, REPO, PR, { kind: "pr", title: "List every agent on the repo page", state: "open" });
  await closes(db, PR, [ISSUE]);
  await moved(db, ISSUE, "labelled_ai_ready", "2026-12-31 22:00:00", "issue-build-loop");
  ran(db, ISSUE, "issue-build-loop", "2026-12-31 22:00:00");
  const journal = await wrote(db, ISSUE, "journal", "Decision: read each agent's DO", "2026-12-31 22:10:00");
  await wrote(db, ISSUE, "decision", "Lists every agent — one read each", "2026-12-31 22:20:00", [journal]);
  await wrote(db, ISSUE, "build", "Commit fe245db", "2026-12-31 22:22:05");
  await moved(db, PR, "labelled_ai_reviewing", "2026-12-31 22:22:30", "review-loop");
  ran(db, PR, "review-loop", "2026-12-31 22:22:31", "");
  await wrote(db, PR, "build", "Review: round 1, no findings", "2026-12-31 22:24:06");
  await moved(db, PR, "review_passed", "2026-12-31 22:24:40");
  await issueStatus.upsertTransition(db, { owner: OWNER, repo: REPO, issueNumber: PR }, { state: LABELS.READY_FOR_REVIEW, run: null, running: false, reworkCount: 0 });
  return { db, journal };
}

const label = (r: TimelineRow) => `${r.item} ${r.type === "entry" ? r.entry.kind : r.type === "run" ? `run ${r.run.routine}` : r.transition.event}`;

describe("one record for an issue and its PR", () => {
  it("is the same from both: decisions, then one timeline over both, oldest first, each row with its item", async () => {
    const { db } = await build();
    const fromIssue = await record(db, ISSUE);
    expect(await record(db, PR)).toEqual(fromIssue);
    expect(fromIssue.items).toMatchObject([
      { n: ISSUE, kind: "issue", title: "List every agent", closed: true, status: null, live: IDLE },
      { n: PR, kind: "pr", closed: false, status: { state: LABELS.READY_FOR_REVIEW } },
    ]);
    expect(fromIssue.decisions.map((d) => [d.item, d.body])).toEqual([[ISSUE, "Lists every agent — one read each"]]);
    expect(fromIssue.timeline.map(label)).toEqual([
      "747 labelled_ai_ready",
      "747 run issue-build-loop",
      "747 journal",
      "747 build",
      "751 labelled_ai_reviewing",
      "751 run review-loop",
      "751 build",
      "751 review_passed",
    ]);
    expect(fromIssue).toMatchObject({ failed: [], cut: { items: false, transitions: false }, severalIssuesOf: null });
    expect(errors).not.toHaveBeenCalled();
  });

  it("is plain data: it survives JSON unchanged", async () => {
    const r = await record((await build()).db, PR);
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
  });

  it("the page shows the same content from both; the session linked, or said to be missing; each row's source", async () => {
    const { db } = await build();
    const [issue, pr] = [side(await page(db, ISSUE)), side(await page(db, PR))];
    const log = (html: string) => html.slice(html.indexOf("Decisions <span")).replace(/\d+ h ago|\d+ d ago|\d+ min ago|just now/g, "");
    expect(log(pr)).toBe(log(issue));
    expect(issue).toContain('<a href="https://claude.ai/code/session_747">Session session_747</a>');
    expect(issue).toContain("No session recorded");
    expect(issue).toContain(`href="https://github.com/${FULL}/issues/751">PR #751</a>`);
    expect(issue).toContain(`href="https://github.com/${FULL}/issues/747">Issue #747</a>`);
  });

  it("a decision's journal references link to that entry, in the same copy of the panel; one that isn't here is plain text", async () => {
    const { db, journal } = await build();
    await wrote(db, PR, "decision", "Another", "2026-12-31 22:30:00", [journal, 9999]);
    const html = await page(db, PR);
    for (const place of ["side", "row"]) {
      expect(html).toContain(`<a href="#${place}-entry-${journal}">#${journal}</a>, #9999`);
      expect(html.split(`id="${place}-entry-${journal}"`)).toHaveLength(2);
    }
    expect(html).not.toContain("entry-9999");
  });
});

describe("which issues and PRs are in it", () => {
  it("a PR closing two issues: both, the same from any of the three", async () => {
    const db = testDb();
    await closes(db, 10, [1, 2]);
    expect(await numbers(db, 10)).toEqual([1, 2, 10]);
    expect(await numbers(db, 1)).toEqual([1, 2, 10]);
    expect(await numbers(db, 2)).toEqual([1, 2, 10]);
  });

  it("an issue with two PRs: both, the same from any of the three", async () => {
    const db = testDb();
    await closes(db, 10, [1]);
    await closes(db, 11, [1]);
    for (const n of [1, 10, 11]) expect(await numbers(db, n)).toEqual([1, 10, 11]);
  });

  it("it stops there: another closed issue's other PRs aren't followed, and the page says so from the PR", async () => {
    const db = testDb();
    await closes(db, 10, [1, 2]);
    await closes(db, 11, [2]);
    expect(await numbers(db, 1)).toEqual([1, 2, 10]);
    expect(await numbers(db, 10)).toEqual([1, 2, 10]);
    expect((await record(db, 10)).severalIssuesOf).toBe(10);
    expect(await page(db, 10)).toContain("PR #10 closes several issues.");
  });

  it("an edited description moves the PR to its new issue's record", async () => {
    const db = testDb();
    await closes(db, 10, [1]);
    await closes(db, 10, [2]);
    expect(await numbers(db, 1)).toEqual([1]);
    expect(await numbers(db, 10)).toEqual([2, 10]);
  });

  it("an older item with no links or runs: its own record, with nothing guessed, and its fires said to have no session", async () => {
    const db = testDb();
    await moved(db, 5, "labelled_ai_ready", "2026-10-01 10:00:00", "issue-build-loop");
    await moved(db, 5, "fire_refused", "2026-10-01 10:01:00", "issue-build-loop", { droppedReason: "refused" });
    await moved(db, 5, "shadowed", "2026-10-01 10:02:00", "issue-build-loop", { mode: "shadow" });
    const r = await record(db, 5);
    expect(r.items).toMatchObject([{ n: 5, kind: null, title: null }]);
    expect(r.timeline.map((t) => t.type === "transition" && t.noSession)).toEqual([true, false, false]);
    expect(r.failed).toEqual([]);
    expect(side(await page(db, 5)).match(/no session recorded/g)).toHaveLength(1);
  });

  it("an item with no stored kind but a PR-only event is a PR; one with only an issue event stays unknown", async () => {
    const db = testDb();
    await moved(db, 6, "labelled_auto_merging", "2026-10-01 10:00:00", "merge-flow");
    await moved(db, 7, "labelled_ai_ready", "2026-10-01 10:00:00", "issue-build-loop");
    expect((await record(db, 6)).items).toMatchObject([{ n: 6, kind: "pr" }]);
    expect((await record(db, 7)).items).toMatchObject([{ n: 7, kind: null }]);
  });

  it("more linked items than the limit: the opened one is kept, and the page says some are missing", async () => {
    const db = testDb();
    for (let pr = 100; pr < 100 + MAX_RECORD_ITEMS + 5; pr++) await closes(db, pr, [1]);
    const last = 100 + MAX_RECORD_ITEMS + 4;
    const r = await record(db, last);
    expect(r.items).toHaveLength(MAX_RECORD_ITEMS);
    expect(r.items.map((i) => i.n)).toContain(last);
    expect(r.cut.items).toBe(true);
    expect(await page(db, 1)).toContain(`Only ${MAX_RECORD_ITEMS} of the linked issues and PRs are shown`);
  });
});

describe("what it's waiting for, and its reworks", () => {
  it("a rate-limited start and its time; a running routine and its watchdog; the approved commit; each rework as what it is", async () => {
    const { db } = await build();
    const html = side(
      await page(db, ISSUE, {
        [ISSUE]: { ...IDLE, waiting: { kind: "rate_limited", routine: "issue-build-loop", startsAt: "2027-01-02T09:30:00.000Z" } },
        [PR]: { waiting: { kind: "running", routine: "merge-flow", watchdogDueAt: "2027-01-02T10:00:00.000Z", blocked: false }, approvedHead: "abc1234def", ciFixes: 1, reviewLoopReworks: 2, requestedReworks: 3 },
      }),
    );
    expect(html).toContain("issue-build-loop, rate-limited: starts at 02-01-2027 09:30:00 UTC");
    expect(html).toContain("merge-flow, running");
    expect(html).toContain("watchdog due 02-01-2027 10:00:00 UTC");
    expect(html).toMatch(/Approved commit<\/div><code>abc1234<\/code>/);
    expect(html).toMatch(/CI fixes<\/div>1 /);
    expect(html).toMatch(/Review reworks<\/div>2 from review-loop/);
    expect(html).toContain("3 asked for by others");
  });

  it("nothing to wait for: it isn't mentioned", async () => {
    const html = side(await page((await build()).db, PR));
    expect(html).not.toContain("Waiting for");
    expect(html).not.toContain("Approved commit");
  });
});

describe("a part that can't be read", () => {
  /** The database, with every read of one table failing. */
  const without = (db: TestDb, table: string) =>
    ({ ...db, prepare: (sql: string) => (sql.includes(`FROM ${table}`) ? { bind: () => ({ all: async () => Promise.reject(new Error("D1 down")) }) } : db.prepare(sql)) }) as unknown as D1Database;

  it.each([
    ["log_entries", "workLog", "The work log"],
    ["transitions", "transitions", "The label changes"],
    ["runs", "runs", "The runs"],
    ["pr_closes", "links", "The issues and PRs linked to this one"],
  ])("%s: named in the record and on the page, and the rest still shows", async (table, part, text) => {
    const { db } = await build();
    const broken = without(db, table);
    const r = await record(broken, PR);
    expect(r.failed).toEqual([part]);
    expect(r.timeline.length).toBeGreaterThan(0);
    const html = side(await page(broken, PR));
    expect(html).toContain(`${text} couldn&#39;t be read.`);
    if (part === "workLog") expect(html).not.toContain("No decisions logged.");
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(`${part} read failed`), "D1 down");
  });

  it("a failed runs read doesn't claim that fires have no session", async () => {
    const { db } = await build();
    const r = await record(without(db, "runs"), ISSUE);
    expect(r.timeline.some((t) => t.type === "transition" && t.noSession)).toBe(false);
  });

  it("the items and status reads (the list needs both tables too, so the record alone)", async () => {
    const { db } = await build();
    for (const [table, part] of [["items", "items"], ["issue_status", "status"]] as const) {
      const r = await record(without(db, table), PR);
      expect(r.failed).toEqual([part]);
      expect(r.items.map((i) => i.n)).toEqual([ISSUE, PR]);
      expect(r.timeline).toHaveLength(8);
    }
  });

  it("one item's Durable Object: only that item says so", async () => {
    const { db } = await build();
    const r = await record(db, ISSUE, { [PR]: 500 });
    expect(r.items.map((i) => i.live)).toEqual([IDLE, null]);
    const html = side(await page(db, ISSUE, { [PR]: 500 }));
    expect(html.match(/its approved commit and its rework counts couldn&#39;t be read/g)).toHaveLength(1);
  });
});

describe("what it reads", () => {
  it("rows cut by the limit: the newest are kept, and the page says so", async () => {
    const db = testDb();
    for (let i = 0; i < MAX_TRANSITIONS; i++) await moved(db, 1, `e${i}`, "2026-12-01 10:00:00");
    expect((await record(db, 1)).cut.transitions).toBe(false);
    await moved(db, 1, "newest", "2026-12-01 10:00:00");
    const r = await record(db, 1);
    expect(r.cut.transitions).toBe(true);
    expect(r.timeline.map(label)).toHaveLength(MAX_TRANSITIONS);
    expect(r.timeline.map(label).at(-1)).toBe("1 newest");
    expect(r.timeline.map(label)).not.toContain("1 e0");
    expect(await page(db, 1)).toContain(`Only the newest ${MAX_TRANSITIONS} label changes are shown`);
  });

  it("every query goes through an index, never a scan of a table", async () => {
    const { db } = await build();
    const plans: string[] = [];
    const spy = { ...db, prepare: (sql: string) => ({ bind: (...args: unknown[]) => (plans.push(db.queryPlan(sql, ...args).join("\n")), db.prepare(sql).bind(...args)) }) } as unknown as D1Database;
    expect((await record(spy, PR)).failed).toEqual([]);
    expect(plans).toHaveLength(8); // three for the links, then one per table
    for (const plan of plans) {
      expect(plan).toMatch(/SEARCH \w+ USING .*INDEX/);
      expect(plan).not.toMatch(/SCAN/);
    }
  });
});
