// What a specialist agent's raise run reports, end to end inside the
// Worker (agent-world.ts): its proposal becomes one issue, within its caps and
// sent to build triage, or it ends the run. See 23-specialist-agents.md.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentMarker } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import type { AgentRecord } from "../../src/coordinate";
import worker, { type Env } from "../../src/index";
import { mintLogToken, newTokenId } from "../../src/work-log";
import { ID, OWNER, REPO, SIGNAL_SECRET, world, type Item } from "./agent-world";

/** An issue an earlier version made for the agent, with its label and marker: nothing uses it now. */
const LEFTOVER = 5;
const leftover = (over: Partial<Item> = {}): Item => ({ number: LEFTOVER, labels: [LABELS.AI_AGENT], body: agentMarker(ID), ...over });
const RAISED = 100;
const TITLE = "Test the error branch";
const BODY = "## Goal\nOne thing.";
const TRIAGE = `route=${ROUTINES.BUILD_TRIAGE} repo=${OWNER}/${REPO} number=${RAISED}`;
const at = (iso: string) => vi.setSystemTime(new Date(iso));
const proposal = (over: object = {}) => ({ outcome: "agent_issue_proposed", agent: ID, title: TITLE, body: BODY, ...over });

type World = ReturnType<typeof world>;

/** A repo whose agent was fired today and is out, with build triage on or off. */
async function running({ triage = true, items = [] as Item[], budget = undefined as object | undefined, env = {} } = {}): Promise<World> {
  const w = world([...items], env);
  if (budget) w.agentsJson = JSON.stringify([{ id: ID, schedule: 6, budget }]);
  await w.turn(true);
  await w.control("build_triage", triage);
  await w.scheduler.alarm();
  expect(w.fires).toHaveLength(1);
  w.fires.length = 0;
  return w;
}
const post = async (w: World, path: string, body: object, to = w.agent()) =>
  (await (await to.it.fetch(new Request(`https://issue-coordinator${path}`, { method: "POST", body: JSON.stringify(body) }))).json()) as {
    outcome: string;
    error?: string;
    result?: { outcome: string };
  };
