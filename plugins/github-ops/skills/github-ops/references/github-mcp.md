# GitHub operations — web / routines (GitHub MCP server)

Use these when `gh` is **not** available (Claude web, scheduled routines). All
GitHub work goes through the **GitHub MCP server** tools, prefixed `mcp__github__`.
Auth is the MCP server's connected GitHub App — no token to paste. Mirror of
[`gh-cli.md`](gh-cli.md) — keep both in sync.

> **Tool names are from the current `github/github-mcp-server`.** Server versions
> vary — if a name below isn't in your live `mcp__github__*` list, use whichever tool
> performs the operation. Several ops are consolidated tools with a `method`
> parameter (e.g. `pull_request_read` with `method: "get_check_runs"`).

## Issues

| Operation | Tool |
|-----------|------|
| List by label / state | `list_issues` (filter by `labels`, `state`) |
| Get / read | `issue_read` (`method: "get"`; also `get_comments`, `get_labels`) |
| Create | `issue_write` (`method: "create"`) — older servers: `create_issue` |
| Comment | `add_issue_comment` |
| Rewrite the body | `issue_write` (`method: "update"`, set `body`) — send the whole body; it replaces, never appends |
| Close | `issue_write` (`method: "update"`, `state: "closed"`) |
| Search | `search_issues` |

## Pull requests

| Operation | Tool |
|-----------|------|
| List by label / state | `list_pull_requests` |
| List open Dependabot PRs | `search_pull_requests` with `author:app/dependabot state:open` (or `list_pull_requests` filtered by author) |
| Get (review decision, mergeable, base) | `pull_request_read` (`method: "get"`) |
| Get reviews + review comments | `pull_request_read` (`method: "get_reviews"`; and `get_review_comments`) |
| **CI / check-run status** | `pull_request_read` (`method: "get_check_runs"`; also `get_status`) — poll until non-pending |
| **Read a failing check's log** | `get_job_logs` (failed job for the PR's run); the check-run entries from `get_check_runs` give the job/run IDs |
| Create | `create_pull_request` |
| **Merge** | `merge_pull_request` (pass the merge method; branch deletion may not be exposed — see Notes) |
| Update a PR's body | `update_pull_request` |
| **Close without merging (+ comment)** | `update_pull_request` (`state: "closed"`) + `add_issue_comment` (branch deletion may not be exposed — see Notes) |
| Update branch (bring up to date) | `update_pull_request_branch` |
| **Post a review** (body + inline comments) | `pull_request_review_write` (`method: "create"`, no `event`) to open a pending review; `add_comment_to_pending_review` once per inline comment (`path`, `line`, `side: "RIGHT"`, `subjectType: "LINE"`, `body`); then `pull_request_review_write` (`method: "submit_pending"`, `event: "COMMENT"`, `body`) |
| List Dependabot security alerts | `list_dependabot_alerts` (security toolset; needs the connected app to grant Dependabot-alerts read) |

> **Dependabot security PRs are raised against the repo's default branch**, always — `target-branch` in `dependabot.yml` redirects only the scheduled *version* updates. In a `dev` + `main` repo the two kinds therefore sit on different branches, so read each PR's base rather than assuming an integration branch like `dev`.

## Branches & files (only when there's no clone)

**Check for a working tree first** (`git rev-parse --show-toplevel`). Web sessions and
routines usually have one, and then local edits plus native tooling win. See "File edits"
in `SKILL.md`. Use these tools only when there's no clone, or for small files:

| Operation | Tool |
|-----------|------|
| Create branch | `create_branch` |
| Create / update one file | `create_or_update_file` |
| Push multiple files at once | `push_files` |
| Get file contents | `get_file_contents` |
| Then open the PR | `create_pull_request` (base given explicitly: see *Base branch*) |
| **List branches (name + protection)** | `list_branches` (page until exhausted; each entry carries `protected` and the head commit) |
| **Get repo metadata** (`default_branch`, `delete_branch_on_merge`, `archived`) | `search_repositories` with query `repo:OWNER/NAME` and **`minimal_output: false`** — the default minimal shape omits `delete_branch_on_merge` |
| **Delete a remote branch** | **no tool exists** — see Notes |

## Base branch

**A loop PR** (a build, or a rework or CI fix pushed to it) always targets `dev`, or `vN/dev` for a
version line. Never the default branch: on these repos that's `main`, which only takes a
`release/<version>` PR. When a loop trigger label (or the review hand-off) lands on a PR into any other base, the Worker refuses it and moves it to
`ai-stuck`.

For anything else, defer to `release-and-branching` for gitflow vs main-only. To inspect: `list_branches`
(does a `dev` exist?), or read repo metadata via the server's repository/search tools.

## Notes

- **Merge gate:** poll `pull_request_read` (`get_check_runs` / `get_status`) until all
  checks are non-pending and passing, and confirm the review decision, **before**
  `merge_pull_request`. There is no `--auto` equivalent to lean on — the gate is
  yours to enforce.
- **Branch deletion is NOT available on this path — confirmed, not a caveat.** The server
  exposes no branch- or ref-delete tool: the `repos` toolset has `create_branch` but no
  delete, the `git` toolset is a single tool (`get_repository_tree`), and
  `merge_pull_request` has no delete-branch parameter. Verified against the server's tool
  registration list ([`pkg/github/tools.go`](https://github.com/github/github-mcp-server/blob/main/pkg/github/tools.go)).
  **Don't design a loop around deleting a branch here** — that's why `branch-housekeeping`
  is local-only. Two fixes, in order of preference: turn on the repo's **"Automatically
  delete head branches"** setting (Settings → General → Pull Requests) so GitHub reaps
  merged branches at merge time; or leave the branch for the weekly local
  `branch-housekeeping` run, whose `reap.sh` deletes it with `gh`. Either way, a cloud
  routine leaving a merged branch behind is expected, not a bug.
- **No `gh`:** `gh` isn't installed here, so GitHub *API* operations (issues, PRs,
  merges, CI) all go through `mcp__github__*`. **`git` is separate:** if a clone exists,
  local git works for edits and commits. Push with `bash ~/.claude/skills/github-ops/scripts/push-branch.sh`, and fall back
  to `push_files` only if the push is refused.
