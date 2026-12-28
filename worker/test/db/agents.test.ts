// The specialist agents' daily fire, end to end inside the Worker: the real
// Scheduler and issue coordinators over a real (SQLite) database, with only
// GitHub and the routines API faked. See 23-specialist-agents.md.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentControl, homeMarker } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { setControl } from "../../src/controls";
import { TRIGGER_LABELS } from "../../src/coordinate";
import * as transitions from "../../src/db/transitions";
import { IssueCoordinator, type IssueCoordinatorEnv } from "../../src/issue-coordinator";
import { Scheduler, type SchedulerEnv } from "../../src/scheduler";
import { testDb } from "./sqlite-d1";

const OWNER = "hifi-phil";
const REPO = "Forms-Test";
const FIRE_URL = "https://routines.example/fire";
const ID = "made-up";
const SWITCH = agentControl(ID);
const AGENTS_JSON = JSON.stringify({ agents: [{ id: ID, schedule: 6, hooks: ["raise"], budget: { raisesPerDay: 1 } }] });

type Item = { number: number; labels: string[]; body?: string; state?: "open" | "closed"; pull_request?: object };
const home = (over: Partial<Item> = {}): Item => ({ number: 5, labels: [LABELS.AI_AGENT], body: `The agent's home.\n${homeMarker(ID)}`, ...over });

function fakeCtx() {
  const store = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    get: async (key: string) => store.get(key),
    put: async (key: string, value: unknown) => void store.set(key, value),
    delete: async (key: string) => void store.delete(key),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => void (alarm = at),
    deleteAlarm: async () => void (alarm = null),
  };
  return { ctx: { storage } as unknown as DurableObjectState, store };
}

