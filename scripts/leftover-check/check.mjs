#!/usr/bin/env node
// Leftover text: names a change removes that the rest of the repo still uses. It automates
// the build loop's pre-PR check 1 (leftovers far from the diff were what slipped through).
// A name is a backticked token (`ai-reviewing`, `post-outcome.sh`, `review_findings`) or a
// step heading (`## Step 3 — post the review`) on a line the diff removes. It counts as
// removed only when the change took it out of every file it touched (a line that merely
// stops mentioning `graph/` removes nothing) and it isn't the path of a file that still
// exists. Each removed name still found by `git grep -F` at HEAD elsewhere, outside the
// files kept as history, is reported with where it was found.
// Two more kinds of name, both scoped to plugins/ and docs/: a Markdown heading the diff
// removes from a file there without adding the same heading back anywhere, and a skill
// folder (plugins/*/skills/<name>/) the diff deletes or renames. Files under plugins/ and
// docs/ that still name the heading (in backticks, or a link to its anchor) or the skill
// (in backticks) are reported, history files included: docs/ is in scope on purpose.
// Usage: node scripts/leftover-check/check.mjs <base> [head]   (prints `file:line` hits;
//        exit 0 always: report-only)
import { execFileSync } from "node:child_process";
import { posix } from "node:path";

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

// Removed headings and skill folders, looked for under plugins/ and docs/ only.
const SCOPE = ["plugins/", "docs/"];
const inScope = (/** @type {string} */ f) => SCOPE.some((d) => f.startsWith(d));
/** @param {string} needle @param {(f: string) => boolean} skip @param {string} label
 *  @param {(file: string, text: string) => boolean} [keep] extra test on the matching line */
const report = (needle, skip, label, keep = () => true) => {
  let out = "";
  try {
    out = git(["grep", "-n", "-F", "-e", needle, head, "--", ...SCOPE]);
  } catch {
    return; // no match: nothing left behind
  }
  for (const hit of out.split("\n").filter(Boolean)) {
    const rest = hit.slice(head.length + 1);
    const file = rest.slice(0, rest.indexOf(":"));
    if (skip(file)) continue;
    const afterLine = rest.indexOf(":", file.length + 1);
    if (!keep(file, rest.slice(afterLine + 1))) continue;
    hits.push(`${rest.slice(0, 200)}  ← ${label}`);
    if (process.env.GITHUB_ACTIONS) {
      const line = rest.slice(file.length + 1, rest.indexOf(":", file.length + 1));
      console.log(`::warning file=${file},line=${line},title=leftover::Still names ${label}, which this change removed`);
    }
  }
};
const anchor = (/** @type {string} */ t) => t.toLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu, "").trim().replace(/\s/g, "-");

// Skill folders: a SKILL.md at base with no SKILL.md at the same path at head, and no
// skill of that name anywhere at head (a move to another plugin is not a removal).
const skillPaths = (/** @type {string} */ rev) =>
  git(["ls-tree", "-r", "--name-only", rev]).split("\n").filter((p) => /^plugins\/[^/]+\/skills\/[^/]+\/SKILL\.md$/.test(p));
const skillsAtHead = new Set(skillPaths(head));
const skillNamesAtHead = new Set([...skillsAtHead].map((p) => p.split("/")[3]));
const goneSkills = skillPaths(base).filter((p) => !skillsAtHead.has(p) && !skillNamesAtHead.has(p.split("/")[3]));
for (const p of goneSkills) {
  const name = p.split("/")[3];
  const dir = p.slice(0, -"SKILL.md".length);
  report(`\`${name}\``, (f) => f.startsWith(dir), `skill \`${name}\``);
}

// Headings: removed from a file in scope, not added again anywhere in the diff, and not in
// a skill folder that is itself gone (the skill pass covers those).
/** @type {Set<string>} */
const addedHeadings = new Set();
/** @type {Map<string, Set<string>>} */
const removedHeadings = new Map(); // heading text -> files it was removed from
let cur = "";
for (const line of git(["diff", "--no-renames", "-U0", base, head, "--", ":(glob)plugins/**/*.md", ":(glob)docs/**/*.md"]).split("\n")) {
  if (line.startsWith("--- ")) cur = line.slice(4).replace(/^a\//, "");
  else if (line.startsWith("+++ ")) cur = line === "+++ /dev/null" ? cur : line.slice(4).replace(/^b\//, "");
  const m = /^([-+])#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
  if (!m || line.startsWith("---") || line.startsWith("+++") || !inScope(cur)) continue;
  const text = m[2];
  if (m[1] === "+") addedHeadings.add(text);
  else if (!goneSkills.some((p) => cur.startsWith(p.slice(0, -"SKILL.md".length)))) {
    removedHeadings.set(text, (removedHeadings.get(text) ?? new Set()).add(cur));
  }
}
let goneHeadings = 0;
for (const [text, files] of removedHeadings) {
  if (addedHeadings.has(text) || text.length < 4 || GENERIC.test(text)) continue;
  goneHeadings++;
  const anchorLink = `#${anchor(text)})`;
  report(`\`${text}\``, (f) => files.has(f), `heading "${text}"`);
  // Only a link whose path part resolves to a file the heading was removed from counts: a bare
  // (#anchor) points at the linking file's own heading, so it never names the removed one.
  const pointsAtRemoved = (/** @type {string} */ file, /** @type {string} */ line) =>
    [...line.matchAll(/\(([^()#\s]*)#([^()\s]*)\)/g)].some(
      (l) => l[1] && `#${l[2]})` === anchorLink && files.has(posix.normalize(posix.join(posix.dirname(file), l[1]))),
    );
  report(anchorLink, (f) => files.has(f), `heading "${text}"`, pointsAtRemoved);
}

console.log(`leftover check: ${gone.length + goneSkills.length + goneHeadings} names removed, ${hits.length} places still use them`);
for (const h of hits) console.log(`  ${h}`);
