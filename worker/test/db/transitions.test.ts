import { describe, expect, it } from "vitest";
import * as transitions from "../../src/db/transitions";
import type { TransitionRow } from "../../src/coordinate";
import { testDb } from "./sqlite-d1";
import { LABELS } from "@orchestrator/graph/constants/labels";

const row = (o: Partial<TransitionRow> = {}): TransitionRow => ({
  deliveryId: "d-1",
  owner: "hifi-phil",
  repo: "umbraco-mcp-ops",
  issueNumber: 412,
  fromState: "none",
  event: "labelled_ai_ready",
  toEffect: `{"kind":"label","value":"${LABELS.AI_READY}"}`,
  run: "issue-build-loop",
  droppedReason: null,
  mode: "enforce",
  actor: "hifi-phil",
  ...o,
});

describe("db/transitions — the log, against real SQLite", () => {
  it("writes a row and reads it back with every column, the actor included", async () => {
    const db = testDb();
    await transitions.insert(db, row());
    const [r] = await transitions.forIssue(db, "hifi-phil", "umbraco-mcp-ops", 412);
    expect(r).toMatchObject({
      delivery_id: "d-1",
      from_state: "none",
      event: "labelled_ai_ready",
      to_effect: `{"kind":"label","value":"${LABELS.AI_READY}"}`,
      run: "issue-build-loop",
      dropped_reason: null,
      mode: "enforce",
      actor: "hifi-phil",
    });
    expect(r!.created_at).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  });

  it("one issue's rows, oldest or newest first, matching owner and repo case-insensitively, at most `limit`", async () => {
    const db = testDb();
    await transitions.insert(db, row({ event: "a" }));
    await transitions.insert(db, row({ owner: "Hifi-Phil", event: "b" }));
    await transitions.insert(db, row({ event: "c", issueNumber: 413 }));
    await transitions.insert(db, row({ event: "d", repo: "other" }));
    expect((await transitions.forIssue(db, "HIFI-PHIL", "umbraco-mcp-ops", 412)).map((r) => r.event)).toEqual(["a", "b"]);
    expect((await transitions.forIssue(db, "hifi-phil", "umbraco-mcp-ops", 412, { newestFirst: true })).map((r) => r.event)).toEqual(["b", "a"]);
    expect(await transitions.forIssue(db, "hifi-phil", "umbraco-mcp-ops", 412, { limit: 1 })).toHaveLength(1);
  });

  it("lastActivityAt: the newest row, leaving out a shadow sweep's reconcile row; null with none", async () => {
    const db = testDb();
    expect(await transitions.lastActivityAt(db, "hifi-phil", "umbraco-mcp-ops", 412)).toBeNull();
    db.exec(`INSERT INTO transitions (owner, repo, issue_number, from_state, event, mode, created_at) VALUES
      ('hifi-phil', 'umbraco-mcp-ops', 412, 'none', 'labelled_ai_ready', 'enforce', '2026-10-03 10:00:00'),
      ('hifi-phil', 'umbraco-mcp-ops', 412, '${LABELS.AI_READY}', 'reconcile_refire', 'shadow', '2026-10-03 12:00:00'),
      ('hifi-phil', 'umbraco-mcp-ops', 413, 'none', 'labelled_ai_ready', 'enforce', '2026-10-03 13:00:00')`);
    expect(await transitions.lastActivityAt(db, "Hifi-Phil", "umbraco-mcp-ops", 412)).toBe("2026-10-03 10:00:00");
    db.exec(`INSERT INTO transitions (owner, repo, issue_number, from_state, event, mode, created_at) VALUES
      ('hifi-phil', 'umbraco-mcp-ops', 412, '${LABELS.AI_READY}', 'reconcile_refire', 'enforce', '2026-10-03 14:00:00')`);
    expect(await transitions.lastActivityAt(db, "hifi-phil", "umbraco-mcp-ops", 412)).toBe("2026-10-03 14:00:00");
  });

  it("a repo's own rows are issue 0's, newest first", async () => {
    const db = testDb();
    await transitions.insert(db, row({ issueNumber: 0, event: "control_changed", toEffect: '{"control":"sweep","enabled":false}' }));
    await transitions.insert(db, row({ issueNumber: 0, event: "control_changed", toEffect: '{"control":"sweep","enabled":true}' }));
    await transitions.insert(db, row());
    const rows = await transitions.forRepo(db, "hifi-phil", "umbraco-mcp-ops");
    expect(rows.map((r) => r.to_effect)).toEqual(['{"control":"sweep","enabled":true}', '{"control":"sweep","enabled":false}']);
  });

  it("reads go through an issue index, never a scan of the whole log", () => {
    const db = testDb();
    const perIssue = db.queryPlan(
      "SELECT MAX(created_at) FROM transitions WHERE owner = ? AND repo = ? AND issue_number = ? AND NOT (event = 'reconcile_refire' AND mode = 'shadow')",
      "o", "r", 1,
    );
    // Without table statistics SQLite may pick either issue index for this one
    // (idx_transitions_issue_number, migration 0003, is now redundant); both are a SEARCH.
    expect(perIssue.join(" ")).toMatch(/SEARCH transitions USING INDEX idx_transitions_issue/);
    const log = db.queryPlan("SELECT * FROM transitions WHERE owner = ? AND repo = ? AND issue_number = ? ORDER BY id DESC LIMIT ?", "o", "r", 1, 300);
    expect(log.join(" ")).toMatch(/SEARCH transitions USING (COVERING )?INDEX idx_transitions_issue \(owner=\? AND repo=\? AND issue_number=\?\)/);
    expect(log.join(" ")).not.toMatch(/TEMP B-TREE/);
  });
});

