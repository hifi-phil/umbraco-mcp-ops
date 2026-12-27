# 20. Review pipeline: fixed checks first, models for judgement

[← Index](00-index.md)

---

**Status:** Plan, agreed scope, not started. **Date:** 14-12-2026

This is the one plan for review and for how loop output reads. Change it
by editing this file, not in chat or in an issue. Work one phase at a
time; a phase ends with a measurement, and the next phase starts only
when its entry condition holds.

## Why

The October loop run (21–25-10-2026) gave 217 review findings over 23
PRs: 81 logic bugs, 45 stale or wrong prose, 26 missing or hollow tests,
24 ambiguous skill text, 15 error handling, 14 security, 6 naming. A
single Opus review (`review-loop`) judged all of it, and rounds didn't
converge: each round found something new to polish. Pre-PR checks and a
severity rule (2.3.17–2.3.21) took reviews per PR from 3.7 to about 2.2.

Much of what the reviewer found, a tool could have found the same way
every time: leftover names, unpinned or injectable workflows, shell
errors, untested lines, prose rules. The model should spend its effort
only where judgement is needed.

## The shape we're building

```mermaid
flowchart LR
    pr[PR head pushed] --> fixed[1 · Fixed checks<br/>CI, same answer every time]
    fixed -- fail --> rework[rework-loop<br/>existing CI-fail path]
    fixed -- pass --> jev[2 · Jev triage<br/>typed questions per hunk]
    jev --> claude[3 · Claude review<br/>escalated hunks + does it do the issue]
    claude --> check[one review check<br/>pass / fail]
    check --> worker[Worker reads the check<br/>applies labels]
```

Rules that hold in every phase:

