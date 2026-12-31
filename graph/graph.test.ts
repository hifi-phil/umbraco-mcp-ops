import { describe, expect, it } from "vitest";
import { EVENTS } from "./constants/events";
import { LABELS } from "./constants/labels";
import { ROUTINES } from "./constants/routines";
import { close, label, noop, unlabel } from "./github/to-github";
import { CONTEXTUAL_EVENTS, FIRING_LABELS, isWatched, reduce, rules } from "./graph";

describe("reduce — issue lifecycle", () => {
  it(`none + labelled_ai_ready -> ${LABELS.AI_READY}, fires issue-build-loop`, () => {
    const rule = reduce("none", EVENTS.LABELLED_AI_READY);
    expect(rule?.to).toEqual(label(LABELS.AI_READY));
    expect(rule?.run).toBe(ROUTINES.ISSUE_BUILD_LOOP);
  });

  it(`${LABELS.PR_OPEN} + build_succeeded -> noop (a loop that swaps itself already applied it)`, () => {
    expect(reduce(LABELS.PR_OPEN, EVENTS.BUILD_SUCCEEDED)?.to).toEqual(noop);
  });

  it(`${LABELS.AI_BLOCKED} + build_blocked -> noop (same, for a loop that swaps itself)`, () => {
    expect(reduce(LABELS.AI_BLOCKED, EVENTS.BUILD_BLOCKED)?.to).toEqual(noop);
  });

  it(`none + release_blocked -> noop (a loop that removed ${LABELS.AUTO_RELEASING} itself)`, () => {
    expect(reduce("none", EVENTS.RELEASE_BLOCKED)?.to).toEqual(noop);
  });

  it("Phase 5, orchestrated: the outcome arrives pre-swap and the Worker does the swap, firing nothing", () => {
    const cases = [
      [LABELS.AI_READY, EVENTS.BUILD_SUCCEEDED, label(LABELS.PR_OPEN)],
      [LABELS.AI_READY, EVENTS.BUILD_BLOCKED, label(LABELS.AI_BLOCKED)],
      [LABELS.AUTO_RELEASING, EVENTS.RELEASE_BLOCKED, unlabel],
      [LABELS.AUTO_RELEASING, EVENTS.RELEASE_PUBLISHED, close],
    ] as const;
    for (const [from, event, to] of cases) {
      const rule = reduce(from, event);
      expect(rule?.to, `${from} ${event}`).toEqual(to);
      expect(rule?.run, `${from} ${event}`).toBeUndefined();
    }
  });

  it(`${LABELS.AUTO_RELEASING} + release_published -> native close, not a label`, () => {
    expect(reduce(LABELS.AUTO_RELEASING, EVENTS.RELEASE_PUBLISHED)?.to).toEqual(close);
  });

  it(`${LABELS.AI_DISCUSSING} has no outbound rules — human-owned by design`, () => {
    expect(reduce(LABELS.AI_DISCUSSING, EVENTS.LABELLED_AI_READY)).toBeNull();
    expect(reduce(LABELS.AI_DISCUSSING, EVENTS.BUILD_SUCCEEDED)).toBeNull();
  });

  it(`${LABELS.AI_DISCUSSING} + discussion_reply -> stays put, fires the next round`, () => {
    const rule = reduce(LABELS.AI_DISCUSSING, EVENTS.DISCUSSION_REPLY);
    expect(rule?.to).toEqual(noop);
    expect(rule?.run).toBe(ROUTINES.ISSUE_DISCUSS_LOOP);
    expect(reduce("none", EVENTS.DISCUSSION_REPLY)).toBeNull();
  });

  it(`${LABELS.AUTO_RELEASING} + issue_closed -> noop (Step 4's native close ends the run, comment or not)`, () => {
    expect(reduce(LABELS.AUTO_RELEASING, EVENTS.ISSUE_CLOSED)?.to).toEqual(noop);
  });

  it("a loop removing its trigger label -> noop from every state it can leave behind, fires nothing", () => {
    const cases = [
      [EVENTS.UNLABELLED_AI_READY, ["none", LABELS.PR_OPEN, LABELS.AI_BLOCKED, LABELS.AI_STUCK]],
      [EVENTS.UNLABELLED_AUTO_RELEASING, ["none", LABELS.AI_STUCK]],
      [EVENTS.UNLABELLED_AUTO_REWORKING, ["none", LABELS.AI_STUCK]],
      [EVENTS.UNLABELLED_AUTO_MERGING, ["none", LABELS.AI_STUCK]],
      [EVENTS.UNLABELLED_AI_REVIEWING, ["none", LABELS.AI_STUCK]],
    ] as const;
    for (const [event, froms] of cases) {
      for (const from of froms) {
        const rule = reduce(from, event);
        expect(rule?.to, `${from} ${event}`).toEqual(noop);
        expect(rule?.run, `${from} ${event}`).toBeUndefined();
      }
    }
  });
});

