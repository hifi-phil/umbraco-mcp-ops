#!/usr/bin/env node
// Review sizing spike (README.md): before review-loop fans out its reviewers, can Jev tell
// whether round 1 will find anything, and which kinds of problem it will find? Labels come from
// each PR's round-1 review-loop outcome; predictors are PR-level Jev questions, the per-hunk
// DEFECT question, and size baselines. Re-runnable: GitHub reads and Jev answers are cached.
// Usage: node spike.mjs [--limit N]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ask, auc, bulletsUnder, clip, diff, gh, parseHunks, pool, save, ROOT } from "../lib.mjs";
import { DEFECT } from "../../jev-triage/defect-questions.mjs";
import { KINDS, isInstructions, kindRequest } from "../../../plugins/mcp-issue-loop/evals/review/jev.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const REPOS = ["hifi-phil/umbraco-mcp-ops", "hifi-phil/Ops-Test-Umbraco-Forms-MCP-Dev"];
const FROM = "2026-10-21";
const TO = "2026-12-27";
const MARKER = "<!-- agent-outcome:review-loop -->";
const OUR_REVIEW = /^(review-loop @ |Review of head )/;
const HUNK_CAP = 30; // DEFECT is asked for at most this many hunks per PR (the largest ones)
const DIFF_CHARS = 60_000; // ≈ 20k tokens of hunks in the PR-level state
const limit = Number(process.argv[process.argv.indexOf("--limit") + 1]) || Infinity;

// Categories scored for reviewer selection: the review evals' kinds minus "wording".
const CATS = ["bug", "security", "test_gap", "agent_instructions", "stale_text"];

const PR_QUESTIONS = {
  needs_change: {
    type: "noul",
    instructions:
      "`diff` is a pull request's change (`files` lists every file it touches) and `issue.requirements` is what it was asked to do. A careful reviewer reading this change would ask for at least one change before merging: a bug, a missed requirement, a test that doesn't check the change, stale text the change made wrong, or an instruction an AI agent could misread.",
    criteria: {
      true: "A careful reviewer would ask for at least one change.",
      false: "A careful reviewer would approve it as it is.",
    },
  },
  needs_change_risk: {
    type: "noul",
    instructions:
      "`diff` (files in `files`) is a pull request written by an AI agent to meet `issue.requirements`. The change is large, subtle or spread out enough that it probably contains at least one mistake or gap: logic with many cases, error handling, concurrency, permissions, tests, or instructions for other agents that must stay consistent with each other.",
  },
  review_depth: {
    type: "score",
    instructions:
      "How much review does the change in `diff` (files in `files`, asked for in `issue.requirements`) need before it can be merged safely?",
    criteria: [
      "None: a mechanical change such as a version bump, a typo fix or a rename, with nothing that can be wrong.",
      "A glance: a small, self-contained change whose correctness is obvious from the diff.",
      "One careful reviewer: real logic or instructions change, but in one place and with a clear intent.",
      "Several specialist reviewers: logic, tests, error handling and agent instructions change together, or the change touches permissions, secrets or what an agent may do.",
    ],
  },
  ...Object.fromEntries(
    CATS.map((c) => [
      `cat_${c}`,
      {
        type: "noul",
        instructions: `\`diff\` is a pull request's change (\`files\` lists every file it touches). A careful reviewer would find this kind of problem in it: ${KINDS[/** @type {keyof typeof KINDS} */ (c)]}`,
      },
    ]),
  ),
};

/** Every page of a GitHub list, cached through `gh`. @param {string} path @returns {any[]} */
const ghList = (path) => gh(path, ["--paginate", "--slurp"]).flat();

/** @param {string} repo */
function metrics(repo) {
  const file = join(here, "data", `metrics-${repo.split("/")[1]}.json`);
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    const out = execFileSync("node", [join(ROOT, "scripts/review-metrics/metrics.mjs"), "--from", FROM, "--to", TO, "--repo", repo, "--json"], {
      encoding: "utf8",
      maxBuffer: 1 << 28,
    });
    save(dirname(file), `metrics-${repo.split("/")[1]}.json`, out);
  }
  return JSON.parse(readFileSync(file, "utf8")).prs;
}

