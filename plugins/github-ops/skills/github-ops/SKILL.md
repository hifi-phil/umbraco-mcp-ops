---
name: github-ops
description: >-
  Shared how-to for GitHub operations in every environment this system runs in —
  locally with the `gh` CLI + `git`, in scheduled routines with `gh api` (REST only),
  and on Claude web with the GitHub MCP server (`mcp__github__*`). Other skills — issue-build-loop,
  triage-learnings, merge-flow, auto-release-loop — point here instead
  of each re-explaining the paths. Load this whenever a loop needs to touch
  GitHub (list/create issues, open/merge PRs, check CI, push files) and you need the
  concrete command/tool for the current environment.
---

# github-ops

The loops in this marketplace run in **three environments**, and GitHub is reached
differently in each. This skill is the single source of truth for that mapping so no
loop skill has to repeat it.

## Pick the mechanism by environment

- **Local (dev machine):** `gh` and `git` are installed → use
  [`references/gh-cli.md`](references/gh-cli.md). Auth is your `gh` login.
- **Scheduled routine:** `gh` is installed, but only **`gh api` (REST)** works (seen in the
  ops and Forms routines, 26-12-2026). `gh pr`, `gh issue`, `gh api graphql` and
  `gh auth status` are refused there (GraphQL is blocked from these sessions, and
  `gh auth status` reports a failed login even though `gh api` works), so don't use them:
  reach every operation through its REST endpoint, using the "In a routine: REST forms"
  table in [`references/gh-cli.md`](references/gh-cli.md). Don't count on the
  `mcp__github__*` tools here: the ops routine has none.
- **Claude web:** `gh` is **not** installed (`command -v gh` fails); the **GitHub MCP
  server** is → use [`references/github-mcp.md`](references/github-mcp.md). Auth is
  the MCP server's connected GitHub App (no token to paste).

Detect with `command -v gh`: it fails only on Claude web. A routine is a session a scheduled
task started (the Worker's fire, through `loop-dispatch`); a dev machine is one a person runs.
If a `gh pr` or `gh issue` call answers `GitHub GraphQL is not available`, you're in a routine:
switch to the REST forms.

**Plugin scripts under `plugins/*/scripts/` are not a third path** — they're the local path,
scripted. They shell out to `gh`, so they inherit your login and need no token, and they only
run where `gh` does (in a routine, only those that use `gh api`). What *was* a third path — a bash script calling `api.github.com` with
`curl` and a `GH_TOKEN` — is gone, because the proxy-injected token never worked in scheduled
routines. Don't reintroduce it.

> Tool names can drift across `github-mcp-server` versions — see the note at the top of
> `github-mcp.md`.

## The operation catalog

Every operation a loop needs, with its section anchor in each reference file. Both
files cover the **same** list — keep them in sync. **One operation is genuinely
asymmetric:** deleting a remote branch exists locally but has *no* MCP tool, so a loop
that needs it cannot run in a routine (see the `github-mcp.md` Notes for what to do
instead).

| Operation | Used by |
|-----------|---------|
| List issues (by label / state) | triage (inbox), all loops (backlog) |
| Get / read an issue | triage |
| Create an issue | triage (`mcp-repo`, `loop-improvement`) |
| Comment on an issue | all loops |
| Rewrite an issue's body | issue-discuss-loop |
| Close an issue | triage |
| List PRs (by label / state) | dependabot-rollup |
| List a repo's open Dependabot PRs (security PRs target the default branch) | dependabot-rollup |
| List Dependabot security alerts | dependabot-rollup |
| Get a PR (review decision, mergeable, base) | merge-flow, all loops |
| Get PR reviews + review comments | merge-flow, rework-loop |
| **Get PR CI / check-run status** | every loop (the merge gate) |
| **Read a failing check's log** | every loop (diagnosing a red CI run) |
| **Post a PR review** (body + inline comments, `COMMENT` event) | review-loop |
| Create a PR | all loops |
| **Merge a PR (+ delete branch)** | merge-flow |
| Update a PR's body | dependabot-rollup |
| **Close a PR without merging (+ comment, delete branch)** | dependabot-rollup |
| Create a branch | triage (shared-skills), issue-build-loop (content-repo shape) |
| Create / update / push file(s) | triage (shared-skills), issue-build-loop (content-repo shape) |
| Get file contents | any |
| List branches (name + protection) | branch-housekeeping |
| Get repo metadata (default branch, `delete_branch_on_merge`, archived) | branch-housekeeping, release-and-branching |
| Get the authenticated user (your own login) | review-loop |
| **Delete a remote branch — local path only** | branch-housekeeping (opt-in reap); **no MCP equivalent exists** |
| Detect base branch | all (defer to `release-and-branching`) |

## Rules that hold in both mechanisms

These are policy, not mechanism — they apply whichever reference you use:

- **Never merge without green CI + approval** (poll status; don't rely on an
  auto-merge that bypasses the gate). See `merge-flow`.
- **Never force-push; never edit a protected branch directly.** `push-branch.sh` enforces
  both for the one push a loop makes.
- Branch model / base branch is **detected via `release-and-branching`**, not assumed.

## File edits: check for a working tree first

Neither path means "no clone". Claude web sessions and routines usually start
inside a checked-out clone with node/npm installed. Before editing repo files, run
`git rev-parse --show-toplevel` (or `git status`) to check.

- **Working tree exists (on either path):** edit locally and use the native tooling
  (`npm version`, `npm install --package-lock-only`, formatters, tests). Commit, then push
  the branch with **`bash ~/.claude/skills/github-ops/scripts/push-branch.sh`** (`-C <dir>` for another repo): it pushes the
  current branch only, never forces, and refuses `main`/`dev`. When origin has `dev` (`vN/dev` for a `vN/...` branch) it also refuses a branch cut from `main` (`vN/main`) and prints how to recover (cut from `origin/dev`, or merge `origin/dev` in). In a routine it's the only
  push that goes through: a pre-push guard refuses a raw `git push` to the remote. If git's reason
  is missing auth, ignore the printed recovery and push the edited files with the MCP
  `push_files` tool instead. Otherwise, if the push
  is rejected, follow the recovery `push-branch.sh` prints. For fetch + merge, or a new branch
  name when the remote branch has unrelated history, do that and run it again. Stop and ask a
  person when it says it can't tell, that merging won't help (not a divergence), or that it
  couldn't fetch: running it again fails the same way. Never `--force` /
  `--force-with-lease`, never `git pull` or a raw `git push`: those are refused or
  stop an unattended run at a permission prompt.
- **No working tree** (Claude web): use the MCP content API (`get_file_contents` /
  `create_or_update_file` / `push_files`). This only works for small files. A token-limit
  error on `get_file_contents` (lockfiles, generated code) means stop and re-check the
  environment. Don't hand-edit the error's saved output.
