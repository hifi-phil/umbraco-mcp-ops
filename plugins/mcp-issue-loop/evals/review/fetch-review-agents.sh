#!/usr/bin/env bash
# Fetches Anthropic's pr-review-toolkit plugin into this plugin's .eval-cache/, at the
# same pinned commit cloud-skill-sync delivers to routines. Eval runs load only the
# plugins they're given, not ~/.claude/agents, and only from inside the plugin under test.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../../.." && pwd)"
sync="$repo/scripts/cloud-skill-sync/cloud-skill-sync.sh"
ref="$(sed -n 's/^REVIEW_REF="\([0-9a-f]*\)"$/\1/p' "$sync")"
url="$(sed -n 's/^REVIEW_REPO="\(.*\)"$/\1/p' "$sync")"
[ -n "$ref" ] && [ -n "$url" ] || { echo "REVIEW_REF/REVIEW_REPO not found in $sync" >&2; exit 2; }

dest="$here/../../.eval-cache/pr-review-toolkit"
if [ "$(cat "$dest/.review-ref" 2>/dev/null)" = "$ref" ]; then
  echo "pr-review-toolkit already at ${ref:0:7}"; exit 0
fi

tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
git -C "$tmp" init -q
git -C "$tmp" remote add origin "$url"
git -C "$tmp" fetch -q --depth 1 origin "$ref"
git -C "$tmp" checkout -q FETCH_HEAD
mkdir -p "$(dirname "$dest")"
rm -rf "$dest"
cp -R "$tmp/plugins/pr-review-toolkit" "$dest"
echo "$ref" > "$dest/.review-ref"
echo "pr-review-toolkit at ${ref:0:7} -> $dest"
