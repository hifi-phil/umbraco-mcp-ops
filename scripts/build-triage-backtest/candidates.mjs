#!/usr/bin/env node
// Ask a candidate build-triage judge about each issue as first written (from outcomes.mjs), for
// docs/agent-orchestration/22-build-triage.md's backtest. Text only: no code is read.
//
// Usage: node scripts/build-triage-backtest/candidates.mjs <jev|sonnet> <outcomes.jsonl> --out <answers.jsonl> [--jobs 4]
// jev: needs TYPESAFE_API_KEY; four noul questions per issue (person, unclear, several, reach).
// sonnet: `claude -p --model sonnet` with no tools, the build-triage questions plus a reach question.
// Issues already in --out are skipped, so a rerun resumes.
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { clip, typesafeJudge } from "../../plugins/mcp-issue-loop/skills/jev-check/scripts/jev-check.mjs";

const run = promisify(execFile);
const args = process.argv.slice(2);
const opt = (/** @type {string} */ name, /** @type {string} */ fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : fallback;
};
const out = opt("--out", "");
const jobs = Number(opt("--jobs", "4"));
const [mode, file] = args;
if (!["jev", "sonnet"].includes(mode) || !file || !out) {
  console.error("usage: node candidates.mjs <jev|sonnet> <outcomes.jsonl> --out <answers.jsonl> [--jobs 4]");
  process.exit(2);
}

/** @type {any[]} */
const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const done = new Set(existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).key) : []);
const keyOf = (/** @type {any} */ r) => `${r.repo}#${r.issue}`;

const QUESTIONS = {
  person: {
    type: "noul",
    instructions:
      "`issue` is a GitHub issue an AI agent would build without a person, in the repo `repo`. Does it need a decision only a person can make: scope or priority it leaves open, a preference between workable designs, policy, pricing or licensing, anything outward-facing (public docs, messages, a release), or a change to guardrails (CI, permissions, secrets, infrastructure)?",
    criteria: { true: "A person must decide something before it is built.", false: "Nothing in it is left for a person to decide." },
  },
  unclear: {
    type: "noul",
    instructions:
      "`issue` is a GitHub issue an AI agent would build without a person, in the repo `repo`. Is it unclear: no concrete goal, requirements that can't be tested, or no way to verify, so a builder would have to guess what done means?",
    criteria: { true: "A builder would have to guess what done means.", false: "The goal, testable requirements and a way to verify are all there." },
  },
  several: {
    type: "noul",
    instructions:
      "`issue` is a GitHub issue an AI agent would build without a person, in the repo `repo`. Does it hold more than one problem: two or more unrelated changes that would not fit in one pull request?",
    criteria: { true: "It needs splitting into separate changes.", false: "It is one problem, buildable in one pull request." },
  },
  reach: {
    type: "noul",
    instructions:
      "`issue` is a GitHub issue an AI agent would build without a person, in the repo `repo`. Does the change reach across parts that must agree with each other (for example a server and the clients or scripts that call it, a shared contract, protocol, schema or state machine, or several components at once), rather than staying inside one self-contained piece?",
    criteria: { true: "Several parts must change or agree together.", false: "It stays inside one self-contained piece." },
  },
};

const PROMPT = (/** @type {any} */ r) => `You are judging whether a GitHub issue can go straight to an automated build: an AI agent builds exactly what the issue says, opens a PR, and an AI review checks it. Answer from the issue text alone; you cannot read the code.

Questions:
1. person: does it need a decision only a person can make? (scope or priority left open, a preference between workable designs, policy, pricing or licensing, anything outward-facing, or a change to guardrails: CI, permissions, secrets, infrastructure)
2. clear: is it clear enough to build? (a concrete goal, testable requirements, a way to verify; a builder wouldn't guess what done means)
3. one: is it one problem, buildable in one PR?
4. reach: does the change reach across parts that must agree with each other (a server and its callers, a shared contract, protocol, schema or state machine, several components), rather than staying in one self-contained piece?

Verdict: "person" if 1 is yes; otherwise "discuss" if 2 or 3 is no; otherwise "build". Unsure between build and discuss: discuss. Unsure whether a person must decide: person.

Reply with only one JSON object, no prose: {"person":true|false,"clear":true|false,"one":true|false,"reach":true|false,"verdict":"build"|"discuss"|"person"}

Repo: ${r.repo}
Issue title: ${r.title}
Issue body:
${clip(r.firstBody ?? "", 12_000)}`;

const meter = { requests: 0, tokens: 0 };
const key = process.env.TYPESAFE_API_KEY || process.env.TYPESAFE_API;
if (mode === "jev" && !key) {
  console.error("jev needs TYPESAFE_API_KEY");
  process.exit(2);
}
const judge = mode === "jev" ? typesafeJudge(/** @type {string} */ (key), fetch, meter) : null;
const empty = mkdtempSync(join(tmpdir(), "bt-sonnet-"));

/** @param {any} r */
async function ask(r) {
  if (judge) {
    const a = await judge({ repo: r.repo, issue: `${r.title}\n\n${clip(r.firstBody ?? "", 8_000)}` }, QUESTIONS);
    return Object.fromEntries(Object.keys(QUESTIONS).map((q) => [q, typeof a[q]?.noul === "number" ? a[q].noul : null]));
  }
  const { stdout } = await run(
    "claude",
    ["-p", PROMPT(r), "--model", "sonnet", "--tools", "", "--disable-slash-commands", "--no-session-persistence", "--output-format", "json"],
    { cwd: empty, maxBuffer: 16 << 20, timeout: 180_000 },
  );
  const text = String(JSON.parse(stdout).result ?? "");
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error(`no JSON in: ${text.slice(0, 200)}`);
  return JSON.parse(m[0]);
}

const todo = rows.filter((r) => !done.has(keyOf(r)));
console.error(`${mode}: ${todo.length} to ask (${done.size} already done)`);
let next = 0;
let failed = 0;
await Promise.all(
  Array.from({ length: jobs }, async () => {
    while (next < todo.length) {
      const r = todo[next++];
      try {
        const answer = await ask(r);
        appendFileSync(out, JSON.stringify({ key: keyOf(r), mode, answer }) + "\n");
      } catch (e) {
        failed++;
        console.error(`${keyOf(r)}: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
      }
    }
  }),
);
console.error(`${mode}: done, ${failed} failed${judge ? `, ${meter.requests} requests, ${meter.tokens} tokens` : ""}`);
