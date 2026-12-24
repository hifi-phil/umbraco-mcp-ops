// #580: a person retrying a stuck PR by swapping LABELS.AI_STUCK for a loop
// label in one edit. GitHub sends two events (the removal, then the label),
// and the Worker can handle them in either order; both are a retry with fresh
// counts, as adding the loop label with LABELS.AI_STUCK still on is.
import { describe, expect, it, vi } from "vitest";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import { MAX_BOT_REVIEW_REWORKS, MAX_CI_FIX_ATTEMPTS, MAX_REVIEW_REWORKS, coordinateWebhook } from "../../src/coordinate";
import { fakeDeps, input } from "./helpers";

const OWNER = "hifi-phil";
const REPO = "umbraco-mcp-ops";
const PR = 412;
const person = { login: "a-person", type: "User" as const };

const change = (action: "labeled" | "unlabeled", name: string, deliveryId: string) =>
  input({ deliveryId, payload: { action: `pull_request.${action}`, label: { name }, sender: person } });

/** A PR the Worker moved to LABELS.AI_STUCK itself (a review rework past its cap),
 * with every count spent. `labels` is what GitHub shows, changed by the test. */
async function stuckPr(opts: { enforced?: boolean } = {}) {
  const labels = { now: [LABELS.AUTO_REWORKING] as string[] };
  const d = fakeDeps({ getLabels: vi.fn(async () => labels.now) });
  if (opts.enforced === false) d.enforced = () => false;
  await d.setReviewReworks(MAX_REVIEW_REWORKS);
  expect(await coordinateWebhook(d, change("labeled", LABELS.AUTO_REWORKING, "d-cap"))).toMatchObject({ event: EVENTS.REWORK_CAP_REACHED });
  await d.setReviewLoop({ botRounds: MAX_BOT_REVIEW_REWORKS, fixPending: false });
  await d.setCiFix({ attempts: MAX_CI_FIX_ATTEMPTS, pending: false, returnTo: LABELS.AI_REVIEWING });
  vi.mocked(d.fireRoutine).mockClear();
  vi.mocked(d.addLabel).mockClear();
  return { d, labels };
}

/** One edit: LABELS.AI_STUCK off and `loop` on, its two events in `order`. */
async function swap(d: ReturnType<typeof fakeDeps>, labels: { now: string[] }, loop: string, order: "removal first" | "label first") {
  labels.now = [loop];
  const removal = () => coordinateWebhook(d, change("unlabeled", LABELS.AI_STUCK, "d-unstuck"));
  const added = () => coordinateWebhook(d, change("labeled", loop, "d-retry"));
  if (order === "removal first") {
    await removal();
    return added();
  }
  const result = await added();
  await removal();
  return result;
}

describe.each(["removal first", "label first"] as const)(`swapping ${LABELS.AI_STUCK} for a loop label in one edit (%s)`, (order) => {
  it(`${LABELS.AI_REVIEWING}: fresh review and CI-fix counts, and the review fires`, async () => {
    const { d, labels } = await stuckPr();
    expect(await swap(d, labels, LABELS.AI_REVIEWING, order)).toMatchObject({ event: EVENTS.REVIEW_CI_PASSED });
    expect(await d.getReviewLoop()).toBeNull();
    expect(await d.getCiFix()).toBeNull();
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.REVIEW_LOOP);
    expect(d.addLabel).not.toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
  });

  it(`${LABELS.AUTO_REWORKING}: a fresh round count, and rework-loop fires`, async () => {
    const { d, labels } = await stuckPr();
    await d.setReworkExpired(true);
    expect(await swap(d, labels, LABELS.AUTO_REWORKING, order)).toMatchObject({ event: EVENTS.LABELLED_AUTO_REWORKING });
    expect(await d.getReviewReworks()).toBe(1);
    expect(await d.getReviewLoop()).toEqual({ botRounds: 0, fixPending: true });
    expect(await d.getCiFix()).toBeNull();
    expect(await d.getReworkExpired()).toBe(false);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.REWORK_LOOP);
  });

  it(`${LABELS.AUTO_MERGING}: a fresh CI-fix count, and merge-flow fires`, async () => {
    const { d, labels } = await stuckPr();
    await d.setReworkExpired(true);
    expect(await swap(d, labels, LABELS.AUTO_MERGING, order)).toMatchObject({ event: EVENTS.LABELLED_AUTO_MERGING });
    expect(await d.getCiFix()).toBeNull();
    expect(await d.getReworkExpired()).toBe(false);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.MERGE_FLOW);
  });
});

