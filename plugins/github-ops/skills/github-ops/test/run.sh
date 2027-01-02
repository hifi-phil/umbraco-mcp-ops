#!/usr/bin/env bash
#
# Tests for push-branch.sh against a throwaway local "origin" (a bare repo): it pushes the
# current branch, and refuses everything else. Hermetic: no network. Requires git.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/../scripts/push-branch.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
pass=0 fail=0

ok() { echo "PASS [$1]"; pass=$((pass + 1)); }
no() { echo "FAIL [$1]: $2"; fail=$((fail + 1)); }

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
git init -q --bare "$WORK/origin.git"
git init -q -b main "$WORK/repo"
R="$WORK/repo"
git -C "$R" remote add origin "$WORK/origin.git"
git -C "$R" commit -q --allow-empty -m init
git -C "$R" push -q origin main
remote_sha() { git -C "$WORK/origin.git" rev-parse --verify --quiet "refs/heads/$1"; }

# 1. A work branch: pushed, upstream set.
git -C "$R" switch -q -c fix/thing
git -C "$R" commit -q --allow-empty -m one
if bash "$SCRIPT" -C "$R" >/dev/null 2>&1 && [ "$(remote_sha fix/thing)" = "$(git -C "$R" rev-parse HEAD)" ]; then ok pushes_current_branch; else no pushes_current_branch "not on origin"; fi
[ "$(git -C "$R" rev-parse --abbrev-ref '@{u}' 2>/dev/null)" = "origin/fix/thing" ] && ok sets_upstream || no sets_upstream "no upstream"

# 1b. On success, one line says what was pushed: branch, remote branch, short SHA.
git -C "$R" commit -q --allow-empty -m one-b
out="$(bash "$SCRIPT" -C "$R" 2>/dev/null)"; code=$?
want="push-branch: pushed fix/thing -> origin/fix/thing at $(git -C "$R" rev-parse --short HEAD)"
[ "$code" -eq 0 ] && [ "$(printf '%s\n' "$out" | grep -c '^push-branch: pushed ')" -eq 1 ] && [[ "$out" == *"$want" ]] && ok says_what_pushed || no says_what_pushed "code=$code out=$out"

# 2. A later commit: pushed as a fast-forward.
git -C "$R" commit -q --allow-empty -m two
bash "$SCRIPT" -C "$R" >/dev/null 2>&1 && [ "$(remote_sha fix/thing)" = "$(git -C "$R" rev-parse HEAD)" ] && ok fast_forward || no fast_forward "second push failed"

# 3. Diverged from origin (history rewritten): refused, origin untouched.
before="$(remote_sha fix/thing)"
git -C "$R" reset -q --hard HEAD~1 && git -C "$R" commit -q --allow-empty -m rewritten
out="$(bash "$SCRIPT" -C "$R" 2>&1)" && no no_force "a diverged push went through" || { [ "$(remote_sha fix/thing)" = "$before" ] && [[ "$out" == *"push-branch: push of 'fix/thing' failed"* ]] && [[ "$out" != *"push-branch: pushed "* ]] && ok no_force || no no_force "origin changed or no failure message: $out"; }

# 3a. The rejection says how to recover, and following it gets the push through.
git -C "$R" reset -q --hard "$before" && git -C "$R" commit -q --allow-empty -m local-only
git -C "$R" clone -q "$WORK/origin.git" "$WORK/other" 2>/dev/null
git -C "$WORK/other" switch -q fix/thing && git -C "$WORK/other" commit -q --allow-empty -m remote-only && git -C "$WORK/other" push -q origin fix/thing
out="$(bash "$SCRIPT" -C "$R" 2>&1)" && no recovery_nonff "push should have been rejected" || {
  [[ "$out" == *"git merge --no-edit FETCH_HEAD"* ]] && [[ "$out" == *"never use --force"* ]] && ok recovery_nonff_message || no recovery_nonff_message "$out"
  git -C "$R" fetch -q origin fix/thing && git -C "$R" merge -q --no-edit FETCH_HEAD && bash "$SCRIPT" -C "$R" >/dev/null 2>&1 \
    && [ "$(remote_sha fix/thing)" = "$(git -C "$R" rev-parse HEAD)" ] && ok recovery_nonff_lands || no recovery_nonff_lands "merge+push failed"
}

