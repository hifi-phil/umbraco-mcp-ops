#!/usr/bin/env bash
#
# Adds an entry to, or reads, the agent-orchestration work log
# (docs/agent-orchestration/16-work-log.md in umbraco-mcp-ops): the journal,
# the decision list derived from it, and the build entries. The work-log
# skill says when and what to write.
#
#   log-entry.sh [--token <log_token>] add journal <category>                  < body
#   log-entry.sh [--token <log_token>] add decision <category> [--refs 7,9]    < one line
#   log-entry.sh [--token <log_token>] add build                               < body
#   log-entry.sh [--token <log_token>] read <item>
#
# The token comes from the Worker's fire text (log_token=…); the script reads
# it from the session's first prompt itself, so nobody retypes it (a retyped
# 200-character token comes back 401). --token / WORK_LOG_TOKEN override. The token
# names the repo, the issue or PR, and the routine, so an add goes to that item only;
# a read may name any item in the same repo.
#
# Every path exits 0. A failed add prints "not logged: <why>"; a failed read
# prints "(log unavailable: <why>)". A run never stops because the log is down,
# but a run with a log_token must still write its entries: only a write that
# fails may be skipped. Each add appends `ok <kind>` or `failed <kind>: <why>` (only for
# a write that failed: curl error or non-2xx, never a validation error) to
# $AGENT_OUTCOMES_STATE/worklog-<hash of the token>; a failure before the token is known
# goes to worklog-pretoken-<hash of the run line> instead (the run line is the
# `route= repo= number=` in the first prompt of the transcript it looked at; with no such
# transcript nothing can be attributed to a run, so nothing is recorded). post-outcome.sh
# checks both before it accepts a build, review or rework outcome.
#
# Env knobs:
#   WORK_LOG_TOKEN           the token, instead of --token.
#   WORK_LOG_TRANSCRIPT      the transcript to read log_token= from (else
#                            AGENT_OUTCOMES_TRANSCRIPT, else, best effort, the newest
#                            transcript modified in the last 360 minutes, which is
#                            assumed to be this session's: set this variable when
#                            other sessions share ~/.claude).
#   WORK_LOG_ENDPOINT        the Worker's .../log URL. Unset -> derived from
#                            AGENT_OUTCOMES_ENDPOINT (…/routine-signal -> …/log).
set -uo pipefail

MAX_BYTES=4096
CATEGORIES="assumption deviation workaround judgment-call"

usage() {
  cat <<'USAGE'
log-entry.sh: add to, or read, the agent-orchestration work log.

Usage:
  log-entry.sh [--token <log_token>] add journal <category>               < body
  log-entry.sh [--token <log_token>] add decision <category> [--refs 7,9] < one line
  log-entry.sh [--token <log_token>] add build                            < body
  log-entry.sh [--token <log_token>] read <item>
  log-entry.sh --help | -h

Kinds (add):
  journal    a decision record, one per design decision
  decision   one line per choice a person should know about
  build      what the run did and checked (no category)

Categories (journal and decision): assumption, deviation, workaround, judgment-call

--refs 7,9   decision only: the journal entry ids behind it.
read <item>  an issue or PR number; prints its entries.

Token:    --token <log_token>, else WORK_LOG_TOKEN, else the log_token= in the
          session's first prompt (the Worker's fire text), found by the script.
          Omit --token normally: never retype the token.
Endpoint: WORK_LOG_ENDPOINT (the Worker's .../log URL), else derived from
          AGENT_OUTCOMES_ENDPOINT (.../routine-signal -> .../log).

Bodies are capped at 4096 bytes. It never fails a run: every path exits 0.
USAGE
}

for arg in "$@"; do
  case "$arg" in -h | --help) usage; exit 0 ;; esac
done

TOKEN="${WORK_LOG_TOKEN:-}"
if [ "${1:-}" = "--token" ]; then TOKEN="${2:-}"; shift 2 || true; fi
CMD="${1:-}"
KIND=""
[ "$CMD" = "add" ] && KIND="${2:-}"

