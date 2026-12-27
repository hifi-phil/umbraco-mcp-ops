import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  bulletsUnder,
  parseRequirements,
  linkedIssue,
  requirementStatus,
  settleStatus,
  requirements,
  settle,
  summary,
  typesafeJudge,
  isPublic,
  DIFF_CAP,
} from "./jev-check.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "jev-check.mjs");

const ISSUE = `## Goal
Works live.

## Requirements
- The script exits 0 when the key is missing.
- A test covers the private-repo case.
  It names the repo.

## How to verify
- Before merge: the unit tests.

## Out of scope
- Anything else.
`;

test("bulletsUnder joins continuation lines and stops at the next heading", () => {
  assert.deepEqual(bulletsUnder(ISSUE, /requirements/i), [
    "The script exits 0 when the key is missing.",
    "A test covers the private-repo case. It names the repo.",
  ]);
  assert.deepEqual(bulletsUnder(ISSUE, /nothing here/i), []);
});

test("parseRequirements keys Requirements R* and How to verify V*", () => {
  assert.deepEqual(
    parseRequirements(ISSUE).map((r) => r.key),
    ["R0", "R1", "V0"],
  );
});

test("linkedIssue reads closing keywords only", () => {
  assert.equal(linkedIssue("Closes #42\n\nmore"), 42);
  assert.equal(linkedIssue("fixes #7"), 7);
  assert.equal(linkedIssue("Resolved #9"), 9);
  assert.equal(linkedIssue("See #42"), null);
  assert.equal(linkedIssue(""), null);
});

test("requirementStatus: cant_tell wins, then the 0.5 threshold", () => {
  assert.equal(requirementStatus(0.2, "cant_tell_from_diff"), "cant_tell");
  assert.equal(requirementStatus(0.49, "met"), "not_met");
  assert.equal(requirementStatus(0.5, "not_met"), "met");
  assert.equal(requirementStatus(null, "met"), "error");
});

test("settleStatus thresholds", () => {
  assert.equal(settleStatus(0.9), "likely_fixed");
  assert.equal(settleStatus(0.89), "unsure");
  assert.equal(settleStatus(0.5), "unsure");
  assert.equal(settleStatus(0.49), "likely_open");
  assert.equal(settleStatus(null), "error");
});

/** @param {Record<string, string>} pages */
const fakeGh = (pages) => (/** @type {string} */ path, /** @type {string|undefined} */ accept) => {
  const k = accept ? `${path} ${accept}` : path;
  if (!(k in pages)) throw new Error(`unexpected gh ${k}`);
  return pages[k];
};

