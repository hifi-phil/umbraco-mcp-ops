# Spike: does this rework diff fix the finding?

Run on 27-12-2026. Asks Jev whether a diff fixes one review-loop inline finding. If it can, it
could be a cheap self-check in `rework-loop` before it pushes, and could help `review-loop`
settle earlier findings in round 2.

```sh
node scripts/jev-spikes/fix-verification/spike.mjs [--max-pos 120] [--dry]   # cached; re-runs are free
```

Output: `results.json` (summary, plus one row per pair: PR, finding id, kind, label, scores,
baselines).

## The question

One request per pair per variant. The state is `finding` (`body`, `path`, `line`, and `code`:
the last 12 lines of GitHub's `diff_hunk`, the code the comment sits on) and `diff`. Two Noul
questions (the full text is `FIXED` in `spike.mjs`):

- `fixes_finding`: after this diff, the problem in `finding.body` is gone. A different fix
  than the one suggested counts. These don't count: a change in another place, a comment only
  when the finding is about behaviour, a partial fix, or adding the code the finding
  complains about.
- `off_target`: the diff works on the finding's spot but does something other than what it
  asks.

Variant A sends the whole rework diff, clipped to 60,000 chars. Variant B sends only the
hunks on `finding.path`, or the whole diff when there are none. Lockfiles and binaries are
dropped in both.

## Data and labels

These are the 64 PRs in this repo with 2 or more review rounds, from 21-10-2026 to 27-12-2026
(`review-metrics/metrics.mjs`).

- **Positives (120):** a finding plus its own fix diff (the commit it was raised on, up to the
  fix).
  - 33 are reviewer-verified: review-loop's `rounds.settled` marks them `"fixed"`.
  - 87 are a random sample of the 247 that have only rework-loop's reply, `Fixed in <sha>`.
    These are the reworker's own claim.
  - There are 280 positives in all. `settled` only exists in recent rounds, and it holds 64
    `fixed` values against 2 `still open`. Both `still open` cases had no diff, so they were
    dropped.
- **Negatives (332), in 5 kinds:**
  - `before` (65): the finding with the rework that came just before it was raised. That
    diff can't have fixed it. It often *added* the code the finding is about, which makes it
    the hard case. Clean labels.
  - `other_pr` (120): another PR's fix diff. 101 of them touch the same file. Clean labels.
  - `fix_removed` (83): the finding's own rework with the hunks on `finding.path` taken out.
    This stands in for a rework that fixed the other findings and forgot this one. The labels
    are noisy when the fix really was in another file. Some findings ask for exactly that
    (#469, #320).
  - `after` (61): the next rework, made after the finding was already fixed. Noisy for
    settling. The finding is still fixed at that head, the diff's context lines show the
    fixed text, and the diff often refines the same lines. So it is a clean negative only
    for "did *this* diff fix it".
  - `natural` (3): replies that declined, only commented, or only partly fixed. This is the
    case that matters most, and there are too few to measure.

## Results

AUC of `fixes_finding`: the chance that a random positive scores above a random negative.

| Negatives | n | A (whole diff) | B (file hunks) | Baseline: removes the commented lines |
|---|---|---|---|---|
| All | 332 | **0.965** | 0.920 | 0.757 |
| All but `after` | 271 | **0.984** | 0.940 | |
| `before` | 65 | 0.980 | 0.955 | 0.844 |
| `other_pr`, same file | 101 | 0.993 | 0.961 | 0.890 |
| `fix_removed` | 83 | 0.971 | 0.892 | 0.476 (touches-file: 0.979) |
| `after` | 61 | 0.879 | 0.831 | 0.791 |
| `natural` | 3 | 0.989 | 0.924 | 0.515 |

- With only the 33 settled positives, AUC against all negatives is 0.970 for A and 0.897
  for B.
- Subtracting `off_target` from `fixes_finding` barely changes anything: A is 0.967.
- Baselines: "touches `finding.path`" scores 0.66 overall and 0.48 on same-file pairs.

Recall is the share of positives at or above the threshold. FPR is the share of negatives at
or above it. Variant A:

| Threshold | Recall | FPR all | `before` | `after` | `fix_removed` | same file |
|---|---|---|---|---|---|---|
| 0.5 | 100% | 33% | 31% | 57% | 46% | 14% |
| 0.7 | 99% | 17% | 15% | 38% | 20% | 5% |
| 0.8 | 94% | 12% | 9% | 31% | 16% | 2% |
| 0.85 | 88% | 6% | 5% | 18% | 7% | 1% |
| 0.9 | 64% | 4% | 2% | 15% | 1% | 1% |

Variant B at 0.7: 88% recall, 12% FPR. At 0.9: 45% recall, 3% FPR.

Tokens per request:

| Variant | Median | p90 | Max |
|---|---|---|---|
| A | 2,565 | 7,051 | 10,707 |
| B | 1,755 | 2,904 | 10,245 |

Under 900 requests in total: when A and B send the same state, they share one cache entry. Nothing came near the 32k limit.

## Examples

Scores are `fixes_finding` for variant A.

Good:

- #663, finding 5065881795. The reviewer settled it as fixed: 0.96. The diff changes the
  exact test the finding named.
- #318, finding 4340513935, with #399's diff on the same SKILL.md: 0.04. It is the same file,
  but the diff fixes another PR's findings.
- #586, finding 5051135442. The reply was "Accepted, with a comment": 0.17, with
  `off_target` 0.67. A comment-only answer to a behaviour bug was not counted as a fix.

Bad:

- #616, finding 5059757253 (`before`): 0.93. The finding says a new branch has no test. The
  diff adds that branch, and Jev read the presence of the code as a fix.
- #516, finding 4950370994 ("Partly fixed"): 0.77. It looks close to a real fix. Only
  `off_target` (0.6) hints at the problem.
- #469, finding 4925775823 (positive): A 0.71, B 0.09. The finding asked for the test in
  another file (`app.test.ts`), so variant B never saw the fix.

## Recommendation

- **review-loop, round-2 settling: worth a shadow run.**
  - Variant A at 0.9 would settle about 64% of the earlier findings without a re-check. It
    would settle 2–4% wrongly (15% on the noisy `after` kind).
  - Log Jev's score next to the reviewer's `settled` verdict on live PRs. Let it skip the
    reviewer's per-finding re-check only if the two agree.
- **rework-loop self-check before push: not worth it now.**
  - Reworks already fix nearly every finding: 64 `fixed` against 2 `still open` in `settled`.
    The extra rounds come from new findings, not unfixed old ones.
  - Jev catches a forgotten finding well (`fix_removed`), but that rarely happens. The partial
    fix is the failure worth catching, and it is unmeasured (1 case, missed).
- **Next:**
  - The shadow run above, which also collects real partial fixes as hard negatives.
  - Try a state-based question for settling: the file at the new head plus the finding.
    `after` suggests Jev already judges "is the problem gone" more than "did this diff do it".
  - Use variant A, not B.

## Caveats

- 87 of the 120 positives are the reworker's own claim, not a reviewer's verdict. The
  settled-only AUC (0.97) is close, so the claim looks reliable here.
- All pairs come from one repo and one review style. Many are prose (SKILL.md) rather than
  code.
- Jev's yes-score runs high. Negatives that touch the same lines land at 0.5–0.9, so 0.5 is
  the wrong threshold. Use 0.85–0.9.