describe("db/transitions — owner and repo are stored lowercased", () => {
  const MIXED = { owner: "Hifi-Phil", repo: "Umbraco-MCP-Ops" };

  it("a write with a mixed-case owner and repo stores them lowercase", async () => {
    const db = testDb();
    await transitions.insert(db, row(MIXED));
    const { results } = await db.prepare("SELECT owner, repo FROM transitions").all<{ owner: string; repo: string }>();
    expect(results).toEqual([{ owner: "hifi-phil", repo: "umbraco-mcp-ops" }]);
  });

  it("every reader finds a mixed-case write, whichever spelling it asks with", async () => {
    const db = testDb();
    await transitions.insert(db, row({ ...MIXED, event: "build_succeeded" }));
    await transitions.insert(db, row({ ...MIXED, issueNumber: 0, event: "control_changed" }));
    for (const [owner, repo] of [MIXED, { owner: "hifi-phil", repo: "umbraco-mcp-ops" }, { owner: "HIFI-PHIL", repo: "UMBRACO-MCP-OPS" }].map((m) => [m.owner, m.repo] as const)) {
      expect((await transitions.forIssue(db, owner, repo, 412)).map((r) => r.event)).toEqual(["build_succeeded"]);
      expect((await transitions.forRepo(db, owner, repo)).map((r) => r.event)).toEqual(["control_changed"]);
      expect(await transitions.lastActivityAt(db, owner, repo, 412)).not.toBeNull();
      expect(await transitions.builtByLoop(db, owner, repo, [412])).toEqual([412]);
    }
  });
});

describe("migration 0012 — lowercases the transitions already stored", () => {
  it("a seeded mixed-case row is found by a plain read afterwards; lowercase and `_` rows are untouched", async () => {
    const db = testDb({ upTo: "0012" });
    db.exec(`INSERT INTO transitions (owner, repo, issue_number, from_state, event, mode, created_at) VALUES
      ('Hifi-Phil', 'Umbraco-MCP-Ops', 412, 'none', 'a', 'enforce', '2026-10-03 09:00:00'),
      ('hifi-phil', 'umbraco-mcp-ops', 412, 'none', 'b', 'enforce', '2026-10-03 10:00:00'),
      ('_scheduler', '_', 0, '-', 'sweep', 'shadow', '2026-10-03 11:00:00')`);
    const plain = "SELECT event FROM transitions WHERE owner = ? AND repo = ? AND issue_number = ? ORDER BY id";
    expect((await db.prepare(plain).bind("hifi-phil", "umbraco-mcp-ops", 412).all<{ event: string }>()).results.map((r) => r.event)).toEqual(["b"]);
    (db as unknown as { migrateRest(): void }).migrateRest();
    expect((await db.prepare(plain).bind("hifi-phil", "umbraco-mcp-ops", 412).all<{ event: string }>()).results.map((r) => r.event)).toEqual(["a", "b"]);
    const { results } = await db.prepare("SELECT owner, repo FROM transitions ORDER BY id").all();
    expect(results).toEqual([
      { owner: "hifi-phil", repo: "umbraco-mcp-ops" },
      { owner: "hifi-phil", repo: "umbraco-mcp-ops" },
      { owner: "_scheduler", repo: "_" },
    ]);
  });
});

