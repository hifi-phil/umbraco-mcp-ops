// A PR merged into the branch an agent's trigger names hands its home issue one
// agent_triggered; the home issue fires it once per PR.
// Every agent here is made up: nothing in the Worker names a real one.
import { describe, expect, it, vi } from "vitest";
import type { Agent } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { coordinateWebhook, releaseHeld, type Deps } from "../../src/coordinate";
import { MAX_TRIGGERED, releaseAfterRun } from "../../src/coordinate/agent-trigger";
import { alreadyApplied, rememberApplied } from "../../src/coordinate/outcome-dedupe";
import { dispatchText } from "../../src/routines-client";
import { fakeDeps, input } from "./helpers";

const OWNER = "hifi-phil";
const REPO = "umbraco-mcp-ops";
const HOME = 77;
const ID = "made-up";
const agent = (over: Partial<Agent> = {}): Agent => ({
  id: ID,
  schedule: null,
  hooks: [],
  budget: {},
  trigger: { event: "pr_merged", base: "dev" },
  ...over,
});

const merged = (pr: Record<string, unknown> = {}, deliveryId = "d-merge") =>
  input({
    deliveryId,
    issueNumber: 50,
    payload: { action: "pull_request.closed", pull_request: { merged: true, body: null, merge_commit_sha: "m", number: 50, title: "Add a tool", base_ref: "dev", ...pr } },
  });
const mergedDeps = (over: Partial<Deps> = {}, a: Agent[] = [agent()]) =>
  fakeDeps({ anyAgentEverSet: vi.fn(async () => true), agentsConfig: vi.fn(async () => a), agentSwitchedOn: vi.fn(async () => true), agentHome: vi.fn(async () => HOME), ...over });
const triggers = (d: Deps) => (d.forward as ReturnType<typeof vi.fn>).mock.calls.filter(([, p]) => p.action === "orchestrator.agent_triggered");

describe("a PR merged into the trigger's base", () => {
  it("hands the home issue one agent_triggered, naming the PR and its title", async () => {
    const d = mergedDeps();
    await coordinateWebhook(d, merged());
    expect(triggers(d)).toEqual([
      [{ owner: OWNER, repo: REPO, issueNumber: HOME }, { action: "orchestrator.agent_triggered", agent: ID, agentTrigger: { pr: 50, title: "Add a tool" } }, `d-merge:agent:${ID}`, ID],
    ]);
  });

  it("hands one to each triggered agent", async () => {
    const other = agent({ id: "made-up-too" });
    const d = mergedDeps({}, [agent(), other]);
    await coordinateWebhook(d, merged());
    expect(triggers(d).map(([, p]) => p.agent)).toEqual([ID, "made-up-too"]);
  });

  it.each([
    ["a merge into another branch", { base_ref: "v18/dev" }],
    ["a release (into main)", { base_ref: "main" }],
    ["a PR closed without merging", { merged: false }],
    ["a payload with no base", { base_ref: null }],
  ])("fires nothing for %s", async (_name, pr) => {
    const d = mergedDeps();
    await coordinateWebhook(d, merged(pr));
    expect(triggers(d)).toEqual([]);
  });

  it.each([
    ["the switch is off", { agentSwitchedOn: vi.fn(async () => false) }],
    ["the repo has no switch row at all", { anyAgentEverSet: vi.fn(async () => false) }],
    ["the agent has no open home issue", { agentHome: vi.fn(async () => null) }],
  ])("fires nothing when %s", async (_name, over) => {
    const d = mergedDeps(over);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await coordinateWebhook(d, merged());
    expect(triggers(d)).toEqual([]);
    error.mockRestore();
  });

  it("fires nothing for an agent with no trigger, or another base", async () => {
    for (const a of [agent({ trigger: undefined }), agent({ trigger: { event: "pr_merged", base: "main" } })]) {
      const d = mergedDeps({}, [a]);
      await coordinateWebhook(d, merged());
      expect(triggers(d), JSON.stringify(a)).toEqual([]);
    }
  });

  it("one agent's failed hand-off is logged with its id and the PR, and the next agent still gets its turn", async () => {
    const forward = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue({ outcome: "applied" });
    const d = mergedDeps({ forward }, [agent(), agent({ id: "made-up-too" })]);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await coordinateWebhook(d, merged());
    expect(forward).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`PR #50 to ${ID} failed`), expect.any(Error));
    error.mockRestore();
  });
});

