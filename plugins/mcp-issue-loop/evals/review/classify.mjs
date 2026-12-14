#!/usr/bin/env node
// Classifies each expected item in cases.json (findings and notes) with Jev (see jev.mjs),
// and prints where Jev's label disagrees with cases.json or where Jev isn't sure, so a
// person checks only those.
// Usage: node classify.mjs [--dry-run]
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadKey, classify, kindRequest } from "./jev.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const SURE = 0.6; // below this, a person checks the item. A guess: calibrate on real labels.

/** @typedef {{ id: string, criteria: string }} Item */
/** @typedef {{ name: string, findings: Item[], notFindings?: Item[] }} Case */

/** @type {Case[]} */
const cases = JSON.parse(readFileSync(join(here, "cases.json"), "utf8"));
const items = cases.flatMap((c) => [
  ...c.findings.map((f) => ({ case: c.name, item: f, label: "finding" })),
  ...(c.notFindings ?? []).map((n) => ({ case: c.name, item: n, label: "minor" })),
]);

if (process.argv.includes("--dry-run")) {
  console.log(JSON.stringify(kindRequest(items[0].item.criteria), null, 2));
  console.log(`${items.length} items, one request each`);
  process.exit(0);
}
loadKey();

const rows = await Promise.all(items.map(async (x) => ({ ...x, jev: await classify(x.item.criteria) })));

const pct = (/** @type {number} */ n) => `${Math.round(n * 100)}%`;
let agree = 0;
for (const r of rows) {
  const ok = r.jev.label === r.label;
  if (ok) agree++;
  const flag = !ok ? "DISAGREE" : r.jev.confidence < SURE ? "unsure" : "";
  console.log(`${flag.padEnd(8)} ${r.case}/${r.item.id}: cases.json=${r.label}, Jev=${r.jev.kind} (${pct(r.jev.confidence)}) -> ${r.jev.label}`);
}
const tokens = rows.reduce((n, r) => n + r.jev.tokens, 0);
console.log(`\n${agree}/${rows.length} agree; ${rows.filter((r) => r.jev.confidence < SURE).length} unsure; ${tokens} input tokens`);
