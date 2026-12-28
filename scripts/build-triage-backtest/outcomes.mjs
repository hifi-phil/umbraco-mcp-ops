#!/usr/bin/env node
// What happened to each loop issue, read from GitHub (docs/agent-orchestration/22-build-triage.md,
// "Proving it"): the issue as first written, who chose its lane, its build's PR, the review rounds,
// and whether it got stuck, blocked, closed or merged. From that, the verdict it should have had.
// Also the build-triage verdict, when one was posted (shadow), so the two can be compared.
//
// Usage: node scripts/build-triage-backtest/outcomes.mjs <owner/repo>... [--out <file.jsonl>] [--cache <dir>]
// Prints a summary; writes one JSON line per issue to --out (default: stdout is the summary only).
// Reads GitHub only (gh api graphql), cached under --cache (default /tmp/build-triage-backtest-cache).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const opt = (/** @type {string} */ name, /** @type {string} */ fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : fallback;
};
const out = opt("--out", "");
const cache = opt("--cache", "/tmp/build-triage-backtest-cache");
const repos = args;
if (repos.length === 0 || repos.some((r) => !/^[\w.-]+\/[\w.-]+$/.test(r))) {
  console.error("usage: node outcomes.mjs <owner/repo>... [--out <file.jsonl>] [--cache <dir>]");
  process.exit(2);
}
mkdirSync(cache, { recursive: true });

/** @param {string} query @param {Record<string, string | number>} vars @returns {any} */
function graphql(query, vars) {
  const key = createHash("sha1").update(query + JSON.stringify(vars)).digest("hex");
  const f = join(cache, key);
  if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8"));
  const flags = Object.entries(vars).flatMap(([k, v]) => [typeof v === "number" ? "-F" : "-f", `${k}=${v}`]);
  const res = JSON.parse(execFileSync("gh", ["api", "graphql", "-f", `query=${query}`, ...flags], { encoding: "utf8", maxBuffer: 64 << 20 }));
  if (res.errors) throw new Error(JSON.stringify(res.errors));
  writeFileSync(f, JSON.stringify(res.data));
  return res.data;
}

const ISSUES = `query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){
  issues(first:25,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){pageInfo{hasNextPage endCursor} nodes{
    number title body createdAt state stateReason author{login}
    userContentEdits(last:1){nodes{diff}}
    timelineItems(first:200,itemTypes:[LABELED_EVENT,UNLABELED_EVENT,CROSS_REFERENCED_EVENT]){nodes{__typename
      ... on LabeledEvent{createdAt label{name} actor{login}}
      ... on UnlabeledEvent{createdAt label{name} actor{login}}
      ... on CrossReferencedEvent{source{... on PullRequest{number repository{nameWithOwner}}}}}}
    comments(first:100){nodes{body author{login}}}}}}}`;

