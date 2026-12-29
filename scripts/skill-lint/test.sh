#!/usr/bin/env bash
# Self-test: a long description (block, plain multi-line, CRLF, trailing-space header), a missing
# description and a broken link fail; a clean tree passes.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
fail=0
mkdir -p "$work/ok/s" "$work/long/s" "$work/link/s"
printf -- '---\nname: s\ndescription: >-\n  short and fine.\n---\nSee [ref](s.md).\n' > "$work/ok/s/SKILL.md"; cp "$work/ok/s/SKILL.md" "$work/ok/s/s.md"
{ printf -- '---\nname: s\ndescription: >-\n'; for _ in $(seq 1 30); do printf '  %s\n' "forty characters of description text here"; done; printf -- '---\n'; } > "$work/long/s/SKILL.md"
printf -- '---\nname: s\ndescription: fine\n---\nSee [gone](missing.md).\n' > "$work/link/s/SKILL.md"
node "$here/check.mjs" "$work/ok" >/dev/null || { echo "FAIL: clean tree flagged"; fail=1; }
out="$(node "$here/check.mjs" "$work/long")"; rc=$?
{ [ "$rc" -eq 1 ] && grep -q "description is" <<<"$out"; } || { echo "FAIL: long description not flagged"; fail=1; }
out="$(node "$here/check.mjs" "$work/link")"; rc=$?
{ [ "$rc" -eq 1 ] && grep -q "doesn't resolve" <<<"$out"; } || { echo "FAIL: broken link not flagged"; fail=1; }
long="$(printf 'forty characters of description text here %.0s' $(seq 1 30))"
expect_fail() { # name, pattern
  out="$(node "$here/check.mjs" "$work/$1")"; rc=$?
  { [ "$rc" -eq 1 ] && grep -q "$2" <<<"$out"; } || { echo "FAIL: $1 not flagged"; fail=1; }
}
mkdir -p "$work/plain/s" "$work/crlf/s" "$work/space/s" "$work/nofm/s"
printf -- '---\nname: s\ndescription: short\n  %s\n---\n' "$long" > "$work/plain/s/SKILL.md"
printf -- '---\r\nname: s\r\ndescription: %s\r\n---\r\n' "$long" > "$work/crlf/s/SKILL.md"
printf -- '---\nname: s\ndescription: >- \n  %s\n---\n' "$long" > "$work/space/s/SKILL.md"
printf 'no frontmatter here\n' > "$work/nofm/s/SKILL.md"
expect_fail plain "description is"
expect_fail crlf "description is"
expect_fail space "description is"
expect_fail nofm "no frontmatter description"
# specialist-agents: an agent skill must carry every section of the template. Each case is built
# from the real template, so the cases follow it.
tpl="$here/../../plugins/specialist-agents/templates/agent-skill.md"
agent_case() { # name, sed script applied to the template (the skill is the template's text)
  local d="$work/$1/specialist-agents"; mkdir -p "$d/skills/agent-x" "$d/templates"
  cp "$tpl" "$d/templates/agent-skill.md"
  sed -e "$2" "$tpl" > "$d/skills/agent-x/SKILL.md"
}
agent_case ok 's/^## Raise$/## Raise/'
agent_case missing '/^## What to read$/d'
agent_case nohook '/^## \(Raise\|Discuss\|Review\)$/d'
agent_case review 's/^## Raise$/## Review/'
agent_case notemplate 's/^## Raise$/## Raise/'; rm -r "$work/notemplate/specialist-agents/templates"
node "$here/check.mjs" "$work/ok" >/dev/null || { echo "FAIL: agent skill with every section flagged"; fail=1; }
out="$(node "$here/check.mjs" "$work/missing")"; rc=$?
{ [ "$rc" -eq 1 ] && grep -q 'missing the template section "## What to read"' <<<"$out"; } || { echo "FAIL: agent skill missing a section not flagged"; fail=1; }
out="$(node "$here/check.mjs" "$work/nohook")"; rc=$?
{ [ "$rc" -eq 1 ] && grep -q 'no hook section' <<<"$out"; } || { echo "FAIL: agent skill with no hook section not flagged"; fail=1; }
node "$here/check.mjs" "$work/review" >/dev/null || { echo "FAIL: agent skill with ## Review flagged"; fail=1; }
out="$(node "$here/check.mjs" "$work/notemplate")"; rc=$?
{ [ "$rc" -eq 1 ] && grep -q 'template missing' <<<"$out"; } || { echo "FAIL: agent skill without a template not flagged"; fail=1; }
[ "$fail" -eq 0 ] && echo "skill-lint self-test: ok"
exit "$fail"
