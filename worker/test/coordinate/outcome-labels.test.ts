// The Worker applies every lane label: build_succeeded hands its PR the review
// label, and rework_no_change, merge_blocked and discussion_capped replace the
// last label writes a session made itself.
import { describe, expect, it, vi } from "vitest";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { coordinateWebhook, type Deps } from "../../src/coordinate";
import { fakeDeps, gateFacts, input } from "./helpers";

const OWNER = "hifi-phil";
const REPO = "umbraco-mcp-ops";
const ISSUE = 364;
const PR = 412;

const outcomeComment = (issueNumber: number, routine: string, json: Record<string, unknown>, association = "OWNER", deliveryId = "d-outcome") =>
  input({
    deliveryId,
    issueNumber,
    payload: {
      action: "issue_comment.created",
      comment: { author_association: association, body: `Done.\n\n<!-- agent-outcome:${routine} -->\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\`` },
    },
  });
const deps = (labels: string[], overrides: Partial<Deps> = {}) => fakeDeps({ getLabels: vi.fn(async () => labels), ...overrides });

describe("build_succeeded hands its PR the review", () => {
  const built = (association = "OWNER") => outcomeComment(ISSUE, ROUTINES.ISSUE_BUILD_LOOP, { outcome: "build_succeeded", pr: PR }, association);

  it("the issue moves on and the PR is handed a review request, under its own delivery id", async () => {
    const d = deps([LABELS.AI_READY]);
    expect(await coordinateWebhook(d, built())).toMatchObject({ outcome: "applied", event: EVENTS.BUILD_SUCCEEDED });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, ISSUE, LABELS.PR_OPEN);
    expect(d.forward).toHaveBeenCalledWith(
      { owner: OWNER, repo: REPO, issueNumber: PR },
      { action: "orchestrator.review_requested", reviewRequest: { requestedBy: ISSUE } },
      `d-outcome:#${PR}`,
    );
  });

  it("an issue an agent raised passes the agent's name (from its own DO) to the PR's request", async () => {
    const d = deps([LABELS.AI_READY]);
    await d.setReviewAgent("one");
    await coordinateWebhook(d, built());
    expect(d.forward).toHaveBeenCalledWith(
      { owner: OWNER, repo: REPO, issueNumber: PR },
      { action: "orchestrator.review_requested", reviewRequest: { requestedBy: ISSUE, agent: "one" } },
      `d-outcome:#${PR}`,
    );
  });

  it("an untrusted commenter's report hands nothing on", async () => {
    const d = deps([LABELS.AI_READY]);
    await coordinateWebhook(d, built("NONE"));
    expect(d.forward).not.toHaveBeenCalled();
  });

  it("an issue the outcome doesn't apply to hands nothing on", async () => {
    const d = deps([LABELS.AUTO_RELEASING]);
    await coordinateWebhook(d, built());
    expect(d.forward).not.toHaveBeenCalled();
  });

  it("a PR naming itself is not handed on", async () => {
    const d = deps([LABELS.AI_READY]);
    await coordinateWebhook(d, outcomeComment(PR, ROUTINES.ISSUE_BUILD_LOOP, { outcome: "build_succeeded", pr: PR }));
    expect(d.forward).not.toHaveBeenCalled();
  });
});

