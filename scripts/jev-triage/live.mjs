#!/usr/bin/env node
// The shadow rule on real PRs outside the eval suite (Phase 4): for merged loop PRs, asks DEFECT
// about every hunk of the PR at each head review-loop reviewed, and scores it against that
// round's findings (its inline comments): a finding is caught when a hunk the rule sends to the
// full review covers its line. With --repo, another public repo, from its clone in
// .eval-cache/mine/; where review-loop never ran, the findings are the files an `mcp-review`
// comment names (fixed, not optional), at the head it reviewed, and a finding with no line is
// caught when any full-review hunk is in its file: a looser measure. Scores three rules: defect only (Phase 4), and the Phase 5
// routing with text told apart by file extension or by Jev. Answers are cached per head under
// .eval-cache/jev-live/.
// With --in-file, also asks IN_FILE about each text hunk with the whole file, and scores text
// hunks going to the full review only when it or defect_likely flags them.
// With --tests, also asks TESTS about each test hunk with the PR's code hunks beside it, and scores
// test hunks going to the full review when it or defect_likely flags them.
// Usage: node scripts/jev-triage/live.mjs [--repo owner/name] [--last 20] [--in-file] [--tests] [PR numbers...]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { TEST as TEST_FILE, ask, parseHunks, pool } from "./triage.mjs";
import { createHash } from "node:crypto";
import { DEFECT, ESCALATE_AT, IN_FILE, TESTS, TEXT, TEXT_AT, route } from "./defect-questions.mjs";

const EVALS = "plugins/mcp-issue-loop/evals/review";
const argv = process.argv.slice(2);
const opt = (/** @type {string} */ name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const last = Number(opt("--last") ?? 20);
const REPO = opt("--repo") ?? "hifi-phil/umbraco-mcp-ops";
const here = REPO === "hifi-phil/umbraco-mcp-ops";
const DIR = here ? "." : `.eval-cache/mine/${REPO.split("/")[1]}`;
const CACHE = here ? ".eval-cache/jev-live" : `.eval-cache/jev-live-${REPO.split("/")[1]}`;

if (!process.env.TYPESAFE_API_KEY && existsSync(".env")) process.loadEnvFile(".env");
if (!process.env.TYPESAFE_API_KEY) {
  console.error("TYPESAFE_API_KEY isn't set: put it in the repo's .env");
  process.exit(2);
}

/** @param {string[]} args */
const gh = (args) => JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 1 << 28 }));
/** @param {string[]} args */
const git = (args) => execFileSync("git", ["-C", DIR, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });

// Diff hunks go to api.typesafe.ai: public repos only.
if (gh(["repo", "view", REPO, "--json", "visibility"]).visibility !== "PUBLIC") {
  console.error(`${REPO} isn't public: not sending its diffs to TypeSafe`);
  process.exit(2);
}
if (!existsSync(DIR)) {
  console.error(`no clone of ${REPO} at ${DIR} (the review evals' mine.mjs makes one)`);
  process.exit(2);
}
if (!here) git(["fetch", "-q", "origin", "dev"]);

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
  : gh(["pr", "list", "-R", REPO, "--state", "merged", "--base", "dev", "--limit", "200", "--json", "number,title,headRefName"])
      .filter((/** @type {{ number: number, headRefName: string }} */ p) => p.headRefName.startsWith("claude/") && !inSuite.has(p.number))
      .slice(0, last);

/** @typedef {{ file: string, line: number, text: string }} Finding */

/** The heads review-loop reviewed and each one's findings: top-level inline comments on that head;
 * with no review-loop round, the mcp-review comments instead. @param {number} n @returns {{ head: string, findings: Finding[] }[]} */