# 3c. Origin moved again while the tracking ref is stale: same recovery, and it lands.
git -C "$WORK/other" pull -q origin fix/thing 2>/dev/null
git -C "$WORK/other" commit -q --allow-empty -m moved && git -C "$WORK/other" push -q origin fix/thing
git -C "$R" commit -q --allow-empty -m stale-local
out="$(bash "$SCRIPT" -C "$R" 2>&1)" && no recovery_stale "push should have been rejected" || {
  [[ "$out" == *"git merge --no-edit FETCH_HEAD"* ]] && ok recovery_stale_message || no recovery_stale_message "$out"
  git -C "$R" fetch -q origin fix/thing && git -C "$R" merge -q --no-edit FETCH_HEAD && bash "$SCRIPT" -C "$R" >/dev/null 2>&1 \
    && [ "$(remote_sha fix/thing)" = "$(git -C "$R" rev-parse HEAD)" ] && ok recovery_stale_lands || no recovery_stale_lands "merge+push failed"
}

# 3d. Unrelated history on the remote branch: says to use a new branch name, and that lands.
git -C "$WORK/other" switch -q --orphan harness && git -C "$WORK/other" commit -q --allow-empty -m unrelated && git -C "$WORK/other" push -q origin harness:claude/pre
git -C "$R" switch -q -c claude/pre && git -C "$R" commit -q --allow-empty -m mine
out="$(bash "$SCRIPT" -C "$R" 2>&1)" && no recovery_unrelated "push should have been rejected" || {
  [[ "$out" == *"unrelated history"* ]] && [[ "$out" == *"git switch -c claude/pre-"* ]] && ok recovery_unrelated_message || no recovery_unrelated_message "$out"
  git -C "$R" switch -q -c claude/pre-new && bash "$SCRIPT" -C "$R" >/dev/null 2>&1 && [ -n "$(remote_sha claude/pre-new)" ] && ok recovery_unrelated_lands || no recovery_unrelated_lands "new-branch push failed"
}
git -C "$R" switch -q fix/thing
git -C "$R" reset -q --hard "$(remote_sha fix/thing)"

# 3e. Rejected while origin is NOT ahead (a pre-receive hook): no merge advice.
git -C "$R" switch -q fix/thing && git -C "$R" reset -q --hard "$(remote_sha fix/thing)" && git -C "$R" commit -q --allow-empty -m hooked
printf '#!/bin/sh\necho nope >&2\nexit 1\n' > "$WORK/origin.git/hooks/pre-receive" && chmod +x "$WORK/origin.git/hooks/pre-receive"
out="$(bash "$SCRIPT" -C "$R" 2>&1)" && no recovery_hook "push should have been rejected" || {
  [[ "$out" == *"isn't a divergence"* ]] && [[ "$out" != *"git merge --no-edit"* ]] && ok recovery_not_ahead_message || no recovery_not_ahead_message "$out"
}
rm -f "$WORK/origin.git/hooks/pre-receive"
git -C "$R" reset -q --hard "$(remote_sha fix/thing)"

# 3f. Shallow clone with related history: never called "unrelated".
git clone -q --depth 1 --branch fix/thing "file://$WORK/origin.git" "$WORK/shallow" 2>/dev/null
git -C "$WORK/shallow" commit -q --allow-empty -m shallow-local
git -C "$WORK/other" switch -q fix/thing 2>/dev/null; git -C "$WORK/other" pull -q --no-edit origin fix/thing 2>/dev/null
git -C "$WORK/other" commit -q --allow-empty -m ahead && git -C "$WORK/other" push -q origin fix/thing
out="$(bash "$SCRIPT" -C "$WORK/shallow" 2>&1)" && no recovery_shallow "push should have been rejected" || {
  [[ "$out" != *"unrelated history"* ]] && [[ "$out" == *"git merge --no-edit FETCH_HEAD"* ]] && ok recovery_shallow_related || no recovery_shallow_related "$out"
}