- **Fixed checks decide first.** A model can soften a verdict, never add
  a blocking one on its own, and never decide security alone (as in
  [multi-code-review](https://github.com/phassle/multi-code-review)).
- **The Worker reads one check.** What produces it stays swappable: our
  pipeline, multi-code-review, or Claude Code Review and Approvals. This
  keeps the orchestrator vendor-neutral.
- **Settled points stay settled.** A decisions file in the repo records
  "intended" and "won't fix", and every stage reads it.
- **Skills never write labels** (unchanged).
- **Test locally before the real world.** A change to the review is tried
  on the eval suite (Phase 1) first, not on live loop PRs. The cases are
  real review rounds, so they reflect real use; they run in minutes; and
  `--model` reruns them on another model. The same suite guards
  simplifying: a skill can be cut down or de-duplicated as long as its
  score holds. Review is the trial; other skills follow only if it works.

## Phases

### Phase 0: clear the decks

- Release 2.3.22 (ships #450 and #451).
- Restart #452 (`ai-stuck`) or close it; decide #453.
- Replace #359 and #360 with one PR against current `dev`: the
  `plain-writing` skill with the `pr-body.md` template only (status
  comments now come from `post-outcome.sh` and the Worker, so
  `loop-comment.md` goes), the `issue-plan.md` template wired into
  today's `issue-discuss-loop`, and `good-issues.md`'s writing section
  reduced to a pointer to `plain-writing`.

**Exit:** `dev` equals the latest release; no stale open PRs.

**Done 15-12-2026** (2.3.22–2.3.24): #452 rebuilt as #469, the first loop
PR under the new step 4 (2 rounds, both findings real); #459 replaced #359
and #360. On the way: the build subagent's work-log line tripped Sonnet's
`reasoning_extraction` safeguard (#464, reworded to ask for decisions and
evidence); two timing-dependent e2e audit checks (#463, #470); the expired
`E2E_GITHUB_TOKEN`. #453 and #102 are still open.

### Phase 1: measure once, reuse every phase

- A script in `scripts/review-metrics/` that reports, for a date range:
  reviews per PR, first-review pass rate, findings per category.
- A **corpus**: the October PRs with every finding tagged by category and
  by file and line. Every later phase is backtested against it.
- The corpus as a **`claude plugin eval` suite** for `mcp-review`, under
  `plugins/mcp-issue-loop/evals/`:
  - one case per review round: a scaffold script checks the repo out at
    the reviewed head and writes the diff to `change.diff` (git doesn't
    run inside the eval sandbox);
  - graders: an `llm` grader per finding that was later fixed (must
    report), one per known false positive (must not), and `tool_used`
    on `Agent` (the fan-out ran);
  - eval runs load only the plugin under test, not `~/.claude`, so the
    suite ships the `pr-review-toolkit` agents and `security-reviewer`
    with it;
  - 3 runs per case, so run-to-run agreement comes with the score.

  Grow it the way Anthropic's `/eval-builder` builds a set for
  `/code-review` (it can't test our reviewer: it only runs `/code-review`,
  which an agent can't call):
  - **Bugs the review missed**, mined from history: a fix commit or revert,
    traced back to the PR that introduced the bug. This shows what October
    can't (its findings are only what review caught) and replaces planted
    bugs. Mine this repo and the Umbraco MCP repos (`Umbraco-CMS-MCP-Dev`,
    `-Editor`, `Umbraco-Forms-MCP-Dev`, `Umbraco-Engage-MCP-Dev`,
    `Umbraco-Automate-MCP-Dev`, `Umbraco-MCP-Base`, …); a case names its repo
    and the scaffold clones that one.
  - **Healthy PRs** (no later fix) as the noise measure: any finding on one
    is noise. Jev still labels what was flagged.
  - **"Caught" means most runs agree**: a finding counts when more than half
    of a case's runs keep it as a finding.
  - **Size**: at least 20 bug cases and as many healthy ones, with a third
    held out. Tune on the rest; the held-out third only reports a total, so
    a rule is checked on bugs it wasn't written for.
  - **Comparing two versions**: run the baseline twice first to see the
    normal swing; keep the model, the test set and the Claude Code version
    fixed; keep a change only if it moves a score by more than that swing.

  **Built 14-12-2026** (`plugins/mcp-issue-loop/evals/review/`, see its
  README): 8 cases from October's first rounds, 17 known findings and 8
  known notes. Two kinds of case: e2e (the whole review, about $1.50 a run)
  and replay (step 4 only, on recorded reviewer reports, about $0.35 a run).
  Jev (TypeSafe) checks the answer key's labels (`classify.mjs`, 23 of 24
  agree) and counts minor items a run kept (`noise.mjs`). The judge is
  Sonnet: Haiku misgraded clear matches. Runs use the Claude login's usage,
  so large sets go where that's free.

  **Grown 15-12-2026** (#475): `mine.mjs` traces fix PRs, and PRs that
  close an issue, back to the PR (or, where no PR wrote the lines, the
  commit) that introduced the bug, across this repo and six Umbraco MCP
  repos; Jev and a reader keep only bugs visible in the diff. 23 bug cases
  and 29 healthy ones, a third held out. Anthropic's toolkit agents are
  pinned, so their reports are recorded once and only the content we own is
  re-run: replay for step 4 ($0.61 a run, about $30 a pass), our
  `security-reviewer` alone ($0.38 a run), e2e only when reviewer models or
  the pin change ($2.28 a run). First numbers on Opus: e2e October recall
  14 of 16, replay 61 of 70, `security-reviewer` alone 4 of 8 security
  bugs. The "healthy" PRs weren't: review found real unfixed problems on
  most, so the healthy grader needs rework (count only wrong or minor
  findings as noise) before noise is measured.

  **Metrics script built 15-12-2026** (`scripts/review-metrics/`): picks PRs
  by their first `review-loop` round and counts every round they took. It
  gives October (first review 21–23-10) as 24 PRs, 3.79 reviews per PR, 4 of
  24 passing first review (the hand count, taken mid-way on 24-10, had 23,
  3.7 and 4 of 22), and 24–31-10 as 2.39 per PR, 9 of 23. `--kinds` adds
  findings by kind with Jev.

**Exit:** one command reproduces the October baseline (met); the eval suite
scores today's `mcp-review` on at least 20 bug and 20 healthy cases, with
the baseline's run-to-run swing known (bug cases met, 3 runs agree on 84% of
graders; healthy cases wait on the grader rework).

### Phase 2: fixed checks, report-only; review rounds converge

- Add to CI, report-only (annotations, no failing status): actionlint,
  zizmor, gitleaks, shellcheck, osv-scanner, and Vale with the
  `plain-writing` rules on `plugins/**/*.md` and PR bodies.
- `review-loop`: from round 2, it only checks that earlier findings were
  fixed; no new findings below the bar. Add the decisions file and have
  `review-loop` read it.
  **Done 16-12-2026:** from round 2, `mcp-review` gets only the diff since
  the last reviewed head, and an Important finding counts only on lines that
  diff changed; one about lines an earlier round already reviewed is a note,
  unless it's a security weakness. `REVIEW-DECISIONS.md` (repo root) records
  points people settled as intended or won't fix; `mcp-review` drops a
  finding an entry settles and lists it under *Settled*, and an earlier
  finding an entry now covers counts as answered. No eval covers
  `review-loop`'s rounds; the Phase 1 metrics script measures it live.
- `mcp-review`'s step 4 verifies instead of filtering on confidence. It
  fans out one run per lens (`pr-review-toolkit` agents plus
  `security-reviewer`), and step 4 used to drop findings it judged weak.
  The suite showed that's where recall was lost: reviewers found the issue,
  step 4 dropped it. **Done 14-12-2026** (`feat/review-eval-suite`):
  - minor items (stale comments, docs, wording) are below the bar however
    many agents raise them;
  - a non-minor finding two or more agents raise is kept;
  - a non-minor finding one agent raises is checked against the code and
    kept unless the code shows it's wrong or not introduced by the change.

  Replays: real findings kept 56% → 67%, noise tests passed 75% → 81%.
  Full run (8 cases × 3): 79% of known findings kept, and Jev classes none
  of the ~105 kept findings as minor. Next candidates, each tried on the
  suite first: Jev deciding "minor or not" inside step 4, and extra
  `code-reviewer` runs for agreement.
- `mcp-review` reports each finding with a fixed severity (Important, Nit,
  Pre-existing, as `/code-review` does), so the suite scores it
  mechanically and a comparison with `/code-review` is like for like.
  **Done 16-12-2026:** step 4 labels each finding Important (this change
  introduced it), Pre-existing (real, but already there) or Nit (minor), or
  drops it. Only Important findings count or cause rework; `review-loop`
  lists Pre-existing items in their own section for a person to raise as
  issues. Replay on the same 41 cases: recall unchanged at 61 of 70, and no
  known bug was labelled Pre-existing ($32.75 for 47 runs).
- Backtest each tool on the corpus: what it would have caught, and its
  false positives.

  **CI added 15-12-2026** (#478, #479): `fixed-checks.yml`, report-only, all
  but Vale. Vale followed on 16-12-2026: a `PlainWriting` style
  (`.github/vale/styles/`) with the skill's mechanical rules (hedging,
  preamble, vague words, wordy phrases, closing summaries, "N/A"), on changed
  `plugins/**/*.md` and the PR body. Whole repo: 2 hits in 65 files, after
  exempting the two files that quote the patterns as examples.
  **First backtest** (whole repo at `dev`, 15-12-2026), with a proposed
  verdict for each tool:

  | Tool | Findings | False positives | Proposed |
  |---|---|---|---|
  | actionlint | 0 on 18 workflow files | — | block (Phase 3) |
  | zizmor | 67: unpinned actions 28, artipacked 17, broad permissions 12, template injection 4, dangerous triggers 2, secrets-inherit 1, cache poisoning 1 | the first three are repo-wide conventions, not bugs | block on the high-signal audits (secrets-inherit, template injection, dangerous triggers, cache poisoning); report the rest until a cleanup PR |
  | gitleaks | 15, all fixtures, each checked by hand | 15 of 15 | block, with `.gitleaks.toml` allow-listing the fixtures (0 after) |
  | shellcheck | 45 in 32 scripts: 1 error, 9 warnings, 35 info or style (mostly SC2015) | mostly style | block on warning and above after a cleanup; report the rest |
  | osv-scanner | about 10 vulnerable npm packages (hono, cross-spawn, …) | — | report only; `dependabot-rollup` does the upgrades |

  **Against known bugs:** zizmor's `secrets-inherit` flags mined bug case ops
  #29 (a cross-owner `secrets: inherit`), once it scans workflow templates
  under `plugins/` as well as `.github/workflows` (#479). Not yet checked
  against October's 14 security findings, most of which are in skill text
  that none of these tools read.

**Exit:** each tool marked block, keep as report, or drop, with numbers;
the review finds the corpus bugs the old review did and gives the same
verdict on repeat runs.

### Phase 3: fixed checks block; heavier and repo-specific checks

- The Phase 2 keepers become required checks. Failures go to
  `rework-loop` through the existing CI-fail path: no Worker change.
  **Done 16-12-2026:** actionlint, gitleaks, zizmor's high-signal audits
  (secrets-inherit, template injection, dangerous triggers, cache poisoning)
  and shellcheck warnings and errors in changed scripts now fail
  `fixed-checks.yml`. First the existing findings were cleared: the
  release-tag template injection fixed (both copies), the deploy's same-repo
  `secrets: inherit`, the caller's routing triggers and a cacheless
  `setup-node` marked intended inline, and 10 shellcheck warnings fixed
  (including `grep -q` in a pipe under `pipefail`, which can fail at
  random). osv-scanner, Vale and zizmor's convention audits stay
  report-only.
- ESLint (typescript-eslint, strict) and diff coverage over changed
  lines, after a cleanup pass on existing code.
  **ESLint done 16-12-2026** (`eslint.config.mjs`, `npm run lint`, blocking
  on errors in `fixed-checks.yml`): strict found 193 problems. 130 were
  non-null assertions in tests (allowed there) and 32 in source (now
  warnings: each is a judgement about production behaviour); `_` names and
  `LABELS` imported for doc links are allowed; the rest were fixed (an
  unused import, an `any`, a useless assignment) or marked intended (the
  control-character filter on redirect paths). 0 errors, 32 warnings; tests
  762/762. The 32 source `x!` were then removed (#492) and the rule blocks in
  source: regex groups and length-checked elements read with defaults, the
  optional `env` settings through `required()`, which throws naming the
  setting. **Diff coverage done 16-12-2026, report-only**
  (`scripts/diff-coverage/`, `npm run coverage`): the share of a PR's added
  source lines in `graph/`, `worker/src`, `e2e/stub/src` that a test runs,
  with each uncovered line annotated. Coverage today: graph 99.2%, worker
  97.4%, e2e stub 95.3% of lines; recent PRs 100% of added lines.
- Repo-specific scripts:
  - **Leftover text:** names, labels and step names the diff removes,
    grepped across the repo (automates pre-PR check 1). **Report-only
    16-12-2026** (`scripts/leftover-check/`): a removed name is a backticked
    token or step heading the change took out of every file it touched and
    that isn't an existing path. Also a Markdown heading removed from a file
    under `plugins/` or `docs/` (not added back anywhere), reported where a
    backticked name or an anchor link in those trees still uses it, and a
    deleted or renamed skill folder, reported where another file there names
    the skill in backticks. Backtest on 8 October PRs: 6 report
    nothing, #371 reports 8 places: the Worker still sends the
    `orchestrated=true` marker no skill reads any more (harmless: the fire
    text explains itself), and `/goal clear`, which another skill still uses
    on purpose. Block once the false positives are known.
  - **Labels and outcomes:** every one named in skills and docs exists in
    `graph/constants/labels.ts` and the Worker's outcome list. **Done
    16-12-2026** (`scripts/labels-check/`, blocking in `fixed-checks.yml`):
    covers `plugins/` and `CLAUDE.md`, not the design docs, which record old
    spellings on purpose; outcomes include the Worker's events.
  - **The label diagram** is generated from `graph.ts`. **Done 16-12-2026**
    (`graph/transitions.ts`): the hand-drawn diagram stays for the main
    paths, and a test fails when it draws a transition the rules don't make;
    a generated table under it lists all 44 transitions with their events,
    kept current by the same test (`UPDATE_DOCS=1` rewrites it).

**Exit:** findings in stale prose, tests and security drop on live PRs,
measured with the Phase 1 script.

### Phase 4: Jev triage, backtest then shadow

Uses the prototype on `feat/jev-pr-review-prototype`: Tier 0 fixed
questions per hunk, Tier 1 follow-ups chosen by rules, Tier 2 escalation
to Claude. Runs as a GitHub Action, so the Worker stays deterministic.

- **Backtest on the corpus.** Did Tier 0 flag the hunks where the 81
  logic bugs were? How many hunks did it escalate? Set thresholds here.
- **Shadow on live loop PRs:** runs and logs, blocks nothing.
- Prose questions Vale can't answer, such as "does the first line state
  the result?".

**Entry:** a `TYPESAFE_API_KEY`, and approval to send diffs to TypeSafe.

**Backtest done 16-12-2026** (`scripts/jev-triage/`, see its README). On the eval suite's 44
located bugs (23 mined cases, 8 October) and 29 healthy PRs, 1,262 hunks:
- The prototype's tiers as written caught 36% at 13% of hunks escalated, and its risk score at
  best 92% at 50%: risk measures how much a wrong change could hurt, not whether it's wrong.
- One direct question per hunk works: `defect_likely` ≥ 0.34, chosen on the tune split, catches
  97% on tune and 88% on holdout (7 of 8), **42 of 44 (95%) overall, escalating about 41% of
  hunks**, at about a fifth of the tiers' tokens. The misses: ops #19 (just under the line) and
  October #446's leftover wording, which the leftover-text check covers.

**Shadow started 16-12-2026:** the `jev triage (shadow)` job in `fixed-checks.yml` asks the three
defect questions on every PR from this repo, annotates the hunks it would escalate, and saves
its answers as an artifact. It blocks nothing; it needs the `TYPESAFE_API_KEY` Actions secret. It
also asks two prose questions Vale can't (does the description's first line state the result;
does it say how the change was checked), in the job summary.
**Exit:** recall on real-bug hunks good enough to trust (target ≥ 90%)
while escalating a minority of hunks. **Met on the backtest** (95% overall at about 41%); the
shadow run on live PRs checks it holds outside the suite. If it isn't, stop here and keep
Phases 2–3.

**Live PRs measured 16-12-2026: exit not met.** `scripts/jev-triage/live.mjs` ran the shadow rule
on the 12 most recent merged loop PRs outside the eval suite that review-loop reviewed (#367 to
#512): every hunk of the PR at each reviewed head, scored against that round's inline findings.
The live job's first run (#516) escalated 13 of 25 hunks.
- **Overall: 59 of 75 findings caught (79%), escalating 46% of hunks.** Below the 90% bar.
- **Code: 30 of 32 (94%) at 40% of hunks**, as in the backtest.
- **Skill and doc text: 29 of 43 (67%) at 49%.** Most misses are wording made stale or
  contradictory by a change elsewhere: a skill still advertising a mode #371 removed, a
  cross-reference that now goes in a circle, a rule credited to the skill it moved out of. Jev
  sees one hunk, and these mistakes only show against the rest of the file or other files. The
  backtest's bugs were nearly all code, so it couldn't show this.

So, as planned, Phases 2–3 stay and Jev doesn't decide what gets a full review. Whether Phase 5
uses it for code hunks only (text always reviewed in full) was decided yes (16-12-2026); on these PRs it
would skip the full review for 163 of 786 hunks (21%) and have missed 2 of 75 findings.

The live run also found that the PR jobs diffed against `pull_request.base.sha`, which is the base
when the PR was opened, while HEAD is the PR merged with today's base: once the base moved, every
diff-based check also saw the base's newer commits. They now diff against `HEAD^1`.

### Phase 5: Claude reviews only what needs judgement

**Routing (decided and measured 16-12-2026),** `route()` in `scripts/jev-triage/defect-questions.mjs`:
- text hunks (`.md`, `.txt`: skills, docs) always get the full review;
- code hunks get it when Jev's `defect_likely` ≥ 0.34;
- other code hunks get a light pass: the fixed checks plus one cheap reviewer.

| Rule | Live PRs (75 findings, 786 hunks) | Backtest (44 bugs, 1,262 hunks) |
|---|---|---|
| Defect only (Phase 4) | 80%, 55% skip the full review | 95%, 60% skip |
| **Text by extension, code by defect** | **97%, 21% skip** | **100%, 51% skip** |
| Text by Jev's `changes_text`, code by defect | 97%, 16% skip | — |
| Text reviewed only when a whole-file Jev question flags it | 85%, 49% skip | — |

- **Jev doesn't decide what's text.** Its `changes_text` answer caught nothing the extension
  missed and called 56 code hunks text, mostly comment changes, even when told comments are
  code. It's logged in the shadow job, so a prompt held in a code file can be checked later.
- **Text gets no Jev filter.** A question that sees the whole file ("does the change make
  another part of it wrong?") didn't separate the hunks reviewers flag.
- The two code misses are tests that can't fail; both scored 0.31, just under the line.

**Tests that don't check the change: mutation testing, report-only (16-12-2026).** Most code
misses were tests that pass whatever the code does, and a Jev question about test hunks didn't
help (`scripts/jev-triage/README.md`). The `mutation (changed lines)` job in `fixed-checks.yml`
(`scripts/mutation/check.mjs`, Stryker 10.1.1) changes the lines a PR adds in `worker/src` and
reruns the unit and db tests; each change no test notices is a warning. About 7 seconds for a
110-line file. On #385's reviewed head it found the gap a reviewer had found by deleting lines
by hand (`webhook.ts:207`, the `setReworkExpired(false)` no test checks), with 22 of 62
mutants surviving. It stays report-only until its warnings are worth acting on; `graph/` and
the MCP repos could follow.

**Wiring, shadow first.** The `jev triage (shadow)` job prints each hunk's route (`jev route:` in
the job summary) and saves it in the `jev-triage` artifact. Next, review-loop reads that
artifact and sends light-pass hunks to one cheap reviewer instead of all five. Before it does
so for real, run both on the next loop PRs and compare the findings.

- `review-loop` gets the escalated hunks plus one whole-PR question: does
  this do what the issue asked?
- The pipeline publishes the one `review` check; the Worker reads it in
  place of the review outcome.
- **Choose a model for each step, by measurement.** With Jev in front,
  review is a chain of steps, each with its own model:
  - Jev triage per hunk (cheapest);
  - the orchestrator and step 4 (consolidate, verify);
  - each reviewer agent;
  - an optional advisor (Opus or Fable) consulted only for the hard calls
    in verify.

  **First results (16-12-2026):**
  - **Step 4 (replay tier).** On Sonnet it passed 80 of the 94 checks Opus passed 83 of, at
    about half the cost ($0.30 a case against $0.61). Over 3 runs of the 6 cases where they
    differed, Opus held 4 findings Sonnet didn't and Sonnet 2 Opus didn't. One is consistent:
    Sonnet never caught #438's unreadable references (0 of 3, Opus 3 of 3). So Sonnet costs about
    2 findings in 94 (2%). Whether that's worth half the step 4 cost is a decision below.
  - **Our `security-reviewer` alone (agent tier, 3 runs, 8 security bugs).** Opus 3 of 24 checks,
    Sonnet 0, Haiku 4, at $7.10, $3.80 and $2.62. All are close to nothing, so the model isn't
    this agent's problem. On its own it misses these bugs, and in the full review the other
    agents catch most of them. Its prompt, or whether it earns its place, comes before its model.
  - **The reviewer agents on Sonnet (e2e tier, 16-12-2026).** Only 16 cases have graded runs on
    both models: the spend limit cut both the Opus baseline and this run short. On those, Sonnet
    reviewers caught 83% of findings against Opus's 89% (30 checks), were as quiet on clean PRs
    (72% both, 18 checks), and cost 43% less a run ($1.39 against $2.42). Opus held 4 findings
    Sonnet missed (#421, #433 and two in #446), and Sonnet 2 Opus didn't. That doesn't hold recall,
    so **the reviewers stay on Opus**.
  - **A sample instead of a full rerun (17-12-2026, $28).** 6 cases neither model had finished,
    one run each. On the 3 bug cases Opus caught 6 of 7 findings and Sonnet 2 of 7 (Sonnet missed
    #212's version check and two of #23's four). On the 3 healthy ones Opus stayed quiet once and
    Sonnet twice. Sonnet cost about half ($9.48 against $18.08). With the 16 cases above: findings
    88% on Opus against 73% on Sonnet (37 checks), clean PRs 67% against 71% (21 checks).
  - **Next: the model chosen per hunk, not per step.** Jev already scores each hunk, so the hunks
    it escalates go to Opus reviewers and the rest to Sonnet: #522's light pass, with a cheaper
    model on the light side. It's measured the same way, on a sample, before anything acts on it.
    Step 4 stays on Opus until then.

**Reviewers as calls, not agent sessions (17-12-2026).** `calls.mjs` runs each reviewer (its
real agent definition) as one model call on a context built once and cached; replay grades the
reports with the same graders. On the 6 bug cases of the design search:

| Design | Findings | Cost per run |
|---|---|---|
| Agent review (today) | 70% (79% on the 5 rerun) | $2.60 |
| Calls, context = diff + touched files | 67% | $1.75 |
| Calls, context from the language service (`lsp.mjs`), run 1 | 89% | $1.73, 34% less |
| The same, run 2 (5 cases) | 63% | $1.08 (run 1's cache still warm) |

- **Code bugs held:** #212's version check was caught in both runs (agents 2 of 3), #19's pinning
  bug in both (agents 0 of 1).
- **Text findings didn't:** #432's stale test and #446's leftover listing were caught in run 1,
  missed in run 2; the agents catch both every time. For text the context is chosen by name
  search, which finds the contradicting file only some of the time.
- **Step 4 is now half the cost** and still an agent session; as a call it's the next saving.
- **Next, if pursued:** better context for skill and doc text (references a change breaks, not
  just names), 3 runs per case, and the healthy cases graded, before anything goes live. And three
  fixes to `lsp.mjs`, seen in Editor #411's context (about 20k tokens):
  - merge the many one-line definition snippets into nearby ranges, or drop them;
  - for a caller that is an MCP tool, include its description (the text an LLM acts on, and
    what #411's real finding was about), not just the part that references the change;
  - keep `CLAUDE.md` first so it's cached, but consider only the sections that apply to the
    files the change touches.
**The whole review as calls (22-12-2026, about $55).** After the context fixes (snippets merged,
MCP tool descriptions, text naming a changed skill, callers across extension-less imports), on
12 bug cases (6 here, 6 in the MCP repos):
- **Reviewers, 3 runs each, judged directly:** the calls raise 91% of known findings, the
  agents' recorded reports 94%; code 91% against 92%, text 94% against 100%. One consistent miss,
  #421, needs two hops (the changed function, its caller, where the caller's flag is set).
- **The final review, same graders as the agents' replay:** call reviewers with step 4 as today's
  agent session kept 95% against 88%, and passed every noise check (8 of 8 against 92%); step 4
  read the code and caught #421. With step 4 as a call too, 86% against 88%, noise 8 of 8; it
  lost #446's leftover listing in its one run.
- **Cost of a round, reviewers and step 4 both as calls:** $1.31 against $3.04 for the agent
  review on 11 of the cases, **57% less**. Step 4 as a call is $0.11 to $0.53 a case.
- **Decided 22-12-2026: hybrid.** Reviewers run as calls on the shared cached context; step 4
  stays an agent session. The reviewers in one context pick up most problems, and step 4, able to
  read any code to check a claim, is the final backstop (it caught #421 when no reviewer did).
  About 35% cheaper than today and finding more, against 57% for all calls.
- **Local shadow on 10 recent real PRs (22-12-2026, about $45):** the hybrid, with review-loop's
  own rules in step 4 (scope check against the issue, severity check, REVIEW-DECISIONS.md), at
  each PR's round-1 head, against what review-loop actually posted:
  - kept 19 of the real review's 25 findings (76%); with mcp-review's rules alone, 21 (84%);
  - raised 40 Important findings the real review didn't (4 a PR, against its 2.5). A judge
    reading the code found 33 real and 7 wrong; 6 matched what later real rounds went on to find.
    Most are unhandled failure paths, bypassable checks, unsafe trust and untested new behaviour,
    which review-loop's rules count as findings;
  - cost $1.62 a round, against about $3 for the agent review in the evals.
  So it finds more, and mostly real problems, a third earlier than rounds 2 and 3 do. More
  Important findings in round 1 means more rework there; whether it means fewer rounds overall
  is what the live shadow measures.
- **How the reviewers share the context: forks, not `claude -p` (direction 22-12-2026).** The
  main session builds or reads the shared context, then forks one reviewer per role; a fork
  inherits the session's context and reads it from cache, so it all stays in one review session
  on the seat, with no nested CLI calls or API key. **Measured 22-12-2026 on 12 cases, 2 runs
  each: 93% of findings against the agents' 88%, noise 94% against 92%, $2.02 a round against
  $3.04 (34% less)**, level with the call-based reviewers (95%) and catching the two-hop bugs they
  missed (#421, #433). What made it work, in order of effect:
  - step 4 loads the mcp-review skill only after the forks report: without its severity rules it
    called stale SKILL.md text a Nit, and findings fell to 42%;
  - the main session reads only the shared context before forking, and each fork reads only its
    own role file: when it read all six first, every fork carried all six roles (61%);
  - the security fork is told to trace outside input through the code, try to get past each
    filter, and check where a secret can end up: security findings went from 1 of 4 to 4 of 4.
  Still missed in both runs: #446's "stop before merge_blocked". The design is `-fork` cases in
  `build-cases.mjs` (EVAL_FORK_CONTEXT) and `calls.mjs --write-context`.
- **This is changeable:** how step 4 runs is one setting (session or call), not a redesign. Shadow
  runs both on the same live PRs; if the call keeps what the session keeps there, or if cost
  matters more later, switch step 4 to a call, or use the session only for large or risky
  changes.

- **What to measure next:** three context builders on the same cases, 3 runs each: touched files
  only, the language service only, and both plus the text search. So far the saving comes from
  the calls and the cache; what the language service adds to findings isn't shown yet.

**The review design search (17-12-2026, about $92 of a $150 cap).** Goal: the lowest cost per
PR that keeps the full review's findings and noise, MCP-repo cases weighted double. Tools, in
`plugins/mcp-issue-loop/evals/review/`: `agents.mjs` (which agents raise which known finding,
judged from the recorded reports), `EVAL_REPLAY_AGENTS` (step 4 on some agents' reports),
`EVAL_AGENTS` and `EVAL_COMMENTS_TEXT_ONLY` (an e2e run of a design), and `-single` cases.

| Design | Findings | Cost per run | Verdict |
|---|---|---|---|
| Today: six agents | 93% raised by some agent; step 4 keeps 83 of 94 checks | $2.80 a run on the 9 cases below | baseline |
| Drop security-reviewer and type-design-analyzer | 93%: nothing only they raise; step 4 79 of 94 (the drops were findings the other agents still raised) | their share | **keep** |
| Four agents, comment-analyzer on text hunks only (e2e, 9 cases) | 6 of 9 checks against the full review's 70%, clean PRs equal; but #212's version check is lost: the full review caught it in 2 of 3 runs, the design in 0 of 2 | $2.32, 17% less | no: a real MCP bug lost |
| Small PRs: also drop silent-failure-hunter | 96% raised, as with four; step 4 64 of 74 (six: 65) | a little less | no: #432's stale-test finding lost in 3 of 3 runs |
| Code-reviewer and comment-analyzer only | 83% (86% on small PRs) | about half | no |
| One reviewer, no agents (small PRs) | 56% against 81% | $0.48 against $1.75 | no |

- **Where a run's money goes, in the recommended design** (7 itemised runs): the main session
  (choosing agents, consolidating, verifying) is the largest part, $0.39 to $0.88, about a third.
  Each agent costs $0.13 to $0.79, mostly setting up its own context (16k to 70k tokens written to
  cache) before it reads anything. So cutting agents saves little each, and the main session is
  the biggest single lever left: on Sonnet it halved step 4's cost and lost about 2% of findings.
- **Fewer agents weakens step 4's confidence.** Step 4 counts how many agents raised a finding;
  with fewer agents, a real finding raised by three can be dropped where five kept it.
- **No cheaper design held the findings, so the review stays as it is.** The two agents that
  add nothing of their own still can't be dropped cleanly, because step 4 leans on agreement.
- **The cost of one review is mostly fixed: no design cut more than about 15% without losing
  findings.** The fixed
  cost is one context per agent plus the main session. The bigger saving is reviewing less of
  the PR at all, Jev's light pass (#522), which pays off in the MCP repos (63% of hunks) once its
  recall clears the bar there.

**Later review rounds (17-12-2026).** On the 25 loop PRs review-loop reviewed, later rounds are
41 of 66 review runs (62%) and raised 102 findings against round 1's 59. A Sonnet judge sorted
them against the earlier rounds' findings: 43% new problems the rework added, 32% fixes that were
wrong or incomplete, 16% problems round 1 saw and missed, 9% repeats. So a light later round that
only checks fixes would miss the largest group, and later rounds stay full reviews.
- **A self-check before the rework pushes** (replayed on the 34 rework diffs): one pass over the
  rework's own diff, with the findings it was fixing, caught 52% of the broken fixes but 9% of the
  new problems, on Sonnet ($0.09 a diff) and Opus ($0.25) alike. It would have made only 4 of 34
  rounds unnecessary. Cheap enough to be worth adding to rework-loop, but it isn't the saving.
- **The repeats (9%)** are waste the round-2 rule and REVIEW-DECISIONS.md should already stop;
  worth finding out why they don't.
- **Where the cost per PR comes from:** a fixed fan-out per round, times rounds, and the rework
  causes most rounds. The PRs with the most later findings were the largest (#371: 8 rounds, 25
  later findings). Smaller PRs and fewer rework-introduced problems are the levers left; checking
  the change against the issue's requirements could be a cheap Jev question per requirement.

  Use the cheapest model that holds recall at each step, measured against
  the Phase 1 baseline with the eval tier for that step: replay for step 4,
  a single-agent run for each reviewer, and one e2e run to confirm the
  whole chain. Jev's escalation decides which steps run on a PR at all,
  so measure the chain with Jev in front, not each step alone. Anthropic's
  agents set `model: inherit`, so the skill names the model each one runs
  on.

**Exit:** the targets below, held over real work, not self-made issues,
with each step's model chosen from eval results.

### Phase 6: the policy layer

When the repo moves to the umbraco org: decide whether Claude Approvals
(policy per path: how many approvals, when a bot may approve) replaces
our merge gate's approval rules, and compare a local multi-code-review
run against ours on a few PRs. If moving review itself to the Code Review
service comes up, `/eval-builder` on the same history is the evidence: it
scores `/code-review` (what that service runs) with the same caught and
noise rules our suite uses.

## Skill changes: plan the behaviour, then test it

Review converges on code and not on skill text. In late October code PRs
took 1.4 reviews and skill-text PRs 3–4. On 16-12-2026 #502 (Worker code)
passed first time, while #504, a change to `review-loop`'s own rules, hit the
rework cap after 4 rounds (2, 3, 5, 2 findings). Three reasons:

- **Code has a referee, prose doesn't.** A test or a type settles a code
  argument. A skill's behaviour is how a model reads a sentence, and a
  reviewer can always find a reading that goes wrong.
- **Agent instructions are never notes.** Text an agent follows is always a
  finding when it could be followed wrongly. That's right for safety, but
  every edge case becomes a finding.
- **Fixing prose adds prose.** Each fix in #504 added a case or a heading,
  and the next round reviewed the new lines. The round-2 rule (#482) limits
  a round to what changed; it can't stop the change from growing.

Two parts, both kept:

1. **Plan the behaviour before the build** (cheap, now).
   - A skill issue states the situations the change covers, what the agent
     does in each, and what's out of scope, in `issue-discuss-loop`'s plan
     template (`templates/issue-plan.md`). Edge cases are settled in the
     discussion, not invented in rework.
   - `review-loop` judges skill text against those situations. A finding has
     to show a way the change fails a situation the plan names, or a
     regression; another possible reading on its own isn't one.
   - Changes to the review's own rules (`review-loop`, `mcp-review`) are
     written by hand and checked on the eval suite, not built by the loop:
     the reviewer reads its own rules adversarially.
   - **Done 16-12-2026, by hand:** the plan template has a *Situations*
     section for skill text ("When {situation}: {what the agent does}"),
     `good-issues.md` says why, and `review-loop`'s scope check treats a
     reading the listed situations don't cover as out of scope (a bug,
     regression or security hole stays in scope). #503's rule followed the
     same route (#506) after the loop's attempt hit the cap.
2. **Test skills by behaviour** (the lasting fix).
   - Each core loop skill gets a behavioural suite like
     `plugins/mcp-issue-loop/evals/review/`: a case is a situation, a run is
     the agent in it, and a grader checks what it did (the outcome it
     reported, the tool it called, what it posted). The plan's situations
     become cases.
   - A skill PR runs its suite's cheap tier and passes on results, the way
     code passes on tests. A rule can be cut or simplified while its cases
     still pass, and the same cases rerun on another model (Phase 5).
   - Order: `review-loop` and `mcp-review` (the suite exists), then
     `issue-build-loop` and `rework-loop`. Skills that need live GitHub or
     Slack state wait.
   - Costs cents to a few dollars a run, needs repeat runs for the swing, and
     covers only what its cases cover.

**Done when:** skill issues are planned with their situations; the four core
loop skills have suites a skill PR runs; and skill-text PRs take 2 reviews or
fewer on average, measured with `scripts/review-metrics/`.

## Targets

| Measure | October (21–23-10) | 2.3.21 (24–31-10) | 2.5.4–2.5.6 (26–27-12) | Target |
|---|---|---|---|---|
| Reviews per PR | 3.79 | 2.39 | 1.17 | ≤ 1.5 |
| Passed first review | 4 of 24 | 9 of 23 | 12 of 12 | ≥ 60% |
| Reviews per skill-text PR | 3–4 (late October) | — | — (none in the sample) | ≤ 2 |
| Real bugs missed | — | — | 2 of 12 | none that review caught before |

**26–27-12-2026: the loop is stable.** The sample is the 12 loop PRs built after 2.5.4: the
Forms test repo's #98–#107 and #109, and this repo's #656. `scripts/review-metrics/` gives
14 reviews. Two of those PRs passed loop review but went back after a local review: Forms #102
(a `CLAUDE.md` line the issue asked to keep accurate) and #656 (two tested requirements and an
e2e case from #655; the `mutation (changed lines)` warning on #656 pointed at the same gap). Both
were the same miss: the PR didn't do everything its issue required. Each passed review once
reworked. The same script over 26–27-12 across both repos gives 27 PRs, 1.81 reviews per PR
and 15 of 27 passing first; that range also holds this repo's #614–#643, built before the
2.5.4 fixes. Cost per round is still unmeasured: GitHub doesn't record it.

## Not in this plan

- Claude writing new Jev questions on the fly (Tier 2 as a generator).
  Later, from logged escalations.
- The release reviewer (#453).
- Changes to how the Worker applies labels.

## Decisions needed

| Decision | Needed by | Default if no answer |
|---|---|---|
| Approval to send diffs (code) to TypeSafe | Phase 4 | **Decided 16-12-2026: yes, public repos only** |
| Where Jev runs | Phase 4 | **Decided 16-12-2026: a GitHub Action** (report-only in shadow; revisit at Phase 5 if the Worker should act on it) |
| Jev triage for code hunks only (text always reviewed in full) | Phase 5 | **Decided 16-12-2026: yes**, and Jev, not the file extension, says whether a hunk is code or text |
| Step 4 (consolidate, verify) on Sonnet: half the cost, about 2% of findings lost | Phase 5 | Stay on Opus |
| How step 4 runs once reviewers are calls | Phase 5 | **Decided 22-12-2026: an agent session (hybrid)**, as the final backstop; changeable to a call, or a call for small changes only, on shadow results |
| Claude Ship plan eligibility | Phase 6 | Keep our own gate |
