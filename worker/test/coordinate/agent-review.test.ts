// The specialist agent a review-loop fire names (23-specialist-agents.md, #705):
// the one that raised the issue the PR closes. Made-up agent ids throughout.
import { describe, expect, it, vi } from "vitest";
import { agentMarker, type Agent } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { coordinateReconcile, coordinateWatchdogExpired, coordinateWebhook, FireRateLimited, type Deps } from "../../src/coordinate";
import { fakeDeps, input } from "./helpers";

const REF = ["hifi-phil", "umbraco-mcp-ops", 412] as const;
const BOT = "the-app[bot]";
const PLAIN_FIRE = [...REF, ROUTINES.REVIEW_LOOP];
const fireWith = (agent: string) => [...REF, ROUTINES.REVIEW_LOOP, agent];

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({ id, schedule: null, hooks: ["review"], budget: {}, ...over });
const green = () => input({ payload: { action: "check_suite.completed", check_suite: { status: "completed", conclusion: "success" } } });

type Issue = { state: string; body: string; author: string | null };
const raised = (id: string, over: Partial<Issue> = {}): Issue => ({ state: "open", body: `The plan.\n\n${agentMarker(id)}`, author: BOT, ...over });
const closing = (n: number): Issue => ({ state: "open", body: `Closes #${n}`, author: "someone" });

/** A PR in review, with `issues` on GitHub by number (the PR itself is #412), the agents.json entries and the repo's switches.
 *  The agent's name is only ever in a DO: `own` is the PR's, `names` each issue's. An issue's body (its marker) names nothing. */
function reviewing({ issues, own = null, names = {}, agents = [agent("one")], on = ["one"], set = ["one"], over = {} }: { issues: Record<number, Issue>; own?: string | null; names?: Record<number, string>; agents?: Agent[]; on?: string[]; set?: string[]; over?: Partial<Deps> }) {
  const d = fakeDeps({
    getLabels: vi.fn(async () => [LABELS.AI_REVIEWING]),
    botLogin: async () => BOT,
    getIssue: vi.fn(async (_o: string, _r: string, n: number) => issues[n] ?? null),
    getReviewAgent: vi.fn(async () => own),
    reviewAgentOf: vi.fn(async (n: number) => names[n] ?? null),
    agentSwitchedOn: vi.fn(async (id: string) => on.includes(id)),
    anyAgentEverSet: vi.fn(async () => set.length > 0),
    agentConfig: vi.fn(async (id: string) => agents.find((a) => a.id === id) ?? null),
    ...over,
  });
  return { d, fires: () => vi.mocked(d.fireRoutine).mock.calls };
}

