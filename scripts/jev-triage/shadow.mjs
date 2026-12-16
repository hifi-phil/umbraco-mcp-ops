#!/usr/bin/env node
// Jev triage in shadow (Phase 4): asks Jev the three defect questions about each hunk of a PR
// and reports the hunks it would escalate for full review. Blocks nothing. The rule, chosen on
// the backtest's tune split (scripts/jev-triage/README.md): escalate when defect_likely ≥ 0.34.
// Sends diff hunks to api.typesafe.ai: run it only on public repos.
// Usage: node scripts/jev-triage/shadow.mjs <base> <head> [--title t] [--json out.json]
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { ask, parseHunks, pool } from "./triage.mjs";
import { DEFECT } from "./defect-questions.mjs";

export const ESCALATE_AT = 0.34;

const argv = process.argv.slice(2);
const opt = (/** @type {string} */ name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const [base, head] = argv.filter((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--"));
if (!base || !head) {
  console.error("usage: node shadow.mjs <base> <head> [--title t] [--json out.json]");
  process.exit(2);
}
if (!process.env.TYPESAFE_API_KEY && existsSync(".env")) process.loadEnvFile(".env");
if (!process.env.TYPESAFE_API_KEY) {
  console.log("jev triage: skipped, TYPESAFE_API_KEY isn't set");
  process.exit(0);
}

const diff = execFileSync("git", ["diff", "--no-renames", base, head, "--", ".", ":(exclude)package-lock.json"], { encoding: "utf8", maxBuffer: 1 << 28 });
const hunks = parseHunks(diff);
const title = opt("--title") ?? "";
let tokens = 0;
const results = await pool(hunks, 6, async (h) => {
  try {
    const r = await ask({ pr: { title, body: "" }, hunk: { file: h.file, diff: h.diff } }, DEFECT);
    tokens += r.tokens;
    const p = (/** @type {string} */ k) => Number(r.answers[k]?.noul ?? 0);
    return { hunk: h.id, file: h.file, line: h.start, defect: p("defect_likely"), untrusted: p("untrusted_or_secret"), failure: p("failure_path"), escalate: p("defect_likely") >= ESCALATE_AT };
  } catch (e) {
    return { hunk: h.id, file: h.file, line: h.start, error: /** @type {Error} */ (e).message };
  }
});

const escalated = results.filter((r) => r.escalate);
const failed = results.filter((r) => r.error);
console.log(`jev triage: would escalate ${escalated.length} of ${hunks.length} hunks for full review (defect_likely ≥ ${ESCALATE_AT}); ${tokens} input tokens${failed.length ? `; ${failed.length} hunks unanswered` : ""}`);
for (const r of escalated) {
  console.log(`  ${r.hunk}: defect ${r.defect?.toFixed(2)}, untrusted ${r.untrusted?.toFixed(2)}, failure path ${r.failure?.toFixed(2)}`);
  if (process.env.GITHUB_ACTIONS) console.log(`::notice file=${r.file},line=${r.line},title=jev triage::Would escalate this hunk for full review (defect ${r.defect?.toFixed(2)})`);
}
const out = opt("--json");
if (out) writeFileSync(out, JSON.stringify({ rule: `defect_likely >= ${ESCALATE_AT}`, hunks: results, tokens }, null, 2));
