#!/usr/bin/env node
// review-loop's round decision (#591), by code: from a PR's reviews and review comments, which
// round this is, the SHA the earlier rounds reviewed up to (this round's diff base), and the
// threads those rounds opened. Trial rounds skipped the step and reviewed a later round as the
// first; this makes it one command whose output the outcome step checks (agent-outcomes'
// post-outcome.sh refuses a verdict that doesn't settle every thread here).
//
// Pure: it reads JSON files and decides. earlier-rounds.sh fetches them with `gh`; without `gh`,
// save the GitHub MCP server's get_reviews and every get_review_comments page instead (its
// threads don't say which review opened them, so a thread is tied to the review submitted by the
// same account at the time its first comment was posted).
//
// A finding that can't be an inline thread (a line outside the diff) sits only in the review body,
// so no thread lists it (#611). Each review-loop verdict comment carries `"findings":N` in its
// agent-outcome JSON; with --issue-comments, a round whose verdict counts more findings than it has
// threads gets one `body:<review id>:<i>` id per missing one, in `unthreaded`, and post-outcome.sh
// wants those settled too. The CLI requires `--issue-comments` (without it `unthreaded` would silently be
// empty); `decide()` keeps `issueComments` optional for unit tests.
//
// Usage: node earlier-rounds.mjs --pr <n> --head <sha> --reviews <file> --comments <file>
//          --bot <login> --issue-comments <file> [--out <file>]
// --bot (required): count only `review-loop @` reviews from this account (anyone can write that
// marker on a public repo). A base that isn't an ancestor of --head (checked with git in the
// current directory; a commit the clone lacks is fetched once, then counts as not an ancestor (as after
// a force-push) if the fetch succeeded, and throws on any other fetch failure) is skipped, falling back to an earlier round or the first; only those
// rounds' threads count. Pending reviews (state PENDING, or no state and no submitted_at) are
// skipped; a submitted one without a usable submitted_at throws. A fetch that fails for another reason throws too.
// Prints one line (round, base, thread count, unthreaded count, file); writes the rounds object (pr, head, round,
// base, reviews, threads, unthreaded) to --out (default /tmp/review-rounds.json); read it only once the
// round's own findings are formed. Other malformed input throws instead of reading as a first round.
import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const MARKER = /^review-loop @ ([0-9a-f]{7,40})\b/;
export const DEFAULT_OUT = "/tmp/review-rounds.json";

/** @typedef {{ id: number | string, sha: string, login: string, submittedAt: string }} Round */
/** @typedef {{ author: string, body: string }} Reply */
/** @typedef {{ id: string, review_id: string, review_sha: string | null, path: string, line: number | null, body: string, replies: Reply[] }} Thread */
/** @typedef {{ pr: number, head: string, round: "first" | "later", base: string | null, reviews: { id: string, sha: string, submitted_at: string }[], threads: Thread[], unthreaded: string[] }} Rounds */

/**
 * Pages (arrays of arrays) or one array, as one flat list. Anything else (an error object, a
 * wrapper object, a single MCP page not in an array) throws: reading it as empty would make a
 * later round look like the first.
 * @param {unknown} v @param {string} what @returns {any[]}
 */
const flat = (v, what) => {
  if (!Array.isArray(v)) throw new Error(`${what}: expected an array (or an array of pages), got ${v === null ? "null" : typeof v}`);
  return v.flatMap((x) => {
    if (Array.isArray(x)) return x;
    if (x && typeof x === "object") return [x];
    throw new Error(`${what}: expected objects, found ${x === null ? "null" : typeof x}`);
  });
};

/** @param {any} r */
const login = (r) => r?.user?.login ?? r?.author?.login ?? "";
/** @param {any} r */
const when = (r) => r?.submitted_at ?? r?.submittedAt ?? r?.created_at ?? r?.createdAt ?? "";

/**
 * The earlier review-loop reviews, oldest first. With `bot`, only that account's. A pending
 * review (state PENDING, or neither a state nor a submitted_at: one a run left unsubmitted) was
 * never a round; any other review of that account without a usable submitted_at throws.
 * @param {unknown} reviews @param {string} [bot] @returns {Round[]}
 */
