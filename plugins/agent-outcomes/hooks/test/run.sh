#!/usr/bin/env bash
#
# Deterministic tests for the agent-outcomes hooks (report-completion.sh,
# report-early-end.sh) and skills/agent-outcomes/scripts/post-outcome.sh.
# Hermetic: no network unless AGENT_OUTCOMES_ENDPOINT is set by the test
# itself (against a local stub server), no `claude`. Requires jq + bash.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "$HERE/../.." && pwd)"           # .../plugins/agent-outcomes
SCRIPT="$PLUGIN_ROOT/hooks/report-completion.sh"
EARLY_END="$PLUGIN_ROOT/hooks/report-early-end.sh"
POST_OUTCOME="$PLUGIN_ROOT/skills/agent-outcomes/scripts/post-outcome.sh"
WORK_LOG_ENTRY="$PLUGIN_ROOT/skills/work-log/scripts/log-entry.sh"

command -v jq >/dev/null 2>&1 || { echo "FATAL: jq required"; exit 2; }
for f in "$SCRIPT" "$EARLY_END" "$POST_OUTCOME"; do [ -f "$f" ] || { echo "FATAL: $f not found"; exit 2; }; done

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
pass=0 fail=0

# bash_event <comment-body>: a PostToolUse event as it'd look for the local
# Bash-tool + gh-CLI path (github-ops's "local" side of its dual path).
bash_event() {
  jq -n --arg body "$1" '{
    hook_event_name: "PostToolUse",
    session_id: "test",
    tool_name: "Bash",
    tool_input: {command: ("gh issue comment 412 --body " + ($body | @sh))}
  }'
}

# mcp_event <comment-body>: the same artifact posted via the cloud path's
# GitHub MCP tool — structured field, not a shell command string.
mcp_event() {
  jq -n --arg body "$1" '{
    hook_event_name: "PostToolUse",
    session_id: "test",
    tool_name: "mcp__github__add_issue_comment",
    tool_input: {body: $body}
  }'
}

SUCCEEDED_COMMENT='PR opened: https://github.com/x/y/pull/123

<!-- agent-outcome:issue-build-loop -->
```json
{"outcome":"build_succeeded","pr":123}
```'

# 1. An outcome artifact in a tool call is no longer sniffed: nothing is
#    logged as detected, and nothing is sent (an outcome goes through post-outcome.sh).
if printf '%s' "$(mcp_event "$SUCCEEDED_COMMENT")" | env AGENT_OUTCOMES_LOG="$WORK/sniff.log" bash "$SCRIPT" \
  && ! grep -q 'agent-outcome\|detected outcome' "$WORK/sniff.log" 2>/dev/null; then
  echo "PASS [no_marker_sniffing]"; pass=$((pass+1))
else
  echo "FAIL [no_marker_sniffing]"; fail=$((fail+1))
fi

# --- Signals to the Worker's /routine-signal, against a local stub server ---
# The server records each request as one JSON line: {auth, body}. It binds a
# free port (written to $WORK/port) and answers with $WORK/reply if present,
# else an applied outcome, as the Worker would.
if command -v python3 >/dev/null 2>&1; then
  SERVER_LOG="$WORK/server.log"
  python3 -c '
