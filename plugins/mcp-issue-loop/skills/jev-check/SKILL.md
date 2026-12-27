---
name: jev-check
description: >-
  Narrow Jev (TypeSafe System One) checks inside the loops: does the PR meet each requirement
  of the issue it closes, is each earlier review-loop finding fixed, and does a new finding
  repeat an earlier one. One script, jev-check.mjs, with two commands (requirements, settle);
  it prints one line for the work log's build entry. The loop re-checks what it flags and
  decides itself. Off with JEV_CHECK=off; fails open (no key, a repo that isn't public, a
  TypeSafe error: `skipped`). Load it where issue-build-loop or review-loop says to.
---

# jev-check

Jev answers one narrow question over evidence the loop already has, with a probability. The
spikes (umbraco-mcp-ops PR #667) found it good at three of them:
- whether a diff meets one requirement of the issue (AUC 0.94–0.96);
- whether a later diff fixes one review finding (AUC 0.97);
- whether two findings describe the same problem (AUC 0.95).

It points; you check. The loop that runs it says what a flag leads to. Every flag is re-read
against the diff before anything changes, because Jev is sometimes wrong (3–5% false alarms
on met requirements).

## The commands

Run them in the PR's checkout. Each prints one line: copy it, whole, into the run's
**build** entry (the `work-log` skill), with what you did about each item it flagged. The
line ends with Jev's requests, input tokens and seconds, which is how its cost is measured. The
full result goes to `/tmp/jev-check-<command>.json`.

```
node ~/.claude/skills/jev-check/scripts/jev-check.mjs requirements --repo <owner/repo> --pr <n>
```
Each bullet under the closed issue's *Requirements* and *How to verify*, judged against the
PR's diff and description: `not met`, `can't tell` (a diff can't settle it, say a CI result or
an after-merge check) or `met`, each with P(met).

```
node ~/.claude/skills/jev-check/scripts/jev-check.mjs settle --repo <owner/repo> --pr <n> --head <head SHA> \
  --rounds /tmp/review-rounds.json --findings /tmp/jev-findings.json
```
For a later review round. Each earlier `review-loop` thread in the rounds file (review-loop's
Step 1) is judged against the diff from the commit it was raised on to the head: `likely
fixed`, `unsure` or `likely open`, with P(fixed). A thread whose commit the checkout lacks
shows as an error, and the rounds file's `unthreaded` ids aren't judged. `--findings` is your
round's fresh findings (the ones counted in `findings`, not re-raised earlier ones, notes or
out-of-scope items), written as a JSON array of `{ "path", "line", "body" }`, with `line: null`
when a finding has none (`[]` when there are none). Each is compared with each earlier thread
on the same file, and a likely repeat is listed.

## Rules

- **Run it once, where the loop says.** Not again after fixes. It can't be left out:
  `post-outcome.sh` refuses a build or review verdict without its result file for the PR.
- **Never act on its word alone.** A flag is a reason to look, not a finding, a fix or a
  status.
- **Off and skipped are results.** `off (JEV_CHECK=off)` means the routine has it switched off
  (to compare runs with and without it): carry on as if the step weren't there. A `skipped: …`
  line means it couldn't run: log it as it is. If it exits non-zero without a line, log
  `jev-check <command>: not run:` and the first line of its error. Never retry, and never block
  the run on it.
- The key comes from the environment (`TYPESAFE_API`); never type or print it.
- It sends the issue, the PR and its review threads to api.typesafe.ai, and it checks first
  that the repo is public.
