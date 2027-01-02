// The review (15-agent-splits.md): LABELS.AI_REVIEWING's CI gate, review-loop's
// verdicts, the pushes that bring a PR back to LABELS.AI_REVIEWING, and the caps.
import { describe, expect, it, vi } from "vitest";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import {
  DEFAULT_CAPS,
  MAX_BOT_REVIEW_REWORKS,
  MAX_CI_FIX_ATTEMPTS,
  MAX_REVIEW_REWORKS,
  coordinateReconcile,
  coordinateWatchdogExpired,
  coordinateWebhook,
  type Deps,
} from "../../src/coordinate";
import { fakeDeps, gateFacts, input } from "./helpers";

const OWNER = "hifi-phil";
const REPO = "umbraco-mcp-ops";
const PR = 412;
const person = { login: "a-person", type: "User" as const };

const labelled = (name: string, deliveryId = "d-label") =>
  input({ deliveryId, payload: { action: "pull_request.labeled", label: { name }, sender: person } });
const unlabelled = (name: string, deliveryId = "d-unlabel") =>
  input({ deliveryId, payload: { action: "pull_request.unlabeled", label: { name }, sender: person } });
const checkSuite = (deliveryId = "d-suite") =>
  input({ deliveryId, payload: { action: "check_suite.completed", check_suite: { status: "completed", conclusion: "success" } } });
const pushed = (deliveryId = "d-push") => input({ deliveryId, payload: { action: "pull_request.synchronize", sender: person } });
const verdict = (json: Record<string, unknown>, deliveryId = "d-verdict") =>
  input({
    deliveryId,
    payload: {
      action: "issue_comment.created",
      comment: { body: `Review.\n\n<!-- agent-outcome:review-loop -->\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\`` },
    },
  });

const green = gateFacts({ checkRuns: [{ status: "completed", conclusion: "success", name: "test" }] });
const red = gateFacts({ checkRuns: [{ status: "completed", conclusion: "failure", name: "test" }] });
const running = gateFacts({ checkRuns: [{ status: "in_progress", conclusion: null, name: "test" }] });

function expectFiredOnce(d: Deps, routine: string) {
  expect(d.fireRoutine).toHaveBeenCalledTimes(1);
  expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, routine);
}

function deps(labels: string[], facts = green, overrides: Partial<Deps> = {}) {
  return fakeDeps({ getLabels: vi.fn(async () => labels), getMergeGateFacts: vi.fn(async () => facts), ...overrides });
}

