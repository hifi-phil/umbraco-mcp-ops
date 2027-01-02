# e2e/ — the end-to-end suite

Scenarios run against the sandbox repo
[`hifi-phil/mcp-ops-e2e-testing`](https://github.com/hifi-phil/mcp-ops-e2e-testing)
on real GitHub, through the deployed orchestrator Worker. Design:
[`docs/agent-orchestration/14-e2e-testing.md`](../docs/agent-orchestration/14-e2e-testing.md).

- `stub/` is the stub agent, a small Worker that is the sandbox's Fire URL.
  It does what each loop does in orchestrated mode (`stub/src/loops.ts`),
  following the `<!-- e2e: <hint> -->` on the issue or PR. It never touches
  outcome labels; that's the orchestrator's job, and the thing under test.
- `driver/` holds the scenarios (`scenarios.ts`) and the runner, which
  ends every run with an audit of the orchestrator's answers.

## Commands

```sh
npm install
npm test          # the stub's and the driver's unit tests (no network)
npm run typecheck
npm run build     # bundles stub/ to stub/dist/index.js for tofu
npm run e2e       # every scenario against the sandbox (stub mode), ~8 min
E2E_ONLY=conflict,watchdog npm run e2e   # just the scenarios whose name contains one of these
```

`npm run e2e` uses your `gh` login (or `GITHUB_TOKEN`). It prints progress
as it goes, one tagged line per step and per label change
(`06:18:23 [CI-fix limit] #122 open [auto-merging] -> open [auto-reworking]`);
`E2E_QUIET=1` turns that off. Scenarios run five at a time, and a failed
scenario is retried once (announced as `RETRY 2/2`), for slow moments on
real GitHub; every attempt's issues and PRs still go through the audit.

The Worker and the stub must be deployed with `e2e_repo` set in
`worker/terraform/`. That also makes the sandbox's watchdog real, with a
2-minute timeout (`e2e_watchdog_minutes`), while every other repo's stays
as configured, and lowers the sandbox's CI-fix and review-round caps to 1
(`e2e_rework_cap`; the driver reads `E2E_REWORK_CAP`, default 1), so the
cap scenarios run one round instead of three. The sandbox can be private: the Worker reads CI through
its GitHub App, and so does the stub (only for check-runs, which a
fine-grained token can't read on a private repo). The driver reads CI
through the Actions API instead, so a fine-grained token works for it
(the deploy workflow's `E2E_GITHUB_TOKEN`; it needs Actions: read).

Latest full run (01-10-2026): all 21 scenarios and the audit pass in about
8 minutes.

## What the stub does

| Route | Hint | Stub does |
|---|---|---|
| `issue-build-loop` | `success` | branch off `dev`, one commit, a PR into `dev` (hint `merge`), then the `build_succeeded` marker |
| `issue-build-loop` | `blocked` | the `build_blocked` marker |
| `rework-loop` | `rework` | one push to the PR (a review rework) |
| `rework-loop` | `ci_fail` | pushes `ci-state` = `pass` (the fix) |
| `rework-loop` | `ci_never_fixed` | a push that leaves CI red |
| `merge-flow` | any but `silent` | squash-merges if CI is green and there's no conflict; comments and stops if CI is red; otherwise waits |
| `auto-release-loop` | `published` | the `release_published` marker, then closes the issue |
| `auto-release-loop` | `blocked` | the `release_blocked` marker |
| `agent` | `agent_propose` | `agent_issue_proposed` over the signal route with the fire's `log_token`, as the agent it names; no comment |
| `issue-discuss-loop` | `discuss` | one signed question per round |
| any | `heartbeat` | one `process` signal to the orchestrator's `/routine-signal`, then nothing |
| any | `complete` | one `completion` signal, then nothing |
| any | `blocked_signal` | the same `blocked` signal twice (a permission prompt, as `report-early-end.sh` sends it), then nothing |
| any | `ended_signal` | one `ended` signal (the session stopped with no outcome), then nothing |
| `issue-build-loop` | `success_by_script` | an `outcome` signal alone, as `post-outcome.sh` sends it, with no comment |
| `issue-build-loop` | `blocked_by_script` | a `build_blocked` `outcome` signal with a reason alone, as `post-outcome.sh` sends it, with no comment |
| any | `fail_fire` | refuses the fire itself (500): a fire that never got out |
| any | `silent` | nothing |

A real merge-flow polls CI for minutes, which a Worker request can't. So
the stub also has its own `check_suite` webhook (`POST /webhook`) and runs
merge-flow's gate again when CI finishes on a PR carrying `auto-merging`. It
finds the PRs by commit when GitHub's payload leaves them out, and
re-checks a gate that still reads "CI running".

## Coverage

**Scenarios** (`driver/scenarios.ts`):

- The lane:
  1. Full lane: build, PR, `auto-merging`, merged, then `auto-releasing`, published.
  2. Build blocked.
  3. Release blocked.
  4. Review rework.
  5. Discussion rounds (and `//` comments ignored).
- The merge gate:
  1. CI red before `auto-merging` (the label-time path).
  2. CI red after `auto-merging` (the `check_suite` path).
  3. The CI-fix limit → `merge-blocked`.
  4. A merge conflict → `merge-blocked`, fixed and retried → merged.
  5. A `check_suite` two PRs share, fanned out to both.
  6. Requested changes → `merge-blocked`; approved and retried → merged. The
     stub reviews as the orchestrator's App bot (`POST /review`), since the
     PR's author can't review their own PR.
- The watchdog and `ai-stuck`, one scenario each:
  1. Silent build, then a late `build_succeeded`.
  2. A heartbeat quoted by the expiry, then a late `build_blocked`.
  3. A stuck build retried.
  4. A stuck release, then a late publish.
  5. A stuck release, then a late block.
  6. A stuck release retried.
  7. A stuck rework, then a late push.
  8. A stuck rework retried.
  9. A stuck merge-flow retried.
  10. A stuck merge-flow merged by hand.
  11. A completion signal cancels the watchdog (no `ai-stuck`).
- The `blocked` and `ended` signals (`report-early-end.sh`'s, sent by the stub):
  1. `blocked`, sent twice: one comment naming the detail, labels unchanged,
     then the watchdog's expiry quotes it as the last step.
  2. `ended` with no outcome: one comment, and `ai-stuck` at once, well
     inside the watchdog's timeout, logged as a `watchdog_expired` row by
     `routine-signal`.
- The outcome signal: a build that reports through `post-outcome.sh`'s signal alone,
  with no comment, still moves to `pr-open` (hint `success_by_script`).
  A blocked one (hint `blocked_by_script`) ends at `ai-blocked`, and the Worker's comment giving the reason appears exactly once.
- Phase 7:
  1. A person clears `ai-blocked` by hand → a `manual_override` row, and
     nothing else done.
  2. The sweep: a fire that never got out (the stub refuses it, hint
     `fail_fire`) isn't touched while recent, and is re-fired once idle
     for twice its timeout (`POST /sweep`).
- The specialist agents: the first agent in `plugins/specialist-agents/agents.json` switched on and the agent pass
  forced (`POST /sweep` with `{"agents":"force"}`) → the route fired once with no issue
  number, the watchdog ends the run, and no home issue is created (checked in every agent scenario). An issue the
  scenario opens carries the hint for the stub's run; the Worker doesn't know it.
- An agent's proposal (hint `agent_propose`), with `build_triage` on, reported by signal → the Worker raises the issue, which goes
  to `ai-build-triaging`. It runs alone, after the others: the switch would triage their issues too.
- An agent in the discussion on its own issue: a round fires it, its answer starts the next round, and its
  agreement takes `ai-discussing` off and re-triages. The driver posts the agent's reports, since they count only
  from a user and the stub is a bot. Skipped until an agent in `agents.json` has the `discuss` hook.
- A PR closing an issue an agent raised (the agent's proposal, as above), with that agent switched on → both its review
  fires (before and after a rework) name it (`agent=`). The stub repeats the name; the reviews themselves are the skill's. It runs alone.
- The real `agent-outcomes` hook (`driver/hook.ts` runs it, as a routine
  session would, against the deployed Worker):
  1. Its heartbeat is quoted by the expiry.

**The audit**, after every run, over every delivery the orchestrator answered:
- none errored
- none was an event the table had no rule for
- the shared-head `check_suite` fanned out
- a redelivered label is deduped
- the D1 log agrees, delivery by delivery:
  - every row for the run's issues and PRs is enforced and applied
  - every delivery the Worker applied has exactly one row, carrying its
    delivery id and event
  - the only rows no delivery caused are the watchdog's expiries and
    retries, the sweep's re-fires, an agent's daily fire, and an `ended` signal's expiry (each by
    its own actor); a `blocked` signal logs no row

**The D1 log.** The driver reads it through the Worker's `GET /transitions`
route, which tofu turns on for the sandbox alone, with its own secret. The
driver gets that secret from `tofu output -raw e2e_log_read_secret` unless
`E2E_LOG_SECRET` is set. Scenarios check their own rows as well:
- the build, release, rework, discussion and merge events, each with its
  effect
- three soft fails and three CI-fix pushes before the hard block
- a `watchdog_expired` row for every expiry, and none when a completion
  signal cancels it

**The live-status view.** The full lane and the heartbeat scenarios read
the Worker's `GET /status` (key: `tofu output -raw status_secret`, or
`E2E_STATUS_SECRET`):
- a built issue shows its last run; a merged PR and a published release
  have no row
- a stuck issue keeps its dead run's last step, and moves to `ai-blocked`
  when the late outcome lands
- a release a person closes with `auto-releasing` still on loses its row,
  though `issue_closed`'s no-op rule applies (the order that left #443
  behind)

**Not covered, and why:**
- **Shadow mode:** `MODE` is per Worker, and the sandbox runs on the
  enforcing one. A shadow scenario needs a second sandbox on a shadow
  Worker. It's unit-tested, and was validated live in Phase 3.
- **`mergeable` still null after the Worker's re-reads:** that's GitHub's
  timing, which can't be set up on demand. It's unit-tested.
