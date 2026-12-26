import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, copyFileSync, symlinkSync, rmSync, existsSync } from "node:fs";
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
});

test("a pending review (a run that never submitted it) isn't a round, and doesn't throw", () => {
  const pending = [...reviews, { id: 9, user: { login: "bot" }, state: "PENDING", body: `review-loop @ ${HEAD}` }, { id: 10, user: { login: "bot" }, body: `review-loop @ ${HEAD}` }];
  assert.equal(decide({ pr: 7, head: HEAD, reviews: pending, comments: [] }).base, B);
});

test("MCP: only threads tied to a review-loop review count; the same account's other threads don't; no time throws", () => {
  const node = (login, createdAt) => ({ author: { login }, path: "a.ts", line: 1, createdAt, body: "x" });
  const page = (t) => [{ reviewThreads: [t] }];
  const late = { id: "late", comments: { nodes: [node("bot", "2026-12-24T10:00:00Z")] } }; // hours before any review
  const other = { id: "other", comments: { nodes: [node("maintainer", "2026-12-24T10:00:00Z")] } };
  assert.deepEqual(decide({ pr: 7, head: HEAD, reviews, comments: [{ reviewThreads: [late, other] }] }).threads, []);
  const nodate = { id: "nodate", comments: { nodes: [{ author: { login: "bot" }, path: "a.ts", body: "x" }] } };
  assert.throws(() => decide({ pr: 7, head: HEAD, reviews, comments: page(nodate) }), /no usable createdAt/);
});

test("a round skipped as not an ancestor (force-push) brings no threads; the summary always names the file", () => {
  const cm = [
    { id: 10, pull_request_review_id: 2, path: "a.ts", line: 1, body: "x", user: { login: "bot" } },
    { id: 20, pull_request_review_id: 3, path: "b.ts", line: 2, body: "y", user: { login: "bot" } },
  ];
  const r = decide({ pr: 7, head: HEAD, reviews, comments: cm, isAncestor: () => false });
  assert.deepEqual([r.round, r.base, r.threads], ["first", null, []]);
  const later = decide({ pr: 7, head: HEAD, reviews, comments: cm, isAncestor: (sha) => sha === A });
  assert.deepEqual(later.threads.map((t) => t.id), ["10"]);
  assert.match(summary(r, "/tmp/x.json"), /^round: first; .*threads: 0, in \/tmp\/x\.json/);
  assert.match(summary(later, "/tmp/x.json"), /^round: later; base: a1b2.*threads: 1, in \/tmp\/x\.json/);
});

test("CLI: needs --bot; writes the file; a base the clone lacks falls back to a first round; a missing head throws; runs from a path with spaces or a symlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "earlier rounds-"));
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
  // the script copied to a path with a space, and reached through a symlink
  const real = join(dir, "my scripts", "earlier-rounds.mjs");
  mkdirSync(dirname(real));
  copyFileSync(join(dirname(fileURLToPath(import.meta.url)), "earlier-rounds.mjs"), real);
  const link = join(dir, "link.mjs");
  symlinkSync(real, link);
  const run = (script, reviews, h, ...extra) => spawnSync(process.execPath, [script,
    "--pr", "7", "--head", h, "--reviews", reviews, "--comments", f("comments.json", cm), "--out", out, ...(extra.includes("--issue-comments") ? [] : ["--issue-comments", f("issue-comments.json", [])]), ...extra], { encoding: "utf8", cwd: dir });
  for (const script of [real, link]) {
    const ok = run(script, f("reviews.json", [rv]), head, "--bot", "bot");
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, new RegExp(`^round: later; base: ${base} .*earlier review-loop threads: 1, in `));
  }
  const file = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual([file.pr, file.head, file.round, file.base, file.threads.map((t) => t.id)], [7, head, "later", base, ["10"]]);
  assert.equal(run(real, f("reviews.json", [rv]), head).status, 2, "no --bot");
  // no --issue-comments: usage, non-zero exit, and no rounds file written
  rmSync(out, { force: true });
  const noIc = spawnSync(process.execPath, [real, "--pr", "7", "--head", head, "--reviews", f("reviews.json", [rv]), "--comments", f("comments.json", cm), "--bot", "bot", "--out", out], { encoding: "utf8", cwd: dir });
  assert.equal(noIc.status, 2);
  assert.match(noIc.stderr, /usage: .*--issue-comments/);
  assert.equal(existsSync(out), false, "no rounds file without --issue-comments");
  const goneReviews = f("r2.json", [[{ ...rv[0], body: `review-loop @ ${A}` }]]);
  // a fetch that fails (no usable origin) is no answer: it throws instead of reading as a force-push
  const broken = run(real, goneReviews, head, "--bot", "bot");
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /can't fetch/);
  // a fetch that succeeds and still lacks the commit (as after a force-push): not an ancestor
  const origin = mkdtempSync(join(tmpdir(), "origin-"));
  spawnSync("git", ["init", "-q", "--bare", origin]);
  git("remote", "add", "origin", origin);
  const gone = run(real, goneReviews, head, "--bot", "bot");
  assert.equal(gone.status, 0, gone.stderr);
  assert.match(gone.stdout, /^round: first; .*threads: 0/);
  const noHead = run(real, f("reviews.json", [rv]), A, "--bot", "bot");
  assert.notEqual(noHead.status, 0);
  assert.match(noHead.stderr, /isn't in this checkout/);
  const bad = run(real, f("r3.json", { message: "Not Found" }), head, "--bot", "bot");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /reviews: expected an array/);
});

