#!/usr/bin/env node
// The shadow rule on real PRs outside the eval suite (Phase 4): for merged loop PRs in this repo,
// asks DEFECT about every hunk of the PR at each head review-loop reviewed, and scores it against
// that round's findings (its inline comments): a finding is caught when an escalated hunk at the
// reviewed head covers its line. Jev's answers are cached per head under .eval-cache/jev-live/.
// Usage: node scripts/jev-triage/live.mjs [--last 20] [PR numbers...]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { ask, parseHunks, pool } from "./triage.mjs";
import { DEFECT, ESCALATE_AT } from "./defect-questions.mjs";

const REPO = "hifi-phil/umbraco-mcp-ops";
const CACHE = ".eval-cache/jev-live";
const EVALS = "plugins/mcp-issue-loop/evals/review";
const argv = process.argv.slice(2);
const last = Number(argv.includes("--last") ? argv[argv.indexOf("--last") + 1] : 20);

if (!process.env.TYPESAFE_API_KEY && existsSync(".env")) process.loadEnvFile(".env");
if (!process.env.TYPESAFE_API_KEY) {
  console.error("TYPESAFE_API_KEY isn't set: put it in the repo's .env");
  process.exit(2);
}

/** @param {string[]} args */
const gh = (args) => JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 1 << 28 }));
/** @param {string[]} args */
const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });

// PRs already in the eval suite (mined.json names end -pr<N>; cases.json carries `pr`).
const inSuite = new Set([
  ...JSON.parse(readFileSync(`${EVALS}/mined.json`, "utf8"))
    .filter((/** @type {{ repo: string }} */ c) => c.repo === REPO)
    .map((/** @type {{ name: string }} */ c) => Number(/-pr(\d+)/.exec(c.name)?.[1])),
  ...JSON.parse(readFileSync(`${EVALS}/cases.json`, "utf8")).map((/** @type {{ pr: number }} */ c) => c.pr),
]);

const named = argv.filter((a, i) => /^\d+$/.test(a) && argv[i - 1] !== "--last").map(Number);
/** @type {{ number: number, title: string }[]} */
const prs = named.length
  ? named.map((n) => ({ number: n, title: gh(["pr", "view", String(n), "-R", REPO, "--json", "title"]).title }))
  : gh(["pr", "list", "-R", REPO, "--state", "merged", "--base", "dev", "--limit", "100", "--json", "number,title,headRefName"])
      .filter((/** @type {{ number: number, headRefName: string }} */ p) => p.headRefName.startsWith("claude/") && !inSuite.has(p.number))
      .slice(0, last);

/** The heads review-loop reviewed and each one's findings: top-level inline comments on that head. @param {number} n */
function rounds(n) {
  /** @type {{ body: string }[]} */
  const reviews = gh(["api", "--paginate", "--slurp", `repos/${REPO}/pulls/${n}/reviews`]).flat();
  const heads = [...new Set(reviews.map((r) => /^review-loop @ ([0-9a-f]{40})/.exec(r.body ?? "")?.[1]).filter(Boolean))];
  /** @type {{ in_reply_to_id?: number, original_commit_id: string, path: string, original_line?: number, original_start_line?: number, body: string }[]} */
  const comments = gh(["api", "--paginate", "--slurp", `repos/${REPO}/pulls/${n}/comments`]).flat();
  return heads.map((head) => ({
    head: /** @type {string} */ (head),
    findings: comments
      .filter((c) => !c.in_reply_to_id && c.original_commit_id === head)
      .map((c) => ({ file: c.path, line: c.original_line ?? c.original_start_line ?? 0, text: c.body.split("\n")[0].slice(0, 100) })),
  }));
}