describe("the PR's side of the hand-off", () => {
  const request = input({
    deliveryId: `d-outcome:#${PR}`,
    issueNumber: PR,
    payload: { action: "orchestrator.review_requested", reviewRequest: { requestedBy: ISSUE } },
  });
  const green = gateFacts({ checkRuns: [{ status: "completed", conclusion: "success", name: "test" }] });

  it("adds the review label and gates it as a person's would: CI green fires review-loop", async () => {
    const d = deps([], { getMergeGateFacts: vi.fn(async () => green) });
    expect(await coordinateWebhook(d, request)).toMatchObject({ outcome: "applied", event: EVENTS.REVIEW_CI_PASSED });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_REVIEWING);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.REVIEW_LOOP);
  });

  it("a request that names an agent saves it in the PR's own DO, even when review is already on", async () => {
    const named = input({
      deliveryId: `d-outcome:#${PR}`,
      issueNumber: PR,
      payload: { action: "orchestrator.review_requested", reviewRequest: { requestedBy: ISSUE, agent: "one" } },
    });
    const fresh = deps([], { getMergeGateFacts: vi.fn(async () => green) });
    await coordinateWebhook(fresh, named);
    expect(fresh.setReviewAgent).toHaveBeenCalledWith("one");

    const already = deps([LABELS.AI_REVIEWING]);
    await coordinateWebhook(already, named);
    expect(already.setReviewAgent).toHaveBeenCalledWith("one");
    expect(await already.getReviewAgent()).toBe("one");

    const plain = deps([]);
    await coordinateWebhook(plain, request);
    expect(plain.setReviewAgent, "no name in the request: nothing saved").not.toHaveBeenCalled();
  });

  it("CI still running: labelled, nothing fired yet", async () => {
    const running = gateFacts({ checkRuns: [{ status: "in_progress", conclusion: null, name: "test" }] });
    const d = deps([], { getMergeGateFacts: vi.fn(async () => running) });
    expect(await coordinateWebhook(d, request)).toMatchObject({ outcome: "applied", event: EVENTS.LABELLED_AI_REVIEWING });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_REVIEWING);
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it("a PR that is closed, or can't be read as a PR, gets no label", async () => {
    for (const getPullDetails of [
      vi.fn(async () => ({ headRef: "b", headSha: "s", baseRef: "dev", defaultBranch: "dev", merged: true, open: false })),
      vi.fn(async () => {
        throw new Error("GitHub API GET /pulls/1 failed: 404 Not Found");
      }),
    ]) {
      const d = deps([], { getMergeGateFacts: vi.fn(async () => green), getPullDetails });
      expect(await coordinateWebhook(d, request)).toMatchObject({ outcome: "stale_label" });
      expect(d.addLabel).not.toHaveBeenCalled();
      expect(d.fireRoutine).not.toHaveBeenCalled();
    }
  });

  it("a PR whose review is already out isn't changed", async () => {
    const d = deps([LABELS.AI_REVIEWING], { getMergeGateFacts: vi.fn(async () => green) });
    await d.setPendingFire({ owner: OWNER, repo: REPO, issueNumber: PR, run: ROUTINES.REVIEW_LOOP });
    expect(await coordinateWebhook(d, request)).toMatchObject({ outcome: "stale_label" });
    expect(d.addLabel).not.toHaveBeenCalled();
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it("a label left by a delivery that failed before its rule ran is completed, not re-added", async () => {
    const d = deps([LABELS.AI_REVIEWING], { getMergeGateFacts: vi.fn(async () => green) });
    expect(await coordinateWebhook(d, request)).toMatchObject({ outcome: "applied", event: EVENTS.REVIEW_CI_PASSED });
    expect(d.addLabel).not.toHaveBeenCalled();
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.REVIEW_LOOP);
  });

  it("a PR already in another state with the label on isn't changed", async () => {
    const d = deps([LABELS.AI_REVIEWING, LABELS.READY_FOR_REVIEW]);
    expect(await coordinateWebhook(d, request)).toMatchObject({ outcome: "stale_label" });
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });

  it("a PR in a state with no review rule is left alone, and the drop is logged", async () => {
    const d = deps([LABELS.AUTO_MERGING]);
    expect(await coordinateWebhook(d, request)).toMatchObject({ outcome: "dropped_no_rule" });
    expect(d.addLabel).not.toHaveBeenCalled();
    expect(d.logTransition).toHaveBeenCalledWith(expect.objectContaining({ event: EVENTS.LABELLED_AI_REVIEWING, droppedReason: expect.stringContaining(LABELS.AUTO_MERGING) }));
  });
});

