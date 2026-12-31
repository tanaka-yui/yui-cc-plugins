#!/usr/bin/env bash
# SKILL.md の block が jq で読んでいた状態を 1 行で返す入口（設計 6 章）。**読むだけで何も書かない**ことと、
# 読めないものを「無い」と取り違えないこと（integration / mailbox / accounts は exit 1 で言う）を確かめる。
set -uo pipefail
P="$(cd "$(dirname "$0")/.." && pwd)"
STATE_TS="$P/bin/orca-state.ts"
fails=0; ok() { echo "PASS: $1"; }; fail() { echo "FAIL: $1"; fails=$((fails+1)); }

setup() {
  ORCA_STUB_DIR=$(mktemp -d); export ORCA_STUB_DIR ORCA_BIN="$P/test/lib/orca-stub.sh"
  : > "$ORCA_STUB_DIR/calls.log"
  SD=$(mktemp -d); mkdir -p "$SD/roles/design"
}
teardown() { rm -rf "$ORCA_STUB_DIR" "$SD"; unset ORCA_STUB_DIR ORCA_BIN; }
st() { node "$STATE_TS" "$@"; }

# OS1: 使用法の誤りは exit 2（読めない 1 と区別する）
setup; bad=""
st >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [no-command]"
st bogus --status-dir "$SD" >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [unknown-command]"
st wait-stamp >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [no-status-dir]"
st design-status --status-dir "$SD" --bogus >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [unknown-flag]"
st accounts --status-dir "$SD" >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [accounts-flag]"
[[ -z "$bad" ]] && ok "OS1 使用法の誤りは 2" || fail "OS1:$bad"; teardown

# OS2: wait-stamp は Step 3 の jq と同じ 1 行を出す（age は 今 − beat、window は window_ms / 1000）
setup
printf '{"pid":1,"beat":%s,"window_ms":300000}\n' "$(( $(date +%s) - 42 ))" > "$SD/wait.json"
out=$(st wait-stamp --status-dir "$SD"); rc=$?
age=$(sed -n 's/^age=\([0-9][0-9]*\)s window=300s$/\1/p' <<<"$out")
[[ "$rc" -eq 0 && -n "$age" && "$age" -ge 42 && "$age" -le 47 ]] \
  && ok "OS2 wait-stamp は age と window を出す" || fail "OS2 (rc=$rc out=$out)"; teardown

# OS3: window は jq と同じく小数のまま出す（テストでは 1500 ms などの短い窓を使う）
setup
printf '{"pid":1,"beat":%s,"window_ms":1500}\n' "$(date +%s)" > "$SD/wait.json"
[[ "$(st wait-stamp --status-dir "$SD")" == *' window=1.5s' ]] \
  && ok "OS3 window の小数を jq と同じ形で出す" || fail "OS3"; teardown

# OS4: 鼓動が無い・壊れている・数でないときは、jq が失敗したときと同じ文を出して exit 0
setup; bad=""
[[ "$(st wait-stamp --status-dir "$SD")" == 'no wait has ever stamped this task' ]] || bad="$bad [absent]"
printf '{' > "$SD/wait.json"
[[ "$(st wait-stamp --status-dir "$SD")" == 'no wait has ever stamped this task' ]] || bad="$bad [broken]"
printf '{"beat":"123","window_ms":300000}\n' > "$SD/wait.json"
[[ "$(st wait-stamp --status-dir "$SD")" == 'no wait has ever stamped this task' ]] || bad="$bad [string-beat]"
printf '{"beat":123}\n' > "$SD/wait.json"
out=$(st wait-stamp --status-dir "$SD"); rc=$?
[[ "$rc" -eq 0 && "$out" == 'no wait has ever stamped this task' ]] || bad="$bad [no-window]"
[[ -z "$bad" ]] && ok "OS4 読めない鼓動は「無い」と言う" || fail "OS4:$bad"; teardown

# OS5: ★ **design-status は stopped.json を status より先に見る。**ユーザーが止めた design は、status が done でも
#      Step 3.5 で exec を起こさない
setup; bad=""
ds() { st design-status --status-dir "$SD"; }
[[ "$(ds)" == missing ]] || bad="$bad [absent]"
printf '{"status":"executing"}\n' > "$SD/roles/design/status.json"; [[ "$(ds)" == executing ]] || bad="$bad [executing]"
printf '{"status":"error"}\n' > "$SD/roles/design/status.json"; [[ "$(ds)" == error ]] || bad="$bad [error]"
printf '{"status":"done"}\n' > "$SD/roles/design/status.json"; [[ "$(ds)" == done ]] || bad="$bad [done]"
printf '{"stopped_at":1,"by":"user"}\n' > "$SD/roles/design/stopped.json"
[[ "$(ds)" == stopped ]] || bad="$bad [stopped-over-done]"
rm -f "$SD/roles/design/stopped.json"; printf '{' > "$SD/roles/design/status.json"
[[ "$(ds)" == missing ]] || bad="$bad [broken]"
[[ -z "$bad" ]] && ok "OS5 design-status は stopped を最優先に 1 語で言う" || fail "OS5:$bad"; teardown