import http.server, json, os, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(length))
        with open(sys.argv[1], "a") as f:
            f.write(json.dumps({"auth": self.headers.get("Authorization"), "body": body}) + "\n")
        reply = os.path.join(os.path.dirname(sys.argv[1]), "reply")
        out = open(reply, "rb").read() if os.path.exists(reply) else json.dumps({"outcome": "outcome_reported", "result": {"outcome": "applied"}}).encode()
        self.send_response(200); self.end_headers(); self.wfile.write(out)
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
open(os.path.join(os.path.dirname(sys.argv[1]), "port"), "w").write(str(s.server_address[1]))
s.serve_forever()
' "$SERVER_LOG" &
  SERVER_PID=$!
  trap 'kill "$SERVER_PID" 2>/dev/null; rm -rf "$WORK"' EXIT
  for _ in $(seq 1 50); do [ -s "$WORK/port" ] && break; sleep 0.1; done
  PORT="$(cat "$WORK/port" 2>/dev/null)"
  # Fatal unless this run's own server answers (a probe lands in its own log).
  ready=0
  for _ in $(seq 1 20); do
    curl -fsS -m 1 -X POST -d '{"probe":true}' "http://127.0.0.1:${PORT:-1}/" >/dev/null 2>&1 && grep -q probe "$SERVER_LOG" 2>/dev/null && { ready=1; break; }
    sleep 0.1
  done
  [ "$ready" -eq 1 ] || { echo "FAIL [stub_server]: no server of this run's own on port ${PORT:-none}"; exit 1; }
  : >"$SERVER_LOG"

  # A routine's transcript: its first prompt is the Worker's fire text.
  TRANSCRIPT="$WORK/transcript.jsonl"
  jq -cn '{type:"user", message:{content:"loop-dispatch (cloud worker). A GitHub loop event was routed at the edge: route=issue-build-loop repo=hifi-phil/umbraco-mcp-ops number=412. Run the loop-dispatch skill…"}}' >"$TRANSCRIPT"
  NO_ROUTE="$WORK/plain.jsonl"
  jq -cn '{type:"user", message:{content:"help me refactor this"}}' >"$NO_ROUTE"

  # with_transcript <event-json> <transcript>: the event as the hook gets it.
  with_transcript() { printf '%s' "$1" | jq -c --arg t "$2" --arg s "${3:-sess-1}" '. + {transcript_path:$t, session_id:$s}'; }

  # signal <name> <event-json> <state-dir>: run the hook against the stub.
  signal() {
    printf '%s' "$2" | env AGENT_OUTCOMES_LOG="$WORK/$1.log" AGENT_OUTCOMES_STATE="$3" \
      AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:${PORT}/routine-signal" AGENT_OUTCOMES_TOKEN="tok" AGENT_OUTCOMES_HEARTBEAT_SECS="${HB:-60}" bash "$SCRIPT"
    sleep 0.3
  }
  # expect_last <name> <jq-filter over the last request, must be true>
  expect_last() {
    if [ -s "$SERVER_LOG" ] && tail -n1 "$SERVER_LOG" | jq -e "$2" >/dev/null 2>&1; then
      echo "PASS [$1]"; pass=$((pass+1))
    else
      echo "FAIL [$1]: last request didn't match $2"; tail -n1 "$SERVER_LOG" 2>/dev/null | sed 's/^/  /'; fail=$((fail+1))
    fi
  }
  # expect_requests <name> <count>
  expect_requests() {
    local n; n="$(wc -l <"$SERVER_LOG" | tr -d ' ')"
    if [ "$n" -eq "$2" ]; then echo "PASS [$1]"; pass=$((pass+1)); else echo "FAIL [$1]: $n requests, expected $2"; fail=$((fail+1)); fi
  }

  # 6. An outcome artifact in a tool call -> no signal at all from the heartbeat hook
  signal no_sniff "$(with_transcript "$(bash_event "$SUCCEEDED_COMMENT")" "$TRANSCRIPT")" "$WORK/s6"
  expect_last marker_is_only_a_heartbeat '.body.signal.kind == "process"'

  # 7. Any other call -> a heartbeat naming the step (tool + its own description)
  BASH_CALL="$(jq -n '{hook_event_name:"PostToolUse", tool_name:"Bash", tool_input:{command:"npm test", description:"Run the tests"}}')"
  signal heartbeat "$(with_transcript "$BASH_CALL" "$TRANSCRIPT")" "$WORK/s7"
  expect_last heartbeat_shape '.auth == "Bearer tok" and .body.owner == "hifi-phil"
    and .body.signal == {kind:"process", routine:"issue-build-loop", issue:412, step:"Bash: Run the tests"}'

  # 8. A second call inside the heartbeat gap -> no second request
  : >"$SERVER_LOG"
  signal heartbeat_again "$(with_transcript "$BASH_CALL" "$TRANSCRIPT")" "$WORK/s7"
  expect_requests heartbeat_rate_limited 0

  # 9. The step never carries a command (an expiry quotes it on GitHub)
  SECRET_CALL="$(jq -n '{hook_event_name:"PostToolUse", tool_name:"Bash", tool_input:{command:"curl -H \"Authorization: Bearer s3cret\" x"}}')"
  signal no_secret "$(with_transcript "$SECRET_CALL" "$TRANSCRIPT")" "$WORK/s9"
  expect_last step_without_command '.body.signal.step == "Bash" and (tostring | contains("s3cret") | not)'

  # 10. A skill call names the skill
  SKILL_CALL="$(jq -n '{hook_event_name:"PostToolUse", tool_name:"Skill", tool_input:{skill:"mcp-review"}}')"
  signal skill "$(with_transcript "$SKILL_CALL" "$TRANSCRIPT")" "$WORK/s10"
  expect_last skill_step '.body.signal.step == "Skill: mcp-review"'

  # 11. A session with no route line (an interactive one) -> nothing sent, either signal
  : >"$SERVER_LOG"
  signal no_route_beat "$(with_transcript "$BASH_CALL" "$NO_ROUTE")" "$WORK/s11"
  expect_requests no_route_nothing_sent 0

  # 12. A subagent's transcript without the line -> the container's last run
  signal subagent_parent "$(with_transcript "$SKILL_CALL" "$TRANSCRIPT" parent)" "$WORK/s12"
  : >"$SERVER_LOG"
  HB=0 signal subagent "$(with_transcript "$BASH_CALL" "$NO_ROUTE" child)" "$WORK/s12"
  expect_last subagent_uses_last_run '.body.signal.issue == 412 and .body.signal.kind == "process"'

  # --- The early-end hook ----------------------------------------------------
  stop_event() { jq -n '{hook_event_name:"Stop", session_id:"test"}'; }
  end_event() { jq -n --arg r "${1:-other}" '{hook_event_name:"SessionEnd", session_id:"test", reason:$r}'; }
  esignal() {
    printf '%s' "$2" | env AGENT_OUTCOMES_LOG="$WORK/$1.log" AGENT_OUTCOMES_STATE="$3" \
      AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:${PORT}/routine-signal" AGENT_OUTCOMES_TOKEN="tok" bash "$EARLY_END"
    sleep 0.3
  }

  # 13. A permission prompt -> blocked, naming the tool and the command's first word only
  : >"$SERVER_LOG"
  LONG_CMD="git reset --hard $(printf 'x%.0s' $(seq 1 200))"
  PROMPT="$(jq -n --arg c "$LONG_CMD" '{hook_event_name:"Notification", notification_type:"permission_prompt", message:"Claude needs your permission to use Bash", tool_name:"Bash", tool_input:{command:$c}}')"
  esignal blocked "$(with_transcript "$PROMPT" "$TRANSCRIPT" b1)" "$WORK/s13"
  expect_last permission_blocked '.auth == "Bearer tok" and .body.signal.kind == "blocked"
    and .body.signal.routine == "issue-build-loop" and .body.signal.issue == 412
    and .body.signal.detail == "Bash: git reset"'

  # 13b. A session with no route line -> an end sends nothing either
  : >"$SERVER_LOG"
  esignal no_route_end "$(with_transcript "$(end_event)" "$NO_ROUTE" n1)" "$WORK/s13b"
  expect_requests no_route_end_nothing 0

  # 13d. ...even when the container's last run is recent: another session's end
  #      (a nested `claude -p`) must not report the live run as ended or blocked.
  : >"$SERVER_LOG"
  mkdir -p "$WORK/s13d"; printf 'issue-build-loop hifi-phil umbraco-mcp-ops 412\n' >"$WORK/s13d/last-run"
  esignal no_route_end_lastrun "$(with_transcript "$(end_event)" "$NO_ROUTE" n2)" "$WORK/s13d"
  esignal no_route_block_lastrun "$(with_transcript "$PROMPT" "$NO_ROUTE" n3)" "$WORK/s13d"
  expect_requests no_route_lastrun_nothing 0

  # 13e. A nested session that only quotes the route line (in a tool result, say) isn't the run
  QUOTING="$WORK/quoting.jsonl"
  { jq -cn '{type:"user", message:{content:"analyse this transcript"}}'
    jq -cn '{type:"user", message:{content:[{type:"tool_result", content:"fire text: route=issue-build-loop repo=hifi-phil/umbraco-mcp-ops number=412"}]}}'; } >"$QUOTING"
  : >"$SERVER_LOG"
  esignal quoting_end "$(with_transcript "$(end_event)" "$QUOTING" q1)" "$WORK/s13e"
  esignal quoting_block "$(with_transcript "$PROMPT" "$QUOTING" q2)" "$WORK/s13e"
  expect_requests quoted_route_not_a_run 0

  # 13c. Arguments never go out: not a short credential (`-u user:pass`), nor any other argument
  : >"$SERVER_LOG"
  ARGS="$(jq -n '{hook_event_name:"Notification", notification_type:"permission_prompt", tool_name:"Bash", tool_input:{command:"curl -u admin:hunter2 --password hunter2 https://x.io/"}}')"
  esignal args "$(with_transcript "$ARGS" "$TRANSCRIPT" b3)" "$WORK/s13h"
  expect_last args_not_sent '.body.signal.detail == "Bash: curl"'
  # ...nor an inline VAR=secret standing as the first word
  : >"$SERVER_LOG"
  ENVW="$(jq -n '{hook_event_name:"Notification", notification_type:"permission_prompt", tool_name:"Bash", tool_input:{command:"TOKEN=hunter2 make deploy"}}')"
  esignal envword "$(with_transcript "$ENVW" "$TRANSCRIPT" b6)" "$WORK/s13i"
  expect_last env_word_dropped '.body.signal.detail == "Bash"'

  # ...nor a token as the first word, glued operators, or a non-string command
  for CASE in 'tok:ghp_0123456789abcdef0123456789abcdef0123 x' 'glue:cat<<<ghp_0123456789abcdef0123456789abcdef0123|gh auth login --with-token'; do
    : >"$SERVER_LOG"
    GLUED="$(jq -n --arg c "${CASE#*:}" '{hook_event_name:"Notification", notification_type:"permission_prompt", tool_name:"Bash", tool_input:{command:$c}}')"
    esignal "first_word_${CASE%%:*}" "$(with_transcript "$GLUED" "$TRANSCRIPT" "b7${CASE%%:*}")" "$WORK/s13${CASE%%:*}"
    expect_last "first_word_${CASE%%:*}_dropped" '.body.signal.detail == "Bash"'
  done
  : >"$SERVER_LOG"
  ARRC="$(jq -n '{hook_event_name:"Notification", notification_type:"permission_prompt", tool_name:"Bash", tool_input:{command:["hunter2;ls"]}}')"
  esignal arraycmd "$(with_transcript "$ARRC" "$TRANSCRIPT" b8)" "$WORK/s13arr"
  expect_last array_command_dropped '.body.signal.detail == "Bash"'
  : >"$SERVER_LOG"
  NUMC="$(jq -n '{hook_event_name:"Notification", notification_type:"permission_prompt", tool_name:"Bash", tool_input:{command:4242}}')"
  esignal numcmd "$(with_transcript "$NUMC" "$TRANSCRIPT" b9)" "$WORK/s13num"
  expect_last scalar_command_dropped '.body.signal.detail == "Bash"'
  # ...and a non-Bash tool's url / file_path stay out
  : >"$SERVER_LOG"
  WEBF="$(jq -n '{hook_event_name:"Notification", notification_type:"permission_prompt", tool_name:"WebFetch", tool_input:{url:"https://u:pw0rd@x.io/", file_path:"/home/u/secret.txt"}}')"
  esignal webfetch "$(with_transcript "$WEBF" "$TRANSCRIPT" b10)" "$WORK/s13web"
  expect_last non_bash_input_not_sent '.body.signal.detail == "WebFetch"'

  # 13f. The production Notification shape: no tool_name/tool_input, only message + notification_type
  : >"$SERVER_LOG"
  REAL_PROMPT="$(jq -n '{hook_event_name:"Notification", notification_type:"permission_prompt", message:"Claude needs your permission to use Bash"}')"
  esignal blocked_msg "$(with_transcript "$REAL_PROMPT" "$TRANSCRIPT" b4)" "$WORK/s13f"
  expect_last blocked_tool_from_message '.body.signal.kind == "blocked" and .body.signal.detail == "Bash"'
  # ...and with no notification_type, a message mentioning a permission still counts
  : >"$SERVER_LOG"
  NO_TYPE="$(jq -n '{hook_event_name:"Notification", message:"Claude needs your permission to use Edit"}')"
  esignal blocked_no_type "$(with_transcript "$NO_TYPE" "$TRANSCRIPT" b5)" "$WORK/s13g"
  expect_last blocked_without_type '.body.signal.kind == "blocked" and .body.signal.detail == "Edit"'

  # 13j. The production prompt has no tool_input: the command is the last assistant entry's tool_use
  #      in the transcript, redacted (first word, up to 4 more plain words, 80 characters).
  # tool_transcript <name> <input-json> [tool]: the route line, then an assistant entry with one tool_use.
  tool_transcript() {
    local f="$WORK/tt-$1.jsonl"
    cp "$TRANSCRIPT" "$f"
    jq -cn --argjson i "$2" --arg n "${3:-Bash}" \
      '{type:"assistant", message:{role:"assistant", content:[{type:"text", text:"Pushing."}, {type:"tool_use", id:"toolu_1", name:$n, input:$i}]}}' >>"$f"
    printf '%s' "$f"
  }
  blocked_from_transcript() { # <name> <command> <expected detail>
    : >"$SERVER_LOG"
    local tp ev
    tp="$(tool_transcript "$1" "$(jq -cn --arg c "$2" '{command:$c, description:"d"}')")"
    ev="$(jq -n '{hook_event_name:"Notification", notification_type:"permission_prompt", message:"Claude needs your permission to use Bash"}')"
    esignal "t_$1" "$(with_transcript "$ev" "$tp" "t$1")" "$WORK/s13t$1"
    expect_last "transcript_$1" ".body.signal.kind == \"blocked\" and .body.signal.detail == $(jq -n --arg w "$3" '$w')"
  }
  blocked_from_transcript safe 'git push --force-with-lease origin claude/zealous-x' 'Bash: git push'
  blocked_from_transcript five_words 'npm run build extra more words here' 'Bash: npm run build extra more'
  blocked_from_transcript var_stops 'git push origin FOO=bar main' 'Bash: git push origin'
  blocked_from_transcript url_stops 'curl -fsSL https://example.com/x.sh' 'Bash: curl'
  blocked_from_transcript quote_stops 'echo hello "secret word" tail' 'Bash: echo hello'
  blocked_from_transcript at_stops 'ssh user@host ls' 'Bash: ssh'
  blocked_from_transcript flag_secret_short 'mysql -u root -p hunter2' 'Bash: mysql'
  blocked_from_transcript flag_secret_long 'tool --password hunter2' 'Bash: tool'
  blocked_from_transcript bare_token_place2 'sshpass ssh AKIAIOSFODNN7EXAMPLEwJalrXUtnFEMIK7MDENG' 'Bash: sshpass ssh'
  blocked_from_transcript first_word_40 "$(printf 'b%.0s' $(seq 1 36)) x" 'Bash'
  blocked_from_transcript first_word_odd 'TOKEN=hunter2 make deploy' 'Bash'
  LONG4="$(printf 'a%.0s' $(seq 1 20))"
  blocked_from_transcript cut_80 "git $LONG4 $LONG4 $LONG4 $LONG4 y" "Bash: git $LONG4 $LONG4 $LONG4 ${LONG4:0:13}"
    # ...the last assistant entry only, and only a call to the prompting tool
  : >"$SERVER_LOG"
  MIXED="$WORK/tt-mixed.jsonl"; cp "$TRANSCRIPT" "$MIXED"
  jq -cn '{type:"assistant", message:{content:[{type:"tool_use", id:"a", name:"Bash", input:{command:"rm old"}}]}}' >>"$MIXED"
  jq -cn '{type:"assistant", message:{content:[{type:"tool_use", id:"b", name:"Edit", input:{file_path:"/x"}}]}}' >>"$MIXED"
  : >"$SERVER_LOG"
  TWO="$WORK/tt-two.jsonl"; cp "$TRANSCRIPT" "$TWO"
  jq -cn '{type:"assistant", message:{content:[{type:"tool_use", id:"a", name:"Bash", input:{command:"rm old"}}, {type:"tool_use", id:"b", name:"Bash", input:{command:"ls"}}]}}' >>"$TWO"
  esignal t_two "$(with_transcript "$REAL_PROMPT" "$TWO" ttwo)" "$WORK/s13ttwo"
  expect_last two_calls_tool_name_only '.body.signal.detail == "Bash"'
  # ...real transcripts write each content block of a message as its own line, sharing message.id:
  #    two Bash calls in one message -> tool name alone; one call (an earlier message's call is not counted) -> the command
  : >"$SERVER_LOG"
  PAR="$WORK/tt-par.jsonl"; cp "$TRANSCRIPT" "$PAR"
  jq -cn '{type:"assistant", message:{id:"msg_1", content:[{type:"tool_use", id:"a", name:"Bash", input:{command:"git status"}}]}}' >>"$PAR"
  jq -cn '{type:"assistant", message:{id:"msg_1", content:[{type:"tool_use", id:"b", name:"Bash", input:{command:"git push origin x"}}]}}' >>"$PAR"
  esignal t_par "$(with_transcript "$REAL_PROMPT" "$PAR" tpar)" "$WORK/s13tpar"
  expect_last parallel_lines_tool_name_only '.body.signal.detail == "Bash"'
  : >"$SERVER_LOG"
  ONE="$WORK/tt-one.jsonl"; cp "$TRANSCRIPT" "$ONE"
  jq -cn '{type:"assistant", message:{id:"msg_1", content:[{type:"tool_use", id:"a", name:"Bash", input:{command:"git status"}}]}}' >>"$ONE"
  jq -cn '{type:"assistant", message:{id:"msg_2", content:[{type:"tool_use", id:"b", name:"Bash", input:{command:"git push origin x"}}]}}' >>"$ONE"
  esignal t_one "$(with_transcript "$REAL_PROMPT" "$ONE" tone)" "$WORK/s13tone"
  expect_last one_line_per_message_command '.body.signal.detail == "Bash: git push origin x"'
  : >"$SERVER_LOG"
  esignal t_mixed "$(with_transcript "$REAL_PROMPT" "$MIXED" tmixed)" "$WORK/s13tmixed"
  expect_last transcript_other_tool_not_used '.body.signal.detail == "Bash"'
  # ...a prompt that does carry tool_input.command wins over the transcript
  : >"$SERVER_LOG"
  esignal t_wins "$(with_transcript "$PROMPT" "$(tool_transcript wins '{"command":"ls -la"}')" twins)" "$WORK/s13twins"
  expect_last tool_input_command_wins '.body.signal.detail == "Bash: git reset"'
  # ...no tool_use in the transcript -> the tool name alone
  : >"$SERVER_LOG"
  esignal t_none "$(with_transcript "$REAL_PROMPT" "$TRANSCRIPT" tnone)" "$WORK/s13tnone"
  expect_last no_command_tool_alone '.body.signal.detail == "Bash"'

  # 14. Any other notification (an idle prompt) -> nothing
  : >"$SERVER_LOG"
  IDLE="$(jq -n '{hook_event_name:"Notification", notification_type:"idle_prompt", message:"Claude is waiting for your input"}')"
  esignal idle "$(with_transcript "$IDLE" "$TRANSCRIPT" b2)" "$WORK/s14"
  expect_requests idle_notification_nothing 0

  # 15. A session end with no completion -> ended, with the reason
  : >"$SERVER_LOG"
  esignal ended "$(with_transcript "$(end_event prompt_input_exit)" "$TRANSCRIPT" e1)" "$WORK/s15"
  expect_last session_end_ended '.body.signal.kind == "ended" and .body.signal.issue == 412
    and (.body.signal.detail | contains("prompt_input_exit"))'

  # 16. ...once: a second SessionEnd for the run sends nothing
  : >"$SERVER_LOG"
  esignal ended_twice "$(with_transcript "$(end_event)" "$TRANSCRIPT" e1)" "$WORK/s15"
  expect_requests ended_once 0

  # expect_empty <name> <hook output>: the hook printed nothing (the stop is allowed)
  expect_empty() {
    if [ -z "$2" ]; then echo "PASS [$1]"; pass=$((pass+1)); else echo "FAIL [$1]: $2"; fail=$((fail+1)); fi
  }

  # 17. A Stop while a background subagent runs -> nothing sent, the stop allowed
  : >"$SERVER_LOG"
  BUSY="$(jq -n '{hook_event_name:"Stop", session_id:"test", background_tasks:[{id:"a1", type:"agent", status:"running"}]}')"
  OUT="$(esignal stopped "$(with_transcript "$BUSY" "$TRANSCRIPT" e2)" "$WORK/s17")"
  expect_requests stop_busy_nothing_sent 0
  expect_empty stop_busy_allowed "$OUT"

  # 18. A Stop with nothing in flight and no outcome -> blocked once, asking for one (#579)
  : >"$SERVER_LOG"
  OUT="$(esignal stop_idle "$(with_transcript "$(stop_event)" "$TRANSCRIPT" e3)" "$WORK/s18")"
  expect_requests stop_idle_nothing_sent 0
  if printf '%s' "$OUT" | jq -e '.decision == "block" and (.reason | contains("agent-outcomes"))' >/dev/null 2>&1; then
    echo "PASS [stop_idle_blocks]"; pass=$((pass+1))
  else
    echo "FAIL [stop_idle_blocks]: $OUT"; fail=$((fail+1))
  fi
  # ...once per run: the next Stop is allowed
  OUT="$(esignal stop_idle2 "$(with_transcript "$(stop_event)" "$TRANSCRIPT" e3)" "$WORK/s18")"
  expect_empty stop_nudges_once "$OUT"
  # ...not when already continuing because of a Stop hook
  ACTIVE="$(jq -n '{hook_event_name:"Stop", session_id:"test", stop_hook_active:true}')"
  OUT="$(esignal stop_active "$(with_transcript "$ACTIVE" "$TRANSCRIPT" e4)" "$WORK/s18b")"
  expect_empty stop_hook_active_allowed "$OUT"
  # ...nor once the run has reported
  mkdir -p "$WORK/s18c"; KEYF="$(printf 'issue-build-loop hifi-phil umbraco-mcp-ops 412' | tr -c 'A-Za-z0-9_-' '_')"
  : >"$WORK/s18c/reported-$KEYF"
  OUT="$(esignal stop_reported "$(with_transcript "$(stop_event)" "$TRANSCRIPT" e5)" "$WORK/s18c")"
  expect_empty stop_after_outcome_allowed "$OUT"
  # ...nor while the transcript has an Agent call with no result yet (#599)
  PENDING_T="$WORK/pending.jsonl"
  { cat "$TRANSCRIPT"; jq -cn '{type:"assistant", message:{content:[{type:"tool_use", id:"toolu_fork1", name:"Agent", input:{}}]}}'; } >"$PENDING_T"
  OUT="$(esignal stop_pending "$(with_transcript "$(stop_event)" "$PENDING_T" e7)" "$WORK/s18e")"
  expect_empty stop_pending_agent_allowed "$OUT"
  # ...but once that call has a result it nudges again
  jq -cn '{type:"user", message:{content:[{type:"tool_result", tool_use_id:"toolu_fork1", content:"ok"}]}}' >>"$PENDING_T"
  OUT="$(esignal stop_resolved "$(with_transcript "$(stop_event)" "$PENDING_T" e7)" "$WORK/s18f")"
  if printf '%s' "$OUT" | jq -e '.decision == "block"' >/dev/null 2>&1; then
    echo "PASS [stop_resolved_agent_nudges]"; pass=$((pass+1))
  else
    echo "FAIL [stop_resolved_agent_nudges]: $OUT"; fail=$((fail+1))
  fi
  # ...but not forever: a call older than the age bound is ignored and the run is nudged
  STALE_T="$WORK/stale.jsonl"
  { cat "$TRANSCRIPT"; jq -cn '{type:"assistant", timestamp:"2020-01-01T00:00:00.000Z", message:{content:[{type:"tool_use", id:"toolu_old", name:"Task", input:{}}]}}'; } >"$STALE_T"
  OUT="$(esignal stop_stale "$(with_transcript "$(stop_event)" "$STALE_T" e8)" "$WORK/s18g")"
  if printf '%s' "$OUT" | jq -e '.decision == "block"' >/dev/null 2>&1; then
    echo "PASS [stop_stale_agent_nudges]"; pass=$((pass+1))
  else
    echo "FAIL [stop_stale_agent_nudges]: $OUT"; fail=$((fail+1))
  fi
  # the stale case must nudge because the call is old, not because the age filter errored
  if grep -q 'pending-call check failed' "$WORK/stop_stale.log" 2>/dev/null; then
    echo "FAIL [stop_stale_filter_did_not_error]: $(cat "$WORK/stop_stale.log")"; fail=$((fail+1))
  else
    echo "PASS [stop_stale_filter_did_not_error]"; pass=$((pass+1))
  fi
  # ...while a recent call (timestamp now) still keeps the Stop quiet, and the age filter runs without error
  RECENT_T="$WORK/recent.jsonl"
  { cat "$TRANSCRIPT"; jq -cn --arg ts "$(date -u +%FT%T.000Z)" '{type:"assistant", timestamp:$ts, message:{content:[{type:"tool_use", id:"toolu_new", name:"Agent", input:{}}]}}'; } >"$RECENT_T"
  OUT="$(esignal stop_recent "$(with_transcript "$(stop_event)" "$RECENT_T" e9)" "$WORK/s18h")"
  expect_empty stop_recent_agent_allowed "$OUT"
  if grep -q 'pending-call check failed' "$WORK/stop_recent.log" 2>/dev/null; then
    echo "FAIL [stop_recent_filter_did_not_error]: $(cat "$WORK/stop_recent.log")"; fail=$((fail+1))
  else
    echo "PASS [stop_recent_filter_did_not_error]"; pass=$((pass+1))
  fi
  # Background forks (#599): the call gets a "launched" result at once; the fork runs until a terminal
  # <task-notification> carrying its <tool-use-id> arrives. Shapes follow the described real transcript: a user
  # tool_result "Async agent launched successfully. agentId: ...", later a queue-operation entry (content) and a
  # user entry (message.content) holding <task-notification>.
  launch() { # <tool_use_id> <agent id> <timestamp>
    jq -cn --arg u "$1" --arg ts "$3" '{type:"assistant", timestamp:$ts, message:{content:[{type:"tool_use", id:$u, name:"Agent", input:{run_in_background:true}}]}}'
    jq -cn --arg u "$1" --arg a "$2" --arg ts "$3" '{type:"user", timestamp:$ts, message:{content:[{type:"tool_result", tool_use_id:$u, content:[{type:"text", text:("Async agent launched successfully.\nagentId: " + $a + " (internal ID)")}]}]}}'
  }
  notify() { # <tool_use_id> <agent id> <status> <timestamp>: a queue-operation entry, then the user entry
    local body
    body="$(printf '<task-notification>\n<task-id>%s</task-id>\n<tool-use-id>%s</tool-use-id>\n<status>%s</status>\n<summary>Agent done</summary>\n</task-notification>' "$2" "$1" "$3")"
    jq -cn --arg b "$body" --arg ts "$4" '{type:"queue-operation", operation:"enqueue", timestamp:$ts, content:$b}'
    jq -cn --arg b "$body" --arg ts "$4" '{type:"user", timestamp:$ts, message:{role:"user", content:$b}}'
  }
  NOW="$(date -u +%FT%T.000Z)"
  expect_nudge() { # <name> <output>
    if printf '%s' "$2" | jq -e '.decision == "block"' >/dev/null 2>&1; then echo "PASS [$1]"; pass=$((pass+1)); else echo "FAIL [$1]: $2"; fail=$((fail+1)); fi
  }
  # launched, no notification: quiet
  { cat "$TRANSCRIPT"; launch toolu_bg1 aaa111 "$NOW"; } >"$WORK/bg1.jsonl"
  OUT="$(esignal stop_bg1 "$(with_transcript "$(stop_event)" "$WORK/bg1.jsonl" e10)" "$WORK/s18i")"
  expect_empty stop_background_running_allowed "$OUT"
  # launched, then completed: nudges
  { cat "$WORK/bg1.jsonl"; notify toolu_bg1 aaa111 completed "$NOW"; } >"$WORK/bg2.jsonl"
  OUT="$(esignal stop_bg2 "$(with_transcript "$(stop_event)" "$WORK/bg2.jsonl" e11)" "$WORK/s18j")"
  expect_nudge stop_background_completed_nudges "$OUT"
  # two forks, only one completed: quiet
  { cat "$TRANSCRIPT"; launch toolu_bg1 aaa111 "$NOW"; launch toolu_bg2 bbb222 "$NOW"; notify toolu_bg1 aaa111 completed "$NOW"; } >"$WORK/bg3.jsonl"
  OUT="$(esignal stop_bg3 "$(with_transcript "$(stop_event)" "$WORK/bg3.jsonl" e12)" "$WORK/s18k")"
  expect_empty stop_two_forks_one_done_allowed "$OUT"
  # a non-terminal notification does not end it
  { cat "$WORK/bg1.jsonl"; notify toolu_bg1 aaa111 running "$NOW"; } >"$WORK/bg4.jsonl"
  OUT="$(esignal stop_bg4 "$(with_transcript "$(stop_event)" "$WORK/bg4.jsonl" e13)" "$WORK/s18l")"
  expect_empty stop_nonterminal_notification_allowed "$OUT"
  # a launched result older than the bound: nudges
  { cat "$TRANSCRIPT"; launch toolu_bg5 ccc333 "2020-01-01T00:00:00.000Z"; } >"$WORK/bg5.jsonl"
  OUT="$(esignal stop_bg5 "$(with_transcript "$(stop_event)" "$WORK/bg5.jsonl" e14)" "$WORK/s18m")"
  expect_nudge stop_background_stale_nudges "$OUT"
  # a queue-operation entry alone ends it
  { cat "$WORK/bg1.jsonl"; notify toolu_bg1 aaa111 completed "$NOW" | head -1; } >"$WORK/bg6.jsonl"
  OUT="$(esignal stop_bg6 "$(with_transcript "$(stop_event)" "$WORK/bg6.jsonl" e15)" "$WORK/s18n")"
  expect_nudge stop_queue_operation_completes "$OUT"
  # <task-id> different from the agent id: the tool-use-id still ends it
  { cat "$WORK/bg1.jsonl"; notify toolu_bg1 zzz999 completed "$NOW"; } >"$WORK/bg7.jsonl"
  OUT="$(esignal stop_bg7 "$(with_transcript "$(stop_event)" "$WORK/bg7.jsonl" e16)" "$WORK/s18o")"
  expect_nudge stop_tool_use_id_completes "$OUT"
  # a launched result with no agentId still ends on its tool-use-id
  { cat "$TRANSCRIPT"; launch toolu_bg8 "" "$NOW"; notify toolu_bg8 zzz999 failed "$NOW"; } >"$WORK/bg8.jsonl"
  OUT="$(esignal stop_bg8 "$(with_transcript "$(stop_event)" "$WORK/bg8.jsonl" e17)" "$WORK/s18p")"
  expect_nudge stop_no_agent_id_completes "$OUT"
  # a notification for another call does not end this one
  { cat "$WORK/bg1.jsonl"; notify toolu_other zzz999 completed "$NOW"; } >"$WORK/bg9.jsonl"
  OUT="$(esignal stop_bg9 "$(with_transcript "$(stop_event)" "$WORK/bg9.jsonl" e18)" "$WORK/s18q")"
  expect_empty stop_other_notification_allowed "$OUT"
  # the <task-id> fallback: no <tool-use-id>, id equal to the agent id
  { cat "$WORK/bg1.jsonl"; jq -cn --arg ts "$NOW" '{type:"user", timestamp:$ts, message:{role:"user", content:"<task-notification>\n<task-id>aaa111</task-id>\n<status>completed</status>\n</task-notification>"}}'; } >"$WORK/bg10.jsonl"
  OUT="$(esignal stop_bg10 "$(with_transcript "$(stop_event)" "$WORK/bg10.jsonl" e19)" "$WORK/s18r")"
  expect_nudge stop_task_id_fallback_completes "$OUT"
  for n in stop_bg1 stop_bg2 stop_bg3 stop_bg4 stop_bg5 stop_bg6 stop_bg7 stop_bg8 stop_bg9 stop_bg10; do
    if grep -q 'pending-call check failed' "$WORK/$n.log" 2>/dev/null; then echo "FAIL [${n}_filter_did_not_error]: $(cat "$WORK/$n.log")"; fail=$((fail+1)); else echo "PASS [${n}_filter_did_not_error]"; pass=$((pass+1)); fi
  done
  # ...nor in a session the Worker didn't fire
  OUT="$(esignal stop_no_route "$(with_transcript "$(stop_event)" "$NO_ROUTE" e6)" "$WORK/s18d")"
  expect_empty stop_no_route_allowed "$OUT"
  expect_requests stop_is_not_ended 0

  # 17b. With no endpoint the hooks still record the run, for post-outcome.sh
  printf '%s' "$(with_transcript "$SKILL_CALL" "$TRANSCRIPT" noep)" | env AGENT_OUTCOMES_LOG="$WORK/noep.log" AGENT_OUTCOMES_STATE="$WORK/s17b" bash "$SCRIPT"
  if [ -s "$WORK/s17b/last-run" ] && grep -q 'issue-build-loop hifi-phil umbraco-mcp-ops 412' "$WORK/s17b/last-run"; then echo "PASS [run_recorded_without_endpoint]"; pass=$((pass+1)); else echo "FAIL [run_recorded_without_endpoint]"; fail=$((fail+1)); fi

  # --- post-outcome.sh ---------------------------------------------------------
  # post <name> <state> <outcome> <json>: run it as a session whose transcript carries the run.
  post() {
    env AGENT_OUTCOMES_LOG="$WORK/$1.log" AGENT_OUTCOMES_STATE="$2" AGENT_OUTCOMES_TRANSCRIPT="$TRANSCRIPT" \
      AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:${PORT}/routine-signal" AGENT_OUTCOMES_TOKEN="tok" \
      bash "$POST_OUTCOME" "$3" "$4"
  }

  # 18. It posts the outcome and prints the exact comment body
  : >"$SERVER_LOG"
  BODY="$(post po_ok "$WORK/s18" build_succeeded '{"outcome":"build_succeeded","pr":123}')"; RC=$?
  WANT='<!-- agent-outcome:issue-build-loop -->
```json
{"outcome":"build_succeeded","pr":123}
```'
  expect_last outcome_sent '.auth == "Bearer tok" and .body.owner == "hifi-phil" and .body.repo == "umbraco-mcp-ops"
    and .body.signal == {kind:"outcome", routine:"issue-build-loop", issue:412, outcome:{outcome:"build_succeeded", pr:123}}'
  if [ "$RC" -eq 0 ] && [ "$BODY" = "$WANT" ]; then echo "PASS [outcome_body_printed]"; pass=$((pass+1)); else echo "FAIL [outcome_body_printed]: rc=$RC body=$BODY"; fail=$((fail+1)); fi

  # 18b. --done: nothing sent or printed, the run marked reported, so the Stop hook stays quiet (#599)
  : >"$SERVER_LOG"
  DSTATE="$WORK/s18done"
  OUT="$(env AGENT_OUTCOMES_LOG="$WORK/po_done.log" AGENT_OUTCOMES_STATE="$DSTATE" AGENT_OUTCOMES_TRANSCRIPT="$TRANSCRIPT" \
    AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:${PORT}/routine-signal" bash "$POST_OUTCOME" --done 2>/dev/null)"; RC=$?
  DKEY="$(printf 'issue-build-loop hifi-phil umbraco-mcp-ops 412' | tr -c 'A-Za-z0-9_-' '_')"
  if [ "$RC" -eq 0 ] && [ -z "$OUT" ] && [ -f "$DSTATE/reported-$DKEY" ]; then echo "PASS [done_marks_reported]"; pass=$((pass+1)); else echo "FAIL [done_marks_reported]: rc=$RC out=$OUT"; fail=$((fail+1)); fi
  expect_requests done_nothing_sent 0
  OUT="$(esignal stop_after_done "$(with_transcript "$(stop_event)" "$TRANSCRIPT" e8)" "$DSTATE")"
  expect_empty stop_after_done_allowed "$OUT"

  # 19. Bad JSON, or a name that doesn't match -> non-zero, nothing sent, nothing printed
  : >"$SERVER_LOG"
  OUT="$(post po_bad "$WORK/s19" build_succeeded '{not json' 2>/dev/null)"; RC=$?
  OUT2="$(post po_mismatch "$WORK/s19" build_blocked '{"outcome":"build_succeeded","pr":1}' 2>/dev/null)"; RC2=$?
  if [ "$RC" -ne 0 ] && [ "$RC2" -ne 0 ] && [ -z "$OUT$OUT2" ]; then echo "PASS [outcome_bad_json]"; pass=$((pass+1)); else echo "FAIL [outcome_bad_json]: rc=$RC/$RC2 out=$OUT$OUT2"; fail=$((fail+1)); fi
  expect_requests outcome_bad_json_nothing_sent 0

  # 20. No run context -> nothing sent (the body is still printed, case 20a)
  OUT="$(env HOME="$WORK/nohome" AGENT_OUTCOMES_LOG="$WORK/po_noctx.log" AGENT_OUTCOMES_STATE="$WORK/s20" AGENT_OUTCOMES_TRANSCRIPT="$NO_ROUTE" \
    AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:${PORT}/routine-signal" bash "$POST_OUTCOME" build_succeeded '{"outcome":"build_succeeded","pr":1}' 2>/dev/null)"; RC=$?
  if [ "$RC" -eq 0 ]; then echo "PASS [outcome_no_run]"; pass=$((pass+1)); else echo "FAIL [outcome_no_run]: rc=$RC"; fail=$((fail+1)); fi
  expect_requests outcome_no_run_nothing_sent 0

  # 20a. ...unless the catalog names the routine: with no run, the body is still printed (nothing sent)
  OUT="$(env HOME="$WORK/nohome" AGENT_OUTCOMES_LOG="$WORK/po_noctx2.log" AGENT_OUTCOMES_STATE="$WORK/s20a" AGENT_OUTCOMES_TRANSCRIPT="$NO_ROUTE" \
    AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:${PORT}/routine-signal" bash "$POST_OUTCOME" build_succeeded '{"outcome":"build_succeeded","pr":1}' 2>/dev/null)"; RC=$?
  if [ "$RC" -eq 0 ] && [ "$OUT" = '<!-- agent-outcome:issue-build-loop -->
```json
{"outcome":"build_succeeded","pr":1}
```' ]; then echo "PASS [outcome_no_run_prints_body]"; pass=$((pass+1)); else echo "FAIL [outcome_no_run_prints_body]: rc=$RC out=$OUT"; fail=$((fail+1)); fi

  # 20b. With no explicit transcript, the run recorded by the heartbeat hook is found
  : >"$SERVER_LOG"
  signal hb_record "$(with_transcript "$SKILL_CALL" "$TRANSCRIPT" rec)" "$WORK/s20b"
  : >"$SERVER_LOG"
  env AGENT_OUTCOMES_LOG="$WORK/po_lastrun.log" AGENT_OUTCOMES_STATE="$WORK/s20b" \
    AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:${PORT}/routine-signal" AGENT_OUTCOMES_TOKEN="tok" \
    bash "$POST_OUTCOME" build_succeeded '{"outcome":"build_succeeded","pr":5}' >/dev/null 2>&1
  expect_last outcome_from_last_run '.body.signal.routine == "issue-build-loop" and .body.signal.issue == 412'

  # 20c. With neither, the newest recent session transcript is scanned
  mkdir -p "$WORK/home20c/.claude/projects/p"; cp "$TRANSCRIPT" "$WORK/home20c/.claude/projects/p/s.jsonl"
  : >"$SERVER_LOG"
  env HOME="$WORK/home20c" AGENT_OUTCOMES_LOG="$WORK/po_scan.log" AGENT_OUTCOMES_STATE="$WORK/s20c" \
    AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:${PORT}/routine-signal" AGENT_OUTCOMES_TOKEN="tok" \
    bash "$POST_OUTCOME" build_succeeded '{"outcome":"build_succeeded","pr":6}' >/dev/null 2>&1
  expect_last outcome_from_newest_transcript '.body.signal.issue == 412 and .body.signal.outcome.pr == 6'

  # 21. A session end after an outcome -> nothing (same state dir as case 18)
  : >"$SERVER_LOG"
  esignal ended_after "$(with_transcript "$(end_event other)" "$TRANSCRIPT" a1)" "$WORK/s18"
  expect_requests ended_after_outcome_nothing 0

  # 21b. The Worker answers 200 but refuses the outcome -> no reported marker,
  #      a warning on stderr, and a later end still sends ended
  printf '%s' '{"outcome":"invalid_signal"}' >"$WORK/reply"
  : >"$SERVER_LOG"
  ERR="$(post po_refused "$WORK/s21b" build_succeeded '{"outcome":"build_succeeded","pr":"123"}' 2>&1 >/dev/null)"
  rm -f "$WORK/reply"
  if ! ls "$WORK/s21b"/reported-* >/dev/null 2>&1 && grep -q 'refused' <<< "$ERR"; then echo "PASS [refused_outcome_not_reported]"; pass=$((pass+1)); else echo "FAIL [refused_outcome_not_reported]: $ERR"; fail=$((fail+1)); fi
  : >"$SERVER_LOG"
  esignal ended_after_refused "$(with_transcript "$(end_event)" "$TRANSCRIPT" r1)" "$WORK/s21b"
  expect_last ended_after_refused_sends '.body.signal.kind == "ended" and .body.signal.issue == 412'

  # 21c. A reason with three backticks can't close the printed fence
  : >"$SERVER_LOG"
  TICKS='has ``` inside'
  BODY="$(post po_ticks "$WORK/s21c" build_blocked "$(jq -cn --arg r "$TICKS" '{outcome:"build_blocked", reason:$r}')")"
  FENCES="$(printf '%s\n' "$BODY" | grep -c '^```')"
  # shellcheck disable=SC2016 # sed and jq programs: the backticks are literal
  PARSED="$(printf '%s\n' "$BODY" | sed -n '/^```json$/,/^```$/p' | sed '1d;$d' | jq -r '.reason' 2>/dev/null)"
  if [ "$FENCES" -eq 2 ] && [ "$PARSED" = "$TICKS" ]; then echo "PASS [backticks_escaped]"; pass=$((pass+1)); else echo "FAIL [backticks_escaped]: fences=$FENCES parsed=$PARSED"; fail=$((fail+1)); fi
  expect_last backticks_sent_raw '.body.signal.outcome.reason == "has ``` inside"'

  # 22. The Worker unreachable -> still prints the body, exit 0 (the comment carries the outcome)
  OUT="$(env AGENT_OUTCOMES_LOG="$WORK/po_down.log" AGENT_OUTCOMES_STATE="$WORK/s22" AGENT_OUTCOMES_TRANSCRIPT="$TRANSCRIPT" \
    AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:1/routine-signal" bash "$POST_OUTCOME" build_succeeded '{"outcome":"build_succeeded","pr":9}' 2>/dev/null)"; RC=$?
  if [ "$RC" -eq 0 ] && [ "$OUT" != "${OUT#<!-- agent-outcome:issue-build-loop -->}" ]; then echo "PASS [outcome_worker_down]"; pass=$((pass+1)); else echo "FAIL [outcome_worker_down]: rc=$RC"; fail=$((fail+1)); fi
  # 22b. ...and a failed POST leaves no reported marker, so a later end still sends ended
  if ! ls "$WORK/s22"/reported-* >/dev/null 2>&1; then echo "PASS [failed_post_not_reported]"; pass=$((pass+1)); else echo "FAIL [failed_post_not_reported]"; fail=$((fail+1)); fi
  : >"$SERVER_LOG"
  esignal ended_after_failed_post "$(with_transcript "$(end_event)" "$TRANSCRIPT" f1)" "$WORK/s22"
  expect_last ended_after_failed_post_sends '.body.signal.kind == "ended" and .body.signal.issue == 412'

  # 22c. Work-log check (#608): a run whose fire text has log_token= needs a build entry
  TOK_T="$WORK/tok-build.jsonl"; TOK_R="$WORK/tok-rework.jsonl"
  jq -cn '{type:"user", message:{content:"route=issue-build-loop repo=hifi-phil/umbraco-mcp-ops number=412 log_token=abc.def-1"}}' >"$TOK_T"
  jq -cn '{type:"user", message:{content:"route=rework-loop repo=hifi-phil/umbraco-mcp-ops number=412 log_token=abc.def-1"}}' >"$TOK_R"
  wkey() { { printf '%s' "abc.def-1" | sha256sum 2>/dev/null || printf '%s' "abc.def-1" | shasum -a 256; } | cut -c1-32 | tr -c 'A-Za-z0-9\n' '_'; }
  wpost() { # <state> <transcript> <args...>; writes the run's jev-check results unless NOJEV is set
    local st="$1" tr="$2" jd pr; shift 2
    jd="$(mktemp -d "$WORK/jev.XXXXXX")"
    if [ -z "${NOJEV:-}" ] && [ "$1" != "--done" ]; then
      if [ "$1" = "build_succeeded" ]; then pr="$(printf '%s' "$2" | jq -r '.pr')"; else pr=412; fi
      printf '{"pr":%s}' "$pr" >"$jd/jev-check-requirements.json"
      printf '{"pr":%s}' "$pr" >"$jd/jev-check-settle.json"
    fi
    env -u WORK_LOG_TOKEN AGENT_OUTCOMES_LOG="$WORK/wl.log" AGENT_OUTCOMES_STATE="$st" AGENT_OUTCOMES_TRANSCRIPT="$tr" \
      AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:${PORT}/routine-signal" AGENT_OUTCOMES_TOKEN="tok" \
      REVIEW_ROUNDS_FILE="${WL_ROUNDS:-$WORK/wl-rounds.json}" JEV_CHECK_RESULTS="${JEVDIR:-$jd}" bash "$POST_OUTCOME" "$@" 2>"$WORK/wl.err"
  }
  printf '%s' '{"pr":412,"head":"c3d4e5f","round":"first","base":null,"threads":[]}' >"$WORK/wl-rounds.json"
  RJ='{"outcome":"review_passed","rounds":{"head":"c3d4e5f","base":null,"settled":{}}}'
  FJ='{"outcome":"review_findings","rounds":{"head":"c3d4e5f","base":null,"settled":{}}}'
  wl_refused() { # <name> <state> <transcript> <args...>
    local n="$1" st="$2" tr="$3"; shift 3
    : >"$SERVER_LOG"; wpost "$st" "$tr" "$@" >/dev/null; local rc=$?
    if [ "$rc" -ne 0 ] && grep -q 'no build entry' "$WORK/wl.err" && [ ! -s "$SERVER_LOG" ]; then echo "PASS [$n]"; pass=$((pass+1)); else echo "FAIL [$n]: rc=$rc"; fail=$((fail+1)); fi
  }
  wl_allowed() {
    local n="$1" st="$2" tr="$3"; shift 3
    wpost "$st" "$tr" "$@" >/dev/null; local rc=$?
    if [ "$rc" -eq 0 ]; then echo "PASS [$n]"; pass=$((pass+1)); else echo "FAIL [$n]: rc=$rc $(cat "$WORK/wl.err")"; fail=$((fail+1)); fi
  }
  WS="$WORK/wl-empty"
  wl_refused worklog_build_refused "$WS" "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  wl_refused worklog_review_passed_refused "$WS" "$TOK_T" review_passed "$RJ"
  wl_refused worklog_review_findings_refused "$WS" "$TOK_T" review_findings "$FJ"
  wl_refused worklog_rework_done_refused "$WS" "$TOK_R" --done
  wl_allowed worklog_blocked_exempt "$WS" "$TOK_T" build_blocked '{"outcome":"build_blocked","reason":"x"}'
  wl_allowed worklog_no_token_unchanged "$WS" "$TRANSCRIPT" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  wl_allowed worklog_other_done_exempt "$WS" "$TOK_T" --done
  # only a build entry counts: a journal entry alone doesn't
  mkdir -p "$WORK/wl-j"; echo "ok journal" >"$WORK/wl-j/worklog-$(wkey)"
  wl_refused worklog_journal_not_enough "$WORK/wl-j" "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  mkdir -p "$WORK/wl-ok"; echo "ok build" >"$WORK/wl-ok/worklog-$(wkey)"
  wl_allowed worklog_ok_build_sent "$WORK/wl-ok" "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  wl_allowed worklog_ok_build_review "$WORK/wl-ok" "$TOK_T" review_passed "$RJ"
  wl_allowed worklog_ok_build_rework "$WORK/wl-ok" "$TOK_R" --done
  # a validation error is not recorded, so nothing opens the gate: an empty-body add leaves it closed
  mkdir -p "$WORK/wl-val"
  echo "" | env AGENT_OUTCOMES_STATE="$WORK/wl-val" WORK_LOG_ENDPOINT="http://127.0.0.1:${PORT}/log" \
    WORK_LOG_TRANSCRIPT="$TOK_T" bash "$WORK_LOG_ENTRY" add build >/dev/null 2>&1
  wl_refused worklog_validation_error_still_closed "$WORK/wl-val" "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  # log-entry.sh and post-outcome.sh hash the same token to the same file: add build, then report
  mkdir -p "$WORK/wl-both"
  echo "Commit: abc" | AGENT_OUTCOMES_STATE="$WORK/wl-both" WORK_LOG_ENDPOINT="http://127.0.0.1:${PORT}/log" \
    WORK_LOG_TRANSCRIPT="$TOK_T" bash "$WORK_LOG_ENTRY" add build >/dev/null 2>&1
  wl_allowed worklog_hashes_agree "$WORK/wl-both" "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  # token known only to post-outcome.sh (log-entry.sh read a transcript naming this run but with no token):
  # the failure is recorded under the run's key, and only this run's gate opens
  TOK_N="$WORK/tok-none.jsonl"
  jq -cn '{type:"user", message:{content:"route=issue-build-loop repo=hifi-phil/umbraco-mcp-ops number=412"}}' >"$TOK_N"
  TOK_O="$WORK/tok-other.jsonl"
  jq -cn '{type:"user", message:{content:"route=issue-build-loop repo=hifi-phil/umbraco-mcp-ops number=413"}}' >"$TOK_O"
  pre() { # <state> <transcript>: a pre-token failure written by log-entry.sh
    mkdir -p "$1"
    echo x | AGENT_OUTCOMES_STATE="$1" WORK_LOG_ENDPOINT="http://127.0.0.1:${PORT}/log" \
      WORK_LOG_TRANSCRIPT="$2" bash "$WORK_LOG_ENTRY" add build >/dev/null 2>&1
  }
  pre "$WORK/wl-pre" "$TOK_N"
  wl_allowed worklog_pretoken_failure_accepted "$WORK/wl-pre" "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  # another run's pre-token failure must not open this run's gate
  pre "$WORK/wl-pre-other" "$TOK_O"
  wl_refused worklog_pretoken_other_run_refused "$WORK/wl-pre-other" "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  # the pre-token file is one-shot: a second report for the same run line is refused
  wl_refused worklog_pretoken_used_once "$WORK/wl-pre" "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  # a refused verdict (rounds file for another PR) must not spend the pre-token record
  TOK_V="$WORK/tok-review.jsonl"; TOK_VN="$WORK/tok-review-none.jsonl"
  jq -cn '{type:"user", message:{content:"route=review-loop repo=hifi-phil/umbraco-mcp-ops number=412 log_token=abc.def-1"}}' >"$TOK_V"
  jq -cn '{type:"user", message:{content:"route=review-loop repo=hifi-phil/umbraco-mcp-ops number=412"}}' >"$TOK_VN"
  pre "$WORK/wl-pre-keep" "$TOK_VN"
  cp "$WORK/wl-rounds.json" "$WORK/wl-rounds.keep"
  printf '%s' '{"pr":99,"head":"c3d4e5f","round":"first","base":null,"threads":[]}' >"$WORK/wl-rounds.json"
  wpost "$WORK/wl-pre-keep" "$TOK_V" review_passed "$RJ" >/dev/null 2>&1
  cp "$WORK/wl-rounds.keep" "$WORK/wl-rounds.json"
  wl_allowed worklog_pretoken_kept_after_refused_verdict "$WORK/wl-pre-keep" "$TOK_V" review_passed "$RJ"
  # a transcript-less failure names no run, so records nothing and opens nothing
  pre "$WORK/wl-pre-none" "$WORK/none.jsonl"
  wl_refused worklog_pretoken_no_transcript_refused "$WORK/wl-pre-none" "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  # a stale pre-token file (older than 360 minutes) does not open the gate
  pre "$WORK/wl-pre-stale" "$TOK_N"
  find "$WORK/wl-pre-stale" -name 'worklog-pretoken-*' -exec touch -d '7 hours ago' {} +
  wl_refused worklog_pretoken_stale_refused "$WORK/wl-pre-stale" "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  # a pre-token file with no `failed build` line does not open it either
  mkdir -p "$WORK/wl-pre-nofail"
  pre "$WORK/wl-pre-nofail" "$TOK_N"
  for f in "$WORK/wl-pre-nofail"/worklog-pretoken-*; do echo "note" >"$f"; done
  wl_refused worklog_pretoken_no_failed_line_refused "$WORK/wl-pre-nofail" "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  # the WORK_LOG_TOKEN path: an explicit token with its entry recorded
  mkdir -p "$WORK/wl-env"; echo "ok build" >"$WORK/wl-env/worklog-$(wkey)"
  mkdir -p "$WORK/jev-env"; printf '{"pr":1}' >"$WORK/jev-env/jev-check-requirements.json"
  : >"$SERVER_LOG"
  env WORK_LOG_TOKEN="abc.def-1" JEV_CHECK_RESULTS="$WORK/jev-env" AGENT_OUTCOMES_LOG="$WORK/wl.log" AGENT_OUTCOMES_STATE="$WORK/wl-env" AGENT_OUTCOMES_TRANSCRIPT="$TRANSCRIPT" \
    AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:${PORT}/routine-signal" AGENT_OUTCOMES_TOKEN="tok" \
    bash "$POST_OUTCOME" build_succeeded '{"outcome":"build_succeeded","pr":1}' >/dev/null 2>&1 \
    && { echo "PASS [worklog_env_token_path]"; pass=$((pass+1)); } || { echo "FAIL [worklog_env_token_path]"; fail=$((fail+1)); }
  mkdir -p "$WORK/wl-failed"; echo "failed build: the Worker answered 401" >"$WORK/wl-failed/worklog-$(wkey)"
  wl_allowed worklog_failed_build_sent "$WORK/wl-failed" "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'

  # 22d. a review-loop fire that names a specialist agent (`agent=`, #705) is the same run, token and all
  TOK_A="$WORK/tok-review-agents.jsonl"
  jq -cn '{type:"user", message:{content:"routed at the edge: route=review-loop agent=made-up repo=hifi-phil/umbraco-mcp-ops number=412. Record it: log_token=abc.def-1 (never post it)."}}' >"$TOK_A"
  wl_refused agents_fire_token_still_checked "$WS" "$TOK_A" review_passed "$RJ"
  : >"$SERVER_LOG"
  wl_allowed agents_fire_reported "$WORK/wl-ok" "$TOK_A" review_findings "$FJ"
  expect_last agents_fire_sent_for_the_run '.body.owner == "hifi-phil" and .body.repo == "umbraco-mcp-ops" and .body.signal.routine == "review-loop" and .body.signal.issue == 412'

  # 22b. jev-check: a logged run's build or review verdict needs the jev-check result for its PR
  jev_refused() { # <name> <args...> (state wl-ok, token transcript)
    local n="$1"; shift
    : >"$SERVER_LOG"; wpost "$WORK/wl-ok" "$@" >/dev/null; local rc=$?
    if [ "$rc" -ne 0 ] && grep -q 'no jev-check' "$WORK/wl.err" && [ ! -s "$SERVER_LOG" ]; then echo "PASS [$n]"; pass=$((pass+1)); else echo "FAIL [$n]: rc=$rc $(cat "$WORK/wl.err")"; fail=$((fail+1)); fi
  }
  NOJEV=1 jev_refused jev_missing_build_refused "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  NOJEV=1 jev_refused jev_missing_review_refused "$TOK_V" review_passed "$RJ"
  mkdir -p "$WORK/jev-other"; printf '{"pr":2}' >"$WORK/jev-other/jev-check-requirements.json"
  JEVDIR="$WORK/jev-other" jev_refused jev_other_pr_refused "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  printf '%s' '{"pr":412,"head":"c3d4e5f","round":"later","base":null,"threads":[]}' >"$WORK/wl-rounds-later.json"
  mkdir -p "$WORK/jev-req"; printf '{"pr":412}' >"$WORK/jev-req/jev-check-requirements.json"
  WL_ROUNDS="$WORK/wl-rounds-later.json" JEVDIR="$WORK/jev-req" jev_refused jev_later_round_needs_settle "$TOK_V" review_findings "$FJ"
  WL_ROUNDS="$WORK/wl-rounds-later.json" wl_allowed jev_later_round_with_settle "$WORK/wl-ok" "$TOK_V" review_findings "$FJ"
  JEVDIR="$WORK/jev-req" wl_allowed jev_first_round_requirements_only "$WORK/wl-ok" "$TOK_V" review_passed "$RJ"
  printf '{"pr":1,"off":true}' >"$WORK/jev-other/jev-check-requirements.json"
  JEVDIR="$WORK/jev-other" wl_allowed jev_off_result_counts "$WORK/wl-ok" "$TOK_T" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  NOJEV=1 wl_allowed jev_not_checked_without_token "$WS" "$TRANSCRIPT" build_succeeded '{"outcome":"build_succeeded","pr":1}'
  NOJEV=1 wl_allowed jev_blocked_exempt "$WS" "$TOK_T" build_blocked '{"outcome":"build_blocked","reason":"x"}'

  # 23. A review verdict must settle every thread in review-loop's rounds file (#591)
  R23="$WORK/rounds.json"
  printf '%s' '{"pr":412,"head":"c3d4e5f","round":"later","base":"a1b2c3d","threads":[{"id":"10"},{"id":"13"}]}' >"$R23"
  R23ERR="$WORK/r23.err"
  rpost() { REVIEW_ROUNDS_FILE="$1" post "$2" "$WORK/s23" "$3" "$4" 2>"$R23ERR"; }
  printf '%s' '{"pr":412,"base":"a1b2c3d","threads":[]}' >"$WORK/rounds-nohead.json"
  printf '%s' '{"head":"c3d4e5f","base":"a1b2c3d","threads":[]}' >"$WORK/rounds-nopr.json"
  printf '%s' '{"pr":412,"head":"0ld0ld0","base":"a1b2c3d","threads":[{"id":"10"},{"id":"13"}]}' >"$WORK/rounds-stale.json"
  printf '%s' '{"pr":99,"head":"c3d4e5f","base":null,"threads":[]}' >"$WORK/rounds99.json"
  # PR 79's shape (#611): one body-only finding, no threads
  printf '%s' '{"pr":412,"head":"c3d4e5f","round":"later","base":"a1b2c3d","threads":[],"unthreaded":["body:2:1"]}' >"$WORK/rounds-body.json"
  : >"$SERVER_LOG"
  refused=0
  # file|outcome|stderr must contain|json: each refusal for its own reason
  for case_ in \
    "$WORK/no-rounds.json|review_passed|is missing|{\"outcome\":\"review_passed\",\"rounds\":{HEAD,\"base\":null,\"settled\":{}}}" \
    "$R23|review_findings|no \"rounds\" object|{\"outcome\":\"review_findings\",\"findings\":1}" \
    "$R23|review_passed|rounds.base is|{\"outcome\":\"review_passed\",\"rounds\":{HEAD,\"base\":null,\"settled\":{}}}" \
    "$R23|review_passed|rounds.head is|{\"outcome\":\"review_passed\",\"rounds\":{\"base\":\"a1b2c3d\",\"settled\":{\"10\":\"fixed\",\"13\":\"fixed\"}}}" \
    "$R23|review_passed|exactly the rounds file|{\"outcome\":\"review_passed\",\"rounds\":{HEAD,\"base\":\"a1b2c3d\",\"settled\":{\"10\":\"fixed\"}}}" \
    "$R23|review_passed|exactly the rounds file|{\"outcome\":\"review_passed\",\"rounds\":{HEAD,\"base\":\"a1b2c3d\",\"settled\":{\"10\":\"fixed\",\"13\":\"fixed\",\"14\":\"fixed\"}}}" \
    "$R23|review_findings|not one of|{\"outcome\":\"review_findings\",\"findings\":1,\"rounds\":{HEAD,\"base\":\"a1b2c3d\",\"settled\":{\"10\":\"done\",\"13\":\"fixed\"}}}" \
    "$R23|review_passed|still open|{\"outcome\":\"review_passed\",\"rounds\":{HEAD,\"base\":\"a1b2c3d\",\"settled\":{\"10\":\"fixed\",\"13\":\"still open\"}}}" \
    "$WORK/rounds-nohead.json|review_passed|no pr or head|{\"outcome\":\"review_passed\",\"rounds\":{HEAD,\"base\":\"a1b2c3d\",\"settled\":{}}}" \
    "$WORK/rounds-nopr.json|review_passed|no pr or head|{\"outcome\":\"review_passed\",\"rounds\":{HEAD,\"base\":\"a1b2c3d\",\"settled\":{}}}" \
    "$WORK/rounds-stale.json|review_passed|rounds.head is|{\"outcome\":\"review_passed\",\"rounds\":{HEAD,\"base\":\"a1b2c3d\",\"settled\":{\"10\":\"fixed\",\"13\":\"fixed\"}}}" \
    "$WORK/rounds99.json|review_passed|is for PR #99|{\"outcome\":\"review_passed\",\"rounds\":{HEAD,\"base\":null,\"settled\":{}}}" \
    "$WORK/rounds-body.json|review_passed|unthreaded findings|{\"outcome\":\"review_passed\",\"rounds\":{HEAD,\"base\":\"a1b2c3d\",\"settled\":{}}}"; do
    IFS='|' read -r f o msg j <<<"${case_//HEAD/\"head\":\"c3d4e5f\"}"
    if OUT="$(rpost "$f" po_r23 "$o" "$j")"; then refused=$((refused+100)); elif [ -z "$OUT" ] && grep -qF -- "$msg" "$R23ERR"; then refused=$((refused+1)); else echo "  unexpected refusal for [$msg]: $(cat "$R23ERR")"; fi
  done
  if [ "$refused" -eq 13 ]; then echo "PASS [review_rounds_refused]"; pass=$((pass+1)); else echo "FAIL [review_rounds_refused]: $refused"; fail=$((fail+1)); fi
  expect_requests review_rounds_refused_nothing_sent 0
  # 23b. ...and one that settles them all is sent, still open allowed on review_findings
  OUT="$(rpost "$R23" po_r23ok review_findings '{"outcome":"review_findings","findings":1,"rounds":{"head":"c3d4e5f","base":"a1b2c3d","settled":{"10":"fixed","13":"still open"}}}')"; RC=$?
  if [ "$RC" -eq 0 ] && [ -n "$OUT" ]; then echo "PASS [review_rounds_settled_sent]"; pass=$((pass+1)); else echo "FAIL [review_rounds_settled_sent]: rc=$RC"; fail=$((fail+1)); fi
  expect_last review_rounds_settled_body '.body.signal.outcome.rounds.settled["13"] == "still open"'
  OUT="$(rpost "$WORK/rounds-body.json" po_r23body review_findings '{"outcome":"review_findings","findings":1,"rounds":{"head":"c3d4e5f","base":"a1b2c3d","settled":{"body:2:1":"fixed"}}}')"; RC=$?
  if [ "$RC" -eq 0 ] && [ -n "$OUT" ]; then echo "PASS [review_rounds_unthreaded_settled_sent]"; pass=$((pass+1)); else echo "FAIL [review_rounds_unthreaded_settled_sent]: rc=$RC $(cat "$R23ERR")"; fail=$((fail+1)); fi
  # 23c. With only a scan of recent transcripts (could be another run's), a rounds file for
  #      another PR warns instead of refusing, so the verdict isn't lost (#593's re-review)
  mkdir -p "$WORK/s23c" "$WORK/home23c/.claude/projects/p"; cp "$TRANSCRIPT" "$WORK/home23c/.claude/projects/p/s.jsonl"
  : >"$SERVER_LOG"
  OUT="$(env REVIEW_ROUNDS_FILE="$WORK/rounds99.json" AGENT_OUTCOMES_LOG="$WORK/po_r23c.log" AGENT_OUTCOMES_STATE="$WORK/s23c" \
    HOME="$WORK/home23c" AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:${PORT}/routine-signal" AGENT_OUTCOMES_TOKEN="tok" \
    bash "$POST_OUTCOME" review_passed '{"outcome":"review_passed","rounds":{"head":"c3d4e5f","base":null,"settled":{}}}' 2>"$R23ERR")"; RC=$?
  if [ "$RC" -eq 0 ] && [ -n "$OUT" ] && grep -q 'WARN: the rounds file is for PR #99' "$R23ERR"; then echo "PASS [review_rounds_fallback_warns]"; pass=$((pass+1)); else echo "FAIL [review_rounds_fallback_warns]: rc=$RC $(cat "$R23ERR")"; fail=$((fail+1)); fi
  # ...and the mismatched PR's rounds are dropped from the printed body
  if printf '%s' "$OUT" | sed -n '/^```json$/,/^```$/p' | sed '1d;$d' | jq -e 'has("rounds")|not' >/dev/null 2>&1; then echo "PASS [review_rounds_fallback_drops_rounds]"; pass=$((pass+1)); else echo "FAIL [review_rounds_fallback_drops_rounds]: $OUT"; fail=$((fail+1)); fi
  # 23d. The live path (#598): no AGENT_OUTCOMES_TRANSCRIPT, the run is the one the hooks recorded
  #      (the last run this container saw): a rounds file for another PR is refused, nothing sent
  mkdir -p "$WORK/s23d"; printf 'review-loop hifi-phil umbraco-mcp-ops 412\n' >"$WORK/s23d/last-run"
  : >"$SERVER_LOG"
  OUT="$(env -u AGENT_OUTCOMES_TRANSCRIPT REVIEW_ROUNDS_FILE="$WORK/rounds99.json" AGENT_OUTCOMES_LOG="$WORK/po_r23d.log" AGENT_OUTCOMES_STATE="$WORK/s23d" \
    HOME="$WORK/nohome" AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:${PORT}/routine-signal" AGENT_OUTCOMES_TOKEN="tok" \
    bash "$POST_OUTCOME" review_passed '{"outcome":"review_passed","rounds":{"head":"c3d4e5f","base":null,"settled":{}}}' 2>"$R23ERR")"; RC=$?
  if [ "$RC" -ne 0 ] && [ -z "$OUT" ] && grep -q 'is for PR #99, this run is #412' "$R23ERR"; then echo "PASS [review_rounds_last_run_refuses]"; pass=$((pass+1)); else echo "FAIL [review_rounds_last_run_refuses]: rc=$RC $(cat "$R23ERR")"; fail=$((fail+1)); fi
  expect_requests review_rounds_last_run_nothing_sent 0
