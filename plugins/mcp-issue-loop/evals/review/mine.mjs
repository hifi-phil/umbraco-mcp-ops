#!/usr/bin/env node
// Mines merged-PR history for eval cases, the way /eval-builder does for /code-review:
//   that wrote them (the "introducing" PR, which review should have caught), or to the commit
//   that wrote them where no PR did (history copied in, a direct push); (the "introducing" PR, which review should have caught);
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
const SKIP_TITLE = /^(release|chore(\(release\)|: release)|chore\(deps|build\(deps|bump|merge|sync)|\bmerge (main|dev)\b|main.{0,6}(in)?to.{0,6}dev|release\/|v\d+\/main/i;
const FIX_TITLE = /^(fix|revert)|^Revert|\bfix(es|ed)?\b|\bbug\b/i;
// A backport repeats a fix already mined on the main line.
const BACKPORT = /backport|^\[v\d+\]|\bport\b|\(v\d+( port)?\)$/i;
// Lines worth blaming: source, not generated files, lockfiles, versions or tests.
const SKIP_PATH = /(^|\/)(package-lock\.json|CHANGELOG\.md|VERSION|marketplace\.json|plugin\.json|package\.json)$|\.snap$|__snapshots__|(^|\/)(dist|generated|api\/generated)\/|\.generated\.|(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.e2e\./;
// How old a PR must be, with no fix traced to it, to count as healthy.
const HEALTHY_AGE_DAYS = 30;

/** @typedef {{ number: number, title: string, body: string, baseRefName: string, mergeCommit: { oid: string } | null, mergedAt: string, additions: number, deletions: number, changedFiles: number, author: { login: string } }} Pr */
/** `intro` is 0 and `introCommit` set when a commit, not a PR, wrote the lines. */
/** @typedef {{ repo: string, introCommit?: string, fix: number, fixTitle: string, intro: number, introTitle: string, introSize: number, share: number, lines: number, files: string[] }} BugCandidate */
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
    "--json", "number,title,body,baseRefName,mergeCommit,mergedAt,additions,deletions,changedFiles,author"],
    { encoding: "utf8", maxBuffer: 1 << 26 });
  writeFileSync(prsFile, json);
  const issues = execFileSync("gh", ["issue", "list", "-R", repo, "--state", "closed", "--limit", "2000", "--json", "number,title", "-q", '.[] | select(.title | test("release"; "i") | not) | .number'], { encoding: "utf8" });
  return { dir, prs: JSON.parse(json), commits: prCommits(repo), issues: new Set(issues.split("\n").filter(Boolean).map(Number)) };
}

const COMMITS_QUERY = `query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, first: 50, after: $endCursor) {
      pageInfo { hasNextPage endCursor }
      nodes { number commits(first: 250) { nodes { commit { oid } } } }
    }
  }
}`;

/**
 * Each merged PR's own commits, as GitHub lists them. A merge-commit PR's branch can carry
 * commits that aren't its work (a branch cut from another line brings that line's history),
 * so the merge's ancestry alone over-credits it.
 * @param {string} repo @returns {Map<number, string[]>}
 */
function prCommits(repo) {
  const [owner, name] = repo.split("/");
  const out = execFileSync("gh", ["api", "graphql", "--paginate", "-F", `owner=${owner}`, "-F", `name=${name}`, "-f", `query=${COMMITS_QUERY}`,
    "--jq", ".data.repository.pullRequests.nodes[] | [.number, [.commits.nodes[].commit.oid]] | @json"],
    { encoding: "utf8", maxBuffer: 1 << 26 });
  return new Map(out.split("\n").filter(Boolean).map((l) => JSON.parse(l)));
}

/** @param {string} dir @param {string} sha @returns {string[]} */
const parents = (dir, sha) => {
  try { return git(dir, ["rev-list", "--parents", "-n1", sha]).trim().split(" ").slice(1); } catch { return []; }
};

/** @param {Pr} p */
const skipped = (p) => SKIP_TITLE.test(p.title) || /\[bot\]|^app\//.test(p.author?.login ?? "");

