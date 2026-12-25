#!/usr/bin/env node
// review-loop's round decision (#591), by code: from a PR's reviews and review comments, which
// round this is, the SHA the earlier rounds reviewed up to (this round's diff base), and the
// threads those rounds opened. Two Forms trial rounds skipped the step and reviewed a later
// round as the first; this makes it one command whose output the outcome step checks
// (agent-outcomes' post-outcome.sh refuses a verdict that doesn't settle every thread here).
//
// Pure: it reads JSON files and decides. earlier-rounds.sh fetches them with `gh`; without `gh`,
// save the GitHub MCP server's get_reviews and every get_review_comments page instead (its
// threads don't say which review opened them, so a thread is tied to the review submitted by the
// same account at the time its first comment was posted).
//
// Usage: node earlier-rounds.mjs --pr <n> --head <sha> --reviews <file> --comments <file> [--out <file>]
// Prints one line (round, base, thread count); writes the threads to --out (default
// /tmp/review-rounds.json), to be read only once the round's own findings are formed.
import { readFileSync, writeFileSync } from "node:fs";

export const MARKER = /^review-loop @ ([0-9a-f]{7,40})\b/;
export const DEFAULT_OUT = "/tmp/review-rounds.json";

/** @typedef {{ id: number | string, sha: string, login: string, submittedAt: string }} Round */
/** @typedef {{ author: string, body: string }} Reply */
/** @typedef {{ id: string, review_sha: string, path: string, line: number | null, body: string, replies: Reply[] }} Thread */
/** @typedef {{ pr: number, head: string, round: "first" | "later", base: string | null, reviews: { id: string, sha: string, submitted_at: string }[], threads: Thread[] }} Rounds */

/** Pages (arrays of arrays) or one array, as one flat list. @param {unknown} v @returns {any[]} */
const flat = (v) => (Array.isArray(v) ? v.flatMap((x) => (Array.isArray(x) ? x : [x])) : []);

/** @param {any} r */
const login = (r) => r?.user?.login ?? r?.author?.login ?? "";
/** @param {any} r */
const when = (r) => r?.submitted_at ?? r?.submittedAt ?? r?.created_at ?? r?.createdAt ?? "";

/**
 * The earlier review-loop reviews, oldest first.
 * @param {unknown} reviews @returns {Round[]}
 */
export function earlierRounds(reviews) {
  return flat(reviews)
    .map((r) => ({ r, m: MARKER.exec(String(r?.body ?? "").trimStart()) }))
    .filter(({ m }) => m)
    .map(({ r, m }) => ({ id: r.id, sha: /** @type {RegExpExecArray} */ (m)[1], login: login(r), submittedAt: when(r) }))
    .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
}

/**
 * Threads from REST review comments (gh api …/pulls/<n>/comments): each root comment (no
 * in_reply_to_id) of a review-loop review, with its replies.
 * @param {any[]} comments @param {Round[]} rounds @returns {Thread[]}
 */
function restThreads(comments, rounds) {
  const byReview = new Map(rounds.map((r) => [String(r.id), r]));
  return comments
    .filter((c) => !c.in_reply_to_id && byReview.has(String(c.pull_request_review_id)))
    .map((c) => ({
      id: String(c.id),
      review_sha: /** @type {Round} */ (byReview.get(String(c.pull_request_review_id))).sha,
      path: c.path,
      line: c.line ?? c.original_line ?? null,
      body: c.body,
      replies: comments.filter((r) => r.in_reply_to_id === c.id).map((r) => ({ author: login(r), body: r.body })),
    }));
}

/** How long before its review's submission a thread's first comment may be posted (a pending review's comments come first). */
const PENDING_WINDOW_MS = 30 * 60 * 1000;

/**
 * Threads from the GitHub MCP server (get_review_comments pages: { reviewThreads: [...] }), tied
 * to the review-loop review the same account submitted at, or just after, the first comment.
 * @param {any[]} threads @param {Round[]} rounds @returns {Thread[]}
 */
function mcpThreads(threads, rounds) {
  /** @type {Thread[]} */
  const out = [];
  for (const t of threads) {
    const [first, ...rest] = t?.comments?.nodes ?? t?.comments ?? [];
    if (!first) continue;
    const at = Date.parse(when(first));
    const review = rounds
      .filter((r) => r.login === login(first))
      .map((r) => ({ r, gap: Date.parse(r.submittedAt) - at }))
      .filter(({ gap }) => gap >= -5000 && gap <= PENDING_WINDOW_MS)
      .sort((a, b) => a.gap - b.gap)[0]?.r;
    if (!review) continue;
    out.push({
      id: String(t.id),
      review_sha: review.sha,
      path: first.path,
      line: first.line ?? first.originalLine ?? first.original_line ?? null,
      body: first.body,
      replies: rest.map((r) => ({ author: login(r), body: r.body })),
    });
  }
  return out;
}

/**
 * @param {{ pr: number, head: string, reviews: unknown, comments: unknown }} input
 * @returns {Rounds}
 */
export function decide({ pr, head, reviews, comments }) {
  const rounds = earlierRounds(reviews);
  const items = flat(comments);
  const mcp = items.some((x) => x && typeof x === "object" && "reviewThreads" in x);
  const threads = mcp ? mcpThreads(items.flatMap((p) => p.reviewThreads ?? []), rounds) : restThreads(items, rounds);
  const latest = rounds[rounds.length - 1];
  return {
    pr,
    head,
    round: latest ? "later" : "first",
    base: latest ? latest.sha : null,
    reviews: rounds.map((r) => ({ id: String(r.id), sha: r.sha, submitted_at: r.submittedAt })),
    threads,
  };
}

/** @param {Rounds} r @param {string} out */
export const summary = (r, out) =>
  r.round === "first"
    ? `round: first; base: none (review the whole PR); earlier review-loop threads: 0`
    : `round: later; base: ${r.base} (review only \`git diff ${r.base} ${r.head}\`); earlier review-loop threads: ${r.threads.length}, in ${out} (read them only once your findings are formed)`;

if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const opt = (/** @type {string} */ n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const pr = Number(opt("--pr")), head = opt("--head") ?? "", reviewsFile = opt("--reviews"), commentsFile = opt("--comments");
  const out = opt("--out") ?? DEFAULT_OUT;
  if (!pr || !head || !reviewsFile || !commentsFile) {
    console.error("usage: node earlier-rounds.mjs --pr <n> --head <sha> --reviews <file> --comments <file> [--out <file>]");
    process.exit(2);
  }
  const r = decide({ pr, head, reviews: JSON.parse(readFileSync(reviewsFile, "utf8")), comments: JSON.parse(readFileSync(commentsFile, "utf8")) });
  writeFileSync(out, JSON.stringify(r, null, 2) + "\n");
  console.log(summary(r, out));
}
