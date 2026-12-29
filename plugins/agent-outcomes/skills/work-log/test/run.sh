#!/usr/bin/env bash
#
# Deterministic tests for log-entry.sh, against a local stub of the Worker's
# /log. Hermetic: no network beyond 127.0.0.1. Requires bash, curl, jq, python3.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../scripts/log-entry.sh"

for t in jq curl python3; do command -v "$t" >/dev/null 2>&1 || { echo "FATAL: $t required"; exit 2; }; done
[ -f "$SCRIPT" ] || { echo "FATAL: $SCRIPT not found"; exit 2; }

WORK="$(mktemp -d)"
SERVER_LOG="$WORK/server.log"
PORT=8944
pass=0 fail=0

# The stub records each request as one JSON line {method, path, auth, body};
# POST answers {"id":7}, GET answers two entries, and a "Bearer bad" token
# gets a 401.
python3 -c '
import http.server, json, sys
class H(http.server.BaseHTTPRequestHandler):
    def record(self, body):
        with open(sys.argv[1], "a") as f:
            f.write(json.dumps({"method": self.command, "path": self.path, "auth": self.headers.get("Authorization"), "body": body}) + "\n")
    def answer(self, code, obj):
        self.send_response(code); self.send_header("Content-Type", "application/json"); self.end_headers()
        self.wfile.write(json.dumps(obj).encode())
    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(length) or b"{}")
        self.record(body)
        if self.headers.get("Authorization") == "Bearer bad": return self.answer(401, {"error": "bad token"})
        self.answer(200, {"id": 7})
    def do_GET(self):
        self.record(None)
        self.answer(200, {"entries": [
            {"id": 1, "created_at": "2026-10-07 10:00:00", "routine": "issue-build-loop", "kind": "journal", "category": "judgment-call", "body": "Decision: cursors."},
            {"id": 3, "created_at": "2026-10-07 10:20:00", "routine": "issue-build-loop", "kind": "decision", "category": "judgment-call", "refs": [1], "body": "Cursors, not offsets."},
            {"id": 2, "created_at": "2026-10-07 10:30:00", "routine": "issue-build-loop", "kind": "build", "category": None, "body": "Commit: abc1234"}]})
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[2])), H).serve_forever()
' "$SERVER_LOG" "$PORT" &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null; wait "$SERVER_PID" 2>/dev/null; rm -rf "$WORK"' EXIT
for _ in $(seq 1 30); do curl -s -m 1 "http://127.0.0.1:$PORT/" >/dev/null 2>&1 && break; sleep 0.1; done

ENDPOINT="http://127.0.0.1:$PORT/log"
run() { env -u WORK_LOG_ENDPOINT -u AGENT_OUTCOMES_ENDPOINT -u WORK_LOG_TOKEN -u WORK_LOG_TRANSCRIPT -u AGENT_OUTCOMES_TRANSCRIPT CLAUDE_CONFIG_DIR="$WORK/empty-config" "$@"; }

# check <name> <actual> <expected-substring>
check() {
  if [[ "$2" == *"$3"* ]]; then echo "PASS [$1]"; pass=$((pass+1)); else echo "FAIL [$1]: got '$2', wanted '$3'"; fail=$((fail+1)); fi
}
# last <name> <jq filter over the last request, must be true>
last() {
  if [ -s "$SERVER_LOG" ] && tail -n1 "$SERVER_LOG" | jq -e "$2" >/dev/null 2>&1; then echo "PASS [$1]"; pass=$((pass+1))
  else echo "FAIL [$1]: last request didn't match $2"; tail -n1 "$SERVER_LOG" 2>/dev/null | sed 's/^/  /'; fail=$((fail+1)); fi
}
requests() { wc -l <"$SERVER_LOG" 2>/dev/null | tr -d ' '; }

# 1. A journal entry: posted with its category and the bearer token.
out="$(printf 'Decision: cursors.\nOptions: offsets first.\nRationale: thousands of rows.\nRejected: offsets.' | run WORK_LOG_ENDPOINT="$ENDPOINT" bash "$SCRIPT" --token tok add journal judgment-call)"
check journal_logged "$out" "logged: journal (judgment-call) #7"
last journal_shape '.method == "POST" and .path == "/log" and .auth == "Bearer tok"
  and .body == {kind:"journal", category:"judgment-call", body:"Decision: cursors.\nOptions: offsets first.\nRationale: thousands of rows.\nRejected: offsets."}'