/** The head round 1 reviewed: the outcome JSON, a SHA in the comment, or the round-1 review. */
function round1Head(/** @type {string} */ repo, /** @type {number} */ n, /** @type {any} */ outcome, /** @type {any[]} */ reviews) {
  if (outcome.rounds?.head) return { head: outcome.rounds.head, from: "outcome" };
  const comment = ghList(`repos/${repo}/issues/${n}/comments?per_page=100`).find((c) => c.body?.includes(MARKER));
  const text = comment?.body ?? "";
  const full = /\b[0-9a-f]{40}\b/.exec(text)?.[0];
  if (full) return { head: full, from: "comment", text };
  const short = /`([0-9a-f]{7,12})`/.exec(text)?.[1];
  if (short) {
    try {
      return { head: gh(`repos/${repo}/commits/${short}`).sha, from: "comment-short", text };
    } catch {}
  }
  const r = reviews.find((r) => OUR_REVIEW.test(r.body ?? ""));
  return { head: r?.commit_id, from: "review", text };
}

/** @param {any} m one PR from metrics.mjs */
async function collect(m) {
  const { repo, pr: n } = m;
  const outcome = m.rounds[0];
  if (outcome.outcome === "review_blocked") return null;
  const pr = gh(`repos/${repo}/pulls/${n}`);
  const reviews = ghList(`repos/${repo}/pulls/${n}/reviews?per_page=100`);
  const { head, from: headFrom, text } = round1Head(repo, n, outcome, reviews);
  if (!head) return { repo, number: n, skipped: "no round-1 head" };
  const comment = text ?? ghList(`repos/${repo}/issues/${n}/comments?per_page=100`).find((c) => c.body?.includes(MARKER))?.body ?? "";
  const reviewersRan = [...new Set((comment.match(/\b(code-reviewer|security-reviewer|silent-failure-hunter|pr-test-analyzer|comment-analyzer|type-design-analyzer|code-simplifier)\b/g) ?? []))];
  let base;
  try {
    base = gh(`repos/${repo}/compare/${pr.base.ref}...${head}`).merge_base_commit.sha;
  } catch {
    return { repo, number: n, skipped: "compare failed" };
  }
  const raw = diff(repo, base, head);
  const hunks = parseHunks(raw, 3000);
  const added = (raw.match(/^\+(?!\+\+)/gm) ?? []).length;
  const removed = (raw.match(/^-(?!--)/gm) ?? []).length;
  /** @type {Record<string, { add: number, del: number }>} */
  const files = {};
  for (const sec of raw.split(/^diff --git /m).slice(1)) {
    const f = sec.match(/^\+\+\+ b\/(.+)$/m)?.[1] ?? sec.match(/^--- a\/(.+)$/m)?.[1] ?? "?";
    files[f] = { add: (sec.match(/^\+(?!\+\+)/gm) ?? []).length, del: (sec.match(/^-(?!--)/gm) ?? []).length };
  }
  const lines = Object.values(files).reduce((s, f) => s + f.add + f.del, 0);
  const mdLines = Object.entries(files).filter(([f]) => /\.(md|txt)$/.test(f)).reduce((s, [, f]) => s + f.add + f.del, 0);

  const issueNo = /\b(?:closes|fixes|resolves)\s+#(\d+)/i.exec(pr.body ?? "")?.[1];
  let issue = { number: null, title: "", requirements: "" };
  if (issueNo) {
    try {
      const i = gh(`repos/${repo}/issues/${issueNo}`);
      const reqs = bulletsUnder(i.body ?? "", /requirement/i);
      issue = { number: Number(issueNo), title: i.title, requirements: clip(reqs.length ? reqs.map((r) => `- ${r}`).join("\n") : (i.body ?? ""), 6000) };
    } catch {}
  }

  // Round-1 findings: top-level inline comments of the reviews of that head. Older review
  // bodies don't start with OUR_REVIEW, so the head, not the body, picks the review.
  const ours = new Set(reviews.filter((r) => r.commit_id === head || (OUR_REVIEW.test(r.body ?? "") && r.body.includes(head.slice(0, 7)))).map((r) => r.id));
  const findings = ghList(`repos/${repo}/pulls/${n}/comments?per_page=100`)
    .filter((c) => ours.has(c.pull_request_review_id) && !c.in_reply_to_id)
    .map((c) => `\`${c.path}:${c.line ?? c.original_line ?? ""}\` ${c.body}`);

  return {
    repo, number: n, title: pr.title, label: outcome.outcome === "review_findings" ? 1 : 0, findingsCount: outcome.findings ?? 0,
    head, headFrom, base, reviewersRan, issue, files, hunks, findings,
    features: { lines, files: Object.keys(files).length, hunks: hunks.length, mdShare: lines ? mdLines / lines : 0 },
  };
}

