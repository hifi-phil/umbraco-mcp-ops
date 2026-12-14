#!/usr/bin/env bash
# Runs the review eval suite locally. Extra arguments go to `claude plugin eval`, e.g.
#   run.sh --tag replay                       # step 4 only, on recorded reviewer reports
#   run.sh --case 'pr432-r1' --runs 1         # one e2e case, once
#   EVAL_REVIEWER_MODEL=sonnet run.sh --tag e2e --runs 1   # cheaper reviewers, smoke only
# An e2e case-run costs about $1.50 on Opus; a replay a few cents. Results go to
# .eval-results/<timestamp>/ at the repo root. The judge is Sonnet: Haiku misgraded clear matches.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../../.." && pwd)"
"$here/fetch-review-agents.sh"
node "$here/build-cases.mjs"
exec claude plugin eval "$here/../.." \
  --scaffold --trust-plugin --ablation none --no-publish --threshold 0 --judge-model sonnet \
  --output-dir "$repo/.eval-results/$(date -u +%Y-%m-%dT%H-%M-%SZ)" "$@"