# 3b. A failed push (origin gone): non-zero, a reason, and no "pushed" line. Reset onto
# origin first so the push would otherwise be a plain fast-forward.
git -C "$R" fetch -q origin fix/thing
git -C "$R" reset -q --hard "$(remote_sha fix/thing)" && git -C "$R" commit -q --allow-empty -m three
mv "$WORK/origin.git" "$WORK/origin.gone"
out="$(bash "$SCRIPT" -C "$R" 2>&1)"; code=$?
mv "$WORK/origin.gone" "$WORK/origin.git"
[ "$code" -ne 0 ] && [[ "$out" == *"push-branch: push of 'fix/thing' failed"* ]] && [[ "$out" != *"push-branch: pushed "* ]] && ok failed_push_reports || no failed_push_reports "code=$code out=$out"

# 4. main and dev: refused, nothing sent.
for b in main dev; do
  git -C "$R" switch -q "$b" 2>/dev/null || git -C "$R" switch -q -c "$b"
  git -C "$R" commit -q --allow-empty -m "on $b"
  before="$(remote_sha "$b")"
  out="$(bash "$SCRIPT" -C "$R" 2>&1)"; code=$?
  if [ "$code" -ne 0 ] && [[ "$out" == *"protected"* ]] && [ "$(remote_sha "$b")" = "$before" ]; then ok "refuses_$b"; else no "refuses_$b" "code=$code out=$out"; fi
done

# 5. Any other argument (a refspec, --force, --delete, --mirror): refused, nothing sent.
git -C "$R" switch -q fix/thing
for args in "--force" "origin +main" "--delete fix/thing" "--mirror" "origin :fix/thing"; do
  # shellcheck disable=SC2086
  out="$(bash "$SCRIPT" -C "$R" $args 2>&1)"; code=$?
  [ "$code" -ne 0 ] && [[ "$out" == *"takes no arguments"* ]] && ok "refuses '$args'" || no "refuses '$args'" "code=$code"
done
[ -n "$(remote_sha fix/thing)" ] && ok branch_not_deleted || no branch_not_deleted "fix/thing gone"

# 6. Detached HEAD: refused.
git -C "$R" switch -q --detach HEAD
out="$(bash "$SCRIPT" -C "$R" 2>&1)"; code=$?
[ "$code" -ne 0 ] && [[ "$out" == *"not on a branch"* ]] && ok refuses_detached || no refuses_detached "code=$code"