# 1b. A decision: one line, with the journal entries behind it.
out="$(echo 'Cursors, not offsets — offset callers need changing' | run WORK_LOG_ENDPOINT="$ENDPOINT" bash "$SCRIPT" --token tok add decision judgment-call --refs 7,9)"
check decision_logged "$out" "logged: decision (judgment-call) #7"
last decision_shape '.body == {kind:"decision", category:"judgment-call", body:"Cursors, not offsets — offset callers need changing", refs:[7,9]}'
out="$(echo 'No journal behind it' | run WORK_LOG_ENDPOINT="$ENDPOINT" bash "$SCRIPT" --token tok add decision assumption)"
last decision_no_refs '.body == {kind:"decision", category:"assumption", body:"No journal behind it"}'

# 2. A build entry: no category sent, token from the env.
out="$(printf 'Commit: abc1234\nTests: 42/42' | run WORK_LOG_ENDPOINT="$ENDPOINT" WORK_LOG_TOKEN=tok bash "$SCRIPT" add build)"
check build_logged "$out" "logged: build #7"
last build_shape '.body == {kind:"build", body:"Commit: abc1234\nTests: 42/42"}'

# 3. The endpoint derived from the outcome hook's.
out="$(echo 'Commit: abc' | run AGENT_OUTCOMES_ENDPOINT="http://127.0.0.1:$PORT/routine-signal" bash "$SCRIPT" --token tok add build)"
check derived_endpoint "$out" "logged: build"
last derived_path '.path == "/log"'

# 4. Read: the entries, as text, for the item asked.
out="$(run WORK_LOG_ENDPOINT="$ENDPOINT" bash "$SCRIPT" --token tok read 412)"
check read_journal "$out" "#1 2026-10-07 10:00:00 issue-build-loop journal · judgment-call"
check read_refs "$out" "decision · judgment-call (refs #1)"
check read_build "$out" "Commit: abc1234"
last read_request '.method == "GET" and .path == "/log?item=412" and .auth == "Bearer tok"'

# 5. Refused before sending: each prints why, exits 0, and sends nothing.
before="$(requests)"
refuse() { # refuse <name> <expected> <stdin> <args…>
  local name="$1" want="$2" input="$3"; shift 3
  local got code
  got="$(printf '%s' "$input" | run WORK_LOG_ENDPOINT="$ENDPOINT" bash "$SCRIPT" "$@")"; code=$?
  check "$name" "$got" "$want"
  [ "$code" -eq 0 ] && { echo "PASS [${name}_exit0]"; pass=$((pass+1)); } || { echo "FAIL [${name}_exit0]: exit $code"; fail=$((fail+1)); }
}
refuse no_token "not logged: no log_token" "x" add build

refuse no_category "not logged: a journal entry needs a category" "x" --token tok add journal
refuse no_decision_category "not logged: a decision entry needs a category" "x" --token tok add decision
refuse bad_category "not logged: unknown category 'guess'" "x" --token tok add journal guess
refuse bad_kind "not logged: kind must be journal, decision or build" "x" --token tok add note
refuse multiline_decision "not logged: a decision is one line" $'one\ntwo' --token tok add decision judgment-call
refuse refs_on_journal "not logged: --refs is for a decision" "x" --token tok add journal judgment-call --refs 1
refuse bad_refs "not logged: --refs takes journal entry ids" "x" --token tok add decision judgment-call --refs 7,x
refuse empty_body "not logged: empty body" "   " --token tok add build
refuse too_long "not logged: body over 4096 bytes" "$(head -c 5000 /dev/zero | tr '\0' 'a')" --token tok add build
refuse bad_item "(log unavailable: read needs an issue or PR number" "" --token tok read abc
after="$(requests)"
[ "$before" = "$after" ] && { echo "PASS [refusals_send_nothing]"; pass=$((pass+1)); } || { echo "FAIL [refusals_send_nothing]: $((after-before)) sent"; fail=$((fail+1)); }

# 5b. The token is found in the session's first prompt; nobody retypes it.
TR="$WORK/transcript.jsonl"
{ echo '{"type":"user","message":{"content":"fire text. log_token=aaa.bbb_ccc-ddd (never post it)"}}'
  echo '{"type":"user","message":{"content":"later: log_token=other.tok"}}'; } >"$TR"
