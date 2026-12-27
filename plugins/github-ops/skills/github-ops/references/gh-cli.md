# GitHub operations — local (`gh` CLI + `git`)

Use these when `gh` is available (a dev machine). Auth is your `gh` login. In a scheduled
routine only `gh api` works (see `SKILL.md`): use [the REST forms](#in-a-routine-rest-forms)
below for anything the tables do with `gh pr`, `gh issue` or `gh run`. `<repo>`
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
| **Get the authenticated user** (own login) | `gh api user --jq .login` |
| **Delete a remote branch** | `gh api -X DELETE repos/<repo>/git/refs/heads/<branch>` (404 = already gone). **Local only** — see [`github-mcp.md`](github-mcp.md) Notes; there is no MCP equivalent. |

## In a routine: REST forms

The same operations as the tables above, through `gh api` only. Add `--paginate` to a list
call that can run past one page, and `--jq` to trim the output.

| Operation | Command |
|-----------|---------|
| Read an issue / a PR's issue fields | `gh api repos/<repo>/issues/<n>` |
| Read an issue's or PR's comments | `gh api repos/<repo>/issues/<n>/comments --paginate` |
| Comment on an issue or PR | `gh api repos/<repo>/issues/<n>/comments -f body="<b>"` |
| Create an issue | `gh api repos/<repo>/issues -f title="<t>" -f body="<b>"` |
| Edit an issue's body / close it | `gh api -X PATCH repos/<repo>/issues/<n> -f body="<b>"` / `-f state=closed` |
| List issues by label | `gh api "repos/<repo>/issues?labels=<label>&state=open" --paginate` (PRs show up too, with a `pull_request` key) |
| List PRs | `gh api "repos/<repo>/pulls?state=open" --paginate` |
| Read a PR (base, head, mergeable) | `gh api repos/<repo>/pulls/<n>` |
| Reviews / inline review comments | `gh api repos/<repo>/pulls/<n>/reviews --paginate` / `gh api repos/<repo>/pulls/<n>/comments --paginate` |
| Create a PR | `gh api repos/<repo>/pulls -f title="<t>" -f head=<branch> -f base=<base> -f body="<b>"` |
| Update a PR's body / close it | `gh api -X PATCH repos/<repo>/pulls/<n> -f body="<b>"` / `-f state=closed` |
| Merge a PR | `gh api -X PUT repos/<repo>/pulls/<n>/merge -f merge_method=squash` (or `merge`, per convention) |
| CI / check-run status | `gh api repos/<repo>/commits/<sha>/check-runs --paginate` and `gh api repos/<repo>/commits/<sha>/status` |
| A failing job's log | `gh api repos/<repo>/actions/jobs/<job id>/logs` (the job id is the check run's `id`) |

## Base branch

Defer to the `release-and-branching` skill to detect gitflow (`dev`+`main`) vs
main-only. Quick check: `gh api repos/<repo> --jq .default_branch`, and
`gh api repos/<repo>/branches --jq '.[].name'` to see if a `dev` exists.

## Notes

- `gh pr checks` exit status / output is the CI gate — **poll until all checks are
  non-pending and passing before merging**; never `gh pr merge --auto` (this org has
  no branch protection, so `--auto` would merge without the real gate).
