#!/usr/bin/env bash
# run-umbraco.sh — bring up a local Umbraco for testing, with a choice of DB provider.
# Run from a checkout of an Umbraco MCP repo (needs its scripts/ + package.json).
#
#   --provider sqlite      (default; template layout only) server-less SQLite; file-based, fast, bakeable.
#   --provider sqlserver   CI-parity: SQL Server 2022 via Docker (exact image + creds
#                          from .github/workflows/test.yml; for a demo-site/ repo the
#                          server, database and password come from its appsettings.local.json).
#   --no-test-user         skip create-api-user / publish-root-content (just boot).
#   --check-layout         only check the repo layout, then exit (used by test/run.sh).
#   --plan                 print the layout decisions (provider, bootstrap, settings file),
#                          then exit; runs nothing (used by test/run.sh).
#   --url-from-log FILE    print the base URL from a boot log's "Now listening on:" line.
#
# Repo layout: either demo-site-template/ (copied to demo-site/ by umbraco:bootstrap) or a
# plain demo-site/ with no template (used as it is). A demo-site/ repo is SQL Server only:
# its tracked demo-site/appsettings.local.json is left untouched and supplies the server,
# database and password; there is no bootstrap step and no .demo-site-port file.
#
# Assumes env-setup.sh already installed the .NET SDK (dotnet on PATH via /usr/local/bin).
# Prints the base URL on success; leaves Umbraco running in the background.
set -uo pipefail

PROVIDER=""; TEST_USER=1; CHECK_ONLY=0; PLAN=0; LOG_FILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --provider) [ $# -ge 2 ] || { echo "ERROR: --provider needs a value" >&2; exit 1; }; PROVIDER="$2"; shift 2 ;;
    --no-test-user) TEST_USER=0; shift ;;
    --check-layout) CHECK_ONLY=1; shift ;;
    --plan) PLAN=1; shift ;;
    --url-from-log) [ $# -ge 2 ] || { echo "ERROR: --url-from-log needs a file" >&2; exit 1; }; LOG_FILE="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 1 ;;
  esac
done

# Base URL from a boot log: the first "Now listening on: https://…" line, else the first http one.
url_from_log() {
  local f="$1" u
  u="$(sed -n 's/.*Now listening on: *\(https:\/\/[^ ]*\).*/\1/p' "$f" 2>/dev/null | head -n 1)"
  [ -n "$u" ] || u="$(sed -n 's/.*Now listening on: *\(http:\/\/[^ ]*\).*/\1/p' "$f" 2>/dev/null | head -n 1)"
  [ -n "$u" ] && echo "$u"
}
if [ -n "$LOG_FILE" ]; then url_from_log "$LOG_FILE"; exit $?; fi

export DOTNET_ROOT="$HOME/.dotnet"
export PATH="$HOME/.dotnet:$HOME/.dotnet/tools:$PATH"
export NODE_TLS_REJECT_UNAUTHORIZED=0   # demo-site uses a self-signed HTTPS dev cert

# CI-parity SQL Server (matches .github/workflows/test.yml)
MSSQL_IMAGE="mcr.microsoft.com/mssql/server:2022-latest"
SA_PASSWORD="Moloko99"
MSSQL_DB="umbraco-mcp-local"
# FIXED path matching env-setup.sh, so a session's dockerd sees the env-build-cached image.
DOCKER_DATA_ROOT="${DOCKER_DATA_ROOT:-/root/.docker-data}"

if [ -d demo-site-template ]; then
  LAYOUT="template"
  echo "layout: demo-site-template/ (bootstrap copies it to demo-site/)"
elif [ -d demo-site ]; then
  LAYOUT="site"
  echo "layout: demo-site/ with no template (used as it is)"
else
  echo "ERROR: run from an MCP repo checkout (neither demo-site-template/ nor demo-site/ found)"; exit 1
fi
[ "$CHECK_ONLY" -eq 1 ] && exit 0

# Provider: the template layout defaults to sqlite; a demo-site/ repo is SQL Server only.
if [ "$LAYOUT" = "site" ]; then
  [ -n "$PROVIDER" ] || PROVIDER="sqlserver"
  if [ "$PROVIDER" = "sqlite" ]; then
    echo "ERROR: --provider sqlite is not supported for a demo-site/ repo: its demo-site/appsettings.local.json is SQL Server only (use --provider sqlserver)"; exit 1
  fi
else
  [ -n "$PROVIDER" ] || PROVIDER="sqlite"
fi
case "$PROVIDER" in sqlite|sqlserver) ;; *) echo "ERROR: unknown --provider '$PROVIDER' (use sqlite or sqlserver)"; exit 1 ;; esac

