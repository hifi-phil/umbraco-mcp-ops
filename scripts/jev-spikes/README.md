# Jev in the loops: spikes (27-12-2026)

Today Jev (TypeSafe's System One model) runs only in CI: `jev triage (shadow)` scores each hunk on
its own (`scripts/jev-triage/`). Doc 20 found that weak wherever a mistake only shows against
other text. These spikes test the other option: Jev answering narrow questions **inside** the
build, review and discussion loops, where an agent already has the issue, the diff, earlier
findings and the repo.

Each spike uses real loop history from hifi-phil/umbraco-mcp-ops and the Forms test repo, both
public. That fits the 16-12-2026 decision that TypeSafe use is for public repos only. Each folder
has a re-runnable `spike.mjs` (answers cached in `.eval-cache/jev-spikes/`), its results and a
README.

```sh
node scripts/jev-spikes/<spike>/spike.mjs
```

The key: `lib.mjs` reads `TYPESAFE_API_KEY` or `TYPESAFE_API`, from the environment or the
repo's `.env`. `TYPESAFE_API` is the routine environment's variable, so a loop script built from
this can use the same helper.

## Results

| Loop step | Spike | Jev's best | Against | Verdict |
|---|---|---|---|---|
| Build, before the PR; review, before reporting | [requirement-check](requirement-check/) | AUC 0.94–0.96; 3 of the 4 real misses a diff can show | — | **Build it, shadow first** |
| Review round 2: is an earlier finding fixed? | [fix-verification](fix-verification/) | AUC 0.965 (whole rework diff) | removes-the-lines check 0.76 | **Shadow it** |
| Review round 2: is a new finding a repeat? | [finding-triage](finding-triage/) | AUC 0.95 (0.77 on look-alike pairs) | — | **Shadow it, as a flag** |
| Review, before fan-out: does it need the full review? | [review-sizing](review-sizing/) | AUC 0.74; 0.80 with an agent-instructions rule | lines changed 0.68 | Log only; no gate |
| Review: scope and severity of findings | [finding-triage](finding-triage/) | scope AUC 0.60; Choice 58% right | old `jev.mjs` kind rule 72% | No |
| Rework, before push: did I fix it? | [fix-verification](fix-verification/) | as above | reworks already fix ~97% | Not now |
| Discussion: is the plan agreed? | [plan-agreed](plan-agreed/) | AUC 0.87, but 20% recall at P ≥ 0.5 | — | No; use a marker |

### What worked

- **Requirement check.** Every miss that sent a PR back today was a requirement the issue stated
  and the diff didn't meet: Forms #102, #656 and #663. Asked per requirement over the diff plus the
  PR description, Jev:
  - caught #656's missing tests and e2e case, #663's mutation requirement, and #656's real-payload
    requirement (the last only once it saw the description admitting the gap, P(met) 0.57 → 0.06);
  - raised 0–5% false alarms on 38 met requirements;
  - sorted most CI-only items (tests pass, mutation clean) into `cant_tell_from_diff`;
  - used about 1,400 tokens a request.
  
  It missed #102 ("this comment stays accurate"): the stale line wasn't in the diff. When the
  agent quotes the statement and the evidence, Jev separates the stale line from the fixed one
  (0.20 vs 0.56), but that's a single case.
- **Fix verification.** "After this diff, is the problem in this finding gone?" gets AUC 0.965 on
  120 real fixes against 332 negatives of five kinds, including other PRs' fixes to the same file.
  At P ≥ 0.9, about 64% of earlier findings could be settled without a reasoning-model re-check,
  with 2–4% settled wrongly. The whole diff beats only the finding's file, because fixes often
  land elsewhere.
- **Repeat flag.** "Does this later finding describe the same problem as that earlier one?" gets
  AUC 0.95 on 105 hand-labelled pairs. At p ≥ 0.3 it catches 83% of repeats with 15% false
  alarms, and every pair at ≤ 0.1 was truly not a repeat. The repeats it misses are mostly "the fix
  didn't fully work", which the round-2 rule allows anyway.

### What didn't

- **Review sizing:** Jev's PR-level questions predict round-1 findings only a little better than
  lines changed. The rule "any agent-instruction change gets the full review" does most of the
  work: 38 of 45 such PRs had findings, small ones included. A gate would save about 20–29% of
  round-1 fan-outs, roughly 5–10% of reviewer spend. Security is the one lead: on 11 positive
  PRs, a security score could drop the security reviewer on about half of PRs.
- **Scope and severity:** Jev can't see the issue thread, other issues or the diff's history, and
  it leans to "finding". One safe cut exists: items with P(finding) ≤ 0.3, about 15%, had no real
  findings. But it saves little.
- **Plan agreed:** Jev reads "does this message still ask something?" well, but agreement depends
  on what the person does next. Agents nearly always end with a question or a default.

## The pattern that works

Jev does well on a **narrow question over evidence the loop already has**: one requirement
against one diff, one finding against one fix, two findings against each other. It does poorly
on whole-change judgments (is this PR risky, is this in scope) and on anything that needs text
nobody put in front of it. So:
- **The agent or script gathers the evidence; Jev judges one claim.** This is exactly what a CI
  job can't do and a loop can.
- **Code picks the candidates; Jev doesn't search.** Requirements come from the issue's sections,
  findings from the review threads, diffs from git.
- **Use thresholds, not "yes" at 0.5.** Jev's yes-scores run high; the useful cut was 0.85–0.9
  for fix verification and below 0.5 for "not met".

## Proposed next step: one script in the loops, shadow first

Build `jev-check.mjs`: a checkJs'd `.mjs` with JSON in and out, run by named skill steps so it
can't be skipped (the lesson of `push-branch.sh`). Two subcommands:
- `requirements` (issue, diff, PR description): P(met) and the verdict per Requirements and
  *How to verify* bullet.
  - `issue-build-loop` runs it before opening the PR and fixes what's not met.
  - `review-loop` runs it before reporting, and turns not met into "Asked for by the issue"
    findings.
- `settle` (earlier findings, rework diff, new findings): P(fixed) per earlier finding, and a
  repeat flag per new-against-earlier pair. `review-loop`'s round-2 settling reads both, and the
  reasoning model still decides.

Rules for the script:
- **Fail open and say so:** no key, a private repo, or a TypeSafe error means "skipped",
  never a block.
- **Public repos only:** it checks the repo's visibility before sending anything.
- **Key:** it reads `TYPESAFE_API` in routines (or `TYPESAFE_API_KEY`).
- **Shadow:** results go to the work log only.
- **Swappable backend:** one `judge(state, questions)` interface, so a small-model call can
  replace Jev for private repos (vendor-neutral).
- **When it acts:** after about 10 shadow PRs, compared with local reviews and the reviewer's
  `settled` verdicts.

Not proposed: a review-sizing gate (log the Score in the same shadow run instead), Jev scope or
severity triage, a rework self-check, a discussion hand-off gate.

## Caveats

- Labels are mostly the loops' own judgments (`settled`, where the reviewer put an item), plus
  hand labels by the spike agents (105 repeat pairs) and by me (5 real requirement misses).
- The requirement-check spike has only 5 real misses; synthetic misses fill out the numbers.
- The merge base for old PRs is computed against today's base branch.
- The spikes cost TypeSafe requests only (a few thousand in all), no seat usage.
