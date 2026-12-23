#!/usr/bin/env bash
# Self-test for the heading and skill-folder passes of check.mjs, on throwaway git repos:
# a removed heading still linked or backticked elsewhere is flagged; a heading moved to
# another file isn't; a renamed skill folder still named in another skill is flagged.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
fail=0
repo() { # name: a repo with a base commit holding the fixture
  local r="$work/$1"; mkdir -p "$r/plugins/p/skills/a" "$r/plugins/p/skills/b" "$r/docs"
  git -C "$r" init -q; git -C "$r" config user.email t@t; git -C "$r" config user.name t
  printf '# A\n\n## Step 2 — post it\n\nbody\n' > "$r/plugins/p/skills/a/SKILL.md"
  printf '# B\n\nSee [post](../a/SKILL.md#step-2--post-it).\nThe `Step 2 — post it` step.\nUse the `old-skill` skill.\n' > "$r/plugins/p/skills/b/SKILL.md"
  mkdir -p "$r/plugins/p/skills/old-skill"; printf '# Old\n' > "$r/plugins/p/skills/old-skill/SKILL.md"
  git -C "$r" add -A; git -C "$r" commit -qm base; echo "$r"
}
run() { (cd "$1" && node "$here/check.mjs" "$2" HEAD); }
expect() { # name, repo, pattern, want(1 = present, 0 = absent)
  local out; out="$(run "$2" HEAD~1)"
  if grep -q -- "$3" <<<"$out"; then got=1; else got=0; fi
  [ "$got" -eq "$4" ] || { echo "FAIL: $1"; echo "$out"; fail=1; }
}

r="$(repo removed)"
sed -i '/Step 2/d' "$r/plugins/p/skills/a/SKILL.md"; git -C "$r" commit -qam rm
expect "removed heading flagged" "$r" 'heading "Step 2 — post it"' 1
expect "anchor link found" "$r" 'SKILL.md:3:.*#step-2--post-it)' 1

r="$(repo backtick)"
sed -i '/Step 2/d' "$r/plugins/p/skills/a/SKILL.md"; sed -i '/See \[post\]/d' "$r/plugins/p/skills/b/SKILL.md"; git -C "$r" commit -qam rm
expect "backticked heading name found on its own" "$r" 'SKILL.md:3:.*heading "Step 2' 1

r="$(repo shell)"
sed -i '/Step 2/d' "$r/plugins/p/skills/a/SKILL.md"; printf '# Step 2 — post it\n' > "$r/plugins/p/a.sh"
git -C "$r" add -A; git -C "$r" commit -qm sh
expect "heading-like comment in a .sh file does not hide a removal" "$r" 'heading "Step 2 — post it"' 1
r="$(repo shellrm)"
printf '# Gone heading\n' > "$r/plugins/p/a.sh"; printf 'See `Gone heading`.\n' > "$r/docs/c.md"; git -C "$r" add -A; git -C "$r" commit -qm add
sed -i '/Gone heading/d' "$r/plugins/p/a.sh"; git -C "$r" commit -qam rm
expect "comment removed from a .sh file is not a removed heading" "$r" 'Gone heading' 0

r="$(repo underscore)"
printf '## The review_passed outcome\n' >> "$r/plugins/p/skills/a/SKILL.md"; printf 'See [x](../a/SKILL.md#the-review_passed-outcome).\n' >> "$r/plugins/p/skills/b/SKILL.md"
git -C "$r" add -A; git -C "$r" commit -qm add; sed -i '/review_passed/d' "$r/plugins/p/skills/a/SKILL.md"; git -C "$r" commit -qam rm
expect "anchor with an underscore found" "$r" '#the-review_passed-outcome)' 1

r="$(repo bare)"
printf '## Usage\n' >> "$r/plugins/p/skills/a/SKILL.md"; printf '## Usage\nSee [u](#usage).\n' >> "$r/plugins/p/skills/b/SKILL.md"
git -C "$r" add -A; git -C "$r" commit -qm add; sed -i '/^## Usage/d' "$r/plugins/p/skills/a/SKILL.md"; git -C "$r" commit -qam rm
expect "bare anchor link to another file's own heading not flagged" "$r" '#usage)' 0

r="$(repo otherfile)"
mkdir -p "$r/plugins/p/skills/c"; printf '## Usage\n' >> "$r/plugins/p/skills/a/SKILL.md"; printf '## Usage\n' > "$r/plugins/p/skills/c/SKILL.md"
printf 'See [u](../c/SKILL.md#usage).\n' >> "$r/plugins/p/skills/b/SKILL.md"
git -C "$r" add -A; git -C "$r" commit -qm add; sed -i '/^## Usage/d' "$r/plugins/p/skills/a/SKILL.md"; git -C "$r" commit -qam rm
expect "link to a file the heading was not removed from not flagged" "$r" '#usage)' 0
r="$(repo samefile)"
printf '## Usage\n' >> "$r/plugins/p/skills/a/SKILL.md"; printf 'See [u](../a/SKILL.md#usage).\n' >> "$r/plugins/p/skills/b/SKILL.md"
git -C "$r" add -A; git -C "$r" commit -qm add; sed -i '/^## Usage/d' "$r/plugins/p/skills/a/SKILL.md"; git -C "$r" commit -qam rm
expect "link to the file the heading was removed from flagged" "$r" '#usage)' 1

r="$(repo moved)"
sed -i '/Step 2/d' "$r/plugins/p/skills/a/SKILL.md"; printf '## Step 2 — post it\n' >> "$r/docs/moved.md"
git -C "$r" add -A; git -C "$r" commit -qm mv
expect "moved heading not flagged" "$r" 'heading "Step 2' 0

r="$(repo renamed)"
git -C "$r" mv plugins/p/skills/old-skill plugins/p/skills/new-skill; git -C "$r" commit -qm rename
expect "renamed skill flagged" "$r" 'skill `old-skill`' 1

r="$(repo skillmoved)"
mkdir -p "$r/plugins/q/skills"; git -C "$r" mv plugins/p/skills/old-skill plugins/q/skills/old-skill; git -C "$r" commit -qm move
expect "skill moved to another plugin not flagged" "$r" 'skill `old-skill`' 0

r="$(repo kept)"
printf 'more\n' >> "$r/plugins/p/skills/a/SKILL.md"; git -C "$r" commit -qam edit
expect "untouched headings not flagged" "$r" '←' 0

[ "$fail" -eq 0 ] && echo "leftover-check self-test: ok"
exit "$fail"
