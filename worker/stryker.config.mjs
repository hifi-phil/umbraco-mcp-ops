// Mutation testing, report-only (Phase 5 pilot of docs/agent-orchestration/20-review-pipeline.md):
// changes the code a PR touched in small ways and reruns the tests; a change no test notices is
// a surviving mutant, a line the tests don't really check. CI passes the files with --mutate.
/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: "vitest",
  vitest: { configFile: "vitest.mutation.config.ts" },
  checkers: [],
  coverageAnalysis: "perTest",
  reporters: ["clear-text", "json"],
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  thresholds: { high: 80, low: 60, break: null },
  tempDirName: ".stryker-tmp",
  cleanTempDir: "always",
};
