// Triage: on a repo with triage switched on, a passed review goes to
// merge-triage; its merge_triage_tiered outcome merges the PR (the repo allows the
// tier) or hands it to a person. The rating itself is the skill's.
import { describe, expect, it, vi } from "vitest";
import { LABELS } from "@orchestrator/graph/constants/labels";
import { EVENTS } from "@orchestrator/graph/constants/events";
import { ROUTINES } from "@orchestrator/graph/constants/routines";
import type { MergePolicy } from "@orchestrator/graph/merge-triage";
import { coordinateWebhook, type Deps } from "../../src/coordinate";
import { fakeDeps, input } from "./helpers";

const OWNER = "hifi-phil";
const REPO = "umbraco-mcp-ops";
const PR = 412;
const HEAD = "1".repeat(40);

const outcome = (routine: string, json: Record<string, unknown>, association = "OWNER") =>
  input({
    deliveryId: `d-${routine}`,
    payload: {
      action: "issue_comment.created",
      sender: { login: "hifi-phil", type: "User" },
      comment: { author_association: association, body: `Done.\n\n<!-- agent-outcome:${routine} -->\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\`` },
    },
  });
const tiered = (tier: string, extra: Record<string, unknown> = {}, association?: string) =>
  outcome("merge-triage", { outcome: "merge_triage_tiered", tier, head: HEAD, driver: "README.md: docs", ...extra }, association);

const controls = (on: boolean, tiers: string[] = []) => vi.fn(async () => ({ on, policy: new Set(tiers) as MergePolicy }));
const triaging = (over: Partial<Deps> = {}) =>
  fakeDeps({
    getLabels: vi.fn(async () => [LABELS.AI_MERGE_TRIAGING]),
    mergeTriageControls: controls(true, ["d"]),
    ...over,
  });

describe("review_passed with triage", () => {
  it("triage switched on: to AI_MERGE_TRIAGING, firing merge-triage", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_REVIEWING]), mergeTriageControls: controls(true) });
    expect(await coordinateWebhook(d, outcome("review-loop", { outcome: "review_passed" }))).toMatchObject({ outcome: "applied", event: EVENTS.REVIEW_PASSED_MERGE_TRIAGE });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AI_MERGE_TRIAGING);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.MERGE_TRIAGE);
  });

  it("triage off (the default): straight to a person, as before", async () => {
    const d = fakeDeps({ getLabels: vi.fn(async () => [LABELS.AI_REVIEWING]) });
    expect(await coordinateWebhook(d, outcome("review-loop", { outcome: "review_passed" }))).toMatchObject({ outcome: "applied", event: EVENTS.REVIEW_PASSED });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.READY_FOR_REVIEW);
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });
});

describe("merge_triage_tiered", () => {
  it("an allowed tier: AUTO_MERGING, merge-flow fired, the rated head approved", async () => {
    const d = triaging();
    expect(await coordinateWebhook(d, tiered("d"))).toMatchObject({ outcome: "applied", event: EVENTS.MERGE_TRIAGE_ALLOWED });
    expect(d.addLabel).toHaveBeenCalledWith(OWNER, REPO, PR, LABELS.AUTO_MERGING);
    expect(d.fireRoutine).toHaveBeenCalledWith(OWNER, REPO, PR, ROUTINES.MERGE_FLOW);
    expect(d.setApprovedHead).toHaveBeenCalledWith(HEAD);
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/tier d .*merging `1111111`/));
  });

  it("tier a never merges itself, even if a switch says so", async () => {
    const d = triaging({ mergeTriageControls: vi.fn(async () => ({ on: true, policy: new Set(["a", "b", "c", "d"]) as unknown as MergePolicy })) });
    expect(await coordinateWebhook(d, tiered("a"))).toMatchObject({ event: EVENTS.MERGE_TRIAGE_HELD });
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/tier a never merges itself/));
  });

  it("a tier the repo doesn't allow goes to a person", async () => {
    const d = triaging();
    expect(await coordinateWebhook(d, tiered("c"))).toMatchObject({ event: EVENTS.MERGE_TRIAGE_HELD });
    expect(d.commentOnIssue).toHaveBeenCalledWith(OWNER, REPO, PR, expect.stringMatching(/doesn't let tier c merge itself/));
  });

  it("an untrusted author's report is ignored", async () => {
    const d = triaging();
    expect(await coordinateWebhook(d, tiered("d", {}, "NONE"))).toMatchObject({ outcome: "no_event" });
    expect(d.addLabel).not.toHaveBeenCalled();
  });

  it("a report on a PR not in triage does nothing", async () => {
    const d = triaging({ getLabels: vi.fn(async () => [LABELS.READY_FOR_REVIEW]) });
    await coordinateWebhook(d, tiered("d"));
    expect(d.addLabel).not.toHaveBeenCalled();
    expect(d.fireRoutine).not.toHaveBeenCalled();
  });
});