# record <line>: append to this run's write record (keyed by a hash of the token,
# never the token). With the token unknown it writes only a "pretoken" failure, to a file keyed
# by the run line (RUNLINE) when a transcript names the run; never fails the run.
record() {
  [ "$CMD" = "add" ] || return 0
  case "$KIND" in journal | decision | build) ;; *) return 0 ;; esac
  local state="${AGENT_OUTCOMES_STATE:-${HOME}/.cache/agent-outcomes}" key
  if [ -z "${TOKEN:-}" ]; then
    # Token unknown: no run key. A pre-token failure is written only when the transcript
    # looked at names this run (RUNLINE), to a file keyed by that line, so another run's
    # failure never opens this run's gate.
    [ "${2:-}" = "pretoken" ] && [ -n "${RUNLINE:-}" ] || return 0
    mkdir -p "$state" 2>/dev/null || return 0
    key="$( { printf '%s' "$RUNLINE" | sha256sum 2>/dev/null || printf '%s' "$RUNLINE" | shasum -a 256 2>/dev/null || printf '%s' "$RUNLINE" | cksum; } | cut -c1-32 | tr -c 'A-Za-z0-9\n' '_')"
    printf '%s\n' "$1" >>"$state/worklog-pretoken-$key" 2>/dev/null || true
    return 0
  fi
  key="$( { printf '%s' "$TOKEN" | sha256sum 2>/dev/null || printf '%s' "$TOKEN" | shasum -a 256 2>/dev/null || printf '%s' "$TOKEN" | cksum; } | cut -c1-32 | tr -c 'A-Za-z0-9\n' '_')"
  mkdir -p "$state" 2>/dev/null || return 0
  printf '%s\n' "$1" >>"$state/worklog-$key" 2>/dev/null || true
}

# fail <why> [record|pretoken]: "record" (a write that really failed: curl error, non-2xx)
# leaves a `failed <kind>` line for post-outcome.sh; "pretoken" does so in the run-keyed pre-token file when
# the token could not be found and a transcript names the run. Validation errors (empty body, bad
# category...) record nothing, so they never open the gate.
fail() {
  case "${2:-}" in
    record) record "failed $KIND: $1" ;;
    pretoken) record "failed $KIND: $1" pretoken ;;
  esac
  if [ "$CMD" = "read" ]; then echo "(log unavailable: $1)"; else echo "not logged: $1"; fi
  exit 0
}

