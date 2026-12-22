#!/usr/bin/env node
// Jev triage in shadow: asks Jev the defect questions about each hunk of a PR and reports how
// the Phase 5 routing (route() in defect-questions.mjs) would send each hunk: text hunks and code
// hunks with defect_likely ≥ 0.34 to the full review, other code hunks to a light pass. Blocks
// nothing.
// Sends diff hunks to api.typesafe.ai: run it only on public repos.
// With --body, also asks PROSE about the PR description (the plain-writing judgments Vale
// can't make).
// Usage: node scripts/jev-triage/shadow.mjs <base> <head> [--title t] [--body b] [--json out.json]
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { ask, parseHunks, pool } from "./triage.mjs";
import { DEFECT, ESCALATE_AT, PROSE, route } from "./defect-questions.mjs";

const argv = process.argv.slice(2);
const opt = (/** @type {string} */ name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const [base, head] = argv.filter((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--"));
if (!base || !head) {
  console.error("usage: node shadow.mjs <base> <head> [--title t] [--body b] [--json out.json]");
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
    const a = { hunk: h.id, file: h.file, line: h.start, defect: p("defect_likely"), text: p("changes_text"), untrusted: p("untrusted_or_secret"), failure: p("failure_path") };
    return { ...a, escalate: a.defect >= ESCALATE_AT, route: route(a) };
  } catch (e) {
    return { hunk: h.id, file: h.file, line: h.start, error: /** @type {Error} */ (e).message };
  }
});

const escalated = results.filter((r) => r.escalate);
const failed = results.filter((r) => r.error);
const n = (/** @type {string} */ r) => results.filter((x) => x.route === r).length;
console.log(`jev triage: would escalate ${escalated.length} of ${hunks.length} hunks for full review (defect_likely ≥ ${ESCALATE_AT}); ${tokens} input tokens${failed.length ? `; ${failed.length} hunks unanswered` : ""}`);
console.log(`jev route: full review for ${n("text")} text and ${n("code, escalated")} escalated code hunks, light pass for ${n("light")} code hunks${failed.length ? `; ${failed.length} unanswered go to the full review` : ""}`);
for (const r of escalated) {
  console.log(`  ${r.hunk}: defect ${r.defect?.toFixed(2)}, text ${r.text?.toFixed(2)}, untrusted ${r.untrusted?.toFixed(2)}, failure path ${r.failure?.toFixed(2)}`);
  if (process.env.GITHUB_ACTIONS) console.log(`::notice file=${r.file},line=${r.line},title=jev triage::Would escalate this hunk for full review (defect ${r.defect?.toFixed(2)})`);
}
/** @type {Record<string, number> | null} */
let prose = null;
const body = opt("--body") ?? "";
if (body.trim()) {
  try {
    const r = await ask({ pr: { title, body: body.slice(0, 6000) } }, PROSE);
    prose = { leads_with_point: Number(r.answers.leads_with_point?.noul ?? 0), says_how_checked: Number(r.answers.says_how_checked?.noul ?? 0) };
    const weak = Object.entries(prose).filter(([, v]) => v < 0.5).map(([k]) => k.replace(/_/g, " "));
    console.log(`jev prose: ${weak.length ? `the description may not ${weak.map((w) => (w === "leads with point" ? "lead with its point" : "say how it was checked")).join(" or ")}` : "the description leads with its point and says how it was checked"}`);
  } catch (e) {
    console.log(`jev prose: unanswered (${/** @type {Error} */ (e).message.slice(0, 80)})`);
  }
}
const out = opt("--json");
if (out) writeFileSync(out, JSON.stringify({ rule: `defect_likely >= ${ESCALATE_AT}`, routing: "route() in defect-questions.mjs", hunks: results, prose, tokens }, null, 2));
