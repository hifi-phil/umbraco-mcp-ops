import { describe, expect, it, vi } from "vitest";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { coordinateWebhook, unapprovedHeadReason } from "../../src/coordinate";
import { fakeDeps, gateFacts, input } from "./helpers";

// #594: on PR #593 a rework pushed 16 s after a person added LABELS.AUTO_MERGING, and
// merge-flow merged that unseen head. The Worker now keeps the head the label
// approved and blocks any other, except its own CI fix and a merge of the base.
const A = "a".repeat(40);
const B = "b".repeat(40);
const BASE = "c".repeat(40);
const person = { login: "phil", type: "User" as const };

const labelled = (head: string | null) =>
  input({ payload: { action: "pull_request.labeled", label: { name: LABELS.AUTO_MERGING }, sender: person, pull_request: { head_sha: head } } });
const pushed = (head: string) => input({ deliveryId: `push-${head[0]}`, payload: { action: "pull_request.synchronize", sender: person, pull_request: { head_sha: head } } });
const suiteDone = input({ payload: { action: "check_suite.completed", check_suite: { conclusion: "success", status: "completed" } } });

describe(`the head approved with ${LABELS.AUTO_MERGING} (#594)`, () => {
  it("adding the label records the head the event saw", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]), getMergeGateFacts: vi.fn(async () => gateFacts({ headSha: A })) });
    expect(await coordinateWebhook(deps, labelled(A))).toMatchObject({ outcome: "applied", event: EVENTS.LABELLED_AUTO_MERGING });
    expect(await deps.getApprovedHead()).toBe(A);
  });

  it("a head that moved before the label event was handled -> blocked, not merged", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]), getMergeGateFacts: vi.fn(async () => gateFacts({ headSha: B })) });
    expect(await coordinateWebhook(deps, labelled(A))).toMatchObject({ outcome: "applied", event: EVENTS.MERGE_GATE_FAILED_HARD });
    expect(deps.addLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, LABELS.MERGE_BLOCKED);
    expect(deps.commentOnIssue).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, expect.stringContaining("nobody has approved them"));
    expect(deps.fireRoutine).not.toHaveBeenCalled();
  });

  it(`a push while ${LABELS.AUTO_MERGING} is on -> swapped for ${LABELS.MERGE_BLOCKED} (the #593 case)`, async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]), getCommitParents: vi.fn(async () => [A]) });
    await deps.setApprovedHead(A);
    expect(await coordinateWebhook(deps, pushed(B))).toMatchObject({ outcome: "applied", event: EVENTS.MERGE_GATE_FAILED_HARD });
    expect(deps.removeLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, LABELS.AUTO_MERGING);
    expect(deps.addLabel).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, LABELS.MERGE_BLOCKED);
    expect(deps.commentOnIssue).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, expect.stringContaining("approved `aaaaaaa`, head now `bbbbbbb`"));
  });

  it("a push that merges the base into the approved head (merge-flow's branch update) -> approved head moves on, nothing blocked", async () => {
    const deps = fakeDeps({
      getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]),
      getCommitParents: vi.fn(async () => [A, BASE]),
      isInPrBase: vi.fn(async () => true),
      mergeAddsOnlyBase: vi.fn(async () => true),
    });
    await deps.setApprovedHead(A);
    expect(await coordinateWebhook(deps, pushed(B))).toEqual({ outcome: "no_event" });
    expect(await deps.getApprovedHead()).toBe(B);
    expect(deps.isInPrBase).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, BASE);
    expect(deps.mergeAddsOnlyBase).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", A, B, BASE);
    expect(deps.addLabel).not.toHaveBeenCalled();
  });

  it("a merge on top of the approved head whose second parent is NOT in the base -> blocked", async () => {
    const deps = fakeDeps({
      getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]),
      getCommitParents: vi.fn(async () => [A, BASE]),
      isInPrBase: vi.fn(async () => false),
    });
    await deps.setApprovedHead(A);
    expect(await coordinateWebhook(deps, pushed(B))).toMatchObject({ event: EVENTS.MERGE_GATE_FAILED_HARD });
    expect(await deps.getApprovedHead()).toBe(A);
    expect(deps.commentOnIssue).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, expect.stringContaining("nobody has approved them"));
  });

  it("parents [approved, base commit] but the merge holds other content -> blocked", async () => {
    const deps = fakeDeps({
      getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]),
      getCommitParents: vi.fn(async () => [A, BASE]),
      isInPrBase: vi.fn(async () => true),
      mergeAddsOnlyBase: vi.fn(async () => false),
    });
    await deps.setApprovedHead(A);
    expect(await coordinateWebhook(deps, pushed(B))).toMatchObject({ event: EVENTS.MERGE_GATE_FAILED_HARD });
    expect(await deps.getApprovedHead()).toBe(A);
    expect(deps.commentOnIssue).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, expect.stringContaining("nobody has approved them"));
  });

  it("GitHub can't say whether the merge holds only the base's changes -> blocked, with a reason that says so", async () => {
    const deps = fakeDeps({
      getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]),
      getCommitParents: vi.fn(async () => [A, BASE]),
      isInPrBase: vi.fn(async () => true),
      mergeAddsOnlyBase: vi.fn(async () => null),
    });
    await deps.setApprovedHead(A);
    expect(await coordinateWebhook(deps, pushed(B))).toMatchObject({ event: EVENTS.MERGE_GATE_FAILED_HARD });
    expect(deps.commentOnIssue).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, expect.stringContaining("couldn't verify"));
  });

  it("a one-parent or [base, approved] push, or an octopus merge, never reaches the base checks", async () => {
    for (const parents of [[A], [BASE, A], [A, BASE, "d".repeat(40)]]) {
      const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]), getCommitParents: vi.fn(async () => parents), isInPrBase: vi.fn(async () => true), mergeAddsOnlyBase: vi.fn(async () => true) });
      await deps.setApprovedHead(A);
      expect(await coordinateWebhook(deps, pushed(B))).toMatchObject({ event: EVENTS.MERGE_GATE_FAILED_HARD });
      expect(deps.isInPrBase).not.toHaveBeenCalled();
      expect(deps.mergeAddsOnlyBase).not.toHaveBeenCalled();
    }
  });

  it("GitHub can't say what the commit's parents are -> blocked, with a reason that says so", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]), getCommitParents: vi.fn(async () => null) });
    await deps.setApprovedHead(A);
    expect(await coordinateWebhook(deps, pushed(B))).toMatchObject({ event: EVENTS.MERGE_GATE_FAILED_HARD });
    expect(deps.commentOnIssue).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, expect.stringContaining("couldn't verify"));
  });

  it("GitHub can't say whether the second parent is in the base -> blocked, with a reason that says so", async () => {
    const deps = fakeDeps({
      getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]),
      getCommitParents: vi.fn(async () => [A, BASE]),
      isInPrBase: vi.fn(async () => null),
    });
    await deps.setApprovedHead(A);
    expect(await coordinateWebhook(deps, pushed(B))).toMatchObject({ event: EVENTS.MERGE_GATE_FAILED_HARD });
    expect(deps.commentOnIssue).toHaveBeenCalledWith("hifi-phil", "umbraco-mcp-ops", 412, expect.stringContaining("couldn't verify"));
  });

  it("the label handler falls back to the fetched head when the event carries none", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]), getMergeGateFacts: vi.fn(async () => gateFacts({ headSha: A })) });
    await coordinateWebhook(deps, labelled(null));
    expect(await deps.getApprovedHead()).toBe(A);
  });

  it("a merge commit on top of something else isn't a branch update -> blocked", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]), getCommitParents: vi.fn(async () => [BASE, A]) });
    await deps.setApprovedHead(A);
    expect(await coordinateWebhook(deps, pushed(B))).toMatchObject({ event: EVENTS.MERGE_GATE_FAILED_HARD });
  });

  it("no approved head known (labelled before this change) -> a push changes nothing, as before", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]) });
    expect(await coordinateWebhook(deps, pushed(B))).toEqual({ outcome: "no_event" });
    expect(deps.addLabel).not.toHaveBeenCalled();
  });

  it(`the Worker's own CI-fix push -> back to ${LABELS.AUTO_MERGING}, and that head is the approved one`, async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_REWORKING]), getCiFix: vi.fn(async () => ({ attempts: 1, pending: true })) });
    await deps.setApprovedHead(A);
    expect(await coordinateWebhook(deps, pushed(B))).toMatchObject({ outcome: "applied", event: EVENTS.CI_FIX_PUSHED });
    expect(await deps.getApprovedHead()).toBe(B);
  });

  it("CI green on a head nobody approved -> blocked, merge-flow not fired again", async () => {
    const deps = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AUTO_MERGING]), getMergeGateFacts: vi.fn(async () => gateFacts({ headSha: B })) });
    await deps.setApprovedHead(A);
    expect(await coordinateWebhook(deps, suiteDone)).toMatchObject({ event: EVENTS.MERGE_GATE_FAILED_HARD });
    expect(deps.fireRoutine).not.toHaveBeenCalled();
  });

  it("unapprovedHeadReason: null when either head is unknown or they match", () => {
    expect(unapprovedHeadReason(null, B)).toBeNull();
    expect(unapprovedHeadReason(A, null)).toBeNull();
    expect(unapprovedHeadReason(A, A)).toBeNull();
    expect(unapprovedHeadReason(A, B)).toContain("aaaaaaa");
  });
});