describe("CONTEXTUAL_EVENTS", () => {
  it("never includes a trigger-label add or an outcome: those without a rule are real gaps", () => {
    for (const e of [
      EVENTS.LABELLED_AI_READY,
      EVENTS.LABELLED_AUTO_RELEASING,
      EVENTS.LABELLED_AUTO_MERGING,
      EVENTS.LABELLED_AI_REVIEWING,
      EVENTS.BUILD_SUCCEEDED,
      EVENTS.REVIEW_PASSED,
      EVENTS.REVIEW_FINDINGS,
      EVENTS.REVIEW_BLOCKED,
      EVENTS.RELEASE_PUBLISHED,
      EVENTS.WATCHDOG_EXPIRED,
    ]) {
      expect(CONTEXTUAL_EVENTS.has(e), e).toBe(false);
    }
  });
});

describe("reduce — outcomes that replace a session's label write", () => {
  it(`rework_no_change takes ${LABELS.AUTO_REWORKING} off, also from ${LABELS.AI_STUCK}; nowhere else`, () => {
    expect(reduce(LABELS.AUTO_REWORKING, EVENTS.REWORK_NO_CHANGE)?.to).toEqual(unlabel);
    expect(reduce(LABELS.AI_STUCK, EVENTS.REWORK_NO_CHANGE)?.to).toEqual(unlabel);
    expect(reduce(LABELS.AUTO_MERGING, EVENTS.REWORK_NO_CHANGE)).toBeNull();
    expect(reduce("none", EVENTS.REWORK_NO_CHANGE)).toBeNull();
  });

  it(`merge_blocked swaps ${LABELS.AUTO_MERGING} for ${LABELS.MERGE_BLOCKED}; nowhere else`, () => {
    expect(reduce(LABELS.AUTO_MERGING, EVENTS.MERGE_BLOCKED)?.to).toEqual(label(LABELS.MERGE_BLOCKED));
    expect(reduce(LABELS.AI_REVIEWING, EVENTS.MERGE_BLOCKED)).toBeNull();
  });

  it(`discussion_capped takes ${LABELS.AI_DISCUSSING} off; nowhere else`, () => {
    expect(reduce(LABELS.AI_DISCUSSING, EVENTS.DISCUSSION_CAPPED)?.to).toEqual(unlabel);
    expect(reduce(LABELS.AI_READY, EVENTS.DISCUSSION_CAPPED)).toBeNull();
  });

  it(`discussion_agreed takes ${LABELS.AI_DISCUSSING} off, firing nothing; nowhere else`, () => {
    const rule = reduce(LABELS.AI_DISCUSSING, EVENTS.DISCUSSION_AGREED);
    expect(rule?.to).toEqual(unlabel);
    expect(rule?.run).toBeUndefined();
    expect(rules.filter((r) => r.on === EVENTS.DISCUSSION_AGREED)).toHaveLength(1);
  });
});

