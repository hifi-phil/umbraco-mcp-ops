#!/usr/bin/env node
// Mines merged-PR history for eval cases, the way /eval-builder does for /code-review:
// - bug cases: a fix or revert PR, traced back by blaming the lines it changed to the PR
//   that wrote them (the "introducing" PR, which review should have caught);
// - healthy cases: older code PRs no later fix traces back to (any finding on one is noise).
// Clones each repo (full history) and caches its PR list under .eval-cache/mine/, then
// writes candidates to .eval-cache/mine/candidates.json. Candidates still need checking
// (was it a real bug, could review have seen it?) before they become cases.
// Usage: node mine.mjs [owner/repo ...]   (default: this repo and the Umbraco MCP repos)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cache = join(here, "../../../../.eval-cache/mine");

const REPOS = [
  "hifi-phil/umbraco-mcp-ops",
  "umbraco/Umbraco-CMS-MCP-Dev",
  "umbraco/Umbraco-CMS-MCP-Editor",
  "umbraco/Umbraco-Forms-MCP-Dev",
  "umbraco/Umbraco-Engage-MCP-Dev",
  "umbraco/Umbraco-Automate-MCP-Dev",
  "umbraco/Umbraco-MCP-Base",
];

// Not reviewable changes: releases, branch syncs, dependency bumps.
const SKIP_TITLE = /^(release|chore\(release\)|chore\(deps|build\(deps|bump|merge|sync)|\bmerge (main|dev)\b|main.{0,6}(in)?to.{0,6}dev|release\/|v\d+\/main/i;
const FIX_TITLE = /^(fix|revert)|^Revert|\bfix(es|ed)?\b|\bbug\b/i;
// Lines worth blaming: source, not generated files, lockfiles, versions or tests.
const SKIP_PATH = /(^|\/)(package-lock\.json|CHANGELOG\.md|VERSION|marketplace\.json|plugin\.json|package\.json)$|\.snap$|__snapshots__|(^|\/)(dist|generated|api\/generated)\/|\.generated\.|(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.e2e\./;
// How old a PR must be, with no fix traced to it, to count as healthy.
const HEALTHY_AGE_DAYS = 30;

/** @typedef {{ number: number, title: string, baseRefName: string, mergeCommit: { oid: string } | null, mergedAt: string, additions: number, deletions: number, changedFiles: number, author: { login: string } }} Pr */
/** @typedef {{ repo: string, fix: number, fixTitle: string, intro: number, introTitle: string, introSize: number, share: number, lines: number, files: string[] }} BugCandidate */
/** @typedef {{ repo: string, pr: number, title: string, size: number }} HealthyCandidate */

/** @param {string} dir @param {string[]} args */
const git = (dir, args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

/** @param {string} repo @returns {{ dir: string, prs: Pr[] }} */
function load(repo) {
  const name = repo.split("/")[1];
  const dir = join(cache, name);
  if (!existsSync(dir)) execFileSync("gh", ["repo", "clone", repo, dir, "--", "-q"], { stdio: "inherit" });
  else git(dir, ["fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
  const prsFile = join(cache, `${name}.prs.json`);
  const json = execFileSync("gh", ["pr", "list", "-R", repo, "--state", "merged", "--limit", "2000",
    "--json", "number,title,baseRefName,mergeCommit,mergedAt,additions,deletions,changedFiles,author"],
    { encoding: "utf8", maxBuffer: 1 << 26 });
  writeFileSync(prsFile, json);
  return { dir, prs: JSON.parse(json) };
}

/** @param {string} dir @param {string} sha @returns {string[]} */
const parents = (dir, sha) => {
  try { return git(dir, ["rev-list", "--parents", "-n1", sha]).trim().split(" ").slice(1); } catch { return []; }
};

/** @param {Pr} p */
const skipped = (p) => SKIP_TITLE.test(p.title) || /\[bot\]|^app\//.test(p.author?.login ?? "");

/**
 * Maps each commit to the PR that first landed it: the squash commit itself, or for a
 * merge commit every commit the merge brought in.
 * @param {string} dir @param {Pr[]} prs @returns {Map<string, number>}
 */
function commitToPr(dir, prs) {
  /** @type {Map<string, number>} */
  const map = new Map();
  const ordered = [...prs].filter((p) => p.mergeCommit && !skipped(p)).sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  for (const p of ordered) {
    const sha = /** @type {{ oid: string }} */ (p.mergeCommit).oid;
    const ps = parents(dir, sha);
    if (!map.has(sha)) map.set(sha, p.number);
    if (ps.length === 2) {
      for (const c of git(dir, ["rev-list", `${ps[0]}..${ps[1]}`]).split("\n").filter(Boolean)) {
        if (!map.has(c)) map.set(c, p.number);
      }
    }
  }
  return map;
}

/**
 * The lines a fix PR removed or changed, as old-side ranges at the revision it built on.
 * @param {string} dir @param {string} sha @returns {{ base: string, ranges: { file: string, start: number, count: number }[] } | null}
 */
function changedRanges(dir, sha) {
  const ps = parents(dir, sha);
  if (ps.length === 0) return null;
  const base = ps.length === 2 ? git(dir, ["merge-base", ps[0], ps[1]]).trim() : ps[0];
  const diff = git(dir, ["diff", "-U0", "--no-renames", base, sha]);
  /** @type {{ file: string, start: number, count: number }[]} */
  const ranges = [];
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("--- ")) file = line === "--- /dev/null" ? "" : line.slice(6);
    const m = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
    if (m && file && !SKIP_PATH.test(file)) {
      const count = m[2] === undefined ? 1 : Number(m[2]);
      if (count > 0) ranges.push({ file, start: Number(m[1]), count });
    }
  }
  return { base, ranges };
}

/** @param {string} dir @param {string} rev @param {string} file @param {number} start @param {number} count @returns {string[]} */
function blame(dir, rev, file, start, count) {
  try {
    const out = git(dir, ["blame", "--porcelain", "-L", `${start},+${count}`, rev, "--", file]);
    return out.split("\n").filter((l) => /^[0-9a-f]{40} \d+ \d+/.test(l)).map((l) => l.slice(0, 40));
  } catch { return []; }
}

/** @param {string} repo */
function mineRepo(repo) {
  const { dir, prs } = load(repo);
  const byNumber = new Map(prs.map((p) => [p.number, p]));
  const owner = commitToPr(dir, prs);
  /** @type {BugCandidate[]} */
  const bugs = [];
  const fixes = prs.filter((p) => p.mergeCommit && !skipped(p) && FIX_TITLE.test(p.title));
  for (const fix of fixes) {
    const changed = changedRanges(dir, /** @type {{ oid: string }} */ (fix.mergeCommit).oid);
    if (!changed) continue;
    /** @type {Map<number, { lines: number, files: Set<string> }>} */
    const tally = new Map();
    let total = 0;
    for (const r of changed.ranges) {
      for (const sha of blame(dir, changed.base, r.file, r.start, r.count)) {
        total++;
        const pr = owner.get(sha);
        if (pr === undefined || pr === fix.number) continue;
        const t = tally.get(pr) ?? { lines: 0, files: new Set() };
        t.lines++; t.files.add(r.file);
        tally.set(pr, t);
      }
    }
    const top = [...tally.entries()].sort((a, b) => b[1].lines - a[1].lines)[0];
    if (!top) continue;
    const intro = byNumber.get(top[0]);
    if (!intro || intro.mergedAt > fix.mergedAt) continue;
    bugs.push({
      repo, fix: fix.number, fixTitle: fix.title, intro: intro.number, introTitle: intro.title,
      introSize: intro.additions + intro.deletions, share: Math.round((100 * top[1].lines) / total) / 100,
      lines: top[1].lines, files: [...top[1].files],
    });
  }
  const traced = new Set(bugs.map((b) => b.intro));
  const cutoff = new Date(Date.now() - HEALTHY_AGE_DAYS * 864e5).toISOString();
  /** @type {HealthyCandidate[]} */
  const healthy = prs
    .filter((p) => !skipped(p) && !FIX_TITLE.test(p.title) && !traced.has(p.number) && p.mergedAt < cutoff)
    .map((p) => ({ repo, pr: p.number, title: p.title, size: p.additions + p.deletions }));
  console.error(`${repo}: ${fixes.length} fix PRs, ${bugs.length} traced, ${healthy.length} healthy`);
  return { bugs, healthy };
}

mkdirSync(cache, { recursive: true });
const repos = process.argv.length > 2 ? process.argv.slice(2) : REPOS;
const results = repos.map(mineRepo);
const out = { bugs: results.flatMap((r) => r.bugs), healthy: results.flatMap((r) => r.healthy) };
writeFileSync(join(cache, "candidates.json"), JSON.stringify(out, null, 2) + "\n");
console.error(`${out.bugs.length} bug candidates, ${out.healthy.length} healthy candidates -> .eval-cache/mine/candidates.json`);
