#!/usr/bin/env node
// Writes Jev's kind (see jev.mjs: bug, security, test_gap, agent_instructions, ...) into
// every finding in cases.json and mined.json that doesn't have one yet, so build-cases.mjs
// can write cases for one reviewer agent: only the findings that agent is for. Sends each
// finding's text (not code) to api.typesafe.ai. Re-run after adding cases.
// Usage: node kinds.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadKey, classify } from "./jev.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** @typedef {{ id: string, criteria: string, kind?: string }} Finding */

loadKey();
for (const file of ["cases.json", "mined.json"]) {
  const path = join(here, file);
  /** @type {{ name: string, findings: Finding[] }[]} */
  const cases = JSON.parse(readFileSync(path, "utf8"));
  const todo = cases.flatMap((c) => c.findings.filter((f) => !f.kind).map((f) => ({ c, f })));
  for (const { f } of todo) f.kind = (await classify(f.criteria)).kind;
  writeFileSync(path, JSON.stringify(cases, null, 2) + "\n");
  const count = (/** @type {string} */ k) => cases.flatMap((c) => c.findings).filter((f) => f.kind === k).length;
  console.error(`${file}: ${todo.length} classified; security ${count("security")}, bug ${count("bug")}, test_gap ${count("test_gap")}, agent_instructions ${count("agent_instructions")}`);
}