/** A repo with `items` on GitHub; `fireStatus` is what the routines API answers. */
function world(items: Item[], env: Partial<IssueCoordinatorEnv & SchedulerEnv> = {}) {
  const w = { items, agentsJson: AGENTS_JSON as string | null, agentsStatus: 200, agentsReply: null as object | null, agentsReads: [] as string[], fireStatus: 200, listStatus: 200, fires: [] as string[], comments: [] as string[], labelWrites: [] as string[], listed: [] as string[], coordinatorSees: null as string[] | null };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (url === FIRE_URL) {
        if (w.fireStatus !== 200) return new Response("Try again in 30m21s.", { status: w.fireStatus });
        w.fires.push(/route=\S+( agent=\S+)? repo=\S+ number=\d+/.exec(JSON.parse(init!.body as string).text)![0]);
        return Response.json({});
      }
      const { pathname, searchParams } = new URL(url);
      if (method === "GET" && pathname.includes("/contents/")) {
        // The agents.json, from the ops repo's main.
        w.agentsReads.push(`${pathname}?ref=${searchParams.get("ref")}`);
        // Shapes from GitHub's "Get repository content" docs (docs.github.com/en/rest/repos/contents): a file's
        // `content` is base64 wrapped with "\n" every 60 characters; errors are JSON `{message, documentation_url}`.
        if (w.agentsStatus !== 200) return Response.json({ message: "Server Error" }, { status: w.agentsStatus });
        if (w.agentsJson === null) return Response.json({ message: "Not Found" }, { status: 404 });
        if (w.agentsReply) return Response.json(w.agentsReply);
        return Response.json({ type: "file", encoding: "base64", content: (btoa(w.agentsJson).match(/.{1,60}/g) ?? []).join("\n") + "\n" });
      }
      if (method === "GET" && pathname.endsWith("/issues")) {
        if (w.listStatus !== 200) return new Response("no", { status: w.listStatus });
        const label = searchParams.get("labels")!;
        w.listed.push(label);
        const open = searchParams.get("state") === "open";
        return Response.json(
          w.items
            .filter((i) => i.labels.includes(label) && (!open || i.state !== "closed"))
            .map((i) => ({ title: "x", updated_at: "2020-01-01T00:00:00Z", state: "open", body: null, ...i, labels: i.labels.map((name) => ({ name })) })),
        );
      }
      const n = Number(/issues\/(\d+)/.exec(pathname)?.[1]);
      if (method === "GET" && pathname.endsWith("/labels") && w.coordinatorSees) return Response.json(w.coordinatorSees.map((name) => ({ name })));
      if (method === "GET" && pathname.endsWith("/labels")) return Response.json(w.items.find((i) => i.number === n)!.labels.map((name) => ({ name })));
      if (method === "GET" && pathname.endsWith("/comments")) return Response.json([]);
      if (method === "POST" && pathname.endsWith("/comments")) {
        w.comments.push(`#${n} ${JSON.parse(init!.body as string).body}`);
        return Response.json({});
      }
      w.labelWrites.push(`${method} ${pathname}`);
      return Response.json([]);
    }),
  );

  const DB = testDb();
  const coordinators = new Map<string, { it: IssueCoordinator; store: Map<string, unknown> }>();
  const full: IssueCoordinatorEnv & SchedulerEnv = {
    GITHUB_APP_TOKEN: "t",
    REPO_ROUTINES_JSON: JSON.stringify({ [`${OWNER}/${REPO}`]: { fireUrl: FIRE_URL, token: "tok" } }),
    DB,
    MODE: "enforce",
    WATCHDOG: "enforce",
    ISSUE_COORDINATOR: {
      idFromName: (name: string) => name,
      get: (name: string) => ({ fetch: (url: string, init: RequestInit) => coordinator(name).it.fetch(new Request(url, init)) }),
    } as unknown as DurableObjectNamespace,
    ...env,
  };
  const coordinator = (name: string) => {
    if (!coordinators.has(name)) {
      const { ctx, store } = fakeCtx();
      coordinators.set(name, { it: new IssueCoordinator(ctx, full), store });
    }
    return coordinators.get(name)!;
  };
  const item = (n: number) => coordinator(`${OWNER}/${REPO}#${n}`.toLowerCase());
  const { ctx, store } = fakeCtx();
  return Object.assign(w, {
    DB,
    item,
    store,
    scheduler: new Scheduler(ctx, full),
    turn: (on: boolean) => setControl(DB, OWNER, REPO, SWITCH, on, "octo"),
    log: async (n: number) => (await transitions.forIssue(DB, OWNER, REPO, n)).filter((r) => r.event !== "control_changed"),
  });
}

const FIRED = `route=${ROUTINES.AGENT} agent=${ID} repo=${OWNER}/${REPO} number=5`;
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
    expect(w.fires).toEqual([FIRED, `route=${ROUTINES.AGENT} agent=second-one repo=${OWNER}/${REPO} number=6`]);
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
    expect(w.item(5).store.get("pendingFire"), "watched").toMatchObject({ run: ROUTINES.AGENT });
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
  });
});

describe("skips", () => {
  const skips = async (w: ReturnType<typeof world>) => (await w.log(0)).map((r) => [r.event, r.dropped_reason]);

  it("no home issue: logged once a day, and fired as soon as there is one", async () => {
    const elsewhere = [home({ body: "no marker" }), home({ number: 6, pull_request: {} })];
    const w = world(elsewhere);
    await w.turn(true);
    await w.scheduler.alarm();
    await w.scheduler.alarm();
    expect(w.fires).toEqual([]);
    expect(await skips(w)).toEqual([["agent_skipped", "no home issue"]]);
    w.items = [home()];
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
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
    expect(w.item(5).store.has("pendingFire")).toBe(false);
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
      await w.item(5).it.alarm();
      expect(w.item(5).store.has("pendingFire")).toBe(false);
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
    expect(await ask()).toMatchObject({ outcome: "watched" });
    w.item(5).store.delete("pendingFire");
    await w.item(5).it["ctx"].storage.deleteAlarm();
    expect(await ask()).toMatchObject({ outcome: "not_triggered" });
    expect(w.fires).toHaveLength(1);
  });
});
