#!/usr/bin/env node
// Measures noise in an eval run: splits each review reply into the findings it kept, has
// Jev say what kind each one is (see jev.mjs), and counts the minor ones (a stale comment
// or doc, wording) that the review should have labelled a Nit.
// Usage: node noise.mjs <result.json from `run.sh --json`> [--show]
import { readFileSync } from "node:fs";
import { loadKey, classify } from "./jev.mjs";

const [resultPath] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const show = process.argv.includes("--show");
if (!resultPath) {
  console.error("usage: node noise.mjs <result.json> [--show]");
  process.exit(2);
}
loadKey();

/** @type {{ cases: { name: string, arms: { with: { graders: { evidence?: string }[] }[] } }[] }} */
const result = JSON.parse(readFileSync(resultPath, "utf8"));

const START = /important|surviving|findings to (fix|report)|^#+\s*(findings|kept|verified)\b|^\*\*(findings|kept)/i;
const END = /dropped|pre-existing|\bnits?\b|below the bar|not counted|out of scope|agents? (that )?ran|reviewers (run|that ran)|checked and fine|^#+\s*notes\b|^\*\*notes/i;
const ITEM = /^\s*(#{2,4}\s*)?(\*\*)?\d+[.)]\s|^#{3,4}\s+\S/;

/** The findings a reply kept: the numbered items between its findings heading and the
 * first dropped / notes / agents heading. @param {string} reply @returns {string[]} */
function kept(reply) {
  const lines = reply.split("\n");
  const start = lines.findIndex((l) => /^\s*(#|\*\*)/.test(l) && START.test(l));
  if (start < 0) return [];
  /** @type {string[][]} */ const items = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#|\*\*)/.test(line) && END.test(line) && !/^\s*(#{2,4}\s*)?(\*\*)?\d+[.)]/.test(line)) break;
    if (ITEM.test(line)) items.push([line]);
    else if (items.length) items[items.length - 1].push(line);
  }
  return items.map((i) => i.join("\n").trim()).filter(Boolean);
}

let total = 0, minor = 0, tokens = 0;
for (const c of result.cases) {
  const runs = await Promise.all(
    c.arms.with.map(async (run) => {
      const reply = run.graders.find((g) => g.evidence)?.evidence ?? "";
      const items = kept(reply);
      const kinds = await Promise.all(items.map((t) => classify(t.slice(0, 4000))));
      return { items, kinds };
    }),
  );
  const parts = runs.map(({ items, kinds }) => {
    const m = kinds.filter((k) => k.label === "minor").length;
    total += items.length; minor += m; tokens += kinds.reduce((n, k) => n + k.tokens, 0);
    return `${items.length} kept, ${m} minor`;
  });
  console.log(`${c.name}: ${parts.join(" | ")}`);
  if (show)
    runs.forEach(({ items, kinds }, r) =>
      items.forEach((t, i) => console.log(`   run ${r + 1} [${kinds[i].label} ${kinds[i].kind} ${Math.round(kinds[i].confidence * 100)}%] ${t.split("\n")[0].slice(0, 140)}`)),
    );
}
console.log(`\n${minor}/${total} kept findings are minor (noise); ${tokens} Jev input tokens`);