# first_user_entry <transcript>: the first user entry (a compact JSON line). grep, not jq, so a
# run on a host with no jq can still read its token and run line and record the failure.
first_user_entry() { grep -m1 -E '"type" *: *"user"' "$1" 2>/dev/null; }
# first_prompt_token <transcript>: the log_token= in the session's first user
# entry only (a later tool result that quotes one isn't this run's), as
# post-outcome.sh finds the route line.
first_prompt_token() {
  first_user_entry "$1" | grep -o -m1 -E 'log_token=[A-Za-z0-9_.-]+' | head -n1 | sed 's/^log_token=//'
}
# first_prompt_runline <transcript>: the `route= repo= number=` line of the first user entry.
first_prompt_runline() {
  first_user_entry "$1" | grep -o -m1 -E 'route=[a-z-]+( agent=[a-z0-9-]+)? repo=[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+ number=[0-9]+' | head -n1 | sed -E 's/ agent=[a-z0-9-]+//'
}
RUNLINE=""
if [ -z "$TOKEN" ]; then
  T="${WORK_LOG_TRANSCRIPT:-${AGENT_OUTCOMES_TRANSCRIPT:-}}"
  if [ -n "$T" ] && [ ! -f "$T" ]; then
    fail "no log_token (the named transcript $T was not found)" pretoken
  elif [ -n "$T" ]; then
    TOKEN="$(first_prompt_token "$T")"
    RUNLINE="$(first_prompt_runline "$T")"
    [ -n "$TOKEN" ] || fail "no log_token (none in the first prompt of $T, and no --token)" pretoken
  else
    # No transcript named: best effort. Assume the newest transcript (modified
    # in the last 360 minutes) is this session's; never fall back to an older
    # file. With two live sessions in one config dir it can be the other one's,
    # so set WORK_LOG_TRANSCRIPT then.
    # shellcheck disable=SC2012
    T="$(ls -t "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/*.jsonl 2>/dev/null | head -n1)"
    if [ -n "$T" ] && [ -n "$(find "$T" -mmin -360 2>/dev/null)" ]; then
      TOKEN="$(first_prompt_token "$T")"
      RUNLINE="$(first_prompt_runline "$T")"
      [ -n "$TOKEN" ] || fail "no log_token (none in the first prompt of the newest transcript, $T, and no --token)" pretoken
      echo "note: log_token taken from the newest transcript ($T), assumed to be this session's" >&2
    else
      fail "no log_token (no transcript modified in the last 360 minutes, and no --token)" pretoken
    fi
  fi
fi
[ -n "$TOKEN" ] || fail "no log_token (no --token, WORK_LOG_TOKEN or transcript)" pretoken

command -v curl >/dev/null 2>&1 || fail "curl not available" record
command -v jq >/dev/null 2>&1 || fail "jq not available" record

ENDPOINT="${WORK_LOG_ENDPOINT:-}"
if [ -z "$ENDPOINT" ] && [ -n "${AGENT_OUTCOMES_ENDPOINT:-}" ]; then
  ENDPOINT="${AGENT_OUTCOMES_ENDPOINT%/routine-signal}/log"
fi
[ -n "$ENDPOINT" ] || fail "no endpoint (WORK_LOG_ENDPOINT or AGENT_OUTCOMES_ENDPOINT)" record

case "$CMD" in
  add)
    KIND="${2:-}"
    CATEGORY="${3:-}"
    REFS=""
    if [ "${4:-}" = "--refs" ]; then REFS="${5:-}"; fi
    case "$KIND" in
      journal | decision)
        [ -n "$CATEGORY" ] || fail "a $KIND entry needs a category: $CATEGORIES"
        case " $CATEGORIES " in *" $CATEGORY "*) ;; *) fail "unknown category '$CATEGORY': $CATEGORIES" ;; esac
        ;;
      build) CATEGORY="" ;;
      *) fail "kind must be journal, decision or build" ;;
    esac
    if [ -n "$REFS" ]; then
      [ "$KIND" = "decision" ] || fail "--refs is for a decision (the journal entries behind it)"
      case "$REFS" in *[!0-9,]* | ,* | *, | *,,*) fail "--refs takes journal entry ids, like 7,9" ;; esac
    fi
    BODY="$(cat)"
    [ -n "${BODY//[[:space:]]/}" ] || fail "empty body"
    [ "$(printf '%s' "$BODY" | wc -c | tr -d ' ')" -le "$MAX_BYTES" ] || fail "body over $MAX_BYTES bytes: shorten it"
    if [ "$KIND" = "decision" ]; then
      BODY="$(printf '%s' "$BODY" | sed -e 's/[[:space:]]*$//')"
      case "$BODY" in *$'\n'*) fail "a decision is one line (the journal holds the detail)" ;; esac
    fi
    PAYLOAD="$(jq -cn --arg kind "$KIND" --arg category "$CATEGORY" --arg body "$BODY" --arg refs "$REFS" \
      '{kind:$kind, body:$body}
        + (if $category == "" then {} else {category:$category} end)
        + (if $refs == "" then {} else {refs:($refs | split(",") | map(tonumber))} end)')"
    if RESPONSE="$(curl -sS -m 10 -X POST -H 'Content-Type: application/json' -H "Authorization: Bearer $TOKEN" \
      -d "$PAYLOAD" -w '\n%{http_code}' "$ENDPOINT" 2>&1)"; then
      STATUS="${RESPONSE##*$'\n'}"
      BODY_OUT="${RESPONSE%$'\n'*}"
      if [ "$STATUS" = "200" ] || [ "$STATUS" = "201" ]; then
        record "ok $KIND"
        echo "logged: $KIND$( [ -n "$CATEGORY" ] && echo " ($CATEGORY)") #$(printf '%s' "$BODY_OUT" | jq -r '.id // "?"' 2>/dev/null)"
      else
        fail "the Worker answered $STATUS: $(printf '%s' "$BODY_OUT" | head -c 200)" record
      fi
    else
      fail "couldn't reach the Worker" record
    fi
    ;;
  read)
    ITEM="${2:-}"
    case "$ITEM" in '' | *[!0-9]*) fail "read needs an issue or PR number" ;; esac
    if RESPONSE="$(curl -sS -m 10 -H "Authorization: Bearer $TOKEN" -w '\n%{http_code}' "$ENDPOINT?item=$ITEM" 2>&1)"; then
      STATUS="${RESPONSE##*$'\n'}"
      BODY_OUT="${RESPONSE%$'\n'*}"
      [ "$STATUS" = "200" ] || fail "the Worker answered $STATUS"
      printf '%s' "$BODY_OUT" | jq -r '
        if (.entries | length) == 0 then "(no entries)"
        else .entries[] | "#\(.id) \(.created_at) \(.routine) \(.kind)\(if .category then " · " + .category else "" end)\(if (.refs // []) | length > 0 then " (refs " + ((.refs // []) | map("#" + tostring) | join(", ")) + ")" else "" end)\n\(.body)\n"
        end' 2>/dev/null || fail "unreadable answer"
    else
      fail "couldn't reach the Worker"
    fi
    ;;
  *)
    CMD=add
    fail "usage: log-entry.sh [--token <log_token>] add journal <category> | add decision <category> [--refs 7,9] | add build | read <item>"
    ;;
esac
exit 0