else
  echo "SKIP [signals]: python3 not available for the stub server"
fi

# hooks.json registers SessionEnd and Stop (both synchronous) and the permission_prompt matcher
HJ="$PLUGIN_ROOT/hooks/hooks.json"
if jq -e '(.hooks.SessionEnd | length) == 1 and (.hooks.Stop | length) == 1
    and (.hooks.SessionEnd[0].hooks[0].async // false) == false
    and (.hooks.Stop[0].hooks[0].async // false) == false
    and .hooks.Notification[0].matcher == "permission_prompt"' "$HJ" >/dev/null 2>&1; then
  echo "PASS [hooks_json_registration]"; pass=$((pass+1))
else
  echo "FAIL [hooks_json_registration]"; fail=$((fail+1))
fi

# A specialist agent's fire text names the agent after the route (`route=agent agent=<id> repo=o/r number=5`):
# run_context drops the agent from the run it prints.
AGENT_T="$WORK/agent-run.jsonl"
jq -cn '{type:"user", message:{content:"loop-dispatch. route=agent agent=made-up repo=o/r number=5. Run the skill."}}' >"$AGENT_T"
AGENT_CTX="$(
  # signal-lib.sh reads these (shellcheck can't follow the source); export so they count as used.
  EVENT="$(jq -cn --arg t "$AGENT_T" '{session_id:"agent-sess", transcript_path:$t}')"
  STATE="$WORK/agent-state"
  LOG="$WORK/agent.log"
  export EVENT STATE LOG
  # shellcheck source=/dev/null
  . "$PLUGIN_ROOT/hooks/signal-lib.sh"
  run_context strict
)"
if [ "$AGENT_CTX" = "agent o r 5" ]; then echo "PASS [run_context_agent_fire]"; pass=$((pass+1)); else echo "FAIL [run_context_agent_fire]: got '$AGENT_CTX'"; fail=$((fail+1)); fi

# A review-loop fire names a specialist agent (`agent=`, #705): the run is the same without them.
jq -cn '{type:"user", message:{content:"loop-dispatch. route=review-loop agent=made-up repo=o/r number=5. Run the skill."}}' >"$AGENT_T"
AGENTS_CTX="$(
  EVENT="$(jq -cn --arg t "$AGENT_T" '{session_id:"agents-sess", transcript_path:$t}')"
  STATE="$WORK/agent-state"
  LOG="$WORK/agent.log"
  export EVENT STATE LOG
  # shellcheck source=/dev/null
  . "$PLUGIN_ROOT/hooks/signal-lib.sh"
  run_context strict
)"
if [ "$AGENTS_CTX" = "review-loop o r 5" ]; then echo "PASS [run_context_agents_fire]"; pass=$((pass+1)); else echo "FAIL [run_context_agents_fire]: got '$AGENTS_CTX'"; fail=$((fail+1)); fi

