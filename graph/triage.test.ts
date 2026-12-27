import { describe, expect, it } from "vitest";
import { decideTriage, floorFiles, isTier, pathBound, riskier, type MergePolicy } from "./triage";
import { parseOutcomeShape } from "./outcomes";
import { reduce, isWatched } from "./graph";
import { EVENTS } from "./constants/events";
import { LABELS } from "./constants/labels";
import { ROUTINES } from "./constants/routines";

const H = "a".repeat(40);
const dOnly: MergePolicy = new Set(["d"]);

describe("triage tiers", () => {
  it("orders a as the riskiest", () => {
    expect(riskier("b", "d")).toBe("b");
    expect(riskier("d", "a")).toBe("a");
    expect(isTier("e")).toBe(false);
  });

  it("finds guardrail files wherever they sit", () => {
    expect(floorFiles([".github/workflows/ci.yml", "worker/terraform/main.tf", "plugins/agent-outcomes/x.sh", "src/a.ts", "build/azure-pipelines.yml"])).toEqual([
      ".github/workflows/ci.yml",
      "worker/terraform/main.tf",
      "plugins/agent-outcomes/x.sh",
      "build/azure-pipelines.yml",
    ]);
  });
});

describe("pathBound", () => {
  it("is the riskiest file's path tier; unmatched files are b", () => {
    expect(pathBound(["README.md", "src/x/__tests__/a.test.ts"])).toEqual({ tier: "c", driver: "src/x/__tests__/a.test.ts" });
    expect(pathBound(["src/helpers/x.ts", "src/umbraco-api/tools/a.ts"])).toEqual({ tier: "a", driver: "src/helpers/x.ts" });
    expect(pathBound(["package.json"])).toEqual({ tier: "d", driver: null });
  });
});

describe("decideTriage", () => {
  const base = { reported: "d" as const, paths: ["README.md"], policy: dOnly, ratedHead: H, head: H };

  it("merges an allowed tier at the rated head", () => {
    expect(decideTriage(base)).toEqual({ merge: true, tier: "d" });
  });

  it("holds a session that rates code below its path tier at the path tier", () => {
    const d = decideTriage({ ...base, paths: ["README.md", "src/umbraco-api/tools/form/get/get-form.ts"] });
    expect(d).toMatchObject({ merge: false, tier: "b", why: expect.stringContaining("get-form.ts is tier b by path") });
    expect(decideTriage({ ...base, paths: ["odd.bin"] })).toMatchObject({ merge: false, tier: "b" });
  });

  it("leaves manifests and lockfiles to the session, which reads their contents", () => {
    expect(decideTriage({ ...base, paths: ["package.json", "package-lock.json", "docs/x.md"] })).toEqual({ merge: true, tier: "d" });
  });

  it("holds a guardrail file as tier a, whatever the session reported", () => {
    const d = decideTriage({ ...base, paths: ["README.md", ".github/workflows/x.yml"] });
    expect(d).toMatchObject({ merge: false, tier: "a" });
  });

  it("holds a tier the repo doesn't allow, and tier a always", () => {
    expect(decideTriage({ ...base, reported: "c" })).toMatchObject({ merge: false, tier: "c" });
    expect(decideTriage({ ...base, reported: "a", policy: new Set(["b", "c", "d"]) })).toMatchObject({ merge: false, tier: "a" });
  });

  it("holds a PR that moved on since it was rated", () => {
    expect(decideTriage({ ...base, head: "b".repeat(40) })).toMatchObject({ merge: false });
    expect(decideTriage({ ...base, head: null })).toMatchObject({ merge: false });
  });

  it("holds everything with no tiers switched on", () => {
    expect(decideTriage({ ...base, policy: new Set() })).toMatchObject({ merge: false, tier: "d" });
  });
});

describe("triage_tiered outcome", () => {
  it("needs a tier and a full head SHA", () => {
    expect(parseOutcomeShape({ outcome: "triage_tiered", tier: "c", head: H })).toEqual({ outcome: "triage_tiered", tier: "c", head: H });
    expect(parseOutcomeShape({ outcome: "triage_tiered", tier: "e", head: H })).toBeNull();
    expect(parseOutcomeShape({ outcome: "triage_tiered", tier: "c", head: "abc" })).toBeNull();
    expect(parseOutcomeShape({ outcome: "triage_tiered", tier: "b", head: H, driver: "x".repeat(400) })).toMatchObject({ driver: "x".repeat(300) });
  });
});

describe("triage rules", () => {
  it("a pass on a triage repo goes to triage, firing triage-loop", () => {
    expect(reduce(LABELS.AI_REVIEWING, EVENTS.REVIEW_PASSED_TRIAGE)).toMatchObject({ run: ROUTINES.TRIAGE_LOOP });
    expect(reduce(LABELS.AI_STUCK, EVENTS.REVIEW_PASSED_TRIAGE)).toMatchObject({ run: ROUTINES.TRIAGE_LOOP });
  });

  it("the Worker's decision merges or hands to a person", () => {
    expect(reduce(LABELS.AI_TRIAGING, EVENTS.TRIAGE_MERGE)).toMatchObject({ run: ROUTINES.MERGE_FLOW, to: { kind: "label", value: LABELS.AUTO_MERGING } });
    expect(reduce(LABELS.AI_TRIAGING, EVENTS.TRIAGE_HOLD)).toMatchObject({ to: { kind: "label", value: LABELS.READY_FOR_REVIEW } });
  });

  it("a triage that never reports goes to a person, not AI_STUCK", () => {
    expect(isWatched(LABELS.AI_TRIAGING)).toBe(true);
    expect(reduce(LABELS.AI_TRIAGING, EVENTS.WATCHDOG_EXPIRED)).toMatchObject({ to: { kind: "label", value: LABELS.READY_FOR_REVIEW } });
  });

  it("a person can still act during triage", () => {
    for (const e of [EVENTS.LABELLED_AUTO_MERGING, EVENTS.LABELLED_AUTO_REWORKING, EVENTS.LABELLED_AI_REVIEWING, EVENTS.MERGED, EVENTS.WRONG_BASE]) {
      expect(reduce(LABELS.AI_TRIAGING, e)).not.toBeNull();
    }
  });
});