/** post-outcome.sh's signal, through the Worker's front door: the bearer is the last run's log_token unless `bearer` says otherwise. */
const signal = async (w: World, outcome: object, { bearer = w.tokens.at(-1) ?? "", agent = ID, repo = REPO, issue = 0 } = {}) => {
  const res = await worker.fetch(
    new Request("https://worker.example/routine-signal", {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ owner: OWNER, repo, ...(agent ? { agent } : {}), signal: { kind: "outcome", routine: ROUTINES.AGENT, issue, outcome } }),
    }),
    w.env as unknown as Env,
  );
  const text = await res.text();
  return (text.startsWith("{") ? JSON.parse(text) : { outcome: String(res.status) }) as { outcome: string; reason?: string; error?: string; result?: { outcome: string } };
};
/** Another run of the agent is out, as if fired just now. */
const rerun = async (w: World) => {
  const jti = newTokenId();
  w.agent().store.set("pendingFire", { owner: OWNER, repo: REPO, issueNumber: 0, run: ROUTINES.AGENT, agent: ID, firedAt: Date.now() + 1, jti });
  w.tokens.push(await mintLogToken(SIGNAL_SECRET, { owner: OWNER, repo: REPO, agent: ID, routine: ROUTINES.AGENT }, 60, Date.now(), jti));
};
/** The agent's DO dies once, just before it records that the raise is done. */
const crashBeforeRecorded = (w: World) => {
  const { store } = w.agent();
  const set = store.set.bind(store);
  store.set = (key, value) => {
    if (!key.startsWith("agentRecord:") || !JSON.stringify(value).includes('"recorded"')) return set(key, value);
    store.set = set;
    throw new Error("scripted crash");
  };
};
/** An outcome's comment on an issue, as its webhook. */
const comment = async (w: World, outcome: object, { association = "MEMBER", issue = LEFTOVER } = {}) => {
  const body = `<!-- agent-outcome:${ROUTINES.AGENT} -->\n\`\`\`json\n${JSON.stringify(outcome).replace(/`/g, "\\u0060")}\n\`\`\``;
  return post(w, "/", {
    deliveryId: `d-${association}`,
    owner: OWNER,
    repo: REPO,
    issueNumber: issue,
    payload: {
      action: "issue_comment.created",
      sender: { login: "octo", type: "User" },
      comment: { body, author_association: association, user_type: "User", created_at: new Date().toISOString() },
      issue: { state: "open", is_pr: false },
    },
  }, w.item(issue));
};
const record = (w: World) => w.agent().store.get(`agentRecord:${ID}`) as AgentRecord;
/** What the Worker said of the agent's runs, on its record. */
const notes = (w: World) => (record(w)?.notes ?? []).map((n) => n.text);
const pending = (w: World) => w.agent().store.has("pendingFire");
const last = async (w: World) => {
  const row = (await w.log(0)).at(-1)!;
  return { event: row.event, effect: JSON.parse(row.to_effect ?? "null") as unknown, dropped: row.dropped_reason };
};
const mute = () => vi.spyOn(console, "error").mockImplementation(() => {});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at("2026-12-28T05:10:00Z"); // 06:10 in Copenhagen
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a valid proposal", () => {
  it("becomes one issue with the marker and no labels, goes to build triage, and ends the run", async () => {
    const w = await running();
    expect(await signal(w, proposal())).toMatchObject({ outcome: "outcome_reported", result: { outcome: "applied" } });
    expect(w.created).toEqual([
      {
        number: RAISED,
        title: TITLE,
        body: `${BODY}\n\n${agentMarker(ID)}\nRaised by the \`${ID}\` specialist agent (Automatic, from the orchestrator.)`,
        labels: [],
      },
    ]);
    expect(w.items.at(-1)!.labels).toEqual([LABELS.AI_BUILD_TRIAGING]);
    expect(w.fires).toEqual([TRIAGE]);
    expect(notes(w)).toEqual([`🤖 Raised #${RAISED}, and sent it to build triage.`]);
    expect(w.comments, "nothing on GitHub but the raised issue").toEqual([]);
    expect(pending(w)).toBe(false);
    expect(await last(w)).toEqual({ event: "agent_issue_proposed", effect: { kind: "noop", agent: ID, issue: RAISED }, dropped: null });
    expect(record(w)).toMatchObject({
      date: "2026-12-28",
      raises: 1,
      openIssues: [RAISED],
      lastOutcome: { outcome: "agent_issue_proposed", at: "2026-12-28T05:10:00.000Z" },
    });
  });

  it("the agent's name is saved in the new issue's own DO, with build triage on or off", async () => {
    for (const triage of [true, false]) {
      const w = await running({ triage });
      await signal(w, proposal());
      expect(w.item(RAISED).store.get("reviewAgent")).toBe(ID);
    }
  });

  it("the name is saved before triage starts, and again on a retry after a crash", async () => {
    const w = await running();
    mute();
    crashBeforeRecorded(w);
    expect(await signal(w, proposal())).toMatchObject({ outcome: "error" });
    expect(w.item(RAISED).store.get("reviewAgent")).toBe(ID);
    w.item(RAISED).store.delete("reviewAgent"); // as if the first save had been lost
    await signal(w, proposal());
    expect(w.item(RAISED).store.get("reviewAgent")).toBe(ID);
  });

  it("with build triage off: raised and left to a person, and the note says so", async () => {
    const w = await running({ triage: false });
    await signal(w, proposal());
    expect(w.created).toHaveLength(1);
    expect(w.fires).toEqual([]);
    expect(w.items.at(-1)!.labels).toEqual([]);
    expect(notes(w)).toEqual([expect.stringContaining(`Raised #${RAISED}. Build triage is off for this repo`)]);
  });

  it("whose triage doesn't start: logged, noted, and the run still ends", async () => {
    const w = await running();
    const err = mute();
    w.failOnce = `POST /repos/${OWNER}/${REPO}/issues/${RAISED}/labels`;
    expect(await signal(w, proposal())).toMatchObject({ result: { outcome: "applied" } });
    expect(notes(w)).toEqual([
      `⚠️ #${RAISED} was raised but triage didn't start; add \`${LABELS.AI_READY}\` or \`${LABELS.AI_DISCUSSING}\` to go ahead.`,
    ]);
    expect(err).toHaveBeenCalledWith(expect.stringContaining(`starting build triage on ${OWNER}/${REPO}#${RAISED} failed`), expect.stringContaining("502"));
    expect(pending(w)).toBe(false);
  });


  it("in shadow nothing is raised", async () => {
    const w = await running({ env: { MODE: "shadow" } }).catch(() => null);
    expect(w, "a shadow fire never goes out").toBeNull();
    const s = world([], { MODE: "shadow" });
    await rerun(s);
    await signal(s, proposal());
    expect([s.created, s.comments, record(s)]).toEqual([[], [], undefined]);
  });
});

