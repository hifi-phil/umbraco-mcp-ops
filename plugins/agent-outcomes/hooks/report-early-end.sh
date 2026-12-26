#!/usr/bin/env bash
#
# Notification and SessionEnd hook: tells the agent-orchestration Worker
# a loop's session has stopped short, by its own signal to POST /routine-signal.
# The only signal a dead session sends: without it the Worker finds out when
# the watchdog expires, up to an hour later.
#
# - Notification, for a permission prompt (matcher: permission_prompt): the
#   session is waiting on an answer nobody will give.
#   {kind:"blocked", detail:"<tool>[: <the command's first words, redacted>]"}
# - SessionEnd: the session ended. (Not Stop: that fires whenever the main thread ends a turn,
#   e.g. to wait on a background subagent, with the run still going.)
#   {kind:"ended", detail:"<reason>"}
#   Only if this run delivered no outcome (post-outcome.sh leaves a state
#   file when its POST went out), and once per run.
# - Stop, the main thread ending a turn: a routine's session mostly idles instead
#   of ending, so SessionEnd rarely comes (#579). With nothing in flight
#   (`background_tasks` empty, no recent Agent call in the
#   transcript still running: no result, or launched in the background with no finished notification) and no outcome delivered, it blocks the stop once
#   per run, asking the agent to report one. Sends nothing; prints the decision.
#
# Which run this is comes from the session's own first prompt (signal-lib.sh,
# no fallback to another session's run); a session the Worker didn't fire sends nothing. The detail is quoted on GitHub,
# so it never carries more than the tool's name and a command's first words: at most 5,
# plain words only, cut at 80 characters, ending before the first flag (a word starting with `-`, which
# is where a plain-word credential like `-p hunter2` begins) and at the first word with `=`, `:`, `@`, a
# quote or any other odd character. With several calls to the tool in one assistant message (its blocks are separate transcript lines sharing message.id), the tool's name alone.
#
# Env: AGENT_OUTCOMES_ENDPOINT / _TOKEN / _STATE / _LOG, as report-completion.sh.
set -uo pipefail

STATE="${AGENT_OUTCOMES_STATE:-${HOME}/.cache/agent-outcomes}"
LOG="${AGENT_OUTCOMES_LOG:-${STATE}/capture.log}"
log() {
  mkdir -p "$(dirname "$LOG")" 2>/dev/null || true
  printf '%s %s\n' "$(date -u +%FT%TZ 2>/dev/null || echo now)" "$*" >>"$LOG" 2>/dev/null || true
}

command -v jq >/dev/null 2>&1 || { log "missing jq — skipping"; exit 0; }

EVENT="$(cat)"
# shellcheck disable=SC1091 # sourced at run time from this hook's own directory
. "$(dirname "${BASH_SOURCE[0]}")/signal-lib.sh" || { log "signal-lib.sh missing — skipping"; exit 0; }

# The run is looked up first, endpoint or not: post-outcome.sh reads the cache this writes.
# Strict: blocked and ended change the run's state, so no last-run fallback.
CTX="$(run_context strict)"
[ -n "$CTX" ] || exit 0
[ -n "${AGENT_OUTCOMES_ENDPOINT:-}" ] || exit 0
ROUTINE="$(printf '%s' "$CTX" | awk '{print $1}')"
ISSUE="$(printf '%s' "$CTX" | awk '{print $4}')"
KEY="$(run_key "$CTX")"
mkdir -p "$STATE" 2>/dev/null || true

# one_line <max>: stdin squeezed to one line, cut to <max> characters.
one_line() { tr -s '[:space:]' ' ' | cut -c "1-$1" | sed -E 's/^ +| +$//g'; }

