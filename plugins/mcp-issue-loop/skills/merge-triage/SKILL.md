---
name: merge-triage
description: >-
  Rate a reviewed PR's blast radius, tier a (riskiest) to d (least risky), and report
  merge_triage_tiered so the orchestrator can decide whether it merges itself. Runs merge-triage.mjs (fixed
  rules on paths and package manifests, then Jev on what paths can't settle), checks its result,
  and may only raise the tier. Never reviews code, never merges, never writes labels. Fired only
  by the agent-orchestration Worker (route=merge-triage) on an ai-merge-triaging PR.
---

# merge-triage

The review already judged whether the change is **right**. Triage answers a different
question: **if it's wrong, how far does the damage spread?** The rating is entirely this
skill's. The orchestrator only looks your tier up in the repo's switches, then merges the PR or
hands it to a person (`docs/agent-orchestration/21-merge-triage.md`).

| Tier | What it covers |
|---|---|
| a | Guardrails (CI, hooks, permissions, infrastructure, the outcome and dispatch plugins, the secret-scanning config, `.github/scripts/`); code every feature runs through (server entry, auth, shared helpers, the generated API client, a published package's source, the orchestrator, database migrations); a runtime dependency added, removed, a major or a prerelease bump |
| b | One feature's code: an MCP tool (its description and schema too, since an LLM reads them), a loop skill, a plugin's agent or command definition; `CLAUDE.md` or `AGENTS.md` at any depth (agent instructions); a runtime minor or patch bump; a test change that weakens a test |
| c | Tests only, none weakened |
| d | Dev dependencies, docs, repo metadata |

The PR's tier is its riskiest file's tier.

## Input

The fire names the PR (`route=merge-triage … number=<n>`). Check it's still open and carries
`ai-merge-triaging`; if not, it's a quiet no-op, with no report.

## Steps

1. **Run the script once.**

   ```
   node ~/.claude/skills/merge-triage/scripts/merge-triage.mjs --repo <owner/repo> --pr <n>
   ```

   It prints one line (tier, the driver, and Jev's requests, tokens and seconds) and writes
   the full result to `/tmp/merge-triage.json`: each file's tier, why, and which questions Jev was
   asked.
   - Jev runs only on public repos, and only on questions whose yes would raise the tier:
     whether a test change weakens a test, whether a feature file reaches beyond its feature,
     and how far an unmatched file reaches.
   - `JEV_CHECK=off` leaves the rules alone.
   - If it can't read the PR, it rates tier a.
2. **Check the result against the diff.** Read `gh pr diff <n>` alongside the file list. You
   may **raise** the tier when the diff shows more reach than the rules saw. Examples: a "docs"
   file that a build step reads, a test helper that ships, or a dev dependency that ends up in
   the bundle. Name the file and the reason.
   - **Never lower it.** Not even when a Jev raise looks wrong to you: a person sees every PR
     above the repo's auto-merge tier anyway.
3. **Report.** Post the outcome with the `agent-outcomes` skill:

   ```json
   {"outcome":"merge_triage_tiered","tier":"<a|b|c|d>","head":"<the full head SHA the script rated>","driver":"<file: why>"}
   ```

   Take `head` from `/tmp/merge-triage.json`. The orchestrator merges only that commit. Build the comment in this order:
   1. One line, `Merge triage report: tier <tier>. Evidence below.`
   2. A collapsed block holding the script's one-line summary and any raise you made, with a blank line after `<summary>` so Markdown renders inside it:

      ```
      <details>
      <summary>Evidence</summary>

      ...
      </details>
      ```

      The evidence must not contain a `json` code fence: `parseOutcomeArtifact` reads the first one in the comment.
   3. After `</details>`, the marker and fenced JSON that `post-outcome.sh` prints, unchanged.

The orchestrator doesn't re-check your rating, so it has to be right:
- a guardrail file always makes the PR tier a;
- nothing you do lowers what the script found.

It looks the tier up in the repo's switches (tier a never merges itself). Then it either sends
the PR to merge-flow, pinned to `head`, or hands it to a person with the reason. Your report is
the whole of your part.
