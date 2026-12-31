#!/usr/bin/env bash
# Checks run-umbraco.sh's layout guard and the decisions it can make without Docker:
# provider default/refusal, bootstrap skipped, settings file untouched, URL from a boot log.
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

# --- layout decisions (--plan runs nothing) ---
settings='{"ConnectionStrings":{"umbracoDbDSN":"Server=localhost,1433;Database=FormsMcpDb;User Id=sa;Password=MyStrong!Passw0rd;TrustServerCertificate=True","umbracoDbDSN_ProviderName":"Microsoft.Data.SqlClient"}}'
expect() { # name expected-exit expected-output-substring dir args...
  local name="$1" want="$2" sub="$3" d="$tmp/$4"; shift 4
  local out; out="$(cd "$d" && bash "$script" "$@" 2>&1)"; local got=$?
  if [ "$got" -eq "$want" ] && { [ -z "$sub" ] || grep -qF -- "$sub" <<< "$out"; }; then echo "ok   $name"; else echo "FAIL $name (exit $got, want $want, wanted '$sub')"; echo "$out" | sed 's/^/     /'; fail=1; fi
}
mkdir -p "$tmp/forms/demo-site"; printf '%s' "$settings" > "$tmp/forms/demo-site/appsettings.local.json"
before="$(cksum < "$tmp/forms/demo-site/appsettings.local.json")"
expect site-defaults-sqlserver 0 "provider: sqlserver" forms --plan
expect site-skips-bootstrap 0 "bootstrap: skip" forms --plan
expect site-keeps-settings 0 "settings: keep" forms --plan
expect site-reads-db 0 "db: FormsMcpDb on localhost,1433" forms --plan
expect site-refuses-sqlite 1 "not supported for a demo-site/ repo" forms --plan --provider sqlite
[ "$(cksum < "$tmp/forms/demo-site/appsettings.local.json")" = "$before" ] && echo "ok   site-settings-unchanged" || { echo "FAIL site-settings-unchanged"; fail=1; }
expect template-defaults-sqlite 0 "provider: sqlite" template --plan
expect template-runs-bootstrap 0 "bootstrap: run" template --plan
expect template-sqlserver-writes-settings 0 "settings: write" template --plan --provider sqlserver
expect unknown-provider 1 "unknown --provider" template --plan --provider oracle
printf 'info: x\ninfo: Now listening on: https://localhost:44390\ninfo: Now listening on: http://localhost:9219\n' > "$tmp/boot.log"
expect url-from-log 0 "https://localhost:44390" template --url-from-log "$tmp/boot.log"
printf 'info: Now listening on: http://localhost:9219\n' > "$tmp/boot-http.log"
expect url-from-log-http-fallback 0 "http://localhost:9219" template --url-from-log "$tmp/boot-http.log"
expect url-from-log-none 1 "" template --url-from-log /dev/null