# 7. Base-branch check: with origin/dev ahead of main, a branch cut from main is refused.
B="$WORK/base"; git init -q --bare "$B/o.git" 2>/dev/null || { mkdir -p "$B"; git init -q --bare "$B/o.git"; }
git init -q -b main "$B/r"; BR="$B/r"
git -C "$BR" remote add origin "$B/o.git"
git -C "$BR" commit -q --allow-empty -m m0 && git -C "$BR" push -q origin main
rsha() { git -C "$B/o.git" rev-parse --verify --quiet "refs/heads/$1"; }
# 7a. no dev on origin: pushed as before.
git -C "$BR" switch -q -c fix/nodev && git -C "$BR" commit -q --allow-empty -m w
bash "$SCRIPT" -C "$BR" >/dev/null 2>&1 && [ -n "$(rsha fix/nodev)" ] && ok base_no_dev_pushes || no base_no_dev_pushes "not pushed"
# dev == main: pushed.
git -C "$BR" push -q origin main:dev
git -C "$BR" switch -q main && git -C "$BR" switch -q -c fix/same && git -C "$BR" commit -q --allow-empty -m w
bash "$SCRIPT" -C "$BR" >/dev/null 2>&1 && [ -n "$(rsha fix/same)" ] && ok base_dev_equals_main_pushes || no base_dev_equals_main_pushes "not pushed"
# dev moves ahead.
git -C "$BR" switch -q -c dev-work main && git -C "$BR" commit -q --allow-empty -m d1 && git -C "$BR" push -q origin dev-work:dev
OLDDEV="$(git -C "$BR" rev-parse HEAD)"
git -C "$BR" commit -q --allow-empty -m d2 && git -C "$BR" push -q origin dev-work:dev
# 7b. cut from main: refused, recovery printed, nothing pushed.
git -C "$BR" switch -q main && git -C "$BR" switch -q -c fix/frommain && git -C "$BR" commit -q --allow-empty -m w
out="$(bash "$SCRIPT" -C "$BR" 2>&1)" && no base_main_refused "push went through" || {
  [ -z "$(rsha fix/frommain)" ] && [[ "$out" == *"git switch -c <new-branch> origin/dev"* ]] && [[ "$out" == *"git fetch origin dev && git merge --no-edit origin/dev"* ]] && [[ "$out" == *"needs a person"* ]] && [[ "$out" != *"--force"* ]] && ok base_main_refused || no base_main_refused "$out"
  # recovery by merging origin/dev lands
  git -C "$BR" merge -q --no-edit origin/dev && bash "$SCRIPT" -C "$BR" >/dev/null 2>&1 && [ -n "$(rsha fix/frommain)" ] && ok base_main_recovery_lands || no base_main_recovery_lands "merge+push failed"
}
# 7c. cut from dev tip: pushed.
git -C "$BR" switch -q -c fix/fromdev origin/dev && git -C "$BR" commit -q --allow-empty -m w
bash "$SCRIPT" -C "$BR" >/dev/null 2>&1 && [ -n "$(rsha fix/fromdev)" ] && ok base_from_dev_pushes || no base_from_dev_pushes "not pushed"
# 7d. cut from an older dev commit while dev moved on: pushed.
git -C "$BR" switch -q -c fix/olddev "$OLDDEV" && git -C "$BR" commit -q --allow-empty -m w
bash "$SCRIPT" -C "$BR" >/dev/null 2>&1 && [ -n "$(rsha fix/olddev)" ] && ok base_older_dev_pushes || no base_older_dev_pushes "not pushed"
# 7e. v18/ branch: checked against v18/dev.
git -C "$BR" push -q origin main:v18/main main:v18/dev
git -C "$BR" switch -q -c vd main && git -C "$BR" commit -q --allow-empty -m v1 && git -C "$BR" push -q origin vd:v18/dev
git -C "$BR" switch -q main && git -C "$BR" switch -q -c v18/frommain && git -C "$BR" commit -q --allow-empty -m w
out="$(bash "$SCRIPT" -C "$BR" 2>&1)" && no base_v18_refused "push went through" || { [[ "$out" == *"origin/v18/dev"* ]] && [ -z "$(rsha v18/frommain)" ] && ok base_v18_refused || no base_v18_refused "$out"; }
git -C "$BR" switch -q -c v18/fromdev origin/v18/dev && git -C "$BR" commit -q --allow-empty -m w
bash "$SCRIPT" -C "$BR" >/dev/null 2>&1 && [ -n "$(rsha v18/fromdev)" ] && ok base_v18_from_dev_pushes || no base_v18_from_dev_pushes "not pushed"

# 7f. released dev commit: main merges d1, dev moves on. A branch cut from d1 is refused;
# merging origin/dev clears it.
git -C "$BR" switch -q -c rel main && git -C "$BR" merge -q --no-edit "$OLDDEV" && git -C "$BR" push -q origin rel:main
git -C "$BR" switch -q -c fix/released "$OLDDEV" && git -C "$BR" commit -q --allow-empty -m w
out="$(bash "$SCRIPT" -C "$BR" 2>&1)" && no base_released_dev_refused "push went through" || {
  [ -z "$(rsha fix/released)" ] && [[ "$out" == *"origin/dev"* ]] && ok base_released_dev_refused || no base_released_dev_refused "$out"
  git -C "$BR" merge -q --no-edit origin/dev && bash "$SCRIPT" -C "$BR" >/dev/null 2>&1 && [ -n "$(rsha fix/released)" ] && ok base_released_dev_recovery_lands || no base_released_dev_recovery_lands "merge+push failed"
}
# 7g. dev behind main (fully inside it): a branch cut from main is pushed.
C="$WORK/behind"; mkdir -p "$C"; git init -q --bare "$C/o.git"; git init -q -b main "$C/r"; CR="$C/r"
git -C "$CR" remote add origin "$C/o.git"
git -C "$CR" commit -q --allow-empty -m m0 && git -C "$CR" push -q origin main && git -C "$CR" push -q origin main:dev
git -C "$CR" commit -q --allow-empty -m m1 && git -C "$CR" push -q origin main
git -C "$CR" switch -q -c fix/behind && git -C "$CR" commit -q --allow-empty -m w
bash "$SCRIPT" -C "$CR" >/dev/null 2>&1 && [ -n "$(git -C "$C/o.git" rev-parse --verify --quiet refs/heads/fix/behind)" ] && ok base_dev_behind_main_pushes || no base_dev_behind_main_pushes "not pushed"
# 7h. fail open with a note: dev exists but main cannot be fetched (deleted on origin after dev was seen).
D="$WORK/failopen"; mkdir -p "$D"; git init -q --bare "$D/o.git"; git init -q -b trunk "$D/r"; DR="$D/r"
git -C "$DR" remote add origin "$D/o.git"
git -C "$DR" commit -q --allow-empty -m t0 && git -C "$DR" push -q origin trunk:dev
git -C "$DR" switch -q -c fix/nomain && git -C "$DR" commit -q --allow-empty -m w
out="$(bash "$SCRIPT" -C "$DR" 2>&1)"; code=$?
[ "$code" -eq 0 ] && [[ "$out" == *"couldn't check 'fix/nomain' against origin/dev"* ]] && [ -n "$(git -C "$D/o.git" rev-parse --verify --quiet refs/heads/fix/nomain)" ] && ok base_fetch_fail_open_note || no base_fetch_fail_open_note "code=$code out=$out"

