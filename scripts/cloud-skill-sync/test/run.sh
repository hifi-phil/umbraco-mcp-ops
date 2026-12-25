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
exit "$fail"
