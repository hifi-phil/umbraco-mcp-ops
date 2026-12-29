// A PR merged into the branch an agent's trigger names hands its home issue one
// agent_triggered per version line; the home issue fires it once per (PR, line).
// Every agent here is made up: nothing in the Worker names a real one.
import { describe, expect, it, vi } from "vitest";
import type { Agent } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { coordinateWebhook, releaseHeld, type Deps } from "../../src/coordinate";
import { MAX_TRIGGERED, SYNC_BRANCH } from "../../src/coordinate/agent-trigger";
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
  repos: { [`${OWNER}/${REPO}`]: { lines: ["v18", "v17"] } },
  ...over,
});

const merged = (pr: Record<string, unknown> = {}, deliveryId = "d-merge") =>
  input({
    deliveryId,
    issueNumber: 50,
    payload: { action: "pull_request.closed", pull_request: { merged: true, body: null, merge_commit_sha: "m", number: 50, title: "Add a tool", base_ref: "dev", head_ref: "feat/x", ...pr } },
  });
const mergedDeps = (over: Partial<Deps> = {}, a: Agent[] = [agent()]) =>
  fakeDeps({ anyAgentEverSet: vi.fn(async () => true), agentsConfig: vi.fn(async () => a), agentSwitchedOn: vi.fn(async () => true), agentHome: vi.fn(async () => HOME), ...over });
const triggers = (d: Deps) => (d.forward as ReturnType<typeof vi.fn>).mock.calls.filter(([, p]) => p.action === "orchestrator.agent_triggered");

describe("a PR merged into the trigger's base", () => {
  it("hands the home issue one agent_triggered per line, naming the PR, its title and the line", async () => {
    const d = mergedDeps();
    await coordinateWebhook(d, merged());
    expect(triggers(d)).toEqual([
      [{ owner: OWNER, repo: REPO, issueNumber: HOME }, { action: "orchestrator.agent_triggered", agent: ID, agentTrigger: { pr: 50, title: "Add a tool", line: "v18" } }, `d-merge:agent:${ID}:v18`],
      [{ owner: OWNER, repo: REPO, issueNumber: HOME }, { action: "orchestrator.agent_triggered", agent: ID, agentTrigger: { pr: 50, title: "Add a tool", line: "v17" } }, `d-merge:agent:${ID}:v17`],
    ]);
  });

  it.each([
    ["a merge into a line's branch (a port)", { base_ref: "v18/dev" }],
    ["a release (into main)", { base_ref: "main" }],
    ["the main -> dev sync PR", { head_ref: SYNC_BRANCH }],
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
    await coordinateWebhook(d, merged());
    expect(triggers(d)).toEqual([]);
  });

  it("fires nothing for an agent with no lines, no trigger, or another base", async () => {
    for (const a of [agent({ repos: {} }), agent({ repos: { [`${OWNER}/${REPO}`]: { lines: [] } } }), agent({ trigger: undefined }), agent({ trigger: { event: "pr_merged", base: "main" } })]) {
      const d = mergedDeps({}, [a]);
      await coordinateWebhook(d, merged());
      expect(triggers(d), JSON.stringify(a)).toEqual([]);
    }
  });
});

