#!/usr/bin/env node
// Assembles mined.json, the mined cases build-cases.mjs reads alongside cases.json:
// - bug cases: the answer keys kept in .eval-cache/mine/keys-*.json (one per packet
//   triage.mjs wrote, read and judged by a person or Claude);
// - healthy cases: as many PRs from mine.mjs's healthy candidates, spread across repos and
//   time, that change something other than docs and are small enough to review.
// A third of each kind is held out (a fixed pick by name), so a rule tuned on the rest is
// checked on cases it wasn't written for. Re-running keeps existing cases' holdout marks.
// Usage: node assemble.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cache = join(here, "../../../../.eval-cache/mine");

const HEALTHY_SIZE = [40, 1500];
// Docs nothing runs or follows; skills and agent files count as code here.
const DOCS = /(^|\/)(README|CHANGELOG|CONTRIBUTING)[^/]*$|^docs\/|\.(png|jpg|svg)$/i;

/** @typedef {{ id: string, weight: number, criteria: string, kind?: string }} Finding */
/** @typedef {{ name: string, kind: "bug" | "healthy", holdout: boolean, repo: string, pr: number, commit?: string, summary: string, head: string, base: string, findings: Finding[], notFindings: never[] }} MinedCase */

/** @param {string} dir @param {string[]} args */
const git = (dir, args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "pipe"] });

/** @param {string} name */
const holdout = (name) => createHash("sha256").update(name).digest()[0] % 3 === 0;

/** @param {string} dir @param {string} sha */
function reviewed(dir, sha) {
  const ps = git(dir, ["rev-list", "--parents", "-n1", sha]).trim().split(" ").slice(1);
  return ps.length === 2 ? { head: ps[1], base: git(dir, ["merge-base", ps[0], ps[1]]).trim() } : { head: sha, base: ps[0] };
}

/** @type {MinedCase[]} */
const previous = existsSync(join(here, "mined.json")) ? JSON.parse(readFileSync(join(here, "mined.json"), "utf8")) : [];
const wasHeldOut = new Map(previous.map((c) => [c.name, c.holdout]));

// One case per introducing PR: keys from different fixes of the same PR merge their findings.
/** @type {Map<string, MinedCase>} */
const byPr = new Map();
for (const k of readdirSync(cache)
  .filter((f) => /^keys-\d+\.json$/.test(f))
  .flatMap((f) => JSON.parse(readFileSync(join(cache, f), "utf8")))
  .filter((k) => k.verdict === "keep" && k.findings.length)) {
  // A commit no PR owns is its own change: named -c<sha>, with no PR number.
  const name = `${k.repo.split("/")[1].toLowerCase()}-${k.commit ? `c${k.commit.slice(0, 7)}` : `pr${k.pr}`}`;
  const c = byPr.get(name);
  if (c) c.findings.push(...k.findings.filter((/** @type {Finding} */ f) => !c.findings.some((g) => g.id === f.id)));
  else byPr.set(name, { name, kind: "bug", holdout: false, repo: k.repo, pr: k.commit ? 0 : k.pr, ...(k.commit ? { commit: k.commit } : {}), summary: k.summary, head: k.head, base: k.base, findings: [...k.findings], notFindings: [] });
}
const bugs = [...byPr.values()];

/** @type {{ healthy: { repo: string, pr: number, title: string, size: number }[] }} */
const { healthy } = JSON.parse(readFileSync(join(cache, "candidates.json"), "utf8"));
/** @type {Map<string, typeof healthy>} */
const byRepo = new Map();
for (const h of healthy.filter((h) => h.size >= HEALTHY_SIZE[0] && h.size <= HEALTHY_SIZE[1])) {
  byRepo.set(h.repo, [...(byRepo.get(h.repo) ?? []), h]);
}
// Take each repo's share of healthy cases in proportion to its bug cases (at least two),
// evenly spaced through its history.
/** @type {MinedCase[]} */
const healthyCases = [];
for (const [repo, list] of byRepo) {
  const name = repo.split("/")[1];
  const dir = join(cache, name);
  const prs = new Map(JSON.parse(readFileSync(join(cache, `${name}.prs.json`), "utf8")).map((/** @type {any} */ p) => [p.number, p]));
  const want = Math.max(2, bugs.filter((b) => b.repo === repo).length);
  const sorted = [...list].sort((a, b) => a.pr - b.pr);
  const spaced = Array.from({ length: Math.min(want, sorted.length) }, (_, k) => sorted[Math.floor((k * sorted.length) / want)]);
  const order = [...spaced, ...sorted.filter((h) => !spaced.includes(h))];
  const picked = [];
  for (const h of order) {
    if (picked.length >= want) break;
    let head, base;
    try { ({ head, base } = reviewed(dir, prs.get(h.pr).mergeCommit.oid)); } catch { continue; } // merge commit no longer on any branch
    const files = git(dir, ["diff", "--name-only", base, head]).split("\n").filter(Boolean);
    if (!files.some((f) => !DOCS.test(f))) continue;
    picked.push(h);
    healthyCases.push({ name: `${name.toLowerCase()}-pr${h.pr}`, kind: "healthy", holdout: false, repo, pr: h.pr, summary: h.title, head, base, findings: [], notFindings: [] });
  }
}

// Keep each finding's kind (kinds.mjs) across rebuilds.
const kindOf = new Map(previous.flatMap((c) => c.findings.map((f) => [`${c.name}/${f.id}`, f.kind])));
const cases = [...bugs, ...healthyCases].map((c) => ({
  ...c,
  holdout: wasHeldOut.get(c.name) ?? holdout(c.name),
  findings: c.findings.map((f) => (kindOf.get(`${c.name}/${f.id}`) ? { ...f, kind: kindOf.get(`${c.name}/${f.id}`) } : f)),
}));
writeFileSync(join(here, "mined.json"), JSON.stringify(cases, null, 2) + "\n");
const count = (/** @type {string} */ kind, /** @type {boolean} */ h) => cases.filter((c) => c.kind === kind && c.holdout === h).length;
console.error(`mined.json: ${bugs.length} bug (${count("bug", true)} held out), ${healthyCases.length} healthy (${count("healthy", true)} held out)`);