out="$(echo 'Commit: abc' | run WORK_LOG_ENDPOINT="$ENDPOINT" WORK_LOG_TRANSCRIPT="$TR" bash "$SCRIPT" add build)"
check token_from_prompt "$out" "logged: build"
last token_from_prompt_auth '.auth == "Bearer aaa.bbb_ccc-ddd"'
out="$(echo 'Commit: abc' | run WORK_LOG_ENDPOINT="$ENDPOINT" WORK_LOG_TRANSCRIPT="$TR" bash "$SCRIPT" --token tok add build)"
last token_flag_wins '.auth == "Bearer tok"'
echo '{"type":"user","message":{"content":"no token here"}}' >"$TR"
out="$(echo 'x' | run WORK_LOG_ENDPOINT="$ENDPOINT" WORK_LOG_TRANSCRIPT="$TR" bash "$SCRIPT" add build)"
check no_token_in_prompt "$out" "not logged: no log_token"

# 5c. No transcript named: only the newest session file is read, never an older one.
CFG="$WORK/cfg"; mkdir -p "$CFG/projects/x"
echo '{"type":"user","message":{"content":"log_token=fallback.tok"}}' >"$CFG/projects/x/s.jsonl"
out="$(echo 'x' | env -u WORK_LOG_TRANSCRIPT -u AGENT_OUTCOMES_TRANSCRIPT -u WORK_LOG_TOKEN WORK_LOG_ENDPOINT="$ENDPOINT" CLAUDE_CONFIG_DIR="$CFG" bash "$SCRIPT" add build)"
check newest_transcript_fallback "$out" "logged: build"
last newest_transcript_fallback_auth '.auth == "Bearer fallback.tok"'
touch -d '1 minute ago' "$CFG/projects/x/s.jsonl"
echo '{"type":"user","message":{"content":"no token here"}}' >"$CFG/projects/x/new.jsonl"
out="$(echo 'x' | env -u WORK_LOG_TRANSCRIPT -u AGENT_OUTCOMES_TRANSCRIPT -u WORK_LOG_TOKEN WORK_LOG_ENDPOINT="$ENDPOINT" CLAUDE_CONFIG_DIR="$CFG" bash "$SCRIPT" add build)"
check older_transcript_not_used "$out" "not logged: no log_token"
# 5d. Best effort, documented: a newer file with another token wins; a file past the 360-minute cutoff is ignored.
echo '{"type":"user","message":{"content":"log_token=other.session.tok"}}' >"$CFG/projects/x/newer.jsonl"
out="$(echo 'x' | env -u WORK_LOG_TRANSCRIPT -u AGENT_OUTCOMES_TRANSCRIPT -u WORK_LOG_TOKEN WORK_LOG_ENDPOINT="$ENDPOINT" CLAUDE_CONFIG_DIR="$CFG" bash "$SCRIPT" add build)"
last newest_wins_even_if_other_session '.auth == "Bearer other.session.tok"'
touch -d "7 hours ago" "$CFG"/projects/x/*.jsonl
out="$(echo 'x' | env -u WORK_LOG_TRANSCRIPT -u AGENT_OUTCOMES_TRANSCRIPT -u WORK_LOG_TOKEN WORK_LOG_ENDPOINT="$ENDPOINT" CLAUDE_CONFIG_DIR="$CFG" bash "$SCRIPT" add build)"
check stale_transcript_not_used "$out" "not logged: no log_token"

# 5e. A named transcript that doesn't exist fails; it never falls back to a guess.
out="$(echo 'x' | env -u WORK_LOG_TOKEN WORK_LOG_ENDPOINT="$ENDPOINT" WORK_LOG_TRANSCRIPT="$WORK/missing.jsonl" CLAUDE_CONFIG_DIR="$CFG" bash "$SCRIPT" add build)"
check named_transcript_missing "$out" "not found"

# 6. No endpoint configured: why, exit 0.
out="$(echo x | run bash "$SCRIPT" --token tok add build)"; code=$?
check no_endpoint "$out" "not logged: no endpoint"

# 7. The Worker says no: its answer is quoted, still exit 0.
out="$(echo x | run WORK_LOG_ENDPOINT="$ENDPOINT" bash "$SCRIPT" --token bad add build)"; code=$?
check refused_by_worker "$out" "not logged: the Worker answered 401"
[ "$code" -eq 0 ] && { echo "PASS [refused_exit0]"; pass=$((pass+1)); } || { echo "FAIL [refused_exit0]"; fail=$((fail+1)); }

# 8. The Worker unreachable: why, exit 0.
out="$(echo x | run WORK_LOG_ENDPOINT="http://127.0.0.1:1/log" bash "$SCRIPT" --token tok add build)"; code=$?
check unreachable "$out" "not logged: couldn't reach the Worker"
out="$(run WORK_LOG_ENDPOINT="http://127.0.0.1:1/log" bash "$SCRIPT" --token tok read 1)"
check unreachable_read "$out" "(log unavailable: couldn't reach the Worker"

# 9. --help / -h: usage on stdout, exit 0, no token or endpoint, nothing sent.
before="$(requests)"
for flag in --help -h; do
  out="$(run bash "$SCRIPT" "$flag")"; code=$?
  check "help_${flag}_usage" "$out" "Usage:"
  check "help_${flag}_forms" "$out" "add journal <category>"
  check "help_${flag}_read" "$out" "read <item>"
  check "help_${flag}_categories" "$out" "assumption, deviation, workaround, judgment-call"
  check "help_${flag}_refs" "$out" "--refs"
  check "help_${flag}_sources" "$out" "WORK_LOG_ENDPOINT"
  [ "$code" -eq 0 ] && { echo "PASS [help_${flag}_exit0]"; pass=$((pass+1)); } || { echo "FAIL [help_${flag}_exit0]: exit $code"; fail=$((fail+1)); }
done
# 9b. Same with the stub's endpoint set, so "sends nothing" is a real check: a
# script that posted on --help would reach the stub and show up in the count.
# --help / -h anywhere in the arguments, e.g. after --token or a subcommand.
for flag in --help -h; do
  out="$(run WORK_LOG_ENDPOINT="$ENDPOINT" bash "$SCRIPT" "$flag")"; code=$?
  check "help_endpoint_${flag}_usage" "$out" "Usage:"
  [ "$code" -eq 0 ] && { echo "PASS [help_endpoint_${flag}_exit0]"; pass=$((pass+1)); } || { echo "FAIL [help_endpoint_${flag}_exit0]: exit $code"; fail=$((fail+1)); }
done
for args in "--token t --help" "--token t -h" "--token t add --help" "--token t add journal --help"; do
  # shellcheck disable=SC2086
  out="$(run WORK_LOG_ENDPOINT="$ENDPOINT" WORK_LOG_TOKEN=tok bash "$SCRIPT" $args)"; code=$?
  check "help_after_[$args]_usage" "$out" "Usage:"
  [ "$code" -eq 0 ] && { echo "PASS [help_after_[$args]_exit0]"; pass=$((pass+1)); } || { echo "FAIL [help_after_[$args]_exit0]: exit $code"; fail=$((fail+1)); }
done
[ "$before" = "$(requests)" ] && { echo "PASS [help_sends_nothing]"; pass=$((pass+1)); } || { echo "FAIL [help_sends_nothing]"; fail=$((fail+1)); }

# 10. The write record (#608): ok / failed lines keyed by a hash of the token, never the token.
REC="$WORK/rec"; rm -rf "$REC"
echo x | run AGENT_OUTCOMES_STATE="$REC" WORK_LOG_ENDPOINT="$ENDPOINT" bash "$SCRIPT" --token tok add build >/dev/null
echo x | run AGENT_OUTCOMES_STATE="$REC" WORK_LOG_ENDPOINT="$ENDPOINT" bash "$SCRIPT" --token bad add build >/dev/null
echo x | run AGENT_OUTCOMES_STATE="$REC" WORK_LOG_ENDPOINT="$ENDPOINT" bash "$SCRIPT" --token tok add journal judgment-call >/dev/null
echo x | run AGENT_OUTCOMES_STATE="$REC" WORK_LOG_ENDPOINT="$ENDPOINT" bash "$SCRIPT" --token tok add journal nonsense >/dev/null
KEY="$(printf '%s' tok | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-32 | tr -c 'A-Za-z0-9\n' '_')"
BKEY="$(printf '%s' bad | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-32 | tr -c 'A-Za-z0-9\n' '_')"
check record_ok "$(cat "$REC/worklog-$KEY" 2>/dev/null)" "ok build"
check record_ok_journal "$(cat "$REC/worklog-$KEY" 2>/dev/null)" "ok journal"
if grep -q "unknown category" "$REC/worklog-$KEY" 2>/dev/null; then echo "FAIL [record_validation_not_recorded]"; fail=$((fail+1)); else echo "PASS [record_validation_not_recorded]"; pass=$((pass+1)); fi
# an empty build body is the agent's own error: nothing recorded, so the gate stays closed
echo "" | run AGENT_OUTCOMES_STATE="$REC" WORK_LOG_ENDPOINT="$ENDPOINT" bash "$SCRIPT" --token empt add build >/dev/null
EKEY="$(printf '%s' empt | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-32 | tr -c 'A-Za-z0-9\n' '_')"
if [ ! -e "$REC/worklog-$EKEY" ]; then echo "PASS [record_empty_body_not_recorded]"; pass=$((pass+1)); else echo "FAIL [record_empty_body_not_recorded]"; fail=$((fail+1)); fi
# no token, but a transcript naming the run: the failure goes to a pre-token file keyed by the run line
RUNL="route=issue-build-loop repo=o/r number=7"
jq -cn --arg c "$RUNL" '{type:"user", message:{content:$c}}' >"$WORK/notok.jsonl"
echo x | run AGENT_OUTCOMES_STATE="$REC" WORK_LOG_ENDPOINT="$ENDPOINT" WORK_LOG_TRANSCRIPT="$WORK/notok.jsonl" bash "$SCRIPT" add build >/dev/null
RKEY="$(printf '%s' "$RUNL" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-32 | tr -c 'A-Za-z0-9\n' '_')"
check record_pretoken "$(cat "$REC/worklog-pretoken-$RKEY" 2>/dev/null)" "failed build: no log_token"
# an agent's fire text (`route=agent agent=<id> ...`): the run line keys without the agent part
AGENTL="route=agent repo=o/r number=5"
jq -cn '{type:"user", message:{content:"route=agent agent=made-up repo=o/r number=5"}}' >"$WORK/agentrun.jsonl"
echo x | run AGENT_OUTCOMES_STATE="$REC" WORK_LOG_ENDPOINT="$ENDPOINT" WORK_LOG_TRANSCRIPT="$WORK/agentrun.jsonl" bash "$SCRIPT" add build >/dev/null
AKEY="$(printf '%s' "$AGENTL" | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-32 | tr -c 'A-Za-z0-9\n' '_')"
check record_pretoken_agent_fire "$(cat "$REC/worklog-pretoken-$AKEY" 2>/dev/null)" "failed build: no log_token"
# a transcript that exists but names no run: nothing is recorded either
printf '%s\n' '{"type":"user","message":{"content":"hello"}}' >"$WORK/norun.jsonl"
REC3="$WORK/rec3"; rm -rf "$REC3"
echo x | run AGENT_OUTCOMES_STATE="$REC3" WORK_LOG_ENDPOINT="$ENDPOINT" WORK_LOG_TRANSCRIPT="$WORK/norun.jsonl" bash "$SCRIPT" add build >/dev/null
if [ ! -e "$REC3" ] || [ -z "$(ls "$REC3")" ]; then echo "PASS [record_pretoken_transcript_names_no_run]"; pass=$((pass+1)); else echo "FAIL [record_pretoken_transcript_names_no_run]"; fail=$((fail+1)); fi
# no WORK_LOG_TRANSCRIPT: the newest transcript in the config dir names the run (no token)
CFG="$WORK/cfg-newest"; rm -rf "$CFG"; mkdir -p "$CFG/projects/x"
cp "$WORK/notok.jsonl" "$CFG/projects/x/s.jsonl"
REC4="$WORK/rec4"; rm -rf "$REC4"
echo x | env -u WORK_LOG_ENDPOINT -u AGENT_OUTCOMES_ENDPOINT -u WORK_LOG_TOKEN -u WORK_LOG_TRANSCRIPT -u AGENT_OUTCOMES_TRANSCRIPT CLAUDE_CONFIG_DIR="$CFG" AGENT_OUTCOMES_STATE="$REC4" WORK_LOG_ENDPOINT="$ENDPOINT" bash "$SCRIPT" add build >/dev/null 2>&1
check record_pretoken_newest_transcript "$(cat "$REC4/worklog-pretoken-$RKEY" 2>/dev/null)" "failed build: no log_token"
# no jq on PATH: the failure is still recorded (the run line is read with grep)
REC5="$WORK/rec5"; rm -rf "$REC5"; NOJQ="$WORK/nojq-bin"; rm -rf "$NOJQ"; mkdir -p "$NOJQ"
for b in bash sh grep sed head cut tr cat mkdir sha256sum shasum cksum printf find ls env dirname date curl; do p="$(command -v $b 2>/dev/null)" && ln -s "$p" "$NOJQ/$b"; done
echo x | run PATH="$NOJQ" AGENT_OUTCOMES_STATE="$REC5" WORK_LOG_ENDPOINT="$ENDPOINT" WORK_LOG_TRANSCRIPT="$WORK/notok.jsonl" "$NOJQ/bash" "$SCRIPT" add build >/dev/null 2>&1
check record_pretoken_no_jq "$(cat "$REC5/worklog-pretoken-$RKEY" 2>/dev/null)" "failed build"
# a known token and no jq / no curl: recorded under the token's hash, and the gate then opens
for tool in jq curl; do
  RECT="$WORK/rec-no-$tool"; rm -rf "$RECT"; NOT="$WORK/no-$tool-bin"; rm -rf "$NOT"; mkdir -p "$NOT"
  for b in bash sh grep sed head cut tr cat mkdir sha256sum shasum cksum printf find ls env dirname date jq curl wc awk; do
    [ "$b" = "$tool" ] && continue
    p="$(command -v $b 2>/dev/null)" && ln -s "$p" "$NOT/$b"
  done
  echo x | run PATH="$NOT" AGENT_OUTCOMES_STATE="$RECT" WORK_LOG_ENDPOINT="$ENDPOINT" "$NOT/bash" "$SCRIPT" --token tok add build >/dev/null 2>&1
  check "record_known_token_no_$tool" "$(cat "$RECT/worklog-$KEY" 2>/dev/null)" "failed build: $tool not available"
done
# no transcript at all: nothing names a run, so nothing is recorded
REC2="$WORK/rec2"; rm -rf "$REC2"
echo x | run AGENT_OUTCOMES_STATE="$REC2" WORK_LOG_ENDPOINT="$ENDPOINT" WORK_LOG_TRANSCRIPT="$WORK/missing.jsonl" bash "$SCRIPT" add build >/dev/null
if [ ! -e "$REC2" ] || [ -z "$(ls "$REC2")" ]; then echo "PASS [record_pretoken_no_run_not_recorded]"; pass=$((pass+1)); else echo "FAIL [record_pretoken_no_run_not_recorded]"; fail=$((fail+1)); fi
check record_failed "$(cat "$REC/worklog-$BKEY" 2>/dev/null)" "failed build: the Worker answered 401"
check record_no_token_in_state "$(ls "$REC")" "worklog-"
# the state dir holds hashes only: no file name has a token, and no file's text has one
# outside the "failed build: ..." reason (which quotes the Worker's answer, not the token)
names="$(ls "$REC")"
if printf '%s\n' "$names" | grep -q -E '(tok|bad|unreach|empt)$'; then echo "FAIL [record_hash_only]: a name carries a token"; fail=$((fail+1)); else echo "PASS [record_hash_only]"; pass=$((pass+1)); fi
if sed -e 's/^failed [a-z]*: .*$//' "$REC"/worklog-* | grep -q -E 'tok|bad|unreach|empt'; then echo "FAIL [record_hash_only_content]"; fail=$((fail+1)); else echo "PASS [record_hash_only_content]"; pass=$((pass+1)); fi
out="$(echo x | run AGENT_OUTCOMES_STATE="$REC" WORK_LOG_ENDPOINT="http://127.0.0.1:1/log" bash "$SCRIPT" --token unreach add build)"; code=$?
UKEY="$(printf '%s' unreach | { sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-32 | tr -c 'A-Za-z0-9\n' '_')"
check record_unreachable "$(cat "$REC/worklog-$UKEY" 2>/dev/null)" "failed build: couldn't reach the Worker"
[ "$code" -eq 0 ] && { echo "PASS [record_exit0]"; pass=$((pass+1)); } || { echo "FAIL [record_exit0]"; fail=$((fail+1)); }

echo "work-log tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
