// What one Scheduler alarm asks of GitHub, and what a failed agent pass leaves
// behind (#781): Workers Free allows 50 external requests per invocation, and
// the sweep spent them before the agents' turn. See 23-specialist-agents.md.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agentControl } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { setControl } from "../../src/controls";
import { forgetInstallationToken, installationToken, resetInstallationTokenCache, SHARED_FETCH_WAIT_MS } from "../../src/github-app";
import { ID, OWNER, REPO, world, type Item } from "./agent-world";

const FIRED = `route=${ROUTINES.AGENT} agent=${ID} repo=${OWNER}/${REPO}`;
const TOO_MANY = "Too many subrequests by single Worker invocation.";
const at = (iso: string) => vi.setSystemTime(new Date(iso));

let app: { GITHUB_APP_TOKEN: undefined; GITHUB_APP_ID: string; GITHUB_APP_PRIVATE_KEY: string };
beforeAll(async () => {
  const keys = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = Buffer.from((await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer).toString("base64");
  app = { GITHUB_APP_TOKEN: undefined, GITHUB_APP_ID: "123", GITHUB_APP_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${der}\n-----END PRIVATE KEY-----\n` };
});

beforeEach(() => {
  resetInstallationTokenCache();
  vi.useFakeTimers({ toFake: ["Date"] });
  at("2026-12-28T05:10:00Z"); // 06:10 in Copenhagen: the agent is due
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Every request from here on, in order; those after the first `max` throw as Workers does. */
function limitRequests(max = Infinity): string[] {
  const inner = globalThis.fetch;
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    asked.push(url);
    if (asked.length > max) throw new Error(TOO_MANY);
    return inner(url, init);
  });
  return asked;
}

const isList = (url: string) => new URL(url).pathname.endsWith("/issues");

describe("one alarm's requests", () => {
  it("no token cached, three repos, one agent due: it fires, in at most 25 requests", async () => {
    const fire = { fireUrl: "https://routines.example/fire", token: "tok" };
    const w = world([], {
      ...app,
      REPO_ROUTINES_JSON: JSON.stringify({ "hifi-phil/umbraco-mcp-ops": fire, [`${OWNER}/${REPO}`]: fire, "hifi-phil/mcp-ops-e2e-testing": fire }),
    });
    await w.turn(true);
    const asked = limitRequests(50);
    await w.scheduler.alarm();
    expect(w.fires).toEqual([FIRED]);
    expect(asked.length).toBeLessThanOrEqual(25);
    expect(asked.filter(isList), "one per repo for the sweep, one for the fire budget").toHaveLength(4);
  });
});

describe("the sweep's one list per repo", () => {
  /** The numbers the sweep asked the coordinators about, in order. */
  const sweepOf = async (items: Item[]) => {
    const w = world(items);
    const reconciled: string[] = [];
    const ns = w.env.ISSUE_COORDINATOR as unknown as { get(name: string): unknown };
    ns.get = (name: string) => ({
      fetch: async (url: string) => {
        if (url.endsWith("/reconcile")) reconciled.push(name.split("#")[1]!);
        return Response.json({ outcome: "watched" });
      },
    });
    const inner = globalThis.fetch;
    // The world answers every item at once; GitHub pages them.
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const res = await inner(url, init);
      if (!isList(url)) return res;
      const page = Number(new URL(url).searchParams.get("page"));
      return Response.json(((await res.json()) as unknown[]).slice((page - 1) * 100, page * 100));
    });
    const summary = await w.scheduler.sweep();
    expect(summary.errors).toEqual([]);
    expect(summary.checked).toBe(reconciled.length);
    return reconciled;
  };

  it("an item on page 2 is still a candidate; those without a trigger label aren't", async () => {
    const others = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, labels: i % 2 ? [LABELS.AI_STUCK] : [] }));
    expect(await sweepOf([...others, { number: 200, labels: [LABELS.AI_READY] }])).toEqual(["200"]);
  });

  it("an item with two trigger labels is asked about once", async () => {
    expect(await sweepOf([{ number: 8, labels: [LABELS.AI_READY, LABELS.AUTO_MERGING] }])).toEqual(["8"]);
  });

  it("a label matches in any case, as GitHub's own filter does", async () => {
    expect(await sweepOf([{ number: 8, labels: [LABELS.AI_READY.toUpperCase()] }])).toEqual(["8"]);
  });

  it("candidates keep the order of the trigger labels, which the re-fire limit goes by", async () => {
    expect(await sweepOf([{ number: 9, labels: [LABELS.AI_REVIEWING] }, { number: 8, labels: [LABELS.AI_READY] }])).toEqual(["8", "9"]);
  });
});

describe("a repo's installation token, asked for in parallel", () => {
  /** GitHub's App endpoints: each token is numbered, and waits for `hold` (by its number) first. */
  const github = (hold: Record<number, Promise<void>> = {}) => {
    const g = { asked: 0, issued: 0, failNext: false };
    vi.stubGlobal("fetch", async (url: string) => {
      g.asked++;
      if (url.endsWith("/installation")) {
        if (!g.failNext) return Response.json({ id: 42 });
        g.failNext = false;
        return new Response("scripted failure", { status: 500 });
      }
      const n = ++g.issued;
      await hold[n];
      return Response.json({ token: `t${n}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    });
    return g;
  };
  const token = (repo = REPO) => installationToken(app, OWNER, repo);

  it("five calls share one fetch: 2 requests; another repo has its own", async () => {
    const g = github();
    expect(await Promise.all([token(), token(), token(), token(), token(REPO.toUpperCase())])).toEqual(["t1", "t1", "t1", "t1", "t1"]);
    expect(g.asked).toBe(2);
    await Promise.all([token(), token("another")]);
    expect(g.asked).toBe(4);
  });

  it("a failed fetch fails those sharing it, and the next call tries again", async () => {
    const g = github();
    g.failNext = true;
    const both = await Promise.allSettled([token(), token()]);
    expect(both.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(g.asked).toBe(1);
    expect(await token()).toBe("t1");
  });

  it("a missing key fails each call, and isn't kept either", async () => {
    github();
    await expect(installationToken({ ...app, GITHUB_APP_PRIVATE_KEY: undefined }, OWNER, REPO)).rejects.toThrow("GITHUB_APP_PRIVATE_KEY");
    expect(await token()).toBe("t1");
  });

  it("forgetInstallationToken while a fetch is under way: the next call gets a fresh one, and the old one is never cached", async () => {
    let release!: () => void;
    const g = github({ 1: new Promise((r) => (release = r)) });
    const old = token();
    await vi.waitFor(() => expect(g.issued).toBe(1));
    forgetInstallationToken(OWNER, REPO);
    expect(await token()).toBe("t2");
    release();
    expect(await old).toBe("t1");
    expect(await token(), "the late one didn't replace it").toBe("t2");
    forgetInstallationToken(OWNER, REPO);
    expect(await token()).toBe("t3");
  });

  it("a forgotten fetch that finishes late leaves the one that replaced it shared", async () => {
    const release: (() => void)[] = [];
    const held = () => new Promise<void>((r) => void release.push(r));
    const g = github({ 1: held(), 2: held() });
    const old = token();
    await vi.waitFor(() => expect(g.issued).toBe(1));
    forgetInstallationToken(OWNER, REPO);
    const fresh = token();
    await vi.waitFor(() => expect(g.issued).toBe(2));
    release[0]!();
    await old;
    const joined = token();
    release[1]!();
    expect(await Promise.all([fresh, joined])).toEqual(["t2", "t2"]);
  });

  it("a fetch that never settles (its request ended) holds a later call only so long", async () => {
    const g = github({ 1: new Promise(() => {}) });
    void token();
    await vi.waitFor(() => expect(g.issued).toBe(1));
    vi.useRealTimers(); // the clock alone was faked
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const later = Promise.all([token(), token()]);
    await vi.advanceTimersByTimeAsync(SHARED_FETCH_WAIT_MS);
    vi.useRealTimers();
    expect(await later, "and they share the new one").toEqual(["t2", "t2"]);
  });
});

