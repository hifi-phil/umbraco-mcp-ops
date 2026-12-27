# The live environment

Facts about where the loops run: the cloud routine sessions that the Worker fires, one per
repo. The loop skills, their scripts and their hooks run here, and so does this review. Code a
repo ships somewhere else (a product, an MCP server) doesn't run here; judge that against the
repo's own `CLAUDE.md`.

- **Unattended.** No person is watching. Nobody answers a question, approves a permission
  prompt or reads a note printed to the terminal while it runs.
- **Permissions.** Auto mode with `permissions.denyInsteadOfPrompting` set: a call that would
  need a permission prompt is denied, not asked. A command that isn't on the routine allowlist
  (`scripts/cloud-skill-sync/cloud-skill-sync.sh`) can be denied, so a recovery step built on
  one can stop the session.
- **GitHub access.** `gh api` (REST) works; `gh pr`, `gh issue`, GraphQL and `gh auth status`
  don't. The `github-ops` skill states it ("Pick the mechanism by environment").
- **Shallow checkouts.** The repo is cloned shallow (`git rev-parse --is-shallow-repository`
  prints `true`). Anything that needs history (`git merge-base`, its `--is-ancestor`, `git log`
  over a range) fails or gives a truncated answer unless the clone is deepened first.
- **Skills refresh at session start** from the ops repo; permission and hook changes reach the
  routines only after their environment is rebuilt.
