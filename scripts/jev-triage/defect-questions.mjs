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
  failure_path: {
    type: "noul",
    instructions:
      "The change in `hunk.diff` adds or changes what happens when something fails: an error, a timeout, a retry, a missing value, or an empty result.",
  },
};