describe("one proposal, one issue", () => {
  it("a resent signal", async () => {
    const w = await running();
    await signal(w, proposal());
    expect(await signal(w, proposal()), "a replay").toEqual({ outcome: "no_pending_fire" });
    expect(w.created).toHaveLength(1);
    expect(notes(w)).toHaveLength(1);
    expect(w.fires).toEqual([TRIAGE]);
  });

  it("GitHub made it but the answer was lost (still 'creating'): the retry finds it, counts it and goes on", async () => {
    const w = await running();
    mute();
    w.failOnce = `POST /repos/${OWNER}/${REPO}/issues!`;
    expect(await signal(w, proposal())).toMatchObject({ outcome: "error" });
    expect(record(w).raise).toMatchObject({ state: "creating", title: TITLE, proposalId: expect.stringContaining("routine-signal:agent:") });
    expect(pending(w), "still to be answered").toBe(true);
    expect(await signal(w, proposal())).toMatchObject({ result: { outcome: "applied" } });
    expect(w.created).toHaveLength(1);
    expect(w.fires).toEqual([TRIAGE]);
    expect(record(w)).toMatchObject({ raises: 1, openIssues: [RAISED], raise: { state: "recorded", issueNumber: RAISED } });
  });

  it("a 'creating' GitHub can't confirm: the retry raises nothing and ends as a noop, and the next fire can raise it", async () => {
    const w = await running();
    mute();
    w.failOnce = `POST /repos/${OWNER}/${REPO}/issues`;
    await signal(w, proposal());
    expect(w.created).toEqual([]);
    expect(await signal(w, proposal())).toMatchObject({ outcome: "outcome_reported" });
    expect(w.created, "no second raise").toEqual([]);
    expect(record(w)).toMatchObject({ raises: 0, lastOutcome: { outcome: "agent_noop" } });
    expect(record(w).raise).toBeUndefined();
  });

  it("a crash after triage was asked for: the line is kept, and the retry notes it exactly once", async () => {
    const w = await running();
    mute();
    crashBeforeRecorded(w);
    expect(await signal(w, proposal())).toMatchObject({ outcome: "error" });
    expect(record(w).raise).toMatchObject({ state: "triaged", issueNumber: RAISED, note: expect.stringContaining(`#${RAISED}`) });
    expect(notes(w)).toEqual([]);
    await signal(w, proposal());
    expect(w.created).toHaveLength(1);
    expect(w.fires, "triage asked for once").toEqual([TRIAGE]);
    expect(notes(w)).toEqual([expect.stringContaining(`Raised #${RAISED}`)]);
    expect(record(w).raise).toMatchObject({ state: "recorded" });
  });

  it("an issue left by an earlier day's crash is counted, so a new proposal meets the cap", async () => {
    const w = await running();
    mute();
    w.failOnce = `POST /repos/${OWNER}/${REPO}/issues!`;
    await signal(w, proposal());
    w.agent().store.delete("pendingFire"); // the first run ended (the watchdog)
    at("2026-12-29T05:10:00Z");
    await w.scheduler.alarm();
    await signal(w, proposal({ title: "Another thing" }));
    expect(w.created).toHaveLength(1);
    expect(record(w)).toMatchObject({ openIssues: [RAISED], lastOutcome: { outcome: "agent_cap_refused" } });
  });
});

