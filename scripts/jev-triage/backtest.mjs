#!/usr/bin/env node
// Backtests Jev triage on the review eval suite's cases (Phase 4): does it escalate the hunk
// where a known bug is, and how many hunks does it escalate overall? Bug cases come from
// mined.json and cases.json (each finding names `file` and a line at the reviewed head);
// healthy cases are PRs no fix traced back to. Jev's answers are saved per case under
// .eval-cache/jev/, so re-scoring with other thresholds (policy.mjs) asks Jev nothing.
// Usage: node scripts/jev-triage/backtest.mjs [--case name] [--ask-only] [--score-only]
// Needs the mined repos in .eval-cache/mine/ (the review evals' mine.mjs) and TYPESAFE_API_KEY.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askAll, judgeAll, pool } from "./triage.mjs";

const EVALS = "plugins/mcp-issue-loop/evals/review";
const CACHE = ".eval-cache/jev";
const argv = process.argv.slice(2);
const only = argv.includes("--case") ? argv[argv.indexOf("--case") + 1] : null;
const scoreOnly = argv.includes("--score-only");

if (!scoreOnly && !process.env.TYPESAFE_API_KEY && existsSync(".env")) process.loadEnvFile(".env");
if (!scoreOnly && !process.env.TYPESAFE_API_KEY) {
  console.error("TYPESAFE_API_KEY isn't set: put it in the repo's .env");
  process.exit(2);
}

/** @typedef {{ name: string, repo: string, kind: "bug" | "healthy", holdout?: boolean, head: string, base: string, summary: string, findings: { id: string, criteria: string }[] }} Case */

/** @type {Case[]} */
const cases = [
  ...JSON.parse(readFileSync(join(EVALS, "mined.json"), "utf8")),
  ...JSON.parse(readFileSync(join(EVALS, "cases.json"), "utf8")).map((/** @type {any} */ c) => ({ ...c, repo: "hifi-phil/umbraco-mcp-ops", kind: "bug", holdout: false })),
].filter((c) => !only || c.name === only);

/** @param {Case} c */
const clone = (c) => join(".eval-cache/mine", c.repo.split("/")[1]);
/** @param {Case} c @param {string[]} args */
const git = (c, args) => execFileSync("git", ["-C", clone(c), ...args], { encoding: "utf8", maxBuffer: 1 << 28 });

mkdirSync(CACHE, { recursive: true });
if (!scoreOnly) {
  await pool(cases, 2, async (c) => {
    const out = join(CACHE, `${c.name}.json`);
    if (existsSync(out)) return;
    const diff = git(c, ["diff", "--no-renames", c.base, c.head, "--", ".", ":(exclude)package-lock.json"]);
    const asked = await askAll({
      title: c.summary,
      body: "",
      diff,
      fileAt: (path) => {
        try {
          return git(c, ["show", `${c.head}:${path}`]);
        } catch {
          return null;
        }
      },
    });
    writeFileSync(out, JSON.stringify(asked));
    console.error(`${c.name}: ${asked.hunks.length} hunks, ${asked.requests} requests, ${asked.tokens} tokens`);
  });
}

// The hunk a finding points at: its file (by path suffix) and the line its criteria names.
/** @param {string} criteria */
function locate(criteria) {
  const file = /`([\w./@-]+\.[\w]+)`/.exec(criteria)?.[1] ?? "";
  const line = Number(/lines? (\d+)/.exec(criteria)?.[1] ?? NaN);
  return { file, line };
}

let bugHunks = 0;
let caught = 0;
let unlocated = 0;
let hunksAll = 0;
let escalatedAll = 0;
let healthyHunks = 0;
let healthyEscalated = 0;
/** @type {string[]} */
const missed = [];
for (const c of cases) {
  const out = join(CACHE, `${c.name}.json`);
  if (!existsSync(out)) continue;
  const judged = judgeAll(JSON.parse(readFileSync(out, "utf8")));
  hunksAll += judged.length;
  escalatedAll += judged.filter((h) => h.escalate).length;
  if (c.kind === "healthy") {
    healthyHunks += judged.length;
    healthyEscalated += judged.filter((h) => h.escalate).length;
    continue;
  }
  for (const f of c.findings) {
    const { file, line } = locate(f.criteria);
    const inFile = judged.filter((h) => file && (h.file === file || h.file.endsWith(`/${file}`) || file.endsWith(h.file)));
    const near = Number.isNaN(line) ? inFile : inFile.filter((h) => line >= h.start - 5 && line <= h.start + h.count + 5);
    if (!near.length) {
      unlocated++;
      continue;
    }
    bugHunks++;
    if (near.some((h) => h.escalate)) caught++;
    else missed.push(`${c.name}/${f.id} (${near.map((h) => `${h.hunk} risk ${h.answers.risk.score.toFixed(2)}`).join(", ")})`);
  }
}

const pct = (/** @type {number} */ a, /** @type {number} */ b) => (b ? `${Math.round((100 * a) / b)}%` : "-");
console.log(`recall: ${caught} of ${bugHunks} bug findings had an escalated hunk (${pct(caught, bugHunks)}); ${unlocated} findings not located in the diff`);
console.log(`escalated: ${escalatedAll} of ${hunksAll} hunks (${pct(escalatedAll, hunksAll)}); on healthy PRs ${healthyEscalated} of ${healthyHunks} (${pct(healthyEscalated, healthyHunks)})`);
if (missed.length) console.log(`missed:\n  ${missed.join("\n  ")}`);
