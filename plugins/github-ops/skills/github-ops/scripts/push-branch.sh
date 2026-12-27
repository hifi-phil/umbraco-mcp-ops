#!/usr/bin/env bash
#
# Pushes the current branch to the branch of the same name on origin, and nothing else:
# no force, no refspec, no deletion, no mirror, and never main or dev. It's the one push a
# loop needs (its own work branch), in a form a routine's settings can allow to run
# without asking: cloud-skill-sync allows this script and NOT `git push`, and installs
# pre-push-guard.sh, which refuses any push to the remote this script didn't make (it marks
# its own with PUSH_BRANCH_SH=1).
#
#   push-branch.sh            push the current branch (sets its upstream)
#   push-branch.sh -C <dir>   the same, for the repo at <dir>
#
# On success it prints one line saying what it pushed:
#   push-branch: pushed <branch> -> origin/<branch> at <short sha>
#
# When origin has dev (vN/dev for vN/... branches) it also refuses a branch cut from main
# instead of dev, and prints how to recover.
#
# Exits non-zero, with the reason, on anything it won't do or when the push fails.
set -uo pipefail

DIR="."
if [ "${1:-}" = "-C" ]; then DIR="${2:-}"; shift 2 || true; fi
if [ "$#" -gt 0 ]; then
  echo "push-branch: takes no arguments besides -C <dir> (it pushes the current branch)" >&2
  exit 2
fi

BRANCH="$(git -C "$DIR" symbolic-ref --quiet --short HEAD 2>/dev/null)" || {
  echo "push-branch: not on a branch (detached HEAD?)" >&2
  exit 2
}
case "$BRANCH" in
  main | master | dev)
    echo "push-branch: won't push '$BRANCH': it's protected; work on a branch and open a PR" >&2
    exit 2
    ;;
esac

