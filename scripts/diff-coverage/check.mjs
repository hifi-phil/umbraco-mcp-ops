#!/usr/bin/env node
// Diff coverage: of the lines a change adds in graph/, worker/src and e2e/stub/src, how many
// does a test run? Reads each workspace's coverage/lcov.info (`npm run coverage`) and the
// change's added lines (`git diff base..head`). Lines the coverage report doesn't list
// (comments, types, blank lines) don't count either way. Prints the share covered and each
// uncovered added line; in CI each one is also a warning annotation.
// Usage: node scripts/diff-coverage/check.mjs <base> [head]   (exit 0 always: report-only)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [base, head = "HEAD"] = process.argv.slice(2);
if (!base) {
  console.error("usage: node check.mjs <base> [head]");
  process.exit(2);
}

// Workspace dir -> its lcov file; lcov's SF paths are relative to the workspace.
const WORKSPACES = ["graph", "worker", "e2e"];

/** repo-relative file -> line -> hits @type {Map<string, Map<number, number>>} */
const hits = new Map();
for (const ws of WORKSPACES) {
  const lcov = join(ws, "coverage", "lcov.info");
  if (!existsSync(lcov)) {
    console.error(`diff coverage: no ${lcov}; run \`npm run coverage\` first`);
    continue;
  }
  /** @type {Map<number, number> | undefined} */
  let lines;
  for (const row of readFileSync(lcov, "utf8").split("\n")) {
    if (row.startsWith("SF:")) {
      lines = new Map();
      hits.set(`${ws}/${row.slice(3).trim()}`, lines);
    } else if (row.startsWith("DA:") && lines) {
      const [line, count] = row.slice(3).split(",").map(Number);
      lines.set(Number(line), Number(count));
    }
  }
}

const diff = execFileSync("git", ["diff", "--no-renames", "-U0", base, head, "--", ...WORKSPACES], { encoding: "utf8", maxBuffer: 1 << 26 });
let file = "";
let covered = 0;
/** @type {string[]} */
const uncovered = [];
for (const row of diff.split("\n")) {
  if (row.startsWith("+++ ")) file = row === "+++ /dev/null" ? "" : row.slice(6);
  const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(row);
  if (!m || !file) continue;
  const lines = hits.get(file);
  if (!lines) continue; // not a covered source file (a test, a doc, a config)
  const start = Number(m[1]);
  const count = m[2] === undefined ? 1 : Number(m[2]);
  for (let n = start; n < start + count; n++) {
    const h = lines.get(n);
    if (h === undefined) continue;
    if (h > 0) covered++;
    else uncovered.push(`${file}:${n}`);
  }
}

const total = covered + uncovered.length;
const pct = total ? Math.round((1000 * covered) / total) / 10 : 100;
console.log(`diff coverage: ${total ? `${pct}% (${covered} of ${total} added lines a test runs)` : "no added lines in covered source"}`);
for (const loc of uncovered) {
  console.log(`  not run by any test: ${loc}`);
  if (process.env.GITHUB_ACTIONS) {
    const [f, line] = loc.split(":");
    console.log(`::warning file=${f},line=${line},title=diff coverage::No test runs this added line`);
  }
}