# OS6: ★ **integration は記録を読む。キーが無い・null の旧版だけが not recorded。**読めない・object でない
#      workers.json と、知らない値（空文字・型違い・false・merge / pr 以外の文字列）は exit 1。未記録と取り違えると
#      Step 4 は設定の値で取り込み、orca-merge.ts / orca-pr.ts は相手側の値しか拒まないので止まらない
setup; bad=""
ig() { st integration --status-dir "$SD"; }
ig >/dev/null 2>&1; [[ $? -eq 1 ]] || bad="$bad [absent-file]"
printf '{"integration":"pr"}\n' > "$SD/workers.json"; [[ "$(ig)" == pr ]] || bad="$bad [pr]"
printf '{"integration":"merge"}\n' > "$SD/workers.json"; [[ "$(ig)" == merge ]] || bad="$bad [merge]"
printf '{"integration":null}\n' > "$SD/workers.json"; [[ "$(ig)" == 'not recorded' ]] || bad="$bad [null]"
printf '{"roles":{}}\n' > "$SD/workers.json"; [[ "$(ig)" == 'not recorded' ]] || bad="$bad [missing-key]"
for broken in '{' '[]' '"broken"' '{"integration":""}' '{"integration":123}' '{"integration":{}}' \
              '{"integration":false}' '{"integration":"squash"}'; do
  printf '%s\n' "$broken" > "$SD/workers.json"; out=$(ig 2>&1); rc=$?
  [[ "$rc" -eq 1 && "$out" == *'workers.json'* && "$out" != *'not recorded'* ]] || bad="$bad [$broken:$rc]"
done
[[ -z "$bad" ]] && ok "OS6 integration は未記録と不正な記録を分ける" || fail "OS6:$bad"; teardown

# OS7: ★ **mailbox は記録した親端末を、記録した Run に絞って --peek で覗くだけ。--ack は渡さない。**親端末が無ければ
#   Orca を呼ばない。`--run` が無いと Orca は親端末の bound Run（最後に作った Run）を返す（2026-11-04、php-app）
setup
printf '{"run_id":"run_x","parent_handle":"term_p"}\n' > "$SD/run.json"
echo '{"ok":true,"result":{"messages":[{"id":"m1","type":"odd"}]}}' > "$ORCA_STUB_DIR/orchestration_check"
out=$(st mailbox --status-dir "$SD"); rc=$?
line=$(grep '^orchestration check ' "$ORCA_STUB_DIR/calls.log")
[[ "$rc" -eq 0 && "$out" == *'"m1"'* && "$line" == 'orchestration check --terminal term_p --run run_x --peek --json --full ' ]] \
  || fail "OS7 覗き見 (rc=$rc line=$line)"
echo 1 > "$ORCA_STUB_DIR/orchestration_check.rc"
out=$(st mailbox --status-dir "$SD" 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'orchestration check failed'* && "$out" != *'missing parent handle'* ]] \
  || fail "OS7 check 失敗の理由 (rc=$rc out=$out)"
rm -f "$ORCA_STUB_DIR/orchestration_check.rc"
printf '{"run_id":"run_x"}\n' > "$SD/run.json"; : > "$ORCA_STUB_DIR/calls.log"
out=$(st mailbox --status-dir "$SD" 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'missing parent handle or run id; do not acknowledge anything'* && ! -s "$ORCA_STUB_DIR/calls.log" ]] \
  && ok "OS7 mailbox は覗くだけで、親端末が無ければ何も呼ばない" || fail "OS7 (rc=$rc out=$out)"; teardown

# OS7b: ★ 待機が止まった batch は Orca の --peek（未読だけ）に出ない。mailbox は pending-batch.json も出す
#   （2026-11-03、sample-app: 案内の --peek が空を返し、止まった batch を調べられなかった）
setup
printf '{"run_id":"run_x","parent_handle":"term_p"}\n' > "$SD/run.json"
echo '{"ok":true,"result":{"count":0,"messages":[]}}' > "$ORCA_STUB_DIR/orchestration_check"
echo '{"deliveryId":"d_held","messages":[{"id":"msg_held","type":"escalation"}]}' > "$SD/pending-batch.json"
out=$(st mailbox --status-dir "$SD"); rc=$?
[[ "$rc" -eq 0 && "$(jq -r '.pending_batch.messages[0].id' <<<"$out")" == msg_held \
   && "$(jq -r '.unread.count' <<<"$out")" == 0 ]] \
  && ok "OS7b mailbox は止まった batch と未読の両方を出す" || fail "OS7b (rc=$rc out=$out)"; teardown
# OS7c: つながらないマシンのために取り置いたメールも出す。無ければ null
setup
printf '{"run_id":"run_x","parent_handle":"term_p"}\n' > "$SD/run.json"
echo '{"ok":true,"result":{"count":0,"messages":[]}}' > "$ORCA_STUB_DIR/orchestration_check"
none=$(st mailbox --status-dir "$SD" | jq -c '[has("held_messages"),.held_messages]')
echo '[{"id":"msg_away","type":"merge_ready"}]' > "$SD/held-messages.json"
out=$(st mailbox --status-dir "$SD"); rc=$?
[[ "$rc" -eq 0 && "$none" == '[true,null]' && "$(jq -r '.held_messages[0].id' <<<"$out")" == msg_away ]] \
  && ok "OS7c mailbox は取り置いたメールも出す" || fail "OS7c (rc=$rc none=$none out=$out)"; teardown