/** The PR-level state: title, requirements, file list, clipped hunks. @param {any} p */
function prState(p, chars = DIFF_CHARS) {
  let budget = chars;
  const parts = [];
  for (const h of p.hunks) {
    const s = `### ${h.file}\n${h.diff}`;
    if (s.length > budget) {
      parts.push(`[... ${p.hunks.length - parts.length} more hunks not shown]`);
      break;
    }
    parts.push(s);
    budget -= s.length;
  }
  return {
    pr: { title: p.title },
    issue: { title: p.issue.title, requirements: p.issue.requirements },
    files: Object.entries(p.files).map(([f, c]) => `${f} (+${c.add} -${c.del})`).join("\n"),
    diff: parts.join("\n\n"),
  };
}

/** @param {any} p */
async function score(p) {
  let tokens = 0;
  // PR-level questions; shrink the diff if Jev refuses the length.
  let pr;
  for (const chars of [DIFF_CHARS, 40_000, 20_000]) {
    try {
      pr = await ask(prState(p, chars), PR_QUESTIONS);
      break;
    } catch (e) {
      if (!/\b4\d\d\b/.test(String(e))) throw e;
    }
  }
  if (!pr) throw new Error(`${p.repo}#${p.number}: PR-level request refused at every size`);
  tokens += pr.tokens;
  const a = pr.answers;
  // Per-hunk DEFECT (defect_likely only), largest hunks first, capped.
  const big = [...p.hunks].sort((x, y) => y.count - x.count).slice(0, HUNK_CAP);
  const hunkAnswers = await pool(big, 4, async (h) => {
    const r = await ask({ pr: { title: p.title, body: "" }, hunk: { file: h.file, diff: h.diff } }, { defect_likely: DEFECT.defect_likely });
    tokens += r.tokens;
    return Number(r.answers.defect_likely?.noul ?? 0);
  });
  // Round-1 finding categories (the review evals' Choice).
  const kinds = await pool(p.findings, 4, async (/** @type {string} */ t) => {
    const req = kindRequest(t);
    const r = await ask(req.state, req.questions);
    return r.answers.kind.choice;
  });
  return {
    scores: {
      needs_change: Number(a.needs_change.noul),
      needs_change_risk: Number(a.needs_change_risk.noul),
      review_depth: Number(a.review_depth.score),
      max_defect: hunkAnswers.length ? Math.max(...hunkAnswers) : 0,
      ...Object.fromEntries(CATS.map((c) => [`cat_${c}`, Number(a[`cat_${c}`].noul)])),
    },
    hunksAsked: big.length,
    kinds,
    tokens,
    prTokens: pr.tokens,
  };
}

// ---------- run ----------
const all = REPOS.flatMap(metrics).slice(0, limit);
const collected = (await pool(all, 4, collect)).filter(Boolean);
const skipped = collected.filter((p) => p.skipped);
const prs = collected.filter((p) => !p.skipped);
const scored = await pool(prs, 4, async (p) => ({ ...p, ...(await score(p)) }));

