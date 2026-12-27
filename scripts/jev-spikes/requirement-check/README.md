# Spike: requirement check (27-12-2026)

**Question.** Can Jev tell, for each requirement of the issue a PR closes, whether the PR's diff
meets it? This is the gap that sent three PRs back after they passed loop review in round 1:
Forms #102, ops #656 and ops #663 each missed a requirement their issue stated, and a local review
in the person's session caught it.

```sh
node scripts/jev-spikes/requirement-check/spike.mjs   # results.json, summary.txt (cached)
```

## Data

- 13 loop PRs at the head round 1 of loop review saw: Forms #98–#107 and #109, and ops #656 and #663.
  Their issues give 63 items: Requirements and *How to verify* bullets.
- Each item gets a kind: `change` (the diff should contain it), `invariant` ("stays", "no handler
  change"), `process` (tests pass, a reviewer checks, the mutation check) or `after_merge`.
- **Real labels.** The 5 items a local review found missing are `not_met`:
  - Forms #102: R1;
  - ops #656: R3 (a real payload shape) and V0 (the fallback test, other-events test and e2e case);
  - ops #663: R4 and V0 (mutation survivors).
  
  The other `change` and `invariant` items are `met`, because loop review and the local review
  passed them. `process` and `after_merge` items are `cant_tell`.
- **Synthetic misses**, added to get enough of them:
  - `cross`: a met `change` requirement against another PR's diff (26 items, plainly not met);
  - `no-tests`: a requirement that names a test, against its own diff with the test files
    removed (7 items).
- Label noise:
  - the "met" labels trust two reviews;
  - the PR description used is the final one, not the one at round 1;
  - only 5 real misses exist, so the real-only numbers are a sketch.

## What was asked

- **met** (a Noul): does the diff meet the requirement? Partial work, a change in the wrong
  place, or a promise in a comment counts as not met.
- **met with the description**: the same, plus the PR's description. If the description says
  the requirement wasn't done, it counts as not met.
- **met with files**: the same, plus the full text of the changed files at the head.
- **verdict** (a Choice): met / not_met / cant_tell_from_diff.

The score is 1 − P(met). A median request is about 1,400 input tokens, and the whole spike is
172 requests.

## Results

| Set | Not met : met | AUC | Recall / false alarms at P(met) < 0.5 |
|---|---|---|---|
| All, diff only | 38 : 38 | 0.94 | 79% / 5% |
| All, with the description | 38 : 38 | 0.96 | 82% / 3% |
| Real only, diff only | 5 : 38 | 0.87 | 40% / 5% |
| Real only, with the description | 5 : 38 | 0.83 | 60% / 3% |
| Real only, with the description and files | 5 : 38 | 0.90 | 60% / 3% |
| Synthetic `no-tests` + real | 12 : 38 | 0.85–0.88 | 50–58% / 3–5% |

The real misses, one by one, with P(met) for diff only / with the description / with files:
- **#656 V0** (missing tests and e2e case): 0.09 / 0.04 / 0.05. Caught every way.
- **#663 R4** (mutation run with no survivors): 0.28 / 0.24 / 0.16. Caught.
- **#656 R3** (payload shape from a real delivery): 0.57 / **0.06** / 0.09. Caught only once
  Jev sees the description, which admitted the gap.
- **#663 V0** (the mutation check clean): 0.56 / 0.83 / 0.71. Missed as "met", but the verdict
  is `cant_tell_from_diff`, which is right: only CI shows mutation results. That's a routing
  answer, not a miss.
- **#102 R1** ("`test:all`'s comment stays accurate"): 0.80 / 0.96 / 0.91. Missed every way. The
  stale line isn't in the diff, and even with `CLAUDE.md` in full, Jev doesn't connect "Both unit
  and eval tests" to the scripts.

**The verdict Choice routes well.** Of 12 `process` and `after_merge` items, 9 got
`cant_tell_from_diff`. 36 of 38 met items got `met`.

**A narrow question, built from evidence an agent gathered, does catch #102.** The question:
"is every statement in these `CLAUDE.md` lines about `test:all` accurate, given `package.json`'s
scripts and the issue's fact?" It gave P(accurate) 0.20 for the round-1 line and 0.56 for the
reworked one. That's one case, so treat it as an anecdote, not a result.

## What it means

- Asked per requirement over the diff, Jev separates met from not met well (AUC 0.94–0.96). It's
  cheap (about 1,400 tokens) and quiet (0–5% false alarms).
- It caught 3 of the 4 real misses a diff can show, once it saw the PR description. That
  includes the one the loop review read and passed (#656 R3, "not done" in the PR's own words).
- What it can't do is notice text the diff left stale elsewhere (#102). That needs someone to find
  the statement and the evidence first. An agent in the loop can do that; a CI job can't.
- Requirements that only CI can settle (the mutation check, tests pass) should go to CI, and the
  verdict Choice already picks most of them out.

## Recommendation

Make it a script that both `issue-build-loop` (before it opens the PR) and `review-loop` (before
it reports) must run. Input: the issue's Requirements and *How to verify* bullets, the diff and
the PR description. For each item, it outputs P(met) and the verdict.
- Not met (P(met) < 0.5): the builder fixes it before opening the PR; the review raises it as a
  finding (`review-loop` "Asked for by the issue").
- `cant_tell_from_diff`: name the CI check or person that settles it.
- For "stays accurate" requirements, the agent quotes the statement and its evidence, and Jev
  judges that narrow claim.

Shadow it first: log the verdicts in the work log on the next ~10 PRs and compare them with
local reviews.

Next: more real misses (mine the eval suite's healthy and bug PRs for requirement-level labels);
a two-step version where the agent first picks the evidence for each requirement.