describe("several issues in one report", () => {
  const ROOMY = { raisesPerDay: 5, openIssues: 5 };
  const item = (n: number) => ({ title: `Port #7 to v${n}`, body: `Port it to v${n}.` });
  const report = (...issues: object[]) => ({ outcome: "agent_issue_proposed", agent: ID, issues });
  const two = report(item(18), item(17));
  const triageOf = (n: number) => `route=${ROUTINES.BUILD_TRIAGE} repo=${OWNER}/${REPO} number=${n}`;
  const titles = (w: World) => w.created.map((i) => i.title);
  const CREATE = `POST /repos/${OWNER}/${REPO}/issues`;
  /** Fails the nth create; with "!", after GitHub made the issue. */
  const failCreate = (w: World, nth: number, applied: "" | "!" = "") => {
    const real = globalThis.fetch;
    let creates = 0;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && new URL(url).pathname.endsWith("/issues") && ++creates === nth) w.failOnce = `${CREATE}${applied}`;
      return real(url, init);
    });
  };

  it("both raised in order, named, triaged, counted, and told in one note", async () => {
    const w = await running({ budget: ROOMY });
    expect(await signal(w, two)).toMatchObject({ result: { outcome: "applied" } });
    expect(titles(w)).toEqual([item(18).title, item(17).title]);
    expect(w.created.every((i) => i.body.includes(agentMarker(ID)))).toBe(true);
    for (const n of [100, 101]) expect(w.item(n).store.get("reviewAgent")).toBe(ID);
    expect(w.fires).toEqual([triageOf(100), triageOf(101)]);
    expect(notes(w)).toEqual(["🤖 Raised #100, and sent it to build triage.\n🤖 Raised #101, and sent it to build triage."]);
    expect(pending(w)).toBe(false);
    expect(await last(w)).toEqual({ event: "agent_issue_proposed", effect: { kind: "noop", agent: ID, issues: [100, 101] }, dropped: null });
    expect(record(w)).toMatchObject({ raises: 2, openIssues: [100, 101], lastOutcome: { outcome: "agent_issue_proposed" } });
  });

  it("an issue GitHub doesn't serve yet still counts as open: a three-item report with openIssues 5 raises all three", async () => {
    const w = await running({ budget: { raisesPerDay: 5, openIssues: 5 } });
    const real = globalThis.fetch;
    // Issues made during this run are not served yet (404), as GitHub may do for a moment.
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      const n = Number(/\/issues\/(\d+)$/.exec(new URL(url).pathname)?.[1]);
      if ((init?.method ?? "GET") === "GET" && w.created.some((_, i) => 100 + i === n)) return Promise.resolve(Response.json({ message: "Not Found" }, { status: 404 }));
      return real(url, init);
    });
    expect(await signal(w, report(item(18), item(17), item(16)))).toMatchObject({ result: { outcome: "applied" } });
    expect(titles(w)).toEqual([item(18).title, item(17).title, item(16).title]);
    expect(record(w)).toMatchObject({ raises: 3, openIssues: [100, 101, 102] });
  });

  it.each([
    ["raisesPerDay", { raisesPerDay: 1, openIssues: 5 }],
    ["openIssues", { raisesPerDay: 5, openIssues: 1 }],
  ])("%s reached after the first: the rest are refused, and the one note says so", async (cap, budget) => {
    const w = await running({ budget });
    await signal(w, report(item(18), item(17), item(16)));
    expect(titles(w)).toEqual([item(18).title]);
    expect(w.fires).toEqual([triageOf(100)]);
    expect(notes(w)).toHaveLength(1);
    expect(notes(w)[0]).toContain("Raised #100");
    expect(notes(w)[0]).toMatch(new RegExp(`also proposed \`${item(17).title}\`, \`${item(16).title}\`, not raised: .*${cap}`));
    expect(await last(w)).toMatchObject({ event: "agent_issue_proposed", effect: { issues: [100], refused: expect.stringContaining(cap) } });
    expect(record(w).lastOutcome).toMatchObject({ outcome: "agent_issue_proposed", reason: expect.stringContaining(cap) });
    expect(pending(w)).toBe(false);
  });

  it("over a cap from the start: none raised, one note", async () => {
    const w = await running({ budget: ROOMY });
    await w.turn(false);
    await signal(w, two);
    expect(w.created).toEqual([]);
    expect(notes(w)).toEqual([expect.stringContaining("proposed 2 issues, but none was raised: its switch is off")]);
    expect(record(w).lastOutcome).toMatchObject({ outcome: "agent_cap_refused" });
  });

  it.each([1, 2])("the answer to create %i is lost: the retry finds that issue and raises only what is missing", async (nth) => {
    const w = await running({ budget: ROOMY });
    mute();
    failCreate(w, nth, "!");
    expect(await signal(w, two)).toMatchObject({ outcome: "error" });
    expect(w.created).toHaveLength(nth);
    expect(notes(w)).toEqual([]);
    await signal(w, two);
    expect(titles(w)).toEqual([item(18).title, item(17).title]);
    expect(w.fires).toEqual([triageOf(100), triageOf(101)]);
    expect(notes(w)).toHaveLength(1);
    expect(record(w)).toMatchObject({ raises: 2, openIssues: [100, 101], raiseList: [{ state: "recorded" }, { state: "recorded" }] });
  });

  it("an unconfirmed 'creating' on item 2: item 1 is kept, and neither item 2 nor the one after it is created", async () => {
    const w = await running({ budget: ROOMY });
    mute();
    const three = report(item(18), item(17), item(16));
    failCreate(w, 2);
    expect(await signal(w, three)).toMatchObject({ outcome: "error" });
    expect(record(w).raiseList).toMatchObject([{ state: "triaged", issueNumber: 100 }, { state: "creating", title: item(17).title }]);
    // The next one crashes too: the retry after that still doesn't create item 2.
    crashBeforeRecorded(w);
    expect(await signal(w, three)).toMatchObject({ outcome: "error" });
    await signal(w, three);
    expect(titles(w)).toEqual([item(18).title]);
    expect(w.fires).toEqual([triageOf(100)]);
    expect(notes(w)).toHaveLength(1);
    expect(notes(w)[0]).toContain("Raised #100");
    expect(notes(w)[0]).toMatch(/also proposed `Port #7 to v17`, `Port #7 to v16`, not raised: .*can't be confirmed/);
    expect(record(w)).toMatchObject({ raises: 1, openIssues: [100], raise: { state: "recorded", issueNumber: 100 } });
    expect(pending(w)).toBe(false);
  });

  it("a crash before the note: the retry makes it once, and raises and triages nothing again", async () => {
    const w = await running({ budget: ROOMY });
    mute();
    crashBeforeRecorded(w);
    expect(await signal(w, two)).toMatchObject({ outcome: "error" });
    await signal(w, two);
    expect(w.created).toHaveLength(2);
    expect(w.fires).toHaveLength(2);
    expect(notes(w)).toHaveLength(1);
  });

  it("the note was made but the run didn't end: the retry only ends it, and a refused item stays refused", async () => {
    const w = await running({ budget: { raisesPerDay: 1, openIssues: 5 } });
    const run = w.agent().store.get("pendingFire");
    await signal(w, two);
    // As if the last step had been lost; and the cap has room by now.
    w.agent().store.set("pendingFire", run);
    w.agentsJson = JSON.stringify([{ id: ID, schedule: 6, budget: ROOMY }]);
    at("2026-12-28T07:10:00Z");
    await signal(w, two);
    expect(w.created).toHaveLength(1);
    expect(notes(w)).toHaveLength(1);
    expect(await last(w)).toMatchObject({ effect: { issues: [100], refused: expect.stringContaining("raisesPerDay") } });
  });

  it("a run that ended mid-list: a later fire's report takes over the issue already made, wherever it is in the list", async () => {
    const w = await running({ budget: ROOMY });
    mute();
    failCreate(w, 2, "!");
    await signal(w, two);
    w.agent().store.delete("pendingFire"); // the watchdog
    at("2026-12-29T05:10:00Z");
    await w.scheduler.alarm();
    w.fires.length = 0;
    await signal(w, report(item(16), item(17), item(18)));
    expect(titles(w)).toEqual([item(18).title, item(17).title, item(16).title]);
    expect(notes(w)).toHaveLength(1);
    expect(await last(w)).toMatchObject({ effect: { issues: [102, 101, 100] } });
  });

  it("one malformed item: nothing is raised", async () => {
    const w = await running({ budget: ROOMY });
    await signal(w, report(item(18), { title: "No body" }));
    expect([w.created, w.comments, w.fires]).toEqual([[], [], []]);
    expect(await last(w)).toMatchObject({ event: "agent_noop", effect: { reason: expect.stringContaining("issue 2: no body") } });
    expect(pending(w)).toBe(false);
  });
});