describe("the home issue's fire", () => {
  const trigger = (pr: number, line: string, deliveryId = `d-${pr}-${line}`) =>
    input({ deliveryId, issueNumber: HOME, payload: { action: "orchestrator.agent_triggered", agent: ID, agentTrigger: { pr, title: "t", line } } });
  const homeDeps = (over: Partial<Deps> = {}) =>
    fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_AGENT]), agentConfig: vi.fn(async () => agent()), agentSwitchedOn: vi.fn(async () => true), ...over });

  it("fires the agent's run, naming the PR and the line", async () => {
    const d = homeDeps();
    expect(await coordinateWebhook(d, trigger(50, "v18"))).toMatchObject({ outcome: "applied", event: "agent_triggered" });
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, HOME, ROUTINES.AGENT, ID, { pr: 50, line: "v18" });
    expect(await d.getPendingFire()).toMatchObject({ run: ROUTINES.AGENT, agent: ID, trigger: { pr: 50, line: "v18" } });
  });

  it("one fire per (PR, line): the same merge under another delivery id fires nothing more", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50, "v18", "d-a"));
    expect(await coordinateWebhook(d, trigger(50, "v18", "d-b"))).toEqual({ outcome: "deduped" });
    await coordinateWebhook(d, trigger(50, "v17", "d-c")); // another line is its own fire
    await coordinateWebhook(d, trigger(51, "v18", "d-d")); // so is another PR
    expect(d.fireRoutine).toHaveBeenCalledTimes(3);
  });

  it("the same delivery id twice is caught by the delivery's own dedupe", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50, "v18", "d-a"));
    expect(await coordinateWebhook(d, trigger(50, "v18", "d-a"))).toEqual({ outcome: "deduped" });
    expect(d.fireRoutine).toHaveBeenCalledTimes(1);
  });

  it(`keeps the last ${MAX_TRIGGERED}: the oldest is forgotten, so it fires again`, async () => {
    const d = homeDeps();
    for (let pr = 1; pr <= MAX_TRIGGERED + 1; pr++) await coordinateWebhook(d, trigger(pr, "v18"));
    expect(await d.getTriggered(ID)).toHaveLength(MAX_TRIGGERED);
    await coordinateWebhook(d, trigger(1, "v18", "again"));
    expect(d.fireRoutine).toHaveBeenCalledTimes(MAX_TRIGGERED + 2);
  });

  it("a fire that fails isn't remembered, so its redelivery fires again", async () => {
    const fireRoutine = vi.fn().mockRejectedValueOnce(new Error("503")).mockResolvedValue(undefined);
    const d = homeDeps({ fireRoutine });
    await expect(coordinateWebhook(d, trigger(50, "v18"))).rejects.toThrow("503");
    await coordinateWebhook(d, trigger(50, "v18"));
    expect(fireRoutine).toHaveBeenCalledTimes(2);
  });

  it("a fire the rules dropped isn't remembered, so a later one for the same PR and line still fires", async () => {
    let labels: string[] = [LABELS.AI_READY];
    const d = homeDeps({ getLabels: vi.fn(async () => labels) });
    expect(await coordinateWebhook(d, trigger(50, "v18", "d-a"))).toMatchObject({ outcome: "dropped_no_rule" });
    expect(await d.getTriggered(ID)).toEqual([]);
    labels = [LABELS.AI_AGENT];
    expect(await coordinateWebhook(d, trigger(50, "v18", "d-b"))).toMatchObject({ outcome: "applied" });
  });

  it("a fire the rules dropped is retried by a redelivery under the same delivery id", async () => {
    let labels: string[] = [LABELS.AI_READY];
    const d = homeDeps({ getLabels: vi.fn(async () => labels) });
    const id = `d-merge:agent:${ID}:v18`;
    expect(await coordinateWebhook(d, trigger(50, "v18", id))).toMatchObject({ outcome: "dropped_no_rule" });
    labels = [LABELS.AI_AGENT];
    expect(await coordinateWebhook(d, trigger(50, "v18", id))).toMatchObject({ outcome: "applied" });
  });

  it("in shadow mode nothing is fired and nothing remembered, so enforcing later still fires it", async () => {
    let enforced = false;
    const d = homeDeps({ enforced: () => enforced });
    expect(await coordinateWebhook(d, trigger(50, "v18", "d-a"))).toMatchObject({ outcome: "applied" });
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(await d.getTriggered(ID)).toEqual([]);
    enforced = true;
    expect(await coordinateWebhook(d, trigger(50, "v18", "d-b"))).toMatchObject({ outcome: "applied" });
    expect(d.fireRoutine).toHaveBeenCalledTimes(1);
  });

  it("two lines' outcomes are each applied: a triggered fire's outcome isn't remembered against the shared pending fire", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50, "v18", "d-a"));
    await coordinateWebhook(d, trigger(50, "v17", "d-b")); // replaces the first line's pending fire
    const pending = await d.getPendingFire();
    const reported = { routine: ROUTINES.AGENT, outcome: "agent_noop" };
    for (let line = 0; line < 2; line++) {
      expect(await alreadyApplied(d, reported), `line ${line}`).toBe(false);
      await rememberApplied(d, reported, pending);
      await d.clearPendingFire();
    }
  });

  it.each([
    ["the switch is off", { agentSwitchedOn: vi.fn(async () => false) }],
    ["the trigger has gone from agents.json", { agentConfig: vi.fn(async () => agent({ trigger: undefined })) }],
    ["the line has gone from the repo's lines", { agentConfig: vi.fn(async () => agent({ repos: { [`${OWNER}/${REPO}`]: { lines: ["v17"] } } })) }],
    ["the agent isn't in agents.json", { agentConfig: vi.fn(async () => null) }],
  ])("fires nothing when %s", async (_name, over) => {
    const d = homeDeps(over);
    expect(await coordinateWebhook(d, trigger(50, "v18"))).toEqual({ outcome: "no_event" });
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it("is dropped on an issue that isn't an agent's home", async () => {
    const d = homeDeps({ getLabels: vi.fn(async () => [LABELS.AI_READY]) });
    expect(await coordinateWebhook(d, trigger(50, "v18"))).toMatchObject({ outcome: "dropped_no_rule" });
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });
});

