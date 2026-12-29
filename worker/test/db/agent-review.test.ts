// The specialist agent a review names, end to end inside the Worker
// (agent-world.ts): the switches in the database, agents.json and the issues
// from GitHub, and the fire text. See 23-specialist-agents.md.
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentControl, homeMarker } from "@orchestrator/graph/agents";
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

// The marker counts only in an issue the App opened, so the coordinator needs the App's login.
async function appEnv() {
  const { privateKey } = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign"]);
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey));
  const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
  return { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: pem };
}

/** A green PR in review closing issue #100, which `issue` describes (none: the PR closes nothing). */
async function review(issue: Partial<Item> | null, { on = [] as string[], prAgent = null as string | null, issueAgent = null as string | null } = {}) {
  const items: Item[] = [{ number: PR, labels: [LABELS.AI_REVIEWING], body: issue ? `Closes #${RAISED}` : "No issue." }];
  if (issue) items.push({ number: RAISED, labels: [], ...issue });
  const w = world(items, await appEnv());
  Object.assign(w, { agentsJson: AGENTS, green: true });
  for (const id of on) await w.control(agentControl(id), true);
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

const byAgent = (id: string, user = "the-app[bot]"): Partial<Item> => ({ body: `The plan.\n\n${homeMarker(id)}`, user: { login: user } });

describe("a review-loop fire", () => {
  it("a PR closing an issue the App raised for a switched-on agent with the review hook names that agent", async () => {
    expect((await review(byAgent("zed"), { on: ["zed", "alpha"] })).fires).toEqual([`${FIRED.replace("repo=", "agent=zed repo=")}`]);
  });

  it("no agent otherwise: a person's issue, no issue, the agent off, or without the review hook", async () => {
    expect((await review(byAgent("zed", "a-person"), { on: ["zed"] })).fires).toEqual([FIRED]);
    expect((await review(null, { on: ["zed"] })).fires).toEqual([FIRED]);
    expect((await review(byAgent("zed"), { on: [] })).fires).toEqual([FIRED]);
    expect((await review(byAgent("alpha"), { on: ["alpha"] })).fires).toEqual([FIRED]);
  });

  it("the name in the PR's DO names the agent with the marker and the closing reference both gone", async () => {
    const w = await review(null, { on: ["zed"], prAgent: "zed" });
    expect(w.fires).toEqual([`${FIRED.replace("repo=", "agent=zed repo=")}`]);
  });

  it("the name in the closing issue's DO names the agent after a person edited the marker out", async () => {
    const edited: Partial<Item> = { body: "Rewritten, no marker.", user: { login: "a-person" } };
    expect((await review(edited, { on: ["zed"], issueAgent: "zed" })).fires).toEqual([`${FIRED.replace("repo=", "agent=zed repo=")}`]);
  });

  it("a kept name whose agent is off or has no review hook gets no review", async () => {
    expect((await review(null, { on: [], prAgent: "zed" })).fires).toEqual([FIRED]);
    expect((await review(null, { on: ["alpha"], prAgent: "alpha" })).fires).toEqual([FIRED]);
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