describe("reduce — PR lifecycle", () => {
  it(`none + labelled_auto_reworking -> ${LABELS.AUTO_REWORKING}, fires rework-loop`, () => {
    const rule = reduce("none", EVENTS.LABELLED_AUTO_REWORKING);
    expect(rule?.to).toEqual(label(LABELS.AUTO_REWORKING));
    expect(rule?.run).toBe(ROUTINES.REWORK_LOOP);
  });

  it(`${LABELS.AUTO_REWORKING} + rework_pushed -> label cleared, no replacement`, () => {
    expect(reduce(LABELS.AUTO_REWORKING, EVENTS.REWORK_PUSHED)?.to).toEqual(unlabel);
    // too many review rounds: hand it to a person, firing nothing
    const capped = reduce(LABELS.AUTO_REWORKING, EVENTS.REWORK_CAP_REACHED);
    expect(capped?.to).toEqual(label(LABELS.AI_STUCK));
    expect(capped?.run).toBeUndefined();
  });

  it(`${LABELS.AUTO_MERGING} + merge_gate_failed_soft (CI failed) -> ${LABELS.AUTO_REWORKING}, and fires rework-loop itself (no echo)`, () => {
    const rule = reduce(LABELS.AUTO_MERGING, EVENTS.MERGE_GATE_FAILED_SOFT);
    expect(rule?.to).toEqual(label(LABELS.AUTO_REWORKING));
    expect(rule?.run).toBe(ROUTINES.REWORK_LOOP);
  });

  it(`${LABELS.AUTO_REWORKING} + ci_fix_pushed -> back to ${LABELS.AUTO_MERGING}, and fires merge-flow itself (no echo)`, () => {
    const rule = reduce(LABELS.AUTO_REWORKING, EVENTS.CI_FIX_PUSHED);
    expect(rule?.to).toEqual(label(LABELS.AUTO_MERGING));
    expect(rule?.run).toBe(ROUTINES.MERGE_FLOW);
  });

  it(`${LABELS.AUTO_MERGING} + merge_gate_failed_hard -> ${LABELS.MERGE_BLOCKED}, needs a human`, () => {
    expect(reduce(LABELS.AUTO_MERGING, EVENTS.MERGE_GATE_FAILED_HARD)?.to).toEqual(label(LABELS.MERGE_BLOCKED));
  });

  it(`${LABELS.MERGE_BLOCKED} + ${LABELS.AUTO_MERGING} re-added -> ${LABELS.AUTO_MERGING} again, fires merge-flow`, () => {
    const rule = reduce(LABELS.MERGE_BLOCKED, EVENTS.LABELLED_AUTO_MERGING);
    expect(rule?.to).toEqual(label(LABELS.AUTO_MERGING));
    expect(rule?.run).toBe(ROUTINES.MERGE_FLOW);
  });

  it(`${LABELS.AUTO_MERGING} + merged -> native close`, () => {
    expect(reduce(LABELS.AUTO_MERGING, EVENTS.MERGED)?.to).toEqual(close);
  });
});

describe("reduce — the review (15-agent-splits.md)", () => {
  it(`${LABELS.AI_REVIEWING} added (from none, a blocked PR, or ${LABELS.AI_STUCK}) -> ${LABELS.AI_REVIEWING}, firing nothing until CI is read`, () => {
    for (const from of ["none", LABELS.AI_BLOCKED, LABELS.AI_STUCK] as const) {
      const rule = reduce(from, EVENTS.LABELLED_AI_REVIEWING);
      expect(rule?.to, from).toEqual(label(LABELS.AI_REVIEWING));
      expect(rule?.run, from).toBeUndefined();
    }
  });

  it(`CI green fires review-loop and stays in ${LABELS.AI_REVIEWING}; CI red hands it to rework-loop first`, () => {
    const green = reduce(LABELS.AI_REVIEWING, EVENTS.REVIEW_CI_PASSED);
    expect(green?.to).toEqual(noop);
    expect(green?.run).toBe(ROUTINES.REVIEW_LOOP);
    const red = reduce(LABELS.AI_REVIEWING, EVENTS.REVIEW_CI_FAILED);
    expect(red?.to).toEqual(label(LABELS.AUTO_REWORKING));
    expect(red?.run).toBe(ROUTINES.REWORK_LOOP);
  });

  it(`the review's outcomes: pass -> ${LABELS.READY_FOR_REVIEW}; findings -> rework-loop; block -> ${LABELS.AI_BLOCKED}, nothing fired`, () => {
    const passed = reduce(LABELS.AI_REVIEWING, EVENTS.REVIEW_PASSED);
    expect(passed?.to).toEqual(label(LABELS.READY_FOR_REVIEW));
    expect(passed?.run).toBeUndefined();
    const findings = reduce(LABELS.AI_REVIEWING, EVENTS.REVIEW_FINDINGS);
    expect(findings?.to).toEqual(label(LABELS.AUTO_REWORKING));
    expect(findings?.run).toBe(ROUTINES.REWORK_LOOP);
    const blocked = reduce(LABELS.AI_REVIEWING, EVENTS.REVIEW_BLOCKED);
    expect(blocked?.to).toEqual(label(LABELS.AI_BLOCKED));
    expect(blocked?.run).toBeUndefined();
  });

  it(`that rework's push goes back to ${LABELS.AI_REVIEWING}, firing nothing (it waits for the new CI)`, () => {
    const rule = reduce(LABELS.AUTO_REWORKING, EVENTS.REVIEW_FIX_PUSHED);
    expect(rule?.to).toEqual(label(LABELS.AI_REVIEWING));
    expect(rule?.run).toBeUndefined();
  });

  it(`past the cap -> ${LABELS.AI_STUCK}`, () => {
    expect(reduce(LABELS.AI_REVIEWING, EVENTS.REWORK_CAP_REACHED)?.to).toEqual(label(LABELS.AI_STUCK));
  });

  it(`a review that was running is watched; a late verdict still lands from ${LABELS.AI_STUCK}`, () => {
    expect(isWatched(LABELS.AI_REVIEWING)).toBe(true);
    expect(reduce(LABELS.AI_STUCK, EVENTS.REVIEW_PASSED)?.to).toEqual(label(LABELS.READY_FOR_REVIEW));
    expect(reduce(LABELS.AI_STUCK, EVENTS.REVIEW_BLOCKED)?.to).toEqual(label(LABELS.AI_BLOCKED));
  });
});

