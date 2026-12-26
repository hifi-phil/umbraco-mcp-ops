#!/usr/bin/env bash
# earlier-rounds.sh <owner>/<repo> <pr> <head sha> [--out <file>]
# review-loop's round decision with `gh`: fetches the PR's reviews, review comments and issue comments (every
# page) and runs earlier-rounds.mjs on them. Prints the round, the base, the thread count, the unthreaded count and the file;
# writes the rounds file (default /tmp/review-rounds.json). Only reviews from the routine's own
# account count (`gh api user`; if that can't be read it stops).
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
gh api --paginate "repos/${repo}/issues/${pr}/comments" | jq -s 'add // []' >"$tmp/issue-comments.json"
login="$(gh api user --jq .login)" && [ -n "$login" ] || { echo "earlier-rounds.sh: couldn't read the routine's GitHub login (gh api user); without it any account's marker would count" >&2; exit 1; }
node "$here/earlier-rounds.mjs" --pr "$pr" --head "$head" --reviews "$tmp/reviews.json" --comments "$tmp/comments.json" --bot "$login" --issue-comments "$tmp/issue-comments.json" "$@"
