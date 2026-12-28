# build-triage-backtest

The evidence behind build-triage's rule (`docs/agent-orchestration/22-build-triage.md`, "Proving it").

- `outcomes.mjs`: what happened to each loop issue, from GitHub. It records the body as first
  written, its PRs, the finding rounds, and whether it got stuck, blocked, closed or merged. From
  that, it works out the verdict the issue should have had. Shadow verdicts are paired with it too.
- `labels/outcomes.jsonl`: that result on 28-12-2026, without the bodies.
- `labels/causes.jsonl`: the hand-checked main cause of each of the 29 that went wrong: the issue,
  the builder, the reviewer, infra or a person.
- `candidates.mjs`: text-only judges (Jev, or Sonnet with no tools).
- `code-triage.mjs`: the real skill on Sonnet, reading the repo as it was when the issue was
  opened. The skill's answers go through `decide.mjs`, as they do live.
- `score.mjs`: scores the text-only judges against the outcomes.

```
node scripts/build-triage-backtest/outcomes.mjs hifi-phil/umbraco-mcp-ops hifi-phil/Ops-Test-Umbraco-Forms-MCP-Dev --out /tmp/bt-outcomes.jsonl
node scripts/build-triage-backtest/code-triage.mjs /tmp/bt-outcomes.jsonl <n,n,...> --out /tmp/bt-code.jsonl --trees /tmp/bt-trees
node scripts/build-triage-backtest/code-triage.mjs /tmp/bt-outcomes.jsonl <n,n,...> --repo hifi-phil/Ops-Test-Umbraco-Forms-MCP-Dev --clone <full clone> --out /tmp/bt-forms.jsonl --trees /tmp/bt-trees-forms
```

`code-triage.mjs` runs `claude -p` on the seat: one session per issue, with read-only tools. Rerun
it after any change to the skill's questions or to `decide.mjs`. The bar is no `build` on an issue
whose main cause was the issue itself.
