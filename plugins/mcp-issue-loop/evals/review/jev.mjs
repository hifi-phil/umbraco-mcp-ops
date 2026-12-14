// Shared Jev (TypeSafe) helpers for the review evals: one Choice says what kind of problem
// a review item describes, and a fixed rule here turns the kind into "finding" or "minor".
// The key comes from TYPESAFE_API_KEY, or from a gitignored `.env` at the root of this
// checkout or of the main repo (shared by its worktrees): TYPESAFE_API_KEY=...
// Callers send an item's text and file path (not code) to api.typesafe.ai.
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const MODEL = process.env.JEV_MODEL || "jev-latest";

// The kinds, and the rule that turns a kind into a label. The rule is the policy; Jev only
// says which kind an item is.
export const KINDS = {
  bug: "Runtime code or a script does the wrong thing: wrong logic, a missed case, a race, bad error handling, a check that passes when it shouldn't.",
  security: "A security weakness: something can run a command, write a file, leak a secret or skip a protection it shouldn't.",
  test_gap: "New or changed behaviour has no test, or a test passes without testing what it claims, or a test is stale or duplicated.",
  agent_instructions:
    "Text an AI agent follows as instructions (a skill, prompt or agent file) is ambiguous, contradictory, stale or missing a step, so an agent following it literally could act wrongly.",
  stale_text:
    "A code comment, document, fixture or other text that no code and no agent instruction depends on is stale, imprecise or overstated.",
  wording: "Naming, wording or formatting only, with no effect on what code or an agent does.",
};
export const FINDING_KINDS = new Set(["bug", "security", "test_gap", "agent_instructions"]);

/** Loads TYPESAFE_API_KEY from `.env` when it isn't set; exits with a message if it can't. */
export function loadKey() {
  if (!process.env.TYPESAFE_API_KEY) {
    const git = (/** @type {string[]} */ ...a) => execFileSync("git", ["-C", here, ...a], { encoding: "utf8" }).trim();
    const roots = [git("rev-parse", "--show-toplevel"), dirname(git("rev-parse", "--path-format=absolute", "--git-common-dir"))];
    const env = roots.map((r) => join(r, ".env")).find(existsSync);
    if (env) process.loadEnvFile(env);
  }
  if (!process.env.TYPESAFE_API_KEY) {
    console.error("TYPESAFE_API_KEY isn't set: put TYPESAFE_API_KEY=... in the repo's .env.");
    process.exit(2);
  }
}

/** The first file path named in backticks. @param {string} text */
export const fileOf = (text) => text.match(/`([\w./-]+\.[\w]+)(:\d+)?`/)?.[1] ?? "";

/** Paths whose text an agent reads as instructions (skills, agents, prompts, CLAUDE.md). @param {string} file */
export const isInstructions = (file) =>
  /(^|\/)(SKILL\.md|CLAUDE\.md|REVIEW\.md)$/.test(file) || /plugins\/[^/]+\/(skills|agents)\/.*\.md$/.test(file);

/** The request that asks what kind of problem `text` describes. @param {string} text */
export function kindRequest(text) {
  const file = fileOf(text);
  return {
    model: MODEL,
    state: { review_comment: text, file, file_is_agent_instructions: isInstructions(file) },
    questions: {
      kind: {
        type: "choice",
        instructions:
          "A code reviewer left the comment in `review_comment` on a change to `file`. What kind of problem does the comment describe? `file_is_agent_instructions` says whether an AI agent reads that file as instructions. Judge the problem itself, not how serious the reviewer sounds.",
        criteria: KINDS,
      },
    },
  };
}

/** @typedef {{ kind: string, confidence: number, label: "finding" | "minor", tokens: number }} Kind */

/** Asks Jev what kind of problem `text` describes. @param {string} text @returns {Promise<Kind>} */
export async function classify(text) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify(kindRequest(text)),
  });
  if (!res.ok) throw new Error(`Jev ${res.status}: ${await res.text()}`);
  const out = await res.json();
  const { choice, confidence } = out.answers.kind;
  return { kind: choice, confidence, label: FINDING_KINDS.has(choice) ? "finding" : "minor", tokens: out.usage?.input_tokens ?? 0 };
}