describe(`${LABELS.AI_REVIEWING} added: the label, then the CI gate`, () => {
  it("CI already green: fires review-loop and watches it", async () => {
    const d = deps([LABELS.AI_REVIEWING]);
    const result = await coordinateWebhook(d, labelled(LABELS.AI_REVIEWING));
    expect(result).toMatchObject({ outcome: "applied", event: EVENTS.REVIEW_CI_PASSED });
    expectFiredOnce(d, ROUTINES.REVIEW_LOOP);
    expect(await d.getPendingFire()).toMatchObject({ run: ROUTINES.REVIEW_LOOP });
    expect(d.logTransition).toHaveBeenCalledWith(expect.objectContaining({ event: EVENTS.LABELLED_AI_REVIEWING, actor: "a-person" }));
  });

  it("CI still running, or not started (no checks yet): labelled, nothing fired", async () => {
    for (const facts of [running, gateFacts({ checkRuns: [] })]) {
      const d = deps([LABELS.AI_REVIEWING], facts);
      expect(await coordinateWebhook(d, labelled(LABELS.AI_REVIEWING))).toMatchObject({
        outcome: "applied",
        event: EVENTS.LABELLED_AI_REVIEWING,
      });
      expect(d.fireRoutine).not.toHaveBeenCalled();
    }
  });

  it("a finished check still marked in_progress (#789) doesn't hold the gate: green fires review-loop, red goes to rework", async () => {
    const withStuck = (conclusion: "success" | "failure") =>
      gateFacts({
        checkRuns: [
          { status: "completed", conclusion: "success", name: "test" },
          { status: "in_progress", conclusion, name: "leftover text" },
        ],
      });
    const ok = deps([LABELS.AI_REVIEWING], withStuck("success"));
    expect(await coordinateWebhook(ok, labelled(LABELS.AI_REVIEWING))).toMatchObject({ outcome: "applied", event: EVENTS.REVIEW_CI_PASSED });
    expectFiredOnce(ok, ROUTINES.REVIEW_LOOP);
    const bad = deps([LABELS.AI_REVIEWING], withStuck("failure"));
    expect(await coordinateWebhook(bad, labelled(LABELS.AI_REVIEWING))).toMatchObject({ event: EVENTS.REVIEW_CI_FAILED });
    expectFiredOnce(bad, ROUTINES.REWORK_LOOP);
  });

  it(`CI red: rework-loop fixes it first, a counted CI fix that comes back to ${LABELS.AI_REVIEWING}`, async () => {
    const d = deps([LABELS.AI_REVIEWING], red);
    expect(await coordinateWebhook(d, labelled(LABELS.AI_REVIEWING))).toMatchObject({ event: EVENTS.REVIEW_CI_FAILED });
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_REVIEWING);
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AUTO_REWORKING);
    expectFiredOnce(d, ROUTINES.REWORK_LOOP);
    expect(await d.getCiFix()).toEqual({ attempts: 1, pending: true, returnTo: LABELS.AI_REVIEWING });
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/CI failing: test.*attempt 1 of 3/));
  });

  it(`a conflict with the base (so no CI ever runs): rework-loop merges the base in, a counted fix that comes back to ${LABELS.AI_REVIEWING} (#579)`, async () => {
    const d = deps([LABELS.AI_REVIEWING], gateFacts({ checkRuns: [], mergeable: false }));
    expect(await coordinateWebhook(d, labelled(LABELS.AI_REVIEWING))).toMatchObject({ event: EVENTS.REVIEW_CI_FAILED });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AUTO_REWORKING);
    expectFiredOnce(d, ROUTINES.REWORK_LOOP);
    expect(await d.getCiFix()).toEqual({ attempts: 1, pending: true, returnTo: LABELS.AI_REVIEWING });
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/conflicts with its base.*attempt 1 of 3/));
  });

  it("no checks and mergeable not computed yet: re-read before deciding; a conflict found then still goes to rework", async () => {
    vi.useFakeTimers();
    try {
      const getMergeGateFacts = vi
        .fn()
        .mockResolvedValueOnce(gateFacts({ checkRuns: [], mergeable: null }))
        .mockResolvedValue(gateFacts({ checkRuns: [], mergeable: false }));
      const d = deps([LABELS.AI_REVIEWING], green, { getMergeGateFacts });
      const done = coordinateWebhook(d, labelled(LABELS.AI_REVIEWING));
      await vi.runAllTimersAsync();
      expect(await done).toMatchObject({ event: EVENTS.REVIEW_CI_FAILED });
      expect(getMergeGateFacts.mock.calls.length).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("CI running with mergeable not computed yet: one read, no wait (only a PR with no checks waits on mergeable)", async () => {
    const getMergeGateFacts = vi.fn(async () => gateFacts({ checkRuns: [{ status: "in_progress", conclusion: null, name: "test" }], mergeable: null }));
    const d = deps([LABELS.AI_REVIEWING], green, { getMergeGateFacts });
    expect(await coordinateWebhook(d, labelled(LABELS.AI_REVIEWING))).toMatchObject({ event: EVENTS.LABELLED_AI_REVIEWING });
    expect(getMergeGateFacts).toHaveBeenCalledTimes(1);
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it("no checks with mergeable known clean: one read, and it waits for CI", async () => {
    const getMergeGateFacts = vi.fn(async () => gateFacts({ checkRuns: [], mergeable: true }));
    const d = deps([LABELS.AI_REVIEWING], green, { getMergeGateFacts });
    await coordinateWebhook(d, labelled(LABELS.AI_REVIEWING));
    expect(getMergeGateFacts).toHaveBeenCalledTimes(1);
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it("still conflicting after the cap: stuck, saying it's the conflict", async () => {
    const d = deps([LABELS.AI_REVIEWING], gateFacts({ checkRuns: [], mergeable: false }));
    await d.setCiFix({ attempts: MAX_CI_FIX_ATTEMPTS, pending: false, returnTo: LABELS.AI_REVIEWING });
    expect(await coordinateWebhook(d, labelled(LABELS.AI_REVIEWING))).toMatchObject({ event: EVENTS.REWORK_CAP_REACHED });
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringContaining("still conflicts with its base"));
  });

  it(`re-run on a PR the review blocked: ${LABELS.AI_BLOCKED} comes off, then the gate`, async () => {
    const d = deps([LABELS.AI_BLOCKED, LABELS.AI_REVIEWING]);
    expect(await coordinateWebhook(d, labelled(LABELS.AI_REVIEWING))).toMatchObject({ event: EVENTS.REVIEW_CI_PASSED });
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_BLOCKED);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.REVIEW_LOOP);
  });

  it(`re-run from ${LABELS.AI_STUCK}: fresh counts for the review's rounds and its CI fixes`, async () => {
    const d = deps([LABELS.AI_STUCK, LABELS.AI_REVIEWING]);
    await d.setReviewLoop({ botRounds: MAX_BOT_REVIEW_REWORKS, fixPending: false });
    await d.setCiFix({ attempts: MAX_CI_FIX_ATTEMPTS, pending: false, returnTo: LABELS.AI_REVIEWING });
    await coordinateWebhook(d, labelled(LABELS.AI_REVIEWING));
    expect(await d.getReviewLoop()).toBeNull();
    expect(await d.getCiFix()).toBeNull();
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
  });
});

describe("the label and its check suite, handled in either order", () => {
  it("the check suite first fired the review: the label's webhook then fires nothing more (e2e #729)", async () => {
    const d = deps([LABELS.AI_REVIEWING]);
    expect(await coordinateWebhook(d, checkSuite("s-first"))).toMatchObject({ event: EVENTS.REVIEW_CI_PASSED });
    expect(await coordinateWebhook(d, labelled(LABELS.AI_REVIEWING, "d-label-second"))).toMatchObject({ outcome: "stale_label" });
    expectFiredOnce(d, ROUTINES.REVIEW_LOOP);
    expect(await d.getPendingFire()).toMatchObject({ run: ROUTINES.REVIEW_LOOP });
  });
});

describe(`a check suite finishing on an ${LABELS.AI_REVIEWING} PR`, () => {
  it("green: fires review-loop once, however many suites report after it", async () => {
    const d = deps([LABELS.AI_REVIEWING]);
    expect(await coordinateWebhook(d, checkSuite("s-1"))).toMatchObject({ event: EVENTS.REVIEW_CI_PASSED });
    expect(await coordinateWebhook(d, checkSuite("s-2"))).toEqual({ outcome: "no_event" });
    expect(d.fireRoutine).toHaveBeenCalledTimes(1);
  });

  it("still running: waits", async () => {
    const d = deps([LABELS.AI_REVIEWING], running);
    expect(await coordinateWebhook(d, checkSuite())).toEqual({ outcome: "no_event" });
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it(`CI fixes past MAX_CI_FIX_ATTEMPTS: ${LABELS.AI_STUCK} with a comment, nothing fired`, async () => {
    const d = deps([LABELS.AI_REVIEWING], red);
    await d.setCiFix({ attempts: MAX_CI_FIX_ATTEMPTS, pending: false, returnTo: LABELS.AI_REVIEWING });
    expect(await coordinateWebhook(d, checkSuite())).toMatchObject({ event: EVENTS.REWORK_CAP_REACHED });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/still failing after 3 fix attempts/));
  });
});

describe(`the push that brings a PR back to ${LABELS.AI_REVIEWING}`, () => {
  it(`after a CI fix started from ${LABELS.AI_REVIEWING}: review_fix_pushed -> ${LABELS.AI_REVIEWING}, nothing fired (it waits for CI)`, async () => {
    const d = deps([LABELS.AUTO_REWORKING]);
    await d.setCiFix({ attempts: 1, pending: true, returnTo: LABELS.AI_REVIEWING });
    expect(await coordinateWebhook(d, pushed())).toMatchObject({ event: EVENTS.REVIEW_FIX_PUSHED });
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AUTO_REWORKING);
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_REVIEWING);
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(await d.getCiFix()).toMatchObject({ pending: false });
  });

  it("after the review's findings: the same", async () => {
    const d = deps([LABELS.AUTO_REWORKING]);
    await d.setReviewLoop({ botRounds: 1, fixPending: true });
    expect(await coordinateWebhook(d, pushed())).toMatchObject({ event: EVENTS.REVIEW_FIX_PUSHED });
    expect(await d.getReviewLoop()).toEqual({ botRounds: 1, fixPending: false });
  });

  it.each([LABELS.READY_FOR_REVIEW, LABELS.AI_STUCK])("a person's rework from %s goes back to review with fresh counts", async (from) => {
    const d = deps([from, LABELS.AUTO_REWORKING]);
    await d.setReviewLoop({ botRounds: 2, fixPending: false });
    await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    expect(await d.getReviewLoop()).toEqual({ botRounds: 0, fixPending: true });
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/back to .*fresh review counts/));
    const after = deps([LABELS.AUTO_REWORKING]);
    await after.setReviewLoop(await d.getReviewLoop());
    expect(await coordinateWebhook(after, pushed())).toMatchObject({ event: EVENTS.REVIEW_FIX_PUSHED });
    expect(after.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_REVIEWING);
    expect(await after.getReviewLoop()).toEqual({ botRounds: 0, fixPending: false });
  });

  it("a person's rework from a stuck PR with no review state is not sent to review", async () => {
    const d = deps([LABELS.AI_STUCK, LABELS.AUTO_REWORKING]);
    await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    expect(await d.getReviewLoop()).toBeNull();
    expect(d.commentOnIssue).not.toHaveBeenCalled();
    const after = deps([LABELS.AUTO_REWORKING]);
    expect(await coordinateWebhook(after, pushed())).toMatchObject({ event: EVENTS.REWORK_PUSHED });
    expect(after.addLabel).not.toHaveBeenCalled();
  });

  it("a failed fire keeps the restart, so the redelivered rework's push still goes to review", async () => {
    const d = deps([LABELS.AI_STUCK, LABELS.AUTO_REWORKING], green, {
      fireRoutine: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    await d.setReviewLoop({ botRounds: 2, fixPending: false });
    await expect(coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING))).rejects.toThrow("boom");
    expect(await d.getReviewLoop()).toEqual({ botRounds: 0, fixPending: true });
    expect(d.commentOnIssue).not.toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/back to .*fresh review counts/));
    // The redelivery: the labels now read "none" (the rule already moved them) and the fire works.
    d.getLabels = vi.fn(async () => [LABELS.AUTO_REWORKING]);
    d.fireRoutine = vi.fn(async () => undefined);
    await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    expect(await d.getReviewLoop()).toEqual({ botRounds: 0, fixPending: true });
    expect(await coordinateWebhook(d, pushed())).toMatchObject({ event: EVENTS.REVIEW_FIX_PUSHED });
  });

  it("a stuck PR whose CI fixes returned to review, with no findings round, goes back to review", async () => {
    const d = deps([LABELS.AI_STUCK, LABELS.AUTO_REWORKING]);
    await d.setCiFix({ attempts: MAX_CI_FIX_ATTEMPTS, pending: false, returnTo: LABELS.AI_REVIEWING });
    await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    expect(await d.getReviewLoop()).toEqual({ botRounds: 0, fixPending: true });
    expect(await d.getCiFix()).toBeNull();
  });

  it("a late push after the watchdog moved the PR to AI_STUCK is not rewritten to review_fix_pushed", async () => {
    const d = deps([LABELS.AI_STUCK, LABELS.AUTO_REWORKING]);
    await d.setReviewLoop({ botRounds: 1, fixPending: true });
    expect(await coordinateWebhook(d, pushed())).toMatchObject({ event: EVENTS.REWORK_PUSHED });
    expect(await d.getReviewLoop()).toEqual({ botRounds: 1, fixPending: false });
    expect(d.addLabel).not.toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_REVIEWING);
  });

  it(`a person's push to a ${LABELS.AI_STUCK} PR with no rework pending keeps ${LABELS.AI_STUCK} and is logged`, async () => {
    const d = deps([LABELS.AI_STUCK]);
    await d.setReviewLoop({ botRounds: 1, fixPending: false });
    expect(await coordinateWebhook(d, pushed())).toMatchObject({ outcome: "dropped_no_rule", from: LABELS.AI_STUCK, event: EVENTS.REWORK_PUSHED });
    expect(d.removeLabel).not.toHaveBeenCalled();
    expect(d.addLabel).not.toHaveBeenCalled();
    expect(d.logTransition).toHaveBeenCalledWith(
      expect.objectContaining({ fromState: LABELS.AI_STUCK, event: EVENTS.REWORK_PUSHED, toEffect: null, actor: "a-person" }),
    );
  });

  it(`a late push from a CI fix the watchdog moved to ${LABELS.AI_STUCK} still clears it`, async () => {
    const d = deps([LABELS.AI_STUCK]);
    await d.setCiFix({ attempts: 1, pending: true });
    expect(await coordinateWebhook(d, pushed())).toMatchObject({ outcome: "applied", event: EVENTS.REWORK_PUSHED });
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
    expect(await d.getCiFix()).toMatchObject({ pending: false });
  });

  it(`a late push from a review rework moved to ${LABELS.AI_STUCK} still clears it`, async () => {
    const d = deps([LABELS.AI_STUCK]);
    await d.setReviewLoop({ botRounds: 1, fixPending: true });
    expect(await coordinateWebhook(d, pushed())).toMatchObject({ outcome: "applied", event: EVENTS.REWORK_PUSHED });
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
  });

  it(`a late push to ${LABELS.AI_STUCK} whose label write fails still clears it when redelivered`, async () => {
    const d = deps([LABELS.AI_STUCK]);
    await d.setReviewLoop({ botRounds: 1, fixPending: true });
    d.removeLabel = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
    await expect(coordinateWebhook(d, pushed())).rejects.toThrow("boom");
    expect(await d.getReviewLoop()).toEqual({ botRounds: 1, fixPending: true });
    expect(await coordinateWebhook(d, pushed())).toMatchObject({ outcome: "applied", event: EVENTS.REWORK_PUSHED });
    expect(d.removeLabel).toHaveBeenLastCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
    expect(await d.getReviewLoop()).toEqual({ botRounds: 1, fixPending: false });
  });

  describe("a rework labelled directly, which the watchdog gave up on", () => {
    const expireRework = async (d: Deps) => {
      d.getLabels = vi.fn(async () => [LABELS.AUTO_REWORKING]);
      await d.setPendingFire({ owner: OWNER, repo: REPO, issueNumber: PR, run: ROUTINES.REWORK_LOOP, retried: true });
      expect(await coordinateWatchdogExpired(d)).toMatchObject({ outcome: "applied" });
      d.getLabels = vi.fn(async () => [LABELS.AI_STUCK]);
    };

    it(`a late push after the watchdog expiry clears ${LABELS.AI_STUCK}`, async () => {
      const d = deps([]);
      await expireRework(d);
      expect(await coordinateWebhook(d, pushed())).toMatchObject({ outcome: "applied", event: EVENTS.REWORK_PUSHED });
      expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
      expect(await d.getReworkExpired()).toBe(false);
    });

    it("a redelivered late push still clears when the label write failed", async () => {
      const d = deps([]);
      await expireRework(d);
      d.removeLabel = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
      await expect(coordinateWebhook(d, pushed())).rejects.toThrow("boom");
      expect(await d.getReworkExpired()).toBe(true);
      expect(await coordinateWebhook(d, pushed())).toMatchObject({ outcome: "applied", event: EVENTS.REWORK_PUSHED });
      expect(d.removeLabel).toHaveBeenLastCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
      expect(await d.getReworkExpired()).toBe(false);
    });

    it(`${LABELS.AI_STUCK} reached another way (the review cap) keeps it on a person's push`, async () => {
      const d = deps([LABELS.AI_STUCK]);
      await d.setReviewLoop({ botRounds: MAX_BOT_REVIEW_REWORKS, fixPending: false });
      expect(await coordinateWebhook(d, pushed())).toMatchObject({ outcome: "dropped_no_rule", from: LABELS.AI_STUCK });
      expect(d.removeLabel).not.toHaveBeenCalled();
    });

    it("an expired run that isn't a rework leaves no expiry behind", async () => {
      const d = deps([LABELS.AI_REVIEWING]);
      await d.setPendingFire({ owner: OWNER, repo: REPO, issueNumber: PR, run: ROUTINES.REVIEW_LOOP, retried: true });
      await coordinateWatchdogExpired(d);
      expect(await d.getReworkExpired()).toBe(false);
    });

    it("a late rework_no_change after the expiry takes the expiry with it", async () => {
      const d = deps([]);
      await expireRework(d);
      const noChange = input({
        deliveryId: "d-nochange",
        payload: {
          action: "issue_comment.created",
          comment: {
            author_association: "OWNER",
            body: `Done.\n\n<!-- agent-outcome:${ROUTINES.REWORK_LOOP} -->\n\`\`\`json\n${JSON.stringify({ outcome: "rework_no_change", reason: "nothing to push" })}\n\`\`\``,
          },
        },
      });
      expect(await coordinateWebhook(d, noChange)).toMatchObject({ outcome: "applied", event: EVENTS.REWORK_NO_CHANGE });
      expect(await d.getReworkExpired()).toBe(false);
    });

    it(`leaving ${LABELS.AI_STUCK} by re-adding ${LABELS.AI_REVIEWING} drops the expiry`, async () => {
      const d = deps([]);
      await expireRework(d);
      d.getLabels = vi.fn(async () => [LABELS.AI_STUCK, LABELS.AI_REVIEWING]);
      await coordinateWebhook(d, labelled(LABELS.AI_REVIEWING));
      expect(await d.getReworkExpired()).toBe(false);
    });

    it.each([LABELS.AUTO_REWORKING, LABELS.AUTO_MERGING])(`leaving ${LABELS.AI_STUCK} by re-adding %s drops the expiry`, async (label) => {
      const d = deps([]);
      await expireRework(d);
      d.getLabels = vi.fn(async () => [LABELS.AI_STUCK, label]);
      await coordinateWebhook(d, labelled(label));
      expect(await d.getReworkExpired()).toBe(false);
    });

    it(`a trigger label removed while the PR stays ${LABELS.AI_STUCK} keeps the expiry, so a late push still clears it`, async () => {
      const d = deps([]);
      await expireRework(d);
      d.getLabels = vi.fn(async () => [LABELS.AI_STUCK]);
      await coordinateWebhook(d, unlabelled(LABELS.AUTO_MERGING));
      expect(await d.getReworkExpired()).toBe(true);
      expect(await coordinateWebhook(d, pushed("d-late"))).toMatchObject({ outcome: "applied", event: EVENTS.REWORK_PUSHED });
      expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
    });

    it(`leaving ${LABELS.AI_STUCK} on a review_passed verdict drops the expiry`, async () => {
      const d = deps([]);
      await expireRework(d);
      await coordinateWebhook(d, verdict({ outcome: "review_passed" }));
      expect(await d.getReworkExpired()).toBe(false);
    });

    it(`a later entry into ${LABELS.AI_STUCK} by the review cap resets the expiry, so a person's push keeps it`, async () => {
      const d = deps([]);
      await expireRework(d);
      d.getLabels = vi.fn(async () => [LABELS.AI_REVIEWING]);
      await d.setReviewLoop({ botRounds: MAX_BOT_REVIEW_REWORKS, fixPending: false });
      await coordinateWebhook(d, verdict({ outcome: "review_findings", findings: 1 }));
      expect(await d.getReworkExpired()).toBe(false);
      d.getLabels = vi.fn(async () => [LABELS.AI_STUCK]);
      expect(await coordinateWebhook(d, pushed("d-person-push"))).toMatchObject({ outcome: "dropped_no_rule", from: LABELS.AI_STUCK });
      expect(d.removeLabel).not.toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
    });

    it("a later expiry of another run resets the expiry", async () => {
      const d = deps([]);
      await expireRework(d);
      d.getLabels = vi.fn(async () => [LABELS.AI_REVIEWING]);
      await d.setPendingFire({ owner: OWNER, repo: REPO, issueNumber: PR, run: ROUTINES.REVIEW_LOOP, retried: true });
      await coordinateWatchdogExpired(d);
      expect(await d.getReworkExpired()).toBe(false);
    });

    it("a shadow or refused expiry takes the expiry back", async () => {
      const d = deps([LABELS.AUTO_REWORKING]);
      d.enforced = (e) => e !== EVENTS.WATCHDOG_EXPIRED;
      await d.setPendingFire({ owner: OWNER, repo: REPO, issueNumber: PR, run: ROUTINES.REWORK_LOOP, retried: true });
      await coordinateWatchdogExpired(d);
      expect(await d.getReworkExpired()).toBe(false);
    });

    it(`a retried alarm that finds ${LABELS.AI_STUCK} already applied keeps the expiry`, async () => {
      const d = deps([LABELS.AI_STUCK]);
      await d.setPendingFire({ owner: OWNER, repo: REPO, issueNumber: PR, run: ROUTINES.REWORK_LOOP, retried: true });
      expect(await coordinateWatchdogExpired(d)).toMatchObject({ outcome: "dropped_no_rule" });
      expect(await d.getReworkExpired()).toBe(true);
    });

    it(`re-adding ${LABELS.AUTO_MERGING} with a red gate keeps the expiry while the PR stays ${LABELS.AI_STUCK}`, async () => {
      const d = deps([], green);
      await expireRework(d);
      d.getLabels = vi.fn(async () => [LABELS.AI_STUCK, LABELS.AUTO_MERGING]);
      d.getMergeGateFacts = vi.fn(async () => red);
      await coordinateWebhook(d, labelled(LABELS.AUTO_MERGING));
      expect(await d.getReworkExpired()).toBe(true);
    });

    it("the expiry is recorded before the label write, so a failed write keeps it for the retry", async () => {
      const d = deps([LABELS.AUTO_REWORKING]);
      d.addLabel = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined);
      await d.setPendingFire({ owner: OWNER, repo: REPO, issueNumber: PR, run: ROUTINES.REWORK_LOOP, retried: true });
      await expect(coordinateWatchdogExpired(d)).rejects.toThrow("boom");
      expect(await d.getReworkExpired()).toBe(true);
    });
  });

  it(`re-adding ${LABELS.AI_REVIEWING} to a kept ${LABELS.AI_STUCK} PR starts with fresh review counts`, async () => {
    const d = deps([LABELS.AI_STUCK]);
    await d.setReviewLoop({ botRounds: 2, fixPending: false });
    await d.setCiFix({ attempts: MAX_CI_FIX_ATTEMPTS, pending: false, returnTo: LABELS.AI_REVIEWING });
    expect(await coordinateWebhook(d, pushed("d-person-push"))).toMatchObject({ outcome: "dropped_no_rule" });
    expect(d.removeLabel).not.toHaveBeenCalled();
    d.getLabels = vi.fn(async () => [LABELS.AI_STUCK, LABELS.AI_REVIEWING]);
    await coordinateWebhook(d, labelled(LABELS.AI_REVIEWING));
    expect(await d.getReviewLoop()).toBeNull();
    expect(await d.getCiFix()).toBeNull();
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
  });

  it("a restart resets the CI-fix count", async () => {
    const d = deps([LABELS.AI_STUCK, LABELS.AUTO_REWORKING]);
    await d.setReviewLoop({ botRounds: 1, fixPending: false });
    await d.setCiFix({ attempts: MAX_CI_FIX_ATTEMPTS, pending: false, returnTo: LABELS.AI_REVIEWING });
    await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    expect(await d.getCiFix()).toBeNull();
  });

  it("a person's rework from a stuck PR with a CI fix pending is left to the CI-fix path", async () => {
    const d = deps([LABELS.AI_STUCK, LABELS.AUTO_REWORKING]);
    await d.setReviewLoop({ botRounds: 1, fixPending: false });
    await d.setCiFix({ attempts: 1, pending: true });
    await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    expect(await d.getReviewLoop()).toBeNull();
    const after = deps([LABELS.AUTO_REWORKING]);
    await after.setCiFix(await d.getCiFix());
    expect(await coordinateWebhook(after, pushed())).toMatchObject({ event: EVENTS.CI_FIX_PUSHED });
    expect(d.commentOnIssue).not.toHaveBeenCalled();
  });

  it("a person's rework from no state still just clears the label", async () => {
    const d = deps([LABELS.AUTO_REWORKING]);
    await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    expect(await d.getReviewLoop()).toBeNull();
    expect(await coordinateWebhook(d, pushed())).toMatchObject({ event: EVENTS.REWORK_PUSHED });
    expect(d.addLabel).not.toHaveBeenCalled();
  });

  it(`an ${LABELS.AUTO_MERGING} CI fix still goes back to ${LABELS.AUTO_MERGING}`, async () => {
    const d = deps([LABELS.AUTO_REWORKING]);
    await d.setCiFix({ attempts: 1, pending: true });
    expect(await coordinateWebhook(d, pushed())).toMatchObject({ event: EVENTS.CI_FIX_PUSHED });
  });
});

