---
name: build-triage
description: >-
  Judge whether a new issue may go straight to an automated build, needs discussion first, or
  needs a person, and report build_triage_rated with that verdict so the orchestrator can apply
  it. Reads the issue, the code it names and the open PRs, lists the evidence, and lets
  decide.mjs pick the verdict by a fixed rule; never plans, builds, edits the issue or writes
  labels. Fired only by the agent-orchestration Worker (route=build-triage) on an
  ai-build-triaging issue.
---

# build-triage

A build agent builds exactly what an issue says. Build triage answers the question before that:
**can this issue be built as it stands, without a person?** The verdict is entirely this skill's.
The orchestrator only looks it up in the repo's switches, then starts the lane they allow,
leaves it as a recommendation, or holds the issue for a person
(`docs/agent-orchestration/22-build-triage.md`).

| Verdict | When |
|---|---|
| `person` | It needs a decision only a person can make |
| `hold` | The planned change overlaps an open PR |
| `discuss` | Otherwise, it isn't clear, holds more than one problem, or rests on anything unverified |
| `build` | Everything it rests on is verified in the code, by a real sample quoted in the issue, or checked first by the plan itself (check and stop rule quoted) |

You answer the questions and list the evidence; `decide.mjs` turns that into the verdict by a
fixed rule. In the backtest the agent alone said `build` while listing unverified claims in 16
of 23 runs, so don't pick the verdict yourself.

## Input

The fire names the issue (`route=build-triage … number=<n>`). Check it's still open and carries
`ai-build-triaging`; if not, it's a quiet no-op, with no report.

## Steps

1. **Read the issue:** title, body and every comment. Read enough of the code it names to tell
   whether its claims hold and its requirements can be tested. Don't plan the change.
2. **Answer the questions**, each with the evidence for your answer (a quote, a file, a line).
   1. **A decision only a person can make?** Scope or priority that isn't settled in the issue, a
      preference between workable designs, policy, pricing or licensing, anything outward-facing
      (public docs, messages, a release), or a change to guardrails: CI, permissions, secrets,
      infrastructure. Name the decision.
   2. **Clear enough to build?** A concrete goal, requirements that can be tested, and a way to
      verify. A builder wouldn't have to guess what done means.
   3. **One problem?** A builder could finish it in one PR without two unrelated changes. Several
      problems in one issue need splitting, which is a discussion.
   4. **Overlap with open work?** List the repo's open PRs and the files each changes (the
      `github-ops` skill). If the change this issue needs would edit the same files as one of
      them, name that PR.
3. **List what the plan rests on.** Every claim the issue makes about the code, and every
   assumption about behaviour the code can't show: how an outside system or the runtime behaves
   (a GitHub or MCP API's fields and events, a branch's protection, what a tool or another skill
   returns, when a hook or session fires, what a transcript or webhook looks like, what the cloud
   builder can see). Mark each one:
   - `verified`: you read it in the code; give the file and line;
   - `sample`: the issue quotes a real sample of it (a payload, transcript lines, command output);
   - `checked-first`: only running code can settle it, and the issue's plan checks it against the
     real system as its **first step**, before anything relies on it, and says what the build does
     if it's false: report `build_blocked` with the observed response, and stop (no workaround).
     Use it only when the issue body states both the check and the stop rule, and put a **quote**
     of the plan's check line and stop line in `where` (not a file reference), for the person
     reading the evidence block. A plan that merely trusts the claim is `unverified`;
   - `unverified`: anything else. Don't guess it true: settling these is what discussion is for.
   Skip a claim only if the issue's plan says it doesn't depend on it; if that leaves the list
   empty, the verdict is still `discuss`.
4. **Decide.** Write your answers to `/tmp/build-triage-answers.json`:

   ```json
   {"decision":"<what a person must decide, or null>","overlap":"<#PR, or null>","clear":true,"one":true,
    "rests_on":[{"claim":"<claim or assumption>","status":"verified|sample|checked-first|unverified","where":"<file:line or quote; for checked-first, quote the plan's check and stop lines>"}],
    "reason":"<one or two sentences for the person reading the issue>"}
   ```

   Then run it, once:

   ```
   node ~/.claude/skills/build-triage/scripts/decide.mjs /tmp/build-triage-answers.json
   ```

   It prints the outcome JSON. Don't edit it.
5. **Report.** Post that outcome, as printed, with the `agent-outcomes` skill. `reason` goes into
   the orchestrator's comment as it stands, so write it for the person reading the issue. Build
   the comment in this order:
   1. One line, `Build triage report: <verdict>. Evidence below.`
   2. A collapsed block holding each question's answer on one line, then the `rests_on` list with
      each item's status and evidence. Leave a blank line after `<summary>` so Markdown renders
      inside it:

      ```
      <details>
      <summary>Evidence</summary>

      1. ...
      </details>
      ```

      The evidence must not contain a `json` code fence: `parseOutcomeArtifact` reads the first
      one in the comment.
   3. After `</details>`, the marker and fenced JSON that `post-outcome.sh` prints, unchanged.

The orchestrator doesn't re-check the verdict. With the repo's `auto_build` switch on, `build`
starts a build at once. That's why `decide.mjs` gives it only when nothing the plan rests on is
unverified. Your report is the whole of your part: no other comment, no edit to the issue, no
label.
