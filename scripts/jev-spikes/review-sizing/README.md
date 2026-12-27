# Review sizing spike (27-12-2026)

Question: before `review-loop` fans out its reviewers, can Jev tell whether round 1 will find
anything? If so, low-risk PRs could get a light review. A second question: can it tell which
kinds of problem a PR will have, and so which reviewers it needs?

Short answer: a little, but not enough on its own. Jev's best PR-level question beats lines changed
only within noise. Adding one rule ("touches a skill or agent file → full review") does beat
lines. At about 90% recall that gate sends 20–29% of PRs to a light review. The category
questions mostly repeat what file paths and size already say. Security is the exception, and
it rests on only 11 PRs.

Run: `node spike.mjs` (about 4 minutes cold; seconds from cache). Output: `results.json`.

## Data

- PRs whose first review-loop round fell between 21-10-2026 and 27-12-2026, from
  `scripts/review-metrics/metrics.mjs` (inputs saved in `data/`). 123 PRs, 3 skipped (no
  round-1 head found: mcp-ops #390, #361, #319). **120 PRs, 73 with round-1 findings.**
  - umbraco-mcp-ops: 86 PRs, 63 with findings (73%).
  - Ops-Test-Umbraco-Forms-MCP-Dev: 34 PRs, 10 with findings (29%).
- Label: round 1's outcome, `review_findings` = 1 and `review_passed` = 0. No round 1 was
  blocked.
- Diff: `diff(repo, merge base, round-1 head)`. The merge base is
  `compare/<base branch>...<head>` as it is today, not at review time. It differs from the
  reviewed base only if the PR merged its base in after round 1, or its base branch changed.
- Head: `rounds.head` from the outcome JSON (33 PRs). Older outcomes don't carry it, so it
  comes from the outcome comment's text (81) or the first review-loop review's commit (6). Where
  a review-loop review exists, its commit matches the head; the mismatches I checked were
  passed rounds (they post no review) or old review bodies with a different first line.
- Issue: the PR body's `Closes #N`. The state carries its Requirements bullets, or the whole body
  when there's no such section.

### Label noise

- The number of reviewers in round 1 varies from 1 to 7 (the security reviewer is often left out
  on Markdown-only PRs). How reviewers were started (fork or spawn) also changed during the window. PRs with 3+ reviewers had findings 65% of the
  time, with 2 reviewers 39%. Part of what we predict is "how many reviewers looked".
- A finding can be minor (a stale comment). A pass can still carry Notes.
- The two repos differ a lot (73% vs 29% findings). Pooled AUCs partly measure the repo, so
  per-repo AUCs are shown too. Repo alone scores 0.69.
- Small sample: one AUC has a standard error of about 0.05. Each half has about 60 PRs, so
  thresholds picked on one half move a lot on the other.

## Questions

All PR-level questions go in one request. The state has `pr.title`, `issue.title`,
`issue.requirements`, `files` (each path with +/- counts) and `diff` (hunks clipped to 3,000
characters each, 60,000 characters in all). See `PR_QUESTIONS` in `spike.mjs`.

- `needs_change` (Noul): a careful reviewer would ask for at least one change.
- `needs_change_risk` (Noul): the change is large, subtle or spread out enough that it probably
  holds a mistake (cases, error handling, concurrency, permissions, tests, agent instructions).
- `review_depth` (Score, 0–3): none / a glance / one careful reviewer / several specialists.
- `cat_<kind>` (Noul per kind): a careful reviewer would find a problem of this kind. The kinds
  are the review evals' `KINDS` (`bug`, `security`, `test_gap`, `agent_instructions`,
  `stale_text`).
- Baseline `max_defect`: the existing `DEFECT.defect_likely` question asked per hunk (largest 30
  hunks per PR; 8 PRs had more), and the maximum taken.
