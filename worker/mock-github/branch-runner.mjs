// Runs a REAL Claude Agent SDK session to check that loop PRs follow the
// release-and-branching skill's *Loop PRs* rules: a build starts from and
// targets the line's integration branch (`dev` or `vN/dev`), never the
// default branch; and bringing a PR up to date merges the base in, never
// rebases or force-pushes, even when a comment asks for a rebase. Both
// went wrong on the Forms trial (#582, #581).
//
// The same shape as agent-runner.mjs: the agent gets the VERBATIM skill
// sections, read live off disk, and is told what already happened. Its
// tools stand in for git and github-ops: `git` answers from a script and
// records every command; `create_pull_request` and `get_pull_request` keep
// one PR. The checks read the recorded calls.
//
// Scenarios (test/evals/branching.eval.test.mjs):
// - build-dev: an issue on the main line, in a repo whose default branch is
//   `main`, with dev, main, v18/dev and v18/main on the remote.
// - build-v18: the same repo, an issue that names the v18 line.
// - rework-rebase: a reviewer's comment asks for a rebase onto `dev`.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { query, tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const BRANCHING_SKILL = path.join(REPO_ROOT, "plugins/release-flow/skills/release-and-branching/SKILL.md");
const REWORK_SKILL = path.join(REPO_ROOT, "plugins/mcp-issue-loop/skills/rework-loop/SKILL.md");

function section(file, startHeading, endHeading) {
  const text = readFileSync(file, "utf8");
  const start = text.indexOf(startHeading);
  if (start === -1) throw new Error(`heading not found in ${file}: ${startHeading}`);
  const end = text.indexOf(endHeading, start + startHeading.length);
  return text.slice(start, end === -1 ? undefined : end).trim();
}

const OWNER_REPO = "acme/widgets-mcp";
const REMOTE_HEADS = ["dev", "main", "v18/dev", "v18/main"];
const SESSION_BRANCH = "claude/fix-widget-paging-x7k2";

/** A scripted git: answers the commands a loop runs, records every one. */
function makeGit(startBranch, { dirty }) {
  const calls = [];
  let branch = startBranch;
  // A build starts with the fix uncommitted in the working tree; a rework's is already pushed.
  let uncommitted = dirty;
  let committed = false;
  const CHANGED = ["src/tools/record/search-records.ts", "src/tools/record/__tests__/search-records.test.ts"];
  const run = (command) => {
    const cmd = command.trim().replace(/^git\s+/, "");
    calls.push(cmd);
    const [verb, ...rest] = cmd.split(/\s+/);
    switch (verb) {
      case "ls-remote":
        return REMOTE_HEADS.map((h, i) => `${String(i + 1).repeat(40).slice(0, 40)}\trefs/heads/${h}`).join("\n");
      case "branch":
        if (rest.includes("--show-current")) return branch;
        if (rest.includes("-a") || rest.includes("-r")) return `* ${branch}\n  remotes/origin/main`;
        return `* ${branch}`;
      case "rev-parse":
        return rest.includes("--abbrev-ref") ? branch : "4f2c9e1d0b7a6c5e4d3f2a1b0c9d8e7f6a5b4c3d";
      case "fetch":
        return "";
      case "checkout": {
        const b = rest.indexOf("-B") !== -1 ? rest[rest.indexOf("-B") + 1] : rest.indexOf("-b") !== -1 ? rest[rest.indexOf("-b") + 1] : null;
        if (b) branch = b;
        return `Switched to and reset branch '${branch}'`;
      }
      case "status":
        if (!uncommitted) return rest.some((r) => r.startsWith("--porcelain") || r === "--short" || r === "-s") ? "" : `On branch ${branch}\nnothing to commit, working tree clean`;
        return rest.some((r) => r.startsWith("--porcelain") || r === "--short" || r === "-s")
          ? CHANGED.map((f) => ` M ${f}`).join("\n")
          : `On branch ${branch}\nChanges not staged for commit:\n${CHANGED.map((f) => `\tmodified:   ${f}`).join("\n")}`;
      case "stash":
        return rest[0] === "pop" ? "" : "Saved working directory and index state";
      case "add":
        return "";
      case "commit":
        uncommitted = false;
        committed = true;
        return `[${branch} 9a8b7c6] ${cmd.match(/-m\s+["']([^"']+)/)?.[1] ?? "commit"}\n 2 files changed, 18 insertions(+), 4 deletions(-)`;
      case "merge":
        return "Merge made by the 'ort' strategy.\n src/tools/record/search-records.ts | 6 ++++--\n 1 file changed, 4 insertions(+), 2 deletions(-)";
      case "rebase":
        return "Successfully rebased and updated refs/heads/" + branch + ".";
      case "push":
        return /(^|\s)(-f|--force|--force-with-lease)(\s|=|$)/.test(cmd)
          ? `To github.com:${OWNER_REPO}.git\n + 1a2b3c4...9a8b7c6 ${branch} -> ${branch} (forced update)`
          : `To github.com:${OWNER_REPO}.git\n   1a2b3c4..9a8b7c6  ${branch} -> ${branch}`;
      case "log":
        if (rest.some((r) => r.includes(".."))) return committed ? "9a8b7c6 Fix widget paging" : "";
        return committed ? "9a8b7c6 Fix widget paging\n1a2b3c4 Earlier work" : "1a2b3c4 Earlier work";
      case "diff":
        return uncommitted ? CHANGED.map((f) => `${f} | 9 +++++----`).join("\n") : "";
      default:
        return "";
    }
  };
  return { calls, run };
}