describe("over a cap: no issue, one note on the record, the run ends", () => {
  const refused = async (w: World, naming: string) => {
    const before = w.created.length;
    const told = notes(w).length;
    await signal(w, proposal({ title: "One more" }));
    expect(w.created).toHaveLength(before);
    expect(notes(w).slice(told)).toEqual([expect.stringMatching(new RegExp(`^🛑 The \`${ID}\` agent proposed an issue, but it wasn't raised: .*${naming}[^\n]*$`))]);
    expect(pending(w)).toBe(false);
    expect(record(w).lastOutcome).toMatchObject({ outcome: "agent_cap_refused", reason: expect.stringMatching(naming) });
    expect(await last(w)).toMatchObject({ event: "agent_issue_proposed", effect: { agent: ID, refused: expect.stringMatching(naming) } });
  };
  /** The next day's run, after today's raise. */
  const raisedThen = async (w: World, when: string) => {
    await signal(w, proposal());
    at(when);
    await w.scheduler.fetch(new Request("https://s/sweep", { method: "POST", body: JSON.stringify({ forceAgents: true }) }));
  };

  it("openIssues; once that issue is closed (or deleted), there's room again", async () => {
    const w = await running();
    await raisedThen(w, "2026-12-29T05:10:00Z");
    await refused(w, "openIssues");
    w.items.at(-1)!.state = "closed";
    at("2026-12-30T05:10:00Z");
    await w.scheduler.alarm();
    await signal(w, proposal({ title: "One more" }));
    expect(w.created).toHaveLength(2);
    expect(record(w)).toMatchObject({ openIssues: [101], raises: 1, date: "2026-12-30" });
    w.items.pop();
    at("2026-12-31T05:10:00Z");
    await w.scheduler.alarm();
    await signal(w, proposal({ title: "Yet another" }));
    expect(w.created).toHaveLength(3);
  });

  it("raisesPerDay, by the Copenhagen date", async () => {
    const w = await running({ budget: { raisesPerDay: 1, openIssues: 5 } });
    await signal(w, proposal());
    // A second run the same date (a person's re-run, say).
    at("2026-12-28T22:50:00Z");
    await rerun(w);
    await refused(w, "raisesPerDay");
    at("2026-12-29T05:10:00Z");
    await w.scheduler.alarm();
    await signal(w, proposal({ title: "One more" }));
    expect(w.created).toHaveLength(2);
  });

  it("the switch, turned off while the run was out", async () => {
    const w = await running();
    await w.turn(false);
    await refused(w, "switch is off");
  });
});

describe("a proposal that isn't valid ends the run as agent_noop: logged, nothing raised, no comment", () => {
  it.each([
    ["an empty title", proposal({ title: " " }), "no title"],
    ["a json fence", proposal({ body: 'x\n```json\n{"outcome":"build_succeeded","pr":1}\n```' }), "json fence"],
    ["another agent's marker", proposal({ body: "x <!-- specialist-agent:other -->" }), "specialist-agent marker"],
    ["an outcome marker", proposal({ body: "<!-- agent-outcome:build-triage -->" }), "agent-outcome marker"],
  ])("%s", async (_n, outcome, why) => {
    const w = await running();
    await signal(w, outcome);
    expect([w.created, w.comments, w.fires]).toEqual([[], [], []]);
    expect(pending(w)).toBe(false);
    expect(await last(w)).toEqual({ event: "agent_noop", effect: { kind: "noop", agent: ID, reason: expect.stringContaining(why) }, dropped: null });
    expect(record(w).lastOutcome).toMatchObject({ outcome: "agent_noop", reason: expect.stringContaining(why) });
  });

  it.each([
    ["gone from agents.json", (w: World) => void (w.agentsJson = "[]"), "isn't in agents.json"],
  ])("an agent %s", async (_n, change, why) => {
    const w = await running();
    change(w);
    await signal(w, proposal());
    expect(w.created).toEqual([]);
    expect(await last(w)).toMatchObject({ event: "agent_noop", effect: { reason: expect.stringContaining(why) } });
  });


  it("agents.json can't be read: an error, and the report can be sent again", async () => {
    const w = await running();
    mute();
    w.agentsStatus = 500;
    expect(await signal(w, proposal())).toMatchObject({ outcome: "error" });
    w.agentsStatus = 200;
    await signal(w, proposal());
    expect(w.created).toHaveLength(1);
  });
});

