// A specialist agent in the discussion on an issue it raised: issue-discuss-loop's
// comment fires it, its answer starts the next round, and it ends agreed (re-triaged),
// with a decision for a person, or at its reply cap. Every agent here is made up.
import { describe, expect, it, vi } from "vitest";
import type { Agent } from "@orchestrator/graph/agents";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { COMMENT_SIGNATURE } from "@orchestrator/graph/github/from-github";
import { coordinateRoutineSignal, coordinateWatchdogExpired, coordinateWebhook, FireRateLimited, type Deps, type IssueComment } from "../../src/coordinate";
import { fakeDeps, input } from "./helpers";

const OWNER = "hifi-phil";
const REPO = "umbraco-mcp-ops";
const ISSUE = 412;
const ID = "made-up";
const BOT = "the-app[bot]";
const HERE = [OWNER, REPO, ISSUE] as const;
const AGENT_FIRE = [...HERE, ROUTINES.AGENT, ID];
const DISCUSS_FIRE = [...HERE, ROUTINES.ISSUE_DISCUSS_LOOP];
const TRIAGE_FIRE = [...HERE, ROUTINES.BUILD_TRIAGE];

const ROUND = `Which file?\n\n${COMMENT_SIGNATURE}`;
const outcome = (json: Record<string, unknown>) => `Here.\n\n<!-- agent-outcome:agent-${ID} -->\n\`\`\`json\n${JSON.stringify({ agent: ID, ...json })}\n\`\`\``;
const DISCUSSION_AGREED = `Agreed, ready to build.\n\n${COMMENT_SIGNATURE}\n<!-- agent-outcome:issue-discuss-loop -->\n\`\`\`json\n{"outcome":"discussion_agreed"}\n\`\`\``;
const REPLY = outcome({ outcome: "agent_reply" });
const AGREED = outcome({ outcome: "agent_plan_agreed" });
const NEEDS = outcome({ outcome: "agent_needs_person", decision: "which licence the sample may use" });

type By = Partial<Omit<IssueComment, "body">>;
type Options = { stored?: string | null; labels?: string[]; body?: string; state?: string; on?: boolean; hooks?: Agent["hooks"] | null; triage?: boolean } & Partial<Deps>;

/** An issue under discussion: live labels, and a thread each `say` adds to before its webhook is handled. */
function discussion({ stored = ID, labels = [LABELS.AI_DISCUSSING], body = "The plan.", state = "open", on = true, hooks = ["raise", "discuss"], triage = true, ...over }: Options = {}) {
  const live = [...labels];
  const thread: IssueComment[] = [];
  const d = fakeDeps({
    getLabels: vi.fn(async () => [...live]),
    addLabel: vi.fn(async (_o: string, _r: string, _n: number, l: string) => void live.push(l)),
    removeLabel: vi.fn(async (_o: string, _r: string, _n: number, l: string) => void live.splice(live.indexOf(l), 1)),
    getIssue: vi.fn(async () => ({ state, body, author: BOT })),
    getReviewAgent: vi.fn(async () => stored),
    agentSwitchedOn: vi.fn(async () => on),
    agentConfig: vi.fn(async (id: string) => (hooks ? { id, schedule: null, hooks, budget: {} } : null)),
    commentsSince: vi.fn(async () => [...thread]),
    buildTriageControls: vi.fn(async () => ({ on: triage, autoBuild: false, autoDiscuss: false })),
    botLogin: async () => BOT,
    ...over,
  });
  const add = (text: string, by: By = {}): IssueComment => {
    const c: IssueComment = { body: text, createdAt: new Date(Date.UTC(2026, 11, 29, 8, thread.length)).toISOString(), login: OWNER, authorAssociation: "OWNER", userType: "User", ...by };
    thread.push(c);
    return c;
  };
  const say = (text: string, by: By = {}, issue: { state?: "open" | "closed"; is_pr?: boolean } = {}) => {
    const c = add(text, by);
    return coordinateWebhook(
      d,
      input({
        deliveryId: `d-${thread.length}`,
        payload: {
          action: "issue_comment.created",
          sender: { login: c.login, type: c.userType },
          comment: { body: c.body, author_association: c.authorAssociation, user_type: c.userType, created_at: c.createdAt },
          issue: { state: "open", is_pr: false, ...issue },
        },
      }),
    );
  };
  return { d, live, add, say, fires: () => vi.mocked(d.fireRoutine).mock.calls };
}
const OUTSIDER: By = { login: "passer-by", authorAssociation: "NONE" };
const lastRow = (d: Deps) => vi.mocked(d.logTransition).mock.calls.at(-1)![0];