/** Rank of each value in `xs`, 0..1. @param {number[]} xs */
const ranks = (xs) => xs.map((x) => xs.filter((y) => y < x).length / Math.max(1, xs.length - 1));
{
  const d = ranks(scored.map((p) => p.scores.review_depth));
  const l = ranks(scored.map((p) => p.features.lines));
  scored.forEach((p, i) => (p.combo = (d[i] + l[i]) / 2));
  scored.forEach((p) => (p.touchesInstructions = Object.keys(p.files).some(isInstructions)));
}

/** Deterministic half: A or B. @param {any} p */
const half = (p) => (createHash("sha256").update(`${p.repo}#${p.number}`).digest()[0] % 2 ? "B" : "A");

const PREDICTORS = {
  lines: (/** @type {any} */ p) => p.features.lines,
  files: (/** @type {any} */ p) => p.features.files,
  hunks: (/** @type {any} */ p) => p.features.hunks,
  mdShare: (/** @type {any} */ p) => p.features.mdShare,
  repo_is_ops: (/** @type {any} */ p) => (p.repo.endsWith("umbraco-mcp-ops") ? 1 : 0),
  max_defect: (/** @type {any} */ p) => p.scores.max_defect,
  needs_change: (/** @type {any} */ p) => p.scores.needs_change,
  needs_change_risk: (/** @type {any} */ p) => p.scores.needs_change_risk,
  review_depth: (/** @type {any} */ p) => p.scores.review_depth,
  // Unsupervised combination: the mean of review_depth's and lines' rank among all PRs.
  depth_plus_lines: (/** @type {any} */ p) => p.combo,
  // Rule + score: a PR touching agent instructions (skills, agents, CLAUDE.md) always gets the
  // full review; the rest are ranked by the score.
  depth_or_skill: (/** @type {any} */ p) => (p.touchesInstructions ? 10 : p.scores.review_depth),
  lines_or_skill: (/** @type {any} */ p) => (p.touchesInstructions ? 1e9 : p.features.lines),
};

/** AUC of a predictor over a set. @param {any[]} set @param {(p: any) => number} f */
const aucOf = (set, f) => auc(set.filter((p) => p.label).map(f), set.filter((p) => !p.label).map(f));
const r3 = (/** @type {number} */ x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);

/**
 * Pick on `tune` the highest threshold that keeps `target` recall of finding-PRs; apply it on
 * `test`. PRs below it would skip the full fan-out.
 * @param {any[]} tune @param {any[]} test @param {(p: any) => number} f @param {number} target
 */
function gate(tune, test, f, target) {
  const pos = tune.filter((p) => p.label).map(f).sort((a, b) => b - a);
  const t = pos[Math.max(0, Math.ceil(target * pos.length) - 1)] ?? -Infinity;
  const tp = test.filter((p) => p.label);
  return {
    t: r3(t),
    recall: r3(tp.filter((p) => f(p) >= t).length / (tp.length || 1)),
    skip: r3(test.filter((p) => f(p) < t).length / (test.length || 1)),
    skippedFindingPrs: tp.filter((p) => f(p) < t).length,
  };
}

/** Best possible skip share on a set at a recall target (threshold chosen on the same set). */
const oracle = (/** @type {any[]} */ set, /** @type {(p: any) => number} */ f, /** @type {number} */ target) => gate(set, set, f, target).skip;