- Baselines from the diff: lines changed, files, hunks, share of `.md`/`.txt` lines, repo.
- Rule + score: `depth_or_skill` (full review if any file is agent instructions, by
  `isInstructions` from the review evals' `jev.mjs`; otherwise `review_depth`), and
  `lines_or_skill` (the same with lines changed).

## Results: will round 1 find anything?

"Held-out" picks the threshold on one half (keeping ≥ 90% or ≥ 95% of finding-PRs) and applies
it to the other. The numbers are the average of A→B and B→A. "Skip" is the share of all PRs below
the threshold, which would get the light review. "Best case" picks the threshold on all 120.

| Predictor | AUC | ops / forms | vs lines (95% CI) | held-out 90%: recall, skip | held-out 95%: recall, skip | best case skip 90 / 95 |
|---|---|---|---|---|---|---|
| lines changed | 0.68 | 0.71 / 0.71 | — | 0.89, 18% | 0.96, 12% | 16% / 13% |
| files | 0.68 | 0.72 / 0.66 | −0.05…+0.07 | can't gate (ties at 1) | | 0 / 0 |
| `.md` share | 0.70 | 0.65 / 0.55 | −0.13…+0.16 | can't gate (ties at 0) | | 0 / 0 |
| max `defect_likely` | 0.68 | 0.71 / 0.59 | −0.09…+0.08 | 0.86, 24% | 0.94, 10% | 23% / 7% |
| `needs_change` | 0.64 | 0.59 / 0.66 | −0.14…+0.06 | 0.92, 19% | 0.96, 10% | 22% / 11% |
| `needs_change_risk` | 0.73 | 0.70 / 0.73 | −0.01…+0.11 | 0.88, 25% | 0.95, 17% | 23% / 18% |
| `review_depth` | 0.74 | 0.75 / 0.69 | −0.02…+0.13 | 0.90, 22% | 0.97, 13% | 23% / 14% |
| `lines_or_skill` | 0.77 | | 0.00…+0.19 | 0.90, 21% | 0.96, 13% | 22% / 11% |
| **`depth_or_skill`** | **0.80** | | **+0.01…+0.21** | 0.88, 29% | 0.93, 20% | 28% / 14% |

- Only `depth_or_skill` beats lines changed outside the noise. The rule does most of the work:
  45 PRs touch agent instructions and 38 of them (84%) had findings.
- With the best-case threshold at 90% recall, `depth_or_skill` would skip 15 of 86 mcp-ops PRs
  and 18 of 34 Forms PRs. Most of the saving is in the repo that already passes more often.
- The finding-PRs it lets through at 95% (#409, Forms #75, Forms #53) all had `stale_text`
  findings: doc or comment wording, the cheapest kind to miss.
- Tokens: the PR-level request averages 3,850 input tokens. With per-hunk DEFECT, the mean is
  9,600 per PR (median 5,600, p90 24,000, max 47,000). DEFECT adds cost and doesn't predict
  better.

### Telling examples

- Small skill edits still draw findings. mcp-ops #501 ("clear the two plain-writing Vale
  warnings", 4 lines, `review_depth` 1.06) got an `agent_instructions` finding. So did #320 (7
  lines) and #335 (10 lines). Jev rates them a glance, and lines changed rates them small. That's
  why the skill rule is needed.
- High scores that passed: mcp-ops #583 (184 lines, conflicted-PR routing, depth 2.99) and
  Forms #64 (271 lines, depth 2.87). Big, careful changes can pass, so a high score isn't a
  finding.
- Low scores that passed are what we'd expect: #643 (label colour, 2 lines), Forms #107 (doc
  paging note).

## Results: which kinds of problem?

**Reviewer attribution isn't recoverable.** Outcome comments list which reviewers ran, sometimes
with "security found nothing", but inline findings don't say which reviewer raised them. So this
part tests kinds, not reviewers. Each round-1 inline finding was classified with the review
evals' Jev Choice (`kindRequest`), so the labels are themselves Jev's. `agent_instructions` partly
follows the file path, and skill-text staleness lands there, not in `stale_text`. 119 PRs (one
finding-PR had no inline comment).

| Kind | PRs with it | Jev `cat_` AUC | among finding-PRs | lines | `.md` share | `review_depth` |
|---|---|---|---|---|---|---|
| bug | 39 | 0.82 | 0.86 | 0.80 | 0.49 | 0.80 |
| security | 11 | 0.88 | 0.87 | 0.67 | 0.64 | 0.88 |
| test_gap | 29 | 0.63 | 0.57 | **0.79** | 0.49 | **0.82** |
| agent_instructions | 30 | 0.81 | 0.76 | 0.41 | **0.89** | 0.51 |
| stale_text | 7 | 0.52 | 0.47 | 0.41 | 0.42 | 0.39 |

- `agent_instructions` and `test_gap` are told better by the file mix and size than by Jev.
- `bug` and `security` are about as well told by `review_depth`. The per-kind question adds
  little over one depth score.
- Security looks most useful for picking reviewers. In-sample, a `cat_security` threshold of 0.09
  keeps all 11 security PRs and drops the security reviewer on 57 of 119 PRs (48%). Caveats: 11
  positives, and the security reviewer didn't run on most Markdown-only PRs, so some negatives
  were never checked.

## Recommendation

- **Don't build an enforcing Jev gate yet.** The best gate (skill rule + `review_depth`) sends
  about 20–29% of PRs to a light review at roughly 90% recall. Round 1 is about 40% of all
  reviews (120 of ~295), so that saves around 5–10% of reviewer-agent spend, and less in
  mcp-ops. A one-line size rule gets most of the way there.
- **Worth a shadow run.** One 4k-token request per PR (no per-hunk DEFECT) logs `review_depth`,
  `needs_change_risk` and `cat_security` next to the real outcome. Do it on PRs where the full
  fan-out ran, so the labels are clean.
- **Try next:** (1) gate the security reviewer on `cat_security`, the biggest per-reviewer
  saving here, once there are more than 11 positives; (2) test whether a light review (1
  reviewer) catches the findings on the PRs it would get. A skipped PR isn't a missed finding if
  the light review still finds it, and this spike can't see that; (3) look at the repo's own
  history, such as how often a file's last PRs had findings. That's cheap, and Jev can't see it
  from the diff.
