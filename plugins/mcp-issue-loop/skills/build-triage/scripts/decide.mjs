#!/usr/bin/env node
// decide: build-triage's verdict from the agent's answers, by a fixed rule. The agent answers the
// questions and lists what the plan rests on; this script, not the agent, turns that into the
// verdict, because in the backtest (docs/agent-orchestration/22-build-triage.md) the agent said
// `build` while listing unverified claims in 16 of 23 runs.
//
//   person   a decision only a person can make
//   hold     the planned change overlaps an open PR
//   discuss  not clear, more than one problem, nothing listed, or anything listed is unverified
//   build    otherwise: every claim and assumption verified in the code, by a quoted sample, or
//            checked first by the plan itself (`checked-first`, with a non-empty quote in `where`)
//
// Usage: node decide.mjs <answers.json>
// Prints the build_triage_rated outcome JSON (one line) for the agent-outcomes skill.
// Usage errors exit 2. Unreadable answers give `discuss`, never `build`.
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * @typedef {{ claim: string, status: "verified" | "sample" | "checked-first" | "unverified", where?: string }} RestsOn
 * @typedef {{
 *   decision?: string | null,
 *   overlap?: string | null,
 *   clear?: boolean,
 *   one?: boolean,
 *   rests_on?: RestsOn[],
 *   reason?: string,
 * }} Answers
 * @typedef {{ outcome: "build_triage_rated", verdict: "build" | "discuss" | "person" | "hold", reason: string, decision?: string, overlap?: string }} Outcome
 */

const STATUSES = ["verified", "sample", "checked-first", "unverified"];
const text = (/** @type {unknown} */ v) => (typeof v === "string" ? v.trim() : "");

/**
 * The verdict, by the rule above. Anything malformed counts against `build`.
 * @param {Answers} a
 * @returns {Outcome}
 */
export function decide(a) {
  const reason = text(a.reason) || "No reason given.";
  const decision = text(a.decision);
  if (decision) return { outcome: "build_triage_rated", verdict: "person", reason, decision };
  const overlap = text(a.overlap);
  if (overlap) return { outcome: "build_triage_rated", verdict: "hold", reason, overlap };
  if (a.clear !== true || a.one !== true) return { outcome: "build_triage_rated", verdict: "discuss", reason };
  const list = Array.isArray(a.rests_on) ? a.rests_on : [];
  if (list.length === 0) return { outcome: "build_triage_rated", verdict: "discuss", reason: `${reason} Nothing was listed as checked, so it isn't ready to build.` };
  const open = list.filter((x) => !x || !STATUSES.includes(x.status) || x.status === "unverified" || !text(x.claim) || (x.status === "checked-first" && !text(x.where)));
  if (open.length) {
    const names = open.map((x) => text(x?.claim) || "an unreadable item").join("; ");
    return { outcome: "build_triage_rated", verdict: "discuss", reason: `${reason} Not yet verified: ${names}.`.slice(0, 500) };
  }
  return { outcome: "build_triage_rated", verdict: "build", reason };
}

const isMain = () => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isMain()) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: node decide.mjs <answers.json>");
    process.exit(2);
  }
  /** @type {Answers} */
  let answers;
  try {
    answers = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    answers = { reason: `The answers file couldn't be read (${e instanceof Error ? e.message : String(e)}).` };
  }
  console.log(JSON.stringify(decide(answers)));
}