describe("review-loop's verdicts", () => {
  it("findings: a counted round for rework-loop, with a comment", async () => {
    const d = deps([LABELS.AI_REVIEWING]);
    expect(await coordinateWebhook(d, verdict({ outcome: "review_findings", findings: 2 }))).toMatchObject({
      event: EVENTS.REVIEW_FINDINGS,
    });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AUTO_REWORKING);
    expectFiredOnce(d, ROUTINES.REWORK_LOOP);
    expect(await d.getReviewLoop()).toEqual({ botRounds: 1, fixPending: true });
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/Review round 1 of 3/));
  });

  it(`findings past MAX_BOT_REVIEW_REWORKS: ${LABELS.AI_STUCK}, nothing fired`, async () => {
    const d = deps([LABELS.AI_REVIEWING]);
    await d.setReviewLoop({ botRounds: MAX_BOT_REVIEW_REWORKS, fixPending: false });
    expect(await coordinateWebhook(d, verdict({ outcome: "review_findings", findings: 1 }))).toMatchObject({
      event: EVENTS.REWORK_CAP_REACHED,
    });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/asked for changes 3 times/));
  });

  it(`pass: ${LABELS.AI_REVIEWING} swapped for ${LABELS.READY_FOR_REVIEW}, and the counts reset for the next stage`, async () => {
    const d = deps([LABELS.AI_REVIEWING]);
    await d.setReviewLoop({ botRounds: 2, fixPending: false });
    await d.setCiFix({ attempts: 2, pending: false, returnTo: LABELS.AI_REVIEWING });
    expect(await coordinateWebhook(d, verdict({ outcome: "review_passed" }))).toMatchObject({ event: EVENTS.REVIEW_PASSED });
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_REVIEWING);
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.READY_FOR_REVIEW);
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(await d.getReviewLoop()).toBeNull();
    expect(await d.getCiFix()).toBeNull();
  });

  it(`or asks for another review: ${LABELS.READY_FOR_REVIEW} swapped for ${LABELS.AI_REVIEWING}, and the review fires on green CI`, async () => {
    const d = deps([LABELS.READY_FOR_REVIEW, LABELS.AI_REVIEWING]);
    await coordinateWebhook(d, labelled(LABELS.AI_REVIEWING));
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.READY_FOR_REVIEW);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.REVIEW_LOOP);
  });

  it(`then a person approves: ${LABELS.READY_FOR_REVIEW} swapped for ${LABELS.AUTO_MERGING}, merge-flow fired`, async () => {
    const d = deps([LABELS.READY_FOR_REVIEW, LABELS.AUTO_MERGING]);
    expect(await coordinateWebhook(d, labelled(LABELS.AUTO_MERGING))).toMatchObject({ event: EVENTS.LABELLED_AUTO_MERGING });
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.READY_FOR_REVIEW);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.MERGE_FLOW);
  });

  it(`block: ${LABELS.AI_BLOCKED}, nothing fired, waits for a person`, async () => {
    const d = deps([LABELS.AI_REVIEWING]);
    expect(await coordinateWebhook(d, verdict({ outcome: "review_blocked", reason: "wrong approach" }))).toMatchObject({
      event: EVENTS.REVIEW_BLOCKED,
    });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_BLOCKED);
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });
});

