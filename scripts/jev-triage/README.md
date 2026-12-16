# Jev triage

Phase 4 of `docs/agent-orchestration/20-review-pipeline.md`: Jev (TypeSafe's System One model)
judges each hunk of a change, and the hunks it flags are the ones a reasoning model should
review in full. Sends diff hunks to api.typesafe.ai, so it runs on public repos only.

```sh
node scripts/jev-triage/shadow.mjs <base> <head> --title "<PR title>"   # one change, report-only
node scripts/jev-triage/backtest.mjs                                     # the backtest, Tier 0/1
node scripts/jev-triage/backtest-defect.mjs                              # the backtest, defect questions
```

`TYPESAFE_API_KEY` comes from the environment or the repo's gitignored `.env`. In CI it's the
`TYPESAFE_API_KEY` Actions secret; without it the shadow job skips.

## What runs

`shadow.mjs` asks the three questions in `defect-questions.mjs` about each hunk, in one request:
is there a mistake a reviewer would flag in the added lines, does it handle untrusted input or
secrets, does it change a failure path. A hunk is escalated when `defect_likely` ≥ 0.34. The
`fixed-checks.yml` job `jev triage (shadow)` runs it on every PR from this repo, annotates the
hunks it would escalate, saves the answers as the `jev-triage` artifact, and blocks nothing.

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

The prototype's tiers (`questions.mjs`, `policy.mjs`, `askAll` in `triage.mjs`) stay for the
record and for `backtest.mjs`; the shadow job doesn't use them.