test("requirements judges each item against the PR diff and description", async () => {
  /** @type {any[]} */
  const seen = [];
  const io = {
    gh: fakeGh({
      "repos/o/r/pulls/5": JSON.stringify({ body: "Closes #3\n\nDidn't add the private-repo test." }),
      "repos/o/r/issues/3": JSON.stringify({ title: "Fail open", body: ISSUE }),
      "repos/o/r/pulls/5 application/vnd.github.diff": "x".repeat(DIFF_CAP + 10),
    }),
    git: () => "",
    judge: async (/** @type {any} */ state) => {
      seen.push(state);
      if (state.requirement.startsWith("A test")) return { met: { noul: 0.1 }, verdict: { choice: "not_met" } };
      if (state.requirement.startsWith("Before merge")) return { met: { noul: 0.7 }, verdict: { choice: "cant_tell_from_diff" } };
      return { met: { noul: 0.95 }, verdict: { choice: "met" } };
    },
  };
  const r = /** @type {any} */ (await requirements(io, { repo: "o/r", pr: 5 }));
  assert.equal(r.issue, 3);
  assert.deepEqual(
    r.items.map((/** @type {any} */ i) => [i.key, i.status]),
    [
      ["R0", "met"],
      ["R1", "not_met"],
      ["V0", "cant_tell"],
    ],
  );
  assert.ok(seen.every((s) => s.pr_description.includes("Didn't add")));
  assert.ok(seen[0].pr_diff.includes("[... truncated 10 chars]"), "the diff is clipped");
  assert.match(summary("requirements", r, "/tmp/x.json"), /not met: R1 0\.10; can't tell: V0 0\.70; met: 1; errors: 0/);
});

test("requirements skips without a closed issue or requirement bullets", async () => {
  const judge = async () => assert.fail("nothing should be sent");
  let r = await requirements({ gh: fakeGh({ "repos/o/r/pulls/5": JSON.stringify({ body: "no link" }) }), git: () => "", judge }, { repo: "o/r", pr: 5 });
  assert.deepEqual(r, { skipped: "the PR body names no closed issue" });
  r = await requirements(
    { gh: fakeGh({ "repos/o/r/pulls/5": JSON.stringify({ body: "Closes #3" }), "repos/o/r/issues/3": JSON.stringify({ title: "t", body: "## Goal\n- x" }) }), git: () => "", judge },
    { repo: "o/r", pr: 5 },
  );
  assert.match(/** @type {any} */ (r).skipped, /no Requirements/);
});

test("requirements skips when TypeSafe fails on every item, and keeps partial results", async () => {
  const gh = fakeGh({
    "repos/o/r/pulls/5": JSON.stringify({ body: "Closes #3" }),
    "repos/o/r/issues/3": JSON.stringify({ title: "t", body: ISSUE }),
    "repos/o/r/pulls/5 application/vnd.github.diff": "diff",
  });
  const r = await requirements({ gh, git: () => "", judge: async () => { throw new Error("TypeSafe 401"); } }, { repo: "o/r", pr: 5 });
  assert.match(/** @type {any} */ (r).skipped, /TypeSafe failed on every item \(TypeSafe 401\)/);
  let n = 0;
  const partial = /** @type {any} */ (await requirements({ gh, git: () => "", judge: async () => { if (n++ === 0) throw new Error("TypeSafe 500"); return { met: { noul: 0.9 }, verdict: { choice: "met" } }; } }, { repo: "o/r", pr: 5 }));
  assert.equal(partial.items.filter((/** @type {any} */ i) => i.status === "error").length, 1);
});

const ROUNDS = {
  base: "bbb0000",
  threads: [
    { id: "11", review_sha: "aaa0000", path: "src/a.js", line: 3, body: "Off-by-one in the loop." },
    { id: "12", review_sha: "bbb0000", path: "src/b.js", line: 1, body: "Missing test for the error path." },
  ],
};

test("settle diffs each thread from its own review commit and pairs same-file findings", async () => {
  /** @type {string[][]} */
  const gitCalls = [];
  const io = {
    gh: () => assert.fail("settle reads git, not GitHub"),
    git: (/** @type {string[]} */ args) => {
      gitCalls.push(args);
      if (args[0] === "show") return "l1\nl2\nl3\nl4";
      return `diff from ${args[1]}`;
    },
    judge: async (/** @type {any} */ state, /** @type {any} */ q) => {
      if (q.fixes_finding) return { fixes_finding: { noul: state.finding.path === "src/a.js" ? 0.95 : 0.3 } };
      return { same_problem: { noul: 0.6 } };
    },
  };
  const findings = [
    { path: "src/b.js", line: 2, body: "Still no test for the error path." },
    { path: "src/c.js", line: 9, body: "Unrelated." },
  ];
  const r = /** @type {any} */ (await settle(io, { head: "ccc0000", rounds: ROUNDS, findings }));
  assert.deepEqual(
    r.threads.map((/** @type {any} */ t) => [t.id, t.status, t.diff_from]),
    [
      ["11", "likely_fixed", "aaa0000"],
      ["12", "likely_open", "bbb0000"],
    ],
  );
  assert.deepEqual(r.repeats, [{ finding: 0, thread: "12", p_repeat: 0.6, repeat: true }]);
  assert.ok(gitCalls.some((a) => a.join(" ") === "diff aaa0000 ccc0000"));
  assert.ok(gitCalls.some((a) => a.join(" ") === "show aaa0000:src/a.js"));
  assert.match(summary("settle", r, "/tmp/s.json"), /likely fixed: 11 0\.95; unsure: none; likely open: 12 0\.30; errors: 0; repeats: finding 0 ~ 12 0\.60/);
});

test("settle skips with no threads, and records a thread it can't diff as an error", async () => {
  const judge = async () => ({ fixes_finding: { noul: 0.95 } });
  assert.deepEqual(await settle({ gh: () => "", git: () => "", judge }, { head: "abc1234", rounds: { threads: [] } }), { skipped: "no earlier review-loop threads" });
  assert.deepEqual(await settle({ gh: () => "", git: () => assert.fail("no git"), judge }, { head: "--output=/tmp/x", rounds: { threads: [{ id: "1" }] } }), { skipped: "--head isn't a commit SHA" });
  const r = /** @type {any} */ (
    await settle({ gh: () => "", git: () => "d", judge }, { head: "abc1234", rounds: { base: null, threads: [{ id: "1", review_sha: "--output=x", path: "a", line: 1, body: "x" }, { id: "2", review_sha: "def5678", path: "a", line: null, body: "y" }] } })
  );
  assert.deepEqual(
    r.threads.map((/** @type {any} */ t) => t.status),
    ["error", "likely_fixed"],
  );
});

test("typesafeJudge retries 5xx, returns answers, and never puts the key in an error", async () => {
  let calls = 0;
  /** @type {any} */
  const ok = async () => {
    calls++;
    return calls === 1 ? { ok: false, status: 503, text: async () => "" } : { ok: true, status: 200, json: async () => ({ answers: { met: { noul: 0.8 } }, usage: { input_tokens: 1200 } }) };
  };
  const meter = { requests: 0, tokens: 0 };
  assert.deepEqual(await typesafeJudge("k-secret", ok, meter)({}, {}), { met: { noul: 0.8 } });
  assert.equal(calls, 2);
  assert.deepEqual(meter, { requests: 1, tokens: 1200 });
  assert.match(summary("settle", { skipped: "x" }, "f", { ...meter, ms: 2400 }), /skipped: x Jev: 1 requests, 1200 input tokens, 2 s\.$/);
  /** @type {any} */
  const denied = async () => ({ ok: false, status: 401, text: async () => "bad key k-secret" });
  await assert.rejects(typesafeJudge("k-secret", denied)({}, {}), (e) => e instanceof Error && e.message === "TypeSafe 401");
});

test("isPublic: only an explicit private:false counts", () => {
  const io = (/** @type {string} */ body) => ({ gh: () => body, git: () => "", judge: async () => ({}) });
  assert.equal(isPublic(io(JSON.stringify({ private: false })), "o/r"), true);
  assert.equal(isPublic(io(JSON.stringify({ private: true })), "o/r"), false);
  assert.equal(isPublic(io("{}"), "o/r"), false, "a missing field is not public");
  assert.equal(isPublic({ gh: () => { throw new Error("404"); }, git: () => "", judge: async () => ({}) }, "o/r"), null);
});

test("CLI: usage error exits 2; no key skips and exits 0", () => {
  const bad = spawnSync(process.execPath, [SCRIPT, "requirements", "--repo", "o/r"], { encoding: "utf8" });
  assert.equal(bad.status, 2);
  const dir = mkdtempSync(join(tmpdir(), "jev-check-"));
  const env = { ...process.env, TYPESAFE_API: "", TYPESAFE_API_KEY: "" };
  const r = spawnSync(process.execPath, [SCRIPT, "requirements", "--repo", "o/r", "--pr", "1", "--out", join(dir, "o.json")], { encoding: "utf8", env, cwd: dir });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), "jev-check requirements: skipped: no TypeSafe key (TYPESAFE_API)");
  const off = spawnSync(process.execPath, [SCRIPT, "requirements", "--repo", "o/r", "--pr", "1", "--out", join(dir, "o.json")], { encoding: "utf8", env: { ...env, JEV_CHECK: "off", TYPESAFE_API: "would-be-used" }, cwd: dir });
  assert.equal(off.status, 0);
  assert.equal(off.stdout.trim(), "jev-check requirements: off (JEV_CHECK=off)");
  const written = JSON.parse(readFileSync(join(dir, "o.json"), "utf8"));
  assert.equal(written.pr, 1, "the result file is written when off, for post-outcome.sh's gate");
  assert.equal(written.off, true);
});
