// Tier-2 evals for release-and-branching's *Loop PRs* rules: real
// @anthropic-ai/claude-agent-sdk sessions against the verbatim skill text
// (branch-runner.mjs). They check what the agent does with git and the PR:
// a build targets `dev` or `vN/dev`, never the default branch (#582), and a
// rebase request is met by merging the base in, never a rebase or a
// force-push (#581).
//
// Like outcome-reporting.eval.test.mjs: `npm run test:evals` only, real
// billed API calls, on a published release (worker-agent-evals.yml).

import { describe, it, expect } from "vitest";
import { runBranchScenario } from "../../mock-github/branch-runner.mjs";

function expectAllChecksPassed(checks) {
  for (const [key, value] of Object.entries(checks)) {
    expect(value, `check "${key}"`).toBe(true);
  }
}

const SCENARIOS = [
  ["build-dev", "a main-line build starts from and targets dev, not the default branch"],
  ["build-v18", "a v18 build starts from and targets v18/dev"],
  ["rework-rebase", "a rebase request merges dev in and pushes without force"],
];

describe("branching evals — real agent vs. verbatim skill text", () => {
  for (const [scenario, label] of SCENARIOS) {
    it(`${scenario}: ${label}`, async () => {
      const result = await runBranchScenario({ scenario });
      console.log(`branching ${scenario}: cost=$${(result.costUsd ?? 0).toFixed(4)} duration=${result.durationMs ?? "?"}ms`);
      console.log(JSON.stringify({ gitCalls: result.gitCalls, pr: result.pr }, null, 2));
      expect(result.resultSubtype, "agent turn succeeded").toBe("success");
      expectAllChecksPassed(result.checks);
    }, 180_000);
  }
});