export function earlierRounds(reviews, bot) {
  return flat(reviews, "reviews")
    .filter((r) => r?.state !== "PENDING" && (r?.state || r?.submitted_at || r?.submittedAt))
    .map((r) => ({ r, m: MARKER.exec(String(r?.body ?? "").trimStart()) }))
    .filter(({ m }) => m)
    .map(({ r, m }) => ({ id: r.id, sha: /** @type {RegExpExecArray} */ (m)[1], login: login(r), submittedAt: String(r?.submitted_at ?? r?.submittedAt ?? "") }))
    .filter((r) => !bot || r.login === bot)
    .map((r) => {
      if (!Date.parse(r.submittedAt)) throw new Error(`review ${r.id}: a submitted review-loop review has no usable submitted_at (${JSON.stringify(r.submittedAt)})`);
      return r;
    })
    .sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt));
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
      review_id: String(c.pull_request_review_id),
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
 * As on the REST path, a thread no review-loop review opened isn't ours (the routines share the
 * PR author's account, so its own comments and a Block review's are left out); a first comment
 * by a review-loop account with no usable time throws, since it can't be placed either way.
 * @param {any[]} threads @param {Round[]} rounds @returns {Thread[]}
 */
function mcpThreads(threads, rounds) {
  /** @type {Thread[]} */
  const out = [];
  for (const t of threads) {
    const [first, ...rest] = t?.comments?.nodes ?? t?.comments ?? [];
    if (!first) continue;
    const at = Date.parse(when(first));
    const ours = rounds.some((r) => r.login === login(first));
    if (ours && Number.isNaN(at)) throw new Error(`comments: thread ${t.id}'s first comment has no usable createdAt`);
    const review = rounds
      .filter((r) => r.login === login(first))
      .map((r) => ({ r, gap: Date.parse(r.submittedAt) - at }))
      .filter(({ gap }) => gap >= -5000 && gap <= PENDING_WINDOW_MS)
      .sort((a, b) => a.gap - b.gap)[0]?.r;
    if (!review) continue;
    out.push({
      id: String(t.id),
      review_id: String(review.id),
      review_sha: review.sha,
      path: first.path,
      line: first.line ?? first.originalLine ?? first.original_line ?? null,
      body: first.body,
      replies: rest.map((r) => ({ author: login(r), body: r.body })),
    });
  }
  return out;
}

const OUTCOME_COMMENT = /<!-- agent-outcome:review-loop -->\s*```json\n([\s\S]*?)\n```/;

/**
 * Per round, the findings its verdict comment counted beyond its threads: ids `body:<review id>:<i>`.
 * A verdict comment belongs to the latest round submitted at or before it, by the same account; the last
 * verdict comment of a round wins (it overwrites, not sums). Threads are subtracted by review id, so two
 * reviews at one head don't both subtract the same threads.
 * A review-loop outcome comment from `bot` whose JSON doesn't parse throws (it can't be counted).
 * @param {unknown} issueComments @param {Round[]} rounds @param {Thread[]} threads @param {string} [bot]
 * @returns {string[]}
 */
export function unthreadedFindings(issueComments, rounds, threads, bot) {
  /** @type {Map<string, number>} */
  const counted = new Map();
  for (const c of flat(issueComments, "issue comments")) {
    if (bot && login(c) !== bot) continue;
    const m = OUTCOME_COMMENT.exec(String(c?.body ?? ""));
    if (!m) continue;
    /** @type {any} */
    let o;
    try { o = JSON.parse(m[1]); } catch { throw new Error(`issue comment ${c?.id}: its review-loop agent-outcome JSON doesn't parse`); }
    if (!["review_passed", "review_findings"].includes(o?.outcome) || !Number.isInteger(o?.findings) || o.findings < 0) continue;
    const at = Date.parse(when(c));
    if (Number.isNaN(at)) throw new Error(`issue comment ${c?.id}: a review-loop verdict comment has no usable created_at`);
    const round = rounds.filter((r) => Date.parse(r.submittedAt) <= at && r.login === login(c)).pop();
    if (round) counted.set(String(round.id), o.findings);
  }
  return rounds.flatMap((r) => {
    const n = (counted.get(String(r.id)) ?? 0) - threads.filter((t) => t.review_id === String(r.id)).length;
    return Array.from({ length: Math.max(0, n) }, (_, i) => `body:${r.id}:${i + 1}`);
  });
}

/**
 * @param {{ pr: number, head: string, reviews: unknown, comments: unknown, bot?: string,
 *   issueComments?: unknown, isAncestor?: (sha: string) => boolean }} input
 * @returns {Rounds}
 */
