#!/usr/bin/env bash
# Checks run-umbraco.sh's repo-layout guard for both layouts and for neither.
set -u
script="$(cd "$(dirname "$0")/.." && pwd)/run-umbraco.sh"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
fail=0
check() { # name expected-exit dir...
  local name="$1" want="$2"; shift 2
  local d="$tmp/$name"; mkdir -p "$d"
  for sub in "$@"; do mkdir -p "$d/$sub"; done
  (cd "$d" && bash "$script" --check-layout >/dev/null 2>&1); local got=$?
  if [ "$got" -eq "$want" ]; then echo "ok   $name"; else echo "FAIL $name (exit $got, want $want)"; fail=1; fi
}
check template 0 demo-site-template
check template-and-site 0 demo-site-template demo-site
check site-only 0 demo-site
check neither 1
exit "$fail"