describe("rework_no_change", () => {
  const none = (association = "OWNER") => outcomeComment(PR, ROUTINES.REWORK_LOOP, { outcome: "rework_no_change", reason: "nothing to push" }, association);

  it(`takes ${LABELS.AUTO_REWORKING} off, with a log row`, async () => {
    const d = deps([LABELS.AUTO_REWORKING]);
    expect(await coordinateWebhook(d, none())).toMatchObject({ outcome: "applied", event: EVENTS.REWORK_NO_CHANGE });
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AUTO_REWORKING);
    expect(d.logTransition).toHaveBeenCalledWith(expect.objectContaining({ event: EVENTS.REWORK_NO_CHANGE, fromState: LABELS.AUTO_REWORKING, droppedReason: null }));
  });

  it("ends a pending CI fix, as the label coming off does", async () => {
    const d = deps([LABELS.AUTO_REWORKING]);
    await d.setCiFix({ attempts: 1, pending: true });
    await coordinateWebhook(d, none());
    expect(await d.getCiFix()).toMatchObject({ pending: false });
  });

  it("from the wrong state it's dropped and logged, and nothing changes", async () => {
    const d = deps([LABELS.AUTO_MERGING]);
    await d.setCiFix({ attempts: 1, pending: true });
    expect(await coordinateWebhook(d, none())).toMatchObject({ outcome: "dropped_no_rule" });
    expect(d.removeLabel).not.toHaveBeenCalled();
    expect(await d.getCiFix()).toMatchObject({ pending: true });
    expect(d.logTransition).toHaveBeenCalledWith(expect.objectContaining({ event: EVENTS.REWORK_NO_CHANGE, droppedReason: expect.any(String) }));
  });

  it("an untrusted commenter's report is ignored", async () => {
    const d = deps([LABELS.AUTO_REWORKING]);
    expect(await coordinateWebhook(d, none("NONE"))).toEqual({ outcome: "no_event" });
    expect(d.removeLabel).not.toHaveBeenCalled();
  });
});

describe("merge_blocked", () => {
  const blocked = outcomeComment(PR, ROUTINES.MERGE_FLOW, { outcome: "merge_blocked", reason: "branch protection requires a code owner" });

  it(`swaps ${LABELS.AUTO_MERGING} for ${LABELS.MERGE_BLOCKED} and comments the reason`, async () => {
    const d = deps([LABELS.AUTO_MERGING]);
    expect(await coordinateWebhook(d, blocked)).toMatchObject({ outcome: "applied", event: EVENTS.MERGE_BLOCKED });
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AUTO_MERGING);
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.MERGE_BLOCKED);
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringContaining("branch protection requires a code owner"));
  });

  it("from the wrong state it's dropped and logged, with no label or comment", async () => {
    const d = deps([LABELS.AI_REVIEWING]);
    expect(await coordinateWebhook(d, blocked)).toMatchObject({ outcome: "dropped_no_rule" });
    expect(d.addLabel).not.toHaveBeenCalled();
    expect(d.commentOnIssue).not.toHaveBeenCalled();
    expect(d.logTransition).toHaveBeenCalledWith(expect.objectContaining({ event: EVENTS.MERGE_BLOCKED, droppedReason: expect.any(String) }));
  });
});

describe("discussion_capped", () => {
  const capped = outcomeComment(ISSUE, ROUTINES.ISSUE_DISCUSS_LOOP, { outcome: "discussion_capped" });

  it(`takes ${LABELS.AI_DISCUSSING} off`, async () => {
    const d = deps([LABELS.AI_DISCUSSING]);
    expect(await coordinateWebhook(d, capped)).toMatchObject({ outcome: "applied", event: EVENTS.DISCUSSION_CAPPED });
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, ISSUE, LABELS.AI_DISCUSSING);
  });

  it("from the wrong state it's dropped and logged", async () => {
    const d = deps([LABELS.AI_READY]);
    expect(await coordinateWebhook(d, capped)).toMatchObject({ outcome: "dropped_no_rule" });
    expect(d.removeLabel).not.toHaveBeenCalled();
  });
});

