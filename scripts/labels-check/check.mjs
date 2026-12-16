#!/usr/bin/env node
// Every label and outcome the skills name must exist. Labels are spelled once, in
// graph/constants/labels.ts, and outcomes and events in graph/outcomes.ts and
// graph/constants/events.ts; TypeScript imports them, but skills, agent files, scripts and
// CLAUDE.md can't, so a rename or a typo there goes unnoticed until a loop acts on it.
// This reads the backticked label-like (`ai-…`, `auto-…`, `ready-for-…`, `merge-…`, `pr-…`)
// and outcome-like (`review_…`, `build_…`, …) names in those files and fails on any that
// isn't defined, isn't a skill, agent or plugin name, and isn't in ALLOWED below.
// docs/ is left out: the design docs record old spellings on purpose.
// Usage: node scripts/labels-check/check.mjs   (exit 1 on an unknown name)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** @param {string} path */
const read = (path) => readFileSync(path, "utf8");

const labels = new Set([...read("graph/constants/labels.ts").matchAll(/^\s+[A-Z_]+: "([a-z-]+)",/gm)].map((m) => m[1]));
const outcomes = new Set([
  ...[...read("graph/outcomes.ts").matchAll(/outcome: "([a-z_]+)"/g)].map((m) => m[1]),
  ...[...read("graph/constants/events.ts").matchAll(/^\s+[A-Z_]+: "([a-z_]+)",/gm)].map((m) => m[1]),
]);

// An empty set means the definitions moved or changed shape: fail rather than check nothing.
if (labels.size === 0 || outcomes.size === 0) {
  console.error("labels check: couldn't read the labels or outcomes from graph/; update this script's patterns");
  process.exit(2);
}

const files = execFileSync("git", ["ls-files", "plugins/*.md", "plugins/*.sh", "plugins/*.yml", "CLAUDE.md"], { encoding: "utf8" })
  .split("\n")
  .filter((f) => f && !f.includes("/evals/"));

// Skill, agent and plugin names look like labels (`merge-flow`, `auto-release-loop`).
const names = new Set(
  execFileSync("git", ["ls-files", "plugins"], { encoding: "utf8" })
    .split("\n")
    .flatMap((f) => {
      const m = /^plugins\/([^/]+)\/(?:skills\/([^/]+)\/|agents\/([^/]+)\.md$)?/.exec(f);
      return m ? [m[1], m[2], m[3]].filter(Boolean) : [];
    }),
);

/** Names that aren't labels or outcomes, each with why. @type {Record<string, string>} */
const ALLOWED = {
  "pr-review-toolkit": "Anthropic's reviewer plugin",
  "pr-test-analyzer": "a pr-review-toolkit agent",
  "ai-discussion": "route-event.sh's example of a substring that mustn't match ai-discussing",
  merge_method: "a field of release_approved",
  merge_pull_request: "a GitHub MCP tool",
};

const LABEL_LIKE = /`((?:ai|auto|ready-for|merge|pr)-[a-z]+(?:-[a-z]+)*)`/g;
const OUTCOME_LIKE = /`((?:build|release|review|rework|merge|discussion)_[a-z_]+)`/g;

/** @type {string[]} */
const unknown = [];
for (const file of files) {
  read(file).split("\n").forEach((line, i) => {
    for (const m of line.matchAll(LABEL_LIKE)) {
      if (!labels.has(m[1]) && !names.has(m[1]) && !(m[1] in ALLOWED)) unknown.push(`${file}:${i + 1}: label \`${m[1]}\``);
    }
    for (const m of line.matchAll(OUTCOME_LIKE)) {
      if (!outcomes.has(m[1]) && !(m[1] in ALLOWED)) unknown.push(`${file}:${i + 1}: outcome or event \`${m[1]}\``);
    }
  });
}

if (unknown.length) {
  console.error(`${unknown.length} unknown label or outcome names (labels: graph/constants/labels.ts; outcomes and events: graph/outcomes.ts, graph/constants/events.ts):`);
  for (const u of unknown) console.error(`  ${u}`);
  process.exit(1);
}
console.log(`labels check: ok (${files.length} files, ${labels.size} labels, ${outcomes.size} outcomes and events)`);