describe(`reduce — ${LABELS.READY_FOR_REVIEW}: waiting for a person`, () => {
  it(`a person approves (${LABELS.AUTO_MERGING}): merge-flow, the label swapped`, () => {
    const rule = reduce(LABELS.READY_FOR_REVIEW, EVENTS.LABELLED_AUTO_MERGING);
    expect(rule?.to).toEqual(label(LABELS.AUTO_MERGING));
    expect(rule?.run).toBe(ROUTINES.MERGE_FLOW);
  });

  it(`a person asks for changes (${LABELS.AUTO_REWORKING}): rework-loop, the label swapped`, () => {
    const rule = reduce(LABELS.READY_FOR_REVIEW, EVENTS.LABELLED_AUTO_REWORKING);
    expect(rule?.to).toEqual(label(LABELS.AUTO_REWORKING));
    expect(rule?.run).toBe(ROUTINES.REWORK_LOOP);
  });

  it(`a person asks for another review (${LABELS.AI_REVIEWING}): the CI gate again, nothing fired yet`, () => {
    const rule = reduce(LABELS.READY_FOR_REVIEW, EVENTS.LABELLED_AI_REVIEWING);
    expect(rule?.to).toEqual(label(LABELS.AI_REVIEWING));
    expect(rule?.run).toBeUndefined();
  });

  it("merged by hand: closed; nothing is watched while it waits", () => {
    expect(reduce(LABELS.READY_FOR_REVIEW, EVENTS.MERGED)?.to).toEqual(close);
    expect(isWatched(LABELS.READY_FOR_REVIEW)).toBe(false);
  });
});

describe(`reduce — CI green under ${LABELS.AUTO_MERGING}`, () => {
  it(`${LABELS.AUTO_MERGING} + merge_gate_passed -> stays put, fires merge-flow again (PR #228)`, () => {
    const rule = reduce(LABELS.AUTO_MERGING, EVENTS.MERGE_GATE_PASSED);
    expect(rule?.to).toEqual(noop);
    expect(rule?.run).toBe(ROUTINES.MERGE_FLOW);
  });
});

describe("reduce — the release split", () => {
  it(`${LABELS.AUTO_RELEASING} + release_approved -> stays put, fires nothing (the Worker merges)`, () => {
    const rule = reduce(LABELS.AUTO_RELEASING, EVENTS.RELEASE_APPROVED);
    expect(rule?.to).toEqual(noop);
    expect(rule?.run).toBeUndefined();
  });

  it(`${LABELS.AUTO_RELEASING} + release_merged -> stays put, fires release-publish (watched)`, () => {
    const rule = reduce(LABELS.AUTO_RELEASING, EVENTS.RELEASE_MERGED);
    expect(rule?.to).toEqual(noop);
    expect(rule?.run).toBe(ROUTINES.RELEASE_PUBLISH);
    expect(isWatched(LABELS.AUTO_RELEASING)).toBe(true);
  });
});

