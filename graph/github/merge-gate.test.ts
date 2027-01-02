import { describe, expect, it } from "vitest";
import { deriveMergeGateOutcome, failedCheckNames, hardBlockReason, isCheckFinished, type MergeGateFacts } from "./merge-gate";
import { LABELS } from "../constants/labels";

function facts(overrides: Partial<MergeGateFacts> = {}): MergeGateFacts {
  return {
    checkRuns: [{ status: "completed", conclusion: "success" }],
    latestReviewState: "approved",
    mergeable: true,
    ...overrides,
  };
}

describe(`hardBlockReason (checked when ${LABELS.AUTO_MERGING} is added, CI or not)`, () => {
  const pending = [{ status: "in_progress" as const, conclusion: null }];

  it("a conflict or requested changes block even while CI is still running", () => {
    expect(hardBlockReason(facts({ mergeable: false, checkRuns: pending }))).toBe("merge conflict");
    expect(hardBlockReason(facts({ latestReviewState: "changes_requested", checkRuns: pending }))).toBe(
      "changes requested",
    );
  });

  it("mergeable not computed yet (null) is not a conflict", () => {
    expect(hardBlockReason(facts({ mergeable: null }))).toBeNull();
  });

  it("failing or pending CI alone isn't a hard block (merge-flow handles that)", () => {
    expect(hardBlockReason(facts({ checkRuns: [{ status: "completed", conclusion: "failure" }] }))).toBeNull();
    expect(hardBlockReason(facts({ checkRuns: pending }))).toBeNull();
  });
});

describe("deriveMergeGateOutcome", () => {
  it("everything green -> null (the gate passes; not this function's job to say so)", () => {
    expect(deriveMergeGateOutcome(facts())).toBeNull();
  });

  it("a check still running -> still_pending", () => {
    expect(
      deriveMergeGateOutcome(facts({ checkRuns: [{ status: "in_progress", conclusion: null }] })),
    ).toBe("still_pending");
  });

  it("mergeable still being computed (null) -> still_pending", () => {
    expect(deriveMergeGateOutcome(facts({ mergeable: null }))).toBe("still_pending");
  });

  it("unresolvable conflicts (mergeable: false) -> hard", () => {
    expect(deriveMergeGateOutcome(facts({ mergeable: false }))).toBe("hard");
  });

  it("changes requested -> hard, even with green CI and mergeable", () => {
    expect(deriveMergeGateOutcome(facts({ latestReviewState: "changes_requested" }))).toBe("hard");
  });

  it("a required check failed -> soft (retryable, per Step 4's default)", () => {
    expect(
      deriveMergeGateOutcome(facts({ checkRuns: [{ status: "completed", conclusion: "failure" }] })),
    ).toBe("soft");
  });

  it("a required check timed out -> soft, same as a plain failure", () => {
    expect(
      deriveMergeGateOutcome(facts({ checkRuns: [{ status: "completed", conclusion: "timed_out" }] })),
    ).toBe("soft");
  });

  it("neutral/skipped conclusions don't count as failures", () => {
    expect(
      deriveMergeGateOutcome(
        facts({
          checkRuns: [
            { status: "completed", conclusion: "neutral" },
            { status: "completed", conclusion: "skipped" },
          ],
        }),
      ),
    ).toBeNull();
  });

  it("hard failures win over a soft one when both are present (mergeable=false AND a failed check)", () => {
    expect(
      deriveMergeGateOutcome(
        facts({ mergeable: false, checkRuns: [{ status: "completed", conclusion: "failure" }] }),
      ),
    ).toBe("hard");
  });

  it("no check runs at all -> nothing to fail on, falls through to null", () => {
    expect(deriveMergeGateOutcome(facts({ checkRuns: [] }))).toBeNull();
  });

  it("a merely-commented review doesn't block anything", () => {
    expect(deriveMergeGateOutcome(facts({ latestReviewState: "commented" }))).toBeNull();
  });
});

// GitHub sometimes leaves a finished check run at status "in_progress" while it
// already carries a conclusion (#789); that conclusion must count as finished.
describe("a check run finished by its conclusion, whatever its status says (#789)", () => {
  const stuck = (conclusion: "success" | "failure") => ({ name: "leftover text", status: "in_progress" as const, conclusion });
  const done = { name: "build", status: "completed" as const, conclusion: "success" as const };

  it("isCheckFinished: a conclusion or status completed is finished; neither is not", () => {
    expect(isCheckFinished({ status: "in_progress", conclusion: "success" })).toBe(true);
    expect(isCheckFinished({ status: "queued", conclusion: "failure" })).toBe(true);
    expect(isCheckFinished({ status: "completed", conclusion: "success" })).toBe(true);
    expect(isCheckFinished({ status: "in_progress", conclusion: null })).toBe(false);
    expect(isCheckFinished({ status: "queued", conclusion: null })).toBe(false);
  });

  it("in_progress + success among completed checks: the gate passes", () => {
    expect(deriveMergeGateOutcome(facts({ checkRuns: [done, stuck("success")] }))).toBeNull();
    expect(failedCheckNames(facts({ checkRuns: [done, stuck("success")] }))).toEqual([]);
  });

  it("in_progress + failure: soft, and named as failed", () => {
    expect(deriveMergeGateOutcome(facts({ checkRuns: [done, stuck("failure")] }))).toBe("soft");
    expect(failedCheckNames(facts({ checkRuns: [done, stuck("failure")] }))).toEqual(["leftover text"]);
  });

  it("in_progress with no conclusion still waits", () => {
    expect(deriveMergeGateOutcome(facts({ checkRuns: [done, { name: "slow", status: "in_progress", conclusion: null }] }))).toBe("still_pending");
  });

  it("no checks yet isn't a failure of the helper: an empty list has nothing pending", () => {
    expect(deriveMergeGateOutcome(facts({ checkRuns: [] }))).toBeNull();
  });
});
