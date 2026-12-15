# Review metrics

How the live loop's reviews went, read from GitHub. A PR counts when its first `review-loop`
round falls in the date range; all its rounds count, later ones too. A round is one
`review-loop` outcome comment (the `<!-- agent-outcome:review-loop -->` marker).

```sh
node scripts/review-metrics/metrics.mjs --from 2026-10-21 --to 2026-10-23
node scripts/review-metrics/metrics.mjs --from 2026-10-24 --to 2026-10-31 --kinds
node scripts/review-metrics/metrics.mjs --from 2026-12-01 --to 2026-12-31 --repo umbraco/Umbraco-MCP-Base --json
```

It prints one line per PR (its rounds, e.g. `3f → 1f → pass`), then reviews per PR, how many
passed their first review, and the findings the rounds reported. A blocked first round isn't
counted as passed or failed. A PR still in review shows fewer rounds than it will end with.

- `--repo` (repeatable): default `hifi-phil/umbraco-mcp-ops`.
- `--kinds`: classifies each inline comment of review-loop's own reviews with Jev (the review
  evals' `jev.mjs`: bug, security, test_gap, agent_instructions, stale_text, wording). Sends
  the comment text and file path, not code, to api.typesafe.ai, and reads `TYPESAFE_API_KEY`
  from the repo's gitignored `.env`. It counts top-level inline comments only, so its total
  can be lower than the findings the outcomes report.
- `--json`: the summary and every PR's rounds.

It doesn't measure cost: GitHub doesn't record what a review spent.

Reference points (this repo):

| Range (first review) | PRs | Reviews per PR | Passed first review |
|---|---|---|---|
| 21–23-10-2026 (October baseline) | 24 | 3.79 | 4 of 24 |
| 24–31-10-2026 (after 2.3.17–2.3.21) | 23 | 2.39 | 9 of 23 |
