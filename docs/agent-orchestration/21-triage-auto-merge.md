# 21. Triage: blast-radius tiers and auto-merge

[← Index](00-index.md)

---

**Status:** Built, off by default on every repo. **Date:** 27-12-2026

Once review passes, a separate agent rates how far the damage would spread if the PR were
wrong. The Worker then merges the PR itself or hands it to a person. The review still judges
whether the change is right; triage only decides how much a person needs to look.

## The tiers

The PR's tier is its riskiest file's tier.
- **a: guardrails and core.**
  - CI (`.github/workflows`, other pipeline files), hooks, permissions, terraform, `wrangler.toml`, `.env`, and the `agent-outcomes` and `loop-dispatch` plugins.
  - Code everything runs through: server entry, auth, shared helpers, the generated API client, a published package's source, `graph/`, `worker/src/`, `e2e/`.
  - A runtime dependency added, removed, or bumped to a new major or a prerelease.
  - Tier a never merges itself.
- **b: one feature.**
  - An MCP tool, including its description and schema, since an LLM reads them.
  - A loop skill.
  - A runtime minor or patch bump.
  - A test change that weakens a test.
- **c: tests only,** none weakened.
- **d:** dev dependencies, docs and repo metadata.

## How it runs

1. **The pass.** On a repo whose `triage` control is on, `review_passed` raises
   `review_passed_triage`. That moves the PR to `ai-triaging` and fires `triage-loop`.
2. **triage-loop** runs `triage.mjs`. Fixed rules come first, on paths, the `package.json`
   on either side, and the lockfile's `dev` flags. Then Jev answers only the questions whose
   yes would raise the tier. The agent checks the result against the diff, may raise it but
   never lower it, and reports `triage_tiered {tier, head, driver}`.
3. **The Worker** (`coordinate/triage.ts`, `graph/triage.ts`) decides from facts it reads
   itself:
   - its own guardrail list, which makes the PR tier a whatever the session said;
   - the same path rules the script uses, as a lower bound, so a session can't rate code as
     docs (only manifests and lockfiles, which need their contents, are left to the session);
   - the repo's `auto_merge_d|c|b` controls;
   - that the head is still the one rated;
   - the merge gate (no conflict, no requested changes, CI not red).
4. **The outcome.** A clear yes gives `auto-merging`: merge-flow, pinned to the rated head.
   Anything else gives `ready-for-review`, with a comment saying why. A triage run that never
   reports also goes to `ready-for-review`, not `ai-stuck`.

**Dependabot PRs.** On a repo with triage on, a PR Dependabot opens is handed a review the way
a build's PR is: `ai-reviewing`, then the CI gate. On green it fires `dependabot-review`, not
`review-loop`. That agent checks the bump: dev or runtime, the changelog between the two
versions against what the repo uses, and whether the lockfile moved only what the bump needs.
- `dependabot_passed` is a passed review, so the PR goes on to triage. A dev bump is tier d.
- `dependabot_held` is a blocked review: the PR goes to `ai-blocked` for a person.
- Red CI goes to rework-loop as for any PR. Its push then makes the PR code, which triage rates
  above d.

**The daily summary.** The Scheduler DO's alarm also runs the summary. With `SUMMARY_REPO`
set (terraform `summary_repo`, default the ops repo when it has a routine), the alarm is never
set later than 08:00 Europe/Copenhagen. Once that time has passed:
- it reads the PRs triage sent to merge-flow since the last summary: one D1 read through the
  `created_at` index;
- it fires `scheduled=merge-summary since=… prs=…` to that repo's routine. The `merge-summary`
  skill then posts each PR's tier, review, CI and merge state to Slack `#mcp-ops-pr-releases`.

On a day nothing merged itself, it fires nothing. A failed fire keeps the window and tries again
at the next sweep. The fire has no `route= … number=` line, so the outcome and early-end hooks
ignore it. Email comes later.

All four controls are off until a person switches them on, with a `repo_controls` row per
repo.

## The proof (27-12-2026)

Ground truth: careful per-PR labels from fresh reviewers following the tiers above (the
corpus, labels and harness are in `scripts/triage-backtest/`). Release merge-backs and empty PRs aren't loop
PRs, so they were left out. The three classifiers:
- the rules alone;
- rules plus Jev;
- one Sonnet call per PR, given the same rubric and the diff.

**Tuning set: 102 PRs from five repos.** These shaped the rules: three gaps found here were
fixed (nested `terraform/`, install lifecycle scripts, and a lockfile moving runtime packages
under a dev-only bump). After the fixes:
- the rules got 98 of 102 exactly right;
- Jev added nothing: it raised three PRs from b to a and missed the same one the rules miss;
- Sonnet got 99 of 102.

**Holdout: 53 Dependabot and test-only PRs, not looked at while tuning.**
- **If only d merges itself:** none of the three wrongly merged anything.
  - The rules let 13 of 14 true d PRs merge.
  - Rules plus Jev also let 13 of 14 merge.
  - Sonnet let 10 of 14 merge.
- **If c merges too:** the six weakening test PRs are what decide it.
  - The rules let 8 PRs through that shouldn't merge. That's every weakening PR, plus two
    harness files the path order missed (since fixed).
  - Rules plus Jev at 0.5 let 5 through.
  - Sonnet let 3 through.

**Fresh set, to validate the threshold: 50 test-only PRs from Umbraco-CMS and Umbraco.UI.**
On the holdout every non-weakening test PR scored at most 0.15 on Jev's weakening question,
so the threshold was set to **0.2 before this run.** Of the 50 PRs, 12 weaken their tests.

| Classifier | Weakening PRs caught | False alarms (of 38) |
|---|---|---|
| Rules only | 1 | 1 |
| Rules + Jev (0.2) | **7** | **6** |
| Sonnet | 4 | 8 |

Jev used 274 requests and about 307k input tokens on this set, mostly on CMS PRs with many
test files. Sonnet cost about $0.01–0.05 a PR through the CLI.

**What this shows:**
- **d merging itself is safe on rules alone.** Jev changes no tier-d decision, and is rarely
  asked anything on a tier-d PR.
- **On the question that matters for c,** whether a test change weakens a test, Jev beats
  both the rules and Sonnet.
- **But no classifier is good enough to let c merge itself.** 5 of 12 weakening PRs still got
  past Jev. They hid flakiness with fixed sleeps, longer polling or `[LongRunning]`, which the
  question doesn't name.

**The decision:**
- Start with `auto_merge_d` on, per repo.
- Keep c and b off.
- Keep Jev's answers in every triage result as the evidence for c.
- Before c is considered: reword the weakening question to name timeouts, sleeps, retries and
  long-running exclusions, then validate it on another fresh set.

## The release gate

Self-merges can only reach `dev`. Before a release ships, auto-release-loop's Step 2.4 runs
`smoke-mcp.mjs` against the server on stdio (the built release branch) and against the hosted
server, using the lines in the repo's `CLAUDE.md` *Releases* section. It calls every read-only
tool that needs no arguments, or the repo's own list of calls. A failure blocks the release the
same way a reviewer BLOCK does. A repo with no smoke lines skips the step and says so.

## Still to do

- Add the smoke lines (`Smoke stdio`, `Smoke hosted`, optionally `Smoke calls`) to each MCP
  server repo's `CLAUDE.md`.
- Switch `triage` and `auto_merge_d` on per repo, then run the two-week live comparison before
  turning c on.
- Email for the daily summary.
