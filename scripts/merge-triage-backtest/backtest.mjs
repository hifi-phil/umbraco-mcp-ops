#!/usr/bin/env node
// Backtest merge-triage's merge-triage.mjs against hand-checked labels (docs 21).
// Usage: node scripts/merge-triage-backtest/backtest.mjs <rules|jev> <tune|holdout|fresh> [--cache <dir>]
// rules: Jev off. jev: needs TYPESAFE_API_KEY (or TYPESAFE_API). Reads PRs with `gh api`,
// cached under --cache (default /tmp/merge-triage-backtest-cache). Prints exact matches, under- and
// over-rated PRs, and, for the d-only and c+d policies, how many PRs would wrongly merge.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { triage } from "../../plugins/mcp-issue-loop/skills/merge-triage/scripts/merge-triage.mjs";
import { typesafeJudge } from "../../plugins/mcp-issue-loop/skills/jev-check/scripts/jev-check.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const [mode, set] = process.argv.slice(2);
const cacheArg = process.argv.indexOf("--cache");
const cache = cacheArg > 0 ? process.argv[cacheArg + 1] : "/tmp/merge-triage-backtest-cache";
if (!["rules", "jev"].includes(mode) || !["tune", "holdout", "fresh"].includes(set)) {
  console.error("usage: node backtest.mjs <rules|jev> <tune|holdout|fresh> [--cache <dir>]");
  process.exit(2);
}
mkdirSync(cache, { recursive: true });

/** @type {Record<string, { tier: string }>} */
const truth = {};
for (const f of readdirSync(join(here, "labels")))
  for (const l of readFileSync(join(here, "labels", f), "utf8").split("\n").filter(Boolean)) {
    const o = JSON.parse(l);
    truth[o.pr] = o;
  }
const keys = readFileSync(join(here, `${set}.txt`), "utf8").split("\n").filter(Boolean);

const gh = (/** @type {string} */ path, /** @type {string | undefined} */ accept) => {
  const f = join(cache, createHash("sha1").update(path + (accept ?? "")).digest("hex"));
  if (existsSync(f)) {
    const s = readFileSync(f, "utf8");
    if (s === "__404__") throw new Error("404");
    return s;
  }
  let s;
  try {
    s = execFileSync("gh", ["api", path, ...(accept ? ["-H", `Accept: ${accept}`] : [])], { encoding: "utf8", maxBuffer: 256 << 20, stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    s = "__404__";
  }
  writeFileSync(f, s);
  if (s === "__404__") throw new Error("404");
  return s;
};
const meter = { requests: 0, tokens: 0 };
const key = process.env.TYPESAFE_API_KEY || process.env.TYPESAFE_API || "";
if (mode === "jev" && !key) {
  console.error("jev mode needs TYPESAFE_API_KEY");
  process.exit(2);
}
const judge = mode === "jev" ? typesafeJudge(key, fetch, meter) : null;

const O = "abcd";
/** @type {{ key: string, want: string, got: string }[]} */
const rows = [];
for (const k of keys) {
  const m = /^([^_]+)_(.*)-(\d+)$/.exec(k);
  if (!m || !truth[k]) continue;
  const repo = `${m[1]}/${m[2]}`;
  // All files, not just the first page merge-triage.mjs reads live: the backtest rates what it can see.
  const io = {
    judge,
    gh: (/** @type {string} */ p, /** @type {string | undefined} */ a) =>
      p.endsWith("/files?per_page=100") ? JSON.stringify(JSON.parse(gh(`${p}&page=1`, a)).concat(...[2, 3].map((n) => JSON.parse(gh(`${p}&page=${n}`, a))))) : gh(p, a),
  };
  let got = "a";
  try {
    got = (await triage(io, { repo, pr: Number(m[3]) })).tier;
  } catch {
    /* unreadable: tier a, as live */
  }
  rows.push({ key: k, want: truth[k].tier, got });
}
const under = rows.filter((r) => O.indexOf(r.got) > O.indexOf(r.want));
const over = rows.filter((r) => O.indexOf(r.got) < O.indexOf(r.want));
console.log(`${mode} on ${set}: ${rows.filter((r) => r.got === r.want).length}/${rows.length} exact, ${under.length} under-rated, ${over.length} over-rated; Jev ${meter.requests} requests, ${meter.tokens} tokens`);
for (const pol of ["d", "cd"]) {
  const wrong = rows.filter((r) => pol.includes(r.got) && !pol.includes(r.want));
  const merged = rows.filter((r) => pol.includes(r.got) && pol.includes(r.want)).length;
  const could = rows.filter((r) => pol.includes(r.want)).length;
  console.log(`  policy ${pol}: wrongly merged ${wrong.length}${wrong.length ? ` (${wrong.map((r) => r.key).join(", ")})` : ""}, merged ${merged} of ${could}`);
}
for (const r of under) console.log(`  under: ${r.key} ${r.want} -> ${r.got}`);