# OS8: accounts は S1 の jq と同じ射影（ランタイムごとのアカウント id とアクティブ）だけを出す。
#      receipt に載る email や rate limit は出さない。receipt が ok でなければ 1
setup
printf '%s\n' '{"ok":true,"result":{"claude":{"accounts":[{"id":"a1","email":"x@example.com"}],"activeAccountIdsByRuntime":{"host":"a1"}},"codex":{"accounts":[],"activeAccountIdsByRuntime":{"host":null}},"rateLimits":{"claude":{}}}}' \
  > "$ORCA_STUB_DIR/account_list"
out=$(st accounts); rc=$?
[[ "$rc" -eq 0 && "$(jq -c . <<<"$out")" == '{"claude":{"accounts":["a1"],"active":{"host":"a1"}},"codex":{"accounts":[],"active":{"host":null}}}' ]] \
  || fail "OS8 射影 (rc=$rc out=$out)"
echo '{"ok":false,"error":{"code":"x"}}' > "$ORCA_STUB_DIR/account_list"
st accounts >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 ]] && ok "OS8 accounts は id とアクティブだけを出し、読めなければ 1" || fail "OS8 (rc=$rc)"; teardown

# OS9: どの問いも status dir に何も書かない
setup
printf '{"pid":1,"beat":1,"window_ms":300000}\n' > "$SD/wait.json"
printf '{"status":"done"}\n' > "$SD/roles/design/status.json"
printf '{"integration":"merge"}\n' > "$SD/workers.json"
printf '{"parent_handle":"term_p"}\n' > "$SD/run.json"
before=$(find "$SD" -type f -exec cksum {} + | sort)
for c in wait-stamp design-status integration mailbox; do st "$c" --status-dir "$SD" >/dev/null 2>&1; done
[[ "$(find "$SD" -type f -exec cksum {} + | sort)" == "$before" ]] \
  && ok "OS9 読むだけで何も書かない" || fail "OS9"; teardown

# OS11: terminals は記録された役ごとに terminal switch のコマンドを表で出す。端末の無い役は推測しない。
#       手動の issue モードは .dispatch-issue/state.json の slug から Issue 番号を引く。何も書かない
setup
RR=$(mktemp -d); SD2="$RR/.dispatch/issue-12-fix-login"; mkdir -p "$SD2/roles/design" "$RR/.dispatch-issue"
printf '{"issues":{"12":{"slug":"issue-12-fix-login","status":"claimed"}}}\n' > "$RR/.dispatch-issue/state.json"
printf '{"roles":{"design":{"agent":"claude","model":"opus","terminal":"term_d"},"design_review":{"agent":"codex","model":"gpt-6.3-astra","terminal":"term_r","environment":"mac2"},"exec":{"agent":"codex"}}}\n' > "$SD2/workers.json"
printf '{"status":"working"}\n' > "$SD2/roles/design/status.json"
before=$(find "$RR" -type f -exec cksum {} + | sort)
out=$(st terminals --status-dir "$SD2"); rc=$?
bad=""
[[ "$rc" -eq 0 ]] || bad="$bad [rc=$rc]"
[[ "$out" == *"| issue-12-fix-login | #12 | design | claude / opus | working | \`'$ORCA_BIN' terminal switch --terminal 'term_d'\` |"* ]] || bad="$bad [design]"
[[ "$out" == *"terminal switch --terminal 'term_r' --environment 'mac2'"* ]] || bad="$bad [remote]"
[[ "$out" == *"| exec | codex | - |"*"端末の記録なし"* ]] || bad="$bad [no-terminal]"
[[ "$(find "$RR" -type f -exec cksum {} + | sort)" == "$before" ]] || bad="$bad [wrote]"
st terminals >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [no-status-dir]"
[[ -z "$bad" ]] && ok "OS11 terminals は役ごとの切り替えコマンドを表で出す" || fail "OS11:$bad"
rm -rf "$RR"; teardown

