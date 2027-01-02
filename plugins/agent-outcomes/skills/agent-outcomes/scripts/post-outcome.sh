#!/usr/bin/env bash
#
# post-outcome.sh <outcome> '<json>' — how a loop reports its outcome.
#
# 1. Validates that <json> parses and that its "outcome" matches <outcome>.
# 2. Finds the run (`route=<routine> repo=<owner>/<repo> number=<n>`): the
#    explicit transcript if given, else the last run the hooks recorded, else
#    the newest session transcripts (the fire text is the session's first prompt).
# 3. POSTs {kind:"outcome", routine, issue, outcome} to the Worker's
#    /routine-signal (AGENT_OUTCOMES_ENDPOINT, bearer AGENT_OUTCOMES_TOKEN),
#    retrying once. The Worker applies it as authoritative; the comment below
#    is the same fact by the other road, and whichever lands second is deduped.
# 4. Prints the exact comment body (the marker plus the fenced JSON) on stdout
#    for the session to post. Nothing else goes to stdout.
#
# A specialist agent's raise run (its fire names no issue number) has nowhere on GitHub to
# post: the signal is its only report. It is sent with the run's own log_token (read from the
# first prompt, as log-entry.sh does; never printed) as the bearer, since the Worker takes an
# agent's outcome only from the run it fired. Nothing is printed on stdout, and
# a report that didn't get through exits non-zero, saying why: fix it and report again.
#
# Exits non-zero, with a message on stderr, on bad JSON, an outcome-name
# mismatch, a review verdict that fails the rounds check below, or a missing work-log build
# entry (below), and sends nothing. Neither a failed POST, a refused outcome nor a
# missing run context is an error: the comment still carries the outcome (the
# Worker recovers it from there), so the body is printed, with a note on stderr,
# and the exit is 0. With no run context the routine comes from the outcome's
# name (the case below); a name it doesn't know exits non-zero, printing nothing.
#
# post-outcome.sh --done — a finished run whose skill reports no outcome (a merge, a rework
# push): records the run as reported, so the Stop hook doesn't nudge it (#599). A rework-loop
# --done needs the work-log build entry too (below). Sends and prints nothing, and is no substitute for an outcome where the skill names one.
#
# <outcome> is the outcome's name (e.g. build_succeeded). The JSON must carry
# the same name in its "outcome" field. graph/outcomes.ts decides the rest.
#
# A review_passed or review_findings must settle the review's earlier rounds (#591):
# its JSON carries "rounds": {"head": <sha>, "base": <sha or null>, "settled": {"<thread id>": "<status>"}},
# matching the rounds file review-loop's earlier-rounds script wrote (REVIEW_ROUNDS_FILE,
# default /tmp/review-rounds.json): the file must name its PR (.pr) and head (.head); the head and
# base must be the same, and the PR the run's (known from the explicit transcript or the run the hooks
# recorded; a scan of recent transcripts only warns), so a file left by an earlier round doesn't pass;
# and there is one status per thread and per `unthreaded` finding (a finding with no inline thread, #611) in it, none "still open" on a pass. Otherwise it exits
# non-zero and sends nothing. (With no run context the PR can't be compared, the rest still is.)
#
# For a run whose fire text has log_token=, a build_succeeded, review_passed, review_findings or
# rework-loop --done (#608) is refused unless log-entry.sh recorded a build entry for this run
# (`ok build` or `failed build: …` in $STATE/worklog-<hash of the token>, or a recent `failed build` in
# $STATE/worklog-pretoken-<hash of this run's `route= repo= number=` line> when log-entry.sh couldn't find the token; that file is used once and removed), so a skipped work
# log can't pass; a write that really failed records `failed build` and still reports. Blocked
# outcomes and runs without a log_token are not checked.
#
# The same runs' build_succeeded, review_passed and review_findings are refused unless the
# jev-check skill's requirements command ran for the PR: $JEV_CHECK_RESULTS (default /tmp)
# /jev-check-requirements.json with .pr = the outcome's pr (build) or the run's number (review).
# A later review round (the rounds file's round is "later") needs jev-check-settle.json for the PR
# too. Any result counts, off or skipped included: the check never blocks, but it can't be skipped.
#
# Env: CLAUDE_CONFIG_DIR (default ~/.claude, where the session transcripts are),
# AGENT_OUTCOMES_ENDPOINT, AGENT_OUTCOMES_TOKEN, AGENT_OUTCOMES_STATE
# (default ~/.cache/agent-outcomes), AGENT_OUTCOMES_LOG, AGENT_OUTCOMES_TRANSCRIPT
# (the session transcript to read the run from; read first, before the run the
# hooks recorded and the newest session transcript).
set -uo pipefail

