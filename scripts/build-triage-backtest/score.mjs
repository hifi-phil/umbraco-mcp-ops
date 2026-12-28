#!/usr/bin/env node
// Score candidate answers (candidates.mjs) against outcomes (outcomes.mjs), by the bar in
// docs/agent-orchestration/22-build-triage.md: no `build` on an issue that later went wrong
// (expected discuss, from rounds/stuck/blocked, or person); then as many real builds as possible.
// Issues that only went through discussion because a person chose it, and unsettled ones, aren't scored.
//
// Usage: node scripts/build-triage-backtest/score.mjs <outcomes.jsonl> <sonnet.jsonl> <jev.jsonl>
import { readFileSync } from "node:fs";

const [outcomesFile, sonnetFile, jevFile] = process.argv.slice(2);
if (!jevFile) {
  console.error("usage: node score.mjs <outcomes.jsonl> <sonnet.jsonl> <jev.jsonl>");
  process.exit(2);
}
const lines = (/** @type {string} */ f) => readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const byKey = (/** @type {any[]} */ xs) => new Map(xs.map((x) => [x.key, x.answer]));
const sonnet = byKey(lines(sonnetFile));
const jev = byKey(lines(jevFile));
const structured = (/** @type {string} */ b) => ["goal", "requirements", "(how to )?verify"].every((h) => new RegExp(`^#+\\s*${h}`, "im").test(b ?? ""));

const scored = lines(outcomesFile)
  .map((r) => ({ ...r, key: `${r.repo}#${r.issue}`, soft: r.expected === "discuss" && r.why.length === 1 && r.why[0] === "went through ai-discussing" }))
  .filter((r) => r.expected !== "unknown" && !r.soft && sonnet.has(r.key) && jev.has(r.key));
const bad = (/** @type {any} */ r) => r.expected !== "build";

/** @param {string} name @param {(r: any) => boolean} saysBuild @param {any[]} set */
function report(name, saysBuild, set = scored) {
  const builds = set.filter((r) => !bad(r));
  const wrong = set.filter((r) => bad(r) && saysBuild(r));
  const caught = builds.filter(saysBuild).length;
  console.log(`${name.padEnd(44)} wrong builds ${String(wrong.length).padStart(2)}/${set.filter(bad).length}   builds kept ${String(caught).padStart(2)}/${builds.length}`);
  return wrong;
}

console.log(`${scored.length} scored issues: ${scored.filter((r) => !bad(r)).length} build, ${scored.filter(bad).length} went wrong\n`);
const s = (/** @type {any} */ r) => sonnet.get(r.key);
const j = (/** @type {any} */ r) => jev.get(r.key);
const wrongSonnet = report("sonnet verdict (phase 1 questions)", (r) => s(r).verdict === "build");
const wrongSonnetReach = report("sonnet verdict + reach = discuss", (r) => s(r).verdict === "build" && !s(r).reach);
report("structure rule (Goal/Requirements/Verify)", (r) => structured(r.firstBody));

// Jev: the best thresholds with no wrong build, without reach and with it.
const grid = [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8];
for (const withReach of [false, true]) {
  let best = { kept: 0, t: /** @type {number[]} */ ([]) };
  for (const tp of grid) for (const tu of grid) for (const ts of grid) for (const tr of withReach ? grid : [2]) {
    const says = (/** @type {any} */ r) => j(r).person < tp && j(r).unclear < tu && j(r).several < ts && (j(r).reach ?? 0) < tr;
    if (scored.some((r) => bad(r) && says(r))) continue;
    const kept = scored.filter((r) => !bad(r) && says(r)).length;
    if (kept > best.kept) best = { kept, t: [tp, tu, ts, tr] };
  }
  if (!best.t.length) {
    console.log(`jev${withReach ? " + reach" : ""}: no threshold gives 0 wrong builds`);
    continue;
  }
  const [tp, tu, ts, tr] = best.t;
  report(`jev${withReach ? " + reach" : ""} best at 0 wrong (p<${tp} u<${tu} s<${ts}${withReach ? ` r<${tr}` : ""})`, (r) => j(r).person < tp && j(r).unclear < tu && j(r).several < ts && (j(r).reach ?? 0) < tr);
}
report("jev at 0.5 on every question", (r) => j(r).person < 0.5 && j(r).unclear < 0.5 && j(r).several < 0.5);

console.log("\nstructured issues only (written to today's issue template):");
const recent = scored.filter((r) => structured(r.firstBody));
report("sonnet verdict", (r) => s(r).verdict === "build", recent);
report("sonnet verdict + reach = discuss", (r) => s(r).verdict === "build" && !s(r).reach, recent);

const show = (/** @type {string} */ name, /** @type {any[]} */ xs) => {
  if (!xs.length) return;
  console.log(`\n${name}:`);
  for (const r of xs) console.log(`  ${r.key} ${r.expected} (${r.why.join("; ")}) | ${r.title.slice(0, 70)}`);
};
show("sonnet said build, went wrong", wrongSonnet);
show("still wrong with reach", wrongSonnetReach);
const verdicts = (/** @type {(r: any) => boolean} */ f) => scored.filter(f).reduce((/** @type {Record<string, number>} */ m, r) => ((m[s(r).verdict] = (m[s(r).verdict] ?? 0) + 1), m), {});
console.log("\nsonnet verdicts on real builds:", verdicts((r) => !bad(r)), " on ones that went wrong:", verdicts(bad));