# OS12: current-branch は親の checkout の今のブランチを `branch=<name>` で出す。detached HEAD は exit 1 で理由を言う。何も書かない
setup
RR=$(mktemp -d); git -C "$RR" init -q -b feature/x
before=$(find "$RR" -type f -exec cksum {} + | sort)
out=$(st current-branch --repo-root "$RR" 2>/dev/null); rc=$?
bad=""
[[ "$rc" -eq 0 && "$out" == 'branch=feature/x' ]] || bad="$bad [branch rc=$rc out=$out]"
out=$(cd "$RR" && node "$STATE_TS" current-branch 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$out" == 'branch=feature/x' ]] || bad="$bad [cwd rc=$rc out=$out]"
git -C "$RR" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
git -C "$RR" checkout -q --detach
out=$(st current-branch --repo-root "$RR" 2>"$RR/../os12.err"); rc=$?
[[ "$rc" -eq 1 && -z "$out" && -s "$RR/../os12.err" ]] || bad="$bad [detached rc=$rc out=$out]"
rm -f "$RR/../os12.err"
st current-branch --repo-root "$SD" >/dev/null 2>&1; [[ $? -eq 1 ]] || bad="$bad [no-repo]"
st current-branch --bogus >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [bad-flag]"
[[ -z "$(git -C "$RR" status --porcelain)" ]] || bad="$bad [wrote]"
[[ "$(find "$RR" -path "$RR/.git" -prune -o -type f -print | wc -l | tr -d ' ')" == 0 ]] || bad="$bad [files]"
[[ -z "$bad" ]] && ok "OS12 current-branch は branch=<name> を出し、detached は exit 1" || fail "OS12:$bad"
rm -rf "$RR"; teardown

# OS10: zsh から呼んでも同じ結果になる（設計 3-5）
if command -v zsh >/dev/null 2>&1; then
  setup; printf '{"status":"done"}\n' > "$SD/roles/design/status.json"
  b=$(bash -c 'node "$1" design-status --status-dir "$2"' bash "$STATE_TS" "$SD" 2>&1); brc=$?
  z=$(zsh -c 'node "$1" design-status --status-dir "$2"' zsh "$STATE_TS" "$SD" 2>&1); zrc=$?
  [[ "$brc" -eq 0 && "$zrc" -eq 0 && "$b" == done && "$b" == "$z" ]] \
    && ok "OS10 zsh から呼んでも同じ結果" || fail "OS10 ($brc/$zrc $b/$z)"; teardown
else
  echo "SKIP: OS10 zsh が無い"
fi

source "$P/test/lib/parts-fixture.sh"
setup; split_task "$SD" design
part "$SD" api running; part "$SD" ui merged; part "$SD" db not_used; part "$SD" web stopping
out=$(st parts --status-dir "$SD" 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *'part=api state=running merged=no open=exec'* && "$out" == *'part=ui state=succeeded merged=yes open=-'* \
  && "$out" == *'part=db state=succeeded merged=not-used open=-'* && "$out" == *'part=web state=stopping merged=no open=exec'* \
  && ! -s "$ORCA_STUB_DIR/calls.log" ]] && ok 'OS13 部分の状態を表示' || fail "OS13 ($out)"
teardown
setup; st parts --status-dir "$SD" >/dev/null 2>&1; rc=$?; st parts >/dev/null 2>&1; missing=$?
[[ "$rc" -eq 1 && "$missing" -eq 2 ]] && ok 'OS14 分けていないタスクを拒否' || fail "OS14 ($rc/$missing)"
teardown
weighted_plan() {
  echo '{"weight":"configured","integration_role":"exec","roles":{"design":{"dispatch":"ctx_d"},"exec":{"agent":"codex"}}}' > "$SD/workers.json"
  printf '# Plan\n\n## Parts\n' > "$SD/plan.md"
}

setup; split_task "$SD" design; split_without_mark "$SD"; part "$SD" api running
out=$(st parts --status-dir "$SD" 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *'part=api state=running'* ]] \
  && ok 'OS19 印が無くても部分を表示する' || fail "OS19 ($out)"
teardown

setup; weighted_plan
jq '.weight="design-only"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
echo '{"status":"done"}' > "$SD/roles/design/status.json"
a=$(st design-status --status-dir "$SD")
echo '{}' > "$SD/building.json"
b=$(st design-status --status-dir "$SD")
echo '{}' > "$SD/roles/design/stopped.json"
c=$(st design-status --status-dir "$SD")
rm "$SD/building.json" "$SD/roles/design/stopped.json"; weighted_plan
d=$(st design-status --status-dir "$SD")
[[ "$a/$b/$c/$d" == design-only/done/stopped/done ]] \
  && ok "OS18 設計だけの状態を表示する" || fail "OS18 ($a/$b/$c/$d)"
teardown

record_division() { node "$P/skills/orca-team-dispatch-task/scripts/record-division.ts" --status-dir "$SD" "$@" 2>&1; }
setup; divided_task "$SD"; rm "$SD/division.json"
out=$(record_division --parts api,ui --at-once 2); rc=$?
out2=$(record_division --parts api,ui); rc2=$?
out3=$(record_division --add api-2 --why 'redo of api'); rc3=$?
added=$(jq -c '[.at_once,.parts,.added,(.approved_at|type)]' "$SD/division.json")
record_division --parts api >/dev/null
last=$(jq -c '[.at_once,.parts,.added]' "$SD/division.json")
[[ "$rc/$rc2/$rc3" == 0/0/0 && "$out" == 'approved=yes at_once=2 parts=api,ui' && "$out2" == "$out" && "$out3" == 'added=api-2' \
  && "$added" == '[2,["api","ui"],{"api-2":"redo of api"},"number"]' && "$last" == '[2,["api"],{}]' ]] \
  && ok 'OS20 最後に OK をもらった一覧だけを有効にする' || fail "OS20 ($out / $out2 / $out3 / $added / $last)"
teardown