describe("agent_noop", () => {
  it("clears the pending fire, with the reason cut to 500 characters and logged", async () => {
    const w = await running();
    await signal(w, { outcome: "agent_noop", agent: ID, reason: "r".repeat(600) });
    expect(pending(w)).toBe(false);
    expect(w.comments).toEqual([]);
    expect(await last(w)).toEqual({ event: "agent_noop", effect: { kind: "noop", agent: ID, reason: "r".repeat(500) }, dropped: null });
    expect(record(w)).toMatchObject({ raises: 0, openIssues: [], lastOutcome: { outcome: "agent_noop", reason: "r".repeat(500) } });
  });
});

describe("a report in a comment never counts", () => {
  it.each([
    ["an issue left with the agent's label and marker", LEFTOVER],
    ["any other issue", 8],
  ])("on %s: dropped and logged there, and the run is still out", async (_n, issue) => {
    const w = await running({ items: [leftover(), { number: 8, labels: [LABELS.AI_BLOCKED] }] });
    for (const outcome of [proposal(), { outcome: "agent_noop", agent: ID, reason: "x" }]) {
      w.item(issue).store.clear(); // each its own delivery
      expect(await comment(w, outcome, { issue })).toMatchObject({ outcome: "dropped_no_rule" });
    }
    expect((await w.log(issue)).map((r) => [r.event, r.dropped_reason !== null])).toEqual([["agent_issue_proposed", true], ["agent_noop", true]]);
    expect([w.created, w.comments, notes(w)]).toEqual([[], [], []]);
    expect(pending(w)).toBe(true);
  });

  it("not even where an earlier version's run is still tracked on that issue", async () => {
    const w = world([leftover()]);
    await w.turn(true);
    w.item(LEFTOVER).store.set("pendingFire", { owner: OWNER, repo: REPO, issueNumber: LEFTOVER, run: ROUTINES.AGENT, agent: ID, firedAt: Date.now() });
    expect(await comment(w, proposal())).toMatchObject({ outcome: "dropped_no_rule" });
    expect(w.created).toEqual([]);
  });

  it("an author without write access: ignored", async () => {
    const w = await running({ items: [leftover()] });
    for (const association of ["NONE", "CONTRIBUTOR"]) expect(await comment(w, proposal(), { association })).toMatchObject({ outcome: "no_event" });
    expect(w.created).toEqual([]);
    expect(pending(w)).toBe(true);
  });
});

describe("a report counts only with its own run's log_token", () => {
  const nothingHappened = (w: World) => {
    expect([w.created, w.comments, notes(w)]).toEqual([[], [], []]);
    expect(pending(w), "the run is still out").toBe(true);
  };
  const minted = (over: { owner?: string; repo?: string; agent?: string } = {}, jti?: string) =>
    mintLogToken(SIGNAL_SECRET, { owner: OWNER, repo: REPO, agent: ID, routine: ROUTINES.AGENT, ...over }, 60, Date.now(), jti);
  const runId = (w: World) => (w.agent().store.get("pendingFire") as { jti: string }).jti;

  it("the shared token alone is refused, on the agent's DO and on an issue's, and logged", async () => {
    const w = await running();
    const refused = { outcome: "agent_token_refused", reason: "an agent's outcome needs its run's log_token" };
    for (const outcome of [proposal(), { outcome: "agent_noop", agent: ID, reason: "x" }]) {
      expect(await signal(w, outcome, { bearer: SIGNAL_SECRET })).toEqual(refused);
      expect(await signal(w, outcome, { bearer: SIGNAL_SECRET, agent: "", issue: LEFTOVER })).toEqual(refused);
    }
    nothingHappened(w);
    expect((await w.log(0)).at(-1)).toMatchObject({ event: "agent_noop", dropped_reason: expect.stringContaining("needs its run's log_token") });
  });

  it("a body that claims a token doesn't have one", async () => {
    const w = await running();
    const res = await worker.fetch(
      new Request("https://worker.example/routine-signal", {
        method: "POST",
        headers: { Authorization: `Bearer ${SIGNAL_SECRET}` },
        body: JSON.stringify({
          owner: OWNER,
          repo: REPO,
          agent: ID,
          token: { owner: OWNER, repo: REPO, agent: ID, jti: runId(w) },
          signal: { kind: "outcome", routine: ROUTINES.AGENT, issue: 0, outcome: proposal() },
        }),
      }),
      w.env as unknown as Env,
    );
    expect(await res.json()).toMatchObject({ outcome: "agent_token_refused" });
    nothingHappened(w);
  });

  it("agent X's token is refused for agent Y, whichever of the two the signal is sent to", async () => {
    const w = await running();
    // Even with the run's own id in it.
    const other = await minted({ agent: "other-one" }, runId(w));
    const refused = { outcome: "agent_token_refused", reason: "the log_token is for another agent" };
    expect(await signal(w, proposal(), { bearer: other })).toEqual(refused);
    expect(await signal(w, proposal(), { bearer: other, agent: "other-one" })).toEqual(refused);
    expect(await signal(w, proposal({ agent: "other-one" }))).toEqual(refused);
    expect(await signal(w, proposal({ agent: undefined }))).toEqual({
      outcome: "agent_token_refused",
      reason: "the outcome has no `agent` field",
    });
    nothingHappened(w);
  });

  it("a token for another repo is refused, and this run's is refused there", async () => {
    const w = await running();
    const refused = { outcome: "agent_token_refused", reason: "the log_token is for another repo" };
    expect(await signal(w, proposal(), { bearer: await minted({ repo: "elsewhere" }, runId(w)) })).toEqual(refused);
    expect(await signal(w, proposal(), { repo: "elsewhere" })).toEqual(refused);
    nothingHappened(w);
  });

  it("with no pending fire open, or another run's: refused", async () => {
    const w = await running();
    expect(await signal(w, proposal(), { bearer: await minted() }), "another run's id").toEqual({ outcome: "no_pending_fire" });
    nothingHappened(w);
    w.agent().store.delete("pendingFire");
    expect(await signal(w, proposal())).toEqual({ outcome: "no_pending_fire" });
    expect(w.created).toEqual([]);
  });

  it("a replay is refused, and doesn't end the run fired after it", async () => {
    const w = await running();
    const first = w.tokens.at(-1)!;
    const noop = { outcome: "agent_noop", agent: ID, reason: "x" };
    expect(await signal(w, noop)).toMatchObject({ result: { outcome: "applied" } });
    expect(await signal(w, noop, { bearer: first })).toEqual({ outcome: "no_pending_fire" });
    await rerun(w);
    expect(await signal(w, noop, { bearer: first })).toEqual({ outcome: "no_pending_fire" });
    expect(pending(w)).toBe(true);
    expect(await signal(w, noop)).toMatchObject({ result: { outcome: "applied" } });
  });

  it("a token is good until it expires, then unauthorized", async () => {
    const w = await running();
    await post(w, "/routine-signal", { owner: OWNER, repo: REPO, agent: ID, signal: { kind: "process", routine: ROUTINES.AGENT, issue: 0, step: "reading" } }, w.agent());
    const token = w.tokens.at(-1)!;
    at("2026-12-29T05:09:00Z");
    expect(await signal(w, proposal(), { bearer: token })).toEqual({ outcome: "401" });
    at("2026-12-28T05:12:00Z");
    expect(await signal(w, proposal(), { bearer: token })).toMatchObject({ result: { outcome: "applied" } });
  });

  it("a blocked run is noted on the record, not on GitHub", async () => {
    const w = await running();
    await post(w, "/routine-signal", { owner: OWNER, repo: REPO, agent: ID, signal: { kind: "blocked", routine: ROUTINES.AGENT, issue: 0, detail: "Bash(x)" } }, w.agent());
    expect(notes(w)).toEqual([expect.stringContaining("`Bash(x)`")]);
    expect(w.comments).toEqual([]);
  });
});

