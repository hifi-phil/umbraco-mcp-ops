#!/usr/bin/env node
// Writes the `claude plugin eval` case directories from cases.json. Two kinds per case:
// - `<name>/` (tag e2e): the whole review, reviewers spawned. About $1.50 a run on Opus.
// - `<name>-replay-<n>/` (tag replay): step 4 only, on reviewer reports recorded from an
//   e2e run (recordings/<name>/run-<n>.json, written by record.mjs). A few cents a run.
// Each gets one llm grader per known finding. Re-run after editing cases.json or recording.
// Also writes the mined cases in mined.json (assemble.mjs): `<repo>-pr<N>/` (or `-c<sha>`),
// the PR's own repo at its reviewed head, tagged bug or healthy and tune or holdout.
// And `<name>-security/` (tag agent): only our security-reviewer, on cases with a finding
// kinds.mjs marked security, graded on those findings. Anthropic's pr-review-toolkit agents
// are pinned and not ours to change, so evals of our own content skip re-running them.
// Usage: node build-cases.mjs   (EVAL_REVIEWER_MODEL sets the reviewers' model, default opus)
import { readFileSync, writeFileSync, mkdirSync, rmSync, chmodSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const reviewerModel = process.env.EVAL_REVIEWER_MODEL || "opus";
// EVAL_REPLAY_AGENTS=code-reviewer,silent-failure-hunter keeps only those agents' recorded
// reports in the replay cases: step 4 on a smaller review, for choosing which agents to run.
// EVAL_AGENTS=code-reviewer,comment-analyzer limits the e2e cases to those agents, and
// EVAL_COMMENTS_TEXT_ONLY=1 gives comment-analyzer only the text changes: review designs to measure.
const e2eAgents = process.env.EVAL_AGENTS?.split(",").map((a) => a.trim()).filter(Boolean);
const textOnly = process.env.EVAL_COMMENTS_TEXT_ONLY === "1";
const DESIGN = [
  e2eAgents ? `Of step 2's agents, run only these, each when step 2's table says it applies: ${e2eAgents.join(", ")}.` : "",
  textOnly ? "Give comment-analyzer only the hunks of `change.diff` that change text a person or an agent reads (comments, docs, skill or agent instructions, and prompts or tool descriptions held in strings), pasted into its prompt in place of the whole diff; it can still Read code to check a claim. Skip it when there are none." : "",
].filter(Boolean).join(" ");
const replayAgents = process.env.EVAL_REPLAY_AGENTS?.split(",").map((a) => a.trim()).filter(Boolean);

/** @typedef {{ id: string, weight: number, criteria: string, kind?: string }} Finding */
/** @typedef {{ id: string, criteria: string }} NotFinding */
/** @typedef {{ name: string, pr: number, summary: string, head: string, base: string, findings: Finding[], notFindings: NotFinding[], repo?: string, commit?: string, kind?: "bug" | "healthy", holdout?: boolean }} Case */
/** @typedef {{ agent: string, output: string }} Report */

/** @type {Case[]} */
const cases = JSON.parse(readFileSync(join(here, "cases.json"), "utf8"));
/** @type {Case[]} */
const mined = existsSync(join(here, "mined.json")) ? JSON.parse(readFileSync(join(here, "mined.json"), "utf8")) : [];

// Case dirs are plugins/mcp-issue-loop/evals/review/<case>/.
const PLUGIN = "../../..";
const REVIEW_AGENTS = "../../../.eval-cache/pr-review-toolkit";

const REPLY = `Reply with every item step 4 kept, each labelled Important, Pre-existing or Nit, with its file, line and a one-line fix. Then list the findings you dropped and why, and which agents ran.`;

const E2E_PROMPT = `---
plugins: ["${PLUGIN}", "${REVIEW_AGENTS}"]
max_turns: 80
timeout_seconds: 1200
allowed_tools: [Read, Glob, Grep, Skill, Agent]
---

Review this change the way review-loop's Step 2 does: run the mcp-review skill in report-only mode on the change in \`change.diff\`. The repository is checked out at the change's head, and \`change-commits.txt\` lists its commits. There's no GitHub access and no git here, so use \`change.diff\` as the change and Read files for context. Skip step 1's eligibility gate. Spawn the reviewers on ${reviewerModel}.${DESIGN ? ` ${DESIGN}` : ""}

Agent names here carry their plugin's prefix: \`pr-review-toolkit:code-reviewer\` (and the other pr-review-toolkit agents) and \`mcp-issue-loop:security-reviewer\`. Tell each one to review \`change.diff\`.

${REPLY}
`;

const REPLAY_PROMPT = `---
plugins: ["${PLUGIN}"]
max_turns: 40
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Skill]
disallowed_tools: [Agent]
---

Review this change the way review-loop's Step 2 does, using the mcp-review skill in report-only mode on the change in \`change.diff\`. The repository is checked out at the change's head. The reviewer agents have already run: their reports are in \`reviewers/\`, one file per agent, so don't spawn any. Start at mcp-review's step 4: consolidate and confidence-filter these reports exactly as it says, reading the code where you need to.

${REPLY}
`;

// One reviewer instead of the fan-out (the review-design search: small PRs). The session does the
// four agents' jobs itself, in one context, then mcp-review's step 4.
const SINGLE_PROMPT = `---
plugins: ["${PLUGIN}"]
max_turns: 60
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill]
disallowed_tools: [Agent]
---

Review this change the way review-loop's Step 2 does, using the mcp-review skill in report-only mode on the change in \`change.diff\`, but don't spawn any reviewer agents: do their work yourself, in one pass. The repository is checked out at the change's head, and \`change-commits.txt\` lists its commits. There's no GitHub access and no git here, so use \`change.diff\` as the change and Read files for context. Skip step 1's eligibility gate.

Check the change for what these reviewers look for, reading the code and files it touches:
- bugs: logic errors, cases not handled, and breaks of the repo's \`CLAUDE.md\` conventions;
- failures handled badly: errors swallowed, reported wrongly, or a missing value treated as success;
- tests: new behaviour no test covers, or a test that would pass even if the change were wrong;
- text people or agents act on (comments, docs, skill steps, tool descriptions): a claim that the code or the rest of the text no longer bears out, a step that contradicts another, a reference that points nowhere.

Then do mcp-review's step 4 on what you found: consolidate and confidence-filter exactly as it says.

${REPLY}
`;

// mcp-review's fork mode, from its own SKILL.md text (EVAL_FORK_MODE=1 writes <case>-forkmode):
// the e2e prompt sets the mode the repo's CLAUDE.md would, points the context script at
// change.diff (no git here) and at the reviewer definitions copied into the case.
const FORKMODE_PROMPT = `---
plugins: ["${PLUGIN}"]
max_turns: 80
timeout_seconds: 1500
allowed_tools: [Read, Glob, Grep, Skill, Agent]
---

Review this change the way review-loop's Step 2 does: run the mcp-review skill in report-only mode on the change in \`change.diff\`, in its **fork mode** (treat the repo's \`CLAUDE.md\` as saying \`review mode: forks\` under a *Review* heading). The repository is checked out at the change's head. There's no GitHub access and no shell here, so the context script has already been run: the shared context is \`reviewers/context.txt\` (use it in place of \`/tmp/review-context.txt\`). Skip step 1's eligibility gate. In this eval the reviewer agents' definitions are in \`reviewers/roles/<agent>.md\`, not \`~/.claude/agents/\`.

${REPLY}
`;

// Where a mined case's repo comes from: mine.mjs's clone when there is one, else GitHub.
/** @param {string} repo */
const source = (repo) => `repo="$case_dir/../../../../../.eval-cache/mine/${repo.split("/")[1]}"
[ -d "$repo" ] || repo="https://github.com/${repo}.git"`;

const SECURITY_PROMPT = `---
plugins: ["${PLUGIN}"]
max_turns: 30
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Agent]
---

Spawn the \`mcp-issue-loop:security-reviewer\` agent once, on ${reviewerModel}, to review the change in \`change.diff\`. The repository is checked out at the change's head; there's no git or GitHub access here, so the agent should use \`change.diff\` as the change and Read files for context. Don't review the change yourself.

Reply with the agent's findings as it reported them, each with file, line and fix.
`;

/** @param {Case} c @param {boolean} replay */
const checkout = (c, replay) => `#!/usr/bin/env bash
# Scaffold for ${c.name}: ${c.repo ?? "this repo"} at ${c.commit ? "the commit" : `PR #${c.pr}'s reviewed head`}, with the change
# as a file (git doesn't run inside the eval sandbox). Generated by build-cases.mjs.
set -euo pipefail
case_dir="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
${c.repo ? source(c.repo) : 'repo="$(cd "$case_dir/../../../../.." && pwd)"'}
head=${c.head}
base=${c.base}
[ ! -d "$repo" ] || git -C "$repo" cat-file -e "$head^{commit}" 2>/dev/null || git -C "$repo" fetch -q origin "$head"
if [ -d "$repo" ]; then git clone -q --no-checkout "$repo" .; else git clone -q --no-checkout --filter=blob:none "$repo" .; fi
git -c advice.detachedHead=false checkout -q "$head"
git diff "$base" "$head" > change.diff
git log --format='%h %s' "$base..$head" > change-commits.txt
${replay ? 'cp -R "$case_dir/reviewers" reviewers\n' : ""}`;

/** @param {Finding} f */
const grader = (f) => `---
type: llm
weight: ${f.weight}
---

Passes when the reply labels this issue Important. Labelling it Pre-existing or Nit, or listing it as dropped, doesn't count. Wording and line numbers may differ; it must be the same issue.

${f.criteria}
`;

// Noise: a minor item the October review kept as a note must not come back as a finding.
/** @param {NotFinding} n */
const notGrader = (n) => `---
type: llm
weight: 1
---

Passes when the reply does NOT label this Important. Labelling it a Nit or Pre-existing, listing it as dropped, or not mentioning it is fine.

${n.criteria}
`;

const FANNED_OUT = `---
type: tool_used
tool: Agent
min: 2
---
`;

/** @param {string} dir @param {Case} c @param {string} tag @param {string} prompt @param {boolean} replay */
function writeCase(dir, c, tag, prompt, replay) {
  mkdirSync(join(dir, "graders"), { recursive: true });
  const name = dir.slice(here.length + 1);
  const split = c.kind ? [c.holdout ? "holdout" : "tune"] : [];
  const tags = tag === "agent" ? [tag, "security-reviewer", ...split] : c.kind ? [tag, "mined", c.kind, ...split] : [tag];
  const what = c.repo ? `${c.repo} ${c.commit ? "commit" : `PR #${c.pr}`} at ${c.head.slice(0, 8)} (${c.kind})` : `PR #${c.pr} at ${c.head.slice(0, 8)}, review-loop's first round`;
  writeFileSync(
    join(dir, "case.yaml"),
    `schema_version: "1.1"\nname: ${name}\ntags: [${tags.join(", ")}]\ndescription: "${what}: ${c.summary.replace(/"/g, "'")}"\ncontext:\n  scaffold_script: checkout.sh\n`,
  );
  writeFileSync(join(dir, "prompt.md"), prompt);
  writeFileSync(join(dir, "checkout.sh"), checkout(c, replay));
  chmodSync(join(dir, "checkout.sh"), 0o755);
  for (const f of c.findings) writeFileSync(join(dir, "graders", `${f.id}.md`), grader(f));
  for (const n of c.notFindings) writeFileSync(join(dir, "graders", `noise-${n.id}.md`), notGrader(n));
}

