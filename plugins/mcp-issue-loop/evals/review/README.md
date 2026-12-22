# Review eval suite

Local evals for `mcp-review`, run in report-only mode as `review-loop`'s Step 2 runs it.
Each case is one real review round: the repo at the reviewed head, an `llm` grader per
finding that review raised and the next push fixed, and a `noise-` grader per minor item it
kept as a note. Plan and phases: `docs/agent-orchestration/20-review-pipeline.md` (Phase 1).

```sh
E=plugins/mcp-issue-loop/evals/review
$E/run.sh --tag replay --runs 2 -j 3 --json r.json   # step 4 only: about $0.35 a run
$E/run.sh --tag e2e --case 'pr432-r1' --runs 1       # one whole review: about $1.50
node $E/noise.mjs r.json --show                      # noise: minor items, and wrong or real findings on healthy cases
node $E/classify.mjs                                 # check cases.json's labels with Jev
```

Two kinds of case, both built from `cases.json` by `build-cases.mjs` (`run.sh` runs it, so
edit `cases.json`, not the generated directories):

- **e2e** (`pr<N>-r<N>/`): the whole review, reviewers spawned. About $1.50 and 1–3 minutes
  a run on Opus; the full set at 3 runs is about $38 and 25 minutes. Pass `--keep-temp` to
  keep traces for recording.
- **replay** (`pr<N>-r<N>-replay-<n>/`): mcp-review's step 4 only, on reviewer reports
  recorded from an e2e run. Use these to iterate on the consolidate-and-verify step.
  `node record.mjs <result.json>` records them from a `--keep-temp` run into
  `recordings/` (committed).

Runs use your Claude login and count against its usage: run large sets when that's free.
Results go to `.eval-results/` at the repo root. The judge is Sonnet (`run.sh` sets it):
Haiku misgraded clear matches.

- **Reviewer agents**: eval runs load only the plugins a case names, and only from inside
  the plugin under test, not `~/.claude/agents`. `fetch-review-agents.sh` puts Anthropic's
  `pr-review-toolkit` in this plugin's `.eval-cache/`, at the commit `cloud-skill-sync`
  pins. Their names carry a plugin prefix here (`pr-review-toolkit:code-reviewer`), which
  the prompt states.
- **No git in the sandbox**: each case's `checkout.sh` clones this repo at the reviewed
  head and writes `change.diff` before the run starts.
- **Jev** (`jev.mjs`, TypeSafe): one question says what kind of problem a review item is,
  and a fixed rule maps the kind to finding or minor. `classify.mjs` checks the labels in
  `cases.json`; `noise.mjs` counts minor items among the findings a run kept. Both send
  item text and file paths (not code) to api.typesafe.ai, and read `TYPESAFE_API_KEY`
  from the repo's gitignored `.env`.
- **Judge** (`noise.mjs`, healthy cases only): a finding Jev doesn't call minor goes to
  `claude -p` (Sonnet, `Read`/`Glob`/`Grep` only) in a shallow clone of the case's repo at
  its reviewed head (user settings only, no project hooks or MCP from the clone), which says whether the claim is true of the code: `real` or `wrong`.
  It works on any result file and will misjudge some; check a
  sample of its calls by hand. It needs `claude` logged in and network access to the repo.

## What to run for a change

Only the content we control needs testing each time. Anthropic's `pr-review-toolkit` agents
are pinned and don't change unless we bump the pin, so their reports are recorded once and
replayed.

| Changed | Run | About |
|---|---|---|
| `mcp-review` step 4 (consolidate, verify, the bar) | `run.sh --tag replay --runs 1` | $15 |
| our `security-reviewer` agent | `run.sh --tag agent --runs 1` | $3 |
| which agents run, their model, or the toolkit pin | `run.sh --tag e2e` (overnight) | $70 a run of each case |

Use `--runs 3` only when a result is close to the run-to-run swing. After adding cases,
record them once: `run.sh --tag bug --runs 1 --keep-temp --json r.json`, then
`node record.mjs r.json` and `node kinds.mjs` (Jev tags each finding's kind; the
security-reviewer cases are the ones with a security finding).

## Mined cases

`mined.json` holds cases mined from merged PRs in this repo and the Umbraco MCP repos, the
way Anthropic's `/eval-builder` builds a set for `/code-review`. They're e2e only, named
`<repo>-pr<N>`, and tagged `mined`, `bug` or `healthy`, and `tune` or `holdout`.

- **bug**: a PR a later fix traces back to, or the commit where no PR wrote the lines (`<repo>-c<sha>`: history copied in, a direct push). Its grader is the defect the fix corrected. A fix is a PR titled fix or revert, or one that names a closed issue.
- **healthy**: an older PR no fix traces back to. It has no grader of its own: "no later
  fix" means nobody fixed it, not that nothing was wrong, so a finding on it is noise only
  when it's wrong or minor. `noise.mjs` gives each Important finding a verdict (`real`,
  `wrong` or `minor`) with a one-line reason, and reports "noise findings per healthy run" (divided by the number of healthy runs, so it does not change with `--runs`; it warns and exits 1 if any finding is unjudged, or a healthy run's reply is empty or has a findings heading or the word "important" but no numbered findings and no "none found" statement).
- **holdout**: a fixed third of each kind. Tune on `tune`; run `holdout` only to report a
  total, so a rule is checked on cases it wasn't written for.

Rebuilding the set, from the repo root (the clones and working files go to
`.eval-cache/mine/`, gitignored):

```sh
node $E/mine.mjs       # clone, blame each fix PR's changed lines to the PR that wrote them
node $E/triage.mjs     # Jev: was it a bug, could review have seen it; writes a packet each
# read each packet in .eval-cache/mine/packets/ and write keys-<n>.json (keep or reject,
# and the answer key): see mined.json for the shape
node $E/assemble.mjs   # kept keys + as many healthy PRs -> mined.json
node $E/score.mjs r.json   # recall on bugs (most runs agree), bug recall, by tune/holdout
```

`triage.mjs` sends PR titles, bodies and diffs to api.typesafe.ai; every repo mined is
public. A mined case's `checkout.sh` clones from `.eval-cache/mine/` when it's there, and
from GitHub when it isn't.
