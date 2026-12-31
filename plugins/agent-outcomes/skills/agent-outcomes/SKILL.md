---
name: agent-outcomes
description: >-
  Shared skill for writing the structured outcome artifact a loop appends to a
  comment it already posts — one marker format, one growing catalog of
  outcome shapes. The agent-orchestration Worker reads the artifact and applies
  the labels itself. Load this whenever a loop skill needs to report
  build_succeeded, build_blocked, release_blocked, release_published, or any
  other cataloged outcome, or when adding a new outcome type to the catalog.
  Reports go through post-outcome.sh, which signals the Worker and prints the
  comment body to post. Bundles hooks that send heartbeats, and blocked and
  ended signals when a session waits on a permission prompt or stops early.
---

# agent-outcomes

The loops in this marketplace do one job and report what happened. The agent-orchestration
Worker (`worker/` in `umbraco-mcp-ops`; see `docs/agent-orchestration/11-outcome-artifact.md` in
that repo) decides what happens next, but it can only do that once the fact it needs exists
somewhere machine-readable. This skill is the one place that format is defined, so the loops
don't each invent their own. The Worker reads the artifact from the comment and applies the
labels itself, so the loop **must** write it.

## How to report: the script

**Report an outcome through `post-outcome.sh`, then post the body it printed.** Never
hand-write the marker.

```
bash ~/.claude/skills/agent-outcomes/scripts/post-outcome.sh <outcome> '<json>'
```

For example `post-outcome.sh build_succeeded '{"outcome":"build_succeeded","pr":123}'`. The
script:
- reads the run (`route=… repo=… number=…`, from the fire text; a specialist agent's raise run has no
  number, and is reported by its `agent=<id>`) and validates the JSON, and
  that its `outcome` is the one named. On bad JSON or a mismatch it exits non-zero
  with a message and sends nothing: fix the call, don't write the marker by hand. With no
  run found it sends nothing but still prints the body (the routine taken from the
  outcome's name), and the Worker recovers the outcome from the posted comment. An
  outcome whose name the script can't map to a routine then exits non-zero and prints
  nothing;
- POSTs `{kind:"outcome", routine, issue, outcome}` to the Worker's `/routine-signal`
  (`AGENT_OUTCOMES_ENDPOINT`, bearer `AGENT_OUTCOMES_TOKEN`), retrying once. The Worker
  applies it as authoritative, within seconds, whether or not the comment's webhook
  arrives; whichever of the two lands second is deduped. A failed POST is not an error: the
  comment still carries the outcome;
- prints the exact comment body (the marker plus the fenced JSON) on stdout.

**A specialist agent's raise run is the exception** (its fire names no issue number;
`agent_issue_proposed`, `agent_noop`): the signal is the whole report. The script sends it with the
run's own `log_token`, which it finds in the fire text itself (never type it), because the Worker
takes an agent's outcome only from the run it fired; `AGENT_OUTCOMES_TOKEN` alone is refused. It
prints no body, and nothing is posted on GitHub. A report that didn't get through exits non-zero, saying why.

