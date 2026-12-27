# Spike: Jev for review-loop's finding triage

Run on 27-12-2026. The question: can Jev take over review-loop's triage of candidate findings?
That triage is the *Scope check*, *Severity check* and round-2 rule in Step 2 of
`plugins/mcp-issue-loop/skills/review-loop/SKILL.md`. It answers three things: is the item in
scope, is it a real finding or a note, and does it repeat an earlier round's finding?

**Short answer:** not as the decider. Jev is near chance on scope and leans hard towards
"finding". It is good at spotting repeats (AUC 0.95), and that is worth a shadow trial as a flag.

## Files

- `collect.mjs` builds the dataset from GitHub (`data/items.json`, `issues.json`, `pairs.json`; not committed, run it first). It uses read-only `gh api` calls, cached by `lib.gh`.
- `spike.mjs` asks Jev and scores the answers. Calls are cached, so a re-run is free: `node spike.mjs`.
- `results.json` holds the numbers. `data/predictions.json` holds every answer (regenerated, not committed: `data/.gitignore`).
- `data/repeat-labels.json` holds the repeat labels I set by hand.

## Data

- PRs whose first review-loop round fell between 21-10-2026 and 27-12-2026, from
  `scripts/review-metrics/metrics.mjs --json`. That gives 89 PRs in hifi-phil/umbraco-mcp-ops and
  34 in hifi-phil/Ops-Test-Umbraco-Forms-MCP-Dev.
- Items: 984 in all (406 findings, 528 notes, 50 out of scope). I dropped the 112 items whose PR
  has no `Closes #N`. Then I took a seeded sample of 150 findings, 150 notes and all 50
  out-of-scope items, 350 in total.
  - `finding`: review-loop's top-level inline comments, matched to a round by
    `original_commit_id` = the `review-loop @ <sha>` head.
  - `note` and `out_of_scope`: bullets under *Notes* and *Out of scope* in review bodies and
    outcome comments.
- State for each item: its text, `file:line`, whether the file is agent instructions (`isInstructions`
  from `evals/review/jev.mjs`), and the issue's Requirements, *Out of scope* and Situations sections.
  Only 5 of the 100 issues have a Situations section.

**The labels are noisy.** They are the reviewer's own placement, not ground truth. I hand-checked
15 notes that Jev called findings, against the skill's rules:

- Jev was right in 4. All four are notes on agent files (`security-reviewer.md`, a `SKILL.md`).
  The skill says text an agent follows is always a finding.
- Jev was wrong in 7. These are stale code comments, a README, a PR body, and
  "pre-existing, not in this diff".
- 4 were unclear, mostly weak tests.

Overall, 24 of the 27 sampled notes on agent-instruction files got a "finding" answer.

Some labels can't be decided from this state at all:

- Notes for lines that are pre-existing, or that an earlier round already reviewed, need the diff.
- Many out-of-scope items cite another issue or a decision in the issue thread ("part 2 (#393)",
  "#537's plan asks for it"). None of that is in the issue body.

## Questions

All of these are in `spike.mjs`.

1. **Triage, a Choice:** `finding` / `note` / `out_of_scope`. Each option's description restates
   the skill's rules.
2. **Two Nouls:** `in_scope` (stays inside what the issue asked for) and `matters` (it concerns what
   runs or what an agent is told). I combined them like this: out of scope if `in_scope < 0.5`,
   else a finding if `matters ≥ 0.5`, else a note.
3. **The old kind rule:** `kindRequest` from `evals/review/jev.mjs`, unchanged. Bug, security,
   test_gap and agent_instructions count as a finding; anything else as minor.
4. **Repeats, a Noul per pair:** "`later_finding` describes the same problem as
   `earlier_finding`". That includes "the fix doesn't work" and "the same failure still gets
   through another place". A new problem that the fix introduced doesn't count.

## Numbers (350 items)

**The Choice:** 58% accuracy. One-vs-rest AUC: finding 0.83, note 0.86, out_of_scope 0.65.
Finding vs note AUC: 0.85 (0.86 in round 1, 0.84 in round 2 and later).

| truth \ Jev | finding | note | out_of_scope |
|---|---|---|---|
| finding (150) | 146 | 1 | 3 |
| note (150) | 91 | 49 | 10 |
| out_of_scope (50) | 35 | 8 | 7 |

- **The two Nouls:** 48% accuracy. `in_scope` AUC is 0.60 (scope against out of scope).
  `matters` AUC is 0.83 (finding against note).