const trigger = (pr: number, deliveryId = `d-${pr}`) =>
  input({ deliveryId, issueNumber: HOME, payload: { action: "orchestrator.agent_triggered", agent: ID, agentTrigger: { pr, title: "t" } } });

describe("the home issue's fire", () => {
  const homeDeps = (over: Partial<Deps> = {}) =>
    fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_AGENT]), agentConfig: vi.fn(async () => agent()), agentSwitchedOn: vi.fn(async () => true), ...over });

  it("fires the agent's run, naming the PR", async () => {
    const d = homeDeps();
    expect(await coordinateWebhook(d, trigger(50))).toMatchObject({ outcome: "applied", event: "agent_triggered" });
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, HOME, ROUTINES.AGENT, ID, { pr: 50 }, true);
    expect(await d.getPendingFire()).toMatchObject({ run: ROUTINES.AGENT, agent: ID, trigger: { pr: 50 } });
  });

  it("one fire per PR: the same merge under another delivery id fires nothing more", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50, "d-a"));
    expect(await coordinateWebhook(d, trigger(50, "d-b"))).toEqual({ outcome: "deduped" });
    await d.clearPendingFire(); // the first run ended
    await coordinateWebhook(d, trigger(51, "d-d")); // another PR is its own fire
    expect(d.fireRoutine).toHaveBeenCalledTimes(2);
  });

  it("the same delivery id twice is caught by the delivery's own dedupe", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50, "d-a"));
    expect(await coordinateWebhook(d, trigger(50, "d-a"))).toEqual({ outcome: "deduped" });
    expect(d.fireRoutine).toHaveBeenCalledTimes(1);
  });

  it(`keeps the last ${MAX_TRIGGERED}: the oldest is forgotten, so it fires again`, async () => {
    const d = homeDeps();
    for (let pr = 1; pr <= MAX_TRIGGERED + 1; pr++) {
      await coordinateWebhook(d, trigger(pr));
      await d.clearPendingFire(); // each run ends before the next merge
    }
    expect(await d.getTriggered(ID)).toHaveLength(MAX_TRIGGERED);
    await coordinateWebhook(d, trigger(1, "again"));
    expect(d.fireRoutine).toHaveBeenCalledTimes(MAX_TRIGGERED + 2);
  });

  it("a fire that fails isn't remembered as fired, and stays held for the next pass", async () => {
    const fireRoutine = vi.fn().mockRejectedValueOnce(new Error("503")).mockResolvedValue(undefined);
    const d = homeDeps({ fireRoutine });
    await expect(coordinateWebhook(d, trigger(50))).rejects.toThrow("503");
    expect(await d.getTriggered(ID)).toEqual([]);
    expect(await d.getHeld(ID)).toEqual([{ pr: 50, title: "t" }]); // not lost: nothing redelivers an internal hand-off
    expect(await releaseHeld(d, trigger(50, ""), [LABELS.AI_AGENT], ID)).toEqual([{ pr: 50, title: "t" }]);
    expect(fireRoutine).toHaveBeenCalledTimes(2);
  });

  it("a fire the rules don't apply (the home issue is on another loop) is held, not lost, and fires once it is back", async () => {
    let labels: string[] = [LABELS.AI_READY];
    const d = homeDeps({ getLabels: vi.fn(async () => labels) });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await coordinateWebhook(d, trigger(50, "d-a"))).toMatchObject({ outcome: "held" });
    expect(await d.getTriggered(ID)).toEqual([]);
    expect(await d.getHeld(ID)).toEqual([{ pr: 50, title: "t" }]);
    labels = [LABELS.AI_AGENT];
    expect(await releaseHeld(d, trigger(50, ""), labels, ID)).toEqual([{ pr: 50, title: "t" }]);
    error.mockRestore();
  });

  it("in shadow mode nothing is fired and nothing remembered, so enforcing later still fires it", async () => {
    let enforced = false;
    const d = homeDeps({ enforced: () => enforced });
    expect(await coordinateWebhook(d, trigger(50, "d-a"))).toMatchObject({ outcome: "applied" });
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(await d.getTriggered(ID)).toEqual([]);
    await d.clearPendingFire(); // shadow mode's own bookkeeping, not a run
    enforced = true;
    expect(await coordinateWebhook(d, trigger(50, "d-b"))).toMatchObject({ outcome: "applied" });
    expect(d.fireRoutine).toHaveBeenCalledTimes(1);
  });

  it("a triggered run's outcome is remembered like any run's, so its second carrier is deduped", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50, "d-a"));
    const pending = await d.getPendingFire();
    const reported = { routine: ROUTINES.AGENT, outcome: "agent_noop" };
    await d.clearPendingFire();
    await rememberApplied(d, reported, pending);
    expect(await alreadyApplied(d, reported)).toBe(true);
  });

  it.each([
    ["the switch is off", { agentSwitchedOn: vi.fn(async () => false) }],
    ["the trigger has gone from agents.json", { agentConfig: vi.fn(async () => agent({ trigger: undefined })) }],
    ["the agent isn't in agents.json", { agentConfig: vi.fn(async () => null) }],
  ])("fires nothing when %s", async (_name, over) => {
    const d = homeDeps(over);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await coordinateWebhook(d, trigger(50))).toEqual({ outcome: "no_event" });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("PR #50"));
    expect(d.fireRoutine).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("on an issue that isn't an agent's home, the rules don't apply it: nothing fires", async () => {
    const d = homeDeps({ getLabels: vi.fn(async () => [LABELS.AI_READY]) });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await coordinateWebhook(d, trigger(50))).toMatchObject({ outcome: "held" });
    expect(d.fireRoutine).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

describe("the fire budget", () => {
  let wait: string | null;
  let labels: string[];
  const homeDeps = (over: Partial<Deps> = {}) => {
    wait = "2 or more builds in flight";
    labels = [LABELS.AI_AGENT];
    return fakeDeps({
      getLabels: vi.fn(async () => labels),
      agentConfig: vi.fn(async () => agent()),
      agentSwitchedOn: vi.fn(async () => true),
      fireBudget: vi.fn(async () => wait),
      ...over,
    });
  };
  const release = (d: Deps) => releaseHeld(d, input({ deliveryId: "", issueNumber: HOME, payload: { action: "orchestrator.agent_held_release", agent: ID } }), labels, ID);
  const skipped = (d: Deps) => (d.logTransition as ReturnType<typeof vi.fn>).mock.calls.map(([r]) => r).filter((r) => r.event === "agent_skipped");
  const fired = (d: Deps) => (d.fireRoutine as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[5]);
  const quiet = () => vi.spyOn(console, "error").mockImplementation(() => undefined);

  it("over budget: holds the trigger, fires nothing, and logs it once as skipped", async () => {
    const d = homeDeps();
    expect(await coordinateWebhook(d, trigger(50))).toEqual({ outcome: "held", reason: "2 or more builds in flight" });
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(await d.getHeld(ID)).toEqual([{ pr: 50, title: "t" }]);
    expect(await d.getTriggered(ID)).toEqual([]);
    expect(skipped(d)).toHaveLength(1);
    expect(skipped(d)[0]).toMatchObject({ issueNumber: 0, droppedReason: "2 or more builds in flight", run: ROUTINES.AGENT });
    await release(d); // still over budget: no second log
    expect(skipped(d)).toHaveLength(1);
  });

  it("the next pass fires a held trigger once the budget allows, and once only", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50));
    expect(await release(d)).toEqual([]);
    wait = null;
    expect(await release(d)).toEqual([{ pr: 50, title: "t" }]);
    expect(fired(d)).toEqual([{ pr: 50 }]);
    expect(await d.getHeld(ID)).toEqual([]);
    expect(await d.getTriggered(ID)).toEqual([50]);
    expect(await release(d)).toEqual([]);
    expect(d.fireRoutine).toHaveBeenCalledTimes(1);
  });

  it("a repeat of a held PR isn't held twice, and a fired one isn't held at all", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50, "d-a"));
    expect(await coordinateWebhook(d, trigger(50, "d-b"))).toEqual({ outcome: "deduped" });
    expect(await d.getHeld(ID)).toHaveLength(1);
    wait = null;
    await release(d);
    expect(await coordinateWebhook(d, trigger(50, "d-c"))).toEqual({ outcome: "deduped" });
    expect(await d.getHeld(ID)).toEqual([]);
  });

  it("fires held triggers oldest first, one per run: the next waits for the run's end", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50));
    await coordinateWebhook(d, trigger(51));
    await coordinateWebhook(d, trigger(52));
    wait = null;
    expect((await release(d)).map((h) => h.pr)).toEqual([50]);
    expect((await release(d)).map((h) => h.pr), "run 50 is still out").toEqual([]);
    await d.clearPendingFire();
    expect((await release(d)).map((h) => h.pr)).toEqual([51]);
    await d.clearPendingFire();
    expect((await release(d)).map((h) => h.pr)).toEqual([52]);
    expect(fired(d)).toEqual([{ pr: 50 }, { pr: 51 }, { pr: 52 }]);
    expect(await d.getHeld(ID)).toEqual([]);
  });

  it("a new trigger waits behind an older held one, even when the budget now allows: the older fires, the new one is held for its run", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50));
    wait = null;
    expect(await coordinateWebhook(d, trigger(51))).toEqual({ outcome: "held", reason: "an agent run is already out on this home issue" });
    expect(fired(d)).toEqual([{ pr: 50 }]);
    expect(await d.getHeld(ID)).toEqual([{ pr: 51, title: "t" }]);
  });

  it("a trigger while a run is out is held and doesn't fire, and fires once the run's end releases it", async () => {
    const d = homeDeps();
    wait = null;
    await coordinateWebhook(d, trigger(50));
    expect(await coordinateWebhook(d, trigger(51))).toMatchObject({ outcome: "held" });
    expect(fired(d)).toEqual([{ pr: 50 }]);
    expect(skipped(d)).toHaveLength(1);
    expect(skipped(d)[0]).toMatchObject({ droppedReason: "an agent run is already out on this home issue" });
    await d.clearPendingFire();
    await releaseAfterRun(d, input({ deliveryId: "", issueNumber: HOME, payload: { action: "orchestrator.agent_held_release", agent: ID } }), labels, ID);
    expect(fired(d)).toEqual([{ pr: 50 }, { pr: 51 }]);
    expect(await d.getHeld(ID)).toEqual([]);
  });

  const pendingAgentFire = (over: object = {}) => ({ owner: OWNER, repo: REPO, issueNumber: HOME, run: ROUTINES.AGENT, agent: ID, ...over });

  it.each([
    ["a scheduled run", {}],
    ["a fire waiting out a rate limit", { deferUntil: Date.now() + 60_000 }],
  ])("%s that is out holds a trigger too", async (_name, over) => {
    const d = homeDeps();
    wait = null;
    await d.setPendingFire(pendingAgentFire(over));
    expect(await coordinateWebhook(d, trigger(50))).toMatchObject({ outcome: "held" });
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it("an unwatched fire (a discussion's answer) isn't a run out: nothing expires it, so it mustn't block", async () => {
    const d = homeDeps();
    wait = null;
    await d.setPendingFire(pendingAgentFire({ unwatched: true }));
    expect(await coordinateWebhook(d, trigger(50))).toMatchObject({ outcome: "applied" });
    expect(fired(d)).toEqual([{ pr: 50 }]);
  });

  it("a run long past its watchdog's due time isn't waited for, and says so", async () => {
    const d = homeDeps();
    wait = null;
    const error = quiet();
    await d.setPendingFire(pendingAgentFire({ dueAt: Date.now() - 60 * 60_000 }));
    expect(await coordinateWebhook(d, trigger(50))).toMatchObject({ outcome: "applied" });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("long past its watchdog"));
    error.mockRestore();
  });

  it("releasing after a run that left nothing held fires nothing", async () => {
    const d = homeDeps();
    wait = null;
    expect(await releaseAfterRun(d, input({ deliveryId: "", issueNumber: HOME, payload: { action: "x", agent: ID } }), labels, ID)).toBeNull();
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it("a failing release is contained", async () => {
    const d = homeDeps({ getHeld: vi.fn().mockRejectedValue(new Error("storage")) });
    const error = quiet();
    await expect(releaseAfterRun(d, input({ deliveryId: "", issueNumber: HOME, payload: { action: "x", agent: ID } }), labels, ID)).resolves.toBeNull();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("releasing"), "storage");
    error.mockRestore();
  });

  it("a release that throws after its fire went out still returns the new run's firedAt", async () => {
    const d = homeDeps();
    wait = null;
    await coordinateWebhook(d, trigger(50));
    await coordinateWebhook(d, trigger(51));
    await d.clearPendingFire();
    // The fire stamps its pending fire with a firedAt (the test double doesn't); then the write after it throws.
    const setHeld = vi.spyOn(d, "setHeld").mockImplementationOnce(async () => {
      const pending = await d.getPendingFire();
      if (pending) await d.setPendingFire({ ...pending, firedAt: 1234 });
      throw new Error("storage");
    });
    const error = quiet();
    const next = await releaseAfterRun(d, input({ deliveryId: "", issueNumber: HOME, payload: { action: "x", agent: ID } }), labels, ID);
    expect(fired(d)).toEqual([{ pr: 50 }, { pr: 51 }]);
    expect(next).toBe(1234);
    setHeld.mockRestore();
    error.mockRestore();
  });

  it("a held trigger whose switch has gone by the next pass is dropped with a log line, not fired", async () => {
    let on = true;
    const d = homeDeps({ agentSwitchedOn: vi.fn(async () => on) });
    const error = quiet();
    await coordinateWebhook(d, trigger(50));
    on = false;
    wait = null;
    expect(await release(d)).toEqual([]);
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(await d.getHeld(ID)).toEqual([]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("PR #50"));
    error.mockRestore();
  });

  it(`keeps at most ${MAX_TRIGGERED} held, the newest`, async () => {
    const d = homeDeps();
    const error = quiet();
    for (let pr = 1; pr <= MAX_TRIGGERED + 1; pr++) await coordinateWebhook(d, trigger(pr));
    const held = await d.getHeld(ID);
    expect(held).toHaveLength(MAX_TRIGGERED);
    expect(held[0]?.pr).toBe(2);
    error.mockRestore();
  });

  it("a budget that can't be read holds the trigger and logs why, so the next pass retries it", async () => {
    const d = homeDeps({ fireBudget: vi.fn().mockRejectedValue(new Error("503")) });
    expect(await coordinateWebhook(d, trigger(50))).toEqual({ outcome: "held", reason: "fire budget unreadable: 503" });
    expect(await d.getHeld(ID)).toEqual([{ pr: 50, title: "t" }]);
    expect(skipped(d)[0]).toMatchObject({ droppedReason: "fire budget unreadable: 503" });
    expect(d.fireRoutine).not.toHaveBeenCalled();
    (d.fireBudget as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    expect(await release(d)).toEqual([{ pr: 50, title: "t" }]);
  });

  it("the Scheduler's pass logs an unreadable budget too, not only the first delivery", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50)); // held over budget
    (d.fireBudget as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("503"));
    const error = quiet();
    expect(await release(d)).toEqual([]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("fire budget unreadable: 503"));
    expect(await d.getHeld(ID)).toEqual([{ pr: 50, title: "t" }]);
    error.mockRestore();
  });

  it("a held trigger the rules reject stays held and blocks none behind it", async () => {
    const d = homeDeps();
    const error = quiet();
    await coordinateWebhook(d, trigger(50)); // held over budget
    wait = null;
    labels = [LABELS.AI_READY]; // the home issue is on another loop now: the fire isn't applied
    expect(await release(d)).toEqual([]);
    expect(await d.getHeld(ID)).toEqual([{ pr: 50, title: "t" }]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("PR #50 not fired"));
    labels = [LABELS.AI_AGENT];
    expect(await release(d)).toEqual([{ pr: 50, title: "t" }]);
    error.mockRestore();
  });

  it("a fresh trigger behind a rejected older one stays held, and its result is its own", async () => {
    const d = homeDeps();
    const error = quiet();
    await coordinateWebhook(d, trigger(50));
    wait = null;
    labels = [LABELS.AI_READY];
    expect(await coordinateWebhook(d, trigger(51, "d-b"))).toMatchObject({ outcome: "held" });
    expect((await d.getHeld(ID)).map((h) => h.pr)).toEqual([50, 51]);
    labels = [LABELS.AI_AGENT];
    expect((await release(d)).map((h) => h.pr)).toEqual([50]); // one run at a time: 51 waits for 50's end
    expect((await d.getHeld(ID)).map((h) => h.pr)).toEqual([51]);
    error.mockRestore();
  });

  it("a fire that throws keeps it and the rest held", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50));
    await coordinateWebhook(d, trigger(51));
    await coordinateWebhook(d, trigger(52));
    wait = null;
    (d.fireRoutine as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("503"));
    await expect(release(d)).rejects.toThrow("503");
    expect(await d.getTriggered(ID)).toEqual([]);
    expect((await d.getHeld(ID)).map((h) => h.pr)).toEqual([50, 51, 52]);
  });

  it("in shadow mode nothing is held or checked", async () => {
    const d = homeDeps({ enforced: () => false });
    await coordinateWebhook(d, trigger(50));
    expect(d.fireBudget).not.toHaveBeenCalled();
    expect(await d.getHeld(ID)).toEqual([]);
  });
});

