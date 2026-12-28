import { describe, expect, it } from "vitest";
import { AUTO_BUILD_CAP, isVerdict, stepFor } from "./build-triage";
import { parseOutcomeShape } from "./outcomes";
import { reduce, isWatched } from "./graph";
import { translate } from "./github/from-github";
import { EVENTS } from "./constants/events";
import { LABELS } from "./constants/labels";
import { ROUTINES } from "./constants/routines";

describe("build triage verdicts", () => {
  it("knows the four verdicts", () => {
    expect(isVerdict("build")).toBe(true);
    expect(isVerdict("merge")).toBe(false);
  });

  it("starts a lane only when its switch is on; person and hold always wait", () => {
    const off = { autoBuild: false, autoDiscuss: false };
    const on = { autoBuild: true, autoDiscuss: true };
    expect(stepFor("build", off)).toBe("recommend");
    expect(stepFor("build", on)).toBe("build");
    expect(stepFor("discuss", off)).toBe("recommend");
    expect(stepFor("discuss", on)).toBe("discuss");
    expect(stepFor("discuss", { autoBuild: true, autoDiscuss: false })).toBe("recommend");
    expect(stepFor("person", on)).toBe("held");
    expect(stepFor("hold", on)).toBe("held");
  });

  it("stops starting builds at the cap; the other verdicts don't count builds", () => {
    const on = { autoBuild: true, autoDiscuss: true };
    expect(stepFor("build", on, AUTO_BUILD_CAP - 1)).toBe("build");
    expect(stepFor("build", on, AUTO_BUILD_CAP)).toBe("full");
    expect(stepFor("build", { autoBuild: false, autoDiscuss: true }, AUTO_BUILD_CAP)).toBe("recommend");
    expect(stepFor("discuss", on, AUTO_BUILD_CAP + 5)).toBe("discuss");
  });
});

describe("build_triage_rated outcome", () => {
  it("needs a verdict and a reason; trims and keeps the optional texts", () => {
    expect(parseOutcomeShape({ outcome: "build_triage_rated", verdict: "build", reason: "clear" })).toEqual({ outcome: "build_triage_rated", verdict: "build", reason: "clear" });
    expect(parseOutcomeShape({ outcome: "build_triage_rated", verdict: "ship", reason: "x" })).toBeNull();
    expect(parseOutcomeShape({ outcome: "build_triage_rated", verdict: "build" })).toBeNull();
    expect(parseOutcomeShape({ outcome: "build_triage_rated", verdict: "person", reason: "r".repeat(600), decision: "d".repeat(400), overlap: "" })).toEqual({
      outcome: "build_triage_rated",
      verdict: "person",
      reason: "r".repeat(500),
      decision: "d".repeat(300),
    });
  });

  it("translates from its outcome comment and from the Worker's hand-off", () => {
    const body = `Done.\n\n<!-- agent-outcome:build-triage -->\n\`\`\`json\n{"outcome":"build_triage_rated","verdict":"discuss","reason":"two problems"}\n\`\`\``;
    expect(translate({ action: "issue_comment.created", comment: { body } })).toBe(EVENTS.BUILD_TRIAGE_RATED);
    expect(translate({ action: "orchestrator.build_triage_requested" })).toBe(EVENTS.BUILD_TRIAGE_REQUESTED);
  });
});

describe("build triage rules", () => {
  it("a new issue goes to AI_BUILD_TRIAGING, firing build-triage", () => {
    expect(reduce("none", EVENTS.BUILD_TRIAGE_REQUESTED)).toMatchObject({ run: ROUTINES.BUILD_TRIAGE, to: { kind: "label", value: LABELS.AI_BUILD_TRIAGING } });
    expect(reduce(LABELS.AI_READY, EVENTS.BUILD_TRIAGE_REQUESTED)).toBeNull();
  });

  it("the Worker's step starts a lane, leaves the label to a person, or holds", () => {
    expect(reduce(LABELS.AI_BUILD_TRIAGING, EVENTS.BUILD_TRIAGE_BUILD)).toMatchObject({ run: ROUTINES.ISSUE_BUILD_LOOP, to: { kind: "label", value: LABELS.AI_READY } });
    expect(reduce(LABELS.AI_BUILD_TRIAGING, EVENTS.BUILD_TRIAGE_DISCUSS)).toMatchObject({ run: ROUTINES.ISSUE_DISCUSS_LOOP, to: { kind: "label", value: LABELS.AI_DISCUSSING } });
    expect(reduce(LABELS.AI_BUILD_TRIAGING, EVENTS.BUILD_TRIAGE_RECOMMENDED)).toMatchObject({ to: { kind: "unlabel" } });
    expect(reduce(LABELS.AI_BUILD_TRIAGING, EVENTS.BUILD_TRIAGE_HELD)).toMatchObject({ to: { kind: "label", value: LABELS.AI_BLOCKED } });
  });

  it("a triage that never reports goes to AI_BLOCKED, not AI_STUCK", () => {
    expect(isWatched(LABELS.AI_BUILD_TRIAGING)).toBe(true);
    expect(reduce(LABELS.AI_BUILD_TRIAGING, EVENTS.WATCHDOG_EXPIRED)).toMatchObject({ to: { kind: "label", value: LABELS.AI_BLOCKED } });
  });

  it("a person can choose during triage, and move an issue on from AI_BLOCKED by adding the lane's label", () => {
    for (const from of [LABELS.AI_BUILD_TRIAGING, LABELS.AI_BLOCKED]) {
      expect(reduce(from, EVENTS.LABELLED_AI_READY)).toMatchObject({ run: ROUTINES.ISSUE_BUILD_LOOP, to: { kind: "label", value: LABELS.AI_READY } });
      expect(reduce(from, EVENTS.LABELLED_AI_DISCUSSING)).toMatchObject({ run: ROUTINES.ISSUE_DISCUSS_LOOP, to: { kind: "label", value: LABELS.AI_DISCUSSING } });
    }
  });
});