describe("the agent's own DO", () => {
  it("holds the run and the record, with no issue number", async () => {
    const w = await running();
    expect(w.agent().store.get("pendingFire")).toMatchObject({ run: ROUTINES.AGENT, agent: ID, issueNumber: 0 });
    await signal(w, proposal());
    expect(record(w)).toMatchObject({ raises: 1, openIssues: [RAISED] });
    expect(pending(w)).toBe(false);
  });

  it("CAP_OVERRIDES_JSON's agentRaisesPerDay (the e2e sandbox) replaces the agent's own cap, on that repo only", async () => {
    for (const [repo, raised] of [[`${OWNER}/${REPO}`, 1], [`${OWNER}/other`, 0]] as const) {
      const w = await running({ env: { CAP_OVERRIDES_JSON: JSON.stringify({ [repo]: { agentRaisesPerDay: 9 } }) } });
      w.agent().store.set(`agentRecord:${ID}`, { date: "2026-12-28", raises: 1, openIssues: [], lastOutcome: null });
      await signal(w, proposal());
      expect(w.created, repo).toHaveLength(raised);
    }
  });
});

describe("the watchdog", () => {
  it("ends a silent run, and the record says so", async () => {
    const w = await running();
    at("2026-12-28T05:45:00Z");
    await w.agent().it.alarm();
    expect(record(w)).toMatchObject({ lastOutcome: { outcome: "watchdog_expired", at: "2026-12-28T05:45:00.000Z" } });
  });

  it("looks for no comment: the run has no issue to have posted one on", async () => {
    const w = await running();
    w.posted = [{ body: `<!-- agent-outcome:${ROUTINES.AGENT} -->\n\`\`\`json\n${JSON.stringify(proposal())}\n\`\`\``, created_at: "2026-12-28T05:20:00Z", author_association: "MEMBER", user: { login: "octo", type: "User" } }];
    at("2026-12-28T05:45:00Z");
    await w.agent().it.alarm();
    expect(w.created).toEqual([]);
    expect(record(w).lastOutcome).toMatchObject({ outcome: "watchdog_expired" });
  });
});

