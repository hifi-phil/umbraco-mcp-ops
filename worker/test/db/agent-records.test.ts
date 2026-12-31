// What the dashboard reads per agent: the Scheduler's /agent-records and the
// issue coordinator's /agent-record, run for real (agent-world.ts) rather than
// stubbed, so a wrong storage key or a lost error shows up here.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../src/coordinate";
import { home, ID, OWNER, REPO, world } from "./agent-world";

const HOME = 5;
const record: AgentRecord = { date: "2026-12-29", raises: 1, openIssues: [41], homeIssue: HOME, lastOutcome: { outcome: "agent_noop", reason: "nothing to do", at: "2026-12-29T06:00:00.000Z" } };
type World = ReturnType<typeof world>;

const records = async (w: World, body: object) => {
  const res = await w.scheduler.fetch(new Request("https://scheduler/agent-records", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, json: res.ok ? ((await res.json()) as { records: Record<string, unknown> }) : null };
};
const homeKey = `agentHome:${OWNER}/${REPO}:${ID}`.toLowerCase();

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Scheduler /agent-records", () => {
  it("returns the home issue and the record the coordinator holds", async () => {
    const w = world([home()]);
    w.store.set(homeKey, HOME);
    w.agent().store.set(`agentRecord:${ID}`, record);
    expect((await records(w, { owner: OWNER, repo: REPO, ids: [ID] })).json).toEqual({ records: { [ID]: { home: HOME, record, held: 0 } } });
  });

  it("an agent with no home issue still shows its record and held triggers from its own DO", async () => {
    const w = world([home()]);
    w.agent().store.set(`agentRecord:${ID}`, { ...record, homeIssue: null });
    w.agent().store.set(`agentHeld:${ID}`, [{ pr: 9 }, { pr: 10 }]);
    expect((await records(w, { owner: OWNER, repo: REPO, ids: [ID] })).json).toEqual({ records: { [ID]: { home: null, record: { ...record, homeIssue: null }, held: 2 } } });
  });

  it("an agent that never ran: null home and record, nothing held", async () => {
    const w = world([home()]);
    expect((await records(w, { owner: OWNER, repo: REPO, ids: [ID] })).json).toEqual({ records: { [ID]: { home: null, record: null, held: 0 } } });
  });

  it("a home issue with no record yet: the home and a null record", async () => {
    const w = world([home()]);
    w.store.set(homeKey, HOME);
    expect((await records(w, { owner: OWNER, repo: REPO, ids: [ID] })).json).toEqual({ records: { [ID]: { home: HOME, record: null, held: 0 } } });
  });

  it("a failing coordinator is `unavailable` and keeps the home issue, not 'no home issue'", async () => {
    const w = world([home()], {
      ISSUE_COORDINATOR: { idFromName: (n: string) => n, get: () => ({ fetch: async () => { throw new Error("DO down"); } }) } as unknown as DurableObjectNamespace,
    });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    w.store.set(homeKey, HOME);
    expect((await records(w, { owner: OWNER, repo: REPO, ids: [ID] })).json).toEqual({ records: { [ID]: { home: HOME, record: null, unavailable: true } } });
    expect(err).toHaveBeenCalledTimes(1);
  });

  it("a coordinator answering non-ok is `unavailable` too", async () => {
    const w = world([home()], {
      ISSUE_COORDINATOR: { idFromName: (n: string) => n, get: () => ({ fetch: async () => new Response("no", { status: 500 }) }) } as unknown as DurableObjectNamespace,
    });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    w.store.set(homeKey, HOME);
    expect((await records(w, { owner: OWNER, repo: REPO, ids: [ID] })).json).toEqual({ records: { [ID]: { home: HOME, record: null, unavailable: true } } });
    expect(err).toHaveBeenCalledTimes(1);
  });

  it("refuses a body without owner, repo or an ids list", async () => {
    const w = world([home()]);
    expect((await records(w, { repo: REPO, ids: [ID] })).status).toBe(400);
    expect((await records(w, { owner: OWNER, ids: [ID] })).status).toBe(400);
    expect((await records(w, { owner: OWNER, repo: REPO, ids: ID })).status).toBe(400);
  });
});

describe("coordinator /agent-record", () => {
  const ask = (w: World, body: object) => w.item(HOME).it.fetch(new Request("https://issue-coordinator/agent-record", { method: "POST", body: JSON.stringify(body) }));

  it("reads the agent's record by agent id, null for another agent", async () => {
    const w = world([home()]);
    w.item(HOME).store.set(`agentRecord:${ID}`, record);
    expect(await (await ask(w, { agent: ID })).json()).toEqual({ record, held: 0 });
    expect(await (await ask(w, { agent: "other" })).json()).toEqual({ record: null, held: 0 });
  });

  it("400 without an agent", async () => {
    const w = world([home()]);
    expect((await ask(w, {})).status).toBe(400);
    expect((await ask(w, { agent: "" })).status).toBe(400);
  });
});