# demo-site/ layout: read server, database and password from the tracked settings file.
SITE_SETTINGS="demo-site/appsettings.local.json"
if [ "$LAYOUT" = "site" ]; then
  [ -f "$SITE_SETTINGS" ] || { echo "ERROR: $SITE_SETTINGS not found — a demo-site/ repo must commit it with its SQL Server connection string"; exit 1; }
  DSN="$(sed -n 's/.*"umbracoDbDSN" *: *"\([^"]*\)".*/\1/p' "$SITE_SETTINGS" | head -n 1)"
  dsn_field() { tr ';' '\n' <<< "$DSN" | sed -n "s/^ *$1 *= *//Ip" | head -n 1; }
  DB_SERVER="$(dsn_field Server)"; MSSQL_DB="$(dsn_field Database)"
  SA_PASSWORD="$(dsn_field Password)"; DB_USER="$(dsn_field 'User Id')"
  { [ -n "$MSSQL_DB" ] && [ -n "$SA_PASSWORD" ]; } || { echo "ERROR: no umbracoDbDSN with Database and Password in $SITE_SETTINGS"; exit 1; }
  echo "db: $MSSQL_DB on ${DB_SERVER:-localhost,1433} (from $SITE_SETTINGS, left unchanged)"
fi

# What the layout decides; the real branches below act on these, and --plan prints them.
if [ "$LAYOUT" = "site" ]; then BOOTSTRAP="skip"; SETTINGS="keep"
else BOOTSTRAP="run"; if [ "$PROVIDER" = "sqlserver" ]; then SETTINGS="write"; else SETTINGS="none"; fi
fi
if [ "$PLAN" -eq 1 ]; then
  echo "provider: $PROVIDER"; echo "bootstrap: $BOOTSTRAP"; echo "settings: $SETTINGS"
  exit 0
fi
command -v dotnet >/dev/null 2>&1 || { echo "ERROR: dotnet not on PATH — env-setup.sh installs it"; exit 1; }
[ -d node_modules ] || { echo "node_modules missing — running npm ci…"; npm ci; }

# The routine env ships no Docker — install the engine and start the daemon on demand
# (only for --provider sqlserver). Needs root + a daemon that can actually run here; if
# `dockerd` can't start (unprivileged sandbox), this reports it so we can fall back to a
# native `mssql-server` apt install instead.
ensure_docker() {
  # The env usually already has a running daemon — use it directly.
  if docker info >/dev/null 2>&1; then echo "docker ready (existing daemon)"; return 0; fi
  if ! command -v docker >/dev/null 2>&1; then
    echo "installing docker engine…"
    if command -v apt-get >/dev/null 2>&1; then
      (apt-get update -qq && apt-get install -y docker.io) || echo "WARN: apt-get docker.io failed"
    else
      echo "ERROR: no apt-get to install docker"; return 1
    fi
  fi
  echo "starting docker daemon (data-root $DOCKER_DATA_ROOT)…"
  mkdir -p "$DOCKER_DATA_ROOT"
  service docker stop >/dev/null 2>&1 || true
  (nohup dockerd --data-root "$DOCKER_DATA_ROOT" >/tmp/dockerd.log 2>&1 &)
  for _ in $(seq 1 20); do docker info >/dev/null 2>&1 && break; sleep 2; done
  docker info >/dev/null 2>&1 || {
    echo "ERROR: docker installed but the daemon won't run in this env (likely no privileged/dind support)."
    echo "       See /tmp/dockerd.log. Fall back to a native SQL Server install (apt mssql-server) — tell me and I'll add that path."
    return 1
  }
}

case "$PROVIDER" in
  sqlite)
    echo "bootstrapping SQLite demo-site…"
    [ "$BOOTSTRAP" = "run" ] && npm run umbraco:bootstrap -- --sqlite --force ;;
  sqlserver)
    ensure_docker || { echo "ERROR: docker unavailable — cannot run the SQL Server container"; exit 1; }
    if ! grep -qx mssql <<< "$(docker ps --format '{{.Names}}')"; then
      echo "starting SQL Server 2022 (docker)…"
      docker rm -f mssql >/dev/null 2>&1 || true
      docker run -d --name mssql -e ACCEPT_EULA=Y -e "MSSQL_SA_PASSWORD=$SA_PASSWORD" -p 1433:1433 "$MSSQL_IMAGE" >/dev/null \
        || { echo "ERROR: could not start SQL Server container"; exit 1; }
    fi
    echo "waiting for SQL Server to accept connections…"
    ready=0
    for _ in $(seq 1 40); do
      if docker exec mssql /opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -P "$SA_PASSWORD" -C -Q "SELECT 1" >/dev/null 2>&1; then ready=1; break; fi
      sleep 3
    done
    [ "$ready" -eq 1 ] || { echo "ERROR: SQL Server did not become ready"; docker logs --tail 40 mssql; exit 1; }
    if [ "$SETTINGS" = "keep" ]; then
      echo "SQL Server ready; creating database $MSSQL_DB if missing (settings file left as committed)…"
      docker exec mssql /opt/mssql-tools18/bin/sqlcmd -S localhost -U "${DB_USER:-sa}" -P "$SA_PASSWORD" -C \
        -Q "IF DB_ID('$MSSQL_DB') IS NULL CREATE DATABASE [$MSSQL_DB]" || { echo "ERROR: could not create database $MSSQL_DB"; exit 1; }
    else
    echo "SQL Server ready; bootstrapping demo-site + SQL Server connection string…"
    [ "$BOOTSTRAP" = "run" ] && npm run umbraco:bootstrap -- --force
    [ "$SETTINGS" = "write" ] && cat > demo-site/appsettings.local.json <<JSONEOF
{
  "ConnectionStrings": {
    "umbracoDbDSN": "Server=localhost,1433;Database=$MSSQL_DB;User Id=sa;Password=$SA_PASSWORD;TrustServerCertificate=True",
    "umbracoDbDSN_ProviderName": "Microsoft.Data.SqlClient"
  }
}
JSONEOF
    fi
    ;;
  *) echo "ERROR: unknown --provider '$PROVIDER' (use sqlite or sqlserver)"; exit 1 ;;