# An agent's raise run names no issue number: the run is the agent's, its signals carry `agent`, and post-outcome.sh reports it the same way.
for tail in "" " pr=50"; do
  jq -cn --arg t "$tail" '{type:"user", message:{content:("routed at the edge: route=agent agent=made-up repo=o/r.x" + $t + " (no issue number: raise mode). Run the skill. Log: log_token=raise.tok-1 (never post it).")}}' >"$AGENT_T"
  RAISE_CTX="$(
    EVENT="$(jq -cn --arg t "$AGENT_T" --arg s "raise-sess$tail" '{session_id:$s, transcript_path:$t}')"
    STATE="$WORK/raise-state"
    LOG="$WORK/agent.log"
    export EVENT STATE LOG
    # shellcheck source=/dev/null
    . "$PLUGIN_ROOT/hooks/signal-lib.sh"
    run_context strict
  )"
  if [ "$RAISE_CTX" = "agent o r.x 0 made-up" ]; then echo "PASS [run_context_agent_raise$tail]"; pass=$((pass+1)); else echo "FAIL [run_context_agent_raise$tail]: got '$RAISE_CTX'"; fail=$((fail+1)); fi
done
RAISE_BIN="$WORK/raise-bin"; mkdir -p "$RAISE_BIN"
# a curl that keeps the body and the bearer it was sent, and answers $RAISE_ANSWER ("down": no answer; "lost": none, then no_pending_fire)
cat >"$RAISE_BIN/curl" <<'CURL'
#!/usr/bin/env bash
while [ $# -gt 0 ]; do
  [ "$1" = "-d" ] && printf "%s\n" "$2" >>"$RAISE_SENT"
  case "$1" in "Authorization: "*) printf "%s\n" "$1" >>"$RAISE_SENT.auth" ;; esac
  shift