# 7i. shallow clone of a branch cut from main (dev ahead): deepened, then refused; merge recovers.
S="$WORK/shal"
git -C "$B/r" switch -q main && git -C "$B/r" switch -q -c fix/shallowmain && git -C "$B/r" commit -q --allow-empty -m w && git -C "$B/r" push -q origin fix/shallowmain
git clone -q --depth 1 --branch fix/shallowmain "file://$B/o.git" "$S" 2>/dev/null
git -C "$S" commit -q --allow-empty -m w2
[ "$(git -C "$S" rev-parse --is-shallow-repository)" = "true" ] || no base_shallow_setup "clone not shallow"
git -C "$B/r" switch -q -c fix/shallowrefused main && git -C "$B/r" commit -q --allow-empty -m w
git -C "$S" switch -q -c fix/shallowrefused
out="$(bash "$SCRIPT" -C "$S" 2>&1)" && no base_shallow_refused "push went through: $out" || {
  [ -z "$(rsha fix/shallowrefused)" ] && [[ "$out" == *"cut from main"* ]] && ok base_shallow_refused || no base_shallow_refused "$out"
  git -C "$S" merge -q --no-edit origin/dev && bash "$SCRIPT" -C "$S" >/dev/null 2>&1 && [ -n "$(rsha fix/shallowrefused)" ] && ok base_shallow_recovery_lands || no base_shallow_recovery_lands "merge+push failed"
}
# 7j. shallow clone where deepening fails: pushed with the note.
S2="$WORK/shal2"; git clone -q --depth 1 --branch main "file://$B/o.git" "$S2" 2>/dev/null
git -C "$S2" switch -q -c fix/shallowfail && git -C "$S2" commit -q --allow-empty -m w
# a git wrapper that fails any fetch --unshallow
mkdir -p "$WORK/fakebin"; REALGIT="$(command -v git)"
printf '#!/bin/sh\ncase " $* " in *" --unshallow "*) exit 1;; esac\nexec %s "$@"\n' "$REALGIT" > "$WORK/fakebin/git"; chmod +x "$WORK/fakebin/git"
out="$(PATH="$WORK/fakebin:$PATH" bash "$SCRIPT" -C "$S2" 2>&1)"; code=$?
[ "$code" -eq 0 ] && [[ "$out" == *"deepening failed"* ]] && [ -n "$(rsha fix/shallowfail)" ] && ok base_shallow_deepen_fail_note || no base_shallow_deepen_fail_note "code=$code out=$out"

