# GitHub operations — local (`gh` CLI + `git`)

Use these when `gh` is available (a dev machine). Auth is your `gh` login. `<repo>`
is `owner/name`. Mirror of [`github-mcp.md`](github-mcp.md) — keep both in sync.

## Issues

| Operation | Command |
|-----------|---------|
| List by label / state | `gh issue list --repo <repo> --label <label> --state open --json number,title,body,labels --limit 100` |
| Get / read | `gh issue view <n> --repo <repo> --json number,title,body,labels,state,comments` |
| Create | `gh issue create --repo <repo> --title "<t>" --body "<b>" --label <label>` |
| Comment | `gh issue comment <n> --repo <repo> --body "<text>"` |
| Rewrite the body | `gh issue edit <n> --repo <repo> --body-file <file>` (a file, not `--body` — issue bodies are long, multi-line Markdown) |
| Close | `gh issue close <n> --repo <repo> --comment "<why>"` |

## Pull requests

| Operation | Command |
|-----------|---------|
| List by label / state | `gh pr list --repo <repo> --label <label> --state open --json number,title,baseRefName` |
| List open Dependabot PRs | `gh pr list --repo <repo> --state open --app dependabot --json number,title,headRefName,baseRefName,url --limit 100` |
| Get (review decision, mergeable, base) | `gh pr view <n> --repo <repo> --json reviewDecision,mergeable,mergeStateStatus,baseRefName,headRefName` |
| Get reviews + review comments | `gh pr view <n> --repo <repo> --json reviews,comments`; inline comments: `gh api repos/<repo>/pulls/<n>/comments` |
| **CI / check-run status** | `gh pr checks <n> --repo <repo>` (add `--watch` to block until done) |
| **Read a failing check's log** | `gh run view --repo <repo> --job <id> --log-failed` (get `<id>` from `gh pr checks`) |
| Create | `gh pr create --repo <repo> --base <base> --head <head> --title "<t>" --body "<b>"` |
| **Merge (+ delete branch)** | `gh pr merge <n> --repo <repo> --squash --delete-branch` (or `--merge` per convention) |
| Update a PR's body | `gh pr edit <n> --repo <repo> --body "<body>"` |
| **Close without merging (+ comment, delete branch)** | `gh pr close <n> --repo <repo> --comment "<why>" --delete-branch` — you have permission to delete the head branch of a bot PR you're superseding. Unattended, the task prompt must say so too, or the auto-mode classifier denies it. |
| **Post a review** (body + inline comments) | `gh api repos/<repo>/pulls/<n>/reviews -X POST --input review.json`, where `review.json` is `{"event":"COMMENT","body":"<summary>","comments":[{"path":"<file>","line":<n>,"side":"RIGHT","body":"<finding>"}]}` (a line must be in the PR's diff) |
| List Dependabot security alerts | `gh api repos/<repo>/dependabot/alerts --paginate --jq '.[] \| select(.state=="open")'` (needs `security_events` scope) |

> **Dependabot security PRs are raised against the repo's default branch**, always — `target-branch` in `dependabot.yml` redirects only the scheduled *version* updates. In a `dev` + `main` repo the two kinds therefore sit on different branches, so read `baseRefName` rather than assuming an integration branch like `dev`.

## Branches & files (for a content PR)

Locally you have a working tree — do it with `git`, then open the PR with `gh`:

```bash
git clone https://github.com/<repo> && cd <name>
git checkout -b chore/<slug>
# …edit files…
git commit -am "<msg>" && bash ~/.claude/skills/github-ops/scripts/push-branch.sh
gh pr create --base <base> --head chore/<slug> --title "<t>" --body "<b>"
```

| Operation | Command |
|-----------|---------|
| Create branch | `git checkout -b <branch>` (then `bash ~/.claude/skills/github-ops/scripts/push-branch.sh`) |
| Create / update / push file(s) | edit in the working tree → `git add` → `git commit` → `bash ~/.claude/skills/github-ops/scripts/push-branch.sh` (the current branch only; no force) |
| Get file contents | `git show <ref>:<path>` (or just read the file in the clone) |
| **List branches (name + protection)** | `gh api repos/<repo>/branches --paginate --jq '.[] \| {name, protected, sha: .commit.sha}'` |
| **Get repo metadata** (`default_branch`, `delete_branch_on_merge`, `archived`) | `gh api repos/<repo> --jq '{default_branch, delete_branch_on_merge, archived}'` |
| **Delete a remote branch** | `gh api -X DELETE repos/<repo>/git/refs/heads/<branch>` (404 = already gone). **Local only** — see [`github-mcp.md`](github-mcp.md) Notes; there is no MCP equivalent. |

## Base branch

**A loop PR** (a build, or a rework or CI fix pushed to it) always targets `dev`, or `vN/dev` for a
version line. Never the default branch: on these repos that's `main`, which only takes a
`release/<version>` PR. When a loop trigger label (or the review hand-off) lands on a PR into any other base, the Worker refuses it and moves it to
`ai-stuck`.

For anything else, defer to the `release-and-branching` skill to detect gitflow (`dev`+`main`) vs
main-only. Quick check: `gh api repos/<repo> --jq .default_branch`, and
`gh api repos/<repo>/branches --jq '.[].name'` to see if a `dev` exists.

## Notes

- `gh pr checks` exit status / output is the CI gate — **poll until all checks are
  non-pending and passing before merging**; never `gh pr merge --auto` (this org has
  no branch protection, so `--auto` would merge without the real gate).