describe("issue-discuss-loop's comment on an agent's issue", () => {
  it("fires that agent on that issue, and the label stays", async () => {
    const { d, live, say, fires } = discussion();
    expect(await say(ROUND)).toMatchObject({ outcome: "applied", event: EVENTS.AGENT_DISCUSS_REQUESTED });
    expect(fires()).toEqual([AGENT_FIRE]);
    expect(live).toEqual([LABELS.AI_DISCUSSING]);
    expect(lastRow(d)).toMatchObject({ run: ROUTINES.AGENT, toEffect: JSON.stringify({ kind: "noop", agent: ID }) });
  });

  it("not on its round-cap comment", async () => {
    const { say, fires } = discussion();
    expect(await say("Going in circles.\n\n<!-- issue-discuss-loop:capped -->\n<!-- agent-outcome:issue-discuss-loop -->\n```json\n{\"outcome\":\"discussion_capped\"}\n```")).toMatchObject({ event: EVENTS.DISCUSSION_CAPPED });
    expect(fires()).toEqual([]);
  });

  it.each<[string, Options]>([
    ["an issue with no stored agent", { stored: null }],
    ["a marker in the body but no stored agent", { stored: null, body: `<!-- specialist-agent:${ID} -->` }],
    ["the agent's switch off", { on: false }],
    ["an agent without the discuss hook", { hooks: ["raise"] }],
    ["an agent that isn't in agents.json", { hooks: null }],
    ["an issue not under discussion", { labels: [LABELS.AI_READY] }],
    ["an agent's home issue", { labels: [LABELS.AI_AGENT] }],
  ])("not on %s", async (_name, options) => {
    const { d, say, fires } = discussion(options);
    expect(await say(ROUND)).toEqual({ outcome: "no_event" });
    expect(fires()).toEqual([]);
    expect(d.logTransition).not.toHaveBeenCalled();
  });

  it("not when an outsider wrote the signature, on a closed issue, or on a PR", async () => {
    const { d, say, fires } = discussion();
    for (const r of [await say(ROUND, OUTSIDER), await say(ROUND, {}, { state: "closed" }), await say(ROUND, {}, { is_pr: true })]) expect(r).toEqual({ outcome: "no_event" });
    expect(fires()).toEqual([]);
    expect(d.getIssue).not.toHaveBeenCalled();
  });

  it("a rate-limited fire is sent at its alarm, still naming the agent", async () => {
    const retryAt = Date.now() + 60_000;
    const fireRoutine = vi.fn<Deps["fireRoutine"]>().mockRejectedValueOnce(new FireRateLimited("429", retryAt)).mockResolvedValue(undefined);
    const { d, say } = discussion({ fireRoutine });
    await say(ROUND);
    expect(await d.getPendingFire()).toMatchObject({ run: ROUTINES.AGENT, agent: ID, unwatched: true });
    expect(await coordinateWatchdogExpired(d, retryAt + 60_000)).toMatchObject({ outcome: "deferred_fire_sent" });
    expect(fireRoutine.mock.calls.at(-1)).toEqual(AGENT_FIRE);
    expect(await d.getPendingFire()).toBeNull();
  });
});

describe("the agent's answer, and a person's", () => {
  it("agent_reply is an ordinary discussion reply: the next round, and not the agent again", async () => {
    const { say, fires } = discussion();
    await say(ROUND);
    expect(await say(REPLY)).toMatchObject({ outcome: "applied", event: EVENTS.DISCUSSION_REPLY });
    expect(fires()).toEqual([AGENT_FIRE, DISCUSS_FIRE]);
  });

  it("an agent_reply that quotes the discussion's signature doesn't fire the agent on itself", async () => {
    const { say, fires } = discussion();
    await say(`${COMMENT_SIGNATURE}\n${REPLY}`);
    expect(fires()).toEqual([]);
  });

  it("a person's reply is a normal reply", async () => {
    const { say, fires } = discussion();
    await say(ROUND);
    expect(await say("Use the second one.")).toMatchObject({ outcome: "applied", event: EVENTS.DISCUSSION_REPLY });
    expect(fires()).toEqual([AGENT_FIRE, DISCUSS_FIRE]);
  });
});

