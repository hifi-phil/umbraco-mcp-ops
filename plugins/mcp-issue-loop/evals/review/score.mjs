#!/usr/bin/env node
// Scores an e2e run the way the plan counts it (Phase 1), from `claude plugin eval --json`:
// - recall: a known bug is caught when more than half of its case's runs pass its grader;
// - noise: a healthy case is noisy when more than half of its runs keep a finding;
// - agreement: how often a case's runs all agree on a grader, the run-to-run swing.
// Mined cases are split by tune and holdout; the October cases (cases.json) report apart.
// Usage: node score.mjs <result.json> [<result.json> ...]   (several runs of one suite pool)
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** @typedef {{ name: string, kind: "bug" | "healthy", holdout: boolean }} MinedCase */
/** @typedef {{ name: string, passed: boolean }} GraderResult */
/** @typedef {{ graders: GraderResult[], error: string | null, costUsd: number }} Run */
/** @typedef {{ name: string, arms: { with: Run[] } }} CaseResult */

/** @type {Map<string, MinedCase>} */
const mined = new Map(JSON.parse(readFileSync(join(here, "mined.json"), "utf8")).map((/** @type {MinedCase} */ c) => [c.name, c]));

const files = process.argv.slice(2);
if (!files.length) {
  console.error("usage: node score.mjs <result.json> [...]");
  process.exit(2);
}

/** Every run of each case, pooled across result files. @type {Map<string, Run[]>} */
const runs = new Map();
let cost = 0, errors = 0;
for (const f of files) {
  /** @type {{ cases: CaseResult[] }} */
  const { cases } = JSON.parse(readFileSync(f, "utf8"));
  for (const c of cases) {
    const ok = c.arms.with.filter((r) => !r.error);
    errors += c.arms.with.length - ok.length;
    cost += c.arms.with.reduce((s, r) => s + (r.costUsd ?? 0), 0);
    runs.set(c.name, [...(runs.get(c.name) ?? []), ...ok]);
  }
}

/** Grader name -> passes and runs, for one case. @param {Run[]} rs */
function tally(rs) {
  /** @type {Map<string, { pass: number, runs: number }>} */
  const t = new Map();
  for (const r of rs) {
    for (const g of r.graders) {
      const x = t.get(g.name) ?? { pass: 0, runs: 0 };
      x.runs++;
      if (g.passed) x.pass++;
      t.set(g.name, x);
    }
  }
  return t;
}

const isBugGrader = (/** @type {string} */ g) => g !== "fanned-out" && g !== "no-findings" && !g.startsWith("noise-");

/** @param {string} label @param {(name: string) => boolean} pick */
function report(label, pick) {
  let bugs = 0, caught = 0, healthy = 0, noisy = 0, graders = 0, unanimous = 0;
  /** @type {string[]} */
  const missed = [];
  for (const [name, rs] of runs) {
    if (!pick(name) || !rs.length) continue;
    for (const [g, x] of tally(rs)) {
      graders++;
      if (x.pass === 0 || x.pass === x.runs) unanimous++;
      if (g === "no-findings") {
        healthy++;
        if (x.pass * 2 <= x.runs) noisy++;
      } else if (isBugGrader(g)) {
        bugs++;
        if (x.pass * 2 > x.runs) caught++;
        else missed.push(`${name}/${g} (${x.pass}/${x.runs})`);
      }
    }
  }
  const pct = (/** @type {number} */ a, /** @type {number} */ b) => (b ? `${Math.round((100 * a) / b)}%` : "-");
  console.log(`${label}: recall ${caught}/${bugs} (${pct(caught, bugs)})` +
    (healthy ? `, noisy ${noisy}/${healthy} healthy (${pct(noisy, healthy)})` : "") +
    `, runs agree on ${pct(unanimous, graders)} of graders`);
  if (missed.length) console.log(`  missed: ${missed.join(", ")}`);
}

// Replay and single-agent cases score under the case they were built from.
const base = (/** @type {string} */ n) => n.replace(/-(replay-\d+|security)$/, "");
report("mined tune", (n) => mined.get(base(n))?.holdout === false);
report("mined holdout", (n) => mined.get(base(n))?.holdout === true);
report("october", (n) => /^pr\d+-r\d+$/.test(base(n)));
const stale = [...runs.keys()].filter((n) => !mined.has(base(n)) && !/^pr\d+-r\d+$/.test(base(n)));
if (stale.length) console.log(`not in mined.json now (left out above): ${stale.join(", ")}`);
console.log(`${[...runs.values()].reduce((s, r) => s + r.length, 0)} runs, ${errors} errored, $${cost.toFixed(2)}`);