describe(`which state the Worker left the PR in`, () => {
  it(`a rule to ${LABELS.AI_STUCK} sets it; the next rule that moves the PR on clears it`, async () => {
    const { d, labels } = await stuckPr();
    expect(await d.getLeftStuck()).toBe(true);
    await swap(d, labels, LABELS.AUTO_REWORKING, "removal first");
    expect(await d.getLeftStuck()).toBe(false);
  });

  it("once the retry moved it on, a later loop label counts as usual", async () => {
    const { d, labels } = await stuckPr();
    await swap(d, labels, LABELS.AUTO_REWORKING, "removal first");
    labels.now = [];
    await coordinateWebhook(d, input({ deliveryId: "d-push", payload: { action: "pull_request.synchronize", sender: person } }));
    labels.now = [LABELS.AUTO_REWORKING];
    await coordinateWebhook(d, change("labeled", LABELS.AUTO_REWORKING, "d-round-2"));
    expect(await d.getReviewReworks()).toBe(2);
  });

  it("a late push that takes the PR out of stuck clears it: the next rework label counts on", async () => {
    const { d, labels } = await stuckPr();
    await d.setReworkExpired(true);
    await d.setReviewReworks(1);
    labels.now = [LABELS.AI_STUCK];
    await coordinateWebhook(d, input({ deliveryId: "d-late", payload: { action: "pull_request.synchronize", sender: person } }));
    expect(d.removeLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_STUCK);
    expect(await d.getLeftStuck()).toBe(false);
    labels.now = [LABELS.AUTO_REWORKING];
    await coordinateWebhook(d, change("labeled", LABELS.AUTO_REWORKING, "d-next"));
    expect(await d.getReviewReworks()).toBe(2);
  });

  it("a late rework_no_change that takes the PR out of stuck clears it too", async () => {
    const { d, labels } = await stuckPr();
    await d.setReworkExpired(true);
    await d.setReviewReworks(1);
    labels.now = [LABELS.AI_STUCK];
    const noChange = input({
      deliveryId: "d-late-nochange",
      payload: {
        action: "issue_comment.created",
        comment: {
          author_association: "OWNER",
          body: `Done.\n\n<!-- agent-outcome:${ROUTINES.REWORK_LOOP} -->\n\`\`\`json\n${JSON.stringify({ outcome: "rework_no_change", reason: "nothing to push" })}\n\`\`\`\n`,
        },
      },
    });
    expect(await coordinateWebhook(d, noChange)).toMatchObject({ event: EVENTS.REWORK_NO_CHANGE });
    expect(await d.getLeftStuck()).toBe(false);
    labels.now = [LABELS.AUTO_REWORKING];
    await coordinateWebhook(d, change("labeled", LABELS.AUTO_REWORKING, "d-next"));
    expect(await d.getReviewReworks()).toBe(2);
  });

  it("the flag is written before the transition is logged, so a failed log keeps it", async () => {
    const labels = { now: [LABELS.AUTO_REWORKING] as string[] };
    const d = fakeDeps({ getLabels: vi.fn(async () => labels.now) });
    await d.setReviewReworks(MAX_REVIEW_REWORKS);
    d.logTransition = vi.fn().mockRejectedValue(new Error("d1 down"));
    await expect(coordinateWebhook(d, change("labeled", LABELS.AUTO_REWORKING, "d-cap"))).rejects.toThrow("d1 down");
    expect(await d.getLeftStuck()).toBe(true);
  });

  it("a PR never stuck: a loop label from no state keeps its count", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_REWORKING]) });
    await d.setReviewReworks(1);
    await coordinateWebhook(d, change("labeled", LABELS.AUTO_REWORKING, "d-round"));
    expect(await d.getReviewReworks()).toBe(2);
  });

  it(`a rule that moves no label (a trigger label removed while ${LABELS.AI_STUCK} stays on) keeps it`, async () => {
    const { d, labels } = await stuckPr();
    labels.now = [LABELS.AI_STUCK];
    await coordinateWebhook(d, change("unlabeled", LABELS.AUTO_REWORKING, "d-trigger-off"));
    expect(await d.getLeftStuck()).toBe(true);
  });

  it(`${LABELS.AUTO_MERGING} added with ${LABELS.AI_STUCK} still on is a retry too: a fresh CI-fix count`, async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_STUCK, LABELS.AUTO_MERGING]) });
    await d.setCiFix({ attempts: MAX_CI_FIX_ATTEMPTS, pending: false, returnTo: LABELS.AUTO_MERGING });
    await coordinateWebhook(d, change("labeled", LABELS.AUTO_MERGING, "d-merge-retry"));
    expect(await d.getCiFix()).toBeNull();
  });

  it(`${LABELS.AUTO_MERGING} on a PR never stuck keeps its CI-fix count`, async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]) });
    const ciFix = { attempts: 1, pending: false, returnTo: LABELS.AUTO_MERGING };
    await d.setCiFix(ciFix);
    await coordinateWebhook(d, change("labeled", LABELS.AUTO_MERGING, "d-merge"));
    expect(await d.getCiFix()).toEqual(ciFix);
  });

  it(`a person's rework on a PR in ${LABELS.READY_FOR_REVIEW} counts no round`, async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.READY_FOR_REVIEW, LABELS.AUTO_REWORKING]) });
    await d.setReviewReworks(1);
    await coordinateWebhook(d, change("labeled", LABELS.AUTO_REWORKING, "d-ask"));
    expect(await d.getReviewReworks()).toBe(1);
  });

  it(`a state a person set by hand after the Worker left it stuck: no retry, the counts stay`, async () => {
    const { d, labels } = await stuckPr();
    labels.now = [LABELS.READY_FOR_REVIEW, LABELS.AI_REVIEWING];
    await coordinateWebhook(d, change("labeled", LABELS.AI_REVIEWING, "d-hand"));
    expect(await d.getCiFix()).not.toBeNull();
  });

  it("in shadow the labels never moved, so it isn't set", async () => {
    const { d } = await stuckPr({ enforced: false });
    expect(d.setLeftStuck).not.toHaveBeenCalled();
  });
});