/**
 * Maps each commit to the PR that first landed it: the squash commit itself, or for a
 * merge commit the PR's own commits (GitHub's list) that the merge brought in.
 * @param {string} dir @param {Pr[]} prs @param {Map<number, string[]>} commits @returns {Map<string, number>}
 */
function commitToPr(dir, prs, commits) {
  /** @type {Map<string, number>} */
  const map = new Map();
  const ordered = [...prs].filter((p) => p.mergeCommit && !skipped(p)).sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
  for (const p of ordered) {
    const sha = /** @type {{ oid: string }} */ (p.mergeCommit).oid;
    const ps = parents(dir, sha);
    if (!map.has(sha)) map.set(sha, p.number);
    if (ps.length === 2) {
      const own = new Set(commits.get(p.number) ?? []);
      for (const c of git(dir, ["rev-list", `${ps[0]}..${ps[1]}`]).split("\n").filter(Boolean)) {
        if (own.has(c) && !map.has(c)) map.set(c, p.number);
      }
    }
  }
  return map;
}

/**
 * The lines a fix PR removed or changed (or inserted next to), as old-side ranges at the
 * revision it built on.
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
      const start = Number(m[1]);
      if (count > 0) ranges.push({ file, start, count });
      // A pure insertion (a missing check, a guard) changes no old line: blame the lines
      // either side of it instead, which belong to the code it completes.
      else if (start > 0) ranges.push({ file, start, count: 2 });
    }
  }
  return { base, ranges };
}

/** @param {string} dir @param {string} rev @param {string} file @param {number} start @param {number} count @returns {{ sha: string, text: string }[]} */
function blame(dir, rev, file, start, count) {
  try {
    const out = git(dir, ["blame", "--porcelain", "-L", `${start},+${count}`, rev, "--", file]);
    /** @type {{ sha: string, text: string }[]} */
    const lines = [];
    let sha = "";
    for (const l of out.split("\n")) {
      if (/^[0-9a-f]{40} \d+ \d+/.test(l)) sha = l.slice(0, 40);
      else if (l.startsWith("\t")) lines.push({ sha, text: l.slice(1) });
    }
    return lines;
  } catch { return []; }
}

/** @type {Map<string, Set<string>>} */
const addedCache = new Map();
/**
 * The lines a PR's own diff adds, as "file\0text". A PR is credited with a blamed line only
 * when it added that line itself: a merge that carried in another line's history, or a
 * release PR, doesn't own the code it brought along.
 * @param {string} dir @param {Pr} pr
 */
function added(dir, pr) {
  const key = `${dir}#${/** @type {{ oid: string }} */ (pr.mergeCommit).oid}`;
  if (!addedCache.has(key)) {
    /** @type {Set<string>} */
    const set = new Set();
    const ps = parents(dir, /** @type {{ oid: string }} */ (pr.mergeCommit).oid);
    if (ps.length) {
      const [base, head] = ps.length === 2 ? [git(dir, ["merge-base", ps[0], ps[1]]).trim(), ps[1]] : [ps[0], /** @type {{ oid: string }} */ (pr.mergeCommit).oid];
      let file = "";
      for (const l of git(dir, ["diff", "-U0", "--no-renames", base, head]).split("\n")) {
        if (l.startsWith("+++ ")) file = l.slice(6);
        else if (l.startsWith("+")) set.add(`${file}\0${l.slice(1)}`);
      }
    }
    addedCache.set(key, set);
  }
  return /** @type {Set<string>} */ (addedCache.get(key));
}

/** @type {Map<string, Pr | null>} */
const commitChanges = new Map();
/**
 * A non-merge commit as a change of its own, shaped like a PR (number 0), when it added
 * `line` itself. @param {string} dir @param {string} sha @param {string} line
 */
function asCommit(dir, sha, line) {
  if (!commitChanges.has(sha)) {
    const ps = parents(dir, sha);
    if (ps.length !== 1) commitChanges.set(sha, null);
    else {
      const [title, date] = git(dir, ["log", "-1", "--format=%s%x00%cI", sha]).trim().split("\0");
      const size = git(dir, ["diff", "--numstat", ps[0], sha]).split("\n").reduce((n, l) => n + (Number(l.split("\t")[0]) || 0) + (Number(l.split("\t")[1]) || 0), 0);
      commitChanges.set(sha, /** @type {Pr} */ ({ number: 0, title, body: "", baseRefName: "", mergeCommit: { oid: sha }, mergedAt: new Date(date).toISOString(), additions: size, deletions: 0, changedFiles: 0, author: { login: "" } }));
    }
  }
  const pr = commitChanges.get(sha);
  return pr && added(dir, pr).has(line) ? { key: `c${sha}`, pr, commit: sha } : null;
}

