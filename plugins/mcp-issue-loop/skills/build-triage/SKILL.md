---
name: build-triage
description: >-
  Judge whether a new issue may go straight to an automated build, needs discussion first, or
  needs a person, and report build_triage_rated with that verdict so the orchestrator can apply
  it. Reads the issue and the code it names; never plans, builds, edits the issue or writes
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
| `discuss` | Otherwise, it isn't clear enough to build, or it holds more than one problem |
| `build` | Clear, one problem, nothing for a person to decide |

`hold` (a duplicate, or overlap with open work) comes in a later phase: don't report it yet.

## Input

The fire names the issue (`route=build-triage … number=<n>`). Check it's still open and carries
`ai-build-triaging`; if not, it's a quiet no-op, with no report.

## Steps

1. **Read the issue:** title, body and every comment. Read enough of the code it names to tell
   whether its claims hold and its requirements can be tested. Don't plan the change.
2. **Answer three questions**, each with the evidence for your answer (a quote, a file, a line).
   1. **A decision only a person can make?** Scope or priority that isn't settled in the issue, a
      preference between workable designs, policy, pricing or licensing, anything outward-facing
      (public docs, messages, a release), or a change to guardrails: CI, permissions, secrets,
      infrastructure. Name the decision.
   2. **Clear enough to build?** A concrete goal, requirements that can be tested, and a way to
      verify. Its claims about the code are true. A builder wouldn't have to guess what done
      means.
   3. **One problem?** A builder could finish it in one PR without two unrelated changes. Several
      problems in one issue need splitting, which is a discussion.
3. **Pick the verdict.** `person` if question 1 is yes. Otherwise `discuss` if question 2 or 3
   is no. Otherwise `build`.
   - Unsure between `build` and `discuss`: `discuss`. A discussion is cheap; a wrong build isn't.
   - Unsure whether a person must decide: `person`.
4. **Report.** Post the outcome with the `agent-outcomes` skill:

   ```json
   {"outcome":"build_triage_rated","verdict":"<build|discuss|person>","reason":"<one or two sentences>","decision":"<for person: what needs deciding>"}
   ```

   `reason` goes into the orchestrator's comment as it stands, so write it for the person reading
   the issue. Build the comment in this order:
   1. One line, `Build triage report: <verdict>. Evidence below.`
   2. A collapsed block holding each question's answer and its evidence on one line, with a blank line after `<summary>` so Markdown renders inside it:

      ```
      <details>
      <summary>Evidence</summary>

      1. ...
      </details>
      ```

      The evidence must not contain a `json` code fence: `parseOutcomeArtifact` reads the first one in the comment.
   3. After `</details>`, the marker and fenced JSON that `post-outcome.sh` prints, unchanged.

The orchestrator doesn't re-check your verdict. With the repo's `auto_build` switch on, `build`
starts a build at once, so give it only when all three answers are clear. Your report is the
whole of your part: no other comment, no edit to the issue, no label.