describe("the reply cap", () => {
  it("three answers; the 4th discuss comment blocks and doesn't fire the agent", async () => {
    const { d, live, say, fires } = discussion();
    for (let i = 0; i < 3; i++) {
      expect(await say(ROUND), `round ${i + 1}`).toMatchObject({ event: EVENTS.AGENT_DISCUSS_REQUESTED });
      await say(REPLY);
    }
    const before = fires().length;
    expect(await say(ROUND)).toMatchObject({ outcome: "applied", event: EVENTS.AGENT_DISCUSS_CAPPED });
    expect(fires()).toHaveLength(before);
    expect(live).toEqual([LABELS.AI_BLOCKED]);
    expect(d.commentOnIssue).toHaveBeenCalledWith(...HERE, expect.stringContaining("The agent and the discussion didn't converge"));
  });

  it("agreed plans count toward it: 2 agreed + 1 reply caps the next request, no fire", async () => {
    const { live, add, say, fires } = discussion();
    add(AGREED);
    add(AGREED);
    add(REPLY);
    expect(await say(ROUND)).toMatchObject({ outcome: "applied", event: EVENTS.AGENT_DISCUSS_CAPPED });
    expect(fires()).toEqual([]);
    expect(live).toEqual([LABELS.AI_BLOCKED]);
  });

  it("a mix under the cap still fires the agent", async () => {
    const { add, say, fires } = discussion();
    add(AGREED);
    add(REPLY);
    expect(await say(ROUND)).toMatchObject({ event: EVENTS.AGENT_DISCUSS_REQUESTED });
    expect(fires()).toEqual([AGENT_FIRE]);
  });

  it("an outsider's agent_plan_agreed comments aren't counted", async () => {
    const { add, say } = discussion();
    for (let i = 0; i < 3; i++) add(AGREED, OUTSIDER);
    expect(await say(ROUND)).toMatchObject({ event: EVENTS.AGENT_DISCUSS_REQUESTED });
  });

  it("an outsider's agent_reply comments don't use it up", async () => {
    const { add, say } = discussion();
    for (let i = 0; i < 3; i++) add(REPLY, OUTSIDER);
    expect(await say(ROUND)).toMatchObject({ event: EVENTS.AGENT_DISCUSS_REQUESTED });
  });
});

describe("the agent is the stored name, not the body's marker", () => {
  it("an issue with a stored name and no marker still gets its agent", async () => {
    const { say, fires } = discussion({ body: "The plan, no marker." });
    expect(await say(ROUND)).toMatchObject({ event: EVENTS.AGENT_DISCUSS_REQUESTED });
    expect(fires()).toEqual([AGENT_FIRE]);
  });

  it("a marker but no stored name is not an agent's issue: the agreed report is dropped", async () => {
    const t = discussion({ stored: null, body: `<!-- specialist-agent:${ID} -->` });
    await t.say(ROUND);
    expect(await t.say(AGREED)).toMatchObject({ outcome: "dropped_no_rule", event: EVENTS.AGENT_PLAN_AGREED });
  });

  it("a marker naming another agent than the stored one uses the stored one", async () => {
    const { say, fires } = discussion({ body: "<!-- specialist-agent:other -->" });
    expect(await say(ROUND)).toMatchObject({ event: EVENTS.AGENT_DISCUSS_REQUESTED });
    expect(fires()).toEqual([AGENT_FIRE]);
  });

  it("a report naming an agent that isn't the stored one is dropped", async () => {
    const t = discussion({ stored: "other" });
    await t.say(ROUND);
    expect(await t.say(AGREED)).toMatchObject({ outcome: "dropped_no_rule", event: EVENTS.AGENT_PLAN_AGREED });
  });
});

