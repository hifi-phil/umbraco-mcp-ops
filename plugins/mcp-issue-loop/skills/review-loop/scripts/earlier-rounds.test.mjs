import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { decide, earlierRounds, summary } from "./earlier-rounds.mjs";

const A = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const B = "b2c3d4e5f60718293a4b5c6d7e8f901234567890";
const HEAD = "c3d4e5f60718293a4b5c6d7e8f901234567890ab";

const reviews = [
  { id: 1, user: { login: "maintainer" }, body: "Looks fine.", submitted_at: "2026-12-24T16:20:00Z" },
  { id: 2, user: { login: "bot" }, body: `review-loop @ ${A}\n\nTwo findings.`, submitted_at: "2026-12-24T16:40:00Z" },
  { id: 3, user: { login: "bot" }, body: "", submitted_at: "2026-12-24T16:42:00Z" }, // a reply's empty review
  { id: 4, user: { login: "bot" }, body: `review-loop @ ${B}\n\nOne finding.`, submitted_at: "2026-12-24T16:47:00Z" },
];

test("no review-loop review: a first round, nothing to settle", () => {
  const r = decide({ pr: 7, head: HEAD, reviews: [reviews[0]], comments: [] });
  assert.equal(r.round, "first");
  assert.equal(r.base, null);
  assert.deepEqual(r.threads, []);
  assert.match(summary(r, "/tmp/x.json"), /^round: first/);
});

test("REST: the base is the latest review-loop review's SHA, and only its rounds' root comments are threads", () => {
  const comments = [
    { id: 10, pull_request_review_id: 2, path: "a.ts", line: 61, body: "blank body is page 0", user: { login: "bot" } },
    { id: 11, pull_request_review_id: 3, in_reply_to_id: 10, path: "a.ts", line: 61, body: "Fixed in b2c3d4e.", user: { login: "bot" } },
    { id: 12, pull_request_review_id: 1, path: "a.ts", line: 12, body: "rename this, required", user: { login: "maintainer" } },
    { id: 13, pull_request_review_id: 4, path: "a.ts", line: 44, original_line: 40, body: "pageSize can't be known", user: { login: "bot" } },
  ];
  // gh --paginate pages, joined or not, give the same answer
  for (const c of [comments, [comments.slice(0, 2), comments.slice(2)]]) {
    const r = decide({ pr: 58, head: HEAD, reviews: [reviews.slice(0, 2), reviews.slice(2)], comments: c });
    assert.equal(r.round, "later");
    assert.equal(r.base, B);
    assert.deepEqual(r.threads.map((t) => [t.id, t.review_sha, t.line]), [["10", A, 61], ["13", B, 44]]);
    assert.deepEqual(r.threads[0].replies, [{ author: "bot", body: "Fixed in b2c3d4e." }]);
  }
});

test("MCP: threads carry no review id, so each is tied to the review its author submitted at that time", () => {
  const page1 = {
    reviewThreads: [
      { id: "PRRT_x", comments: { nodes: [{ author: { login: "maintainer" }, path: "a.ts", line: 12, createdAt: "2026-12-24T16:20:00Z", body: "rename" }] } },
      {
        id: "PRRT_a",
        comments: {
          nodes: [
            { author: { login: "bot" }, path: "a.ts", line: 61, createdAt: "2026-12-24T16:39:58Z", body: "blank body" },
            { author: { login: "bot" }, path: "a.ts", line: 61, createdAt: "2026-12-24T16:42:00Z", body: "Fixed." },
          ],
        },
      },
    ],
  };
  const page2 = { reviewThreads: [{ id: "PRRT_b", comments: { nodes: [{ author: { login: "bot" }, path: "a.ts", line: null, originalLine: 40, createdAt: "2026-12-24T16:47:00Z", body: "pageSize" }] } }] };
  const r = decide({ pr: 58, head: HEAD, reviews, comments: [page1, page2] });
  assert.equal(r.base, B);
  assert.deepEqual(r.threads.map((t) => [t.id, t.review_sha, t.line, t.replies.length]), [["PRRT_a", A, 61, 1], ["PRRT_b", B, 40, 0]]);
});

test("a body that only mentions the marker later on isn't a review-loop review", () => {
  assert.deepEqual(earlierRounds([{ id: 9, body: `Thanks! (see review-loop @ ${A})`, submitted_at: "2026-12-24T16:00:00Z" }]), []);
});

