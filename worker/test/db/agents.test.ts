// The specialist agents' daily fire, end to end inside the Worker
// (agent-world.ts). See 23-specialist-agents.md.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentControl, homeMarker } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { setControl } from "../../src/controls";
import { TRIGGER_LABELS } from "../../src/coordinate";
import { home, ID, OWNER, REPO, world } from "./agent-world";

const FIRED = `route=${ROUTINES.AGENT} agent=${ID} repo=${OWNER}/${REPO}`;
const at = (iso: string) => vi.setSystemTime(new Date(iso));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at("2026-12-28T05:10:00Z"); // 06:10 in Copenhagen
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the agents.json", () => {
  const OPS = "/repos/hifi-phil/umbraco-mcp-ops/contents/plugins/specialist-agents/agents.json?ref=main";

  it("is read from the ops repo's main, and cached for an hour", async () => {
    const w = world([home()]);
    await w.turn(true);
    await w.scheduler.alarm();
    await w.scheduler.alarm();
    expect(w.agentsReads).toEqual([OPS]);
    at("2026-12-28T06:11:00Z");
    await w.scheduler.alarm();
    expect(w.agentsReads, "an hour on: read again").toEqual([OPS, OPS]);
  });

  it("AGENTS_CONFIG_REPO moves where it is read", async () => {
    const w = world([home()], { AGENTS_CONFIG_REPO: "someone/else" });
    await w.scheduler.alarm();
    expect(w.agentsReads[0]).toContain("/repos/someone/else/contents/");
  });

  it("an edit goes live within the hour: a new agent fires once it is switched on", async () => {
    const w = world([home(), home({ number: 6, body: homeMarker("second-one") })]);
    await w.turn(true);
    await setControl(w.DB, OWNER, REPO, agentControl("second-one"), true, "octo");
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
    w.agentsJson = JSON.stringify([{ id: ID, schedule: 6 }, { id: "second-one", schedule: 6 }]);
    at("2026-12-28T06:30:00Z");
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED, `route=${ROUTINES.AGENT} agent=second-one repo=${OWNER}/${REPO}`]);
  });

  it("a missing file means no agents", async () => {
    const w = world([home()]);
    w.agentsJson = null;
    await w.turn(true);
    expect(await w.scheduler.agents()).toEqual({ fired: [], skipped: [], errors: [] });
    expect(w.listed).not.toContain(LABELS.AI_AGENT);
  });

  it("a missing file is logged, naming repo, path and ref", async () => {
    const w = world([home()]);
    w.agentsJson = null;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await w.scheduler.agents();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("plugins/specialist-agents/agents.json@main not found"));
    warn.mockRestore();
  });

  it.each([
    ["a directory", { type: "dir" }],
    ["encoding none", { type: "file", encoding: "none", content: "" }],
  ])("%s instead of the file is an error, not no agents", async (_n, reply) => {
    const w = world([home()]);
    w.agentsReply = reply;
    await w.turn(true);
    const res = await w.scheduler.agents();
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]).toMatch(/not a readable file/);
    expect(w.fires).toEqual([]);
  });

  it("a corrupt file keeps the last good copy", async () => {
    const w = world([home()]);
    await w.turn(true);
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
    w.agentsJson = '[{"id": "x",}';
    w.agent().store.delete("pendingFire"); // the first run ended (its outcome, or the watchdog)
    at("2026-12-29T09:00:00Z");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await w.scheduler.alarm();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("not re-read, using the cached copy"), expect.stringContaining("not valid JSON"));
    err.mockRestore();
    expect(w.fires, "the cached agent still runs").toHaveLength(2);
  });

  it("an invalid entry is skipped and logged, the others still run", async () => {
    const w = world([home()]);
    w.agentsJson = JSON.stringify([{ id: "BAD ID" }, { id: ID, schedule: 6 }]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await w.turn(true);
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
    expect(err).toHaveBeenCalledWith("agents.json:", "agent BAD ID: id must be kebab-case");
    err.mockRestore();
  });

  it("can't be read: an error and no fire the first time; later the stale copy is used", async () => {
    const w = world([home()]);
    await w.turn(true);
    w.agentsStatus = 500;
    const first = await w.scheduler.agents();
    expect(first.errors).toHaveLength(1);
    expect(w.fires).toEqual([]);
    w.agentsStatus = 200;
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
    w.agentsStatus = 500;
    w.agent().store.delete("pendingFire"); // the first run ended
    at("2026-12-29T09:00:00Z");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await w.scheduler.alarm();
    err.mockRestore();
    expect(w.fires, "the cached agent still runs").toHaveLength(2);
  });

  it("the Scheduler lists its agents for the dashboard's switches", async () => {
    const w = world([]);
    const res = await w.scheduler.fetch(new Request("https://scheduler/agents"));
    expect(await res.json()).toMatchObject({ agents: [{ id: ID, schedule: 6 }] });
  });
});

