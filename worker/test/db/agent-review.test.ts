// The specialist agents a review names, end to end inside the Worker
// (agent-world.ts): the switches in the database, agents.json and the PR's
// files from GitHub, and the fire text. See 23-specialist-agents.md.
import { afterEach, describe, expect, it, vi } from "vitest";
import { agentControl } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { OWNER, REPO, world } from "./agent-world";

const PR = 9;
const FIRED = `route=review-loop repo=${OWNER}/${REPO} number=${PR}`;
const AGENTS = JSON.stringify([
  { id: "zed", hooks: ["review"], paths: ["**/*.md"] },
  { id: "alpha", hooks: ["raise", "review"], paths: ["docs/**"], base: "v*/dev" },
]);

afterEach(() => vi.unstubAllGlobals());

async function review(changed: string[], { on = [] as string[], base = "dev" } = {}) {
  const w = world([{ number: PR, labels: [LABELS.AI_REVIEWING] }]);
  Object.assign(w, { agentsJson: AGENTS, changed, base });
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

describe("a review-loop fire", () => {
  it("no agent switched on: the text is as before, and neither agents.json nor the PR's files are read", async () => {
    const w = await review(["docs/a.md"]);
    expect(w.fires).toEqual([FIRED]);
    expect(w.agentsReads).toEqual([]);
    expect(w.pullReads).not.toContain(`/pulls/${PR}/files`);
  });

  it("names each switched-on agent that matches the PR's files and base, in agents.json's order", async () => {
    expect((await review(["docs/a.md"], { on: ["alpha", "zed"], base: "v17/dev" })).fires).toEqual([`${FIRED} agents=zed,alpha`]);
    expect((await review(["docs/a.md"], { on: ["alpha", "zed"] })).fires).toEqual([`${FIRED} agents=zed`]);
    expect((await review(["docs/a.md"], { on: ["alpha"] })).fires).toEqual([FIRED]);
    expect((await review(["src/a.ts"], { on: ["alpha", "zed"], base: "v17/dev" })).fires).toEqual([FIRED]);
  });
});