describe("a failed notice after the label moved", () => {
  it("doesn't fail the delivery on needs_person, agreed (triage off) or the cap", async () => {
    const commentOnIssue = vi.fn(async () => {
      throw new Error("503");
    });
    const needs = discussion({ commentOnIssue });
    await needs.say(ROUND);
    expect(await needs.say(NEEDS)).toMatchObject({ outcome: "applied", event: EVENTS.AGENT_NEEDS_PERSON });
    const agreed = discussion({ commentOnIssue, triage: false });
    await agreed.say(ROUND);
    expect(await agreed.say(AGREED)).toMatchObject({ outcome: "applied", event: EVENTS.AGENT_PLAN_AGREED });
  });

  it("doesn't fail the delivery when the cap notice can't be posted", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const commentOnIssue = vi.fn(async () => {
      throw new Error("503");
    });
    const { live, say } = discussion({ commentOnIssue });
    for (let i = 0; i < 3; i++) {
      await say(ROUND);
      await say(REPLY);
    }
    expect(await say(ROUND)).toMatchObject({ outcome: "applied", event: EVENTS.AGENT_DISCUSS_CAPPED });
    expect(live).toEqual([LABELS.AI_BLOCKED]);
    expect(commentOnIssue).toHaveBeenCalled();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("doesn't fail the delivery when triage doesn't start and its notice can't be posted either", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const commentOnIssue = vi.fn(async () => {
      throw new Error("503");
    });
    const { say } = discussion({ commentOnIssue, addLabel: vi.fn(async () => Promise.reject(new Error("502"))) });
    await say(ROUND);
    expect(await say(AGREED)).toMatchObject({ outcome: "applied", event: EVENTS.AGENT_PLAN_AGREED });
    expect(commentOnIssue).toHaveBeenCalledWith(...HERE, expect.stringContaining("triage didn't start"));
    err.mockRestore();
  });
});

describe("agent_plan_agreed", () => {
  it("takes the label off and re-triages, with no discuss round", async () => {
    const { live, say, fires } = discussion();
    await say(ROUND);
    expect(await say(AGREED)).toMatchObject({ outcome: "applied", event: EVENTS.BUILD_TRIAGE_REQUESTED });
    expect(live).toEqual([LABELS.AI_BUILD_TRIAGING]);
    expect(fires()).toEqual([AGENT_FIRE, TRIAGE_FIRE]);
  });

  it("with build triage off: the label comes off and a person is told what to do", async () => {
    const { d, live, say, fires } = discussion({ triage: false });
    await say(ROUND);
    expect(await say(AGREED)).toMatchObject({ outcome: "applied", event: EVENTS.AGENT_PLAN_AGREED });
    expect(live).toEqual([]);
    expect(fires()).toEqual([AGENT_FIRE]);
    expect(d.commentOnIssue).toHaveBeenCalledWith(...HERE, expect.stringContaining(`add \`${LABELS.AI_READY}\``));
  });

  it("triage that doesn't start is said on the issue", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { d, say } = discussion({ addLabel: vi.fn(async () => Promise.reject(new Error("502"))) });
    await say(ROUND);
    expect(await say(AGREED)).toMatchObject({ outcome: "applied", event: EVENTS.AGENT_PLAN_AGREED });
    expect(d.commentOnIssue).toHaveBeenCalledWith(...HERE, expect.stringContaining("triage didn't start"));
    err.mockRestore();
  });

  it("the Worker's own notice in between doesn't count as a reply", async () => {
    const { live, add, say } = discussion();
    await say(ROUND);
    add("⏳ rate-limited", { login: BOT, authorAssociation: "NONE", userType: "Bot" });
    await say(AGREED);
    expect(live).toEqual([LABELS.AI_BUILD_TRIAGING]);
  });

  it.each<[string, (t: ReturnType<typeof discussion>) => void]>([
    ["a person replied after the round", (t) => void (t.add(ROUND), t.add("Wait, not that one."))],
    ["the agent itself spoke last", (t) => void (t.add(ROUND), t.add(REPLY))],
    ["the round's signature is an outsider's", (t) => void t.add(ROUND, OUTSIDER)],
    ["nothing came before it", () => {}],
  ])("does nothing when %s: dropped, saying why", async (_name, before) => {
    const t = discussion();
    before(t);
    expect(await t.say(AGREED)).toMatchObject({ outcome: "dropped_no_rule", event: EVENTS.AGENT_PLAN_AGREED });
    expect(t.live).toEqual([LABELS.AI_DISCUSSING]);
    expect(t.fires()).toEqual([]);
    expect(lastRow(t.d).droppedReason).toContain("the discussion stays open");
  });

  it("a report GitHub doesn't list yet is judged by the newest comment there is", async () => {
    const listed: IssueComment[] = [{ body: ROUND, createdAt: "2026-12-29T07:00:00Z", login: OWNER, authorAssociation: "OWNER", userType: "User" }];
    const { live, say } = discussion({ commentsSince: vi.fn(async () => listed) });
    await say(AGREED);
    expect(live).toEqual([LABELS.AI_BUILD_TRIAGING]);
  });
});