for mode in both neither no-reason with-limit high decimal invalid duplicate directory unreadable unmarked unconfigured part missing empty no-approval; do
  setup; divided_task "$SD"
  args=(--parts api); expected=2; reason=""
  case "$mode" in
    both) args+=(--add ui --why why);;
    neither) args=(--status-dir "$SD");;
    no-reason) args=(--add ui);;
    with-limit) args=(--add ui --why why --at-once 2);;
    high) args+=(--at-once 5);;
    decimal) args+=(--at-once 1.5);;
    invalid) args=(--parts api,../ui);;
    duplicate) args=(--parts api,api);;
    directory) args+=(--status-dir "$SD/division.md");;
    unreadable) echo bad > "$SD/workers.json";;
    unmarked) jq 'del(.split)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json";;
    unconfigured) jq 'del(.part_config)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json";;
    part) jq '.part_of="/tmp/parent"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json";;
    missing) rm "$SD/division.md";;
    empty) : > "$SD/division.md";;
    no-approval) args=(--add ui --why why); echo bad > "$SD/division.json";;
  esac
  case "$mode" in
    unreadable|unmarked|unconfigured|part) expected=1; reason='is not a divided task';;
    missing|empty) expected=1; reason='division.md is missing or empty';;
    no-approval) expected=1; reason='the user has not agreed to a division yet';;
  esac
  cp "$SD/division.json" "$SD/before"
  out=$(record_division "${args[@]}"); rc=$?
  [[ "$rc" -eq "$expected" && "$out" == *"$reason"* ]] && cmp -s "$SD/division.json" "$SD/before" \
    && ok "OS20 $mode は記録を変えない" || fail "OS20 $mode ($out)"
  teardown
done


setup; divided_task "$SD"; full_part "$SD" api planned
out=$(st parts --status-dir "$SD" 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *'part=api state=planned merged=no open=-'* ]] \
  && ok 'OS21 実装を待っている計画を表示する' || fail "OS21 ($out)"
teardown

# OS22-28: machines は設定の remote の各マシンの状態を印字する（読むだけ。使用法の誤り以外は exit 0）。
# ★ どのケースも一時の ORCA_DISPATCH_CONFIG_HOME を使う。無いと利用者の設定を読み、本物の Orca と origin に届く
# shellcheck source=lib/remote-fixture.sh
source "$P/test/lib/remote-fixture.sh"
SOL_ROLES='{"review_mode":"on","phase_b":"on","roles":{"light":{"agent":"codex","model":"gpt-6.2-sol","effort":"high"}}}'
gitc() { git -C "$RR" -c user.email=t@t -c user.name=t "$@"; }
machines_setup() {   # $1=global 設定に足す JSON
  setup
  RR=$(mktemp -d); git -C "$RR" init -q -b main; gitc commit -q --allow-empty -m init
  ORCA_DISPATCH_CONFIG_HOME=$(mktemp -d); export ORCA_DISPATCH_CONFIG_HOME
  remote_origin "$RR" && remote_config "${1:-}" || fail "machines_setup"
  echo '{"ok":true,"result":{"runtime":{"reachable":true}}}' > "$ORCA_STUB_DIR/status"
  echo '{"ok":true,"result":{"agents":[{"state":"working"},{"state":"done"},{"state":"done"},{"state":"blocked"},{"state":"done"}],"truncated":false}}' \
    > "$ORCA_STUB_DIR/agent_list"
  echo '{"ok":true,"result":{"host":{"totalMemory":34359738368,"availableMemory":19928186880,"cpuCoreCount":10,"loadAverage1m":2.5}}}' > "$ORCA_STUB_DIR/diagnostics_memory"
}
machines_teardown() {
  remote_teardown; rm -rf "$RR" "$ORCA_DISPATCH_CONFIG_HOME"; unset ORCA_DISPATCH_CONFIG_HOME; teardown
}
mach() { st machines --repo-root "$RR"; }
line_of() { grep "^machine=$2 " <<<"$1"; }
# git を呼んだら git.log に残る差し替え（PATH の先頭に置く）
git_trap() {
  mkdir -p "$ORCA_STUB_DIR/bin"
  printf '#!/bin/sh\necho "$*" >> "%s/git.log"\nexit 1\n' "$ORCA_STUB_DIR" > "$ORCA_STUB_DIR/bin/git"
  chmod +x "$ORCA_STUB_DIR/bin/git"
}
hook() { printf '#!/usr/bin/env bash\n%s\n' "$2" > "$ORCA_STUB_DIR/$1.hook"; chmod +x "$ORCA_STUB_DIR/$1.hook"; }

# OS22: ★ **off なら 1 行だけで、Orca も git も呼ばない。**設定が無いときと enabled:false のとき
machines_setup; git_trap; bad=""
remote_edit '.remote.enabled = false'
out=$(PATH="$ORCA_STUB_DIR/bin:$PATH" st machines); rc=$?
[[ "$rc" -eq 0 && "$out" == 'remote=off' ]] || bad="$bad [disabled rc=$rc out=$out]"
rm "$ORCA_DISPATCH_CONFIG_HOME/config.json"
out=$(PATH="$ORCA_STUB_DIR/bin:$PATH" st machines --repo-root "$RR"); rc=$?
[[ "$rc" -eq 0 && "$out" == 'remote=off' ]] || bad="$bad [absent rc=$rc out=$out]"
[[ ! -s "$ORCA_STUB_DIR/calls.log" ]] || bad="$bad [orca]"
[[ ! -e "$ORCA_STUB_DIR/git.log" ]] || bad="$bad [git]"
st machines --bogus >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [bad-flag]"
st machines --status-dir "$SD" >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [status-dir]"
[[ -z "$bad" ]] && ok "OS22 machines は off なら 1 行だけで何も呼ばない" || fail "OS22:$bad"; machines_teardown