describe("the daily fire", () => {
  it("off (the default, or switched back off): nothing fires, and GitHub isn't asked about home issues", async () => {
    const w = world([home()]);
    await w.scheduler.alarm();
    await w.turn(true);
    await w.turn(false);
    await w.scheduler.alarm();
    expect(w.fires).toEqual([]);
    expect(w.listed).not.toContain(LABELS.AI_AGENT);
  });

  it("on: the first alarm after the hour fires the agent's route on its home issue, once that Copenhagen date, then again the next", async () => {
    const w = world([home()]);
    await w.turn(true);
    at("2026-12-28T04:50:00Z");
    await w.scheduler.alarm();
    expect(w.fires, "05:50: too early").toEqual([]);
    at("2026-12-28T05:05:00Z");
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
    expect(await w.log(5)).toMatchObject([
      { event: "agent_scheduled", from_state: LABELS.AI_AGENT, run: ROUTINES.AGENT, actor: "scheduler", dropped_reason: null, mode: "enforce" },
    ]);
    expect(w.agent().store.get("pendingFire"), "watched").toMatchObject({ run: ROUTINES.AGENT });
    w.agent().store.delete("pendingFire"); // the run ended (its outcome, or the watchdog)
    at("2026-12-28T22:50:00Z");
    await w.scheduler.alarm();
    at("2026-12-28T23:30:00Z"); // the 29th in Copenhagen, before the hour
    await w.scheduler.alarm();
    expect(w.fires).toHaveLength(1);
    at("2026-12-29T05:05:00Z");
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED, FIRED]);
    expect(w.labelWrites, "the home issue's labels never move").toEqual([]);
  });

  it("switched on after the hour: fires the same day", async () => {
    const w = world([home()]);
    at("2026-12-28T15:00:00Z");
    await w.turn(true);
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
  });

  it("the pass died before recording the run: the next alarm's fire is a duplicate, not a second run", async () => {
    const w = world([home()]);
    await w.turn(true);
    await w.scheduler.alarm();
    w.store.clear();
    await w.scheduler.alarm();
    expect(w.fires).toHaveLength(1);
    await w.scheduler.alarm();
    expect([...w.store.values()], "recorded this time").toContain("2026-12-28");
  });

  it("the labels moved between the check and the issue's own read: nothing fired, so the next alarm fires it, not 'deduped'", async () => {
    const w = world([home()]);
    await w.turn(true);
    w.coordinatorSees = [LABELS.AI_BLOCKED];
    const first = await w.scheduler.agents();
    expect(first.errors).toHaveLength(1);
    expect(first.fired).toEqual([]);
    expect(w.fires).toEqual([]);
    w.coordinatorSees = null;
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
    expect([...w.store.values()]).toContain("2026-12-28");
  });

  it("force (e2e) ignores the hour and today's run, nothing else, and only on the sweep that asks for it", async () => {
    const w = world([home()]);
    at("2026-12-28T01:00:00Z");
    const sweep = async (body: object) =>
      (await (await w.scheduler.fetch(new Request("https://s/sweep", { method: "POST", body: JSON.stringify({ repos: [`${OWNER}/${REPO}`], ...body }) }))).json()) as { agents?: unknown };
    expect((await sweep({ forceAgents: true })).agents, "switched off").toEqual({ fired: [], skipped: [], errors: [] });
    await w.turn(true);
    expect((await sweep({})).agents).toBeUndefined();
    expect(w.fires).toEqual([]);
    expect((await sweep({ forceAgents: true })).agents).toMatchObject({ fired: [`${OWNER}/${REPO}#5 ${ID}`] });
    expect(w.fires).toEqual([FIRED]);
    at("2026-12-28T01:01:00Z");
    expect((await sweep({ forceAgents: true })).agents, "its run is still out").toMatchObject({ fired: [], skipped: [expect.stringContaining("already out")] });
    w.agent().store.delete("pendingFire"); // the run ended
    at("2026-12-28T01:05:00Z");
    await sweep({ forceAgents: true });
    expect(w.fires, "again the same day, not a duplicate of the first").toEqual([FIRED, FIRED]);
  });
});