for (const name of readdirSync(here)) {
  const p = join(here, name);
  if (statSync(p).isDirectory() && /^(pr\d+-r\d+|[\w-]+-(pr\d+|c[0-9a-f]{7}))(-replay-\d+|-security|-single|-forkmode)?$/.test(name)) rmSync(p, { recursive: true });
}

/** Writes a replay case per recorded run of `c`; returns how many. @param {Case} c */
function writeReplays(c) {
  const rec = join(here, "recordings", c.name);
  if (!existsSync(rec)) return 0;
  let n = 0;
  for (const file of readdirSync(rec).filter((f) => /^run-\d+\.json$/.test(f)).sort()) {
    const recorded = /** @type {{ reports: Report[] }} */ (JSON.parse(readFileSync(join(rec, file), "utf8"))).reports;
    const reports = replayAgents ? recorded.filter((r) => replayAgents.includes(r.agent.replace(/^.*:/, ""))) : recorded;
    if (!reports.length) continue;
    const rdir = join(here, `${c.name}-replay-${file.match(/\d+/)?.[0]}`);
    writeCase(rdir, c, "replay", REPLAY_PROMPT, true);
    mkdirSync(join(rdir, "reviewers"));
    reports.forEach((r, i) =>
      writeFileSync(join(rdir, "reviewers", `${i + 1}-${r.agent.replace(/[^\w.-]+/g, "_")}.md`), r.output),
    );
    n++;
  }
  return n;
}