# OS23: 表の形と欄の順。workers は done でない agent の数。読むだけで何も書かない
machines_setup "$SOL_ROLES"; bad=""
head=$(git -C "$RR" rev-parse HEAD)
want="remote=on
repo=o/r
pushed=yes local=$head origin=$head
machine=env-1 reachable=yes repo=ready workers=2 free_memory_mb=19005 max_workers=6 room=4 light=ok configured=ok speed=light,exec name=Mac 2"
before=$(find "$RR" "$ORCA_DISPATCH_CONFIG_HOME" "$REMOTE_BARE" -type f -exec cksum {} + | sort)
out=$(mach); rc=$?
[[ "$rc" -eq 0 && "$out" == "$want" ]] || bad="$bad [rc=$rc out=$out]"
[[ "$(find "$RR" "$ORCA_DISPATCH_CONFIG_HOME" "$REMOTE_BARE" -type f -exec cksum {} + | sort)" == "$before" ]] || bad="$bad [wrote]"
[[ "$(sed 's/ $//' "$ORCA_STUB_DIR/calls.log")" == 'status --environment env-1 --json
agent list --environment env-1 --json
diagnostics memory --environment env-1 --json' ]] || bad="$bad [calls]"
out=$(cd "$RR" && node "$STATE_TS" machines); [[ "$out" == "$want" ]] || bad="$bad [cwd out=$out]"
[[ -z "$bad" ]] && ok "OS23 machines はマシンごとに 1 行で状態を出す" || fail "OS23:$bad"
machines_teardown

# OS23b: 足りない agent は役の順に重複なく並べる。repo は unverified / missing、light は既定の agent で見る、speed は無ければ -
machines_setup "$SOL_ROLES"; bad=""
remote_edit '.remote.machines += [
  (.remote.machines[0] | .environment="env-2" | .name="Linux box" | .agents=["claude"] | .repos["o/r"].verified=false),
  (.remote.machines[0] | .environment="env-3" | .name="bare" | .agents=[] | .repos={})]'
out=$(mach)
[[ "$(line_of "$out" env-2)" == 'machine=env-2 reachable=yes repo=unverified workers=2 free_memory_mb=19005 max_workers=6 room=4 light=missing:codex configured=missing:codex speed=light,exec name=Linux box' ]] \
  || bad="$bad [env-2 $(line_of "$out" env-2)]"
[[ "$(line_of "$out" env-3)" == 'machine=env-3 reachable=yes repo=missing workers=2 free_memory_mb=19005 max_workers=6 room=4 light=missing:codex configured=missing:claude,codex speed=light,exec name=bare' ]] \
  || bad="$bad [env-3 $(line_of "$out" env-3)]"
remote_edit 'del(.roles.light)'
[[ "$(line_of "$(mach)" env-1)" == *' light=ok configured=ok speed=exec name=Mac 2' ]] || bad="$bad [unset]"
remote_edit '.phase_b="off"'
[[ "$(line_of "$(mach)" env-1)" == *' light=ok configured=ok speed=- name=Mac 2' ]] || bad="$bad [no-speed]"
remote_edit '.remote.machines = []'
out=$(mach); [[ "$(wc -l <<<"$out" | tr -d ' ')" == 3 && "$out" == 'remote=on'* ]] || bad="$bad [no-machine out=$out]"
[[ -z "$bad" ]] && ok "OS23b 足りない agent・repo の状態・unset・speed なし" || fail "OS23b:$bad"; machines_teardown

# OS24: 壊れた remote は理由を 1 行で言って rc 0。Orca も git も呼ばない
machines_setup; git_trap; bad=""
remote_edit '.remote.machines[0].name = ""'
out=$(PATH="$ORCA_STUB_DIR/bin:$PATH" st machines); rc=$?
[[ "$rc" -eq 0 && "$out" == 'remote=broken reason=remote.machines[0].name は空でない文字列にしてください' ]] \
  || bad="$bad [shape rc=$rc out=$out]"
printf '{' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
out=$(PATH="$ORCA_STUB_DIR/bin:$PATH" st machines); rc=$?
[[ "$rc" -eq 0 && "$out" == 'remote=broken reason='*'JSON のオブジェクトとして読めません' && "$(wc -l <<<"$out" | tr -d ' ')" == 1 ]] \
  || bad="$bad [json rc=$rc out=$out]"
[[ ! -s "$ORCA_STUB_DIR/calls.log" && ! -e "$ORCA_STUB_DIR/git.log" ]] || bad="$bad [called]"
[[ -z "$bad" ]] && ok "OS24 broken でも rc 0 の 1 行" || fail "OS24:$bad"; machines_teardown

# OS25: ★ **つながらないマシンでは数を読みに行かない。**設定から分かる欄は出し、ほかのマシンの行も出る
machines_setup "$SOL_ROLES"; bad=""
remote_edit '.remote.machines += [(.remote.machines[0] | .environment="env-2" | .name="Mac 3")]'
hook status 'r=true; [[ "$3" == env-1 ]] && r=false
printf "{\"ok\":true,\"result\":{\"runtime\":{\"reachable\":%s}}}\n" "$r" > "$ORCA_STUB_DIR/status"'
head=$(git -C "$RR" rev-parse HEAD)
want="remote=on
repo=o/r
pushed=yes local=$head origin=$head
machine=env-1 reachable=no repo=ready workers=- free_memory_mb=- max_workers=- room=- light=ok configured=ok speed=light,exec name=Mac 2
machine=env-2 reachable=yes repo=ready workers=2 free_memory_mb=19005 max_workers=6 room=4 light=ok configured=ok speed=light,exec name=Mac 3"
out=$(mach); rc=$?
[[ "$rc" -eq 0 && "$out" == "$want" ]] || bad="$bad [rc=$rc out=$out]"
grep -cE '^(agent list|diagnostics memory) --environment env-1 ' "$ORCA_STUB_DIR/calls.log" >/dev/null && bad="$bad [read-away]"
[[ -z "$bad" ]] && ok "OS25 つながらないマシンは reachable=no と -" || fail "OS25:$bad"
machines_teardown

# OS26: pushed は今のブランチの commit と origin の同じブランチを比べる。detached HEAD と origin に無いブランチは none
machines_setup; bad=""
old=$(git -C "$RR" rev-parse HEAD)
gitc commit -q --allow-empty -m next; git -C "$RR" push -q origin HEAD; new=$(git -C "$RR" rev-parse HEAD)
git -C "$RR" reset -q --hard HEAD~1
pushed_of() { grep '^pushed=' <<<"$(mach)"; }
[[ "$(pushed_of)" == "pushed=no local=$old origin=$new" ]] || bad="$bad [behind $(pushed_of)]"
git -C "$RR" checkout -q -b topic
[[ "$(pushed_of)" == "pushed=no local=$old origin=none" ]] || bad="$bad [unpushed $(pushed_of)]"
git -C "$RR" checkout -q --detach
[[ "$(pushed_of)" == "pushed=no local=$old origin=none" ]] || bad="$bad [detached $(pushed_of)]"
[[ -z "$bad" ]] && ok "OS26 手元が origin と違えば pushed=no と両方の SHA" || fail "OS26:$bad"; machines_teardown

# OS26b: コミットの無いリポジトリの HEAD は読めない。git が stdout に返す "HEAD" を commit として出さない
machines_setup; bad=""
git -C "$RR" checkout -q --orphan empty
[[ "$(pushed_of)" == 'pushed=no local=- origin=none' ]] || bad=" [$(pushed_of)]"
[[ -z "$bad" ]] && ok "OS26b コミットの無いブランチは local=-" || fail "OS26b:$bad"; machines_teardown

# OS27: 読めない値は - にする（途中で切れた一覧の数を出さない）。origin が GitHub の形でなければ repo=-。
#       役の設定が解決できなければ light / configured / speed は - で、理由は stderr。どれも rc 0
machines_setup "$SOL_ROLES"; bad=""
env1() { line_of "$(mach 2>/dev/null)" env-1; }
for listed in '{"ok":true,"result":{"agents":[{"state":"working"}],"truncated":true}}' '{"ok":false}' \
              '{"ok":true,"result":{"truncated":false}}'; do
  printf '%s\n' "$listed" > "$ORCA_STUB_DIR/agent_list"
  [[ "$(env1)" == *' workers=- free_memory_mb=19005 '* ]] || bad="$bad [$listed $(env1)]"
done
echo 1 > "$ORCA_STUB_DIR/diagnostics_memory.rc"
[[ "$(env1)" == *' free_memory_mb=- '* ]] || bad="$bad [memory $(env1)]"
mkdir -p "$RR/.dispatch"; printf '{' > "$RR/.dispatch/config.json"
err="$ORCA_STUB_DIR/os27.err"; out=$(mach 2>"$err"); rc=$?
[[ "$rc" -eq 0 && "$(line_of "$out" env-1)" == *' repo=ready '*' light=- configured=- speed=- name=Mac 2' ]] \
  && grep -c 'project config.json' "$err" >/dev/null || bad="$bad [resolve rc=$rc out=$out]"
rm -rf "$RR/.dispatch"
for url in "$REMOTE_BARE" ''; do
  git -C "$RR" remote remove origin
  [[ -n "$url" ]] && git -C "$RR" remote add origin "$url"
  out=$(mach 2>/dev/null); rc=$?
  [[ "$rc" -eq 0 && "$(grep '^repo=' <<<"$out")" == 'repo=-' && "$(line_of "$out" env-1)" == *' repo=missing '* ]] \
    || bad="$bad [origin '$url' rc=$rc out=$out]"
done
[[ "$(grep '^pushed=' <<<"$out")" == *' origin=none' ]] || bad="$bad [no-origin-pushed]"
[[ -z "$bad" ]] && ok "OS27 読めない値は - で rc 0" || fail "OS27:$bad"; machines_teardown

# OS28: ★ **遠くの読み取りは 10 秒で打ち切る。**Step 1b はこの出力を待つ
machines_setup; bad=""
remote_edit '.remote.machines += [(.remote.machines[0] | .environment="env-2" | .name="Mac 3")]'
hook status '[[ "$3" == env-1 ]] && exec sleep 30'
hook agent_list 'exec sleep 30'
hook diagnostics_memory 'exec sleep 30'
started=$(date +%s); out=$(mach); rc=$?; took=$(( $(date +%s) - started ))
[[ "$rc" -eq 0 && "$(line_of "$out" env-1)" == *' reachable=no '* \
  && "$(line_of "$out" env-2)" == *' reachable=yes repo=ready workers=- free_memory_mb=- '* ]] || bad="$bad [rc=$rc out=$out]"
[[ "$took" -ge 29 && "$took" -lt 60 ]] || bad="$bad [took=$took]"
[[ -z "$bad" ]] && ok "OS28 遠くの読み取りは 10 秒で打ち切る" || fail "OS28:$bad"; machines_teardown

# OS29: capacity はペアリングした全マシンを並べ（遠くは読まない）、--environment で 1 台の空きを答える
machines_setup "$SOL_ROLES"; bad=""
echo '{"ok":true,"result":{"hosts":[{"id":"local","name":"local","machineName":"Parent","kind":"local"},{"id":"env-1","name":"Mac 2","kind":"environment"},{"id":"env-9","name":"Linux box","kind":"environment"}]}}' > "$ORCA_STUB_DIR/host_list"
out=$(st capacity); rc=$?
want='{"enabled":true,"local":"Parent","machines":[{"environment":"env-1","name":"Mac 2","registered":true,"dispatch":true,"repos":["o/r"]},{"environment":"env-9","name":"Linux box","registered":false,"dispatch":false,"repos":[]}]}'
[[ "$rc" -eq 0 && "$out" == "$want" ]] || bad="$bad [list rc=$rc out=$out]"
grep -c -- '--environment' "$ORCA_STUB_DIR/calls.log" >/dev/null && bad="$bad [read-away]"
remote_edit '.machine_max_workers = {"env-1": 3}'
out=$(st capacity --environment env-1)
[[ "$out" == '{"reachable":true,"workers":2,"limit":3,"memoryTotalMb":32768,"memoryFreeMb":19005,"cpus":10,"load":2.5,"auto":6,"max":3,"room":1}' ]] || bad="$bad [one $out]"
[[ "$(line_of "$(mach)" env-1)" == *' max_workers=3 room=1 '* ]] || bad="$bad [machines]"
remote_edit '.remote.enabled = false'
[[ "$(st capacity)" == '{"enabled":false,"local":"Parent",'*'"registered":true,"dispatch":false,"repos":["o/r"]}'* ]] || bad="$bad [disabled]"
: > "$ORCA_STUB_DIR/calls.log"
[[ "$(st capacity --environment local)" == '{"reachable":true,"workers":2,"limit":null,"memoryTotalMb":32768,'*'"auto":6,"max":6,'* ]] || bad="$bad [local]"
grep -c -- '--environment' "$ORCA_STUB_DIR/calls.log" >/dev/null && bad="$bad [local-flag]"
echo '{"ok":true,"result":{"runtime":{"reachable":false}}}' > "$ORCA_STUB_DIR/status"; : > "$ORCA_STUB_DIR/calls.log"
[[ "$(st capacity --environment env-9)" == '{"reachable":false,"workers":null,'*'"room":null}' ]] || bad="$bad [away]"
grep -cE '^(agent list|diagnostics memory)' "$ORCA_STUB_DIR/calls.log" >/dev/null && bad="$bad [away-read]"
printf '{' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
st capacity >/dev/null 2>&1; [[ $? -eq 1 ]] || bad="$bad [broken]"
[[ -z "$bad" ]] && ok "OS29 capacity は全マシンの一覧と 1 台の空きを JSON で答える" || fail "OS29:$bad"; machines_teardown

# OS30: settings は global 層の値と選択肢。review_mode=off でも全部の役を出し、project 層は見ない
machines_setup '{"review_mode":"off","roles":{"exec":{"effort":"low"}}}'; bad=""
mkdir -p "$RR/.dispatch"; echo '{"review_mode":"on"}' > "$RR/.dispatch/config.json"
out=$(cd "$RR" && node "$STATE_TS" settings); rc=$?
[[ "$rc" -eq 0 && "$(jq -c '[.reviewMode,.phaseB,(.roles|map(.role))]' <<<"$out")" == '[false,false,["design","design_review","exec","exec_review","light"]]' ]] || bad="$bad [rc=$rc $out]"
[[ "$(jq -c '.roles[]|select(.role=="exec")|[.agent,.effort,.serviceTier,.stored]' <<<"$out")" == '["codex","low","fast",true]' ]] || bad="$bad [exec]"
[[ "$(jq -c '.roles[]|select(.role=="light")|[.agent,.stored]' <<<"$out")" == '["claude",false]' ]] || bad="$bad [light]"
printf '{' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
st settings >/dev/null 2>&1; [[ $? -eq 1 ]] || bad="$bad [broken]"
[[ -z "$bad" ]] && ok "OS30 settings は global 層の設定と選択肢を JSON で答える" || fail "OS30:$bad"; machines_teardown

echo "---"; echo "failures: $fails"; exit "$fails"