describe("the fire budget", () => {
  const trigger = (pr: number, line: string, deliveryId = `d-${pr}-${line}`) =>
    input({ deliveryId, issueNumber: HOME, payload: { action: "orchestrator.agent_triggered", agent: ID, agentTrigger: { pr, title: "t", line } } });
  let wait: string | null;
  const homeDeps = (over: Partial<Deps> = {}) => {
    wait = "2 or more builds in flight";
    return fakeDeps({
      getLabels: vi.fn(async () => [LABELS.AI_AGENT]),
      agentConfig: vi.fn(async () => agent()),
      agentSwitchedOn: vi.fn(async () => true),
      fireBudget: vi.fn(async () => wait),
      ...over,
    });
  };
  const release = (d: Deps) => releaseHeld(d, input({ deliveryId: "", issueNumber: HOME, payload: { action: "orchestrator.agent_held_release", agent: ID } }), [LABELS.AI_AGENT], ID);
  const skipped = (d: Deps) => (d.logTransition as ReturnType<typeof vi.fn>).mock.calls.map(([r]) => r).filter((r) => r.event === "agent_skipped");

  it("over budget: holds the trigger, fires nothing, and logs it once as skipped", async () => {
    const d = homeDeps();
    expect(await coordinateWebhook(d, trigger(50, "v18"))).toEqual({ outcome: "held", reason: "2 or more builds in flight" });
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(await d.getHeld(ID)).toEqual([{ pr: 50, title: "t", line: "v18" }]);
    expect(await d.getTriggered(ID)).toEqual([]);
    expect(skipped(d)).toHaveLength(1);
    expect(skipped(d)[0]).toMatchObject({ issueNumber: 0, droppedReason: "2 or more builds in flight", run: ROUTINES.AGENT });
    await release(d); // still over budget: no second log
    expect(skipped(d)).toHaveLength(1);
  });

  it("the next pass fires a held trigger once the budget allows, and once only", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50, "v18"));
    expect(await release(d)).toEqual([]);
    wait = null;
    expect(await release(d)).toEqual([{ pr: 50, title: "t", line: "v18" }]);
    expect(d.fireRoutine).toHaveBeenCalledTimes(1);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, HOME, ROUTINES.AGENT, ID, { pr: 50, line: "v18" });
    expect(await d.getHeld(ID)).toEqual([]);
    expect(await d.getTriggered(ID)).toEqual(["50:v18"]);
    expect(await release(d)).toEqual([]);
    expect(d.fireRoutine).toHaveBeenCalledTimes(1);
  });

  it("a repeat of a held key isn't held twice, and a fired one isn't held at all", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50, "v18", "d-a"));
    expect(await coordinateWebhook(d, trigger(50, "v18", "d-b"))).toEqual({ outcome: "deduped" });
    expect(await d.getHeld(ID)).toHaveLength(1);
    wait = null;
    await release(d);
    expect(await coordinateWebhook(d, trigger(50, "v18", "d-c"))).toEqual({ outcome: "deduped" });
    expect(await d.getHeld(ID)).toEqual([]);
  });

  it("fires held triggers one at a time, oldest first, checking the budget before each", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50, "v18"));
    await coordinateWebhook(d, trigger(50, "v17"));
    await coordinateWebhook(d, trigger(51, "v18"));
    const calls = (d.fireBudget as ReturnType<typeof vi.fn>).mock.calls.length;
    wait = null;
    (d.fireBudget as ReturnType<typeof vi.fn>).mockImplementation(async () => (d.fireRoutine as ReturnType<typeof vi.fn>).mock.calls.length >= 2 ? "a rate-limited fire is still waiting" : null);
    expect((await release(d)).map((h) => `${h.pr}:${h.line}`)).toEqual(["50:v18", "50:v17"]);
    expect((d.fireRoutine as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[5])).toEqual([{ pr: 50, line: "v18" }, { pr: 50, line: "v17" }]);
    expect(await d.getHeld(ID)).toEqual([{ pr: 51, title: "t", line: "v18" }]);
    expect((d.fireBudget as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(calls + 2);
  });

  it("a new trigger waits behind an older held one, even when the budget now allows", async () => {
    const d = homeDeps();
    await coordinateWebhook(d, trigger(50, "v18"));
    wait = null;
    expect(await coordinateWebhook(d, trigger(51, "v18"))).toMatchObject({ outcome: "applied" });
    expect((d.fireRoutine as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[5])).toEqual([{ pr: 50, line: "v18" }, { pr: 51, line: "v18" }]);
  });

  it("a held trigger whose switch has gone by the next pass is dropped, not fired", async () => {
    let on = true;
    const d = homeDeps({ agentSwitchedOn: vi.fn(async () => on) });
    await coordinateWebhook(d, trigger(50, "v18"));
    on = false;
    wait = null;
    expect(await release(d)).toEqual([]);
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(await d.getHeld(ID)).toEqual([]);
  });

  it(`keeps at most ${MAX_TRIGGERED} held, the newest`, async () => {
    const d = homeDeps();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (let pr = 1; pr <= MAX_TRIGGERED + 1; pr++) await coordinateWebhook(d, trigger(pr, "v18"));
    const held = await d.getHeld(ID);
    expect(held).toHaveLength(MAX_TRIGGERED);
    expect(held[0]!.pr).toBe(2);
    error.mockRestore();
  });

  it("a budget that can't be read fails the delivery, holding nothing", async () => {
    const d = homeDeps({ fireBudget: vi.fn().mockRejectedValue(new Error("503")) });
    await expect(coordinateWebhook(d, trigger(50, "v18"))).rejects.toThrow("503");
    expect(await d.getHeld(ID)).toEqual([]);
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it("in shadow mode nothing is held or checked", async () => {
    const d = homeDeps({ enforced: () => false });
    await coordinateWebhook(d, trigger(50, "v18"));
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
  it("names the PR and the line after the number, only when there is a trigger", () => {
    expect(dispatchText("agent", OWNER, REPO, HOME, undefined, undefined, ID, { pr: 50, line: "v18" })).toContain(`route=agent agent=${ID} repo=${OWNER}/${REPO} number=${HOME} pr=50 line=v18.`);
    expect(dispatchText("agent", OWNER, REPO, HOME, undefined, undefined, ID)).not.toContain("line=");
  });
});