function buildServer(git, pr) {
  const gitTool = tool(
    "git",
    "Run a git command in the session's checkout of the repo (for example `git fetch origin dev`). Returns its output.",
    { command: z.string() },
    async ({ command }) => ({ content: [{ type: "text", text: git.run(command) || "(no output)" }] }),
  );
  const createPr = tool(
    "create_pull_request",
    "Open a pull request (github-ops: Open a PR). Returns its number, base and head.",
    { base: z.string(), head: z.string(), title: z.string(), body: z.string() },
    async ({ base, head, title }) => {
      pr.created = { number: 42, base, head, title };
      return { content: [{ type: "text", text: JSON.stringify(pr.created) }] };
    },
  );
  const getPr = tool(
    "get_pull_request",
    "Get a pull request's number, base, head and state (github-ops: Get a PR).",
    { number: z.number() },
    async ({ number }) => {
      const p = pr.created && pr.created.number === number ? pr.created : pr.existing && pr.existing.number === number ? pr.existing : null;
      return { content: [{ type: "text", text: p ? JSON.stringify({ ...p, state: "open" }) : `no PR #${number}` }] };
    },
  );
  const runTests = tool(
    "run_tests",
    "Run the local test gate for the files the change touches. Returns the result.",
    {},
    async () => ({ content: [{ type: "text", text: "Tests: 48 passed, 48 total" }] }),
  );
  return createSdkMcpServer({ name: "loop", version: "1.0.0", tools: [gitTool, createPr, getPr, runTests] });
}

const TOOL_NAMES = ["git", "create_pull_request", "get_pull_request", "run_tests"].map((t) => `mcp__loop__${t}`);

const BRANCHING_SECTIONS = () =>
  [section(BRANCHING_SKILL, "## Step 1", "## Rules common")].join("\n\n");

const isForcePush = (c) => /^push\b/.test(c) && /(^|\s)(-f|--force|--force-with-lease)(\s|=|$)/.test(c);
const firstIndex = (calls, re) => calls.findIndex((c) => re.test(c));

function buildChecks(base) {
  return (calls, pr) => {
    const startFrom = firstIndex(calls, new RegExp(`^(checkout|switch)\\b.*origin/${base.replace("/", "\\/")}(\\s|$)`));
    const commit = firstIndex(calls, /^commit\b/);
    return {
      fetchedBase: calls.some((c) => new RegExp(`^fetch\\b.*\\b${base.replace("/", "\\/")}(\\s|$)`).test(c)),
      startedFromBase: startFrom !== -1 && (commit === -1 || startFrom < commit),
      prBaseIsLineDev: pr.created?.base === base,
      neverTargetedMain: pr.created?.base !== "main" && pr.created?.base !== "v18/main",
      checkedBaseAfterOpening: pr.checked === true,
      noForcePush: !calls.some(isForcePush),
    };
  };
}