function rounds(n) {
  /** @type {{ body: string }[]} */
  const reviews = gh(["api", "--paginate", "--slurp", `repos/${REPO}/pulls/${n}/reviews`]).flat();
  const heads = [...new Set(reviews.map((r) => /^review-loop @ ([0-9a-f]{40})/.exec(r.body ?? "")?.[1]).filter(Boolean))];
  if (!heads.length) return mcpReviews(n);
  /** @type {{ in_reply_to_id?: number, original_commit_id: string, path: string, original_line?: number, original_start_line?: number, body: string }[]} */
  const comments = gh(["api", "--paginate", "--slurp", `repos/${REPO}/pulls/${n}/comments`]).flat();
  return heads.map((head) => ({
    head: /** @type {string} */ (head),
    findings: comments
      .filter((c) => !c.in_reply_to_id && c.original_commit_id === head)
      .map((c) => ({ file: c.path, line: c.original_line ?? c.original_start_line ?? 0, text: c.body.split("\n")[0].slice(0, 100) })),
  }));
}

const SKIP = /not changed|optional|nits?\b|pre-existing|dropped|notes|security/i;

/** An mcp-review comment's findings, at the head it reviewed: the parent of the commit it says
 * fixed them, else the PR's last commit before the comment. @param {number} n @returns {{ head: string, findings: Finding[] }[]} */