describe("a failing agent hand-off", () => {
  it("doesn't cost the merged PR's close handling", async () => {
    const d = mergedDeps({ agentsConfig: vi.fn().mockRejectedValue(new Error("agents.json unreadable")) });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(coordinateWebhook(d, merged())).resolves.toBeDefined();
    expect(d.recordStatus).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: "gone" }));
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`${OWNER}/${REPO}#50`), "agents.json unreadable");
    error.mockRestore();
  });
});

describe("the fire text", () => {
  it("of a raise run names the agent, the repo and the PR, and no issue number; nothing glued to the repo's name", () => {
    const text = dispatchText("agent", OWNER, REPO, null, "tok.sig", undefined, ID);
    expect(text).toContain(`: route=agent agent=${ID} repo=${OWNER}/${REPO} (no issue number: raise mode). `);
    expect(text).not.toMatch(/number=|for that number|Re-check/);
    expect(text).toContain("log_token=tok.sig ");
    expect(dispatchText("agent", OWNER, REPO, null, undefined, undefined, ID, { pr: 50 })).toContain(`repo=${OWNER}/${REPO} pr=50 (no issue number`);
  });

  it("names the PR after the number, only when there is a trigger", () => {
    expect(dispatchText("agent", OWNER, REPO, HOME, undefined, undefined, ID, { pr: 50 })).toContain(`route=agent agent=${ID} repo=${OWNER}/${REPO} number=${HOME} pr=50.`);
    expect(dispatchText("agent", OWNER, REPO, HOME, undefined, undefined, ID)).not.toContain("pr=");
  });
});