describe("skips", () => {
  const skips = async (w: ReturnType<typeof world>) => (await w.log(0)).map((r) => [r.event, r.dropped_reason]);

  it("no home issue: the Worker makes one, with its label on, and fires it at once; only once", async () => {
    const elsewhere = [home({ body: "no marker" }), home({ number: 6, pull_request: {} })];
    const w = world(elsewhere);
    await w.scheduler.alarm();
    expect(w.created, "switched off: none").toEqual([]);
    await w.turn(true);
    await w.scheduler.alarm();
    await w.scheduler.alarm();
    w.agent().store.delete("pendingFire"); // the run ended
    at("2026-12-29T05:05:00Z");
    await w.scheduler.alarm();
    expect(w.created).toEqual([{ number: 100, title: `Specialist agent: ${ID}`, body: expect.stringContaining(homeMarker(ID)), labels: [LABELS.AI_AGENT] }]);
    expect(w.fires).toEqual(Array(2).fill(FIRED));
    expect((await w.log(0)).map((r) => [r.event, r.actor, r.to_effect])).toEqual([["agent_home_created", "scheduler", JSON.stringify({ agent: ID, issue: 100 })]]);
  });

  it.each([
    ["closed", { state: "closed" as const }, "home issue closed"],
    ["stripped of its label", { labels: [] }, "home issue #100 has lost its label or marker"],
    ["stripped of its marker", { body: "" }, "home issue #100 has lost its label or marker"],
  ])("the home issue it made was %s: skipped, never made again", async (_n, change, reason) => {
    const w = world([]);
    await w.turn(true);
    await w.scheduler.alarm();
    Object.assign(w.items[0]!, change);
    at("2026-12-29T05:05:00Z");
    await w.scheduler.alarm();
    await w.scheduler.alarm();
    expect(w.created).toHaveLength(1);
    expect(w.fires).toHaveLength(1);
    expect((await skips(w)).slice(1)).toEqual([["agent_skipped", reason]]);
  });

  it("the home issue it made was deleted: a new one", async () => {
    const w = world([]);
    await w.turn(true);
    await w.scheduler.alarm();
    w.items.length = 0;
    at("2026-12-29T05:05:00Z");
    await w.scheduler.alarm();
    expect(w.created).toHaveLength(2);
  });

  it("in shadow no home issue is made", async () => {
    const w = world([], { MODE: "shadow" });
    await w.turn(true);
    await w.scheduler.alarm();
    expect(w.created).toEqual([]);
    expect(await skips(w)).toEqual([["agent_skipped", "no home issue"]]);
  });

  it("home issue closed: logged and skipped; an open one beside it is used", async () => {
    const w = world([home({ number: 4, state: "closed" })]);
    await w.turn(true);
    await w.scheduler.alarm();
    expect(w.fires).toEqual([]);
    expect(await skips(w)).toEqual([["agent_skipped", "home issue closed"]]);
    w.items.push(home());
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
  });

  it("two builds in flight: waits for one to finish", async () => {
    const w = world([home(), { number: 8, labels: [LABELS.AI_READY] }, { number: 9, labels: [LABELS.AI_REVIEWING] }]);
    for (const n of [8, 9]) w.item(n).store.set("pendingFire", { run: "x", dueAt: Date.now() + 60_000 });
    await w.turn(true);
    await w.scheduler.alarm();
    expect(w.fires).toEqual([]);
    expect(await skips(w)).toEqual([["agent_skipped", "2 or more builds in flight"]]);
    w.items.pop();
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
  });

  it("another item's fire is waiting out a rate limit (a discussion's too): waits until it's gone", async () => {
    const w = world([home(), { number: 8, labels: [LABELS.AI_DISCUSSING] }]);
    w.item(8).store.set("pendingFire", { run: ROUTINES.ISSUE_DISCUSS_LOOP, deferUntil: Date.now() + 60_000, unwatched: true });
    await w.turn(true);
    await w.scheduler.alarm();
    expect(w.fires).toEqual([]);
    expect(await skips(w)).toEqual([["agent_skipped", "a rate-limited fire is still waiting"]]);
    w.item(8).store.delete("pendingFire");
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
  });

  it("a home issue that also carries a loop's label is left to that", async () => {
    const w = world([home({ labels: [LABELS.AI_AGENT, LABELS.AI_BLOCKED] })]);
    await w.turn(true);
    await w.scheduler.alarm();
    expect(w.fires).toEqual([]);
    expect(await skips(w)).toEqual([["agent_skipped", "home issue #5 carries another loop label"]]);
  });

  it("GitHub can't be read: no fire, not counted as today's, tried again next alarm", async () => {
    const w = world([home()]);
    await w.turn(true);
    w.listStatus = 404;
    expect((await w.scheduler.agents()).errors).toHaveLength(1);
    w.listStatus = 200;
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
  });
});