function mcpReviews(n) {
  /** @type {{ body: string, created_at: string }[]} */
  const comments = gh(["api", "--paginate", "--slurp", `repos/${REPO}/issues/${n}/comments`]).flat().filter((/** @type {{ body?: string }} */ c) => /^\W*mcp-review\b/i.test(c.body ?? ""));
  if (!comments.length) return [];
  /** @type {{ sha: string, commit: { committer: { date: string } } }[]} */
  const commits = gh(["api", "--paginate", "--slurp", `repos/${REPO}/pulls/${n}/commits`]).flat();
  return comments.map((c) => {
    const fixed = /fixed in `?([0-9a-f]{7,40})`?/i.exec(c.body)?.[1];
    const fix = fixed && commits.find((k) => k.sha.startsWith(fixed));
    const i = fix ? commits.indexOf(fix) - 1 : commits.filter((k) => k.commit.committer.date <= c.created_at).length - 1;
    /** @type {Finding[]} */
    const findings = [];
    let skip = false;
    for (const line of c.body.split("\n")) {
      if (/^\s*(#|\*\*)/.test(line) && !/^\s*[-*]\s/.test(line)) skip = SKIP.test(line.split(/\*\*|:/).slice(0, 3).join(" "));
      const m = /^\s*(?:[-*]|\d+[.)])\s.*?`([\w./@-]+\.\w+)(?::(\d+))?`/.exec(line);
      if (!skip && m) findings.push({ file: m[1], line: Number(m[2] ?? 0), text: line.trim().slice(0, 100) });
    }
    return { head: commits[i]?.sha ?? "", findings };
  }).filter((r) => r.head);
}

/** @typedef {{ hunk: string, file: string, start: number, count: number, defect: number, text: number, inFile?: number, testsWeak?: number }} Answer */

/** Jev's DEFECT answers for each hunk of the PR at `head`, from cache or asked now. @param {number} n @param {string} head @param {string} title @returns {Promise<{ tokens: number, hunks: Answer[] }>} */
async function answers(n, head, title) {
  const out = `${CACHE}/${head}.json`;
  if (existsSync(out)) {
    const saved = JSON.parse(readFileSync(out, "utf8"));
    if (saved.hunks.every((/** @type {Partial<Answer>} */ h) => h.text !== undefined)) return saved;
  }
  try {
    execFileSync("git", ["-C", DIR, "cat-file", "-e", `${head}^{commit}`], { stdio: "ignore" });
  } catch {
    git(["fetch", "-q", "origin", head, "dev"]);
  }
  const base = git(["merge-base", "origin/dev", head]).trim();
  const diff = git(["diff", "--no-renames", base, head, "--", ".", ":(exclude)package-lock.json"]);
  let tokens = 0;
  const hunks = await pool(parseHunks(diff), 6, async (h) => {
    const r = await ask({ pr: { title, body: "" }, hunk: { file: h.file, diff: h.diff } }, DEFECT);
    tokens += r.tokens;
    const p = (/** @type {string} */ k) => Number(r.answers[k]?.noul ?? 0);
    return { hunk: h.id, file: h.file, start: h.start, count: h.count, defect: p("defect_likely"), text: p("changes_text") };
  });
  const saved = { pr: n, head, base, tokens, hunks };
  writeFileSync(out, JSON.stringify(saved));
  return saved;
}

const inFile = argv.includes("--in-file");
const IN_FILE_AT = [0.3, 0.5];
/** IN_FILE's answer for each text hunk at `head`, by hunk id, cached by file and hunk content. @param {{ base: string, head: string, hunks: Answer[] }} a @param {string} title @returns {Promise<Record<string, number>>} */
async function inFileAnswers(a, title) {
  mkdirSync(`${CACHE}-in-file`, { recursive: true });
  const diff = git(["diff", "--no-renames", a.base, a.head, "--", ".", ":(exclude)package-lock.json"]);
  const byId = new Map(parseHunks(diff).map((h) => [h.id, h]));
  /** @type {Record<string, number>} */
  const out = {};
  await pool(a.hunks.filter((h) => route(h) === "text"), 6, async (h) => {
    const hk = byId.get(h.hunk);
    if (!hk) return;
    let text = "";
    try {
      text = git(["show", `${a.head}:${h.file}`]);
    } catch {
      return;
    }
    text = text.length > 30_000 ? `${text.slice(0, 30_000)}\n[... truncated]` : text;
    const key = createHash("sha256").update(`${h.file}\0${text}\0${hk.diff}`).digest("hex").slice(0, 24);
    const cached = `${CACHE}-in-file/${key}.json`;
    if (existsSync(cached)) {
      out[h.hunk] = JSON.parse(readFileSync(cached, "utf8")).p;
      return;
    }
    const r = await ask({ pr: { title }, file: { path: h.file, text }, hunk: { diff: hk.diff } }, IN_FILE);
    out[h.hunk] = Number(r.answers.stale_elsewhere?.noul ?? 0);
    writeFileSync(cached, JSON.stringify({ p: out[h.hunk], tokens: r.tokens }));
  });
  return out;
}

const tests = argv.includes("--tests");
const TESTS_AT = [0.3, 0.5];
/** TESTS's answer for each test hunk at `head`, by hunk id, cached by content. @param {{ base: string, head: string, hunks: Answer[] }} a @param {string} title @returns {Promise<Record<string, number>>} */
async function testAnswers(a, title) {
  mkdirSync(".eval-cache/jev-live-tests", { recursive: true });
  const all = parseHunks(git(["diff", "--no-renames", a.base, a.head, "--", ".", ":(exclude)package-lock.json"]));
  const byId = new Map(all.map((h) => [h.id, h]));
  let code = all.filter((h) => !TEST_FILE.test(h.file) && !TEXT.test(h.file)).map((h) => `--- ${h.file}\n${h.diff}`).join("\n");
  code = code.length > 24_000 ? `${code.slice(0, 24_000)}\n[... truncated]` : code;
  /** @type {Record<string, number>} */
  const out = {};
  await pool(a.hunks.filter((h) => TEST_FILE.test(h.file) && !TEXT.test(h.file)), 6, async (h) => {
    const hk = byId.get(h.hunk);
    if (!hk) return;
    const key = createHash("sha256").update(`${h.file}\0${hk.diff}\0${code}`).digest("hex").slice(0, 24);
    const cached = `.eval-cache/jev-live-tests/${key}.json`;
    if (existsSync(cached)) {
      out[h.hunk] = JSON.parse(readFileSync(cached, "utf8")).p;
      return;
    }
    const r = await ask({ pr: { title }, hunk: { file: h.file, diff: hk.diff }, code }, TESTS);
    out[h.hunk] = Number(r.answers.tests_weak?.noul ?? 0);
    writeFileSync(cached, JSON.stringify({ p: out[h.hunk], tokens: r.tokens }));
  });
  return out;
}

/** Which hunks each rule sends to the full review. @type {Record<string, (h: Answer) => boolean>} */
const RULES = {
  "defect only": (h) => h.defect >= ESCALATE_AT,
  "text by extension, code by defect (route)": (h) => route(h) !== "light",
  "text by Jev, code by defect": (h) => h.text >= TEXT_AT || h.defect >= ESCALATE_AT,
};
for (const t of inFile ? IN_FILE_AT : []) RULES[`text by extension only when in-file >= ${t} or defect, code by defect`] = (h) => (route(h) === "text" ? (h.inFile ?? 1) >= t || h.defect >= ESCALATE_AT : route(h) !== "light");
if (tests) RULES["route, and every test hunk"] = (h) => route(h) !== "light" || TEST_FILE.test(h.file);
for (const t of tests ? TESTS_AT : []) RULES[`route, and test hunks when tests_weak >= ${t}`] = (h) => route(h) !== "light" || (h.testsWeak ?? 0) >= t;
const score = Object.fromEntries(Object.keys(RULES).map((k) => [k, { caught: 0, full: 0 }]));

mkdirSync(CACHE, { recursive: true });
let found = 0, unlocated = 0, hunksAll = 0, tokens = 0, disagree = 0;
/** @type {string[]} */
const rows = [];
/** @type {string[]} */
const missed = [];
/** @type {string[]} */
const relabelled = [];
for (const pr of prs) {
  const rs = rounds(pr.number);
  if (!rs.length) continue;
  let prFound = 0, prCaught = 0, prHunks = 0, prFull = 0;
  for (const r of rs) {
    const a = await answers(pr.number, r.head, pr.title);
    tokens += a.tokens;
    if (tests) {
      const t = await testAnswers(/** @type {any} */ (a), pr.title);
      for (const h of a.hunks) if (t[h.hunk] !== undefined) h.testsWeak = t[h.hunk];
    }
    if (inFile) {
      const f = await inFileAnswers(/** @type {any} */ (a), pr.title);
      for (const h of a.hunks) if (f[h.hunk] !== undefined) h.inFile = f[h.hunk];
    }
    prHunks += a.hunks.length;
    for (const h of a.hunks) {
      for (const [k, rule] of Object.entries(RULES)) if (rule(h)) score[k].full++;
      if (route(h) !== "light") prFull++;
      if (TEXT.test(h.file) !== h.text >= TEXT_AT) {
        disagree++;
        if (relabelled.length < 12) relabelled.push(`${h.hunk}: Jev says ${h.text >= TEXT_AT ? "text" : "code"} (${h.text.toFixed(2)})`);
      }
    }
    for (const f of r.findings) {
      /** @param {Answer} h */
      const covers = (h) => (h.file === f.file || h.file.endsWith(`/${f.file}`)) && (!f.line || (f.line >= h.start && f.line < h.start + Math.max(h.count, 1)));
      const on = a.hunks.filter(covers);
      if (!on.length) {
        unlocated++;
        continue;
      }
      prFound++;
      for (const [k, rule] of Object.entries(RULES)) if (on.some(rule)) score[k].caught++;
      if (on.some((h) => route(h) !== "light")) prCaught++;
      else missed.push(`#${pr.number} ${f.file}:${f.line} (defect ${Math.max(...on.map((h) => h.defect)).toFixed(2)}, text ${Math.max(...on.map((h) => h.text)).toFixed(2)}${on.some((h) => h.testsWeak !== undefined) ? `, tests weak ${Math.max(...on.map((h) => h.testsWeak ?? 0)).toFixed(2)}` : ""}): ${f.text}`);
    }
  }
  found += prFound;
  hunksAll += prHunks;
  rows.push(`#${pr.number} ${rs.length} round(s): ${prCaught}/${prFound} findings caught, ${prFull}/${prHunks} hunks full review  ${pr.title.slice(0, 60)}`);
}

const pct = (/** @type {number} */ a, /** @type {number} */ b) => (b ? `${Math.round((100 * a) / b)}%` : "-");
console.log(rows.join("\n"));
console.log(`\n${rows.length} PRs, ${found} findings on a hunk (${unlocated} not), ${hunksAll} hunks; ${tokens} input tokens`);
for (const [k, v] of Object.entries(score)) console.log(`${k}: ${v.caught} of ${found} findings caught (${pct(v.caught, found)}), ${hunksAll - v.full} of ${hunksAll} hunks skip the full review (${pct(hunksAll - v.full, hunksAll)})`);
console.log(`Jev and the extension disagree on ${disagree} of ${hunksAll} hunks${relabelled.length ? `, e.g.\n  ${relabelled.join("\n  ")}` : ""}`);
if (missed.length) console.log(`missed by route:\n  ${missed.join("\n  ")}`);
