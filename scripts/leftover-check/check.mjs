#!/usr/bin/env node
// Leftover text: names a change removes that the rest of the repo still uses. It automates
// the build loop's pre-PR check 1 (leftovers far from the diff were what slipped through).
// A name is a backticked token (`ai-reviewing`, `post-outcome.sh`, `review_findings`) or a
// step heading (`## Step 3 — post the review`) on a line the diff removes. It counts as
// removed only when the change took it out of every file it touched (a line that merely
// stops mentioning `graph/` removes nothing) and it isn't the path of a file that still
// exists. Each removed name still found by `git grep -F` at HEAD elsewhere, outside the
// files kept as history, is reported with where it was found.
// Usage: node scripts/leftover-check/check.mjs <base> [head]   (prints `file:line` hits;
//        exit 0 always: report-only)
import { execFileSync } from "node:child_process";

const [base, head = "HEAD"] = process.argv.slice(2);
if (!base) {
  console.error("usage: node check.mjs <base> [head]");
  process.exit(2);
}

/** @param {string[]} args */
const git = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 26 });

// Text where a removed name is expected to stay: history, changelogs, the eval answer keys.
const KEEP = /^(docs\/|CHANGELOG\.md$|.*\/CHANGELOG\.md$|plugins\/mcp-issue-loop\/evals\/review\/(recordings|cases\.json|mined\.json))/;
// Too short or too generic to mean one thing.
const GENERIC = /^(.{0,3}|true|false|null|none|main|dev|HEAD|npm( \w+)?|git( \w+)?|gh( \w+)?)$/;

const diff = git(["diff", "--no-renames", "-U0", base, head, "--", ".", ":(exclude)package-lock.json"]);
/** @type {Set<string>} */
const removed = new Set();
/** @type {Set<string>} */
const added = new Set();
const NAME = /`([^`\n]{4,60})`|^#{1,4}\s+(Step \d+[^\n]*)$/g;
for (const line of diff.split("\n")) {
  if (/^(---|\+\+\+) /.test(line)) continue;
  const sign = line[0];
  if (sign !== "-" && sign !== "+") continue;
  for (const m of line.slice(1).matchAll(NAME)) {
    const name = (m[1] ?? m[2] ?? "").trim();
    if (name && !GENERIC.test(name)) (sign === "-" ? removed : added).add(name);
  }
}
const touched = git(["diff", "--name-only", "--no-renames", "--diff-filter=d", base, head]).split("\n").filter(Boolean);
const paths = git(["ls-tree", "-r", "--name-only", head]).split("\n");
/** @param {string} name */
const stillInTouched = (name) => {
  if (!touched.length) return false;
  try {
    git(["grep", "-q", "-F", "-e", name, head, "--", ...touched]);
    return true;
  } catch {
    return false;
  }
};
// A name the change adds back, still uses in a file it touched, or that names a file that
// still exists, is a move or an edit, not a removal.
const gone = [...removed].filter(
  (n) => !added.has(n) && !paths.some((p) => p === n || p.endsWith(`/${n}`) || p.startsWith(`${n.replace(/\/$/, "")}/`)) && !stillInTouched(n),
);

/** @type {string[]} */
const hits = [];
for (const name of gone) {
  let out = "";
  try {
    out = git(["grep", "-n", "-F", "-e", name, head, "--", "."]);
  } catch {
    continue; // no match: nothing left behind
  }
  for (const hit of out.split("\n").filter(Boolean)) {
    const rest = hit.slice(head.length + 1); // drop "<head>:"
    const file = rest.slice(0, rest.indexOf(":"));
    if (KEEP.test(file)) continue;
    hits.push(`${rest.slice(0, 200)}  ← \`${name}\``);
    // In CI, also an annotation on the line that still uses the name.
    if (process.env.GITHUB_ACTIONS) {
      const line = rest.slice(file.length + 1, rest.indexOf(":", file.length + 1));
      console.log(`::warning file=${file},line=${line},title=leftover::Still uses \`${name}\`, which this change removed elsewhere`);
    }
  }
}

console.log(`leftover check: ${gone.length} names removed, ${hits.length} places still use them`);
for (const h of hits) console.log(`  ${h}`);
