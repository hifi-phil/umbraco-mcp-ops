// Direct defect questions, asked per hunk in one request (Phase 4 backtest, experiment 2).
// The Tier 0 risk score measures how much damage a wrong change could do, not whether it's
// wrong; these ask about the added lines themselves.
// Prose judgments Vale can't make (plain-writing), asked once per PR about its description.
export const PROSE = {
  leads_with_point: {
    type: "noul",
    instructions:
      "The first sentence of `pr.body` states the result or the decision a reader needs (what the change does, or what the reader must do), not background, the problem, or how the work went.",
  },
  says_how_checked: {
    type: "noul",
    instructions: "`pr.body` says how the change was checked: tests run, a manual check, or a measurement.",
  },
};

// The shadow rule, chosen on the backtest's tune split (README.md).
export const ESCALATE_AT = 0.34;
// Phase 5 routing (decided 16-12-2026): text hunks (skills, docs) always get the full review; a
// code hunk gets it when defect_likely >= ESCALATE_AT, and a light pass otherwise. Text is told
// apart by extension: on live PRs, Jev's changes_text answer (>= TEXT_AT) caught no more and sent
// more code hunks to the full review (README.md), so it's logged, not used.
export const TEXT = /\.(md|txt)$/;
export const TEXT_AT = 0.5;

/** @param {{ file: string, defect: number }} h @returns {"text" | "code, escalated" | "light"} */
export const route = (h) => (TEXT.test(h.file) ? "text" : h.defect >= ESCALATE_AT ? "code, escalated" : "light");

export const DEFECT = {
  defect_likely: {
    type: "noul",
    instructions:
      "The lines added in `hunk.diff` (file `hunk.file`) contain a mistake a careful reviewer would flag: a case the code doesn't handle, a check or filter that can be bypassed, an error that is swallowed or reported wrongly, leftover debug output, a test that can't fail, or an instruction an AI agent could follow in a way that does the wrong thing.",
    criteria: {
      true: "There is a concrete mistake in the added lines that a reviewer could point to.",
      false: "The added lines do what they appear to intend; nothing a reviewer would flag.",
    },
  },
  untrusted_or_secret: {
    type: "noul",
    instructions:
      "The change in `hunk.diff` handles untrusted input, credentials or tokens, permissions, or what a command, workflow or agent is allowed to do.",
  },
  changes_text: {
    type: "noul",
    instructions:
      "The lines added in `hunk.diff` change text that an AI agent or a person reads and acts on (instructions, a prompt, a skill, documentation, a message shown to a user) rather than what a program does. A prompt or instructions held in a string in a code file count as text. A script, test, workflow step or config value counts as code, and so does a code comment.",
    criteria: {
      true: "The change is to text read by an agent or a person.",
      false: "The change is to what a program does.",
    },
  },
  failure_path: {
    type: "noul",
    instructions:
      "The change in `hunk.diff` adds or changes what happens when something fails: an error, a timeout, a retry, a missing value, or an empty result.",
  },
};

// Experiment (16-12-2026): most text misses were wording a change made stale elsewhere, which a
// question about one hunk can't see. This one sees the whole file at the reviewed head.
export const IN_FILE = {
  stale_elsewhere: {
    type: "noul",
    instructions:
      "`file.text` is the whole file after the change in `hunk.diff`. Some other part of `file.text` is now wrong because of the change, or contradicts it: wording that still describes the old behaviour, a cross-reference that no longer points to the right place, a count, list or name that no longer matches, or a step that now repeats or conflicts with another.",
    criteria: {
      true: "A reviewer could point to another place in the file that the change made wrong or that contradicts it.",
      false: "The rest of the file still agrees with the change.",
    },
  },
};

// Experiment (16-12-2026): most code misses were tests that can't fail or don't check the change.
// Asked about each test hunk with the PR's code changes beside it (`code`, empty when the PR
// changes only tests).
export const TESTS = {
  tests_weak: {
    type: "noul",
    instructions:
      "`hunk.diff` adds or changes tests; `code` holds the same PR's changes to other code (it may be empty). The tests in the added lines would still pass if the change in `code` were reverted, leave a new path or branch in `code` untested, or check only constants, mocks or that something was called rather than the behaviour.",
    criteria: {
      true: "A reviewer could say these tests don't really check the change.",
      false: "The tests check the behaviour the change adds and would fail without it.",
    },
  },
};