const PR = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){
  number state merged createdAt body
  timelineItems(first:250,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{label{name} actor{login}}}}
  comments(first:100){nodes{body}}}}}`;

const outcomeOf = (/** @type {string} */ body) => {
  const m = body.match(/<!-- agent-outcome:([\w-]+) -->\s*```json\s*([\s\S]*?)\s*```/);
  if (!m) return null;
  try {
    return { routine: m[1], ...JSON.parse(m[2]) };
  } catch {
    return null;
  }
};
const BOTS = /\[bot\]$|^github-actions$/;

/** @param {string} repo */
function issuesOf(repo) {
  const [owner, name] = repo.split("/");
  const all = [];
  for (let after = ""; ; ) {
    const d = graphql(ISSUES, after ? { owner, name, after } : { owner, name });
    all.push(...d.repository.issues.nodes);
    if (!d.repository.issues.pageInfo.hasNextPage) break;
    after = d.repository.issues.pageInfo.endCursor;
  }
  return all;
}

/** @param {string} repo @param {any} issue */
function judge(repo, issue) {
  const [owner, name] = repo.split("/");
  const events = issue.timelineItems.nodes;
  const added = (/** @type {string} */ l) => events.filter((/** @type {any} */ e) => e.__typename === "LabeledEvent" && e.label?.name === l);
  const lane = added("ai-ready").length ? "ai-ready" : added("ai-discussing").length ? "ai-discussing" : null;
  if (!lane && !added("ai-build-triaging").length) return null; // never went through a loop
  const discussed = added("ai-discussing").length > 0;
  const blocked = added("ai-blocked").some((/** @type {any} */ e) => BOTS.test(e.actor?.login ?? ""));
  const outcomes = issue.comments.nodes.map((/** @type {any} */ c) => outcomeOf(c.body ?? "")).filter(Boolean);
  const triage = outcomes.find((/** @type {any} */ o) => o.outcome === "build_triage_rated") ?? null;
  const buildBlocked = outcomes.some((/** @type {any} */ o) => o.outcome === "build_blocked");
  // Loop PRs target dev, so GitHub never links them as closing the issue: match "Closes #N" in the PR body.
  const prNumbers = [...new Set(events.filter((/** @type {any} */ e) => e.__typename === "CrossReferencedEvent" && e.source?.repository?.nameWithOwner === repo).map((/** @type {any} */ e) => e.source.number))];
  const closes = new RegExp(`\\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\\s+#${issue.number}\\b`, "i");
  const prs = prNumbers.flatMap((n) => {
    const p = graphql(PR, { owner, name, number: n }).repository.pullRequest;
    if (!closes.test(p.body ?? "")) return [];
    const labels = p.timelineItems.nodes.map((/** @type {any} */ e) => e.label?.name);
    const reviews = p.comments.nodes.map((/** @type {any} */ c) => outcomeOf(c.body ?? "")).filter((/** @type {any} */ o) => o?.routine === "review-loop");
    return [{
      number: n,
      merged: p.merged,
      closedUnmerged: p.state === "CLOSED" && !p.merged,
      findingRounds: reviews.filter((/** @type {any} */ o) => o.outcome === "review_findings").length,
      reviewBlocked: reviews.some((/** @type {any} */ o) => o.outcome === "review_blocked"),
      stuck: labels.filter((/** @type {string} */ l) => l === "ai-stuck").length,
      reworks: labels.filter((/** @type {string} */ l) => l === "auto-reworking").length,
    }];
  });
  // The body as first written: GitHub's oldest content edit is the original; no edits means the body never changed.
  const firstBody = issue.userContentEdits.nodes[0]?.diff ?? issue.body;
  const pr = prs.find((p) => p.merged) ?? prs[0];
  const rounds = Math.max(0, ...prs.map((p) => p.findingRounds));

  /** @type {string[]} */ const why = [];
  let expected = "build";
  if (issue.stateReason === "NOT_PLANNED" && !prs.some((p) => p.merged)) (expected = "person"), why.push("closed not planned");
  else if (prs.some((p) => p.closedUnmerged) && !prs.some((p) => p.merged)) (expected = "person"), why.push("PR closed unmerged");
  else if (prs.some((p) => p.reviewBlocked)) (expected = "person"), why.push("review blocked the approach");
  else {
    if (discussed) why.push("went through ai-discussing");
    if (rounds > 2) why.push(`${rounds} finding rounds`);
    if (buildBlocked || blocked) why.push("build blocked");
    if (prs.some((p) => p.stuck)) why.push("PR got ai-stuck (may be infrastructure)");
    if (why.length) expected = "discuss";
    else if (!pr?.merged) (expected = "unknown"), why.push(pr ? "PR not merged yet" : "no PR");
    else why.push(`merged after ${rounds} finding round(s)`);
  }
  return {
    repo,
    issue: issue.number,
    title: issue.title,
    author: issue.author?.login ?? null,
    lane,
    expected,
    why,
    triage: triage ? { verdict: triage.verdict, reason: triage.reason } : null,
    prs,
    firstBody,
  };
}

const rows = repos.flatMap((r) => issuesOf(r).map((i) => judge(r, i)).filter(Boolean));
if (out) writeFileSync(out, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

const count = (/** @type {(r: any) => string} */ key) => rows.reduce((/** @type {Record<string, number>} */ m, r) => ((m[key(r)] = (m[key(r)] ?? 0) + 1), m), {});
console.log(`${rows.length} loop issues in ${repos.join(", ")}`);
console.log("expected verdict:", count((r) => r.expected));
console.log("why (discuss):", count((r) => (r.expected === "discuss" ? r.why.join(" + ") : "-")));
const shadow = rows.filter((r) => r.triage);
if (shadow.length) {
  console.log(`\nshadow: ${shadow.length} triaged`);
  for (const r of shadow) console.log(`  ${r.repo}#${r.issue} triage=${r.triage.verdict} expected=${r.expected} (${r.why.join("; ")})`);
}