export function decide({ pr, head, reviews, comments, bot, issueComments, isAncestor }) {
  const all = earlierRounds(reviews, bot);
  const items = flat(comments, "comments");
  const mcp = items.some((x) => "reviewThreads" in x);
  if (mcp) for (const p of items) if (!Array.isArray(p.reviewThreads)) throw new Error("comments: a page's reviewThreads isn't an array");
  // A base that isn't in the PR's history (a force-push rewrote it) isn't a base, and its
  // round's threads were on commits this PR no longer has: the whole PR is reviewed again.
  const rounds = isAncestor ? all.filter((r) => isAncestor(r.sha)) : all;
  const threads = mcp ? mcpThreads(items.flatMap((p) => p.reviewThreads), rounds) : restThreads(items, rounds);
  const latest = rounds[rounds.length - 1];
  return {
    pr,
    head,
    round: latest ? "later" : "first",
    base: latest ? latest.sha : null,
    reviews: rounds.map((r) => ({ id: String(r.id), sha: r.sha, submitted_at: r.submittedAt })),
    threads,
    unthreaded: issueComments === undefined ? [] : unthreadedFindings(issueComments, rounds, threads, bot),
  };
}

/** @param {Rounds} r @param {string} out */
export const summary = (r, out) =>
  (r.round === "first"
    ? `round: first; base: none (review the whole PR)`
    : `round: later; base: ${r.base} (review only \`git diff ${r.base} ${r.head}\`)`) +
  `; earlier findings with no thread: ${r.unthreaded.length}; earlier review-loop threads: ${r.threads.length}, in ${out} (read them only once your findings are formed)`;

/** @param {string[]} args */
const git = (...args) => spawnSync("git", args, { encoding: "utf8" });
/** @param {string} sha */
const hasCommit = (sha) => git("cat-file", "-e", `${sha}^{commit}`).status === 0;

/**
 * `git merge-base --is-ancestor <sha> <head>` in the current directory. The head must be there
 * (otherwise it throws: no answer may pass for "first round"). A base the clone lacks is fetched
 * once; the remote not having it (a force-push dropped it) means it isn't an
 * ancestor, but any other fetch failure (network, auth) throws: it's no answer.
 * @param {string} head @returns {(sha: string) => boolean}
 */
export const gitIsAncestor = (head) => {
  if (!hasCommit(head)) throw new Error(`the head ${head} isn't in this checkout: run this in the PR's checkout, at its head`);
  return (sha) => {
    if (!hasCommit(sha)) {
      const f = git("fetch", "-q", "origin", sha);
      // The remote saying it doesn't have the commit (a force-push dropped it) is an answer; any
      // other failure (network, auth, proxy) isn't.
      const gone = /not our ref|couldn't find remote ref|unadvertised object|no such remote ref/i.test(f.stderr ?? "");
      if (f.status !== 0 && !gone) throw new Error(`can't fetch ${sha} to check it against ${head}: ${(f.stderr || f.error?.message || `exit ${f.status}`).trim()}`);
      if (!hasCommit(sha)) return false;
    }
    const r = git("merge-base", "--is-ancestor", sha, head);
    if (r.status === 0) return true;
    if (r.status === 1) return false;
    throw new Error(`can't tell whether ${sha} is an ancestor of ${head}: ${(r.stderr || r.error?.message || "").trim()}`);
  };
};

/** Run as a script (not imported), whatever spaces or symlinks are in its path. */
const isMain = () => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  const argv = process.argv.slice(2);
  const opt = (/** @type {string} */ n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const pr = Number(opt("--pr")), head = opt("--head") ?? "", reviewsFile = opt("--reviews"), commentsFile = opt("--comments");
  const bot = opt("--bot");
  const out = opt("--out") ?? DEFAULT_OUT;
  const issueCommentsFile = opt("--issue-comments");
  if (!pr || !head || !reviewsFile || !commentsFile || !bot || !issueCommentsFile) {
    console.error("usage: node earlier-rounds.mjs --pr <n> --head <sha> --reviews <file> --comments <file> --bot <login> --issue-comments <file> [--out <file>]");
    process.exit(2);
  }
  const r = decide({ pr, head, bot, isAncestor: gitIsAncestor(head), issueComments: JSON.parse(readFileSync(issueCommentsFile, "utf8")), reviews: JSON.parse(readFileSync(reviewsFile, "utf8")), comments: JSON.parse(readFileSync(commentsFile, "utf8")) });
  writeFileSync(out, JSON.stringify(r, null, 2) + "\n");
  console.log(summary(r, out));
}