describe("a failed agent pass", () => {
  /** A repo with the agent due, whose budget read (the alarm's second list) fails with `error`. */
  const failing = async (error: () => string | null) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const w = world([]);
    await w.turn(true);
    const inner = globalThis.fetch;
    let lists = 0;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const why = isList(url) && ++lists % 2 === 0 ? error() : null;
      if (why !== null) throw new Error(why);
      return inner(url, init);
    });
    return w;
  };
  const failures = async (w: ReturnType<typeof world>) => (await w.log(0)).filter((r) => r.event === "agent_pass_failed");

  it("leaves one row per reason and Copenhagen date, naming the agent and the error, and still tries again", async () => {
    let error: string | null = TOO_MANY;
    const w = await failing(() => error);
    await w.scheduler.alarm();
    at("2026-12-28T06:00:00Z");
    await w.scheduler.alarm();
    expect(w.fires).toEqual([]);
    expect(await failures(w)).toMatchObject([
      { to_effect: JSON.stringify({ agent: ID, error: TOO_MANY }), dropped_reason: TOO_MANY, run: ROUTINES.AGENT, actor: "scheduler", mode: "enforce" },
    ]);
    error = "something else";
    await w.scheduler.alarm();
    expect((await failures(w)).map((r) => r.dropped_reason), "another reason").toHaveLength(2);
    error = null;
    await w.scheduler.alarm();
    expect(w.fires, "the same day").toEqual([FIRED]);
    w.agent().store.delete("pendingFire"); // the run ended
    error = TOO_MANY;
    at("2026-12-29T05:10:00Z");
    await w.scheduler.alarm();
    expect(await failures(w), "the next day").toHaveLength(3);
  });

  it("an error that differs only in an id or a time is the same reason; another status isn't", async () => {
    const errors = ["failed: 403 request ID E9C2:3B5F:12AB, try again in 30m21s", "failed: 403 request ID A1:77:0C, try again in 15m2s", "failed: 502 request ID B2:11, try again in 1m"];
    let i = 0;
    const w = await failing(() => errors[i++]!);
    for (const _ of errors) await w.scheduler.alarm();
    expect((await failures(w)).map((r) => r.dropped_reason)).toEqual([errors[0], errors[2]]);
  });

  it("two agents failing for one reason have a row each; a row that can't be written stops neither", async () => {
    let writes = true;
    const w = await failing(() => null);
    w.agentsJson = JSON.stringify([{ id: ID, schedule: 6 }, { id: "second-one", schedule: 6 }]);
    await setControl(w.DB, OWNER, REPO, agentControl("second-one"), true, "octo");
    w.fireStatus = 403;
    const prepare = w.DB.prepare.bind(w.DB);
    w.DB.prepare = ((q: string) => {
      if (!writes && q.includes("INSERT INTO transitions")) throw new Error("D1 down");
      return prepare(q);
    }) as typeof w.DB.prepare;
    writes = false;
    const { errors } = await w.scheduler.agents();
    expect(errors, "both were tried").toEqual([expect.stringContaining(ID), expect.stringContaining("second-one")]);
    expect(await failures(w)).toEqual([]);
    writes = true;
    await w.scheduler.agents();
    expect((await failures(w)).map((r) => JSON.parse(r.to_effect!).agent), "an unwritten row is tried again").toEqual([ID, "second-one"]);
  });

  it("held triggers that can't be released, and hours that can't be read, are logged too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const w = world([]);
    w.agentsJson = JSON.stringify([{ id: ID, schedule: 6, trigger: { event: "pr_merged", base: "dev" } }]);
    await w.turn(true);
    const prepare = w.DB.prepare.bind(w.DB);
    w.DB.prepare = ((q: string) => {
      if (q.includes("FROM agent_settings")) throw new Error("D1 down");
      return prepare(q);
    }) as typeof w.DB.prepare;
    vi.spyOn(w.agent().it, "fetch").mockImplementation(async () => new Response("DO reset", { status: 500 }));
    await w.scheduler.agents();
    await w.scheduler.agents();
    expect((await failures(w)).map((r) => r.dropped_reason)).toEqual(["held triggers: releasing held triggers failed: 500 DO reset", "agent settings: D1 down"]);
  });
});