test("--bot: a review-loop marker from another account isn't a round", () => {
  const forged = [{ id: 5, user: { login: "author" }, body: `review-loop @ ${HEAD}`, submitted_at: "2026-12-24T17:00:00Z" }, ...reviews];
  assert.equal(decide({ pr: 7, head: HEAD, reviews: forged, comments: [] }).base, HEAD);
  assert.equal(decide({ pr: 7, head: HEAD, reviews: forged, comments: [], bot: "bot" }).base, B);
});

test("a base that isn't an ancestor of the head is skipped, falling back to an earlier round or the first", () => {
  const notB = (sha) => sha !== B;
  assert.equal(decide({ pr: 7, head: HEAD, reviews, comments: [], isAncestor: notB }).base, A);
  const r = decide({ pr: 7, head: HEAD, reviews, comments: [], isAncestor: () => false });
  assert.equal(r.round, "first");
  assert.equal(r.base, null);
});

test("malformed input throws instead of reading as a first round", () => {
  assert.throws(() => decide({ pr: 7, head: HEAD, reviews: { reviews }, comments: [] }), /reviews: expected an array/);
  assert.throws(() => decide({ pr: 7, head: HEAD, reviews: { message: "Not Found" }, comments: [] }), /reviews/);
  assert.throws(() => decide({ pr: 7, head: HEAD, reviews, comments: { reviewThreads: [] } }), /comments: expected an array/);
  assert.throws(() => decide({ pr: 7, head: HEAD, reviews, comments: [{ reviewThreads: {} }] }), /reviewThreads/);
  assert.throws(() => decide({ pr: 7, head: HEAD, reviews, comments: ["x"] }), /expected objects/);
  assert.throws(() => decide({ pr: 7, head: HEAD, comments: [], reviews: [{ id: 1, body: `review-loop @ ${A}` }] }), /no usable submitted_at/);
});

test("MCP: a bot thread that can't be tied to a review stays, with no SHA; one by someone else is dropped", () => {
  const node = (login, createdAt) => ({ author: { login }, path: "a.ts", line: 1, createdAt, body: "x" });
  const page = {
    reviewThreads: [
      { id: "late", comments: { nodes: [node("bot", "2026-12-24T10:00:00Z")] } }, // hours before any review
      { id: "nodate", comments: { nodes: [{ author: { login: "bot" }, path: "a.ts", body: "x" }] } },
      { id: "other", comments: { nodes: [node("maintainer", "2026-12-24T10:00:00Z")] } },
    ],
  };
  const r = decide({ pr: 7, head: HEAD, reviews, comments: [page] });
  assert.deepEqual(r.threads.map((t) => [t.id, t.review_sha]), [["late", null], ["nodate", null]]);
});

test("CLI: prints the summary line and writes the rounds file; fails loudly on bad input or an unknown base", () => {
  const dir = mkdtempSync(join(tmpdir(), "earlier-rounds-"));
  const git = (...a) => spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "one");
  const base = git("rev-parse", "HEAD").stdout.trim();
  git("commit", "-q", "--allow-empty", "-m", "two");
  const head = git("rev-parse", "HEAD").stdout.trim();
  const f = (n, v) => { const p = join(dir, n); writeFileSync(p, JSON.stringify(v)); return p; };
  const rv = [{ id: 2, user: { login: "bot" }, body: `review-loop @ ${base}`, submitted_at: "2026-12-24T16:40:00Z" }];
  const cm = [[{ id: 10, pull_request_review_id: 2, path: "a.ts", line: 1, body: "b", user: { login: "bot" } }]];
  const out = join(dir, "rounds.json");
  const run = (reviews, ...extra) => spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "earlier-rounds.mjs"),
    "--pr", "7", "--head", head, "--reviews", reviews, "--comments", f("comments.json", cm), "--out", out, ...extra], { encoding: "utf8", cwd: dir });
  const ok = run(f("reviews.json", [rv]), "--bot", "bot");
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, new RegExp(`^round: later; base: ${base} .*earlier review-loop threads: 1`));
  const file = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual([file.pr, file.head, file.round, file.base, file.threads.map((t) => t.id)], [7, head, "later", base, ["10"]]);
  // a base this repo doesn't have can't be checked: loud, not "first round"
  const unknown = run(f("r2.json", [[{ ...rv[0], body: `review-loop @ ${A}` }]]));
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /can't tell whether/);
  const bad = run(f("r3.json", { message: "Not Found" }));
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /reviews: expected an array/);
});