/** Jev's DEFECT answers for each hunk of the PR at `head`, from cache or asked now. @param {number} n @param {string} head @param {string} title */
async function answers(n, head, title) {
  const out = `${CACHE}/${head}.json`;
  if (existsSync(out)) return JSON.parse(readFileSync(out, "utf8"));
  try {
    execFileSync("git", ["cat-file", "-e", `${head}^{commit}`], { stdio: "ignore" });
  } catch {
    git(["fetch", "-q", "origin", head]);
  }
  const base = git(["merge-base", "origin/dev", head]).trim();
  const diff = git(["diff", "--no-renames", base, head, "--", ".", ":(exclude)package-lock.json"]);
  let tokens = 0;
  const hunks = await pool(parseHunks(diff), 6, async (h) => {
    const r = await ask({ pr: { title, body: "" }, hunk: { file: h.file, diff: h.diff } }, DEFECT);
    tokens += r.tokens;
    return { hunk: h.id, file: h.file, start: h.start, count: h.count, defect: Number(r.answers.defect_likely?.noul ?? 0) };
  });
  const saved = { pr: n, head, base, tokens, hunks };
  writeFileSync(out, JSON.stringify(saved));
  return saved;
}

const TEXT = /\.(md|txt)$/;
/** Per kind of file (code, or text: skills and docs): findings located and caught, hunks and escalated ones. */
const by = { code: { found: 0, caught: 0, hunks: 0, escalated: 0 }, text: { found: 0, caught: 0, hunks: 0, escalated: 0 } };
/** @param {string} file */
const kind = (file) => (TEXT.test(file) ? by.text : by.code);

mkdirSync(CACHE, { recursive: true });
let found = 0, caught = 0, unlocated = 0, hunksAll = 0, escalatedAll = 0, tokens = 0;
/** @type {string[]} */
const rows = [];
/** @type {string[]} */
const missed = [];
for (const pr of prs) {
  const rs = rounds(pr.number);
  if (!rs.length) continue;
  let prFound = 0, prCaught = 0, prHunks = 0, prEscalated = 0;
  for (const r of rs) {
    const a = await answers(pr.number, r.head, pr.title);
    tokens += a.tokens;
    const escalated = a.hunks.filter((/** @type {{ defect: number }} */ h) => h.defect >= ESCALATE_AT);
    prHunks += a.hunks.length;
    prEscalated += escalated.length;
    for (const h of a.hunks) {
      kind(h.file).hunks++;
      if (h.defect >= ESCALATE_AT) kind(h.file).escalated++;
    }
    for (const f of r.findings) {
      /** @param {{ file: string, start: number, count: number }} h */
      const covers = (h) => h.file === f.file && f.line >= h.start && f.line < h.start + Math.max(h.count, 1);
      if (!a.hunks.some(covers)) {
        unlocated++;
        continue;
      }
      prFound++;
      kind(f.file).found++;
      if (escalated.some(covers)) {
        prCaught++;
        kind(f.file).caught++;
      }
      else missed.push(`#${pr.number} ${f.file}:${f.line} (defect ${Math.max(...a.hunks.filter(covers).map((/** @type {{ defect: number }} */ h) => h.defect)).toFixed(2)}): ${f.text}`);
    }
  }
  found += prFound;
  caught += prCaught;
  hunksAll += prHunks;
  escalatedAll += prEscalated;
  rows.push(`#${pr.number} ${rs.length} round(s): ${prCaught}/${prFound} findings caught, ${prEscalated}/${prHunks} hunks escalated  ${pr.title.slice(0, 60)}`);
}

const pct = (/** @type {number} */ a, /** @type {number} */ b) => (b ? `${Math.round((100 * a) / b)}%` : "-");
console.log(rows.join("\n"));
console.log(`\n${rows.length} PRs. recall: ${caught} of ${found} findings in an escalated hunk (${pct(caught, found)}); ${unlocated} findings not on a hunk of the diff`);
console.log(`escalated: ${escalatedAll} of ${hunksAll} hunks (${pct(escalatedAll, hunksAll)}), rule defect_likely >= ${ESCALATE_AT}; ${tokens} input tokens`);
for (const [k, v] of Object.entries(by)) console.log(`${k}: ${v.caught} of ${v.found} findings caught (${pct(v.caught, v.found)}), ${v.escalated} of ${v.hunks} hunks escalated (${pct(v.escalated, v.hunks)})`);
if (missed.length) console.log(`missed:\n  ${missed.join("\n  ")}`);
