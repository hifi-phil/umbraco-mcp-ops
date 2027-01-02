#!/usr/bin/env bash
# pre-push-guard.sh — git pre-push hook for routine sessions (#649).
#
# cloud-skill-sync.sh installs it as `pre-push` under a global core.hooksPath, so git runs it
# for every push form (`git push`, `-C dir`, `--force-with-lease`, chained, from a script).
# It refuses a push to a network remote unless push-branch.sh made it (that script sets
# PUSH_BRANCH_SH=1 on its own `git push`), so push-branch.sh's checks run on every loop push.
# The session's harness tells it to push with a raw `git push`; this is what wins over that.
#
# Pushes to a local path (`/…`, `./…`, `../…`, `file://…`) go through: test suites push to
# throwaway bare repos. The aim is the honest mistake; setting the variable by hand is a
# deliberate bypass and out of scope.
#
# Git passes: $1 = remote name, $2 = remote URL; the refs to push arrive on stdin.

url="${2:-}"

guard_allows() {
  [ "${PUSH_BRANCH_SH:-}" = "1" ] && return 0
  case "$url" in
    /* | ./* | ../* | file://*) return 0 ;;
  esac
  return 1
}

if ! guard_allows; then
  echo "pre-push guard: a raw git push is refused in this session. Push the current branch with:" >&2
  echo "  bash ~/.claude/skills/github-ops/scripts/push-branch.sh   (-C <dir> for another repo)" >&2
  echo "Run it as a command of its own, with nothing joined to it (no && or ;). The current branch is fine as it is: no rename or delete first." >&2
  exit 1
fi

# A global core.hooksPath hides the repo's own hooks, so run its pre-push, if it has one
# (stdin, the refs to push, passes through).
gitdir="$(git rev-parse --git-common-dir 2>/dev/null)"
if [ -n "$gitdir" ] && [ -x "$gitdir/hooks/pre-push" ]; then
  exec "$gitdir/hooks/pre-push" "$@"
fi
exit 0