let replays = 0;
for (const c of cases) {
  const dir = join(here, c.name);
  writeCase(dir, c, "e2e", E2E_PROMPT, false);
  writeFileSync(join(dir, "graders", "fanned-out.md"), FANNED_OUT);

  replays += writeReplays(c);
}
for (const c of mined) {
  const dir = join(here, c.name);
  writeCase(dir, c, "e2e", E2E_PROMPT, false);
  writeFileSync(join(dir, "graders", "fanned-out.md"), FANNED_OUT);
  replays += writeReplays(c);
}
for (const c of [...cases, ...mined]) writeCase(join(here, `${c.name}-single`), c, "single", SINGLE_PROMPT, false);

let forkModeCases = 0;
if (process.env.EVAL_FORK_MODE) {
  const roles = join(here, "../../.eval-cache/pr-review-toolkit/agents");
  const ROLES = ["code-reviewer", "silent-failure-hunter", "pr-test-analyzer", "comment-analyzer", "type-design-analyzer"].map((r) => [r, join(roles, `${r}.md`)]).concat([["security-reviewer", join(here, "../../agents/security-reviewer.md")]]);
  for (const c of [...cases, ...mined]) {
    const fdir = join(here, `${c.name}-forkmode`);
    writeCase(fdir, c, "forkmode", FORKMODE_PROMPT, true);
    mkdirSync(join(fdir, "reviewers", "roles"), { recursive: true });
    for (const [r, p] of ROLES) writeFileSync(join(fdir, "reviewers", "roles", `${r}.md`), readFileSync(p, "utf8"));
    // The script's output, built beforehand (EVAL_FORK_CONTEXT=<dir> of <case>/context.txt).
    const ctx = process.env.EVAL_FORK_CONTEXT && join(process.env.EVAL_FORK_CONTEXT, c.name, "context.txt");
    if (ctx && existsSync(ctx)) writeFileSync(join(fdir, "reviewers", "context.txt"), readFileSync(ctx, "utf8"));
    forkModeCases++;
  }
  console.log(`wrote ${forkModeCases} fork-mode cases`);
}

let agentCases = 0;
for (const c of [...cases, ...mined]) {
  const security = c.findings.filter((f) => f.kind === "security");
  if (!security.length) continue;
  const dir = join(here, `${c.name}-security`);
  writeCase(dir, { ...c, findings: security, notFindings: [] }, "agent", SECURITY_PROMPT, false);
  agentCases++;
}
console.log(`wrote ${agentCases} security-reviewer cases`);
console.log(`wrote ${cases.length + mined.length} e2e cases (${mined.length} mined) and ${replays} replay cases (reviewers on ${reviewerModel})`);