describe("gaps the review found", () => {
  it("rework_no_change ends a pending review fix too", async () => {
    const d = deps([LABELS.AUTO_REWORKING]);
    await d.setReviewLoop({ botRounds: 1, fixPending: true });
    await coordinateWebhook(d, outcomeComment(PR, ROUTINES.REWORK_LOOP, { outcome: "rework_no_change", reason: "nothing to push" }));
    expect(await d.getReviewLoop()).toMatchObject({ fixPending: false });
  });

  it(`rework_no_change from ${LABELS.AI_STUCK} takes it off`, async () => {
    const d = deps([LABELS.AI_STUCK]);
    await coordinateWebhook(d, outcomeComment(PR, ROUTINES.REWORK_LOOP, { outcome: "rework_no_change", reason: "late" }));
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
  });

  it.each([
    [ROUTINES.MERGE_FLOW, { outcome: "merge_blocked", reason: "x" }, [LABELS.AUTO_MERGING]],
    [ROUTINES.ISSUE_DISCUSS_LOOP, { outcome: "discussion_capped" }, [LABELS.AI_DISCUSSING]],
  ])("%s: an untrusted commenter's report is ignored", async (routine, json, labels) => {
    const d = deps(labels);
    expect(await coordinateWebhook(d, outcomeComment(PR, routine, json, "NONE"))).toEqual({ outcome: "no_event" });
    expect(d.addLabel).not.toHaveBeenCalled();
    expect(d.removeLabel).not.toHaveBeenCalled();
    expect(d.commentOnIssue).not.toHaveBeenCalled();
  });

  it("merge_blocked bounds the reason it comments", async () => {
    const d = deps([LABELS.AUTO_MERGING]);
    await coordinateWebhook(d, outcomeComment(PR, ROUTINES.MERGE_FLOW, { outcome: "merge_blocked", reason: "x".repeat(2000) }));
    const body = vi.mocked(d.commentOnIssue).mock.calls[0]![3] as string;
    expect(body.length).toBeLessThan(800);
  });

  it("a failed hand-off fails the delivery, and the redelivery hands on again with the same id", async () => {
    const d = deps([LABELS.AI_READY]);
    vi.mocked(d.forward).mockRejectedValueOnce(new Error("DO down"));
    const built = outcomeComment(ISSUE, ROUTINES.ISSUE_BUILD_LOOP, { outcome: "build_succeeded", pr: PR });
    await expect(coordinateWebhook(d, built)).rejects.toThrow("DO down");
    vi.mocked(d.getLabels).mockResolvedValue([LABELS.PR_OPEN]);
    await coordinateWebhook(d, built);
    expect(d.forward).toHaveBeenCalledTimes(2);
    expect(vi.mocked(d.forward).mock.calls[1]![2]).toBe(`d-outcome:#${PR}`);
  });

  const handOff = () =>
    input({ deliveryId: "d-r", issueNumber: PR, payload: { action: "orchestrator.review_requested", reviewRequest: { requestedBy: ISSUE } } });

  it.each([[LABELS.AI_STUCK], [LABELS.READY_FOR_REVIEW], [LABELS.AI_BLOCKED], [LABELS.AUTO_REWORKING, LABELS.AUTO_MERGING]])(
    "a review request on a PR labelled %s adds no label and is logged as dropped",
    async (...labels) => {
      const d = deps(labels);
      await coordinateWebhook(d, handOff());
      expect(d.addLabel).not.toHaveBeenCalled();
      expect(d.removeLabel).not.toHaveBeenCalled();
      expect(d.logTransition).toHaveBeenCalledWith(expect.objectContaining({ event: EVENTS.LABELLED_AI_REVIEWING, droppedReason: expect.any(String) }));
    },
  );

  it("a review request doesn't relabel a PR already reviewed", async () => {
    const d = deps([LABELS.READY_FOR_REVIEW]);
    await coordinateWebhook(d, handOff());
    expect(d.addLabel).not.toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_REVIEWING);
  });

  it("a failed read of the PR fails the delivery rather than dropping the hand-off", async () => {
    const d = deps([]);
    vi.mocked(d.getPullDetails).mockRejectedValueOnce(new Error("GitHub API GET /repos/o/r/pulls/1 failed: 503 down"));
    await expect(coordinateWebhook(d, handOff())).rejects.toThrow("503");
    expect(d.addLabel).not.toHaveBeenCalled();
  });

  it("a PR that doesn't exist (404) is dropped and logged", async () => {
    const d = deps([]);
    vi.mocked(d.getPullDetails).mockRejectedValueOnce(new Error("GitHub API GET /repos/o/r/pulls/1 failed: 404 Not Found"));
    await coordinateWebhook(d, handOff());
    expect(d.addLabel).not.toHaveBeenCalled();
    expect(d.logTransition).toHaveBeenCalled();
  });
});