describe("reduce — the issue's stages after its PR", () => {
  it(`${LABELS.PR_OPEN} (the build's PR) or no label (a person's PR) + pr_merged -> ${LABELS.READY_FOR_RELEASE}, nothing fired`, () => {
    for (const from of [LABELS.PR_OPEN, "none"] as const) {
      const rule = reduce(from, EVENTS.PR_MERGED);
      expect(rule?.to, from).toEqual(label(LABELS.READY_FOR_RELEASE));
      expect(rule?.run, from).toBeUndefined();
    }
  });

  it(`${LABELS.READY_FOR_RELEASE} + released -> closed`, () => {
    expect(reduce(LABELS.READY_FOR_RELEASE, EVENTS.RELEASED)?.to).toEqual(close);
  });

  it("elsewhere they're contextual: an issue at another stage is left alone, not a gap", () => {
    expect(reduce(LABELS.AI_DISCUSSING, EVENTS.PR_MERGED)).toBeNull();
    expect(CONTEXTUAL_EVENTS.has(EVENTS.PR_MERGED)).toBe(true);
    expect(CONTEXTUAL_EVENTS.has(EVENTS.RELEASED)).toBe(true);
  });
});

describe("reduce — illegal moves are dropped, not errors", () => {
  it("an event with no matching rule for the current state returns null", () => {
    expect(reduce(LABELS.PR_OPEN, EVENTS.LABELLED_AI_READY)).toBeNull();
    expect(reduce("none", EVENTS.MERGED)).toBeNull();
    expect(reduce("none", EVENTS.MERGE_GATE_FAILED_HARD)).toBeNull();
  });
});

