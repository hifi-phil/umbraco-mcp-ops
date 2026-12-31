---
name: issue-build-loop
description: >-
  Build one `ai-ready` GitHub issue into a PR and report `build_succeeded`
  with its `pr` — then stop (CI is the Worker's; the independent review is review-loop's; fixes are
  rework-loop's; merging is merge-flow's). This loop never responds to reviews and never
  merges. Repo-agnostic — works whether or not the repo has an Umbraco build/test toolchain
  (Umbraco MCP repos, or content-only repos like this ops repo, docs repos, plugin
  repos); github-ops and agent-outcomes required. Fired once per issue by the
  agent-orchestration Worker (route=issue-build-loop). Not for writing or refining an
  issue — that's issue-discuss-loop.
---

# issue-build-loop

Turns **one** `ai-ready` issue into a PR and reports `build_succeeded` — on **any**
repo, whether or not it has an Umbraco build/test toolchain. The fire names the issue; one fire
is one item. Only the per-issue build playbook differs between the two repo shapes, resolved in
[Config](#config-resolve-once-up-front): MCP repo (has the toolchain) vs content repo (doesn't).
How the session runs (checkout, local Umbraco) is in [`references/cloud-mode.md`](references/cloud-mode.md).

## Config (resolve once, up front)

| Thing | How to resolve | Default |
|-------|----------------|---------|
| Repo | identify the current repo (github-ops → *Detect base branch / repo*) | current repo |
| AI label | fixed | `ai-ready` |
| Base branch (`<base>`) | the `release-and-branching` skill's *Loop PRs* section | `dev` |

**Resolve the repo's shape first — don't go by what the repo is "for".** Check for a
`CLAUDE.md` and worktree hooks in `.claude/settings.json`, and match against:

| Shape | Marker | Playbook | Notes |
|---|---|---|---|
| **MCP server repo** — the `@umbraco-cms/mcp-*` family | `src/umbraco-api/tools/` | [`mcp-playbook.md`](references/mcp-playbook.md) | The common case. |
| **MCP SDK monorepo** — `umbraco/Umbraco-MCP-Base` | `packages/mcp-server-sdk` | [`mcp-playbook.md`](references/mcp-playbook.md) | Also `packages/hosted-mcp`, `packages/create-mcp-server`, `template`, and `plugins/umbraco-mcp-skills`. **Use the MCP playbook even for a skills-only change** — the repo has a real toolchain, so the content playbook doesn't fit. |
| **Content repo** — no Umbraco build/test toolchain | no `src/umbraco-api/tools/`, no `packages/mcp-server-sdk`; e.g. the `umbraco-mcp-ops` repo (skills, plugins, scripts, workflows), docs repos, plugin repos | [`content-playbook.md`](references/content-playbook.md) | Lightweight: no worktree DB hooks, no `npm run test:all`, no MCP skills. This is the converter for the `loop-improvement` issues triage files on the ops repo. |

If a repo matches none of the three (not even a content-shaped git repo), stop and say
so.

**Ops-repo scope guardrail:** on `umbraco-mcp-ops` specifically, triage files
`loop-improvement` issues **without** the `ai-ready` label on purpose — a human
decides whether to promote one. Don't self-label those.

**GitHub operations** (list issues, open/merge PRs, check CI, read failing logs,
etc.) go through the **`github-ops`** skill — name the *operation*, never a raw `gh`
command.

## Step 1 — read the issue

Read the issue the fire names (github-ops → *Get / read*): number, title, body. Confirm it
is still open and still carries `ai-ready`; if not, quiet no-op. Then start from `<base>`, as
`release-and-branching` → *Loop PRs* says.

**Dependencies and "does X exist" checks.** Make them only after that switch, on `origin/<base>`
(`git show origin/<base>:<path>`, or the checkout once on it), never on the default branch's
checkout. A dependency issue counts as done when its closing PR is merged into `<base>`, or when it
carries `ready-for-release`: an open issue alone is not a blocker (it stays open until the release
closes it). Report `build_blocked` for a dependency only when it really isn't on `<base>`, and name
the dependency and the evidence (its PR not merged, or the path missing at `origin/<base>`). When
`<base>` is the default branch, and on rework and fix runs (they stay on the PR head), nothing
changes.

## Linking the issue

Every PR links its issue with `Closes #N`, so its merge moves the issue to `ready-for-release`.
The one exception: the issue says work remains after this PR (an issue built in parts, and this
isn't the last part), so use `Refs #N`. A PR that completes the last remaining part says `Closes`,
even if the issue or the build comment calls it "part (b)". Single-part builds are always `Closes`.

## Step 2 — build

Spawn **one** build subagent (`agentType: general-purpose`, background) whose prompt is the
**build playbook matching the repo's shape** —
[`references/mcp-playbook.md`](references/mcp-playbook.md) for MCP repos,
[`references/content-playbook.md`](references/content-playbook.md) for content
repos — with the issue's number/title/body substituted in, working per
[`references/cloud-mode.md`](references/cloud-mode.md).

**You choose the model** — see [Model selection](#model-selection). Triage the issue's scope
and pass the fitting tier as the Agent `model`.

The subagent's job is done when its PR is open — it does not poll CI or block on it.

## Step 3 — pre-PR checks and report

**No review here.** The independent review is `review-loop`'s: it runs its own `mcp-review`
over the PR once CI is green, and only its verdict decides anything. Once the subagent returns
an open PR, run the pre-PR checks. All testing is local (the diff's tests on MCP repos;
whatever check the content playbook ran on content repos): never lean on CI to catch a
fix's regressions. Never re-push an identical fix (**no-progress guard**).

**The pre-PR checks**, on the PR's final diff. Each is quick; run them, don't assume.
They catch what most reviews send back for:
1. **Leftover text.** Write down every term the change retires or redefines: a renamed name,
   a removed step or flag, the label of a removed step. Run
   `git grep -niF -e '<term>' -- ':/'` for each (the whole repo, the term taken literally) and
   read **every** hit, not only those near your edit: fix it, or confirm it's still true. For a
   phrase, grep its most distinctive word (a name or a step label, not a common word).
   Leftovers far from the diff are what reviews keep finding.
2. **Tests that can fail.** For any changed code that has a test suite, including hook and
   shell scripts with their own test runner (e.g. a `test/run.sh`), but not prose or skill
   text: break each
   new guard, branch or condition locally (delete or invert it) and run its tests: one must
   fail. If none does, add the test. Restore the code and check `git diff` shows no leftover.
3. **Failure paths.** Where a call can throw (a GitHub call, a write, a fire), state recorded
   before it must still be right if the call fails and is retried; an error that's caught
   logs a line naming the owner/repo and item.
4. **Skill text** (when `plugins/` changed): every stop path reports its outcome through the
   `agent-outcomes` script (or is a documented no-outcome stop), every operation it names is
   in `github-ops`, and no step points at one that's gone. Then give the skill files the PR
   adds or changes (each `SKILL.md` and its `references/`), whole, to **one fresh subagent**
   (Sonnet tier, nothing else in its prompt) and ask it to follow them as a session would and
   list contradictions and steps it couldn't carry out unambiguously. Fix what's real. Agents
   follow skill text literally, so this is where review findings on skill PRs come from.
5. **The issue's requirements.** Load `jev-check` and run its `requirements` command on the
   PR, once, before fixing. For each `not met`, read that requirement against the diff
   yourself: if it really is missing, it's a finding of this check; if it's there, say why in
   the build entry. `can't tell` items need nothing here.

Fix what they find, re-run the local tests, push, then report. A check you can't satisfy
(say, no test harness for the code) doesn't block the build: say which and why in the issue
comment.

**The work log** (only when the fire text has a `log_token=`; each run's token is its own): the subagent's journal,
yours, the decision list by a fresh subagent, and the build entry, as
[`references/work-log.md`](references/work-log.md) says.

**Then report and stop.** Report `build_succeeded` (`pr` = the PR's number) with the
`agent-outcomes` script, then comment the PR link on the triggering issue with the body it
printed (load `agent-outcomes`). Don't drive CI or wait for it.

If the subagent reports it could not finish (e.g. the issue is genuinely ambiguous), or the
no-progress guard trips while fixing a pre-PR check finding, report `build_blocked` through the
script and comment the specific reason (the ambiguity, what was tried) with the body it
printed, and stop.

## Model selection

The **orchestrator decides the model per subagent** — it has read each issue, so
it triages scope and picks the tier that fits, rather than paying top-tier for a
copy tweak or under-powering a new collection. The orchestrator itself always
**inherits the session model** (don't pin it) — it's coordination and judgment,
and pinning would fight `/model` and the cloud routine's configured model.

Triage each issue at dispatch and pass the tier as the Agent `model`:

| Scope of the issue | Model |
|---|---|
| **Complex** — new tool collection, cross-cutting change, block-editing / tricky domain logic, anything with subtle correctness or many tools | `opus` |
| **Standard** — add or change one tool with its tests/evals, a focused bug fix in existing code | `sonnet` |
| **Trivial, code-touching** — a one-line fix, a schema tweak, a description change | `sonnet` |
| **Docs / non-code only** — README, comments, pure Markdown, no build/test impact | `haiku` (optional) |

**Content-repo work skews lighter** — `sonnet` by default, `haiku` for pure-docs/typo
fixes, `opus` only for intricate skill/plugin logic. Same floor and rounding rule as above.

**Floor:** never dispatch a code-touching issue below `sonnet`. `haiku` is only
acceptable for genuinely non-code work. When unsure, round **up** a tier — an
over-powered build is cheaper than a blocked one.

**Never use `fable`, for any subagent, any issue.** It isn't one of the tiers above,
and this loop hasn't validated it for a multi-step build (implement → test → push →
PR) — an untested tier failing partway through costs a full re-dispatch, more
expensive than whatever the tier saved.

(Human-review responses aren't modelled here — they're `rework-loop`'s, which picks its own
model.)

The tier names resolve to the current model in each family, so the skill doesn't
go stale as versions advance.

## Rules

- **Never touch an issue without the `ai-ready` label.** The label is the only gate. If it's
  gone, or the issue is closed, mid-flight, stop work on that issue immediately.
- **This loop doesn't review its PR; `review-loop` does.** Do **not** use the bundled
  `/security-review` / `/code-review` slash commands: they're `disable-model-invocation: true`,
  so a subagent or headless routine can't run them — they reach the model as inert text and
  the review silently never happens. Never claim a review ran or passed.
- **Follow the repo, not this skill, for specifics.** Test/build commands, the
  version-bump file list, and cleanup live in the repo's `CLAUDE.md` and the
  `release-and-branching` skill — obey those.
- **No-progress guard** — never retry the same failing command/action verbatim. If a build or
  pre-PR-check fix pass produces no new state, report `build_blocked`.
