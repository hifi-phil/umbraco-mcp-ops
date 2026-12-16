# Jev triage

Phase 4 of `docs/agent-orchestration/20-review-pipeline.md`: Jev (TypeSafe's System One model)
judges each hunk of a change, and the hunks it flags are the ones a reasoning model should
review in full. Sends diff hunks to api.typesafe.ai, so it runs on public repos only.

```sh
node scripts/jev-triage/shadow.mjs <base> <head> --title "<PR title>"   # one change, report-only
node scripts/jev-triage/backtest.mjs                                     # the backtest, Tier 0/1
node scripts/jev-triage/backtest-defect.mjs [--score-only]               # the backtest, defect questions
node scripts/jev-triage/live.mjs [--last 20] [--in-file] [PR numbers...]  # the rules on merged loop PRs
```

`TYPESAFE_API_KEY` comes from the environment or the repo's gitignored `.env`. In CI it's the
`TYPESAFE_API_KEY` Actions secret; without it the shadow job skips.

## What runs

`shadow.mjs` asks the four `DEFECT` questions in `defect-questions.mjs` about each hunk, in one
request: is there a mistake a reviewer would flag in the added lines, is the change to text an
agent or person reads rather than code, does it handle untrusted input or secrets, does it change
a failure path. A hunk is escalated when `defect_likely` ≥ 0.34, and `route()` gives its Phase 5
route. The `fixed-checks.yml` job `jev triage (shadow)` runs it on every PR from this repo,
annotates the hunks it would escalate, prints the routes, saves the answers as the `jev-triage`
artifact, and blocks nothing.

With the PR description, it also asks `PROSE`: the `plain-writing` judgments Vale can't make (does
the first line state the result; does it say how the change was checked), reported in the job
summary.

## The backtest (16-12-2026)

On the review eval suite: 23 mined bug cases, 8 October cases (44 known bugs, each located to a
hunk) and 29 healthy PRs, 1,262 hunks in all. Answers are cached under `.eval-cache/jev*/`.

| Approach | Tune: recall, hunks escalated | Holdout: recall, escalated |
|---|---|---|
| Prototype tiers (`questions.mjs`, `policy.mjs`) as written | 36%, 13% | — |
| Its risk score, best threshold | 92%, 50% | 88%, 57% |
| **`defect_likely` ≥ 0.34** (chosen on tune) | **97%, 41%** | **88%, 39%** |

All 44 bugs: 42 caught (95%) with about 41% of hunks escalated. The risk score measures how much
a wrong change could hurt, not whether it's wrong, so it can't separate bug hunks from healthy
ones; the direct question can (median 0.60 on bug hunks, 0.29 overall). One request per hunk,
about a fifth of the tiers' tokens. The two misses: ops #19 (defect 0.31, untrusted 0.86) and
October #446's leftover wording, which the leftover-text check covers.

## Live PRs (16-12-2026)

`live.mjs` takes merged loop PRs outside the eval suite, asks the defect questions about every
hunk at each head review-loop reviewed, and counts a finding (an inline review comment) as caught
when an escalated hunk covers its line. Answers are cached under `.eval-cache/jev-live/`.

On the 12 most recent such PRs (#367 to #512), 75 findings and 786 hunks:

| Files | Recall | Hunks escalated |
|---|---|---|
| Code | 30 of 32 (94%) | 40% |
| Skill and doc text (`.md`) | 29 of 43 (67%) | 49% |
| All | 59 of 75 (79%) | 46% |

Code holds the backtest; text doesn't. The text misses are mostly wording a change elsewhere made
stale or contradictory, which a question about one hunk can't see.

## Phase 5 routing (16-12-2026)

`route()` in `defect-questions.mjs`: text hunks (`.md`, `.txt`) always get the full review, and
code hunks when `defect_likely` ≥ 0.34; other code hunks get a light pass. The shadow job prints
each hunk's route. `live.mjs` and `backtest-defect.mjs --score-only` score it:

| Rule | Live PRs | Backtest |
|---|---|---|
| Defect only | 80%, 55% skip the full review | 95%, 60% skip |
| **Route: text by extension, code by defect** | **97%, 21% skip** | **100%, 51% skip** |
| Text by Jev's `changes_text` (≥ 0.5) | 97%, 16% skip | — |
| Text only when `IN_FILE` (≥ 0.3) or defect flags it (`live.mjs --in-file`) | 85%, 49% skip | — |

Jev's `changes_text` reads comment-only code hunks as text, even when told comments are code,
so the extension decides and the answer is only logged. `IN_FILE` sees the whole file at the
reviewed head (about 630k tokens for 204 distinct text hunks) and didn't separate the hunks
reviewers flag, so text keeps the full review.

### The MCP repos, live (16-12-2026)

`live.mjs --repo umbraco/<repo>` on the merged loop PRs of Umbraco-MCP-Base, Umbraco-CMS-MCP-Editor
and Umbraco-CMS-MCP-Dev. review-loop never ran there, so the findings are the files the
`mcp-review` comments name, mostly without a line, so the check is per file and looser. It's a
small set: 13 PRs, 19 findings located, 178 hunks.

| Rule | Recall | Hunks that skip the full review |
|---|---|---|
| Route: text by extension, code by defect | 14 of 19 (74%) | 63% |
| Text by Jev's `changes_text`, code by defect | 16 of 19 (84%) | 49% |

The saving is about three times this repo's (63% against 21%), as the backtest suggested
(56%), but recall is lower than the backtest's 20 of 20. Two of the misses are text inside
code that Jev labelled correctly: a JSDoc claim, and an MCP tool's description (`changes_text`
0.97), which is a prompt an LLM reads. The others are code scored 0.22 to 0.26: a stale version
constant, a test that only asserts constants, and a generated dependency list. Neither rule
reaches the 90% bar on these PRs.

### A separate question for tests (16-12-2026)

`TESTS` (`live.mjs --tests`) asks about each test hunk with the same PR's code hunks beside it:
would these tests still pass with the code change reverted, or do they check only constants or
mocks? Across this repo and the two MCP repos (93 findings, 963 hunks):

| Rule | Recall | Hunks that skip the full review |
|---|---|---|
| Route | 86 (92%) | 29% |
| Route, and test hunks when `tests_weak` ≥ 0.5 | 88 (95%) | 21% |
| Route, and every test hunk | 89 (96%) | 19% |

It recovers two of the three test misses (0.52 and 0.88) but flags most test hunks, so it does
little better than reviewing every test, for about 790k tokens. On the MCP repos, where tests are
a large share of code hunks, either one takes the skip from 63% to between 20% and 49%. Not used.

The prototype's tiers (`questions.mjs`, `policy.mjs`, `askAll` in `triage.mjs`) stay for the
record and for `backtest.mjs`; the shadow job doesn't use them.
