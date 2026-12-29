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
async function review(issue: Partial<Item> | null, { on = [] as string[] } = {}) {
  const items: Item[] = [{ number: PR, labels: [LABELS.AI_REVIEWING], body: issue ? `Closes #${RAISED}` : "No issue." }];
  if (issue) items.push({ number: RAISED, labels: [], ...issue });
  const w = world(items, await appEnv());
  Object.assign(w, { agentsJson: AGENTS, green: true });
  for (const id of on) await w.control(agentControl(id), true);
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

  it("with no issue to read, agents.json isn't read", async () => {
    expect((await review(null, { on: ["zed"] })).agentsReads).toEqual([]);
  });
});