done
case "${RAISE_ANSWER:-}" in
  down) exit 7 ;;
  lost) [ -e "$RAISE_SENT.lost" ] || { : >"$RAISE_SENT.lost"; exit 28; }; echo '{"outcome":"no_pending_fire"}' ;;
  "") echo '{"outcome":"outcome_reported","result":{"outcome":"applied"}}' ;;
  *) printf "%s\n" "$RAISE_ANSWER" ;;
esac
CURL
chmod +x "$RAISE_BIN/curl"
export RAISE_SENT="$WORK/raise-sent"
raise_env() { env PATH="$RAISE_BIN:$PATH" AGENT_OUTCOMES_ENDPOINT=http://worker.test/routine-signal AGENT_OUTCOMES_TOKEN=shared AGENT_OUTCOMES_STATE="$1" AGENT_OUTCOMES_LOG="$WORK/agent.log" "${@:2}"; }
jq -cn --arg t "$AGENT_T" '{hook_event_name:"PostToolUse", session_id:"raise-beat", transcript_path:$t, tool_name:"Read", tool_input:{}}' | raise_env "$WORK/raise-beat" bash "$PLUGIN_ROOT/hooks/report-completion.sh"
# from the run the hook recorded (the token from the newest transcript that names this run), then from the transcript alone
RAISE_CFG="$WORK/raise-cfg"; mkdir -p "$RAISE_CFG/projects/p"; cp "$AGENT_T" "$RAISE_CFG/projects/p/s.jsonl"
for how in "$WORK/raise-beat" "$WORK/raise-none"; do
  raise_env "$how" CLAUDE_CONFIG_DIR="$RAISE_CFG" AGENT_OUTCOMES_TRANSCRIPT="$([ "$how" = "$WORK/raise-none" ] && echo "$AGENT_T")" bash "$POST_OUTCOME" agent_noop '{"outcome":"agent_noop","agent":"made-up","reason":"x"}' >"$WORK/raise-out" 2>/dev/null
done
if [ "$(jq -c '[.owner, .repo, .agent, .signal.kind, .signal.routine, .signal.issue]' "$RAISE_SENT" | tr '\n' ' ')" = '["o","r.x","made-up","process","agent",0] ["o","r.x","made-up","outcome","agent",0] ["o","r.x","made-up","outcome","agent",0] ' ] \
  && [ "$(sed 's/^Authorization: Bearer //' "$RAISE_SENT.auth" | tr '\n' ' ')" = "shared raise.tok-1 raise.tok-1 " ] \
  && [ ! -s "$WORK/raise-out" ]; then echo "PASS [agent_raise_signals]"; pass=$((pass+1)); else echo "FAIL [agent_raise_signals]: $(cat "$RAISE_SENT")"; fail=$((fail+1)); fi

# A raise has no comment to fall back on: a report that didn't get through prints no body, exits non-zero and isn't recorded as reported.
raise_report() { # <name> <answer> <want rc> <want on stderr> [transcript]
  local rc=0 st="$WORK/raise-$1"
  rm -f "$RAISE_SENT.lost"
  raise_env "$st" RAISE_ANSWER="$2" AGENT_OUTCOMES_TRANSCRIPT="${5:-$AGENT_T}" bash "$POST_OUTCOME" agent_noop '{"outcome":"agent_noop","agent":"made-up","reason":"x"}' >"$WORK/raise-out" 2>"$WORK/raise-err" || rc=$?
  if [ "$rc" -eq "$3" ] && [ ! -s "$WORK/raise-out" ] && grep -q "$4" "$WORK/raise-err" && ! grep -q 'raise.tok-1' "$WORK/raise-err" \
    && { [ "$3" -eq 0 ] || ! ls "$st"/reported-* >/dev/null 2>&1; }; then echo "PASS [agent_raise_$1]"; pass=$((pass+1)); else echo "FAIL [agent_raise_$1]: rc=$rc $(cat "$WORK/raise-err")"; fail=$((fail+1)); fi
}
raise_report refused '{"outcome":"agent_token_refused","reason":"the log_token is for another agent"}' 1 'refused this outcome (agent_token_refused: the log_token is for another agent)'
raise_report run_over '{"outcome":"no_pending_fire"}' 1 'refused this outcome (no_pending_fire)'
raise_report worker_down down 1 'could not reach the Worker'
raise_report answer_lost lost 0 'reported'
# An unset endpoint, and a raise outcome with no run context, are errors too: exit 1, nothing on stdout, nothing sent.
rc=0; rm -f "$RAISE_SENT"
raise_env "$WORK/raise-noendpoint" AGENT_OUTCOMES_ENDPOINT= AGENT_OUTCOMES_TRANSCRIPT="$AGENT_T" bash "$POST_OUTCOME" agent_noop '{"outcome":"agent_noop","agent":"made-up","reason":"x"}' >"$WORK/raise-out" 2>"$WORK/raise-err" || rc=$?
if [ "$rc" -eq 1 ] && [ ! -s "$WORK/raise-out" ] && [ ! -e "$RAISE_SENT" ] && grep -q 'AGENT_OUTCOMES_ENDPOINT is unset' "$WORK/raise-err"; then echo "PASS [agent_raise_no_endpoint]"; pass=$((pass+1)); else echo "FAIL [agent_raise_no_endpoint]: rc=$rc $(cat "$WORK/raise-err")"; fail=$((fail+1)); fi
NOTOK_T="$WORK/raise-notok.jsonl"; sed 's/log_token=[^ ]*//' "$AGENT_T" >"$NOTOK_T"
raise_report no_token '' 1 'no log_token found' "$NOTOK_T"
# The outcome's own `agent` is filled in from the fire text when the JSON has none; a different name is refused, nothing sent.
rm -f "$RAISE_SENT"; rc=0
raise_env "$WORK/raise-noagent" AGENT_OUTCOMES_TRANSCRIPT="$AGENT_T" bash "$POST_OUTCOME" agent_noop '{"outcome":"agent_noop","reason":"x"}' >"$WORK/raise-out" 2>"$WORK/raise-err" || rc=$?
if [ "$rc" -eq 0 ] && [ "$(jq -r '.signal.outcome.agent' "$RAISE_SENT")" = "made-up" ]; then echo "PASS [agent_raise_fills_agent]"; pass=$((pass+1)); else echo "FAIL [agent_raise_fills_agent]: rc=$rc $(cat "$RAISE_SENT" 2>&1)"; fail=$((fail+1)); fi
rm -f "$RAISE_SENT"; rc=0
raise_env "$WORK/raise-wrongagent" AGENT_OUTCOMES_TRANSCRIPT="$AGENT_T" bash "$POST_OUTCOME" agent_noop '{"outcome":"agent_noop","agent":"other-one","reason":"x"}' >"$WORK/raise-out" 2>"$WORK/raise-err" || rc=$?
if [ "$rc" -eq 1 ] && [ ! -e "$RAISE_SENT" ] && [ ! -s "$WORK/raise-out" ] && grep -q 'other-one' "$WORK/raise-err" && grep -q 'made-up' "$WORK/raise-err" && ! grep -q 'raise.tok-1' "$WORK/raise-err"; then echo "PASS [agent_raise_other_agent]"; pass=$((pass+1)); else echo "FAIL [agent_raise_other_agent]: rc=$rc $(cat "$WORK/raise-err")"; fail=$((fail+1)); fi

# post-outcome.sh with no run context: an agent_* outcome's routine is agent-<id>, from its `agent` field
NOCTX_HOME="$WORK/noctx"; mkdir -p "$NOCTX_HOME"
out="$(cd "$WORK" && HOME="$NOCTX_HOME" AGENT_OUTCOMES_STATE="$NOCTX_HOME/state" bash "$POST_OUTCOME" agent_reply '{"outcome":"agent_reply","agent":"some-agent"}' 2>/dev/null)"
if grep -q '^<!-- agent-outcome:agent-some-agent -->$' <<<"$out"; then echo "PASS [post_outcome_agent_routine]"; pass=$((pass+1)); else echo "FAIL [post_outcome_agent_routine]: got '$out'"; fail=$((fail+1)); fi
NOCTX_RAISE_RC=0
out="$(cd "$WORK" && HOME="$NOCTX_HOME" AGENT_OUTCOMES_STATE="$NOCTX_HOME/state" bash "$POST_OUTCOME" agent_noop '{"outcome":"agent_noop","agent":"some-agent","reason":"x"}' 2>"$WORK/noctx-err")" || NOCTX_RAISE_RC=$?
if [ "$NOCTX_RAISE_RC" -eq 1 ] && [ -z "$out" ] && grep -q 'no run context' "$WORK/noctx-err"; then echo "PASS [post_outcome_raise_no_context]"; pass=$((pass+1)); else echo "FAIL [post_outcome_raise_no_context]: rc=$NOCTX_RAISE_RC out='$out' $(cat "$WORK/noctx-err")"; fail=$((fail+1)); fi
agent_rejected() { # <name> <json>: post-outcome.sh must refuse it and print no marker
  local o
  if o="$(cd "$WORK" && HOME="$NOCTX_HOME" bash "$POST_OUTCOME" agent_reply "$2" 2>&1)" || grep -q 'agent-outcome:' <<<"$o"; then echo "FAIL [post_outcome_agent_$1]: got '$o'"; fail=$((fail+1)); else echo "PASS [post_outcome_agent_$1]"; pass=$((pass+1)); fi
}
agent_rejected bad_chars '{"outcome":"agent_reply","agent":"a b --> c"}'
agent_rejected missing '{"outcome":"agent_reply"}'
agent_rejected newline '{"outcome":"agent_reply","agent":"ok\n--> <!-- agent-outcome:review-loop"}'

echo "-----"
echo "passed=$pass failed=$fail"
[ "$fail" -eq 0 ]
