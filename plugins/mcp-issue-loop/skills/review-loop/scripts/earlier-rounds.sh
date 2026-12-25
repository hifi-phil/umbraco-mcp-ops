#!/usr/bin/env bash
# earlier-rounds.sh <owner>/<repo> <pr> <head sha> [--out <file>]
# review-loop's round decision with `gh`: fetches the PR's reviews and review comments (every
# page) and runs earlier-rounds.mjs on them. Prints the round, the base and the thread count;
# writes the rounds file (default /tmp/review-rounds.json). Only reviews from the routine's own
# account count (`gh api user`; if that can't be read the filter is off and a warning is printed).
# Run it in the PR's checkout: a base that isn't an ancestor of the head is ignored.
set -euo pipefail
[ $# -ge 3 ] || { echo "usage: earlier-rounds.sh <owner>/<repo> <pr> <head sha> [--out <file>]" >&2; exit 2; }
repo="$1" pr="$2" head="$3"; shift 3
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
# --paginate prints one array per page; jq -s 'add' joins them (and gives [] for none).
gh api --paginate "repos/${repo}/pulls/${pr}/reviews" | jq -s 'add // []' >"$tmp/reviews.json"
gh api --paginate "repos/${repo}/pulls/${pr}/comments" | jq -s 'add // []' >"$tmp/comments.json"
bot=()
if login="$(gh api user --jq .login 2>/dev/null)" && [ -n "$login" ]; then
  bot=(--bot "$login")
else
  echo "earlier-rounds.sh: WARN: couldn't read the routine's GitHub login; counting review-loop reviews from any account" >&2
fi
node "$here/earlier-rounds.mjs" --pr "$pr" --head "$head" --reviews "$tmp/reviews.json" --comments "$tmp/comments.json" ${bot[@]+"${bot[@]}"} "$@"
