import { describe, expect, it } from "vitest";
import { isTier, mayMerge, type MergePolicy } from "./merge-triage";
import { parseOutcomeShape } from "./outcomes";
import { reduce, isWatched } from "./graph";
import { EVENTS } from "./constants/events";
import { LABELS } from "./constants/labels";
import { ROUTINES } from "./constants/routines";

const H = "a".repeat(40);

describe("triage tiers", () => {
  it("knows the four tiers", () => {
    expect(isTier("a")).toBe(true);
    expect(isTier("e")).toBe(false);
  });

  it("a tier merges itself only when the repo switches it on, and a never", () => {
    const dOnly: MergePolicy = new Set(["d"]);
    expect(mayMerge("d", dOnly)).toBe(true);
    expect(mayMerge("c", dOnly)).toBe(false);
    expect(mayMerge("d", new Set())).toBe(false);
    expect(mayMerge("a", new Set(["a", "b", "c", "d"]) as unknown as MergePolicy)).toBe(false);
  });
});

describe("merge_triage_tiered outcome", () => {
  it("needs a tier and a full head SHA", () => {
    expect(parseOutcomeShape({ outcome: "merge_triage_tiered", tier: "c", head: H })).toEqual({ outcome: "merge_triage_tiered", tier: "c", head: H });
    expect(parseOutcomeShape({ outcome: "merge_triage_tiered", tier: "e", head: H })).toBeNull();
    expect(parseOutcomeShape({ outcome: "merge_triage_tiered", tier: "c", head: "abc" })).toBeNull();
    expect(parseOutcomeShape({ outcome: "merge_triage_tiered", tier: "b", head: H, driver: "x".repeat(400) })).toMatchObject({ driver: "x".repeat(300) });
  });
});

describe("triage rules", () => {
  it("a pass on a triage repo goes to triage, firing merge-triage", () => {
    expect(reduce(LABELS.AI_REVIEWING, EVENTS.REVIEW_PASSED_MERGE_TRIAGE)).toMatchObject({ run: ROUTINES.MERGE_TRIAGE });
    expect(reduce(LABELS.AI_STUCK, EVENTS.REVIEW_PASSED_MERGE_TRIAGE)).toMatchObject({ run: ROUTINES.MERGE_TRIAGE });
  });

  it("the Worker's decision merges or hands to a person", () => {
    expect(reduce(LABELS.AI_MERGE_TRIAGING, EVENTS.MERGE_TRIAGE_ALLOWED)).toMatchObject({ run: ROUTINES.MERGE_FLOW, to: { kind: "label", value: LABELS.AUTO_MERGING } });
    expect(reduce(LABELS.AI_MERGE_TRIAGING, EVENTS.MERGE_TRIAGE_HELD)).toMatchObject({ to: { kind: "label", value: LABELS.READY_FOR_REVIEW } });
  });

  it("a triage that never reports goes to a person, not AI_STUCK", () => {
    expect(isWatched(LABELS.AI_MERGE_TRIAGING)).toBe(true);
    expect(reduce(LABELS.AI_MERGE_TRIAGING, EVENTS.WATCHDOG_EXPIRED)).toMatchObject({ to: { kind: "label", value: LABELS.READY_FOR_REVIEW } });
  });

  it("a person can still act during triage", () => {
    for (const e of [EVENTS.LABELLED_AUTO_MERGING, EVENTS.LABELLED_AUTO_REWORKING, EVENTS.LABELLED_AI_REVIEWING, EVENTS.MERGED, EVENTS.WRONG_BASE]) {
      expect(reduce(LABELS.AI_MERGE_TRIAGING, e)).not.toBeNull();
    }
  });
});
