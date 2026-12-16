#!/usr/bin/env node
// Experiment 2: asks DEFECT (defect-questions.mjs) about every hunk the backtest already cached,
// saving answers to .eval-cache/jev-defect/<case>.json, keyed by hunk id.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { ask, pool } from "./triage.mjs";
import { DEFECT } from "./defect-questions.mjs";
import { execFileSync } from "node:child_process";

if (!process.env.TYPESAFE_API_KEY && existsSync(".env")) process.loadEnvFile(".env");
const E = "plugins/mcp-issue-loop/evals/review";
const cases = [...JSON.parse(readFileSync(`${E}/mined.json`, "utf8")), ...JSON.parse(readFileSync(`${E}/cases.json`, "utf8")).map((c) => ({ ...c, repo: "hifi-phil/umbraco-mcp-ops" }))];
mkdirSync(".eval-cache/jev-defect", { recursive: true });
let tokens = 0;
await pool(cases, 2, async (c) => {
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
console.error(`asked; ${tokens} input tokens`);