describe(`reduce — the watchdog and ${LABELS.AI_STUCK}`, () => {
  it(`every state a watched routine runs in, + watchdog_expired -> ${LABELS.AI_STUCK}, deterministic, fires nothing`, () => {
    for (const from of [LABELS.AI_READY, LABELS.AUTO_RELEASING, LABELS.AUTO_REWORKING, LABELS.AUTO_MERGING, LABELS.AI_REVIEWING]) {
      const rule = reduce(from, EVENTS.WATCHDOG_EXPIRED);
      expect(rule?.to, from).toEqual(label(LABELS.AI_STUCK));
      expect(rule?.run, from).toBeUndefined();
      expect(rule?.verifiedBy, from).toBe("deterministic");
    }
  });

  it(`isWatched: ${LABELS.AI_DISCUSSING} (never reports an outcome), none, and ${LABELS.AI_STUCK} itself are not watched`, () => {
    expect(isWatched(LABELS.AI_READY)).toBe(true);
    expect(isWatched(LABELS.AI_DISCUSSING)).toBe(false);
    expect(isWatched("none")).toBe(false);
    expect(isWatched(LABELS.AI_STUCK)).toBe(false);
  });

  it(`a build's outcome labels are finished states, never watched (shadow run 1: finished #116 would have gone ${LABELS.AI_STUCK})`, () => {
    expect(isWatched(LABELS.PR_OPEN)).toBe(false);
    expect(isWatched(LABELS.AI_BLOCKED)).toBe(false);
  });

  it(`a late outcome still wins from ${LABELS.AI_STUCK}`, () => {
    expect(reduce(LABELS.AI_STUCK, EVENTS.BUILD_SUCCEEDED)?.to).toEqual(label(LABELS.PR_OPEN));
    expect(reduce(LABELS.AI_STUCK, EVENTS.BUILD_BLOCKED)?.to).toEqual(label(LABELS.AI_BLOCKED));
    expect(reduce(LABELS.AI_STUCK, EVENTS.RELEASE_BLOCKED)?.to).toEqual(unlabel);
    expect(reduce(LABELS.AI_STUCK, EVENTS.RELEASE_PUBLISHED)?.to).toEqual(close);
    // (coordinate/webhook.ts applies this one only when a rework was pending.)
    expect(reduce(LABELS.AI_STUCK, EVENTS.REWORK_PUSHED)?.to).toEqual(unlabel);
    expect(reduce(LABELS.AI_STUCK, EVENTS.MERGED)?.to).toEqual(close);
  });

  it("re-adding a trigger label on a stuck issue retries that loop", () => {
    const cases = [
      [EVENTS.LABELLED_AI_READY, LABELS.AI_READY, ROUTINES.ISSUE_BUILD_LOOP],
      [EVENTS.LABELLED_AUTO_RELEASING, LABELS.AUTO_RELEASING, ROUTINES.AUTO_RELEASE_LOOP],
      [EVENTS.LABELLED_AUTO_REWORKING, LABELS.AUTO_REWORKING, ROUTINES.REWORK_LOOP],
      [EVENTS.LABELLED_AUTO_MERGING, LABELS.AUTO_MERGING, ROUTINES.MERGE_FLOW],
    ] as const;
    for (const [event, to, run] of cases) {
      const rule = reduce(LABELS.AI_STUCK, event);
      expect(rule?.to, event).toEqual(label(to));
      expect(rule?.run, event).toBe(run);
    }
  });

  it(`a PR into the wrong base goes to ${LABELS.AI_STUCK} from every state a PR trigger label has a rule from, firing nothing (#578)`, () => {
    const triggers = new Set<string>([EVENTS.LABELLED_AI_REVIEWING, EVENTS.LABELLED_AUTO_REWORKING, EVENTS.LABELLED_AUTO_MERGING]);
    const triggerFroms = new Set(rules.filter((r) => triggers.has(r.on)).map((r) => r.from));
    const wrongBaseFroms = new Set(rules.filter((r) => r.on === EVENTS.WRONG_BASE).map((r) => r.from));
    expect(wrongBaseFroms).toEqual(triggerFroms);
    for (const from of wrongBaseFroms) {
      const rule = reduce(from, EVENTS.WRONG_BASE);
      expect(rule?.to).toEqual(label(LABELS.AI_STUCK));
      expect(rule?.run).toBeUndefined();
    }
  });

  it("no (state, event) has two rules — reduce()'s first-match can't hide one", () => {
    const keys = rules.map((r) => `${r.from}|${r.on}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("reduce — the specialist agents", () => {
  it(`${LABELS.AI_AGENT} + agent_scheduled -> stays put and fires the one agent routine, whichever agent`, () => {
    const rule = reduce(LABELS.AI_AGENT, EVENTS.AGENT_SCHEDULED);
    expect(rule?.to).toEqual(noop);
    expect(rule?.run).toBe(ROUTINES.AGENT);
    expect(reduce("none", EVENTS.AGENT_SCHEDULED)).toBeNull();
  });

  it("its run's outcomes end it from the agent's own DO, and mean nothing anywhere else", () => {
    for (const event of [EVENTS.AGENT_ISSUE_PROPOSED, EVENTS.AGENT_NOOP]) {
      const rule = reduce(LABELS.AI_AGENT, event);
      expect(rule?.to, event).toEqual(noop);
      expect(rule?.run, event).toBeUndefined();
      expect(rules.filter((r) => r.on === event), event).toHaveLength(1);
    }
  });

  it("in the discussion on an issue it raised: fired, capped, agreed or handed to a person, only from there", () => {
    const on = (event: Parameters<typeof reduce>[1]) => {
      expect(rules.filter((r) => r.on === event), event).toHaveLength(1);
      const rule = reduce(LABELS.AI_DISCUSSING, event);
      return [rule?.to, rule?.run];
    };
    expect(on(EVENTS.AGENT_DISCUSS_REQUESTED)).toEqual([noop, ROUTINES.AGENT]);
    expect(on(EVENTS.AGENT_DISCUSS_CAPPED)).toEqual([label(LABELS.AI_BLOCKED), undefined]);
    expect(on(EVENTS.AGENT_PLAN_AGREED)).toEqual([unlabel, undefined]);
    expect(on(EVENTS.AGENT_NEEDS_PERSON)).toEqual([label(LABELS.AI_BLOCKED), undefined]);
  });

  it(`${LABELS.AI_AGENT} + watchdog_expired -> noop: watched, never ${LABELS.AI_STUCK}`, () => {
    expect(isWatched(LABELS.AI_AGENT)).toBe(true);
    expect(reduce(LABELS.AI_AGENT, EVENTS.WATCHDOG_EXPIRED)?.to).toEqual(noop);
  });
});

it("FIRING_LABELS: every label a fired routine leaves its item with, and no other", () => {
  expect(new Set(FIRING_LABELS)).toEqual(
    new Set([
      LABELS.AI_READY,
      LABELS.AUTO_RELEASING,
      LABELS.AI_DISCUSSING,
      LABELS.AUTO_REWORKING,
      LABELS.AUTO_MERGING,
      LABELS.AI_REVIEWING,
      LABELS.AI_MERGE_TRIAGING,
      LABELS.AI_BUILD_TRIAGING,
      LABELS.AI_AGENT,
    ]),
  );
});