esac

# Ensure .env carries the API-user creds + a UMBRACO_BASE_URL line for start:umbraco to
# fill in — the integration tests read these. (create-api-user uses the same defaults.)
if [ ! -f .env ]; then
  cat > .env <<'ENVEOF'
UMBRACO_CLIENT_ID=umbraco-back-office-mcp
UMBRACO_CLIENT_SECRET=1234567890
UMBRACO_BASE_URL=
ENVEOF
  echo "wrote .env (api-user creds + BASE_URL placeholder)"
elif ! grep -q '^UMBRACO_BASE_URL=' .env; then
  echo 'UMBRACO_BASE_URL=' >> .env   # start:umbraco only updates an existing line
fi
if [ "$LAYOUT" = "site" ]; then
  # Forms test settings (values from the Forms repo's test.yml; credentials follow the
  # committed connection string, so the test DSN matches the container's SA password).
  grep -q '^UMBRACO_FORMS_API_KEY=' .env || echo 'UMBRACO_FORMS_API_KEY=test-forms-api-key-1234567890' >> .env
  grep -q '^TEST_SQL_DATA_SOURCE_CONNECTION=' .env || \
    echo "TEST_SQL_DATA_SOURCE_CONNECTION=Server=${DB_SERVER:-localhost,1433};Database=forms-mcp-ci;User Id=${DB_USER:-sa};Password=$SA_PASSWORD;TrustServerCertificate=True;Encrypt=False" >> .env
fi

dotnet dev-certs https >/dev/null 2>&1 || true

echo "starting Umbraco ($PROVIDER)…"
npm run start:umbraco > /tmp/umbraco-run.log 2>&1 &
base=""
for i in $(seq 1 90); do
  cand=""
  if [ "$LAYOUT" = "site" ]; then
    # No .demo-site-port here: take the URL from the boot log, else from launchSettings.json.
    cand="$(url_from_log /tmp/umbraco-run.log)"
    [ -n "$cand" ] || cand="$(sed -n 's/.*"applicationUrl" *: *"\(https:\/\/[^;"]*\).*/\1/p' demo-site/Properties/launchSettings.json 2>/dev/null | head -n 1)"
  elif [ -f .demo-site-port ]; then
    cand="https://localhost:$(cat .demo-site-port)"
  fi
  if [ -n "$cand" ] && curl -ksf "$cand/umbraco/management/api/v1/server/status" >/dev/null 2>&1; then base="$cand"; break; fi
  if [ $((i % 6)) -eq 0 ]; then echo "still booting (~$((i * 5))s)…"; tail -n 1 /tmp/umbraco-run.log 2>/dev/null; fi
  sleep 5
done
[ -n "$base" ] || { echo "ERROR: Umbraco did not become ready; boot log:"; tail -n 40 /tmp/umbraco-run.log; exit 1; }

if [ "$TEST_USER" -eq 1 ]; then
  node scripts/create-api-user.mjs "$base"       || echo "WARN: create-api-user failed"
  if [ -f scripts/publish-root-content.mjs ]; then
    node scripts/publish-root-content.mjs "$base"  || echo "WARN: publish-root-content failed"
  fi
fi

echo ""
echo "==> Umbraco ($PROVIDER) ready at $base"
echo "==> Run the change's tests with:  npm run test:changed   (or: npm run test:one -- --testPathPattern='…')"