describe("a rate-limited (429) agent fire", () => {
  it("isn't deferred or commented on; the same day's next alarm fires it", async () => {
    const w = world([home()]);
    await w.turn(true);
    w.fireStatus = 429;
    await w.scheduler.alarm();
    expect(w.agent().store.has("pendingFire")).toBe(false);
    expect(w.comments).toEqual([]);
    expect((await w.log(5)).map((r) => r.dropped_reason)).toEqual([expect.stringContaining("fire refused:")]);
    w.fireStatus = 200;
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
  });
});

describe("closing the run", () => {
  it.each([["", undefined], [" (even with the watchdog's one retry on)", JSON.stringify({ [`${OWNER}/${REPO}`]: { retry: true } })]])(
    "a hung run just ends%s: logged, no label moved, no comment, not fired again",
    async (_name, overrides) => {
      const w = world([home()], { WATCHDOG_OVERRIDES_JSON: overrides });
      await w.turn(true);
      await w.scheduler.alarm();
      at("2026-12-28T05:45:00Z");
      await w.agent().it.alarm();
      expect(w.agent().store.has("pendingFire")).toBe(false);
      expect((await w.log(5)).map((r) => [r.event, r.actor, r.to_effect])).toEqual([
        ["agent_scheduled", "scheduler", '{"kind":"noop"}'],
        ["watchdog_expired", "watchdog", '{"kind":"noop"}'],
      ]);
      expect(w.labelWrites).toEqual([]);
      expect(w.comments).toEqual([]);
      expect(w.fires).toHaveLength(1);
    },
  );
});