describe("bot and human review rounds are counted separately", () => {
  it("a person's rounds used up don't stop the review's findings", async () => {
    const d = deps([LABELS.AI_REVIEWING], green, { getReviewReworks: vi.fn(async () => MAX_REVIEW_REWORKS) });
    expect(await coordinateWebhook(d, verdict({ outcome: "review_findings", findings: 1 }))).toMatchObject({
      event: EVENTS.REVIEW_FINDINGS,
    });
  });

  it(`the review's rounds used up don't stop a person's ${LABELS.AUTO_REWORKING}`, async () => {
    const d = deps([LABELS.AUTO_REWORKING]);
    await d.setReviewLoop({ botRounds: MAX_BOT_REVIEW_REWORKS, fixPending: false });
    expect(await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING))).toMatchObject({ event: EVENTS.LABELLED_AUTO_REWORKING });
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.REWORK_LOOP);
  });

  it(`a person retrying ${LABELS.AUTO_REWORKING} from ${LABELS.AI_STUCK} resets the review's count too`, async () => {
    const d = deps([LABELS.AI_STUCK, LABELS.AUTO_REWORKING]);
    await d.setReviewLoop({ botRounds: MAX_BOT_REVIEW_REWORKS, fixPending: false });
    await coordinateWebhook(d, labelled(LABELS.AUTO_REWORKING));
    expect(await d.getReviewLoop()).toEqual({ botRounds: 0, fixPending: true });
  });
});