describe("the agent a review-loop fire names", () => {
  it("a PR closing an issue whose DO names an agent: the fire names that agent, and the log says which", async () => {
    const { d, fires } = reviewing({ issues: { 412: closing(7) }, names: { 7: "one" } });
    await coordinateWebhook(d, green());
    expect(fires()).toEqual([fireWith("one")]);
    expect(await d.getPendingFire()).toMatchObject({ run: ROUTINES.REVIEW_LOOP, reviewer: "one" });
    expect(d.logTransition).toHaveBeenCalledWith(
      expect.objectContaining({ event: EVENTS.REVIEW_CI_PASSED, run: ROUTINES.REVIEW_LOOP, toEffect: JSON.stringify({ kind: "noop", agent: "one" }) }),
    );
  });

  it("an agent switched off after it raised the issue: the PR built from it still gets that agent", async () => {
    const { d, fires } = reviewing({ issues: { 412: closing(7) }, names: { 7: "one" }, on: [], set: ["one"] });
    await coordinateWebhook(d, green());
    expect(fires()).toEqual([fireWith("one")]);
  });

  it("a repo whose only agent row is off: the lookup still happens", async () => {
    const { d } = reviewing({ issues: { 412: closing(7) }, names: { 7: "one" }, on: [], set: ["one"] });
    await coordinateWebhook(d, green());
    expect(d.anyAgentEverSet).toHaveBeenCalled();
    expect(d.getIssue).toHaveBeenCalled();
  });

  it("no agent row for the repo: no PR or issue is read, and the fire is the plain one", async () => {
    const { d, fires } = reviewing({ issues: { 412: closing(7) }, names: { 7: "one" }, on: [], set: [], over: { getIssue: vi.fn(async () => Promise.reject(new Error("GitHub 502"))) } });
    await coordinateWebhook(d, green());
    expect(d.getIssue).not.toHaveBeenCalled();
    expect(fires()).toEqual([PLAIN_FIRE]);
    expect(await d.getPendingFire()).not.toHaveProperty("reviewer");
  });

  it("a PR closing a person's issue (no name in its DO): no agent, even with the agent on", async () => {
    const { d, fires } = reviewing({ issues: { 412: closing(7), 7: { state: "open", body: "A person's.", author: "a-person" } } });
    await coordinateWebhook(d, green());
    expect(fires()).toEqual([PLAIN_FIRE]);
    expect(await d.getPendingFire()).not.toHaveProperty("reviewer");
    expect(vi.mocked(d.logTransition).mock.calls.at(-1)![0].toEffect).toBe(JSON.stringify({ kind: "noop" }));
  });

  it("an App-opened closing issue with the marker but no name in its DO: no agent", async () => {
    const { d, fires } = reviewing({ issues: { 412: closing(7), 7: raised("one") } });
    await coordinateWebhook(d, green());
    expect(fires()).toEqual([PLAIN_FIRE]);
    expect(await d.getPendingFire()).not.toHaveProperty("reviewer");
    expect(d.reviewAgentOf).toHaveBeenCalledWith(7);
  });

  it("an agent whose name is saved but has no review hook, or isn't in agents.json: no agent", async () => {
    for (const setup of [{ agents: [agent("one", { hooks: ["raise"] })] }, { agents: [] }]) {
      const { d, fires } = reviewing({ issues: { 412: closing(7) }, names: { 7: "one" }, ...setup });
      await coordinateWebhook(d, green());
      expect(fires()).toEqual([PLAIN_FIRE]);
    }
  });

  it("a PR that closes no issue: no agent, and GitHub isn't asked about anything else", async () => {
    const { d, fires } = reviewing({ issues: { 412: { state: "open", body: "No issue.", author: "someone" } } });
    await coordinateWebhook(d, green());
    expect(fires()).toEqual([PLAIN_FIRE]);
    expect(d.getIssue).toHaveBeenCalledTimes(1);
  });

  it("several closing issues: the first with a name that reviews, one agent", async () => {
    const issues = { 412: { state: "open", body: "Closes #7, closes #8, closes #9", author: "someone" } };
    const { d, fires } = reviewing({ issues, names: { 8: "two", 9: "one" }, agents: [agent("one"), agent("two")], on: ["one", "two"] });
    await coordinateWebhook(d, green());
    expect(fires()).toEqual([fireWith("two")]);
  });

  it("the label's own fire and the sweep's name it too", async () => {
    const setup = { issues: { 412: closing(7) }, names: { 7: "one" } };
    const label = reviewing(setup);
    await coordinateWebhook(label.d, input({ payload: { action: "pull_request.labeled", label: { name: LABELS.AI_REVIEWING }, sender: { login: "a-person", type: "User" } } }));
    expect(label.fires()).toEqual([fireWith("one")]);

    const swept = reviewing(setup);
    await coordinateReconcile(swept.d, { owner: REF[0], repo: REF[1], issueNumber: REF[2] }, { enforced: true });
    expect(swept.fires()).toEqual([fireWith("one")]);
  });

  it("a rate-limited fire names it when it is sent, and so does the watchdog's retry", async () => {
    const fireRoutine = vi.fn<Deps["fireRoutine"]>().mockRejectedValueOnce(new FireRateLimited("429", 5000)).mockResolvedValue(undefined);
    const { d, fires } = reviewing({ issues: { 412: closing(7) }, names: { 7: "one" }, over: { fireRoutine, watchdogRetry: true } });
    await coordinateWebhook(d, green());
    expect(await coordinateWatchdogExpired(d)).toMatchObject({ outcome: "deferred_fire_sent" });
    expect(await coordinateWatchdogExpired(d)).toMatchObject({ outcome: "retried" });
    expect(fires()).toEqual([fireWith("one"), fireWith("one"), fireWith("one")]);
  });

  it("the PR can't be read: nothing fires, and the delivery fails so it's tried again", async () => {
    const { d, fires } = reviewing({ issues: { 412: closing(7) }, names: { 7: "one" }, over: { getIssue: vi.fn(async () => Promise.reject(new Error("GitHub 502"))) } });
    await expect(coordinateWebhook(d, green())).rejects.toThrow("GitHub 502");
    expect(fires()).toEqual([]);
    expect(await d.getPendingFire()).toBeNull();
    expect(d.unmarkSeenDelivery).toHaveBeenCalled();

    const gone = reviewing({ issues: {} });
    await expect(coordinateWebhook(gone.d, green())).rejects.toThrow("PR not readable");
    expect(gone.fires()).toEqual([]);
    expect(gone.d.unmarkSeenDelivery).toHaveBeenCalled();
  });

  it("a closing issue's DO can't be read: nothing fires, and the delivery is tried again", async () => {
    const { d, fires } = reviewing({ issues: { 412: closing(7) }, over: { reviewAgentOf: vi.fn(async () => Promise.reject(new Error("DO 502"))) } });
    await expect(coordinateWebhook(d, green())).rejects.toThrow("DO 502");
    expect(fires()).toEqual([]);
    expect(d.unmarkSeenDelivery).toHaveBeenCalled();
  });

  it("only the first ten closing refs are read", async () => {
    const body = Array.from({ length: 30 }, (_, i) => `Closes #${100 + i}`).join(", ");
    const { d, fires } = reviewing({ issues: { 412: { state: "open", body, author: "someone" } } });
    await coordinateWebhook(d, green());
    expect(fires()).toEqual([PLAIN_FIRE]);
    expect(d.reviewAgentOf).toHaveBeenCalledTimes(10);
  });

  it("passes over a named agent with no review hook, to a later one that reviews, switch or not", async () => {
    const issues = { 412: { state: "open", body: "Closes #7, closes #8, closes #9", author: "someone" } };
    const agents = [agent("raise-only", { hooks: ["raise"] }), agent("one")];
    const { d, fires } = reviewing({ issues, names: { 8: "raise-only", 9: "one" }, agents, on: [] });
    await coordinateWebhook(d, green());
    expect(fires()).toEqual([fireWith("one")]);
  });

  it("agents.json can't be read: nothing fires, and the delivery fails so it's tried again", async () => {
    const { d, fires } = reviewing({ issues: { 412: closing(7) }, names: { 7: "one" }, over: { agentConfig: vi.fn(async () => Promise.reject(new Error("GitHub 502"))) } });
    await expect(coordinateWebhook(d, green())).rejects.toThrow("GitHub 502");
    expect(fires()).toEqual([]);
    expect(d.unmarkSeenDelivery).toHaveBeenCalled();
  });

  describe("the name kept in Durable Object storage", () => {
    // The name is the PR's own, or each closing issue's: editing the marker or the closing reference out changes nothing.
    it("the PR's own DO names the agent: no PR or issue is read, even with the closing reference gone", async () => {
      const { d, fires } = reviewing({ issues: { 412: { state: "open", body: "No reference.", author: "someone" } }, own: "one" });
      await coordinateWebhook(d, green());
      expect(fires()).toEqual([fireWith("one")]);
      expect(d.getIssue).not.toHaveBeenCalled();
      expect(d.reviewAgentOf).not.toHaveBeenCalled();
    });

    it("the PR's DO is empty: the closing issue's DO names it, whatever the issue's body or author says", async () => {
      const { d, fires } = reviewing({ issues: { 412: closing(7), 7: { state: "open", body: "Marker edited out.", author: "a-person" } }, names: { 7: "one" } });
      await coordinateWebhook(d, green());
      expect(fires()).toEqual([fireWith("one")]);
    });

    it("a name whose agent has no review hook gets no review, and is not replaced by a later source", async () => {
      for (const setup of [{ agents: [agent("one", { hooks: ["raise"] }), agent("two")], on: ["one", "two"] }]) {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const { d, fires } = reviewing({ issues: { 412: closing(7) }, names: { 7: "two" }, ...setup, own: "one" });
        await coordinateWebhook(d, green());
        expect(fires()).toEqual([PLAIN_FIRE]);
        expect(d.getIssue).not.toHaveBeenCalled();
        expect(String(warn.mock.calls[0]?.[0])).toContain("the PR's agent was passed over");
        warn.mockRestore();
      }
    });

    it("no agent row for the repo: the DOs aren't read either", async () => {
      const { d, fires } = reviewing({ issues: {}, on: [], set: [], own: "one" });
      await coordinateWebhook(d, green());
      expect(fires()).toEqual([PLAIN_FIRE]);
      expect(d.getReviewAgent).not.toHaveBeenCalled();
    });
  });

  describe("the skip log, when the repo has an agent but none is picked", () => {
    const skipped = async (setup: Parameters<typeof reviewing>[0]) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { d, fires } = reviewing(setup);
        await coordinateWebhook(d, green());
        expect(fires()).toEqual([PLAIN_FIRE]);
        return warn.mock.calls.map((c) => String(c[0]));
      } finally {
        warn.mockRestore();
      }
    };

    it.each([
      ["no closing issue", { issues: { 412: { state: "open", body: "No issue.", author: "someone" } } }, "closes no issue"],
      ["no name in any DO", { issues: { 412: closing(7), 7: raised("one") } }, "no closing issue has an agent's name saved"],
      ["no review hook", { issues: { 412: closing(7) }, names: { 7: "one" }, agents: [agent("one", { hooks: ["raise"] })] }, "#7: agent one has no review hook"],
    ] as const)("%s: logs the reason", async (_name, setup, reason) => {
      const logs = await skipped(setup as Parameters<typeof reviewing>[0]);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("specialist review skipped for hifi-phil/umbraco-mcp-ops#412");
      expect(logs[0]).toContain(reason);
    });

    it("no agent row for the repo: nothing is logged", async () => {
      expect(await skipped({ issues: { 412: closing(7) }, names: { 7: "one" }, on: [], set: [] })).toEqual([]);
    });

    it("an agent is picked: nothing is logged", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { d } = reviewing({ issues: { 412: closing(7) }, names: { 7: "one" } });
      await coordinateWebhook(d, green());
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });
});