# Refuse a branch that was cut from the default branch when origin has an integration
# branch (dev, or vN/dev for a vN/... branch). A rule that lives only in skill text gets
# skipped, so check where the branch came from. Main-only repos (no dev) are unaffected.
# Fails open (push goes ahead, with a note on stderr) when the comparison can't be made,
# e.g. unreachable origin, or a shallow clone that can't be deepened.
DEVB="dev"; MAINB="main"
case "$BRANCH" in
  v[0-9]*/*)
    VL="${BRANCH%%/*}"
    DEVB="$VL/dev"
    if git -C "$DIR" ls-remote --exit-code --heads origin "$VL/main" >/dev/null 2>&1; then MAINB="$VL/main"; fi
    ;;
esac
# ls-remote --exit-code returns 2 only for "no such ref": that is a repo without that
# integration branch, a silent pass. Any other failure (network, auth) or a failed fetch
# leaves the check undone: say so on stderr, then push (fail open).
git -C "$DIR" ls-remote --exit-code --heads origin "$DEVB" >/dev/null 2>&1; LSRC=$?
CHECK=1
if [ "$LSRC" -eq 2 ]; then
  CHECK=0
elif [ "$LSRC" -ne 0 ]; then
  echo "push-branch: couldn't check '$BRANCH' against origin/$DEVB (ls-remote failed, exit $LSRC); pushing without the base check." >&2
  CHECK=0
elif [ "$(git -C "$DIR" rev-parse --is-shallow-repository 2>/dev/null)" = "true" ] \
  && ! git -C "$DIR" fetch --quiet --unshallow origin "+refs/heads/$DEVB:refs/remotes/origin/$DEVB" "+refs/heads/$MAINB:refs/remotes/origin/$MAINB" 2>/dev/null; then
  # A shallow clone has no merge base to compare, so deepen it first (as the rejected-push
  # path below does). Only if that fails is the check skipped.
  echo "push-branch: couldn't check '$BRANCH' against origin/$DEVB (shallow clone, deepening failed); pushing without the base check." >&2
  CHECK=0
elif ! git -C "$DIR" fetch --quiet origin "+refs/heads/$DEVB:refs/remotes/origin/$DEVB" "+refs/heads/$MAINB:refs/remotes/origin/$MAINB" 2>/dev/null; then
  echo "push-branch: couldn't check '$BRANCH' against origin/$DEVB (fetch of $DEVB/$MAINB failed); pushing without the base check." >&2
  CHECK=0
fi
if [ "$CHECK" -eq 1 ]; then
  DEV_SHA="$(git -C "$DIR" rev-parse "refs/remotes/origin/$DEVB")"
  MAIN_SHA="$(git -C "$DIR" rev-parse "refs/remotes/origin/$MAINB")"
  # dev == main, or dev fully inside main (dev behind after a release, before the sync PR):
  # a branch cut from main then differs from dev only by the merge commit, so don't refuse.
  if [ "$DEV_SHA" != "$MAIN_SHA" ] && ! git -C "$DIR" merge-base --is-ancestor "$DEV_SHA" "$MAIN_SHA" 2>/dev/null; then
    if MB="$(git -C "$DIR" merge-base HEAD "$DEV_SHA" 2>/dev/null)"; then
      if git -C "$DIR" merge-base --is-ancestor "$MB" "$MAIN_SHA" 2>/dev/null; then
        {
          echo "push-branch: won't push '$BRANCH': it was cut from $MAINB, not from $DEVB, and origin has $DEVB. Loop PRs build on $DEVB. Recover, never force:"
          echo "  git fetch origin $DEVB && git merge --no-edit origin/$DEVB, resolve any conflicts"
          echo "  then run push-branch.sh again."
          echo "  (or start a fresh branch: git switch -c <new-branch> origin/$DEVB, then git cherry-pick the commits of this work."
          echo "  A routine can't run cherry-pick without asking; that option needs a person.)"
        } >&2
        exit 2
      fi
    else
      echo "push-branch: couldn't compare '$BRANCH' with origin/$DEVB (shallow clone?); pushing without the base check." >&2
    fi
  fi
fi

# Refuse rather than force. A rejected push prints the allowed recovery (below), never a force.
PUSH_BRANCH_SH=1 git -C "$DIR" push --no-force-with-lease --set-upstream origin "refs/heads/$BRANCH:refs/heads/$BRANCH"
rc=$?
if [ "$rc" -ne 0 ]; then
  echo "push-branch: push of '$BRANCH' failed (git's reason is above)" >&2
  # Say what to do next. Fetching is read-only, so look at the remote branch to tell the
  # cases apart. In a shallow clone, deepen first: history can't be compared otherwise.
  FETCH_ARGS=(--quiet)
  [ "$(git -C "$DIR" rev-parse --is-shallow-repository 2>/dev/null)" = "true" ] && FETCH_ARGS+=(--unshallow)
  if git -C "$DIR" fetch "${FETCH_ARGS[@]}" origin "refs/heads/$BRANCH" 2>/dev/null; then
    if git -C "$DIR" merge-base --is-ancestor FETCH_HEAD HEAD 2>/dev/null; then
      echo "push-branch: origin/$BRANCH has no commits this checkout lacks, so this isn't a divergence; git's reason above (a hook, branch protection) applies. Merging won't help; ask a person." >&2
    elif git -C "$DIR" merge-base HEAD FETCH_HEAD >/dev/null 2>&1; then
      {
        echo "push-branch: origin/$BRANCH has commits this checkout lacks. Recover, never force:"
        echo "  git fetch origin $BRANCH && git merge --no-edit FETCH_HEAD"
        echo "  then run push-branch.sh again (resolve any merge conflict first)."
      } >&2
    elif [ "$(git -C "$DIR" rev-parse --is-shallow-repository 2>/dev/null)" = "true" ]; then
      echo "push-branch: can't tell whether origin/$BRANCH is related to this checkout (shallow clone). Ask a person." >&2
    else
      NEW="$BRANCH-$(date +%s)$RANDOM"
      {
        echo "push-branch: origin/$BRANCH has unrelated history, so it probably isn't this run's branch. Push to a new name:"
        echo "  git switch -c $NEW"
        echo "  then run push-branch.sh again."
      } >&2
    fi
  else
    echo "push-branch: couldn't fetch origin/$BRANCH to work out a recovery; follow git's reason above." >&2
  fi
  echo "push-branch: never use --force, --force-with-lease, git pull or a raw git push." >&2
  exit "$rc"
fi
echo "push-branch: pushed $BRANCH -> origin/$BRANCH at $(git -C "$DIR" rev-parse --short HEAD)"