describe("a fire with no issue number", () => {
  it("is what the agent's own DO sends, and tracks: agent and repo, no number, and one run at a time per agent and repo", async () => {
    const w = world([home(), home({ number: 6, body: homeMarker("second-one") })]);
    w.agentsJson = JSON.stringify([{ id: ID, schedule: 6 }, { id: "second-one", schedule: 6 }]);
    await w.turn(true);
    await setControl(w.DB, OWNER, REPO, agentControl("second-one"), true, "octo");
    await w.scheduler.alarm();
    expect(w.fires, "one agent's run doesn't hold another's").toEqual([FIRED, FIRED.replace(ID, "second-one")]);
    expect(w.agent().store.get("pendingFire")).toMatchObject({ run: ROUTINES.AGENT, agent: ID, issueNumber: 5 });
    expect(w.agent("second-one").store.get("pendingFire")).toMatchObject({ agent: "second-one", issueNumber: 6 });
    expect(w.item(5).store.has("pendingFire")).toBe(false);
    at("2026-12-29T05:10:00Z"); // due again, with yesterday's run still tracked as out
    for (const id of [ID, "second-one"]) Object.assign(w.agent(id).store.get("pendingFire") as object, { dueAt: Date.now() + 60_000 });
    const res = await w.scheduler.agents();
    expect(w.fires).toHaveLength(2);
    expect(res.skipped).toHaveLength(2);
  });

  it("a merged PR reaches the agent's DO, which fires it for that PR; a second merge waits there", async () => {
    const w = world([home(), { number: 50, labels: [] }, { number: 51, labels: [] }]);
    w.agentsJson = JSON.stringify([{ id: ID, trigger: { event: "pr_merged", base: "dev" } }]);
    await w.turn(true);
    for (const pr of [50, 51]) {
      const payload = { action: "pull_request.closed", pull_request: { merged: true, state: "closed", body: null, merge_commit_sha: "m", number: pr, title: "t", base_ref: "dev" } };
      await w.item(pr).it.fetch(new Request("https://issue-coordinator/", { method: "POST", body: JSON.stringify({ deliveryId: `m-${pr}`, owner: OWNER, repo: REPO, issueNumber: pr, payload }) }));
    }
    expect(w.fires).toEqual([FIRED]);
    expect(w.agent().store.get("pendingFire")).toMatchObject({ trigger: { pr: 50 } });
    expect(w.agent().store.get(`agentTriggered:${ID}`)).toEqual([50]);
    expect(w.agent().store.get(`agentHeld:${ID}`)).toEqual([{ pr: 51, title: "t" }]);
  });
});

describe("the sweep ignores agents", () => {
  it(`${LABELS.AI_AGENT} isn't a trigger label, and a home issue is never re-fired, its fire pending, lost or over`, async () => {
    expect(TRIGGER_LABELS).not.toContain(LABELS.AI_AGENT);
    const w = world([home()], { SWEEP_MODE: "enforce" });
    await w.turn(true);
    await w.scheduler.alarm();
    w.listed.length = 0;
    at("2026-12-28T20:00:00Z"); // its watchdog's alarm long lost
    expect(await w.scheduler.sweep()).toMatchObject({ checked: 0, refired: [] });
    expect(w.listed).not.toContain(LABELS.AI_AGENT);
    // Asked directly, the home issue says so too.
    const ask = async () =>
      (
        await w.item(5).it.fetch(
          new Request("https://issue-coordinator/reconcile", { method: "POST", body: JSON.stringify({ owner: OWNER, repo: REPO, issueNumber: 5, enforced: true }) }),
        )
      ).json();
    expect(await ask()).toMatchObject({ outcome: "not_triggered" });
    expect(w.fires).toHaveLength(1);
  });
});