# --- real run with stub docker/npm/dotnet/curl/node: the branches, not just the plan ---
stubs="$tmp/stubs"; mkdir -p "$stubs"
for c in dotnet node; do printf '#!/bin/sh\nexit 0\n' > "$stubs/$c"; done
printf '#!/bin/sh\nexit 0\n' > "$stubs/curl"
printf '#!/bin/sh\ncase "$1" in info) exit 0;; ps) echo mssql;; esac\necho "docker $*" >> "$STUB_LOG"\nexit 0\n' > "$stubs/docker"
printf '#!/bin/sh\necho "npm $*" >> "$STUB_LOG"\ncase "$*" in *start:umbraco*) echo "info: Now listening on: https://localhost:44390";; esac\nexit 0\n' > "$stubs/npm"
chmod +x "$stubs"/*
mkdir -p "$tmp/forms/node_modules" "$tmp/forms/scripts"
export STUB_LOG="$tmp/stub.log"; : > "$STUB_LOG"
out="$(cd "$tmp/forms" && PATH="$stubs:$PATH" bash "$script" --no-test-user 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && grep -qF "ready at https://localhost:44390" <<< "$out"; then echo "ok   site-run-boots"; else echo "FAIL site-run-boots (exit $rc)"; echo "$out" | sed 's/^/     /'; fail=1; fi
grep -q 'umbraco:bootstrap' "$STUB_LOG" && { echo "FAIL site-run-no-bootstrap-call"; fail=1; } || echo "ok   site-run-no-bootstrap-call"
grep -q 'CREATE DATABASE \[FormsMcpDb\]' "$STUB_LOG" && echo "ok   site-run-creates-db" || { echo "FAIL site-run-creates-db"; fail=1; }
[ "$(cksum < "$tmp/forms/demo-site/appsettings.local.json")" = "$before" ] && echo "ok   site-run-settings-unchanged" || { echo "FAIL site-run-settings-unchanged"; fail=1; }
expect provider-missing-value 1 "needs a value" template --provider
# --- cloud-skill-sync.sh's permissions merge: removes 2.5.0's git push/pull/rebase deny rules (#619), no npm allow ---
sync="$(cd "$(dirname "$script")" && pwd)/cloud-skill-sync.sh"
ops="$(cd "$(dirname "$script")/../.." && pwd)"
h="$tmp/home"; mkdir -p "$h/.claude"; echo '{"model":"x","permissions":{"defaultMode":"auto","allow":["Bash(git push:*)","Bash(ls:*)"],"deny":["Bash(rm:*)","Bash(git push:*)","Bash(git pull:*)","Bash(git rebase:*)"]}}' > "$h/.claude/settings.json"
for _ in 1 2; do HOME="$h" OPS_SRC="$ops" SKILL_SYNC_LOG="$tmp/sync.log" timeout 120 bash "$sync" >>"$tmp/sync.out" 2>&1; done
s="$h/.claude/settings.json"
jqt() { jq -e "$1" "$s" >/dev/null 2>&1; }
jqt '.permissions.deny == ["Bash(rm:*)"]' && echo "ok   sync-removes-push-pull-rebase-deny" || { echo "FAIL sync-removes-push-pull-rebase-deny"; fail=1; }
jqt '.permissions.deny | length == 1' && echo "ok   sync-deny-idempotent" || { echo "FAIL sync-deny-idempotent"; fail=1; }
jqt '.permissions.allow | ((index("Bash(npm ci:*)") == null) and (index("Bash(npm pack:*)") == null) and index("Bash(bash ~/.claude/skills/github-ops/scripts/push-branch.sh:*)") and index("Bash(ls:*)"))' && echo "ok   sync-allows-push-branch-not-npm" || { echo "FAIL sync-allows-push-branch-not-npm"; tail -20 "$tmp/sync.out" | sed "s/^/     /"; fail=1; }
jqt '.permissions.allow | index("Bash(git push:*)") | not' && echo "ok   sync-drops-git-push-allow" || { echo "FAIL sync-drops-git-push-allow"; fail=1; }
jqt '.permissions.allow | index("Bash(node ~/.claude/skills/jev-check/scripts/jev-check.mjs:*)")' && [ -f "$h/.claude/skills/jev-check/scripts/jev-check.mjs" ] && echo "ok   sync-installs-and-allows-jev-check" || { echo "FAIL sync-installs-and-allows-jev-check"; fail=1; }
jqt '.permissions.allow | index("Bash(node ~/.claude/skills/merge-triage/scripts/merge-triage.mjs:*)")' && [ -f "$h/.claude/skills/merge-triage/scripts/merge-triage.mjs" ] && echo "ok   sync-installs-and-allows-merge-triage" || { echo "FAIL sync-installs-and-allows-merge-triage"; fail=1; }
jqt '.permissions.allow | index("Bash(node ~/.claude/skills/build-triage/scripts/decide.mjs:*)")' && [ -f "$h/.claude/skills/build-triage/scripts/decide.mjs" ] && echo "ok   sync-installs-and-allows-build-triage-decide" || { echo "FAIL sync-installs-and-allows-build-triage-decide"; fail=1; }
# a specialist agent skill that isn't in SKILLS= is installed by the agent-* glob
opsx="$tmp/ops-x"; mkdir -p "$opsx"; cp -R "$ops/plugins" "$opsx/plugins"; cp -R "$ops/scripts" "$opsx/scripts"
mkdir -p "$opsx/plugins/specialist-agents/skills/agent-x"; printf -- '---\nname: agent-x\ndescription: x\n---\n' > "$opsx/plugins/specialist-agents/skills/agent-x/SKILL.md"
hx="$tmp/home-x"; mkdir -p "$hx"
HOME="$hx" OPS_SRC="$opsx" SKILL_SYNC_LOG="$tmp/syncx.log" timeout 120 bash "$sync" >>"$tmp/sync.out" 2>&1
! grep '^SKILLS=' "$sync" | grep -q 'agent-x' && [ -f "$hx/.claude/skills/agent-x/SKILL.md" ] && [ -f "$hx/.claude/skills/agent-test-improver/SKILL.md" ] && [ -f "$hx/.claude/skills/specialist-agent/SKILL.md" ] && echo "ok   sync-installs-unlisted-agent-skill" || { echo "FAIL sync-installs-unlisted-agent-skill"; fail=1; }
jqt '.permissions.denyInsteadOfPrompting == true' && echo "ok   sync-sets-deny-instead-of-prompting" || { echo "FAIL sync-sets-deny-instead-of-prompting"; fail=1; }
jqt '.permissions.allow | index("Bash(ls:*)")' && jqt '.model == "x" and .permissions.defaultMode == "auto"' && echo "ok   sync-deny-key-keeps-others" || { echo "FAIL sync-deny-key-keeps-others"; fail=1; }
before_s="$(cksum < "$s")"
HOME="$h" OPS_SRC="$ops" SKILL_SYNC_LOG="$tmp/sync.log" timeout 120 bash "$sync" >>"$tmp/sync.out" 2>&1
[ "$(cksum < "$s")" = "$before_s" ] && echo "ok   sync-third-run-unchanged" || { echo "FAIL sync-third-run-unchanged"; fail=1; }
h2="$tmp/home2"; mkdir -p "$h2"
HOME="$h2" OPS_SRC="$ops" SKILL_SYNC_LOG="$tmp/sync2.log" timeout 120 bash "$sync" >>"$tmp/sync.out" 2>&1
jq -e '.permissions.denyInsteadOfPrompting == true' "$h2/.claude/settings.json" >/dev/null 2>&1 && echo "ok   sync-creates-settings-with-key" || { echo "FAIL sync-creates-settings-with-key"; fail=1; }
# --- the pre-push guard (#649): installed, set as the global hooks path, idempotent; a foreign path is left alone ---
[ -x "$h/.claude/git-hooks/pre-push" ] && echo "ok   sync-installs-pre-push-guard" || { echo "FAIL sync-installs-pre-push-guard"; fail=1; }
[ "$(HOME="$h" git config --global --get-all core.hooksPath)" = "$h/.claude/git-hooks" ] && echo "ok   sync-sets-global-hooks-path" || { echo "FAIL sync-sets-global-hooks-path"; fail=1; }
h3="$tmp/home3"; mkdir -p "$h3"; HOME="$h3" git config --global core.hooksPath /somewhere/else
HOME="$h3" OPS_SRC="$ops" SKILL_SYNC_LOG="$tmp/sync3.log" timeout 120 bash "$sync" >>"$tmp/sync.out" 2>&1
[ "$(HOME="$h3" git config --global --get core.hooksPath)" = "/somewhere/else" ] && grep -q "core.hooksPath is already /somewhere/else" "$tmp/sync3.log" && echo "ok   sync-keeps-foreign-hooks-path" || { echo "FAIL sync-keeps-foreign-hooks-path"; fail=1; }
exit "$fail"
