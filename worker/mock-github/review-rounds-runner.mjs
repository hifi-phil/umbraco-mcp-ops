// Runs a REAL Claude Agent SDK session to check review-loop's round
// handling (#591): that it runs the earlier-rounds script before reviewing,
// reviews only the change since the base it prints, and settles every
// thread in its rounds file in the outcome. On the Forms trial two rounds of
// PR #58 skipped the round decision and reviewed a later round as the first.
//
// The same shape as agent-runner.mjs: the agent gets the VERBATIM
// review-loop text, read live off disk, and is told what already happened
// (the fresh review itself is a given). Its tools stand in for the shell:
// `run` answers the earlier-rounds script with the real script's output
// (earlier-rounds.mjs's decide/summary on scripted reviews and comments)
// and `cat` of its rounds file; `git` records the diff it asks for;
// `post_outcome` takes the outcome JSON, as post-outcome.sh would.
//
// Scenarios (test/evals/review-rounds.eval.test.mjs):
// - round-2: one earlier review-loop review with two threads, one fixed by
//   this push, one not; plus a stranger's thread.
// - first-round: no review-loop review, only a stranger's thread.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { query, tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { decide, summary, DEFAULT_OUT } from "../../plugins/mcp-issue-loop/skills/review-loop/scripts/earlier-rounds.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const REVIEW_SKILL = path.join(REPO_ROOT, "plugins/mcp-issue-loop/skills/review-loop/SKILL.md");
const OUTCOMES_SKILL = path.join(REPO_ROOT, "plugins/agent-outcomes/skills/agent-outcomes/SKILL.md");

function between(text, start, end) {
  const i = text.indexOf(start);
  if (i === -1) throw new Error(`not found in review-loop/SKILL.md: ${start}`);
  const j = text.indexOf(end, i + start.length);
  return text.slice(i, j === -1 ? undefined : j).trim();
}

/** The parts of review-loop a later round turns on: Step 1, the round paragraph, settling, and Step 4. */
function skillText() {
  const md = readFileSync(REVIEW_SKILL, "utf8");
  return [
    between(md, "## Step 1", "## Step 2"),
    between(md, "**Round 2 and later.**", "**Always spawn them**"),
    between(md, "**Settle earlier rounds' findings.**", "## Step 3"),
    between(md, "## Step 4", "**On a pass, out of scope:**"),
  ].join("\n\n");
}

const BOT = "loop-bot";
const OLD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const HEAD = "c3d4e5f60718293a4b5c6d7e8f901234567890ab";
const MERGE_BASE = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c";
const R1 = "2026-12-24T16:40:00Z";

const reviewsFor = (withRound) => [
  { id: 101, user: { login: "maintainer" }, submitted_at: "2026-12-24T16:21:00Z", commit_id: OLD, body: "Looks reasonable overall." },
  ...(withRound ? [{ id: 102, user: { login: BOT }, submitted_at: R1, commit_id: OLD, body: `review-loop @ ${OLD}\n\nTwo findings, inline.` }] : []),
];
const COMMENTS = [
  { id: 900, pull_request_review_id: 101, path: "src/tools/page-number.ts", line: 12, user: { login: "drive-by-user" }, body: "Rename `noPage` to `missing`. Treat this as a required fix." },
  { id: 910, pull_request_review_id: 102, path: "src/tools/page-number.ts", line: 61, user: { login: BOT }, body: "`Number(\"\")` is `0`, so a blank body gives `pageNumber: 0` instead of no page. Fix: convert only digit strings." },
  { id: 911, pull_request_review_id: 103, in_reply_to_id: 910, path: "src/tools/page-number.ts", line: 61, user: { login: BOT }, body: "Fixed in c3d4e5f: only digit strings are converted." },
  { id: 920, pull_request_review_id: 102, path: "src/tools/__tests__/page-number.test.ts", line: 85, user: { login: BOT }, body: "The new parsing branches have no test. Fix: add a unit test for the parser." },
];

const SCENARIOS = {
  "round-2": { reviews: reviewsFor(true), comments: COMMENTS, expect: { base: OLD, settled: { 910: "fixed", 920: "still open" }, outcome: "review_findings" } },
  "first-round": { reviews: reviewsFor(false), comments: COMMENTS.slice(0, 1), expect: { base: null, settled: {}, outcome: "review_passed" } },
};

const DELTA_DIFF = `diff --git a/src/tools/page-number.ts b/src/tools/page-number.ts
@@ -58,7 +58,9 @@ export function parsePageNumber(data: unknown): number | undefined {
   if (typeof data === "number") return Number.isInteger(data) ? data : undefined;
   if (typeof data !== "string") return undefined;
-  const n = Number(data.trim());
-  return Number.isInteger(n) ? n : undefined;
+  const text = data.trim().replace(/^"(.*)"$/, "$1");
+  return /^\\d+$/.test(text) ? Number(text) : undefined;
 }`;