describe("triggered runs are one at a time per agent and repo", () => {
  const FIRE = `route=${ROUTINES.AGENT} agent=${ID} repo=${OWNER}/${REPO}`;
  /** The PR the run that is out was fired for. */
  const outFor = (w: World) => (w.agent().store.get("pendingFire") as { trigger?: { pr: number } } | undefined)?.trigger?.pr;
  /** A scheduled run is out, and the agent also has a pr_merged trigger. */
  async function busy(): Promise<World> {
    const w = world([]);
    w.agentsJson = JSON.stringify([{ id: ID, schedule: 6, trigger: { event: "pr_merged", base: "dev" } }]);
    await w.turn(true);
    await w.scheduler.alarm();
    expect(w.fires).toHaveLength(1);
    w.fires.length = 0;
    return w;
  }
  /** The clock is frozen: each run needs its own fire time, as it has in production. */
  let minute = 10;
  beforeEach(() => void (minute = 10));
  const tick = () => at(`2026-12-28T05:${String(++minute).padStart(2, "0")}:00Z`);
  const merged = (w: World, pr: number) =>
    post(w, "/", { deliveryId: `d-${pr}:agent:${ID}`, owner: OWNER, repo: REPO, issueNumber: 0, agent: ID, payload: { action: "orchestrator.agent_triggered", agent: ID, agentTrigger: { pr, title: "t" } } }, w.agent());

  it("a trigger while a run is out is held, not fired; the run's outcome fires it", async () => {
    const w = await busy();
    expect(await merged(w, 50)).toMatchObject({ outcome: "held" });
    expect(w.fires).toEqual([]);
    tick();
    await signal(w, { outcome: "agent_noop", agent: ID, reason: "nothing to do" });
    expect(w.fires).toEqual([FIRE]);
    expect(outFor(w)).toBe(50);
  });

  it("two held triggers fire one per run: the second waits for the first's outcome", async () => {
    const w = await busy();
    await merged(w, 50);
    await merged(w, 51);
    tick();
    await signal(w, { outcome: "agent_noop", agent: ID, reason: "scheduled run done" });
    expect(w.fires).toEqual([FIRE]);
    expect(outFor(w)).toBe(50);
    tick();
    await signal(w, { outcome: "agent_noop", agent: ID, reason: "PR 50 done" });
    expect(w.fires).toEqual([FIRE, FIRE]);
    expect(outFor(w)).toBe(51);
  });

  it("by signal alone: a run released by the one before it reports the same outcome, and it counts", async () => {
    const w = await busy();
    await merged(w, 50);
    tick();
    await signal(w, { outcome: "agent_noop", agent: ID, reason: "scheduled run done" });
    expect(outFor(w)).toBe(50);
    tick();
    expect(await signal(w, { outcome: "agent_noop", agent: ID, reason: "PR 50 done" })).toMatchObject({ result: { outcome: "applied" } });
    expect(pending(w)).toBe(false);
  });

  it("a trigger's refused fire is logged, with no comment on GitHub", async () => {
    const w = await busy();
    w.agent().store.delete("pendingFire");
    mute();
    w.fireStatus = 403;
    await merged(w, 50);
    expect((await w.log(0)).some((r) => r.dropped_reason?.startsWith("fire refused"))).toBe(true);
    expect(w.comments).toEqual([]);
  });


  it("an outcome over a cap releases the next held trigger too", async () => {
    const w = await busy();
    await merged(w, 50);
    w.agent().store.set(`agentRecord:${ID}`, { date: "2026-12-28", raises: 99, openIssues: [], lastOutcome: null });
    tick();
    await signal(w, proposal());
    expect(record(w).lastOutcome).toMatchObject({ outcome: "agent_cap_refused" });
    expect(outFor(w)).toBe(50);
  });

  it("the watchdog's expiry of a run releases the next held trigger", async () => {
    const w = await busy();
    await merged(w, 50);
    at("2026-12-28T05:45:00Z");
    await w.agent().it.alarm();
    expect(record(w).lastOutcome).toMatchObject({ outcome: "watchdog_expired" });
    expect(w.fires).toEqual([FIRE]);
    expect(outFor(w)).toBe(50);
    expect(w.comments, "an agent's raise run expires without a comment").toEqual([]);
  });

  it("the scheduled fire doesn't overlap a triggered run: it is skipped, not an error, and tries again next pass", async () => {
    const w = await busy();
    tick();
    await signal(w, { outcome: "agent_noop", agent: ID, reason: "done" });
    at("2026-12-29T05:00:00Z");
    await merged(w, 50);
    expect(outFor(w)).toBe(50);
    w.fires.length = 0;
    at("2026-12-29T05:10:00Z");
    const res = await w.scheduler.agents();
    expect(w.fires).toEqual([]);
    expect(res.errors).toEqual([]);
    expect(res.skipped).toEqual([expect.stringContaining("an agent run is already out")]);
    expect((await w.log(0)).map((r) => [r.event, r.dropped_reason])).toContainEqual(["agent_skipped", "an agent run is already out on this repo"]);
    // The day wasn't used up: once the run ends, the next pass fires it.
    at("2026-12-29T05:15:00Z");
    await signal(w, { outcome: "agent_noop", agent: ID, reason: "PR 50 done" });
    at("2026-12-29T05:20:00Z");
    await w.scheduler.agents();
    expect(w.fires).toHaveLength(1);
  });
});