STATE="${AGENT_OUTCOMES_STATE:-${HOME}/.cache/agent-outcomes}"
LOG="${AGENT_OUTCOMES_LOG:-${STATE}/capture.log}"
log() {
  mkdir -p "$(dirname "$LOG")" 2>/dev/null || true
  printf '%s %s\n' "$(date -u +%FT%TZ 2>/dev/null || echo now)" "$*" >>"$LOG" 2>/dev/null || true
}
die() { echo "post-outcome.sh: $*" >&2; exit 1; }

DONE=0
if [ $# -eq 1 ] && [ "$1" = "--done" ]; then
  DONE=1
  OUTCOME="done"
  JSON='{"outcome":"done"}'
else
  [ $# -eq 2 ] || die "usage: post-outcome.sh <outcome> '<json>' | --done"
fi
command -v jq >/dev/null 2>&1 || die "jq is required"
if [ "$DONE" -eq 0 ]; then
OUTCOME="$1"
JSON="$2"

printf '%s' "$JSON" | jq -e 'type == "object"' >/dev/null 2>&1 || die "the outcome JSON doesn't parse as an object — nothing sent"
NAME="$(printf '%s' "$JSON" | jq -r '.outcome // empty')"
[ "$NAME" = "$OUTCOME" ] || die "the JSON's \"outcome\" ($NAME) isn't $OUTCOME — nothing sent"
fi
# A review verdict settles every earlier round's thread from the rounds file.
ROUNDS_FILE="${REVIEW_ROUNDS_FILE:-/tmp/review-rounds.json}"
case "$OUTCOME" in
  review_passed|review_findings)
    [ -f "$ROUNDS_FILE" ] || die "a review verdict needs review-loop's earlier-rounds script run first ($ROUNDS_FILE is missing) — nothing sent"
    problem="$(jq -rn --slurpfile f "$ROUNDS_FILE" --argjson o "$JSON" '
      ($f[0]) as $r | ($o.rounds // null) as $g
      | ["fixed", "answered", "answered (note)", "answered (settled)", "still open"] as $ok
      | if ($g | type) != "object" then "the JSON has no \"rounds\" object"
        elif ($r.pr | type) != "number" or ($r.head | type) != "string" or $r.head == "" then "the rounds file has no pr or head (re-run earlier-rounds)"
        elif $g.head != $r.head then "rounds.head is \($g.head | tojson), the rounds file is for head \($r.head | tojson) (re-run earlier-rounds on the head you reviewed)"
        elif $g.base != $r.base then "rounds.base is \($g.base | tojson), the rounds file says \($r.base | tojson)"
        elif ($g.settled | type) != "object" then "rounds.settled is not an object of thread id -> status"
        elif ($g.settled | keys | sort) != (($r.threads | map(.id | tostring)) + ($r.unthreaded // []) | sort) then
          "rounds.settled must have exactly the rounds file'"'"'s threads and unthreaded findings: \(($r.threads | map(.id | tostring)) + ($r.unthreaded // []) | sort | join(", ") | if . == "" then "none" else . end)"
        elif ([$g.settled[] | select(. as $s | $ok | index($s) | not)] | length) > 0 then "a status in rounds.settled is not one of: \($ok | join(", "))"
        elif $o.outcome == "review_passed" and ([$g.settled[] | select(. == "still open")] | length) > 0 then "a review_passed can'"'"'t leave an earlier finding still open"
        else empty end' 2>&1)" || die "couldn't read the rounds file $ROUNDS_FILE: $problem — nothing sent"
    [ -z "$problem" ] || die "$problem — nothing sent"
    ;;
esac

# escape backticks so a ```-bearing field cannot end the json fence early
JSON="$(printf '%s' "$JSON" | jq -c . | sed 's/`/\\u0060/g')"

# --- Which run is this? ------------------------------------------------------
# The fire text is the session's first prompt. Look for it in order: an
# explicit transcript, the last run the hooks recorded (recent), then the
# newest session transcripts.
# A specialist agent's fire names the agent after the route (`route=agent agent=<id> repo=…`); the agent is dropped from the line, which keys the run.
# Its raise run has no number: the agent stays, and the run is `agent <owner> <repo> 0 <id>`, as signal-lib.sh prints it.
LINE_RE='route=[a-z-]+( agent=[a-z0-9-]+)? repo=[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+ number=[0-9]+|route=agent agent=[a-z0-9-]+ repo=[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+'
CTX=""
SOURCE=""
parse_line() {
  local line="$1"
  if [ "${line#* number=}" = "$line" ]; then
    printf '%s\n' "$line" | sed -E 's/^route=(agent) agent=([a-z0-9-]+) repo=([^/]+)\/([^ ]+)$/\1 \3 \4 0 \2/'
    return
  fi
  printf '%s %s %s %s\n' \
    "$(printf '%s' "$line" | sed -E 's/route=([a-z-]+) .*/\1/')" \
    "$(printf '%s' "$line" | sed -E 's/.* repo=([^/]+)\/.*/\1/')" \
    "$(printf '%s' "$line" | sed -E 's/.* repo=[^/]+\/([^ ]+) .*/\1/')" \
    "$(printf '%s' "$line" | sed -E 's/.* number=([0-9]+).*/\1/')"
}
# first_prompt_line <transcript>: the run line from the session's first user entry only.
first_prompt_line() {
  jq -c 'select(.type == "user")' "$1" 2>/dev/null | head -n1 | grep -o -m1 -E "$LINE_RE" | head -n1 | sed -E '/ number=/s/ agent=[a-z0-9-]+//'
}
if [ -n "${AGENT_OUTCOMES_TRANSCRIPT:-}" ] && [ -f "$AGENT_OUTCOMES_TRANSCRIPT" ]; then
  line="$(first_prompt_line "$AGENT_OUTCOMES_TRANSCRIPT")"
  [ -n "$line" ] && { CTX="$(parse_line "$line")"; SOURCE="transcript"; }
fi
if [ -z "$CTX" ] && [ -f "$STATE/last-run" ] && [ -n "$(find "$STATE/last-run" -mmin -360 2>/dev/null)" ]; then
  CTX="$(cat "$STATE/last-run")"; SOURCE="the last run this container saw"
fi
if [ -z "$CTX" ]; then
  # Hooks not registered, or no tool call has run one yet: scan the newest transcripts.
  # shellcheck disable=SC2012
  for t in $(ls -t "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/*.jsonl 2>/dev/null | head -n 5); do
    [ -n "$(find "$t" -mmin -360 2>/dev/null)" ] || continue
    line="$(first_prompt_line "$t")"
    [ -n "$line" ] && { CTX="$(parse_line "$line")"; SOURCE="a recent session transcript"; break; }
  done
fi
# check_worklog <routine>: refuse (exit 1) when this run's fire text has a log_token and the
# write record has no build entry. The token is read from the first prompt of the explicit
# transcript, else of the newest transcript whose run line is this run's.
PRETOKEN_USED=""
HAS_TOKEN=""
# find_token <run line>: prints this run's log_token, or nothing: WORK_LOG_TOKEN, else the first prompt
# of the explicit transcript, else of the newest transcript whose run line is this one.
find_token() {
  local tok="${WORK_LOG_TOKEN:-}" t
  if [ -z "$tok" ] && [ -n "${AGENT_OUTCOMES_TRANSCRIPT:-}" ] && [ -f "$AGENT_OUTCOMES_TRANSCRIPT" ]; then
    tok="$(jq -c 'select(.type == "user")' "$AGENT_OUTCOMES_TRANSCRIPT" 2>/dev/null | head -n1 | grep -o -m1 -E 'log_token=[A-Za-z0-9_.-]+' | head -n1 | sed 's/^log_token=//')"
  elif [ -z "$tok" ]; then
    # shellcheck disable=SC2012
    for t in $(ls -t "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/*.jsonl 2>/dev/null | head -n 5); do
      [ -n "$(find "$t" -mmin -360 2>/dev/null)" ] || continue
      [ "$(first_prompt_line "$t")" = "$1" ] || continue
      tok="$(jq -c 'select(.type == "user")' "$t" 2>/dev/null | head -n1 | grep -o -m1 -E 'log_token=[A-Za-z0-9_.-]+' | head -n1 | sed 's/^log_token=//')"
      break
    done
  fi
  printf '%s' "$tok"
}
check_worklog() {
  local tok key f
  tok="$(find_token "route=$ROUTINE_CTX repo=$OWNER_CTX/$REPO_CTX number=$ISSUE_CTX")"
  [ -n "$tok" ] || return 0
  HAS_TOKEN=1
  key="$( { printf '%s' "$tok" | sha256sum 2>/dev/null || printf '%s' "$tok" | shasum -a 256 2>/dev/null || printf '%s' "$tok" | cksum; } | cut -c1-32 | tr -c 'A-Za-z0-9\n' '_')"
  f="$STATE/worklog-$key"
  if [ -f "$f" ] && grep -q -E '^(ok|failed) build' "$f"; then return 0; fi
  # log-entry.sh could not find the token so it had no run key: it wrote the failure to a file
  # keyed by this run's line. Accept a recent one, so the run can still report; another run's
  # failure is under another key and doesn't count.
  key="$( { printf '%s' "route=$ROUTINE_CTX repo=$OWNER_CTX/$REPO_CTX number=$ISSUE_CTX" | sha256sum 2>/dev/null || printf '%s' "route=$ROUTINE_CTX repo=$OWNER_CTX/$REPO_CTX number=$ISSUE_CTX" | shasum -a 256 2>/dev/null || printf '%s' "route=$ROUTINE_CTX repo=$OWNER_CTX/$REPO_CTX number=$ISSUE_CTX" | cksum; } | cut -c1-32 | tr -c 'A-Za-z0-9\n' '_')"
  f="$STATE/worklog-pretoken-$key"
  if [ -f "$f" ] && [ -n "$(find "$f" -mmin -360 2>/dev/null)" ] && grep -q -E '^failed build' "$f"; then
    # one-shot: removed only once the outcome is accepted (see PRETOKEN_USED below), so a
    # later refusal (e.g. a rounds-file mismatch) doesn't use up the record
    PRETOKEN_USED="$f"
    return 0
  fi
  die "this run has a log_token but no build entry in the work log — nothing sent. Write it with the work-log skill (log-entry.sh add build). A write that fails (Worker unreachable or refusing, or the token not found in a transcript that names this run) is recorded, and then you can report again, quoting the 'not logged:' line in your summary (a run with no readable transcript can't be recorded: pass --token or set WORK_LOG_TRANSCRIPT when you write the entry); a validation error (empty body, bad category) is not recorded, fix it and write again"
}

# check_jev: refuse (exit 1) when the jev-check result for this PR is missing (see the header).
JEV_DIR="${JEV_CHECK_RESULTS:-/tmp}"
check_jev() {
  local want f cmd
  if [ "$OUTCOME" = "build_succeeded" ]; then want="$(printf '%s' "$JSON" | jq -r '.pr // empty')"; else want="$ISSUE_CTX"; fi
  for cmd in requirements settle; do
    if [ "$cmd" = "settle" ]; then
      [ "$OUTCOME" != "build_succeeded" ] && [ "$(jq -r '.round // empty' "$ROUNDS_FILE" 2>/dev/null)" = "later" ] || continue
    fi
    f="$JEV_DIR/jev-check-$cmd.json"
    [ -f "$f" ] && [ -n "$want" ] && [ "$(jq -r '.pr // empty' "$f" 2>/dev/null)" = "$want" ] \
      || die "this run has no jev-check $cmd result for PR #$want ($f) — nothing sent. Run the jev-check skill's $cmd command first; it never blocks (an off or skipped line counts), but it can't be left out"
  done
}

if [ -n "$CTX" ]; then
  read -r ROUTINE_CTX OWNER_CTX REPO_CTX ISSUE_CTX _ <<<"$CTX"
  case "$OUTCOME" in
    build_succeeded|review_passed|review_findings) check_worklog; [ -z "$HAS_TOKEN" ] || check_jev ;;
    done) [ "$ROUTINE_CTX" = "rework-loop" ] && check_worklog ;;
  esac
fi
if [ "$DONE" -eq 1 ]; then
  [ -z "$PRETOKEN_USED" ] || rm -f "$PRETOKEN_USED"
  [ -n "$CTX" ] || { echo "post-outcome.sh: no run context found; nothing recorded" >&2; exit 0; }
  mkdir -p "$STATE" 2>/dev/null || true
  printf '%s' "$CTX" >"$STATE/last-run" 2>/dev/null || true
  touch "$STATE/reported-$(printf '%s' "$CTX" | tr -c 'A-Za-z0-9_-' '_')" 2>/dev/null
  log "run finished with no outcome: $CTX"
  exit 0
fi
if [ -z "$CTX" ]; then
  case "$OUTCOME" in
    # Only a raise run reports these, and there is no comment to fall back on.
    agent_issue_proposed|agent_noop) die "no run context (route=agent agent=… repo=…) found in this session — nothing sent. Set AGENT_OUTCOMES_TRANSCRIPT to this session's transcript and report again" ;;
  esac
  # Nothing to send the Worker, but the comment still carries the outcome.
  echo "post-outcome.sh: no run context (route=… repo=… number=…) found in this session; nothing sent, post the comment below" >&2
  log "no run context — outcome $OUTCOME printed, not sent"
  # The catalog's outcome names say which routine reports them.
  case "$OUTCOME" in
    # Before build_*: build-triage's outcomes share issue-build-loop's prefix.
    build_triage_*) ROUTINE=build-triage ;;
    build_*) ROUTINE=issue-build-loop ;;
    release_blocked|release_approved) ROUTINE=auto-release-loop ;;
    release_published) ROUTINE=release-publish ;;
    review_*) ROUTINE=review-loop ;;
    rework_*) ROUTINE=rework-loop ;;
    # Before merge_*: merge-triage's outcomes share merge-flow's prefix.
    merge_triage_*) ROUTINE=merge-triage ;;
    merge_*) ROUTINE=merge-flow ;;
    discussion_*) ROUTINE=issue-discuss-loop ;;
    # A specialist agent's routine is agent-<id>, the id from the outcome's `agent` field.
    agent_*) agent="$(printf '%s' "$JSON" | jq -r '.agent // empty')"; [[ $agent =~ ^[a-z][a-z0-9]*(-[a-z0-9]+)*$ ]] || die "$OUTCOME needs an agent field that is a kebab-case id — nothing sent"; ROUTINE="agent-$agent" ;;
    *) die "no run context found and $OUTCOME isn't in the catalog — nothing sent" ;;
  esac
  # shellcheck disable=SC2016 # the backticks are a literal markdown fence
  printf '<!-- agent-outcome:%s -->\n```json\n%s\n```\n' "$ROUTINE" "$JSON"
  exit 0
