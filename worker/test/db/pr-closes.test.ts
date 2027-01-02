// The issues each PR closes: db/pr-closes, and the webhooks that fill it
// (index.ts), against real SQLite.
import { describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../../src/index";
import * as prCloses from "../../src/db/pr-closes";
import { testDb, type TestDb } from "./sqlite-d1";

const OWNER = "hifi-phil";
const REPO = "umbraco-mcp-ops";
const issuesOf = async (db: D1Database, pr: number) => (await prCloses.ofPrs(db, OWNER, REPO, [pr], 50)).map((l) => l.issue);

describe("db/pr-closes", () => {
  it("set replaces a PR's links, and reads go both ways, in any case of owner and repo", async () => {
    const db = testDb();
    await prCloses.set(db, "Hifi-Phil", "Umbraco-MCP-Ops", 751, [747, 748]);
    await prCloses.set(db, OWNER, REPO, 760, [747]);
    await prCloses.set(db, OWNER, "other", 9, [747]);
    expect(await issuesOf(db, 751)).toEqual([747, 748]);
    expect((await prCloses.ofIssue(db, "HIFI-PHIL", REPO, 747, 50)).map((l) => l.pr)).toEqual([751, 760]);
    await prCloses.set(db, OWNER, REPO, 751, [748, 749]);
    expect(await issuesOf(db, 751)).toEqual([748, 749]);
    await prCloses.set(db, OWNER, REPO, 751, []);
    expect(await issuesOf(db, 751)).toEqual([]);
    expect(await issuesOf(db, 760)).toEqual([747]);
  });

  it("the PR itself and numbers no issue can have link nothing, and don't stop the rest being replaced", async () => {
    const db = testDb();
    await prCloses.set(db, OWNER, REPO, 751, [1]);
    await prCloses.set(db, OWNER, REPO, 751, [751, 0, Infinity, 1e21, 747]);
    expect(await issuesOf(db, 751)).toEqual([747]);
  });

  it("more issues than D1 takes parameters", async () => {
    const db = testDb();
    await prCloses.set(db, OWNER, REPO, 9999, Array.from({ length: 300 }, (_, i) => i + 1));
    expect(await prCloses.ofPrs(db, OWNER, REPO, [9999], 1000)).toHaveLength(300);
  });

  it("both reads use an index, never a scan", async () => {
    const db = testDb();
    const plans: string[] = [];
    const spy = { ...db, prepare: (sql: string) => ({ bind: (...args: unknown[]) => (plans.push(db.queryPlan(sql, ...args).join("\n")), db.prepare(sql).bind(...args)) }) } as unknown as D1Database;
    await prCloses.ofPrs(spy, OWNER, REPO, [1, 2], 50);
    await prCloses.ofIssue(spy, OWNER, REPO, 1, 50);
    expect(plans[0]).toMatch(/SEARCH pr_closes USING .*INDEX .*\(owner=\? AND repo=\? AND pr=\?\)/);
    expect(plans[1]).toMatch(/SEARCH pr_closes USING .*INDEX idx_pr_closes_issue \(owner=\? AND repo=\? AND issue=\?\)/);
    expect(plans.join("\n")).not.toMatch(/SCAN pr_closes/);
  });
});

describe("the webhooks that fill it", () => {
  const send = (DB: D1Database, event: string, body: object) =>
    worker.fetch(
      new Request("https://worker.example/", {
        method: "POST",
        headers: { "X-GitHub-Event": event, "X-GitHub-Delivery": "d-1" },
        body: JSON.stringify({ repository: { name: REPO, owner: { login: OWNER } }, ...body }),
      }),
      {
        DB,
        REPO_ROUTINES_JSON: "{}",
        ISSUE_COORDINATOR: { idFromName: (n: string) => n, get: () => ({ fetch: async () => Response.json({ outcome: "no_event" }) }) },
      } as unknown as Env,
    );
  const pr = (body: string | null, action = "opened") => ({ action, pull_request: { number: 751, title: "T", state: "open", body } });

  it("a PR's description is stored; an edited one moves the links; an emptied one removes them", async () => {
    const db = testDb();
    await send(db, "pull_request", pr("Closes #747\n\nFixes #748. Refs #742."));
    expect(await issuesOf(db, 751)).toEqual([747, 748]);
    await send(db, "pull_request", pr("Closes #749", "edited"));
    expect(await issuesOf(db, 751)).toEqual([749]);
    await send(db, "pull_request", pr(null, "edited"));
    expect(await issuesOf(db, 751)).toEqual([]);
  });

  it("a comment on a PR carries its description too; an issue's own text, and a webhook without one, change nothing", async () => {
    const db = testDb();
    await send(db, "issue_comment", { action: "created", issue: { number: 751, body: "Closes #747", pull_request: {} }, comment: { body: "Closes #1" } });
    expect(await issuesOf(db, 751)).toEqual([747]);
    await send(db, "pull_request", { action: "labeled", pull_request: { number: 751 } });
    await send(db, "check_suite", { action: "completed", check_suite: { status: "completed", pull_requests: [{ number: 751 }] } });
    await send(db, "issues", { action: "opened", issue: { number: 800, body: "Closes #747" } });
    expect(await issuesOf(db, 751)).toEqual([747]);
    expect(await issuesOf(db, 800)).toEqual([]);
  });

  it("a failed write is logged and the webhook still reaches the coordinator", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const db: TestDb = testDb();
    db.exec("DROP TABLE pr_closes");
    const res = await send(db, "pull_request", pr("Closes #747"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "no_event" });
    expect(err).toHaveBeenCalledWith(expect.stringContaining("closed issues write failed for hifi-phil/umbraco-mcp-ops#751"), expect.any(String));
    err.mockRestore();
  });
});
