// Every path that fires a routine writes the run's session to `runs`, through the
// coordinator's one fireRoutine dependency (agent-world.ts: real coordinators over
// real SQLite; the routines API answers the documented body, session_1, session_2…).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentControl } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import * as runs from "../../src/db/runs";
import { ID, OWNER, REPO, world } from "./agent-world";

const ITEM = 412;
const OVERRIDES = JSON.stringify({ [`${OWNER}/${REPO}`]: { mode: "enforce", minutes: 60, retry: true } });

const labeled = (label: string, deliveryId = "d-1") => ({
  deliveryId,
  owner: OWNER,
  repo: REPO,
  issueNumber: ITEM,
  payload: { action: "issues.labeled", label: { name: label }, sender: { login: "phil", type: "User" } },
});
const send = (w: ReturnType<typeof world>, body: object) => w.item(ITEM).it.fetch(new Request("https://issue-coordinator/", { method: "POST", body: JSON.stringify(body) }));
const recorded = async (w: ReturnType<typeof world>, item = ITEM) => (await runs.forItem(w.DB, OWNER, REPO, item)).map((r) => [r.routine, r.session_id, r.session_url]);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a run's session is recorded, whichever path fired it", () => {
  it("a first fire", async () => {
    const w = world([{ number: ITEM, labels: [LABELS.AI_READY] }]);
    await send(w, labeled(LABELS.AI_READY));
    expect(w.fires).toHaveLength(1);
    expect(await recorded(w)).toEqual([[ROUTINES.ISSUE_BUILD_LOOP, "session_1", "https://claude.ai/code/session_1"]]);
  });

  it("a watchdog retry: both runs are kept, with their own sessions", async () => {
    const w = world([{ number: ITEM, labels: [LABELS.AI_READY] }], { WATCHDOG_OVERRIDES_JSON: OVERRIDES });
    await send(w, labeled(LABELS.AI_READY));
    const store = w.item(ITEM).store;
    store.set("pendingFire", { ...(store.get("pendingFire") as object), dueAt: 0 }); // the first run reported no step
    await w.item(ITEM).it.alarm();
    expect(w.fires).toHaveLength(2);
    expect(await recorded(w)).toEqual([
      [ROUTINES.ISSUE_BUILD_LOOP, "session_1", "https://claude.ai/code/session_1"],
      [ROUTINES.ISSUE_BUILD_LOOP, "session_2", "https://claude.ai/code/session_2"],
    ]);
  });

  it("a deferred fire, sent at its alarm (the rate-limited attempt records nothing)", async () => {
    const w = world([{ number: ITEM, labels: [LABELS.AI_READY] }]);
    w.fireStatus = 429;
    await send(w, labeled(LABELS.AI_READY));
    expect(await recorded(w)).toEqual([]);
    w.fireStatus = 200;
    const store = w.item(ITEM).store;
    store.set("pendingFire", { ...(store.get("pendingFire") as object), dueAt: 0, deferUntil: 0 });
    await w.item(ITEM).it.alarm();
    expect(w.fires).toHaveLength(1);
    expect(await recorded(w)).toEqual([[ROUTINES.ISSUE_BUILD_LOOP, "session_1", "https://claude.ai/code/session_1"]]);
  });

  it("an unwatched fire (a discussion)", async () => {
    const w = world([{ number: ITEM, labels: [LABELS.AI_DISCUSSING] }]);
    await send(w, labeled(LABELS.AI_DISCUSSING));
    expect(w.fires).toHaveLength(1);
    expect(w.item(ITEM).store.get("pendingFire"), "unwatched: nothing pending").toBeUndefined();
    expect(await recorded(w)).toEqual([[ROUTINES.ISSUE_DISCUSS_LOOP, "session_1", "https://claude.ai/code/session_1"]]);
  });

  it("a specialist agent's raise run, under item 0", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-28T05:10:00Z")); // 06:10 in Copenhagen
    try {
      const w = world([]);
      await w.control(agentControl(ID), true);
      await w.scheduler.alarm();
      expect(w.fires).toHaveLength(1);
      expect(await recorded(w, 0)).toEqual([[ROUTINES.AGENT, "session_1", "https://claude.ai/code/session_1"]]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a run row that can't be written", () => {
  it("is logged naming the item, and neither fails the fire nor the transition", async () => {
    const w = world([{ number: ITEM, labels: [LABELS.AI_READY] }]);
    w.DB.exec("DROP TABLE runs");
    const res = await send(w, labeled(LABELS.AI_READY));
    expect(res.status).toBe(200);
    expect(w.fires, "fired once, not again").toHaveLength(1);
    expect(w.item(ITEM).store.get("pendingFire"), "the run is watched").toMatchObject({ run: ROUTINES.ISSUE_BUILD_LOOP });
    expect((await w.log(ITEM)).map((r) => r.event)).toEqual(["labelled_ai_ready"]);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/run write failed for hifi-phil\/Forms-Test#412 \(issue-build-loop\)/), expect.stringContaining("runs"));
  });
});
