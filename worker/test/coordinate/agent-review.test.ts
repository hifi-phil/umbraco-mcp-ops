// The specialist agents a review-loop fire names (23-specialist-agents.md, #705).
import { describe, expect, it, vi } from "vitest";
import type { Agent } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { coordinateReconcile, coordinateWatchdogExpired, coordinateWebhook, FireRateLimited, type Deps } from "../../src/coordinate";
import { fakeDeps, input } from "./helpers";

const REF = ["hifi-phil", "umbraco-mcp-ops", 412] as const;
const PLAIN_FIRE = [...REF, ROUTINES.REVIEW_LOOP];
const fireWith = (...agents: string[]) => [...REF, ROUTINES.REVIEW_LOOP, undefined, agents];

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({ id, schedule: null, hooks: ["review"], paths: ["**/*.md"], budget: {}, ...over });
const green = () => input({ payload: { action: "check_suite.completed", check_suite: { status: "completed", conclusion: "success" } } });

function reviewing(agents: Agent[], files: string[], over: Partial<Deps> = {}) {
  const d = fakeDeps({
    getLabels: vi.fn(async () => [LABELS.AI_REVIEWING]),
    agentsSwitchedOn: vi.fn(async () => agents),
    getChangedFiles: vi.fn(async () => files),
    ...over,
  });
  return { d, fires: () => vi.mocked(d.fireRoutine).mock.calls };
}

describe("the agents a review-loop fire names", () => {
  it("none switched on: fires as before, and GitHub isn't asked what the PR changes", async () => {
    const { d, fires } = reviewing([], ["README.md"]);
    await coordinateWebhook(d, green());
    expect(fires()).toEqual([PLAIN_FIRE]);
    expect(d.getChangedFiles).not.toHaveBeenCalled();
    expect(await d.getPendingFire()).not.toHaveProperty("agents");
  });

  it("switched on, but with no path that matches, no review hook, or another base: fires as before", async () => {
    const { d, fires } = reviewing([agent("one"), agent("two", { hooks: ["raise"], paths: ["**"] }), agent("three", { paths: ["**"], base: "v*/dev" })], ["src/a.ts"]);
    await coordinateWebhook(d, green());
    expect(fires()).toEqual([PLAIN_FIRE]);
    expect(vi.mocked(d.logTransition).mock.calls.at(-1)![0].toEffect).toBe(JSON.stringify({ kind: "noop" }));
  });

  it("two match: one fire naming both, in the file's order, and the log says which", async () => {
    const { d, fires } = reviewing([agent("zed"), agent("skipped", { paths: ["x"] }), agent("alpha", { base: "de*" })], ["src/a.ts", "docs/b.md"]);
    await coordinateWebhook(d, green());
    expect(fires()).toEqual([fireWith("zed", "alpha")]);
    expect(d.logTransition).toHaveBeenCalledWith(
      expect.objectContaining({ event: EVENTS.REVIEW_CI_PASSED, run: ROUTINES.REVIEW_LOOP, toEffect: JSON.stringify({ kind: "noop", agents: ["zed", "alpha"] }) }),
    );
  });

  it("the label's own fire and the sweep's name them too", async () => {
    const label = reviewing([agent("one")], ["a.md"]);
    await coordinateWebhook(label.d, input({ payload: { action: "pull_request.labeled", label: { name: LABELS.AI_REVIEWING }, sender: { login: "a-person", type: "User" } } }));
    expect(label.fires()).toEqual([fireWith("one")]);

    const swept = reviewing([agent("one")], ["a.md"]);
    await coordinateReconcile(swept.d, { owner: REF[0], repo: REF[1], issueNumber: REF[2] }, { enforced: true });
    expect(swept.fires()).toEqual([fireWith("one")]);
  });

  it("a rate-limited fire names them when it is sent, and so does the watchdog's retry", async () => {
    const fireRoutine = vi.fn<Deps["fireRoutine"]>().mockRejectedValueOnce(new FireRateLimited("429", 5000)).mockResolvedValue(undefined);
    const { d, fires } = reviewing([agent("one")], ["a.md"], { fireRoutine, watchdogRetry: true });
    await coordinateWebhook(d, green());
    expect(await coordinateWatchdogExpired(d)).toMatchObject({ outcome: "deferred_fire_sent" });
    expect(await coordinateWatchdogExpired(d)).toMatchObject({ outcome: "retried" });
    expect(fires()).toEqual([fireWith("one"), fireWith("one"), fireWith("one")]);
  });

  it("the PR's files can't be read: nothing fires, and the delivery fails so it's tried again", async () => {
    const { d, fires } = reviewing([agent("one")], [], { getChangedFiles: vi.fn(async () => Promise.reject(new Error("GitHub 502"))) });
    await expect(coordinateWebhook(d, green())).rejects.toThrow("GitHub 502");
    expect(fires()).toEqual([]);
    expect(await d.getPendingFire()).toBeNull();
    expect(d.unmarkSeenDelivery).toHaveBeenCalled();
  });

  it("the PR's details can't be read: nothing fires, and the delivery fails so it's tried again", async () => {
    const { d, fires } = reviewing([agent("one")], ["a.md"], { getPullDetails: vi.fn(async () => Promise.reject(new Error("GitHub 502"))) });
    await expect(coordinateWebhook(d, green())).rejects.toThrow("GitHub 502");
    expect(fires()).toEqual([]);
    expect(d.unmarkSeenDelivery).toHaveBeenCalled();
  });
});