Append that body, as printed, to the comment you post (see [The rule](#the-rule)). The
routine name in the marker is the run's, so it's right without your passing it.

This plugin's hooks (`hooks/`) signal the Worker too, in a session the Worker fired. They
need the same env vars. Without `AGENT_OUTCOMES_ENDPOINT` they send nothing (they still
record the run); without `AGENT_OUTCOMES_TOKEN` the Worker refuses what they send:
- `PostToolUse` (`report-completion.sh`): a **heartbeat** naming the current step, at most
  once a minute. It keeps the watchdog's deadline moving, and an expiry quotes the last step.
  It never reports an outcome and infers nothing from a tool call's text.
- `Notification` for a permission prompt (`report-early-end.sh`): **blocked**, naming the tool,
  plus the command's first plain words (up to 5, 20 characters each after the first, cut at 80 characters, ending before the first flag (a word starting with `-`) and at the first word with `=`, `:`, `@`, a quote or other odd characters; read from the transcript when the event has no `tool_input`, and only when the last assistant message has a single call to that tool). The Worker comments at once and the watchdog is then due 10 minutes later.
- `SessionEnd` (`report-early-end.sh`): **ended**, unless it delivered an outcome
  for this run (`post-outcome.sh`). The Worker then treats the run as the watchdog would on expiry.

## Finished with no outcome

A loop whose finished path reports no outcome (merge-flow after a merge, rework-loop after a
push) records that with `bash ~/.claude/skills/agent-outcomes/scripts/post-outcome.sh --done`.
It sends and prints nothing; it marks the run reported, so the Stop hook doesn't nudge a
finished run. Never use it where the skill names an outcome.

## The rule

**Append to a comment you're already posting** (a specialist agent's raise posts none, above). The body the script printed gets appended to
a comment your loop already posts, as a trailer. Never post a comment solely for this, and
never skip your loop's real action because you reported an outcome.

## The format

````
<!-- agent-outcome:<your-skill-name> -->
```json
<the exact shape for your outcome, from the catalog below>
```
````

- `<your-skill-name>` is this skill's own name exactly as it appears in its
  `SKILL.md` frontmatter (e.g. `issue-build-loop`) — not a display name, not
  an abbreviation. It's what `graph/constants/routines.ts`'s `ROUTINES`
  constant holds, and what the parser matches against.
- The JSON must match one of the shapes in the catalog **exactly**. An
  outcome with no row below doesn't exist yet — see
  [Adding a new outcome](#adding-a-new-outcome) before inventing one.

## Outcome catalog

| Routine | Outcome | Shape | Reported from |
|---|---|---|---|
| `issue-build-loop` | `build_succeeded` | `{"outcome":"build_succeeded","pr":<PR number>}` | Step 3, once the pre-PR checks are clean |
| `issue-build-loop` | `build_blocked` | `{"outcome":"build_blocked","reason":"<one line>"}` | Step 3, when the issue is recorded as blocked |
| `auto-release-loop` | `release_blocked` | `{"outcome":"release_blocked","reason":"<one line>"}` | Step 2.5 on a BLOCK verdict from `release-reviewer`, or Step 1 when a re-run stops (`<dev>` commits missing, unreviewed commits on the branch, only one of branch/PR exists, or the PR doesn't qualify) |
| `release-publish` | `release_published` | `{"outcome":"release_published","version":"<version>","tag":"<the tag the repo made>"}` | Its last step, once the tag exists, the note is posted and `main` is merged back into `dev`; `tag` exactly as the repo named it |
| `auto-release-loop` | `release_approved` | `{"outcome":"release_approved","pr":<PR number>,"sha":"<reviewed head SHA>","version":"<version>","merge_method":"merge" \| "squash" \| "rebase"}` | End of Step 2.5 on a pass: the orchestrator merges (that way, pinned to `sha`) and fires `release-publish` |
| `review-loop` | `review_passed` | `{"outcome":"review_passed","rounds":{"head":"<head SHA reviewed>","base":<sha or null>,"settled":{"<thread id>":"<status>"}}}` | Its verdict comment on the PR (Step 4), when nothing survives the review |
| `review-loop` | `review_findings` | `{"outcome":"review_findings","findings":<count>,"rounds":{"head":"<head SHA reviewed>","base":<sha or null>,"settled":{"<thread id>":"<status>"}}}` | Its verdict comment on the PR (Step 4), after the PR review with one inline comment per finding; `findings` is how many |
| `review-loop` | `review_blocked` | `{"outcome":"review_blocked","reason":"<one line>"}` | Its verdict comment on the PR (Step 4), after a PR review saying why the approach is wrong, or that the reviewers couldn't be spawned |
| `merge-triage` | `merge_triage_tiered` | `{"outcome":"merge_triage_tiered","tier":"a" \| "b" \| "c" \| "d","head":"<full head SHA rated>","driver":"<file or fact that set the tier>"}` | Its last step: the orchestrator decides whether the PR merges itself, from the tier and the repo's switches |
| `build-triage` | `build_triage_rated` | `{"outcome":"build_triage_rated","verdict":"build" \| "discuss" \| "person" \| "hold","reason":"<one or two sentences>","decision":"<for person: what needs deciding>","overlap":"<for hold: the issue or PR>"}` | Its last step: the orchestrator starts the lane the repo's switches allow, leaves it as a recommendation, or holds the issue with `ai-blocked` |
| `rework-loop` | `rework_no_change` | `{"outcome":"rework_no_change","reason":"<one line>"}` | Its closing comment on the PR when there is nothing to push; the orchestrator takes `auto-reworking` off |
| `merge-flow` | `merge_blocked` | `{"outcome":"merge_blocked","reason":"<one line>"}` | Its comment on the PR on a hard block the orchestrator's gate missed; the orchestrator swaps `auto-merging` for `merge-blocked` and comments the reason |
| `issue-discuss-loop` | `discussion_capped` | `{"outcome":"discussion_capped"}` | Its comment on the issue at the round cap; the orchestrator takes `ai-discussing` off |
| `issue-discuss-loop` | `discussion_agreed` | `{"outcome":"discussion_agreed"}` | Its signed comment on the issue, only in a round answering a trusted person who confirmed the plan or settled the last open question, with the plan already in the body; never on a first fire, a stub rewrite or a critique. The orchestrator takes `ai-discussing` off and re-triages the issue, unless a person has commented since |
| `agent-<id>` | `agent_issue_proposed` | `{"outcome":"agent_issue_proposed","agent":"<id>","title":"<issue title>","body":"<issue body>"}`, or with `"issues":[{"title":"…","body":"…"}, …]` in place of `title` and `body` | A specialist agent's `raise` hook, once it has written an issue, or the parts of one finding, that clear the evidence bar. `issues` (1 to 5, no two with the same title, at most 50,000 characters of titles and bodies in all) is for the parts of one finding that must be built separately; one bad item refuses the whole report. They are raised in order, up to the agent's caps |
| `agent-<id>` | `agent_noop` | `{"outcome":"agent_noop","agent":"<id>","reason":"<one or two sentences>"}` | A specialist agent's `raise` hook, when nothing clears the bar |
| `agent-<id>` | `agent_reply` | `{"outcome":"agent_reply","agent":"<id>"}` | A specialist agent's `discuss` hook: appended to its answer on the issue it raised. Never sign that comment with the `issue-discuss-loop` marker: unsigned, it starts the next round like any reply. After 3, the orchestrator moves the issue from `ai-discussing` to `ai-blocked` |
| `agent-<id>` | `agent_plan_agreed` | `{"outcome":"agent_plan_agreed","agent":"<id>"}` | Its `discuss` hook, when nothing is open: the orchestrator takes `ai-discussing` off and re-triages the issue. Only accepted straight after an `issue-discuss-loop` comment: if anyone replied since, the discussion stays open |
| `agent-<id>` | `agent_needs_person` | `{"outcome":"agent_needs_person","agent":"<id>","decision":"<what needs deciding>"}` | Its `discuss` hook, when only a person can decide: the orchestrator moves the issue from `ai-discussing` to `ai-blocked` and names the decision |

`<status>` is one of `fixed`, `answered`, `answered (note)`, `answered (settled)`, `still open` (refused on a `review_passed`). `rounds` must match the rounds file `review-loop`'s `earlier-rounds` script wrote: its head, its base, and one status per thread in it, plus one per `unthreaded` finding (a body-only finding, id `body:<review id>:<n>`).

That's the full catalog. `agent_reply` is the one outcome with no event of its own: `translate()`
reads it as `discussion_reply`. Two events in the reducer's vocabulary are
**deliberately not here**, on purpose rather than by omission:
`rework_pushed` (`rework-loop`) is sourced from a native
`pull_request.synchronize` webhook — a git push is already an
independently-observable GitHub event, so a self-reported comment would
be a downgrade, not an upgrade. `merge_gate_failed_soft`/
`merge_gate_failed_hard` (`merge-flow`) need a live re-check of
CI/approval/conflict state, which a comment can't carry — that's
infrastructure work, not an outcome artifact. See
`docs/agent-orchestration/11-outcome-artifact.md` for the reasoning
behind each.

## Adding a new outcome

1. Add a row to the catalog above: routine, outcome name (matching
   `graph/constants/events.ts`'s `EVENTS` — don't invent a new event name
   here), the exact JSON shape, and which step reports it.
2. Add the loop's instruction to report it through `post-outcome.sh` and append the
   body it printed to a comment it already posts — per the rules above. Point at this skill by
   name; don't inline the format into the loop's own `SKILL.md`.
3. Add the matching `translate()` case in `graph/github/from-github.ts`
   (umbraco-mcp-ops) that parses it, plus fixture tests.

Steps 1–3 land together — a catalog row with no parser, or a parser with
no catalog row, is a silent way for the two to drift. The script and hooks need no change
for a new outcome type: `post-outcome.sh` forwards any outcome whose JSON names it, and the
Worker validates the shape. The one exception is a new routine prefix: add a line for it to
the script's `case`, used when no run context is found.