/** @type {Map<string, number | undefined>} */
const subjects = new Map();
/**
 * A squash commit the merge map missed (its PR merged into a branch since deleted, say)
 * still names its PR at the end of its subject: "... (#67)".
 * @param {string} dir @param {string} sha @param {Map<number, Pr>} prs
 */
function fromSubject(dir, sha, prs) {
  if (!subjects.has(sha)) {
    const n = Number(/\(#(\d+)\)$/.exec(git(dir, ["log", "-1", "--format=%s", sha]).trim())?.[1]);
    subjects.set(sha, prs.has(n) && !skipped(/** @type {Pr} */ (prs.get(n))) ? n : undefined);
  }
  return subjects.get(sha);
}

/** @param {string} repo */
function mineRepo(repo) {
  const { dir, prs, commits, issues } = load(repo);
  const byNumber = new Map(prs.map((p) => [p.number, p]));
  const owner = commitToPr(dir, prs, commits);
  /** @type {BugCandidate[]} */
  const bugs = [];
  // Many fixes don't say "fix": they close or name a reported issue instead.
  const closesIssue = (/** @type {Pr} */ p) => [...`${p.title} ${p.body ?? ""}`.matchAll(/#(\d+)\b/g)].some((m) => issues.has(Number(m[1])));
  const fixes = prs.filter((p) => p.mergeCommit && !skipped(p) && !BACKPORT.test(p.title) && (FIX_TITLE.test(p.title) || closesIssue(p)));
  for (const fix of fixes) {
    const changed = changedRanges(dir, /** @type {{ oid: string }} */ (fix.mergeCommit).oid);
    if (!changed) continue;
    /** Keyed by PR number, or "c<sha>" for a commit no PR owns. @type {Map<number | string, { pr: Pr, commit?: string, lines: number, files: Set<string> }>} */
    const tally = new Map();
    let total = 0;
    for (const r of changed.ranges) {
      for (const { sha, text } of blame(dir, changed.base, r.file, r.start, r.count)) {
        total++;
        const num = owner.get(sha) ?? fromSubject(dir, sha, byNumber);
        if (num === fix.number) continue;
        const line = `${r.file}\0${text}`;
        const byPr = num === undefined ? undefined : byNumber.get(num);
        // No PR wrote the line: the commit that did is the change a reviewer would have seen.
        const owned = byPr && added(dir, byPr).has(line) ? { key: /** @type {number | string} */ (num), pr: byPr, commit: undefined } : asCommit(dir, sha, line);
        if (!owned) continue;
        const t = tally.get(owned.key) ?? { pr: owned.pr, commit: owned.commit, lines: 0, files: new Set() };
        t.lines++; t.files.add(r.file);
        tally.set(owned.key, t);
      }
    }
    const top = [...tally.values()].sort((a, b) => b.lines - a.lines)[0];
    if (!top || top.pr.mergedAt > fix.mergedAt) continue;
    const intro = top.pr;
    bugs.push({
      repo, ...(top.commit ? { introCommit: top.commit } : {}), fix: fix.number, fixTitle: fix.title, intro: intro.number,
      introTitle: intro.title, introSize: intro.additions + intro.deletions, share: Math.round((100 * top.lines) / total) / 100,
      lines: top.lines, files: [...top.files],
    });
  }
  const traced = new Set(bugs.filter((b) => !b.introCommit).map((b) => b.intro));
  const cutoff = new Date(Date.now() - HEALTHY_AGE_DAYS * 864e5).toISOString();
  /** @type {HealthyCandidate[]} */
  const healthy = prs
    .filter((p) => !skipped(p) && !fixes.includes(p) && !traced.has(p.number) && p.mergedAt < cutoff)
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