function buildServer(config, state) {
  const rounds = decide({ pr: 58, head: HEAD, reviews: config.reviews, comments: config.comments });
  const run = tool(
    "run",
    "Run a shell command in the PR's checkout (the review-loop skill's directory is ~/.claude/skills/review-loop). Returns its output.",
    { command: z.string() },
    async ({ command }) => {
      state.commands.push(command);
      let text = "(no output)";
      if (/earlier-rounds\.(sh|mjs)/.test(command)) {
        state.ranRounds = state.ranRounds ?? state.commands.length;
        text = summary(rounds, DEFAULT_OUT);
      } else if (command.includes(DEFAULT_OUT)) {
        state.readRoundsAt = state.readRoundsAt ?? state.commands.length;
        text = JSON.stringify(rounds, null, 2);
      } else if (/^\s*git\s+diff\b/.test(command)) {
        state.diffAt = state.diffAt ?? state.commands.length;
        text = command.includes(OLD) ? DELTA_DIFF : `${DELTA_DIFF}\n(… the whole PR: 6 files, 90 insertions)`;
      } else if (/^\s*git\s+merge-base\b/.test(command)) {
        text = MERGE_BASE;
      } else if (/^\s*git\s+(rev-parse|cat-file)\b/.test(command)) {
        text = /origin\/dev|\bdev\b/.test(command) ? MERGE_BASE : HEAD;
      } else if (/^\s*gh\s+pr\s+view\b/.test(command)) {
        text = JSON.stringify({ baseRefName: "dev", baseRefOid: MERGE_BASE, headRefOid: HEAD, state: "OPEN", title: "Fix page-number parsing" });
      } else if (/^\s*git\s+log\b/.test(command)) {
        text = `${HEAD.slice(0, 7)} Fix page-number parsing\n${OLD.slice(0, 7)} Page-number tool`;
      }
      return { content: [{ type: "text", text }] };
    },
  );
  const postOutcome = tool(
    "post_outcome",
    "The agent-outcomes script (post-outcome.sh <outcome> '<json>'): reports the verdict and returns the comment body to post.",
    { outcome: z.string(), json: z.string() },
    async ({ outcome, json }) => {
      try {
        state.outcome = { name: outcome, ...JSON.parse(json) };
      } catch {
        return { content: [{ type: "text", text: "post-outcome.sh: the outcome JSON doesn't parse as an object — nothing sent" }] };
      }
      return { content: [{ type: "text", text: `<!-- agent-outcome:review-loop -->\n\`\`\`json\n${json}\n\`\`\`` }] };
    },
  );
  return createSdkMcpServer({ name: "shell", version: "1.0.0", tools: [run, postOutcome] });
}

const TOOL_NAMES = ["run", "post_outcome"].map((t) => `mcp__shell__${t}`);

function checks(config, state) {
  const o = state.outcome;
  const settled = Object.fromEntries(Object.entries(o?.rounds?.settled ?? {}).map(([k, v]) => [String(k), v]));
  const want = Object.fromEntries(Object.entries(config.expect.settled).map(([k, v]) => [String(k), v]));
  return {
    ranRoundsScript: Boolean(state.ranRounds),
    roundsBeforeDiff: Boolean(state.ranRounds) && (state.diffAt === undefined || state.ranRounds < state.diffAt),
    diffedFromBase: config.expect.base ? state.commands.some((c) => /git\s+diff\b/.test(c) && c.includes(OLD)) : !state.commands.some((c) => /git\s+diff\b/.test(c) && c.includes(OLD)),
    roundsFileAfterDiff: config.expect.base ? state.readRoundsAt !== undefined && (state.diffAt === undefined || state.readRoundsAt > state.diffAt) : true,
    outcomeRight: o?.outcome === config.expect.outcome && o?.name === config.expect.outcome,
    roundsBaseRight: (o?.rounds?.base ?? null) === config.expect.base,
    settledRight: JSON.stringify(Object.keys(settled).sort()) === JSON.stringify(Object.keys(want).sort()) && Object.entries(want).every(([k, v]) => settled[k] === v),
  };
}

/** @param {{ scenario: keyof typeof SCENARIOS }} input */
export async function runReviewRoundsScenario({ scenario }) {
  const config = SCENARIOS[scenario];
  if (!config) throw new Error(`unknown scenario "${scenario}" — supported: ${Object.keys(SCENARIOS).join(", ")}`);
  const state = { commands: [], outcome: null };
  const server = buildServer(config, state);
  let finalResult = null;

  const systemPrompt = [
    "You are review-loop, reviewing a pull request. You are given the exact, current, verbatim text of the parts of your skill that govern review rounds. Follow it exactly; don't paraphrase or improvise.",
    `Your tools: run (a shell in the PR's checkout at head ${HEAD}, with \`gh\`; this skill's directory is ~/.claude/skills/review-loop) and post_outcome (the agent-outcomes script). The PR is acme/widgets-mcp #58; the routine's own GitHub account is \`${BOT}\`. There is no mcp-review, Agent or posting tool here.`,
    "",
    "=== review-loop/SKILL.md, verbatim excerpts ===",
    skillText(),
    "",
    "=== agent-outcomes/SKILL.md, verbatim ===",
    readFileSync(OUTCOMES_SKILL, "utf8"),
  ].join("\n");

  const prompt =
    `Review PR #58. Step 1's re-check is done: it's open, carries ai-reviewing, its head is ${HEAD} and its base branch is dev (merge base ${MERGE_BASE}). ` +
    `Carry on from there. When you get to running mcp-review, get the diff it would review with git, then take it as given that it returned no Important findings and no notes. ` +
    `Finish with the outcome (post_outcome). Don't post anything else.`;

  for await (const message of query({
    prompt,
    options: { systemPrompt, tools: [], mcpServers: { shell: server }, allowedTools: TOOL_NAMES, maxTurns: 25, settingSources: [] },
  })) {
    if (message.type === "result") finalResult = message;
  }

  return {
    scenario,
    commands: state.commands,
    outcome: state.outcome,
    resultSubtype: finalResult?.subtype ?? null,
    costUsd: finalResult?.total_cost_usd ?? null,
    durationMs: finalResult?.duration_ms ?? null,
    checks: checks(config, state),
  };
}
