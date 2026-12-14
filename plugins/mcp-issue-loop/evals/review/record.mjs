#!/usr/bin/env node
// Records the reviewer reports from an e2e eval run, so replay cases can test mcp-review's
// step 4 without spawning the reviewers again. Needs a run made with --keep-temp (the
// traces are deleted otherwise). Writes recordings/<case>/run-<n>.json, then rebuild.
// Usage: node record.mjs <aggregate-result.json from that run>
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const resultPath = process.argv[2];
if (!resultPath) {
  console.error("usage: node record.mjs <aggregate-result.json>");
  process.exit(2);
}

/** @typedef {{ tracePath?: string, error?: string | null }} Run */
/** @type {{ startedAt: string, cases: { name: string, arms: { with: Run[] } }[] }} */
const result = JSON.parse(readFileSync(resultPath, "utf8"));

/** Every object in a parsed trace line, depth first. @param {unknown} v @returns {Generator<Record<string, any>>} */
function* objects(v) {
  if (Array.isArray(v)) for (const x of v) yield* objects(x);
  else if (v && typeof v === "object") {
    yield /** @type {Record<string, any>} */ (v);
    for (const x of Object.values(v)) yield* objects(x);
  }
}

/** @param {unknown} content @returns {string} */
const text = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((c) => (typeof c === "string" ? c : c?.type === "text" ? c.text : "")).join("\n")
      : "";

/** The Agent calls in a trace, each with the report it returned. A background agent's
 * tool result is only a launch notice; its report comes later, in the completion
 * notification for the same tool_use_id. @param {string} trace */
function reports(trace) {
  /** @type {Map<string, string>} */ const agents = new Map();
  /** @type {Map<string, string>} */ const results = new Map();
  /** @type {Map<string, string>} */ const notified = new Map();
  for (const line of readFileSync(trace, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    for (const o of objects(parsed)) {
      if (o.type === "tool_use" && (o.name === "Agent" || o.name === "Task") && o.id) agents.set(o.id, o.input?.subagent_type ?? "agent");
      if (o.type === "tool_result" && o.tool_use_id) results.set(o.tool_use_id, text(o.content));
      if (o.subtype === "task_notification" && o.tool_use_id && o.status === "completed" && o.summary_is_report) {
        notified.set(o.tool_use_id, String(o.summary ?? ""));
      }
    }
  }
  /** @param {string} id */
  const output = (id) => {
    const r = notified.get(id) ?? results.get(id) ?? "";
    return /^Async agent launched/.test(r) ? "" : r;
  };
  return [...agents].filter(([id]) => output(id).trim()).map(([id, agent]) => ({ agent, output: output(id) }));
}

let written = 0;
for (const c of result.cases) {
  if (!/^pr\d+-r\d+$/.test(c.name)) continue;
  c.arms.with.forEach((run, i) => {
    if (!run.tracePath || !existsSync(run.tracePath)) {
      console.warn(`${c.name} run ${i + 1}: no trace (run with --keep-temp)`);
      return;
    }
    const recs = reports(run.tracePath);
    if (!recs.length) console.warn(`${c.name} run ${i + 1}: no reviewer reports found in ${run.tracePath}`);
    const dir = join(here, "recordings", c.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `run-${i + 1}.json`),
      JSON.stringify({ case: c.name, recordedFrom: result.startedAt, reports: recs }, null, 2) + "\n",
    );
    written++;
  });
}
console.log(`recorded ${written} runs`);
