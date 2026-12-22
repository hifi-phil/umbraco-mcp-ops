#!/usr/bin/env node
// Experiment 2: asks DEFECT (defect-questions.mjs) about every hunk the backtest already cached,
// saving answers to .eval-cache/jev-defect/<case>.json, keyed by hunk id, then scores two rules:
// defect only (Phase 4), and the Phase 5 routing (text hunks by extension always reviewed, code
// hunks when escalated). Usage: node backtest-defect.mjs [--score-only]
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { ask, pool } from "./triage.mjs";
import { DEFECT, ESCALATE_AT, route } from "./defect-questions.mjs";
import { execFileSync } from "node:child_process";

if (!process.env.TYPESAFE_API_KEY && existsSync(".env")) process.loadEnvFile(".env");
const E = "plugins/mcp-issue-loop/evals/review";
const cases = [...JSON.parse(readFileSync(`${E}/mined.json`, "utf8")), ...JSON.parse(readFileSync(`${E}/cases.json`, "utf8")).map((c) => ({ ...c, repo: "hifi-phil/umbraco-mcp-ops" }))];
mkdirSync(".eval-cache/jev-defect", { recursive: true });
let tokens = 0;
if (!process.argv.includes("--score-only")) await pool(cases, 2, async (c) => {
  const out = `.eval-cache/jev-defect/${c.name}.json`;
  if (existsSync(out)) return;
  const saved = JSON.parse(readFileSync(`.eval-cache/jev/${c.name}.json`, "utf8"));
  const dir = `.eval-cache/mine/${c.repo.split("/")[1]}`;
  const diff = execFileSync("git", ["-C", dir, "diff", "--no-renames", c.base, c.head, "--", ".", ":(exclude)package-lock.json"], { encoding: "utf8", maxBuffer: 1 << 28 });
  const { parseHunks } = await import("./triage.mjs");
  const byId = new Map(parseHunks(diff).map((h) => [h.id, h]));
  const answers = {};
  await pool(saved.hunks, 6, async (h) => {
    const hk = byId.get(h.hunk);
    if (!hk) return;
    const r = await ask({ pr: { title: c.summary, body: "" }, hunk: { file: hk.file, diff: hk.diff } }, DEFECT);
    tokens += r.tokens;
    answers[h.hunk] = r.answers;
  });
  writeFileSync(out, JSON.stringify(answers));
});
if (tokens) console.error(`asked; ${tokens} input tokens`);

// Scoring: a bug finding is caught when a hunk the rule sends to the full review is near it (its
// file, and the line its criteria name, as in backtest.mjs).
/** @type {Record<string, (h: { file: string, defect: number }) => boolean>} */
const RULES = { "defect only": (h) => h.defect >= ESCALATE_AT, "text by extension, code by defect (route)": (h) => route(h) !== "light" };
const score = Object.fromEntries(Object.keys(RULES).map((k) => [k, { caught: 0, full: 0, healthyFull: 0 }]));
let located = 0, hunksAll = 0, healthyHunks = 0;
for (const c of cases) {
  const out = `.eval-cache/jev-defect/${c.name}.json`;
  if (!existsSync(out)) continue;
  const answers = JSON.parse(readFileSync(out, "utf8"));
  /** @type {{ hunk: string, file: string, start: number, count: number }[]} */
  const saved = JSON.parse(readFileSync(`.eval-cache/jev/${c.name}.json`, "utf8")).hunks;
  const hunks = saved.filter((h) => answers[h.hunk]).map((h) => ({ ...h, defect: Number(answers[h.hunk].defect_likely?.noul ?? 0) }));
  hunksAll += hunks.length;
  if (c.kind === "healthy") healthyHunks += hunks.length;
  for (const [k, rule] of Object.entries(RULES)) {
    const n = hunks.filter(rule).length;
    score[k].full += n;
    if (c.kind === "healthy") score[k].healthyFull += n;
  }
  if (c.kind === "healthy") continue;
  for (const f of c.findings) {
    const file = /`([\w./@-]+\.[\w]+)`/.exec(f.criteria)?.[1] ?? "";
    const line = Number(/lines? (\d+)/.exec(f.criteria)?.[1] ?? NaN);
    const inFile = hunks.filter((h) => file && (h.file === file || h.file.endsWith(`/${file}`) || file.endsWith(h.file)));
    const near = Number.isNaN(line) ? inFile : inFile.filter((h) => line >= h.start - 5 && line <= h.start + h.count + 5);
    if (!near.length) continue;
    located++;
    for (const [k, rule] of Object.entries(RULES)) if (near.some(rule)) score[k].caught++;
  }
}
const pct = (/** @type {number} */ a, /** @type {number} */ b) => (b ? `${Math.round((100 * a) / b)}%` : "-");
for (const [k, v] of Object.entries(score))
  console.log(`${k}: ${v.caught} of ${located} bugs caught (${pct(v.caught, located)}); full review for ${v.full} of ${hunksAll} hunks (${pct(v.full, hunksAll)}), on healthy PRs ${pct(v.healthyFull, healthyHunks)}`);