describe("discussion_agreed, on a person's issue", () => {
  const PERSONS: Options = { stored: null, body: "The plan." };

  it("takes the label off and re-triages, with no discuss round", async () => {
    const { d, live, add, say, fires } = discussion(PERSONS);
    add(ROUND);
    add("Looks good, go.");
    expect(await say(DISCUSSION_AGREED)).toMatchObject({ outcome: "applied", event: EVENTS.BUILD_TRIAGE_REQUESTED });
    expect(live).toEqual([LABELS.AI_BUILD_TRIAGING]);
    expect(fires()).toEqual([TRIAGE_FIRE]);
    expect(d.commentOnIssue).not.toHaveBeenCalled();
  });

  it("with build triage off: the label comes off and a person is told what to do", async () => {
    const { d, live, add, say, fires } = discussion({ ...PERSONS, triage: false });
    add("Looks good, go.");
    expect(await say(DISCUSSION_AGREED)).toMatchObject({ outcome: "applied", event: EVENTS.DISCUSSION_AGREED });
    expect(live).toEqual([]);
    expect(fires()).toEqual([]);
    expect(d.commentOnIssue).toHaveBeenCalledWith(...HERE, expect.stringContaining(`The plan is agreed. Build triage is off for this repo, so it waits for a person: add \`${LABELS.AI_READY}\``));
  });

  /** The report's webhook, handled once `later` has also been posted. */
  const reportThen = (t: ReturnType<typeof discussion>, later: string, by: By = {}) => {
    const at = "2026-12-29T09:00:00Z";
    t.add(DISCUSSION_AGREED, { createdAt: at });
    t.add(later, { createdAt: at, ...by });
    return coordinateWebhook(
      t.d,
      input({
        deliveryId: "d-report",
        payload: {
          action: "issue_comment.created",
          sender: { login: OWNER, type: "User" },
          comment: { body: DISCUSSION_AGREED, author_association: "OWNER", user_type: "User", created_at: at },
          issue: { state: "open", is_pr: false },
        },
      }),
    );
  };

  it.each<[string, By]>([
    ["later", { createdAt: "2026-12-29T09:00:05Z" }],
    ["in the same second", {}],
  ])("a person who commented %s wins: the label stays", async (_when, by) => {
    const t = discussion(PERSONS);
    expect(await reportThen(t, "Wait, drop the second part.", by)).toMatchObject({ outcome: "dropped_no_rule", event: EVENTS.DISCUSSION_AGREED });
    expect(t.live).toEqual([LABELS.AI_DISCUSSING]);
    expect(t.fires()).toEqual([]);
    expect(lastRow(t.d).droppedReason).toContain("the discussion stays open");
  });

  it("a person's comment that quotes a signed round still wins", async () => {
    const t = discussion(PERSONS);
    const quote = ROUND.split("\n").map((l) => `> ${l}`).join("\n");
    await reportThen(t, `${quote}\n\nWait, drop the second part.`, {});
    expect(t.live).toEqual([LABELS.AI_DISCUSSING]);
  });

  it.each<[string, string, By]>([
    ["a bot's", "⏳ rate-limited", { login: BOT, authorAssociation: "NONE", userType: "Bot" }],
    ["the loop's own", ROUND, {}],
  ])("%s later comment isn't a person's", async (_whose, later, by) => {
    const t = discussion(PERSONS);
    await reportThen(t, later, by);
    expect(t.live).toEqual([LABELS.AI_BUILD_TRIAGING]);
  });

  it("is refused from an outsider or a bot, on a closed issue, and outside a discussion", async () => {
    for (const by of [OUTSIDER, { login: BOT, userType: "Bot" } as const]) {
      const t = discussion(PERSONS);
      expect(await t.say(DISCUSSION_AGREED, by)).toEqual({ outcome: "no_event" });
      expect(t.live).toEqual([LABELS.AI_DISCUSSING]);
    }
    const closed = discussion(PERSONS);
    expect(await closed.say(DISCUSSION_AGREED, {}, { state: "closed" })).toMatchObject({ outcome: "dropped_no_rule" });
    expect(closed.live).toEqual([LABELS.AI_DISCUSSING]);
    const ready = discussion({ ...PERSONS, labels: [LABELS.AI_READY] });
    expect(await ready.say(DISCUSSION_AGREED)).toMatchObject({ outcome: "dropped_no_rule", from: LABELS.AI_READY });
    expect(ready.live).toEqual([LABELS.AI_READY]);
  });

  it("doesn't use up an agent's replies", async () => {
    const { add, say } = discussion();
    for (let i = 0; i < 3; i++) add(DISCUSSION_AGREED);
    expect(await say(ROUND)).toMatchObject({ event: EVENTS.AGENT_DISCUSS_REQUESTED });
  });
});