fi

ROUTINE="$(printf '%s' "$CTX" | awk '{print $1}')"
OWNER="$(printf '%s' "$CTX" | awk '{print $2}')"
REPO="$(printf '%s' "$CTX" | awk '{print $3}')"
ISSUE="$(printf '%s' "$CTX" | awk '{print $4}')"
AGENT="$(printf '%s' "$CTX" | awk '{print $5}')" # a run with no number (ISSUE is 0): whose it is
# A raise run's outcome carries its agent: fill it in from the fire text when the JSON has none,
# and refuse one that names another agent (the Worker would refuse it anyway, with the run lost).
if [ -n "$AGENT" ]; then
  case "$OUTCOME" in
    agent_issue_proposed|agent_noop)
      said="$(printf '%s' "$JSON" | jq -r '.agent // empty')"
      if [ -z "$said" ]; then
        JSON="$(printf '%s' "$JSON" | jq -c --arg a "$AGENT" '. + {agent:$a}')"
      elif [ "$said" != "$AGENT" ]; then
        die "the JSON's \"agent\" ($said) isn't this run's agent ($AGENT, from the fire text) — nothing sent"
      fi
      ;;
  esac
fi
case "$OUTCOME" in
  review_passed|review_findings)
    # Refuse on a context the session itself vouches for: its explicit transcript, or the run
    # the hooks recorded from its first prompt (a routine container runs one job, and nothing
    # sets AGENT_OUTCOMES_TRANSCRIPT, so that is the live path, #598). Only a scan of the newest
    # transcripts (possibly another run's) just warns, so the body still prints to post.
    file_pr="$(jq -r '.pr' "$ROUNDS_FILE")"
    if [ "$file_pr" != "$ISSUE" ]; then
      case "$SOURCE" in transcript|"the last run this container saw") die "the rounds file $ROUNDS_FILE is for PR #$file_pr, this run is #$ISSUE (from ${SOURCE}) — nothing sent" ;; esac
      echo "post-outcome.sh: WARN: the rounds file is for PR #$file_pr, but the run context (from ${SOURCE}) says #$ISSUE; dropping rounds from the body" >&2
      JSON="$(printf '%s' "$JSON" | jq -c 'del(.rounds)')"
    fi
    ;;
