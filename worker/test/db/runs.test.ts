import { describe, expect, it } from "vitest";
import * as runs from "../../src/db/runs";
import { testDb } from "./sqlite-d1";

const run = { owner: "Hifi-Phil", repo: "Forms-Test", item: 412, routine: "issue-build-loop", sessionId: "session_A", sessionUrl: "https://claude.ai/code/session_A" };

describe("db/runs — the session of each run, against real SQLite", () => {
  it("add writes the row and forItem reads it back by item", async () => {
    const db = testDb();
    const id = await runs.add(db, run);
    expect(id).toBeGreaterThan(0);
    await runs.add(db, { ...run, item: 413, sessionId: "session_other" });
    const rows = await runs.forItem(db, "hifi-phil", "forms-test", 412);
    expect(rows).toEqual([{ id, item: 412, routine: "issue-build-loop", session_id: "session_A", session_url: "https://claude.ai/code/session_A", fired_at: expect.any(String) }]);
  });

  it("owner and repo are stored lowercased, and read in any case", async () => {
    const db = testDb();
    await runs.add(db, run);
    expect((await db.prepare("SELECT owner, repo FROM runs").all()).results).toEqual([{ owner: "hifi-phil", repo: "forms-test" }]);
    expect(await runs.forItem(db, "HIFI-PHIL", "FORMS-TEST", 412)).toHaveLength(1);
    expect(await runs.forItem(db, "someone", "forms-test", 412)).toEqual([]);
  });

  it("several runs of one item are all kept, including several of the same routine, oldest first", async () => {
    const db = testDb();
    await runs.add(db, run);
    await runs.add(db, { ...run, sessionId: "session_B" });
    await runs.add(db, { ...run, routine: "review-loop", sessionId: "session_C" });
    const rows = await runs.forItem(db, "hifi-phil", "forms-test", 412);
    expect(rows.map((r) => [r.routine, r.session_id])).toEqual([
      ["issue-build-loop", "session_A"],
      ["issue-build-loop", "session_B"],
      ["review-loop", "session_C"],
    ]);
  });

  it("a run with no session is kept, with the session empty; item 0 is a run with no issue number", async () => {
    const db = testDb();
    await runs.add(db, { ...run, item: 0, routine: "agent", sessionId: "", sessionUrl: "" });
    expect(await runs.forItem(db, "hifi-phil", "forms-test", 0)).toMatchObject([{ item: 0, routine: "agent", session_id: "", session_url: "" }]);
  });

  it("forItem reads through the item index, not a table scan", async () => {
    const db = testDb();
    // The query forItem really runs, taken from the call.
    const seen: string[] = [];
    const spy = { ...db, prepare: (sql: string) => (seen.push(sql), db.prepare(sql)) } as unknown as D1Database;
    await runs.forItem(spy, "hifi-phil", "forms-test", 412);
    const plan = db.queryPlan(seen[0]!, "hifi-phil", "forms-test", 412).join("\n");
    expect(plan).toMatch(/USING (COVERING )?INDEX idx_runs_item/);
    expect(plan).not.toMatch(/SCAN runs/);
  });
});