case "$(printf '%s' "$EVENT" | jq -r '.hook_event_name // empty' 2>/dev/null)" in
  Notification)
    # A permission prompt reads "Claude needs your permission to use <tool>";
    # the tool and a command's first plain words are all that goes out.
    NTYPE="$(printf '%s' "$EVENT" | jq -r '.notification_type // empty' 2>/dev/null)"
    MSG="$(printf '%s' "$EVENT" | jq -r '.message // empty' 2>/dev/null)"
    case "$NTYPE" in
      permission_prompt) ;;
      "") grep -qi 'permission' <<< "$MSG" || exit 0 ;;
      *) exit 0 ;;
    esac
    TOOL="$(printf '%s' "$EVENT" | jq -r '.tool_name // empty' 2>/dev/null)"
    if [ -z "$TOOL" ]; then
      TOOL="$(printf '%s' "$MSG" | sed -nE 's/.*permission to (use|run) ([^ ]+).*/\2/p' | head -n1)"
    fi
    # The Notification event usually has no tool_input: the command is then the pending tool_use in
    # the transcript. Claude Code writes each content block of a message as its own line, all sharing message.id, so
    # the calls of the last message are gathered across lines. With more than one such call in that
    # message we can't tell which one is prompting, so no command is sent.
    RAW="$(printf '%s' "$EVENT" | jq -r '(.tool_input // {}) | (.command // empty) | select(type == "string")' 2>/dev/null)"
    TP="$(printf '%s' "$EVENT" | jq -r '.transcript_path // empty' 2>/dev/null)"
    if [ -z "$RAW" ] && [ -n "$TOOL" ] && [ -n "$TP" ] && [ -f "$TP" ]; then
      RAW="$(jq -rs --arg tool "$TOOL" '
        [.[] | select(.type == "assistant")] as $a
        | ($a | last // {} | .message.id? // null) as $id
        | (if $id == null then ($a | last // {} | [.]) else [$a[] | select(.message.id? == $id)] end)
        | [.[] | (.message.content? // []) | arrays | .[] | select(.type == "tool_use" and .name == $tool)]
        | select(length == 1) | .[0] | .input.command? // empty | select(type == "string")' "$TP" 2>/dev/null)"
    fi
    # Redacted: the first word, then up to 4 more, each only letters, digits and `._+/-` (up to 20, the first up to 32, so a 40-character key never passes);
    # the list stops before the first word starting with `-` (a flag may take a secret as its next word) and at the first word with anything else (an inline VAR=secret, a URL, a quote, `@`, a
    # glued operator). A non-string command is dropped. Cut at 80 characters.
    CMD=""
    N=0
    set -f
    for W in $(printf '%s' "$RAW" | one_line 200); do
      # A command or subcommand name is short: 32 for the first word, 20 after it (an AWS-style 40-character key stays out).
      printf '%s' "$W" | grep -qE "^[A-Za-z0-9._+/-]{1,$([ "$N" -eq 0 ] && echo 32 || echo 20)}$" || break
      case "$W" in -*) break ;; esac
      CMD="${CMD:+$CMD }$W"
      N=$((N+1))
      [ "$N" -ge 5 ] && break
    done
    set +f
    CMD="$(printf '%s' "$CMD" | cut -c 1-80)"
    DETAIL="${TOOL:-a tool}${CMD:+: $CMD}"
    SIGNAL="$(jq -cn --arg routine "$ROUTINE" --argjson issue "$ISSUE" --arg detail "$DETAIL" \
      '{kind:"blocked", routine:$routine, issue:$issue, detail:$detail}')"
    send "$SIGNAL" "blocked ($TOOL)" "$CTX"
    ;;
  SessionEnd)
    [ -f "$STATE/reported-$KEY" ] && exit 0
    [ -f "$STATE/ended-$KEY" ] && exit 0
    REASON="$(printf '%s' "$EVENT" | jq -r '.reason // empty' 2>/dev/null | one_line 80)"
    DETAIL="the session ended${REASON:+ ($REASON)} without reporting an outcome"
    SIGNAL="$(jq -cn --arg routine "$ROUTINE" --argjson issue "$ISSUE" --arg detail "$DETAIL" \
      '{kind:"ended", routine:$routine, issue:$issue, detail:$detail}')"
    # The once-per-run marker only once it went out: a failed send leaves a later attempt free to retry.
    send "$SIGNAL" "ended" "$CTX" && { : >"$STATE/ended-$KEY" 2>/dev/null || true; }
    ;;
  Stop)
    # Not when continuing because of a Stop hook already, nor while a background
    # subagent or task is still running (the run isn't over), nor once reported.
    [ "$(printf '%s' "$EVENT" | jq -r '.stop_hook_active // false' 2>/dev/null)" = "true" ] && exit 0
    [ "$(printf '%s' "$EVENT" | jq -r '(.background_tasks // []) | length' 2>/dev/null)" = "0" ] || exit 0
    [ -f "$STATE/reported-$KEY" ] && exit 0
    [ -f "$STATE/nudged-$KEY" ] && exit 0
    # `background_tasks` doesn't always list running forks (#599): also stay quiet while the
    # transcript has a running Agent/Task call (no result yet, or launched in the background and not yet
    # reported finished).
    TP="$(printf '%s' "$EVENT" | jq -r '.transcript_path // empty' 2>/dev/null)"
    if [ -n "$TP" ] && [ -f "$TP" ]; then
      # A call older than PENDING_MAX_AGE seconds (default 30 min) no longer counts as running: it was
      # interrupted or its result went elsewhere, and exempting it forever would hide a stalled run.
      # A background call gets a "launched" tool_result at once (with the agent id); it runs until a
      # task-notification with a terminal status names it: by <tool-use-id> (the call's own id, in a
      # queue-operation or user entry) or a system entry's tool_use_id; <task-id> equal to the launched
      # agent id is only a fallback. A foreground call runs until it has any result.
      PENDING="$(jq -rs --argjson max "${AGENT_OUTCOMES_PENDING_MAX_AGE:-1800}" '
        def txt: if type == "string" then . elif type == "array" then map(if type == "object" then (.text? // "") else tostring end) | join("\n") else "" end;
        def terminal: . == "completed" or . == "failed" or . == "killed" or . == "stopped";
        [.[] | (.timestamp // null) as $ts | (.message.content? // []) | arrays | .[] | . + {ts: $ts}] as $b
        | ([$b[] | select(.type == "tool_result") | {id: .tool_use_id, t: (.content | txt)}]) as $res
        | ($res | map(select(.t | test("^Async agent launched")) | {key: .id, value: ((.t | capture("(?:agentId|agent_id|task_id)[:= ]+(?<a>[A-Za-z0-9_-]+)") | .a) // "")}) | from_entries) as $launched
        | ([.[] | ((.message.content? // []) | if type == "string" then . else txt end), (.content? // "" | txt)
              | select(type == "string" and test("<task-notification>"))
              | scan("<task-notification>[\\s\\S]*?</task-notification>")
              | select(test("<status>(completed|failed|killed|stopped)</status>"))]) as $notes
        | ([.[] | select(.subtype? == "task_notification" and (.status? // "" | terminal)) | .tool_use_id // empty]
            + [$notes[] | capture("<tool-use-id>(?<i>[^<]+)</tool-use-id>")? | .i]) as $doneByUse
        | ([$notes[] | capture("<task-id>(?<i>[^<]+)</task-id>")? | .i]) as $doneByTask
        | ([$res[].id]) as $answered
        | [$b[] | select(.type == "tool_use" and (.name == "Agent" or .name == "Task"))
            | select(.id as $i
                | (($answered | index($i)) == null)
                  or ($launched | has($i) and (($doneByUse | index($i)) == null)
                      and ((($launched[$i]) == "") or (($doneByTask | index($launched[$i])) == null))))
            | select(.ts == null or ((now - (.ts | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601)) < $max))] | length' "$TP" 2>&1)"
      case "$PENDING" in ''|*[!0-9]*) log "pending-call check failed for $CTX: $(printf '%s' "$PENDING" | head -c 200)"; PENDING=0 ;; esac
      if [ -n "$PENDING" ] && [ "$PENDING" != "0" ]; then
        log "stop allowed: $PENDING agent call(s) without a result or a finished notification for $CTX"
        exit 0
      fi
    fi
    : >"$STATE/nudged-$KEY" 2>/dev/null || true
    log "nudged: no outcome yet for $CTX"
    jq -cn --arg routine "$ROUTINE" '{decision:"block", reason:("This " + $routine + " run has not reported an outcome, so the orchestrator waits for its watchdog to run out before a person sees it. If the work is finished, or you are giving up, report the outcome your skill names through the agent-outcomes script now (say why in its reason), then stop. If your skill says this stop reports no outcome, stop again.")}'
    ;;
  *) log "unhandled hook event: $(printf '%s' "$EVENT" | head -c 200)" ;;
esac
exit 0