esac
# accepted past the last refusal: the one-shot pre-token record is spent
[ -z "$PRETOKEN_USED" ] || rm -f "$PRETOKEN_USED"
echo "post-outcome.sh: reporting for $ROUTINE $OWNER/$REPO#$ISSUE (from ${SOURCE})" >&2
mkdir -p "$STATE" 2>/dev/null || true
printf '%s' "$CTX" >"$STATE/last-run" 2>/dev/null || true

BEARER="${AGENT_OUTCOMES_TOKEN:-}"
if [ -n "$AGENT" ]; then
  # A raise run: its own token, and no comment to fall back on.
  BEARER="$(find_token "route=agent agent=$AGENT repo=$OWNER/$REPO")"
  [ -n "$BEARER" ] || die "no log_token found in this run's first prompt, and the Worker takes an agent's outcome only with it — nothing sent. Set AGENT_OUTCOMES_TRANSCRIPT to this session's transcript and report again"
  [ -n "${AGENT_OUTCOMES_ENDPOINT:-}" ] || die "AGENT_OUTCOMES_ENDPOINT is unset — nothing sent"
  command -v curl >/dev/null 2>&1 || die "curl is required to report a raise — nothing sent"
fi

# --- The authoritative POST ----------------------------------------------------
sent=0
if [ -n "${AGENT_OUTCOMES_ENDPOINT:-}" ] && command -v curl >/dev/null 2>&1; then
  BODY="$(jq -cn --arg owner "$OWNER" --arg repo "$REPO" --arg routine "$ROUTINE" \
    --arg agent "$AGENT" --argjson issue "$ISSUE" --argjson outcome "$JSON" \
    '{owner:$owner, repo:$repo, signal:{kind:"outcome", routine:$routine, issue:$issue, outcome:$outcome}} + (if $agent == "" then {} else {agent:$agent} end)')"
  auth=()
  [ -n "$BEARER" ] && auth=(-H "Authorization: Bearer ${BEARER}")
  # The Worker answers 200 for a refused outcome too (a bad field, no pending
  # fire), so only an applied or deduped answer counts as sent.
  refused=""
  for attempt in 1 2; do
    if resp="$(curl -fsS -m 10 -X POST -H 'Content-Type: application/json' ${auth[@]+"${auth[@]}"} \
         -d "$BODY" "$AGENT_OUTCOMES_ENDPOINT" 2>>"$LOG")"; then
      log "answer: $resp"
      if printf '%s' "$resp" | jq -e '.outcome == "deduped" or (.outcome == "outcome_reported" and .result.outcome == "applied")' >/dev/null 2>&1; then
        sent=1
      else
        refused="$(printf '%s' "$resp" | jq -r '(.result.outcome // .outcome // "unknown") + (if .reason then ": " + .reason else "" end)' 2>/dev/null)"
        # A raise run whose first attempt got no answer: the Worker may have applied it, and a run that is over takes no second report.
        [ -n "$AGENT" ] && [ "$attempt" -eq 2 ] && [ "$refused" = "no_pending_fire" ] && { sent=1; refused=""; log "the run is over: the first attempt got through"; }
      fi
      break
    fi
    [ "$attempt" -eq 1 ] && sleep 1
  done
  if [ "$sent" -eq 1 ]; then
    log "sent outcome $OUTCOME ($ROUTINE #$ISSUE)"
  elif [ -n "$refused" ]; then
    log "Worker refused outcome $OUTCOME ($ROUTINE #$ISSUE): $refused"
    [ -z "$AGENT" ] || die "the Worker refused this outcome ($refused) — nothing recorded; post nothing"
    echo "post-outcome.sh: the Worker refused this outcome ($refused); post the comment below anyway" >&2
  elif [ -n "$AGENT" ]; then
    log "POST outcome $OUTCOME to $AGENT_OUTCOMES_ENDPOINT failed twice"
    die "could not reach the Worker, or it answered an error (see $LOG) — nothing recorded. Report again in a minute; post nothing"
  else
    log "POST outcome $OUTCOME to $AGENT_OUTCOMES_ENDPOINT failed twice — the comment still carries it"
    echo "post-outcome.sh: could not reach the Worker; post the comment below" >&2
  fi
else
  log "AGENT_OUTCOMES_ENDPOINT not set (or no curl) — outcome $OUTCOME printed, not sent"
  echo "post-outcome.sh: AGENT_OUTCOMES_ENDPOINT unset or curl missing; nothing sent, post the comment below" >&2
fi

# Only a sent outcome stops the SessionEnd hook sending "ended": if the
# POST failed, the run is reported only if the session posts the comment below.
[ "$sent" -eq 1 ] && touch "$STATE/reported-$(printf '%s' "$CTX" | tr -c 'A-Za-z0-9_-' '_')" 2>/dev/null
true
[ -z "$AGENT" ] || { echo "post-outcome.sh: reported; a raise run posts nothing on GitHub" >&2; exit 0; }

# --- The comment body ------------------------------------------------------------
# shellcheck disable=SC2016 # the backticks are a literal markdown fence
printf '<!-- agent-outcome:%s -->\n```json\n%s\n```\n' "$ROUTINE" "$JSON"