const byRepo = Object.fromEntries(REPOS.map((r) => [r, scored.filter((p) => p.repo === r)]));
const A = scored.filter((p) => half(p) === "A");
const B = scored.filter((p) => half(p) === "B");
const summary = {
  prs: scored.length,
  positives: scored.filter((p) => p.label).length,
  byRepo: Object.fromEntries(Object.entries(byRepo).map(([r, s]) => [r, { prs: s.length, positives: s.filter((p) => p.label).length }])),
  skipped: skipped.map((s) => `${s.repo}#${s.number}: ${s.skipped}`),
  halves: { A: A.length, B: B.length },
  predictors: Object.fromEntries(
    Object.entries(PREDICTORS).map(([k, f]) => [
      k,
      {
        auc: r3(aucOf(scored, f)),
        ...Object.fromEntries(REPOS.map((r) => [`auc_${r.split("/")[1]}`, r3(aucOf(byRepo[r], f))])),
        oracleSkip90: r3(oracle(scored, f, 0.9)),
        oracleSkip95: r3(oracle(scored, f, 0.95)),
        AtoB90: gate(A, B, f, 0.9),
        BtoA90: gate(B, A, f, 0.9),
        AtoB95: gate(A, B, f, 0.95),
        BtoA95: gate(B, A, f, 0.95),
      },
    ]),
  ),
  tokens: {
    meanPerPr: Math.round(scored.reduce((s, p) => s + p.tokens, 0) / scored.length),
    meanPrLevel: Math.round(scored.reduce((s, p) => s + p.prTokens, 0) / scored.length),
    hunksCapped: scored.filter((p) => p.hunks.length > HUNK_CAP).length,
  },
};

// Categories: PRs whose round-1 findings were classified (finding-PRs with no inline comment are
// left out, since their categories are unknown).
const known = scored.filter((p) => !p.label || p.kinds.length);
summary.categories = {
  prs: known.length,
  findingPrsWithoutInline: scored.filter((p) => p.label && !p.kinds.length).length,
  kindCounts: scored.flatMap((p) => p.kinds).reduce((m, k) => ({ ...m, [k]: (m[k] ?? 0) + 1 }), /** @type {Record<string, number>} */ ({})),
  perCategory: Object.fromEntries(
    CATS.map((c) => {
      const has = (/** @type {any} */ p) => p.kinds.includes(c);
      const f = (/** @type {any} */ p) => p.scores[`cat_${c}`];
      const pos = known.filter(has);
      const neg = known.filter((p) => !has(p));
      const findingOnly = known.filter((p) => p.label);
      /** @param {(p: any) => number} g */
      const both = (g) => [r3(auc(pos.map(g), neg.map(g))), r3(auc(findingOnly.filter(has).map(g), findingOnly.filter((p) => !has(p)).map(g)))];
      const [aucAll, aucFind] = both(f);
      return [c, {
        prsWith: pos.length,
        auc: aucAll,
        aucAmongFindingPrs: aucFind,
        // Baselines: does size, or how much of the change is text, already say it?
        baseline_lines: both((p) => p.features.lines),
        baseline_mdShare: both((p) => p.features.mdShare),
        baseline_codeShare: both((p) => 1 - p.features.mdShare),
        baseline_review_depth: both((p) => p.scores.review_depth),
      }];
    }),
  ),
};

// Paired bootstrap: 95% interval of each predictor's AUC minus the lines baseline's.
{
  let seed = 1;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const draws = Array.from({ length: 1000 }, () => Array.from(scored, () => scored[Math.floor(rnd() * scored.length)]));
  for (const [k, f] of Object.entries(PREDICTORS)) {
    const d = draws.map((s) => aucOf(s, f) - aucOf(s, PREDICTORS.lines)).sort((a, b) => a - b);
    summary.predictors[k].vsLines95 = [r3(d[25]), r3(d[974])];
  }
}

const results = scored.map((p) => ({
  repo: p.repo, number: p.number, title: p.title, half: half(p), label: p.label, findings: p.findingsCount,
  head: p.head, headFrom: p.headFrom, base: p.base, issue: p.issue.number, reviewersRan: p.reviewersRan,
  features: { ...p.features, touchesInstructions: p.touchesInstructions }, scores: Object.fromEntries(Object.entries(p.scores).map(([k, v]) => [k, r3(v)])),
  kinds: p.kinds, hunksAsked: p.hunksAsked, tokens: p.tokens,
}));
save(here, "results.json", { generated: new Date().toISOString().slice(0, 10), summary, prs: results });
console.log(JSON.stringify(summary, null, 2));
