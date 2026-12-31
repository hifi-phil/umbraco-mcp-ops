// issue-discuss-loop's comment on an issue an agent raised, through the real
// coordinator (agent-world.ts): the switch from D1, the hook from agents.json,
// and the fire's text. The rules themselves: ../coordinate/agent-discuss.test.ts.
import { afterEach, expect, it, vi } from "vitest";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { COMMENT_SIGNATURE } from "@orchestrator/graph/github/from-github";
import { ID, OWNER, REPO, world } from "./agent-world";

const RAISED = 100;

async function round({ on = true, hooks = ["raise", "discuss"] } = {}) {
  const w = world([{ number: RAISED, labels: [LABELS.AI_DISCUSSING], body: "The plan." }]);
  // The agent is the name the Worker stored when it raised the issue; the body names none.
  w.item(RAISED).store.set("reviewAgent", ID);
  w.agentsJson = JSON.stringify({ agents: [{ id: ID, hooks }] });
  await w.turn(on);
  const payload = {
    action: "issue_comment.created",
    sender: { login: "octo", type: "User" },
    comment: { body: `Which file?\n\n${COMMENT_SIGNATURE}`, author_association: "OWNER", user_type: "User", created_at: "2026-12-29T08:00:00Z" },
    issue: { state: "open", is_pr: false },
  };
  await w.item(RAISED).it.fetch(new Request("https://issue-coordinator/", { method: "POST", body: JSON.stringify({ deliveryId: "d-1", owner: OWNER, repo: REPO, issueNumber: RAISED, payload }) }));
  return w;
}

afterEach(() => vi.unstubAllGlobals());

it("fires the agent the Worker stored, on the issue it raised", async () => {
  const w = await round();
  expect(w.fires).toEqual([`route=agent agent=${ID} repo=${OWNER}/${REPO} number=${RAISED}`]);
  expect((await w.log(RAISED)).map((r) => [r.event, r.run, r.dropped_reason])).toEqual([["agent_discuss_requested", "agent", null]]);
});

it("not with its switch off, or without the discuss hook in agents.json", async () => {
  expect((await round({ on: false })).fires).toEqual([]);
  expect((await round({ hooks: ["raise"] })).fires).toEqual([]);
});
