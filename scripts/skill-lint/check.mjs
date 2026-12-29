#!/usr/bin/env node
// Deterministic checks on skill text under plugins/, for what reviews keep finding:
// - a SKILL.md frontmatter `description` over 1024 characters (Claude Code's limit);
// - a relative Markdown link that points at a file that doesn't exist;
// - a specialist-agents `agent-*` skill that lacks a section of plugins/specialist-agents/templates/agent-skill.md.
// Usage: node scripts/skill-lint/check.mjs [root]   (default: plugins). Exit 1 on any problem.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, normalize } from "node:path";

const root = process.argv[2] ?? "plugins";
const MAX_DESCRIPTION = 1024;

/** @param {string} dir @returns {string[]} */
function markdownFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return ["node_modules", ".eval-cache", "evals"].includes(name) ? [] : markdownFiles(p);
    return name.endsWith(".md") ? [p] : [];
  });
}

/** The frontmatter `description`: a plain or quoted value (continuation lines folded) or a
 * `>-`/`|` block, joined as YAML folds it.
 * @param {string} text @returns {string | null} */
function description(text) {
  const fm = text.replace(/\r\n/g, "\n").replace(/^\uFEFF/, "").match(/^---\n([\s\S]*?)\n---/);
  if (!fm) return null;
  const lines = fm[1].split("\n");
  const i = lines.findIndex((l) => /^description:/.test(l));
  if (i < 0) return null;
  const first = lines[i].replace(/^description:\s*/, "").trimEnd();
  const block = [];
  for (const l of lines.slice(i + 1)) {
    if (!/^\s+\S/.test(l) && l.trim() !== "") break;
    block.push(l.trim());
  }
  if (!/^[>|][-+]?$/.test(first)) return [first, ...block].join(" ").trim().replace(/^["']|["']$/g, "");
  return first.startsWith(">") ? block.join(" ").trim() : block.join("\n").trim();
}

/** The `## ` headings of the agent skill template, in order: Purpose... Outcomes.
 * Lives next to the skills it checks (`<root>/specialist-agents/templates`).
 * @param {string} root @returns {string[]} */
function templateSections(root) {
  const t = join(root, "specialist-agents", "templates", "agent-skill.md");
  if (!existsSync(t)) return [];
  return [...readFileSync(t, "utf8").matchAll(/^## (.+?)\s*$/gm)].map((m) => m[1]);
}
const HOOKS = ["Raise", "Discuss", "Review"]; // one section per hook the agent handles; any one will do
const required = templateSections(root).filter((h) => !HOOKS.includes(h));
const AGENT_SKILL = /specialist-agents[\\/]skills[\\/]agent-[^\\/]+[\\/]SKILL\.md$/;

const problems = [];
for (const file of markdownFiles(root)) {
  const text = readFileSync(file, "utf8");
  if (file.endsWith("SKILL.md")) {
    const d = description(text);
    if (d === null) problems.push(`${file}: no frontmatter description found`);
    else if (d.length > MAX_DESCRIPTION) {
      problems.push(`${file}: description is ${d.length} characters (max ${MAX_DESCRIPTION})`);
    }
  }
  if (AGENT_SKILL.test(file)) {
    if (required.length === 0) problems.push(`${file}: specialist-agents template missing or has no sections`);
    const have = new Set([...text.matchAll(/^## (.+?)\s*$/gm)].map((m) => m[1]));
    for (const h of required) if (!have.has(h)) problems.push(`${file}: missing the template section "## ${h}"`);
    if (!HOOKS.some((h) => have.has(h))) problems.push(`${file}: no hook section (## Raise, ## Discuss or ## Review)`);
  }
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = m[1];
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    const path = target.split("#")[0];
    if (!path) continue;
    if (!existsSync(normalize(join(dirname(file), path)))) problems.push(`${file}: link to ${target} doesn't resolve`);
  }
}

for (const p of problems) console.log(p);
if (problems.length) {
  console.log(`${problems.length} problem(s)`);
  process.exit(1);
}
console.log("skill lint: ok");
