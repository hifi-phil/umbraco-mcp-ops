---
name: merge-summary
description: >-
  Post the daily summary of PRs that merged themselves (triage sent them to merge-flow) to
  Slack #mcp-ops-pr-releases. Reads GitHub only; writes nothing to GitHub. Fired once a day by
  the agent-orchestration Worker's scheduler (scheduled=merge-summary since=… prs=…), only on a
  day something was sent to merge.
---

# merge-summary

The Worker's scheduler fires this at 08:00 Europe/Copenhagen with the PRs triage sent to
merge-flow since the last summary: `scheduled=merge-summary since=<ISO time> prs=<owner/repo#n,…>`.
It's the record of what merged without a person, so a person can read it in one go
(`docs/agent-orchestration/21-merge-triage.md`).

## Steps

1. **Gather, per PR in `prs`**, with github-ops:
   - its title, its link, and whether it merged (and when) or is still open. merge-flow can fail
     after triage sent it.
   - **The tier and why:** from the orchestrator's `🤖 Merge triage: tier X (…)` comment.
   - **Jev:** the merge-triage's outcome comment text, which carries the script's one-line
     summary (requests, and anything Jev raised).
   - **The review that passed it:** `review-loop` or `dependabot-review`, from the outcome
     marker on its verdict comment.
   - **CI:** the check conclusions on the merged commit, or on the head if it didn't merge.
2. **Post one message** to `#mcp-ops-pr-releases` with the Slack MCP tools:
   `mcp__Slack__slack_search_channels` to find the channel, then `mcp__Slack__slack_send_message`.
   - **The header:** "Merged themselves since <since, as DD-MM-YYYY HH:MM Copenhagen time>: <n>".
   - **One line per PR, grouped by repo:** `#<n> <title>`, tier, driver, review, CI, and a link.
   - **Not merged:** list any PR that didn't merge, with its state, under its own heading. Those
     need a person.

   Keep it to facts from GitHub. Don't assess the changes.
3. **Stop.** This run reports nothing to the orchestrator. It has no outcome, and its fire names no
   issue.

If Slack can't be reached, stop without retrying. The scheduler doesn't re-send a day it has
already fired.
