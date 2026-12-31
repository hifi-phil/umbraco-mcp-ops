// What the dashboard reads per agent: the Scheduler's /agent-records and the
// issue coordinator's /agent-record, run for real (agent-world.ts) rather than
// stubbed, so a wrong storage key or a lost error shows up here.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../src/coordinate";
import { ID, OWNER, REPO, world } from "./agent-world";

const record: AgentRecord = { date: "2026-12-29", raises: 1, openIssues: [41], lastOutcome: { outcome: "agent_noop", reason: "nothing to do", at: "2026-12-29T06:00:00.000Z" } };
type World = ReturnType<typeof world>;

const records = async (w: World, body: object) => {
  const res = await w.scheduler.fetch(new Request("https://scheduler/agent-records", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, json: res.ok ? ((await res.json()) as { records: Record<string, unknown> }) : null };
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Scheduler /agent-records", () => {
  it("returns the record the coordinator holds", async () => {
    const w = world([]);
    w.agent().store.set(`agentRecord:${ID}`, record);
    expect((await records(w, { owner: OWNER, repo: REPO, ids: [ID] })).json).toEqual({ records: { [ID]: { record, held: 0 } } });
  });

  it("and its held triggers", async () => {
    const w = world([]);
    w.agent().store.set(`agentRecord:${ID}`, record);
    w.agent().store.set(`agentHeld:${ID}`, [{ pr: 9 }, { pr: 10 }]);
    expect((await records(w, { owner: OWNER, repo: REPO, ids: [ID] })).json).toEqual({ records: { [ID]: { record, held: 2 } } });
  });

  it("an agent that never ran: a null record, nothing held", async () => {
    const w = world([]);
    expect((await records(w, { owner: OWNER, repo: REPO, ids: [ID] })).json).toEqual({ records: { [ID]: { record: null, held: 0 } } });
  });


  it("a failing coordinator is `unavailable`, not 'never ran'", async () => {
    const w = world([], {
      ISSUE_COORDINATOR: { idFromName: (n: string) => n, get: () => ({ fetch: async () => { throw new Error("DO down"); } }) } as unknown as DurableObjectNamespace,
    });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await records(w, { owner: OWNER, repo: REPO, ids: [ID] })).json).toEqual({ records: { [ID]: { record: null, unavailable: true } } });
    expect(err).toHaveBeenCalledTimes(1);
  });

  it("a coordinator answering non-ok is `unavailable` too", async () => {
    const w = world([], {
      ISSUE_COORDINATOR: { idFromName: (n: string) => n, get: () => ({ fetch: async () => new Response("no", { status: 500 }) }) } as unknown as DurableObjectNamespace,
    });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await records(w, { owner: OWNER, repo: REPO, ids: [ID] })).json).toEqual({ records: { [ID]: { record: null, unavailable: true } } });
    expect(err).toHaveBeenCalledTimes(1);
  });

  it("refuses a body without owner, repo or an ids list", async () => {
    const w = world([]);
    expect((await records(w, { repo: REPO, ids: [ID] })).status).toBe(400);
    expect((await records(w, { owner: OWNER, ids: [ID] })).status).toBe(400);
    expect((await records(w, { owner: OWNER, repo: REPO, ids: ID })).status).toBe(400);
  });
});

describe("coordinator /agent-record", () => {
  const ask = (w: World, body: object) => w.agent().it.fetch(new Request("https://issue-coordinator/agent-record", { method: "POST", body: JSON.stringify(body) }));

  it("reads the agent's record by agent id, null for another agent", async () => {
    const w = world([]);
    w.agent().store.set(`agentRecord:${ID}`, record);
    expect(await (await ask(w, { agent: ID })).json()).toEqual({ record, held: 0 });
    expect(await (await ask(w, { agent: "other" })).json()).toEqual({ record: null, held: 0 });
  });

  it("400 without an agent", async () => {
    const w = world([]);
    expect((await ask(w, {})).status).toBe(400);
    expect((await ask(w, { agent: "" })).status).toBe(400);
  });
});