describe("agent_needs_person", () => {
  it(`${LABELS.AI_BLOCKED}, naming the decision, with no discuss round`, async () => {
    const { d, live, say, fires } = discussion();
    await say(ROUND);
    expect(await say(NEEDS)).toMatchObject({ outcome: "applied", event: EVENTS.AGENT_NEEDS_PERSON });
    expect(live).toEqual([LABELS.AI_BLOCKED]);
    expect(fires()).toEqual([AGENT_FIRE]);
    expect(d.commentOnIssue).toHaveBeenCalledWith(...HERE, expect.stringContaining("needs a person to decide: which licence the sample may use"));
  });
});

describe.each([
  ["agent_plan_agreed", AGREED],
  ["agent_needs_person", NEEDS],
])("%s is refused", (_name, report) => {
  it.each<[string, By]>([
    ["an outsider", OUTSIDER],
    ["a bot, even the Worker's own", { login: BOT, userType: "Bot" }],
  ])("from %s", async (_who, by) => {
    const { d, live, add, say } = discussion();
    add(ROUND);
    expect(await say(report, by)).toEqual({ outcome: "no_event" });
    expect(live).toEqual([LABELS.AI_DISCUSSING]);
    expect(d.commentOnIssue).not.toHaveBeenCalled();
  });

  it.each<[string, Options]>([
    ["another agent raised", { stored: "another" }],
    ["no agent raised", { stored: null }],
    ["is closed", { state: "closed" }],
  ])("on an issue that %s", async (_name, options) => {
    const { d, live, add, say } = discussion(options);
    add(ROUND);
    expect(await say(report)).toMatchObject({ outcome: "dropped_no_rule" });
    expect(live).toEqual([LABELS.AI_DISCUSSING]);
    expect(d.commentOnIssue).not.toHaveBeenCalled();
  });

  it("outside a discussion: dropped and logged", async () => {
    const { live, add, say } = discussion({ labels: [LABELS.AI_READY] });
    add(ROUND);
    expect(await say(report)).toMatchObject({ outcome: "dropped_no_rule", from: LABELS.AI_READY });
    expect(live).toEqual([LABELS.AI_READY]);
  });
});

it("post-outcome.sh's signal alone changes nothing: the comment is what counts", async () => {
  const { d, live, say } = discussion();
  await say(ROUND);
  const signal = { kind: "outcome", routine: ROUTINES.AGENT, issue: ISSUE, outcome: { outcome: "agent_plan_agreed", agent: ID } } as const;
  expect(await coordinateRoutineSignal(d, { owner: OWNER, repo: REPO, signal })).toEqual({ outcome: "no_pending_fire" });
  expect(live).toEqual([LABELS.AI_DISCUSSING]);
  await say(AGREED);
  expect(live).toEqual([LABELS.AI_BUILD_TRIAGING]);
});

it("in shadow nothing is written or fired", async () => {
  const { d, live, add, say, fires } = discussion({ enforced: () => false });
  await say(ROUND);
  await say(AGREED);
  for (let i = 0; i < 3; i++) add(REPLY);
  await say(ROUND);
  await say(NEEDS);
  expect(live).toEqual([LABELS.AI_DISCUSSING]);
  expect(fires()).toEqual([]);
  expect(d.commentOnIssue).not.toHaveBeenCalled();
});