- **The old kind rule:** 72% on finding against note (142 of 150 findings, 75 of 150 notes). It has
  no out-of-scope answer: 40 of the 50 out-of-scope items came out as finding kinds.
- **The Choice on finding against note only:** 68%. At default thresholds, the old rule does
  slightly better than the new Choice.

**How much Jev could decide alone**, for the Choice:

| top probability ≥ | items decided | right |
|---|---|---|
| 0.90 | 39% | 77% |
| 0.95 | 25% | 83% |
| 0.99 | 8% | 93% |

Almost every confident answer is "finding". That's the expensive direction to get wrong, because
a false finding costs a rework round.

**The one safe use: clear items with a low finding probability.**

- At P(finding) ≤ 0.3, Jev clears 50 of 350 items (14%; about 16% at the real mix of labels).
  None of the 150 findings was among them. By the rule of three, the true loss rate could still
  be up to about 2%.
- At ≤ 0.4, it loses 4 findings. One is a real bug: the compare call reads only 100 files. The
  margin is thin.

## Numbers (105 hand-labelled pairs)

I labelled all 105 pairs by hand, as the only labeller. The rule: the same failure in the same
behaviour, including a fix that doesn't work or the same failure getting through elsewhere. A
new problem that the fix introduced is not a repeat.

- 80 pairs were random same-file pairs: 50 with lines within 15 of each other, 30 farther apart.
  7 of the 80 are repeats.
- 25 more were the most text-similar same-file pairs. 17 of those are repeats.
- That makes 24 positives in all.

Results:

- **AUC:** 0.95 overall, 0.99 on the random set, 0.77 on the hard text-similar set.
- Leaving out the 3 re-raises the reviewer itself marked "Still open" also gives 0.95.
- **At p ≥ 0.5:** 62% recall and a 1% false-positive rate.
- **At p ≥ 0.3:** 83% recall and a 15% false-positive rate.
- **Confident answers:** 49 pairs scored ≤ 0.1, and all 49 were truly not repeats. Only 2 scored
  ≥ 0.9, and both are explicit "Still open" re-raises.
- **The misses (repeats that scored low)** are "fix didn't fully work" cases. In one, a contradiction
  about gate 4 resurfaced through the gate order (0.18). In another, an undefined file set was
  replaced by a still-ambiguous one (0.19).

I couldn't check the 9% repeat figure from this data. Most PRs before #614 carry no `settled` map
in their outcome JSON.

## Tokens

| request | input tokens |
|---|---|
| triage call (3 questions, issue sections in the state) | about 1,200 per item |
| old kind call | about 720 per item |
| repeat pair | about 780 per pair |

## Examples

- A note that Jev scored 0.91 finding: "`post-outcome.sh:16-25`: the header still says only bad
  JSON… exit non-zero". This is a stale script header. By the skill's rules it's a note.
- An out-of-scope item that Jev called a finding (0.98): "Success posted for required checks without
  running them: #537's plan asks for it". The scope decision lives in another issue's plan.
- A repeat that Jev caught (0.79): "A skipped reply is lost, not delayed" against, one round
  later, "A skipped `DISCUSSION_REPLY` is dropped for good".

## Recommendation

- **Don't let Jev pre-triage scope or severity in review-loop.**
  - Scope sits near chance, because the scope facts aren't in the issue body.
  - Severity leans towards "finding". It can't see the diff, so it can't tell "pre-existing" or
    "already reviewed" from a real finding.
  - The one safe cut, clearing items with P(finding) ≤ 0.3, removes about 15% of items. Triage
    is one pass over all candidates, so that saves little.
- **Try Jev as a repeat flag, in shadow first.** It would sit in Step 2's *Settle earlier rounds'
  findings*, once the fresh findings are formed:
  - Score each fresh finding against each earlier thread in the rounds file.
  - Hand the reasoning model every pair at 0.3 or higher: "this may be the same problem as
    thread X, which you mark fixed/answered; it's a finding only if the fix doesn't work".
  - The reasoning model still decides. Jev can't tell an allowed "fix doesn't work" re-raise
    from a repeat that should be stopped. The thread's status and the round-2 rule can.
  - Cost: about 780 tokens a pair. A round with 3 findings and 6 earlier threads costs about 14k.
- **What to try next:**
  1. Relabel 100 triage items by hand against the skill's rules, to split Jev's errors from
     reviewer noise.
  2. Add the diff hunk at the line, and a code-computed flag for "line changed in this round's
     diff", then re-test severity.
  3. Shadow-run the repeat flag on the next 20 later-round reviews. Count how many flagged pairs
     the review then sets aside.