# 8. pre-push-guard.sh (#649), installed as the repo's hooks path. A fake ssh serves the
#    "network" remote from a local bare repo, so the hook sees an ssh:// URL with no network.
GUARD="$HERE/../scripts/pre-push-guard.sh"
P="$WORK/guard"; mkdir -p "$P/hooks" "$P/bin"
cp "$GUARD" "$P/hooks/pre-push"; chmod +x "$P/hooks/pre-push"
git init -q --bare "$P/net.git"; git init -q --bare "$P/local.git"
printf '#!/bin/sh\nexec git-receive-pack "%s"\n' "$P/net.git" > "$P/bin/ssh"; chmod +x "$P/bin/ssh"
export GIT_SSH_COMMAND="$P/bin/ssh"
git init -q -b main "$P/w"; W="$P/w"
git -C "$W" config core.hooksPath "$P/hooks"
git -C "$W" remote add origin "ssh://git@example.invalid/acme/repo.git"
git -C "$W" remote add bare "$P/local.git"
git -C "$W" remote add bareurl "file://$P/local.git"
git -C "$W" commit -q --allow-empty -m init
git -C "$W" switch -q -c claude/guard-test && git -C "$W" commit -q --allow-empty -m w
nsha() { git -C "$P/net.git" rev-parse --verify --quiet "refs/heads/$1"; }
refused() { # refused <name> <command...>: exits non-zero, names push-branch.sh, origin unchanged
  local name="$1"; shift; local out
  out="$("$@" 2>&1)" && { no "$name" "push went through: $out"; return; }
  [[ "$out" == *"push-branch.sh"* ]] && [ -z "$(nsha claude/guard-test)" ] && ok "$name" || no "$name" "$out"
}
out="$(git -C "$W" push origin claude/guard-test 2>&1)"; [[ "$out" == *"command of its own"* && "$out" == *"no rename or delete"* ]] && ok guard_message_says_run_alone || no guard_message_says_run_alone "$out"
refused guard_refuses_plain_push git -C "$W" push origin claude/guard-test
refused guard_refuses_dash_u bash -c "cd '$W' && git push -u origin claude/guard-test"
refused guard_refuses_force_with_lease git -C "$W" push --force-with-lease origin claude/guard-test
refused guard_refuses_dash_c_config git -C "$W" -c push.default=current push origin
for u in "https://github.com/acme/repo.git" "git@github.com:acme/repo.git" "ssh://git@github.com/acme/repo.git"; do
  bash "$GUARD" origin "$u" </dev/null >/dev/null 2>&1 && no "guard_refuses_url:$u" "allowed" || ok "guard_refuses_url:$u"
done
git -C "$W" push -q bare claude/guard-test 2>/dev/null && ok guard_allows_local_path || no guard_allows_local_path "refused"
git -C "$W" commit -q --allow-empty -m w2
git -C "$W" push -q bareurl claude/guard-test 2>/dev/null && ok guard_allows_file_url || no guard_allows_file_url "refused"
bash "$GUARD" bare ./rel.git </dev/null >/dev/null 2>&1 && bash "$GUARD" bare ../rel.git </dev/null >/dev/null 2>&1 && ok guard_allows_relative_paths || no guard_allows_relative_paths "refused"
git -C "$W" log --grep push -q >/dev/null 2>&1; [ -z "$(nsha claude/guard-test)" ] && ok guard_ignores_lookalike || no guard_ignores_lookalike "pushed"
# push-branch.sh's own push goes through the guard (it sets PUSH_BRANCH_SH=1).
out="$(bash "$SCRIPT" -C "$W" 2>&1)" && [ "$(nsha claude/guard-test)" = "$(git -C "$W" rev-parse HEAD)" ] && ok guard_allows_push_branch || no guard_allows_push_branch "$out"
# The repo's own pre-push hook still runs (a global hooks path would hide it otherwise).
printf '#!/bin/sh\necho own-hook-ran >&2\nexit 1\n' > "$W/.git/hooks/pre-push"; chmod +x "$W/.git/hooks/pre-push"
git -C "$W" commit -q --allow-empty -m w3
out="$(git -C "$W" push bare claude/guard-test 2>&1)" && no guard_runs_repo_hook "push went through" || { [[ "$out" == *own-hook-ran* ]] && ok guard_runs_repo_hook || no guard_runs_repo_hook "$out"; }
rm -f "$W/.git/hooks/pre-push"; unset GIT_SSH_COMMAND

echo "push-branch tests: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
