#!/usr/bin/env bash
#
# Pushes the current branch to the branch of the same name on origin, and nothing else:
# no force, no refspec, no deletion, no mirror, and never main or dev. It's the one push a
# loop needs (its own work branch), in a form a routine's settings can allow to run
# without asking: cloud-skill-sync allows this script and NOT `git push`, so every other
# push form still needs a person's approval, which an unattended run doesn't get.
#
#   push-branch.sh            push the current branch (sets its upstream)
#   push-branch.sh -C <dir>   the same, for the repo at <dir>
#
# On success it prints one line saying what it pushed:
#   push-branch: pushed <branch> -> origin/<branch> at <short sha>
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

# Refuse rather than force. A rejected push prints the allowed recovery (below), never a force.
git -C "$DIR" push --no-force-with-lease --set-upstream origin "refs/heads/$BRANCH:refs/heads/$BRANCH"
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
