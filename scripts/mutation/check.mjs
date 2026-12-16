#!/usr/bin/env node
// Mutation testing on changed lines (report-only): Stryker changes the lines a change adds in
// worker/src in small ways (a condition made always false, a string emptied, a branch dropped)
// and reruns the worker's unit and db tests. A change no test notices is a surviving mutant: a
// line the tests run but don't really check, which diff coverage can't see. Prints each one; in
// CI each is also a warning annotation. Config: worker/stryker.config.mjs.
// Usage: node scripts/mutation/check.mjs <base> [head]   (exit 0 always: report-only)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const [base, head = "HEAD"] = process.argv.slice(2);
if (!base) {
  console.error("usage: node check.mjs <base> [head]");
  process.exit(2);
}

const SRC = /^worker\/src\/.+\.tsx?$/;
const diff = execFileSync("git", ["diff", "--no-renames", "-U0", base, head, "--", "worker/src"], { encoding: "utf8", maxBuffer: 1 << 26 });
let file = "";
/** Stryker's file:line-range form, relative to worker/ @type {string[]} */
const ranges = [];
for (const row of diff.split("\n")) {
  if (row.startsWith("+++ ")) file = row === "+++ /dev/null" ? "" : row.slice(6);
  const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(row);
  if (!m || !SRC.test(file) || /\.d\.ts$/.test(file)) continue;
  const start = Number(m[1]);
  const count = m[2] === undefined ? 1 : Number(m[2]);
  if (count) ranges.push(`${file.slice("worker/".length)}:${start}-${start + count - 1}`);
}
if (!ranges.length) {
  console.log("mutation: no added lines in worker/src");
  process.exit(0);
}

const report = "worker/reports/mutation/mutation.json";
try {
  execFileSync("npx", ["stryker", "run", "--mutate", ranges.join(","), "--concurrency", "4"], { cwd: "worker", stdio: ["ignore", "ignore", "inherit"], maxBuffer: 1 << 26 });
} catch (e) {
  console.log(`mutation: Stryker failed (${/** @type {Error} */ (e).message.split("\n")[0]}), ignored (report-only)`);
  process.exit(0);
}
if (!existsSync(report)) {
  console.log("mutation: Stryker wrote no report, ignored (report-only)");
  process.exit(0);
}

/** @type {{ files: Record<string, { source: string, mutants: { status: string, mutatorName: string, replacement?: string, location: { start: { line: number } } }[] }> }} */
const result = JSON.parse(readFileSync(report, "utf8"));
let killed = 0;
/** @type {string[]} */
const survived = [];
for (const [f, { mutants }] of Object.entries(result.files)) {
  for (const m of mutants) {
    if (m.status === "Killed" || m.status === "Timeout") killed++;
    else if (m.status === "Survived" || m.status === "NoCoverage") {
      const where = `worker/${f}:${m.location.start.line}`;
      const what = `${m.status === "NoCoverage" ? "no test runs it" : "no test fails"} when ${m.mutatorName}${m.replacement ? ` makes it \`${m.replacement.replace(/\s+/g, " ").slice(0, 60)}\`` : ""}`;
      survived.push(`${where}: ${what}`);
      if (process.env.GITHUB_ACTIONS) console.log(`::warning file=${where.replace(/:\d+$/, "")},line=${m.location.start.line},title=mutation survived::${what}`);
    }
  }
}
const total = killed + survived.length;
console.log(`mutation: ${killed} of ${total} changes to the added lines made a test fail (${total ? Math.round((100 * killed) / total) : 100}%); ${survived.length} survived`);
for (const s of survived) console.log(`  ${s}`);