test("a submitted review-loop review without a usable submitted_at throws", () => {
  const bad = [{ id: 11, user: { login: "bot" }, state: "COMMENTED", body: `review-loop @ ${A}`, submitted_at: "nonsense" }];
  assert.throws(() => earlierRounds(bad, "bot"), /submitted_at/);
  const none = [{ id: 12, user: { login: "bot" }, state: "COMMENTED", body: `review-loop @ ${A}` }];
  assert.throws(() => earlierRounds(none, "bot"), /submitted_at/);
});

test("a review from another account with a missing or bad submitted_at doesn't throw", () => {
  const forged = [
    { id: 21, user: { login: "author" }, state: "COMMENTED", body: `review-loop @ ${A}` },
    { id: 22, user: { login: "author" }, state: "COMMENTED", body: `review-loop @ ${A}`, submitted_at: "nonsense" },
  ];
  assert.doesNotThrow(() => earlierRounds(forged, "bot"));
  assert.deepEqual(earlierRounds(forged, "bot"), []);
});

test("#611: a body-only finding (PR 79's shape) is listed as unthreaded, from the verdict comment's findings count", () => {
  const rv = [{ id: 2, user: { login: "bot" }, body: `review-loop @ ${A}\n\nOne finding, outside the diff.`, submitted_at: "2026-12-25T23:59:00Z" }];
  const verdict = (findings, at, login = "bot") => ({ id: at, user: { login }, created_at: at, body: `Review done.\n<!-- agent-outcome:review-loop -->\n\`\`\`json\n{"outcome":"review_findings","findings":${findings}}\n\`\`\`\n` });
  const r = decide({ pr: 79, head: HEAD, reviews: rv, comments: [], bot: "bot", issueComments: [verdict(1, "2026-12-26T00:00:00Z")] });
  assert.deepEqual(r.threads, []);
  assert.deepEqual(r.unthreaded, ["body:2:1"]);
  assert.match(summary(r, "/tmp/x.json"), /findings with no thread: 1;/);
  // a threaded finding counts once: 2 findings, 1 thread -> 1 unthreaded
  const cm = [{ id: 10, pull_request_review_id: 2, path: "a.ts", line: 1, body: "x", user: { login: "bot" } }];
  assert.deepEqual(decide({ pr: 79, head: HEAD, reviews: rv, comments: cm, bot: "bot", issueComments: [verdict(2, "2026-12-26T00:00:00Z")] }).unthreaded, ["body:2:1"]);
  assert.deepEqual(decide({ pr: 79, head: HEAD, reviews: rv, comments: cm, bot: "bot", issueComments: [verdict(1, "2026-12-26T00:00:00Z")] }).unthreaded, []);
  // another account's comment, no comments file, and a verdict before any round all add nothing
  assert.deepEqual(decide({ pr: 79, head: HEAD, reviews: rv, comments: [], bot: "bot", issueComments: [verdict(1, "2026-12-26T00:00:00Z", "author")] }).unthreaded, []);
  assert.deepEqual(decide({ pr: 79, head: HEAD, reviews: rv, comments: [], bot: "bot" }).unthreaded, []);
  assert.deepEqual(decide({ pr: 79, head: HEAD, reviews: rv, comments: [], bot: "bot", issueComments: [verdict(1, "2026-12-25T10:00:00Z")] }).unthreaded, []);
  // a verdict comment we can't read throws instead of reading as no findings
  const bad = { id: 3, user: { login: "bot" }, created_at: "2026-12-26T00:00:00Z", body: "<!-- agent-outcome:review-loop -->\n```json\n{nope\n```" };
  assert.throws(() => decide({ pr: 79, head: HEAD, reviews: rv, comments: [], bot: "bot", issueComments: [bad] }), /doesn't parse/);
});

test("#611: unthreaded findings are attributed per round, and by review id, not sha", () => {
  const verdict = (findings, at) => ({ id: at, user: { login: "bot" }, created_at: at, body: `<!-- agent-outcome:review-loop -->\n\`\`\`json\n{"outcome":"review_findings","findings":${findings}}\n\`\`\`\n` });
  const rv = [
    { id: 2, user: { login: "bot" }, body: `review-loop @ ${A}`, submitted_at: "2026-12-25T10:00:00Z" },
    { id: 3, user: { login: "bot" }, body: `review-loop @ ${B}`, submitted_at: "2026-12-25T12:00:00Z" },
  ];
  const cm = [{ id: 10, pull_request_review_id: 3, path: "a.ts", line: 1, body: "x", user: { login: "bot" } }];
  const ic = [verdict(1, "2026-12-25T10:01:00Z"), verdict(2, "2026-12-25T12:01:00Z")];
  assert.deepEqual(decide({ pr: 7, head: HEAD, reviews: rv, comments: cm, bot: "bot", issueComments: ic }).unthreaded, ["body:2:1", "body:3:1"]);
  // two reviews at the same sha: the thread belongs to one of them only
  const same = [rv[0], { ...rv[1], body: `review-loop @ ${A}` }];
  assert.deepEqual(decide({ pr: 7, head: HEAD, reviews: same, comments: cm, bot: "bot", issueComments: ic }).unthreaded, ["body:2:1", "body:3:1"]);
  // two verdicts for one round: the last wins
  const two = [verdict(3, "2026-12-25T10:01:00Z"), verdict(1, "2026-12-25T10:02:00Z")];
  assert.deepEqual(decide({ pr: 7, head: HEAD, reviews: [rv[0]], comments: [], bot: "bot", issueComments: two }).unthreaded, ["body:2:1"]);
});

test("#611: MCP-shaped threads are subtracted by the review they're tied to, with two reviews at one sha", () => {
  const verdict = (findings, at) => ({ id: at, user: { login: "bot" }, created_at: at, body: `<!-- agent-outcome:review-loop -->\n\`\`\`json\n{"outcome":"review_findings","findings":${findings}}\n\`\`\`\n` });
  const rv = [
    { id: 2, user: { login: "bot" }, body: `review-loop @ ${A}`, submitted_at: "2026-12-25T10:00:00Z" },
    { id: 3, user: { login: "bot" }, body: `review-loop @ ${A}`, submitted_at: "2026-12-25T12:00:00Z" },
  ];
  const thread = { id: "PRRT_m", comments: { nodes: [{ author: { login: "bot" }, path: "a.ts", line: 1, createdAt: "2026-12-25T11:59:58Z", body: "x" }] } };
  const ic = [verdict(1, "2026-12-25T10:01:00Z"), verdict(2, "2026-12-25T12:01:00Z")];
  const r = decide({ pr: 7, head: HEAD, reviews: rv, comments: [{ reviewThreads: [thread] }], bot: "bot", issueComments: ic });
  assert.equal(r.threads[0].review_id, "3");
  assert.deepEqual(r.unthreaded, ["body:2:1", "body:3:1"]);
});
