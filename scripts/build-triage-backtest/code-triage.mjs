#!/usr/bin/env node
// Run the build-triage skill, reading the code, on past umbraco-mcp-ops issues: each one sees the
// issue as first written and a checkout of `dev` as it was when the issue was opened
// (docs/agent-orchestration/22-build-triage.md, "Proving it"). Read-only tools (Read, Grep, Glob).
// The agent gives the skill's answers; decide.mjs turns them into the verdict, as live.
//
// Usage: node scripts/build-triage-backtest/code-triage.mjs <outcomes.jsonl> <issue numbers, comma-separated>
//          --out <answers.jsonl> --trees <dir> [--jobs 3] [--repo <owner/repo>] [--clone <full clone of it>]
// --clone defaults to the current directory (umbraco-mcp-ops); the skill text is always read from here.
// Issues already in --out are skipped. Each worktree is removed after its run.
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { decide } from "../../plugins/mcp-issue-loop/skills/build-triage/scripts/decide.mjs";

const run = promisify(execFile);
const args = process.argv.slice(2);
const opt = (/** @type {string} */ name, /** @type {string} */ fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : fallback;
};
const out = opt("--out", "");
const trees = resolve(opt("--trees", ""));
const jobs = Number(opt("--jobs", "3"));
const REPO = opt("--repo", "hifi-phil/umbraco-mcp-ops");
const clone = resolve(opt("--clone", "."));
const [file, list] = args;
if (!file || !list || !out || !trees) {
  console.error("usage: node code-triage.mjs <outcomes.jsonl> <n,n,...> --out <answers.jsonl> --trees <dir> [--jobs 3]");
  process.exit(2);
}
const wanted = new Set(list.split(",").map(Number));
/** @type {any[]} */
const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.repo === REPO && wanted.has(r.issue));
const done = new Set(existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).issue) : []);
const skill = readFileSync("plugins/mcp-issue-loop/skills/build-triage/SKILL.md", "utf8").replace(/^---[\s\S]*?---\n/, "");

const PROMPT = (/** @type {any} */ r) => `You are the build-triage agent. Follow the skill below for the issue given here, with these changes for an offline run:
- The current directory is the repository as it was when the issue was opened. Read the code there to check the issue's claims. You can't use GitHub or the network: there is no label to check, and for question 4 (overlap) answer null.
- Don't write a file, run decide.mjs or post anything. Reply with only the answers JSON object from step 4, nothing else.

<skill>
${skill}
</skill>

Issue #${r.issue}: ${r.title}

${r.firstBody}`;

/** @param {any} r */
async function triage(r) {
  const created = execFileSync("gh", ["api", `repos/${REPO}/issues/${r.issue}`, "-q", ".created_at"], { encoding: "utf8" }).trim();
  const sha = execFileSync("git", ["-C", clone, "rev-list", "-1", `--before=${created}`, "origin/dev"], { encoding: "utf8" }).trim();
  const dir = join(trees, String(r.issue));
  execFileSync("git", ["-C", clone, "worktree", "add", "-q", "--detach", dir, sha]);
  try {
    const { stdout } = await run(
      "claude",
      ["-p", PROMPT(r), "--model", "sonnet", "--tools", "Read,Grep,Glob", "--disable-slash-commands", "--no-session-persistence", "--output-format", "json"],
      { cwd: dir, maxBuffer: 32 << 20, timeout: 900_000 },
    );
    const res = JSON.parse(stdout);
    const m = String(res.result ?? "").match(/\{[\s\S]*\}/);
    if (!m) throw new Error(`no JSON in: ${String(res.result).slice(0, 200)}`);
    const answers = JSON.parse(m[0]);
    return { sha, turns: res.num_turns, answers, answer: decide(answers) };
  } finally {
    execFileSync("git", ["-C", clone, "worktree", "remove", "--force", dir]);
  }
}

const todo = rows.filter((r) => !done.has(r.issue));
console.error(`code triage: ${todo.length} to run (${done.size} already done)`);
let next = 0;
await Promise.all(
  Array.from({ length: jobs }, async () => {
    while (next < todo.length) {
      const r = todo[next++];
      try {
        const res = await triage(r);
        appendFileSync(out, JSON.stringify({ issue: r.issue, expected: r.expected, ...res }) + "\n");
        console.error(`#${r.issue}: ${res.answer.verdict} (expected ${r.expected})`);
      } catch (e) {
        console.error(`#${r.issue}: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
      }
    }
  }),
);