describe("db/transitions.builtByLoop — the issues an orchestrated build finished", () => {
  it("only those with a logged build_succeeded, in that repo, any spelling of it", async () => {
    const db = testDb();
    const row = (issueNumber: number, event: string, repo = "umbraco-mcp-ops") =>
      transitions.insert(db, {
        deliveryId: null, owner: "Hifi-Phil", repo, issueNumber, fromState: "none", event,
        toEffect: null, run: null, droppedReason: null, mode: "enforce", actor: null,
      });
    await row(12, "labelled_ai_ready");
    await row(12, "build_succeeded");
    await row(13, "build_blocked");
    await row(14, "build_succeeded", "other-repo");
    expect(await transitions.builtByLoop(db, "hifi-phil", "Umbraco-MCP-Ops", [12, 13, 14])).toEqual([12]);
    expect(await transitions.builtByLoop(db, "hifi-phil", "umbraco-mcp-ops", [])).toEqual([]);
  });

  it("reads through an issue index, not a scan", () => {
    const db = testDb();
    const plan = db.queryPlan(
      `SELECT DISTINCT issue_number FROM transitions WHERE issue_number IN (?, ?) AND owner = ? AND repo = ? AND event = 'build_succeeded'`,
      12, 13, "o", "r",
    );
    expect(plan.join(" ")).toMatch(/USING INDEX idx_transitions_issue \(owner=\? AND repo=\? AND issue_number=\?\)/);
  });

  it("selfMerges: applied, enforced merge_triage_allowed rows since the window opened, oldest first, through the created_at index", async () => {
    const db = testDb();
    db.exec(`INSERT INTO transitions (owner, repo, issue_number, from_state, event, mode, dropped_reason, created_at) VALUES
      ('hifi-phil', 'umbraco-mcp-ops', 1, '${LABELS.AI_MERGE_TRIAGING}', 'merge_triage_allowed', 'enforce', NULL, '2026-12-26 06:00:00'),
      ('hifi-phil', 'umbraco-mcp-ops', 2, '${LABELS.AI_MERGE_TRIAGING}', 'merge_triage_allowed', 'enforce', NULL, '2026-12-26 09:00:00'),
      ('hifi-phil', 'umbraco-mcp-ops', 3, '${LABELS.AI_MERGE_TRIAGING}', 'merge_triage_allowed', 'shadow', NULL, '2026-12-26 10:00:00'),
      ('hifi-phil', 'umbraco-mcp-ops', 4, '${LABELS.AI_MERGE_TRIAGING}', 'merge_triage_allowed', 'enforce', 'no rule', '2026-12-26 11:00:00'),
      ('hifi-phil', 'umbraco-mcp-ops', 5, '${LABELS.AI_MERGE_TRIAGING}', 'merge_triage_held', 'enforce', NULL, '2026-12-26 12:00:00'),
      ('hifi-phil', 'forms', 6, '${LABELS.AI_MERGE_TRIAGING}', 'merge_triage_allowed', 'enforce', NULL, '2026-12-26 08:00:00')`);
    expect(await transitions.selfMerges(db, "2026-12-26 07:00:00")).toEqual([
      { owner: "hifi-phil", repo: "forms", issueNumber: 6 },
      { owner: "hifi-phil", repo: "umbraco-mcp-ops", issueNumber: 2 },
    ]);
    const plan = db.queryPlan(
      "SELECT owner, repo, issue_number FROM transitions WHERE created_at >= ? AND event = 'merge_triage_allowed' AND mode = 'enforce' AND dropped_reason IS NULL ORDER BY created_at",
      "2026-12-26 07:00:00",
    );
    expect(plan.join(" ")).toMatch(/USING INDEX idx_transitions_created_at/);
  });
});