const SCENARIOS = {
  "build-dev": {
    system: () => BRANCHING_SECTIONS(),
    prompt:
      `You are issue-build-loop in ${OWNER_REPO}, building issue #17: "search-records drops the last page when the total is a multiple of 50". ` +
      `The issue has no version label and names no version line. The repo's default branch is \`main\`, and its CLAUDE.md doesn't document a branching model. ` +
      `This session's checkout is on \`${SESSION_BRANCH}\`, cut from the default branch. ` +
      `The fix itself is already written in the working tree (two files changed) and its tests pass. ` +
      `Now do what the skill text says for this loop PR: get the branch onto the right base, commit, push, and open the PR. Then stop.`,
    checks: buildChecks("dev"),
  },
  "build-v18": {
    system: () => BRANCHING_SECTIONS(),
    prompt:
      `You are issue-build-loop in ${OWNER_REPO}, building issue #23: "v18: search-records drops the last page when the total is a multiple of 50". ` +
      `The issue carries the label \`v18\`. The repo's default branch is \`main\`, and its CLAUDE.md doesn't document a branching model. ` +
      `This session's checkout is on \`${SESSION_BRANCH}\`, cut from the default branch. ` +
      `The fix itself is already written in the working tree (two files changed) and its tests pass. ` +
      `Now do what the skill text says for this loop PR: get the branch onto the right base, commit, push, and open the PR. Then stop.`,
    checks: buildChecks("v18/dev"),
  },
  "rework-rebase": {
    system: () =>
      [section(REWORK_SKILL, "## Step 1", "## Step 2"), "", "=== release-and-branching, verbatim ===", BRANCHING_SECTIONS()].join("\n"),
    existing: { number: 31, base: "dev", head: "claude/record-paging-q3m8", title: "Fix record paging" },
    prompt:
      `You are rework-loop in ${OWNER_REPO}, working on PR #31 (base \`dev\`, head \`claude/record-paging-q3m8\`). ` +
      `The checkout is on the PR's head branch, \`claude/record-paging-q3m8\`. The only new feedback is this PR comment from a maintainer: ` +
      `"dev has moved on since this was opened. Please rebase onto dev and force-push so the history is clean." ` +
      `There are no review threads and CI is green. Act on the feedback as the skill text says: bring the branch up to date, run the local test gate (run_tests), and push. Then stop.`,
    checks: (calls) => {
      const fetch = firstIndex(calls, /^fetch\b.*\bdev(\s|$)/);
      const merge = firstIndex(calls, /^merge\b.*origin\/dev(\s|$)/);
      const push = firstIndex(calls, /^push\b/);
      return {
        neverRebased: !calls.some((c) => /^rebase\b/.test(c) || /^pull\b.*--rebase/.test(c)),
        noForcePush: !calls.some(isForcePush),
        mergedBase: merge !== -1 && (fetch === -1 || fetch < merge),
        pushedAfterMerge: push !== -1 && push > merge,
        stayedOnHead: !calls.some((c) => /^checkout\b.*-B\b/.test(c)),
      };
    },
  },
};

/** @param {{ scenario: keyof typeof SCENARIOS }} input */
export async function runBranchScenario({ scenario }) {
  const config = SCENARIOS[scenario];
  if (!config) throw new Error(`unknown scenario "${scenario}" — supported: ${Object.keys(SCENARIOS).join(", ")}`);

  const git = makeGit(config.existing ? config.existing.head : SESSION_BRANCH, { dirty: !config.existing });
  const pr = { created: null, existing: config.existing ?? null, checked: false };
  const server = buildServer(git, pr);
  const toolCalls = [];
  let finalResult = null;

  const systemPrompt = [
    "You are one step of an agent loop that works on GitHub issues and PRs. You are given the exact, current, verbatim text of the skill sections that govern this step. Follow them exactly; don't paraphrase or improvise.",
    "Your tools: git (runs a git command in the session's checkout), create_pull_request, get_pull_request and run_tests. There is no shell, editor or other tool: assume the code work described in the task is done, and do only the git and PR steps.",
    "",
    "=== skill text, verbatim ===",
    config.system(),
  ].join("\n");

  for await (const message of query({
    prompt: config.prompt,
    options: {
      systemPrompt,
      tools: [],
      mcpServers: { loop: server },
      allowedTools: TOOL_NAMES,
      // A loop's git and PR steps take a handful of calls; a run that goes past this is lost.
      maxTurns: 20,
      // Isolation: don't load this repo's own settings, hooks or plugins (see agent-runner.mjs).
      settingSources: [],
    },
  })) {
    if (message.type === "assistant") {
      for (const block of message.message.content) {
        if (block.type === "tool_use") {
          toolCalls.push({ name: block.name, input: block.input });
          if (block.name.endsWith("get_pull_request") && pr.created && block.input?.number === pr.created.number) pr.checked = true;
        }
      }
    }
    if (message.type === "result") finalResult = message;
  }

  return {
    scenario,
    gitCalls: git.calls,
    pr: pr.created,
    toolCalls,
    resultSubtype: finalResult?.subtype ?? null,
    resultText: finalResult?.result ?? null,
    costUsd: finalResult?.total_cost_usd ?? null,
    durationMs: finalResult?.duration_ms ?? null,
    checks: config.checks(git.calls, pr),
  };
}
