#!/usr/bin/env node
// Review metrics for the live loop, read from GitHub: for PRs whose first review-loop round
// was in a date range (both days included), how many rounds each took to the end, how many passed their first review, and how many
// findings the rounds raised. A round is one review-loop outcome comment (the
// `<!-- agent-outcome:review-loop -->` marker agent-outcomes prints), so PRs nobody
// reviewed through the loop are left out.
// With --kinds, each finding's inline comment is classified with Jev (see the review
// evals' jev.mjs; sends the comment text, not code, to api.typesafe.ai).
// Usage: node metrics.mjs --from 2026-10-21 --to 2026-10-24 [--repo owner/name ...] [--kinds] [--json]
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const MARKER = "<!-- agent-outcome:review-loop -->";

/** @typedef {{ outcome: string, findings?: number, at: string }} Outcome */
/** @typedef {{ repo: string, pr: number, title: string, state: string, rounds: Outcome[], kinds: Record<string, number> }} PrMetrics */

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {{ from: string, to: string, repos: string[], kinds: boolean, json: boolean }} */
  const a = { from: "", to: "", repos: [], kinds: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--from") a.from = argv[++i];
    else if (v === "--to") a.to = argv[++i];
    else if (v === "--repo") a.repos.push(argv[++i]);
    else if (v === "--kinds") a.kinds = true;
    else if (v === "--json") a.json = true;
    else throw new Error(`unknown argument: ${v}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a.from) || !/^\d{4}-\d{2}-\d{2}$/.test(a.to)) {
    console.error("usage: node metrics.mjs --from YYYY-MM-DD --to YYYY-MM-DD [--repo owner/name ...] [--kinds] [--json]");
    process.exit(2);
  }
  if (!a.repos.length) a.repos = ["hifi-phil/umbraco-mcp-ops"];
  return a;
}

/** Every page of a GitHub REST list. @param {string} path @returns {any[]} */
const ghList = (path) =>
  JSON.parse(execFileSync("gh", ["api", "--paginate", "--slurp", path], { encoding: "utf8", maxBuffer: 1 << 28 })).flat();

/** The outcomes in a PR's review-loop comments, oldest first. @param {string} repo @param {number} pr @returns {Outcome[]} */
function rounds(repo, pr) {
  return ghList(`repos/${repo}/issues/${pr}/comments?per_page=100`)
    .filter((c) => typeof c.body === "string" && c.body.includes(MARKER))
    .map((c) => ({ ...JSON.parse(/```json\s*([\s\S]*?)```/.exec(c.body.slice(c.body.indexOf(MARKER)))?.[1] ?? "{}"), at: c.created_at }))
    .filter((o) => typeof o.outcome === "string");
}

// review-loop's own reviews: `review-loop @ <sha>` now, `Review of head <sha>` before #343.
const OUR_REVIEW = /^(review-loop @ |Review of head )/;

/** The inline comments of review-loop's own reviews. @param {string} repo @param {number} pr @returns {string[]} */
function findingTexts(repo, pr) {
  const ours = new Set(ghList(`repos/${repo}/pulls/${pr}/reviews?per_page=100`)
    .filter((r) => typeof r.body === "string" && OUR_REVIEW.test(r.body))
    .map((r) => r.id));
  return ghList(`repos/${repo}/pulls/${pr}/comments?per_page=100`)
    .filter((c) => ours.has(c.pull_request_review_id) && !c.in_reply_to_id)
    .map((c) => `\`${c.path}:${c.line ?? c.original_line ?? ""}\` ${c.body}`);
}

const args = parseArgs(process.argv.slice(2));
/** @type {(text: string) => Promise<{ kind: string }>} */
let classify = async () => ({ kind: "" });
if (args.kinds) {
  const jev = await import(join(here, "../../plugins/mcp-issue-loop/evals/review/jev.mjs"));
  jev.loadKey();
  classify = jev.classify;
}

/** @type {PrMetrics[]} */
const prs = [];
for (const repo of args.repos) {
  const list = JSON.parse(execFileSync("gh", ["pr", "list", "-R", repo, "--state", "all", "--limit", "1000",
    "--search", `created:<=${args.to} updated:>=${args.from}`, "--json", "number,title,state"], { encoding: "utf8" }));
  for (const p of list) {
    const r = rounds(repo, p.number);
    // A PR counts when its first round falls in the range; every round it took counts, later
    // ones too, so a PR still in review shows fewer rounds than it will end with.
    const first = r[0]?.at.slice(0, 10) ?? "";
    if (!r.length || first < args.from || first > args.to) continue;
    /** @type {Record<string, number>} */
    const kinds = {};
    if (args.kinds) {
      for (const t of findingTexts(repo, p.number)) {
        const k = (await classify(t)).kind;
        kinds[k] = (kinds[k] ?? 0) + 1;
      }
    }
    prs.push({ repo, pr: p.number, title: p.title, state: p.state, rounds: r, kinds });
  }
}

const reviews = prs.reduce((n, p) => n + p.rounds.length, 0);
const findings = prs.reduce((n, p) => n + p.rounds.reduce((m, o) => m + (o.findings ?? 0), 0), 0);
// A blocked first round is a stop, not a verdict on the code: it isn't counted either way.
const judged = prs.filter((p) => p.rounds[0].outcome !== "review_blocked");
const firstPass = judged.filter((p) => p.rounds[0].outcome === "review_passed").length;
/** @type {Record<string, number>} */
const kinds = {};
for (const p of prs) for (const [k, n] of Object.entries(p.kinds)) kinds[k] = (kinds[k] ?? 0) + n;

const summary = {
  from: args.from, to: args.to, repos: args.repos,
  prs: prs.length, reviews, reviewsPerPr: prs.length ? Math.round((100 * reviews) / prs.length) / 100 : 0,
  passedFirstReview: `${firstPass} of ${judged.length}`, findings,
  ...(args.kinds ? { findingsByKind: kinds } : {}),
};
if (args.json) {
  console.log(JSON.stringify({ summary, prs }, null, 2));
} else {
  for (const p of prs) {
    const seq = p.rounds.map((o) => (o.outcome === "review_passed" ? "pass" : o.outcome === "review_blocked" ? "block" : `${o.findings ?? "?"}f`)).join(" → ");
    console.log(`${p.repo.split("/")[1]}#${p.pr} [${p.state.toLowerCase()}] ${p.rounds.length} rounds: ${seq}  ${p.title.slice(0, 60)}`);
  }
  console.log(`\n${summary.prs} PRs, ${reviews} reviews (${summary.reviewsPerPr} per PR), passed first review ${summary.passedFirstReview}, ${findings} findings`);
  if (args.kinds) console.log(`findings by kind: ${Object.entries(kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ")}`);
}
