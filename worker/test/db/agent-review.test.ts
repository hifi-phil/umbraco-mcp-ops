// The specialist agent a review names, end to end inside the Worker
// (agent-world.ts): the switches in the database, agents.json and the issues
// from GitHub, and the fire text. See 23-specialist-agents.md.
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentControl, agentMarker } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { OWNER, REPO, world, type Item } from "./agent-world";

const PR = 9;
const RAISED = 100;
const FIRED = `route=review-loop repo=${OWNER}/${REPO} number=${PR}`;
const AGENTS = JSON.stringify([
  { id: "zed", hooks: ["review"] },
  { id: "alpha", hooks: ["raise"] },
]);

afterEach(() => vi.unstubAllGlobals());

/** A green PR in review closing issue #100, which `issue` describes (none: the PR closes nothing). */
async function review(issue: Partial<Item> | null, { on = [] as string[], off = [] as string[], prAgent = null as string | null, issueAgent = null as string | null } = {}) {
  const items: Item[] = [{ number: PR, labels: [LABELS.AI_REVIEWING], body: issue ? `Closes #${RAISED}` : "No issue." }];
  if (issue) items.push({ number: RAISED, labels: [], ...issue });
  const w = world(items);
  Object.assign(w, { agentsJson: AGENTS, green: true });
  for (const id of on) await w.control(agentControl(id), true);
  for (const id of off) await w.control(agentControl(id), false);
  // The name the DOs keep (the issue's from its raise, the PR's from the build's report).
  if (prAgent) w.item(PR).store.set("reviewAgent", prAgent);
  if (issueAgent) w.item(RAISED).store.set("reviewAgent", issueAgent);
  const res = await w.item(PR).it.fetch(
    new Request("https://issue-coordinator/", {
      method: "POST",
      body: JSON.stringify({ deliveryId: "d1", owner: OWNER, repo: REPO, issueNumber: PR, payload: { action: "check_suite.completed", check_suite: { status: "completed", conclusion: "success" } } }),
    }),
  );
  expect(res.status).toBe(200);
  return w;
}

const raisedBy = (id: string, user = "the-app[bot]"): Partial<Item> => ({ body: `The plan.\n\n${agentMarker(id)}`, user: { login: user } });

describe("a review-loop fire", () => {
  it("a PR closing an issue whose DO names a switched-on agent with the review hook names that agent", async () => {
    expect((await review(raisedBy("zed"), { on: ["zed", "alpha"], issueAgent: "zed" })).fires).toEqual([`${FIRED.replace("repo=", "agent=zed repo=")}`]);
  });

  it("no agent otherwise: no issue, no switch row for the repo, or without the review hook", async () => {
    expect((await review(null, { on: ["zed"] })).fires).toEqual([FIRED]);
    expect((await review(raisedBy("zed"), { on: [], issueAgent: "zed" })).fires).toEqual([FIRED]);
    expect((await review(raisedBy("alpha"), { on: ["alpha"], issueAgent: "alpha" })).fires).toEqual([FIRED]);
  });

  it("an App-opened closing issue with the marker but no name in its DO gets no specialist", async () => {
    expect((await review(raisedBy("zed"), { on: ["zed"] })).fires).toEqual([FIRED]);
  });

  it("the name in the PR's DO names the agent with the marker and the closing reference both gone", async () => {
    const w = await review(null, { on: ["zed"], prAgent: "zed" });
    expect(w.fires).toEqual([`${FIRED.replace("repo=", "agent=zed repo=")}`]);
  });

  it("the name in the closing issue's DO names the agent after a person edited the marker out", async () => {
    const edited: Partial<Item> = { body: "Rewritten, no marker.", user: { login: "a-person" } };
    expect((await review(edited, { on: ["zed"], issueAgent: "zed" })).fires).toEqual([`${FIRED.replace("repo=", "agent=zed repo=")}`]);
  });

  it("a kept name with no switch row for the repo, or without the review hook, gets no review", async () => {
    expect((await review(null, { on: [], prAgent: "zed" })).fires).toEqual([FIRED]);
    expect((await review(null, { on: ["alpha"], prAgent: "alpha" })).fires).toEqual([FIRED]);
  });

  it("a switch turned off still gets the review: a kept name whose agent has the review hook is named (switch row written, enabled = 0)", async () => {
    const named = `${FIRED.replace("repo=", "agent=zed repo=")}`;
    expect((await review(null, { off: ["zed"], prAgent: "zed" })).fires).toEqual([named]);
    expect((await review(raisedBy("zed"), { off: ["zed"], issueAgent: "zed" })).fires).toEqual([named]);
  });

  it("an item's DO saves and reads its agent without waiting in its queue (/review-agent)", async () => {
    const w = world([{ number: PR, labels: [] }]);
    const ask = async (body: object) => w.item(PR).it.fetch(new Request("https://issue-coordinator/review-agent", { method: "POST", body: JSON.stringify(body) }));
    expect(await (await ask({})).json()).toEqual({ agent: null });
    expect(await (await ask({ agent: "zed" })).json()).toEqual({ agent: "zed" });
    expect(await (await ask({})).json()).toEqual({ agent: "zed" });
    expect((await ask({ agent: "" })).status).toBe(400);
    expect((await ask({ agent: 7 })).status).toBe(400);
    expect(w.item(PR).store.get("reviewAgent")).toBe("zed");
  });

  it("with no issue to read, agents.json isn't read", async () => {
    expect((await review(null, { on: ["zed"] })).agentsReads).toEqual([]);
  });
});