describe("a merge-triggered fire under the fire budget", () => {
  const TRIGGERED = JSON.stringify({ agents: [{ id: ID, schedule: 23, hooks: [], budget: {}, trigger: { event: "pr_merged", base: "dev" }, repos: { [`${OWNER}/${REPO}`]: { x: 1 } } }] });
  const trigger = (w: ReturnType<typeof world>, pr: number) =>
    w.agent().it.fetch(
      new Request("https://issue-coordinator/", {
        method: "POST",
        body: JSON.stringify({ agent: ID, deliveryId: `d-${pr}`, owner: OWNER, repo: REPO, issueNumber: 5, payload: { action: "orchestrator.agent_triggered", agent: ID, agentTrigger: { pr, title: "t" } } }),
      }),
    );

  it("a trigger-only agent (no schedule) gets its home issue on the first pass and isn't fired; the next merge reaches it; switched off, none", async () => {
    const w = world([]);
    w.agentsJson = JSON.stringify({ agents: [{ id: ID, hooks: [], budget: {}, trigger: { event: "pr_merged", base: "dev" }, repos: { [`${OWNER}/${REPO}`]: { x: 1 } } }] });
    await w.scheduler.agents();
    expect(w.created, "switched off: none").toEqual([]);
    await w.turn(true);
    const first = await w.scheduler.agents();
    await w.scheduler.agents();
    expect(w.created).toEqual([{ number: 100, title: `Specialist agent: ${ID}`, body: expect.stringContaining(homeMarker(ID)), labels: [LABELS.AI_AGENT] }]);
    expect(first.fired).toEqual([]);
    expect(w.fires, "never fired by the schedule").toEqual([]);
    await w.agent().it.fetch(
      new Request("https://issue-coordinator/", {
        method: "POST",
        body: JSON.stringify({ agent: ID, deliveryId: "d-60", owner: OWNER, repo: REPO, issueNumber: 100, payload: { action: "orchestrator.agent_triggered", agent: ID, agentTrigger: { pr: 60, title: "t" } } }),
      }),
    );
    expect(w.fires).toEqual([FIRED]);
  });

  it("a scheduled agent that isn't due yet still gets its home issue, and isn't fired", async () => {
    const w = world([]);
    at("2026-12-28T03:00:00Z"); // 04:00 Copenhagen, before the hour
    await w.turn(true);
    await w.scheduler.alarm();
    expect(w.created).toHaveLength(1);
    expect(w.fires).toEqual([]);
  });

  it.each([
    ["closed", { state: "closed" as const }, "home issue closed"],
    ["stripped of its label", { labels: [] }, "home issue #100 has lost its label or marker"],
  ])("a trigger-only agent whose home issue was %s: skipped and logged, never made again, never fired", async (_n, change, reason) => {
    const w = world([]);
    w.agentsJson = JSON.stringify({ agents: [{ id: ID, hooks: [], budget: {}, trigger: { event: "pr_merged", base: "dev" }, repos: { [`${OWNER}/${REPO}`]: { x: 1 } } }] });
    await w.turn(true);
    await w.scheduler.agents();
    Object.assign(w.items[0]!, change);
    const out = await w.scheduler.agents();
    expect(out.skipped).toEqual([`${OWNER}/${REPO} ${ID}: ${reason}`]);
    expect(w.created).toHaveLength(1);
    expect(w.fires).toEqual([]);
    expect((await w.log(0)).map((r) => [r.event, r.dropped_reason]).filter(([e]) => e === "agent_skipped")).toEqual([["agent_skipped", reason]]);
  });

  it("is held while two builds are in flight, and the Scheduler's next pass fires it once, with the budget the daily fire uses", async () => {
    const w = world([home(), { number: 8, labels: [LABELS.AI_READY] }, { number: 9, labels: [LABELS.AI_REVIEWING] }]);
    w.agentsJson = TRIGGERED;
    await w.turn(true);
    await trigger(w, 50);
    expect(w.fires).toEqual([]);
    expect(await w.agent().store.get("agentHeld:made-up")).toEqual([{ pr: 50, title: "t" }]);
    expect((await w.log(0)).map((r) => [r.event, r.dropped_reason])).toContainEqual(["agent_skipped", "2 or more builds in flight"]);
    await w.scheduler.agents();
    expect(w.fires).toEqual([]); // still over budget
    w.items.pop();
    expect((await w.scheduler.agents()).fired).toEqual([`${OWNER}/${REPO} ${ID} PR #50`]);
    expect(w.fires).toEqual([FIRED]);
    await w.scheduler.agents();
    expect(w.fires).toHaveLength(1);
    expect(await w.agent().store.get("agentHeld:made-up")).toBeUndefined();
  });
});
