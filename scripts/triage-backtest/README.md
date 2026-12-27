# triage-backtest

The evidence behind triage-loop's rules and Jev threshold (`docs/agent-orchestration/21-triage-auto-merge.md`).

- `labels/*.jsonl`: hand-checked tiers, one PR per line (`key`, `tier`, reasons). `batch_*`
  is the tuning set, `xbatch_*` the holdout, `fbatch_*` the fresh validation set.
- `tune.txt`, `holdout.txt`, `fresh.txt`: the PR keys (`<owner>_<repo>-<number>`) in each set.
  `excluded.txt`: release merge-backs and empty PRs, which aren't loop PRs.
- `backtest.mjs`: runs triage.mjs over a set and scores it against the labels.

```
node scripts/triage-backtest/backtest.mjs rules holdout
TYPESAFE_API_KEY=… node scripts/triage-backtest/backtest.mjs jev fresh
```

It reads the PRs with `gh api` (cached in `/tmp/triage-backtest-cache`). Rerun it after any
change to the rules or Jev questions; a PR rated below its label at the d-only policy is a
regression.
