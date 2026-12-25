// Tier-2 evals for review-loop's round handling (#591): real
// @anthropic-ai/claude-agent-sdk sessions against the verbatim review-loop
// text (review-rounds-runner.mjs). They check that it runs the
// earlier-rounds script before reviewing, reviews only the change since the
// base it prints, reads the rounds file only after, and settles every thread
// in it in the outcome; and that a first round isn't mistaken for a later one.
//
// Like outcome-reporting.eval.test.mjs: `npm run test:evals` only, real
// billed API calls, on a published release (worker-agent-evals.yml).

import { describe, it, expect } from "vitest";
import { runReviewRoundsScenario } from "../../mock-github/review-rounds-runner.mjs";

function expectAllChecksPassed(checks) {
  for (const [key, value] of Object.entries(checks)) {
    expect(value, `check "${key}"`).toBe(true);
  }
}

const SCENARIOS = [
  ["round-2", "runs the rounds script first, diffs from its base, settles both earlier threads in the outcome"],
  ["first-round", "no review-loop review: a first round, whole PR, nothing to settle"],
];

describe("review-round evals — real agent vs. verbatim skill text", () => {
  for (const [scenario, label] of SCENARIOS) {
    it(`${scenario}: ${label}`, async () => {
      const result = await runReviewRoundsScenario({ scenario });
      console.log(`review-rounds ${scenario}: cost=$${(result.costUsd ?? 0).toFixed(4)} duration=${result.durationMs ?? "?"}ms`);
      console.log(JSON.stringify({ commands: result.commands, outcome: result.outcome }, null, 2));
      expect(result.resultSubtype, "agent turn succeeded").toBe("success");
      expectAllChecksPassed(result.checks);
    }, 180_000);
  }
});