describe(`the sweep and a PR left in ${LABELS.AI_REVIEWING}`, () => {
  const ref = { owner: OWNER, repo: REPO, issueNumber: PR };
  const opts = { enforced: true, now: Date.parse("2026-10-04T12:00:00Z") };
  const idle = { lastActivityAt: async () => "2026-10-04 08:00:00" };

  it("idle, CI green, nothing out: the gate fires review-loop", async () => {
    const d = deps([LABELS.AI_REVIEWING], green, idle);
    const result = await coordinateReconcile(d, ref, opts);
    expect(result).toMatchObject({ outcome: "gated", result: { outcome: "applied", event: EVENTS.REVIEW_CI_PASSED } });
    expectFiredOnce(d, ROUTINES.REVIEW_LOOP);
  });

  it("the sweep in shadow mode still runs the gate: CI green, no pending fire -> review-loop fired once, with a row", async () => {
    const d = deps([LABELS.AI_REVIEWING], green, idle);
    const result = await coordinateReconcile(d, ref, { ...opts, enforced: false });
    expect(result).toMatchObject({ outcome: "gated", result: { outcome: "applied", event: EVENTS.REVIEW_CI_PASSED } });
    expectFiredOnce(d, ROUTINES.REVIEW_LOOP);
    expect(d.logTransition).toHaveBeenCalledWith(expect.objectContaining({ event: EVENTS.REVIEW_CI_PASSED, actor: "sweep" }));
  });

  it("the sweep's re-fire budget spent: the gate isn't run, nothing fired", async () => {
    const d = deps([LABELS.AI_REVIEWING], green, idle);
    expect(await coordinateReconcile(d, ref, { ...opts, budget: false })).toMatchObject({ outcome: "would_refire" });
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it("this repo's watchdog in shadow: the gate isn't run (a dying review would be re-fired every sweep), only logged", async () => {
    const d = deps([LABELS.AI_REVIEWING], green, { ...idle, enforced: (e) => e !== EVENTS.WATCHDOG_EXPIRED });
    expect(await coordinateReconcile(d, ref, opts)).toMatchObject({ outcome: "would_refire", held: "watchdog_shadow" });
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(d.logTransition).toHaveBeenCalledWith(expect.objectContaining({ event: "reconcile_refire" }));
  });

  it("a review already pending: nothing fired, and the skip is logged", async () => {
    const d = deps([LABELS.AI_REVIEWING], green, idle);
    await d.setPendingFire({ ...ref, run: ROUTINES.REVIEW_LOOP, dueAt: opts.now - 60 * 60_000 });
    vi.mocked(d.watchdogArmed).mockResolvedValue(false);
    expect(await coordinateReconcile(d, ref, opts)).toEqual({ outcome: "gated", result: { outcome: "no_event" } });
    expect(d.fireRoutine).not.toHaveBeenCalled();
    expect(d.logTransition).toHaveBeenCalledWith(
      expect.objectContaining({ event: "review_gate_skipped", droppedReason: expect.stringMatching(/already pending/), actor: "sweep" }),
    );
  });

  it("idle, CI still running: nothing fired", async () => {
    const d = deps([LABELS.AI_REVIEWING], running, idle);
    expect(await coordinateReconcile(d, ref, opts)).toEqual({ outcome: "gated", result: { outcome: "no_event" } });
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });
});

describe("a repo's lowered caps (the e2e sandbox's)", () => {
  const caps = { ...DEFAULT_CAPS, ciFixAttempts: 1, botReviewReworks: 1 };

  it("review findings: the second round is past a cap of 1", async () => {
    const d = deps([LABELS.AI_REVIEWING], green, { caps });
    await d.setReviewLoop({ botRounds: 1, fixPending: false });
    expect(await coordinateWebhook(d, verdict({ outcome: "review_findings", findings: 1 }))).toMatchObject({
      event: EVENTS.REWORK_CAP_REACHED,
    });
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/asked for changes 1 times, the most it's given \(1\)/));
  });

  it(`CI fixes under ${LABELS.AI_REVIEWING}: the first says 'attempt 1 of 1', the second is past the cap`, async () => {
    const d = deps([LABELS.AI_REVIEWING], red, { caps });
    await coordinateWebhook(d, checkSuite("s-1"));
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/attempt 1 of 1/));
    await d.setCiFix({ attempts: 1, pending: false, returnTo: LABELS.AI_REVIEWING });
    expect(await coordinateWebhook(d, checkSuite("s-2"))).toMatchObject({ event: EVENTS.REWORK_CAP_REACHED });
  });
});
