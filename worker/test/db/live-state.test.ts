// The coordinator's POST /live, which the dashboard's record reads: run for
// real (agent-world.ts) over what its storage holds.
import { afterEach, describe, expect, it, vi } from "vitest";
import { world } from "./agent-world";

afterEach(() => vi.unstubAllGlobals());

const live = async (stored: Record<string, unknown>) => {
  const item = world([]).item(751);
  for (const [k, v] of Object.entries(stored)) item.store.set(k, v);
  return (await item.it.fetch(new Request("https://issue-coordinator/live", { method: "POST" }))).json();
};
const fire = { owner: "hifi-phil", repo: "forms-test", issueNumber: 751, run: "review-loop", firedAt: 1 };
const at = Date.UTC(2027, 0, 2, 9, 30);

describe("coordinator /live", () => {
  it("nothing held: waiting for nothing, and no rework", async () => {
    expect(await live({})).toEqual({ waiting: null, approvedHead: null, ciFixes: 0, reviewLoopReworks: 0, requestedReworks: 0 });
  });

  it("a run that's out: its routine and when its watchdog is due, and never the token's id", async () => {
    const state = await live({ pendingFire: { ...fire, dueAt: at, jti: "tok-id" } });
    expect(state).toMatchObject({ waiting: { kind: "running", routine: "review-loop", watchdogDueAt: "2027-01-02T09:30:00.000Z", blocked: false } });
    expect(JSON.stringify(state)).not.toContain("tok-id");
    expect(await live({ pendingFire: { ...fire, blocked: true } })).toMatchObject({ waiting: { watchdogDueAt: null, blocked: true } });
  });

  it("a rate-limited start, and when it's sent", async () => {
    expect(await live({ pendingFire: { ...fire, deferUntil: at, dueAt: at } })).toMatchObject({
      waiting: { kind: "rate_limited", routine: "review-loop", startsAt: "2027-01-02T09:30:00.000Z" },
    });
  });

  it("the approved commit, and each kind of rework counted apart", async () => {
    expect(await live({ approvedHead: "abc1234def", ciFix: { attempts: 1, pending: false }, reviewLoop: { botRounds: 2, fixPending: true }, reviewReworks: 3 })).toEqual({
      waiting: null,
      approvedHead: "abc1234def",
      ciFixes: 1,
      reviewLoopReworks: 2,
      requestedReworks: 3,
    });
  });
});
