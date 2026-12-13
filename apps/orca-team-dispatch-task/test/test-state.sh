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
#   Orca を呼ばない。`--run` が無いと Orca は親端末の bound Run（最後に作った Run）を返す（2026-11-04、freelance-jp-app）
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
#   （2026-11-03、logi-app: 案内の --peek が空を返し、止まった batch を調べられなかった）
setup
printf '{"run_id":"run_x","parent_handle":"term_p"}\n' > "$SD/run.json"
echo '{"ok":true,"result":{"count":0,"messages":[]}}' > "$ORCA_STUB_DIR/orchestration_check"
echo '{"deliveryId":"d_held","messages":[{"id":"msg_held","type":"escalation"}]}' > "$SD/pending-batch.json"
out=$(st mailbox --status-dir "$SD"); rc=$?
[[ "$rc" -eq 0 && "$(jq -r '.pending_batch.messages[0].id' <<<"$out")" == msg_held \
   && "$(jq -r '.unread.count' <<<"$out")" == 0 ]] \
  && ok "OS7b mailbox は止まった batch と未読の両方を出す" || fail "OS7b (rc=$rc out=$out)"; teardown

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
printf '{"roles":{"design":{"agent":"claude","model":"opus","terminal":"term_d"},"design_review":{"agent":"codex","model":"gpt-6.2-astra","terminal":"term_r","environment":"m2max"},"exec":{"agent":"codex"}}}\n' > "$SD2/workers.json"
printf '{"status":"working"}\n' > "$SD2/roles/design/status.json"
before=$(find "$RR" -type f -exec cksum {} + | sort)
out=$(st terminals --status-dir "$SD2"); rc=$?
bad=""
[[ "$rc" -eq 0 ]] || bad="$bad [rc=$rc]"
[[ "$out" == *"| issue-12-fix-login | #12 | design | claude / opus | working | \`'$ORCA_BIN' terminal switch --terminal 'term_d'\` |"* ]] || bad="$bad [design]"
[[ "$out" == *"terminal switch --terminal 'term_r' --environment 'm2max'"* ]] || bad="$bad [remote]"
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
record_split() { node "$P/skills/orca-team-dispatch-task/scripts/record-split.ts" --status-dir "$SD" "$@"; }
weighted_plan() {
  echo '{"weight":"configured","integration_role":"exec","roles":{"design":{"dispatch":"ctx_d"},"exec":{"agent":"codex"}}}' > "$SD/workers.json"
  printf '# Plan\n\n## Parts\n' > "$SD/plan.md"
}

setup; weighted_plan
out=$(record_split --split on 2>&1); rc=$?
if [[ "$rc" -eq 0 && "$out" == split=on ]] && jq -e '.split=="on"' "$SD/split.json" >/dev/null &&
  record_split --split off >/dev/null; then
  echo '# Plan' > "$SD/plan.md"
  rm "$SD/split.json"
  if record_split --split off >/dev/null; then
    echo '{}' > "$SD/building.json"; echo broken > "$SD/split.json"
    record_split --split off >/dev/null && jq -e '.split=="off"' "$SD/split.json" >/dev/null \
      && ok 'OS15 答えを記録し起動途中で消えた答えを補える' || fail "OS15 partial"
  else fail "OS15 single"; fi
else fail "OS15 ($out)"; fi
teardown

for mode in legacy light no-heading building dispatched dispatched-off parts; do
  setup; weighted_plan
  answer=on
  case "$mode" in
    legacy) jq 'del(.weight)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json" ;;
    light) jq '.weight="light"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json" ;;
    no-heading) echo '# Plan' > "$SD/plan.md" ;;
    building) echo '{}' > "$SD/building.json"; echo '{"split":"off"}' > "$SD/split.json" ;;
    dispatched|dispatched-off)
      echo '{}' > "$SD/building.json"
      jq '.roles.exec.dispatch="ctx_exec"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
      [[ "$mode" != dispatched-off ]] || answer=off ;;
    parts) part "$SD" api running; echo '{"split":"on"}' > "$SD/split.json"; answer=off ;;
  esac
  before=$(cat "$SD/split.json" 2>/dev/null || :)
  out=$(record_split --split "$answer" 2>&1); rc=$?
  if [[ "$rc" -eq 1 && "$before" == "$(cat "$SD/split.json" 2>/dev/null || :)" ]]; then
    ok "OS16 $mode は答えの変更を拒む"
  else fail "OS16 $mode ($out)"; fi
  case "$mode" in
    building) record_split --split off >/dev/null && [[ "$before" == "$(cat "$SD/split.json")" ]] || fail "OS16 building same" ;;
    parts) record_split --split on >/dev/null && [[ "$before" == "$(cat "$SD/split.json")" ]] || fail "OS16 parts same" ;;
  esac
  teardown
done

setup
record_split --split maybe >/dev/null 2>&1; bad=$?
record_split >/dev/null 2>&1; absent=$?
node "$P/skills/orca-team-dispatch-task/scripts/record-split.ts" --split on >/dev/null 2>&1; dir=$?
[[ "$bad/$absent/$dir" == 2/2/2 ]] && ok 'OS17 引数を検査する' || fail "OS17 ($bad/$absent/$dir)"
teardown

setup; split_task "$SD" design; weighted_split_without_answer "$SD"; part "$SD" api running
out=$(st parts --status-dir "$SD" 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *'part=api state=running'* ]] \
  && ok 'OS19 答えを失っても部分を表示する' || fail "OS19 ($out)"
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

echo "---"; echo "failures: $fails"; exit "$fails"
