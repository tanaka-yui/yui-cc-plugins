#!/usr/bin/env bash
# ユーザーが選んだ役を止める。**記録してから止める**ことと、**止め切れなかったら
# 止め切れなかったと言う**ことと、**端末を直接閉じない**ことが全部である。
set -uo pipefail
P="$(cd "$(dirname "$0")/.." && pwd)"
S="$P/bin/orca-stop.ts"
fails=0; ok() { echo "PASS: $1"; }; fail() { echo "FAIL: $1"; fails=$((fails+1)); }

setup() {
  ORCA_STUB_DIR=$(mktemp -d); export ORCA_STUB_DIR ORCA_BIN="$P/test/lib/orca-stub.sh"
  export ORCA_TERMINAL_HANDLE=term_p
  : > "$ORCA_STUB_DIR/calls.log"; : > "$ORCA_STUB_DIR/argv.log"
  SD=$(mktemp -d); mkdir -p "$SD/roles/design"
  printf '{"run_id":"run_x","parent_handle":"term_p","repo_root":"/tmp"}\n' > "$SD/run.json"
  jq -nc '{integration_role:"design",roles:{
    design:{terminal:"term_w",task:"task_x",dispatch:"ctx_x"},
    design_review:{terminal:"term_r",task:"task_r",dispatch:"ctx_r"}}}' > "$SD/workers.json"
  echo '{"ok":true,"result":{"message":{"id":"m1"}}}' > "$ORCA_STUB_DIR/orchestration_send"
  echo '{"ok":true,"result":{"worker":{"state":"active"},"dispatch":{"status":"dispatched"}}}' \
    > "$ORCA_STUB_DIR/orchestration_worker-show"
  # 止めたあとの読み直し。既定は「Orca が端末を閉じた」
  released ctx_r; released ctx_x
}
# $1=dispatch $2=releaseState $3=retainedReason。worker-list の行を足す（同じ dispatch は置き換える）
row() {
  local f="$ORCA_STUB_DIR/orchestration_worker-list" cur
  cur=$(jq -c '.result.workers // []' "$f" 2>/dev/null) || cur='[]'
  jq -nc --argjson w "$cur" --arg d "$1" --arg s "$2" --arg r "${3:-}" \
    '{ok:true,result:{workers:([$w[] | select(.dispatchId != $d)] + [{dispatchId:$d,terminalState:$s,
      resource:{releaseState:$s,retainedReason:(if $r == "" then null else $r end)}}])}}' > "$f"
}
released() { row "$1" released; }
teardown() { rm -rf "$ORCA_STUB_DIR" "$SD"; unset ORCA_BIN ORCA_STUB_DIR ORCA_TERMINAL_HANDLE; }
st() { node "$S" --status-dir "$SD" "$@"; }
argv() { tr '\037' '\n' < "$ORCA_STUB_DIR/argv.log"; }
# 止める操作（Orca への worker-stop / worker-release、そして使ってはならない terminal close）
stops() { grep -E 'worker-stop|worker-release|terminal close' "$ORCA_STUB_DIR/calls.log"; }

# SP1: 使用法。--role と --snooze はどちらか 1 つだけ
setup; st >/dev/null 2>&1; a=$?; st --role design --snooze >/dev/null 2>&1; b=$?
node "$S" --role design >/dev/null 2>&1; c=$?
[[ "$a" -eq 2 && "$b" -eq 2 && "$c" -eq 2 ]] && ok "SP1 使用法エラー" || fail "SP1 ($a/$b/$c)"; teardown

# SP2: ★ **reviewer を止める。**記録 → Orca に止めさせる（worker-stop）→ 依頼側へ review-skipped。
#      時計も数え直す。**端末を直接閉じない**
setup; st --role design_review >/dev/null 2>&1; rc=$?
ws=$(grep 'orchestration worker-stop' "$ORCA_STUB_DIR/calls.log" | head -1)
[[ "$rc" -eq 0 && -f "$SD/roles/design_review/stopped.json" \
   && "$(jq -r '.by' "$SD/roles/design_review/stopped.json")" == user \
   && "$ws" == *'--dispatch ctx_r'* ]] \
  && ! grep -q 'terminal close' "$ORCA_STUB_DIR/calls.log" \
  && argv | grep -cx >/dev/null 'review-skipped: stopped by the user' \
  && argv | grep -cx >/dev/null 'dispatch:ctx_x' \
  && [[ "$(jq -r '.snoozed_at' "$SD/stall.json")" =~ ^[0-9]+$ ]] \
  && ok "SP2 reviewer を止めて依頼側を進ませる" || fail "SP2 (rc=$rc ws=$ws)"; teardown

# SP3: ★ **記録できなければ止めない。**記録の無い停止は、待機からは worker の消失に見える
setup; : > "$SD/roles/design_review"   # 役 dir の位置に通常ファイルを置き、記録を失敗させる
st --role design_review >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 && -z "$(stops)" ]] \
  && ok "SP3 記録できなければ止めない" || fail "SP3 (rc=$rc)"; teardown

# SP4: 決着済みの役には何もしない
setup; echo '["worker_done|task_r|ctx_r|succeeded"]' > "$SD/received.json"
st --role design_review >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && ! -e "$SD/roles/design_review/stopped.json" && -z "$(stops)" ]] \
  && ok "SP4 決着済みには触らない" || fail "SP4 (rc=$rc)"; teardown

# SP5: 止められなければ 1。ただし記録は残す（待機は止めた役として扱える）
setup; echo 1 > "$ORCA_STUB_DIR/orchestration_worker-stop.rc"
st --role design_review >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 && -f "$SD/roles/design_review/stopped.json" ]] \
  && ! grep -q 'terminal close' "$ORCA_STUB_DIR/calls.log" \
  && ok "SP5 止められなくても記録は残す" || fail "SP5 (rc=$rc)"; teardown

# SP6: --snooze は snoozed_at を今にし、detected_at を消す
setup; echo '{"detected_at":5,"idle_min":130}' > "$SD/stall.json"
st --snooze >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && "$(jq -r '.snoozed_at' "$SD/stall.json")" =~ ^[0-9]+$ ]] \
  && jq -e 'has("detected_at") | not' "$SD/stall.json" >/dev/null \
  && ok "SP6 snooze" || fail "SP6 (rc=$rc)"; teardown

# SP7: ★ **作る役を止めたら、その reviewer に abort-reviewer を送る。**送らないと reviewer は
#      来ない依頼を待ち続け、同じタスクがまた停滞として尋ねられる。review-skipped は送らない
setup; st --role design >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && -f "$SD/roles/design/stopped.json" ]] \
  && argv | grep -cx >/dev/null 'abort-reviewer: stopped by the user' \
  && argv | grep -cx >/dev/null 'dispatch:ctx_r' \
  && ! argv | grep -c >/dev/null '^review-skipped:' \
  && ok "SP7 作る役を止めたら reviewer を終わらせる" || fail "SP7 (rc=$rc)"; teardown

# SP8: dispatch の記録が無い役は止められない（何を止めるか分からない）
setup; st --role exec >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 && ! -e "$SD/roles/exec/stopped.json" ]] \
  && ok "SP8 記録の無い役は止めない" || fail "SP8 (rc=$rc)"; teardown

# SP9: ★ **決着済みの reviewer を止めても、依頼側はまだ verdict を待っている。**verdict を
#      届けられずに終えた reviewer は worker_done を送って決着する。依頼側が決着していなければ
#      review-skipped を送る。記録も止めることもしない（止める対象がもう無い）
setup; echo '["worker_done|task_r|ctx_r|succeeded"]' > "$SD/received.json"
st --role design_review >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && ! -e "$SD/roles/design_review/stopped.json" && -z "$(stops)" ]] \
  && argv | grep -cx >/dev/null 'review-skipped: stopped by the user' && argv | grep -cx >/dev/null 'dispatch:ctx_x' \
  && ok "SP9 決着済みの reviewer でも依頼側を進ませる" || fail "SP9 (rc=$rc)"; teardown

# SP10: 依頼側も決着済みなら何も送らない（待っている者が居ない）
setup; echo '["worker_done|task_r|ctx_r|succeeded","worker_done|task_x|ctx_x|succeeded"]' > "$SD/received.json"
st --role design_review >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 ]] && ! grep -q 'orchestration send' "$ORCA_STUB_DIR/calls.log" \
  && ok "SP10 依頼側も決着済みなら送らない" || fail "SP10 (rc=$rc)"; teardown

# SP11: 決着済みの reviewer には abort-reviewer を送らない（読む者が居ない）
setup; echo '["worker_done|task_r|ctx_r|succeeded"]' > "$SD/received.json"
st --role design >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && -f "$SD/roles/design/stopped.json" ]] \
  && ! grep -q 'orchestration send' "$ORCA_STUB_DIR/calls.log" \
  && ok "SP11 決着済みの reviewer には送らない" || fail "SP11 (rc=$rc)"; teardown

# SP12: ★ **止めた役をもう一度止めても失敗にしない。**記録は上書きせず、止め直しもしない。
#       依頼側への知らせは今回も送る（前回届かなかったかもしれない）
setup; mkdir -p "$SD/roles/design_review"; echo '{"stopped_at":1,"by":"user"}' > "$SD/roles/design_review/stopped.json"
echo 1 > "$ORCA_STUB_DIR/orchestration_worker-stop.rc"
err=$(st --role design_review 2>&1 >/dev/null); rc=$?
[[ "$rc" -eq 0 && "$(jq -r '.stopped_at' "$SD/roles/design_review/stopped.json")" == 1 \
   && "$err" == *"already stopped"* && -z "$(stops)" ]] \
  && argv | grep -cx >/dev/null 'review-skipped: stopped by the user' \
  && ok "SP12 止めた役を止め直しても 0" || fail "SP12 (rc=$rc err=$err)"; teardown

# SP13: exec を止めたら exec_review へ abort-reviewer（design の組と同じ）
setup
jq -nc '{integration_role:"exec",roles:{
  design:{terminal:"term_w",task:"task_x",dispatch:"ctx_x"},
  exec:{terminal:"term_e",task:"task_e",dispatch:"ctx_e"},
  exec_review:{terminal:"term_q",task:"task_q",dispatch:"ctx_q"}}}' > "$SD/workers.json"
echo '["worker_done|task_x|ctx_x|succeeded"]' > "$SD/received.json"
released ctx_e
st --role exec >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && -f "$SD/roles/exec/stopped.json" ]] \
  && argv | grep -cx >/dev/null 'abort-reviewer: stopped by the user' && argv | grep -cx >/dev/null 'dispatch:ctx_q' \
  && ok "SP13 exec を止めたら exec_review を終わらせる" || fail "SP13 (rc=$rc)"; teardown

# SP14: ★ **Orca が決着済みと言う worker は release で閉じる。**worker_done は届いたが、親がまだ
#       drain していない。release は出力を保存してから閉じる。stop は打たない
setup
echo '{"ok":true,"result":{"worker":{"state":"succeeded"},"dispatch":{"status":"completed"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
st --role design_review >/dev/null 2>&1; rc=$?
wr=$(grep 'orchestration worker-release' "$ORCA_STUB_DIR/calls.log" | head -1)
[[ "$rc" -eq 0 && "$wr" == *'--dispatch ctx_r'* ]] \
  && ! grep -qE 'worker-stop|terminal close' "$ORCA_STUB_DIR/calls.log" \
  && ok "SP14 決着済みの worker は release で閉じる" || fail "SP14 (rc=$rc wr=$wr)"; teardown

# SP15: ★ **receipt が ok でも、Orca が端末を保持したままなら「閉じた」と言わない**（実測 O43）。
#       記録は残し、1 で返して理由を言う
setup; row ctx_r retained user_takeover
err=$(st --role design_review 2>&1 >/dev/null); rc=$?
[[ "$rc" -eq 1 && -f "$SD/roles/design_review/stopped.json" \
   && "$err" == *'releaseState: retained, retainedReason: user_takeover'* ]] \
  && ! grep -q 'terminal close' "$ORCA_STUB_DIR/calls.log" \
  && ok "SP15 保持されたままなら閉じたと言わない" || fail "SP15 (rc=$rc err=$err)"; teardown

# SP16: ★ **worker の状態が読めなければ、止めも閉じもしない。**記録は残す（生死の分からないものには触らない）
setup; echo '{"ok":false,"error":{"code":"unavailable"}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
st --role design_review >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 && -f "$SD/roles/design_review/stopped.json" && -z "$(stops)" ]] \
  && ok "SP16 状態が読めなければ止めない" || fail "SP16 (rc=$rc)"; teardown

# SP16b: ★ **ok でも、決着か稼働かの証拠が読めなければ何も打たない。**state が無い・outcome_unknown などは
#        「読めない」と同じ（証拠の無いまま stop すると、決着済みの worker の出力を保存せずに閉じうる）
setup; echo '{"ok":true,"result":{}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
st --role design_review >/dev/null 2>&1; a=$?; a_stops=$(stops); teardown
setup; echo '{"ok":true,"result":{"worker":{"state":"outcome_unknown"},"dispatch":{"status":"dispatched"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
err=$(st --role design_review 2>&1 >/dev/null); b=$?
[[ "$a" -eq 1 && -z "$a_stops" && "$b" -eq 1 && -z "$(stops)" && -f "$SD/roles/design_review/stopped.json" \
   && "$err" == *"state 'outcome_unknown'"* ]] \
  && ok "SP16b 証拠が読めなければ止めない" || fail "SP16b ($a/$b err=$err)"; teardown

# SP17: 読み直しができなければ「閉じた」と言わない（一覧が読めない / その worker が載っていない）
setup; echo 7 > "$ORCA_STUB_DIR/orchestration_worker-list.rc"
st --role design_review >/dev/null 2>&1; a=$?; teardown
setup; row ctx_x released; jq -c '.result.workers |= map(select(.dispatchId != "ctx_r"))' \
  "$ORCA_STUB_DIR/orchestration_worker-list" > "$ORCA_STUB_DIR/l" && mv "$ORCA_STUB_DIR/l" "$ORCA_STUB_DIR/orchestration_worker-list"
st --role design_review >/dev/null 2>&1; b=$?
[[ "$a" -eq 1 && "$b" -eq 1 ]] && ok "SP17 読み直せなければ閉じたと言わない" || fail "SP17 ($a/$b)"; teardown

# SP18: zsh から呼んでも同じ結果になる（設計 3-5。呼び出し側のシェルに依存しない）
if command -v zsh >/dev/null 2>&1; then
  setup; echo '{"detected_at":5}' > "$SD/stall.json"
  zsh -c 'node "$1" --status-dir "$2" --snooze' zsh "$S" "$SD" >/dev/null 2>&1; rc=$?
  [[ "$rc" -eq 0 ]] && jq -e 'has("snoozed_at") and (has("detected_at") | not)' "$SD/stall.json" >/dev/null \
    && ok "SP18 zsh から呼んでも同じ結果" || fail "SP18 (rc=$rc)"; teardown
else
  echo "SKIP: SP18 zsh が無い"
fi

# SP19: ★ **Orca が start_unknown と言う worker も止める。**生死のどちらの証拠でもないが、worker-stop は dispatch を
#       fence するので、生きていても死んでいても「止める」として正しい。以前は何も打たず、止めると決めた役が
#       止まらなかった（2026-09-24）。Orca は start_unknown の worker への worker-stop を受け付ける（手で確認）
setup; echo '{"ok":true,"result":{"worker":{"state":"start_unknown"},"dispatch":{"status":"pending"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
st --role design_review >/dev/null 2>&1; rc=$?
ws=$(grep 'orchestration worker-stop' "$ORCA_STUB_DIR/calls.log" | head -1)
[[ "$rc" -eq 0 && "$ws" == *'--dispatch ctx_r'* && -f "$SD/roles/design_review/stopped.json" ]] \
  && ! grep -qE 'worker-release|terminal close' "$ORCA_STUB_DIR/calls.log" \
  && argv | grep -cx >/dev/null 'review-skipped: stopped by the user' \
  && ok "SP19 start_unknown の worker も止める" || fail "SP19 (rc=$rc ws=$ws)"; teardown

# SP20: ★ **reviewer を止めても、端末で答えを待つ design の入力欄には打たない。**review-skipped は届け、
#       design は答えを受けたあとの verdict 待ちでそれを読む（最終レビューの指摘）
setup; echo '{"ok":true,"result":{}}' > "$ORCA_STUB_DIR/terminal_send"
echo '{"asked_at":1}' > "$SD/roles/design/awaiting-user.json"
st --role design_review >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 ]] && argv | grep -cx >/dev/null 'review-skipped: stopped by the user' \
  && ! argv | grep -cx >/dev/null 'term_w' \
  && ok "SP20 答えを待つ design には打たない" || fail "SP20 (rc=$rc)"; teardown


source "$P/test/lib/parts-fixture.sh"
setup; split_task "$SD" design; nested_orca
part "$SD" api running; part "$SD" ui merged
mkdir "$ORCA_STUB_DIR/worker"
echo 'stopped failed' > "$ORCA_STUB_DIR/worker/ctx_api"
out=$(st --role design 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(stops)" == *'--dispatch ctx_x'* && "$(stops)" != *'--dispatch ctx_api'* ]] \
  && jq -e '.confirmed_at|type=="number"' "$SD/.dispatch/api/roles/exec/stopped.json" >/dev/null \
  && ok "SP21 連鎖で停止した部分を確認" || fail "SP21 ($out)"
teardown

setup; split_task "$SD" design; nested_orca
part "$SD" api running; mkdir "$ORCA_STUB_DIR/worker"
cat > "$ORCA_STUB_DIR/orchestration_worker-stop.hook" <<'HOOK'
#!/usr/bin/env bash
echo 'stop_unknown dispatched' > "$ORCA_STUB_DIR/worker/ctx_api"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_worker-stop.hook"
ap="$SD/.dispatch/api"
jq '.roles.exec_review={task:"task_r",dispatch:"ctx_r",terminal:"term_r"}' "$ap/workers.json" > "$ap/w"
mv "$ap/w" "$ap/workers.json"
out=$(node "$S" --status-dir "$ap" --role exec 2>&1); rc=$?
notified=$(grep -c 'orchestration send.*abort-reviewer:' "$ORCA_STUB_DIR/calls.log")
echo 'stop_unknown failed' > "$ORCA_STUB_DIR/worker/ctx_api"
out2=$(node "$S" --status-dir "$ap" --role exec 2>&1); rc2=$?
[[ "$rc" -eq 1 && "$out" == *'terminal switch'* && "$notified" -eq 1 && "$rc2" -eq 0 ]] \
  && [[ "$(grep -c 'worker-stop --dispatch ctx_api' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && jq -e '.confirmed_at|type=="number"' "$ap/roles/exec/stopped.json" >/dev/null \
  && ok "SP25 停止を証明できるまで同じコマンドで確かめる" || fail "SP25 ($out / $out2)"
teardown

setup; split_task "$SD" design; nested_orca; part "$SD" api not_started
ap="$SD/.dispatch/api"; jq '.roles.exec.task="task_api"' "$ap/workers.json" > "$ap/w"; mv "$ap/w" "$ap/workers.json"
echo '{"ok":true,"result":{"dispatch":null}}' > "$ORCA_STUB_DIR/orchestration_dispatch-show"
out=$(node "$S" --status-dir "$ap" --role exec 2>&1); rc=$?
[[ "$rc" -eq 0 ]] && ! grep -c 'worker-stop' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && jq -e '.confirmed_at|type=="number"' "$ap/roles/exec/stopped.json" >/dev/null \
  && ok "SP26 task だけで起動していない場合も確認" || fail "SP26 ($out)"
teardown


setup; split_task "$SD" design; nested_orca; part "$SD" api running; part "$SD" db running
mkdir "$ORCA_STUB_DIR/worker"
cat > "$ORCA_STUB_DIR/orchestration_worker-stop.hook" <<'HOOK'
#!/usr/bin/env bash
prev=""; id=""
for arg in "$@"; do [[ "$prev" != --dispatch ]] || id="$arg"; prev="$arg"; done
if [[ "$id" != ctx_api || -f "$ORCA_STUB_DIR/allow-api" ]]; then
  echo 'stopped failed' > "$ORCA_STUB_DIR/worker/$id"
fi
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_worker-stop.hook"
out=$(st --role design 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'api: exec: Orca does not say'* ]] \
  && grep -c 'worker-stop --dispatch ctx_db' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && jq -e '.confirmed_at|type=="number"' "$SD/.dispatch/db/roles/exec/stopped.json" >/dev/null \
  && ok "SP22 停止していない部分に worker-stop を発行" || fail "SP22 ($out)"
states=$(node "$P/bin/orca-state.ts" parts --status-dir "$SD")
ORCA_TERMINAL_HANDLE=term_w node "$P/bin/orca-wait.ts" --parts-of "$SD" --max-waits 1 --timeout-ms 1 >/dev/null 2>&1; before=$?
touch "$ORCA_STUB_DIR/allow-api"
out2=$(st --role design 2>&1); rc2=$?
ORCA_TERMINAL_HANDLE=term_w node "$P/bin/orca-wait.ts" --parts-of "$SD" --max-waits 1 --timeout-ms 1 >/dev/null 2>&1; after=$?
[[ "$rc2" -eq 0 && "$before" -eq 3 && "$after" -eq 5 && "$states" == *'part=api state=stopping merged=no open=exec'* \
  && "$(grep -c 'worker-stop --dispatch ctx_api' "$ORCA_STUB_DIR/calls.log")" -eq 2 ]] \
  && jq -e '.confirmed_at|type=="number"' "$SD/.dispatch/api/roles/exec/stopped.json" >/dev/null \
  && ok "SP23 失敗した部分を次の停止で確かめる" || fail "SP23 ($out2)"
teardown

setup; split_task "$SD" exec; nested_orca; part "$SD" api running
out=$(st --role design 2>&1); rc=$?
[[ "$rc" -eq 0 && ! -e "$SD/.dispatch/api/roles/exec/stopped.json" ]] \
  && ! grep -c 'ctx_api' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "SP24 まとめ役以外を止める場合は部分に触れない" || fail "SP24 ($out)"
teardown


# どの dispatch を止めるか読めないときは、停止の記録も相方への知らせも残さない。
setup; split_task "$SD" design; nested_orca; part "$SD" api not_started
ap="$SD/.dispatch/api"
jq '.roles.exec.task="task_api" | .roles.exec_review={task:"task_r",dispatch:"ctx_r",terminal:"term_r"}' \
  "$ap/workers.json" > "$ap/w"; mv "$ap/w" "$ap/workers.json"
echo 1 > "$ORCA_STUB_DIR/orchestration_dispatch-show.rc"
out=$(node "$S" --status-dir "$ap" --role exec 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'cannot read whether exec was started'* && ! -e "$ap/roles/exec/stopped.json" \
  && ! -e "$ap/stall.json" ]] && ! grep -c 'orchestration send' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "SP26b 停止を頼めない場合は相方にも知らせない" || fail "SP26b ($out)"
teardown


setup; split_task "$SD" design; nested_orca
part "$SD" api running; ap="$SD/.dispatch/api"
mkdir "$ORCA_STUB_DIR/worker"
echo 'stopped failed' > "$ORCA_STUB_DIR/worker/ctx_api"
jq '.roles.exec_review={task:"task_r",dispatch:"ctx_r",terminal:"term_r"}' "$ap/workers.json" > "$ap/w"
mv "$ap/w" "$ap/workers.json"
out=$(node "$S" --status-dir "$ap" --role exec 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(grep -c 'orchestration send.*abort-reviewer:' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && ok "SP25 部分の停止を相方の reviewer に知らせる" || fail "SP25 ($out)"
teardown

for mode in settled stopped; do
  setup; split_task "$SD" design; nested_orca
  case "$mode" in
    settled) echo '["worker_done|task_x|ctx_x|succeeded"]' > "$SD/received.json";;
    stopped) echo '{}' > "$SD/roles/design/stopped.json";;
  esac
  part "$SD" api running; mkdir "$ORCA_STUB_DIR/worker"
  echo 'stopped failed' > "$ORCA_STUB_DIR/worker/ctx_api"
  out=$(st --role design 2>&1); rc=$?
  [[ "$rc" -eq 0 ]] && jq -e '.confirmed_at|type=="number"' "$SD/.dispatch/api/roles/exec/stopped.json" >/dev/null \
    && ok "SP24 まとめ役が $mode でも部分の停止を確認" || fail "SP24 $mode ($out)"
  teardown
done


setup; split_task "$SD" design; nested_orca; part "$SD" api not_started
ap="$SD/.dispatch/api"; jq '.roles.exec.task="task_api"' "$ap/workers.json" > "$ap/w"; mv "$ap/w" "$ap/workers.json"
mkdir "$ORCA_STUB_DIR/worker"
echo 'stopped failed' > "$ORCA_STUB_DIR/worker/ctx_api"
echo '{"ok":true,"result":{"dispatch":{"id":"ctx_api","run_id":"run_n"}}}' > "$ORCA_STUB_DIR/orchestration_dispatch-show"
out=$(node "$S" --status-dir "$ap" --role exec 2>&1); rc=$?
[[ "$rc" -eq 0 ]] && jq -e '.roles.exec.dispatch=="ctx_api"' "$ap/workers.json" >/dev/null \
  && jq -e '.confirmed_at|type=="number"' "$ap/roles/exec/stopped.json" >/dev/null \
  && ok "SP26 Task だけの記録から止める dispatch を見つける" || fail "SP26 ($out)"
teardown

setup; split_task "$SD" design; nested_orca
split_without_mark "$SD"
part "$SD" api running; mkdir "$ORCA_STUB_DIR/worker"
echo 'stopped failed' > "$ORCA_STUB_DIR/worker/ctx_api"
out=$(st --role design 2>&1); rc=$?
[[ "$rc" -eq 0 ]] && jq -e '.confirmed_at|type=="number"' "$SD/.dispatch/api/roles/exec/stopped.json" >/dev/null \
  && ok "SP27 印が無くてもまとめ役と部分を止める" || fail "SP27 ($out)"
teardown


setup; divided_task "$SD"; nested_orca
full_part "$SD" api designing; full_part "$SD" ui planned
mkdir "$ORCA_STUB_DIR/worker"
cat > "$ORCA_STUB_DIR/orchestration_worker-stop.hook" <<'HOOK'
#!/usr/bin/env bash
prev=""; id=""
for arg in "$@"; do [[ "$prev" != --dispatch ]] || id="$arg"; prev="$arg"; done
echo 'stopped failed' > "$ORCA_STUB_DIR/worker/$id"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_worker-stop.hook"
out=$(st --role design 2>&1); rc=$?
calls=$(stops)
[[ "$rc" -eq 0 && "$calls" == *'--dispatch ctx_api_design '* && "$calls" == *'--dispatch ctx_api_design_review '* \
  && "$calls" != *'--dispatch ctx_ui_'* ]] \
  && ok 'SP28 子を停止すると設計中の孫タスクも停止する' || fail "SP28 ($out / $calls)"
teardown

# SP29-30: 遠くの役の行は releaseState を持たないことがある。そのときだけ、そのマシンの worker-show の liveness で決める
remote_role() { # <verdict（空なら projection なし）> <worker-list の行の resource（null なら行に state なし、none なら行なし）>
  jq '.roles.design.environment="env-1"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
  jq -nc --arg v "$1" '{ok:true,result:({worker:{state:"active"},dispatch:{status:"dispatched"}}
    + (if $v=="" then {} else {projection:{liveness:{verdict:$v}}} end))}' > "$ORCA_STUB_DIR/orchestration_worker-show"
  jq -nc --arg r "$2" '{ok:true,result:{workers:(if $r=="none" then [] else
    [{dispatchId:"ctx_x",server:{id:"env-1"},resource:($r|fromjson)}] end)}}' > "$ORCA_STUB_DIR/orchestration_worker-list"
}
for list in null none; do
  setup; remote_role exited "$list"
  out=$(st --role design 2>&1); rc=$?
  [[ "$rc" -eq 0 && "$out" == *'stopped design'* ]] \
    && grep -c 'worker-show --dispatch ctx_x --environment env-1' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok "SP29 遠くの役の停止を liveness で確かめる ($list)" || fail "SP29 $list ($rc $out)"
  teardown
done
for verdict in live ''; do
  setup; remote_role "$verdict" null
  out=$(st --role design 2>&1); rc=$?
  want=running; [[ -n "$verdict" ]] || want=unreadable
  [[ "$rc" -eq 1 && "$out" != *'stopped design'* && "$out" == *"$want"* ]] \
    && ok "SP30 $want なら止まったと言わない" || fail "SP30 $want ($rc $out)"
  teardown
done
setup; remote_role exited '{"releaseState":"retained"}'
out=$(st --role design 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'still holds its terminal (releaseState: retained'* ]] \
  && ok "SP30b 保持と言う行は保持のまま報告する" || fail "SP30b ($rc $out)"
teardown
# 止まったあとも resource:null / terminalState:retained の行が返ることがある（CLAUDE.md の A5-3）。terminalState だけでは保持と読まない
for verdict in exited live; do
  setup; remote_role "$verdict" null
  jq '.result.workers[0].terminalState="retained"' "$ORCA_STUB_DIR/orchestration_worker-list" > "$SD/w"; mv "$SD/w" "$ORCA_STUB_DIR/orchestration_worker-list"
  out=$(st --role design 2>&1); rc=$?
  [[ "$verdict" == exited && "$rc" -eq 0 && "$out" == *'stopped design'* || "$verdict" == live && "$rc" -eq 1 && "$out" == *'(running)'* ]] \
    && ok "SP29b terminalState だけの行も liveness で決める ($verdict)" || fail "SP29b $verdict ($rc $out)"
  teardown
done
# 手元の役は今までどおり、行が無ければ読み直せないと言う
setup; remote_role exited none
jq 'del(.roles.design.environment)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
out=$(st --role design 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'its state could not be read back'* ]] && ! grep -c -- '--environment' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "SP30c 手元の役は遠くに尋ねない" || fail "SP30c ($rc $out)"
teardown

# SP31: ★ **つながらないマシンの、手で起こした遠くの役は、記録する前に断る。**記録してしまうと、止まっていない worker を
#       待機が「ユーザーが止めた」と読んで成果を捨て、次の呼び出しは「止め済み」と言うので、停止は二度と届かない
manual_roles() { # 両方の役を遠くに置く
  jq '.transport="mail"|.origin="manual"|.machine="Mac 2"|.roles[].environment="env-1"' "$SD/workers.json" > "$SD/w"
  mv "$SD/w" "$SD/workers.json"
}
reachable() { jq -nc --argjson r "$1" '{ok:true,result:{runtime:{reachable:$r}}}' > "$ORCA_STUB_DIR/status"; }
asked() { grep -c '^status ' "$ORCA_STUB_DIR/calls.log"; }
while read -r role dispatch; do
  setup; manual_roles; reachable false
  out=$(st --role "$role" 2>&1); rc=$?
  [[ "$rc" -eq 1 && "$(wc -l <<<"$out" | tr -d ' ')" -eq 1 && "$out" == *"$role"* && "$out" == *'Mac 2'* \
    && "$out" == *'nothing was recorded or stopped'* && "$out" == *'again when'* \
    && ! -e "$SD/roles/$role/stopped.json" && ! -e "$SD/stall.json" \
    && "$(cat "$ORCA_STUB_DIR/calls.log")" == 'status --environment env-1 --json ' ]] \
    && ok "SP31 つながらないマシンの役は何もせずに断る ($role)" || fail "SP31 $role ($rc $out)"
  # SP31b: つながったあとの同じ呼び出しは、いつもどおり止める
  reachable true
  out=$(st --role "$role" 2>&1); rc=$?
  [[ "$rc" -eq 0 && "$out" == *"stopped $role"* && -f "$SD/roles/$role/stopped.json" && -f "$SD/stall.json" ]] \
    && grep -c "worker-stop --dispatch $dispatch " "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && grep -c 'orchestration send' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok "SP31b つながれば同じ呼び出しで止まる ($role)" || fail "SP31b $role ($rc $out)"
  teardown
done <<'ROWS'
design ctx_x
design_review ctx_r
ROWS

# SP32: 決着済み・止め済みの役は、つながらなくても今までの答えのまま。尋ねもしない
for state in settled stopped; do
  setup; manual_roles; reachable false; want='already settled'
  if [[ "$state" == settled ]]; then echo '["worker_done|task_x|ctx_x|succeeded"]' > "$SD/received.json"
  else want='already stopped'; echo '{"stopped_at":1,"by":"user"}' > "$SD/roles/design/stopped.json"; fi
  out=$(st --role design 2>&1); rc=$?
  [[ "$rc" -eq 0 && "$out" == *"$want"* && "$(asked)" -eq 0 && -z "$(stops)" ]] \
    && ok "SP32 $state の答えは変わらない" || fail "SP32 $state ($rc $out)"
  teardown
done

# SP33: 手元の役と --auto の記録（origin が無い）は、つながるかを尋ねずに今までどおり止める
for record in local auto; do
  setup; reachable false
  [[ "$record" == local ]] || { manual_roles; jq 'del(.origin,.machine)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"; }
  out=$(st --role design 2>&1); rc=$?
  [[ "$rc" -eq 0 && "$out" == *'stopped design'* && -f "$SD/roles/design/stopped.json" && "$(asked)" -eq 0 && -n "$(stops)" ]] \
    && ok "SP33 $record の役には尋ねない" || fail "SP33 $record ($rc $out)"
  teardown
done

# SP34: 断る確かめのあとでマシンが切れて停止が届かなければ、書いた記録を戻して同じことを言う。相方にも時計にも触らない
cut_on() { # <呼び出しの鍵> その呼び出しから先はつながらない
  cat > "$ORCA_STUB_DIR/$1.hook" <<HOOK
#!/usr/bin/env bash
echo '{"ok":true,"result":{"runtime":{"reachable":false}}}' > "\$ORCA_STUB_DIR/status"
echo '{"ok":false,"error":{"code":"remote_runtime_unavailable","message":"gone"}}' > "\$ORCA_STUB_DIR/$1"
echo 1 > "\$ORCA_STUB_DIR/$1.rc"
HOOK
  chmod +x "$ORCA_STUB_DIR/$1.hook"
}
for call in orchestration_worker-show orchestration_worker-stop; do
  setup; manual_roles; reachable true; cut_on "$call"
  out=$(st --role design 2>&1); rc=$?
  [[ "$rc" -eq 1 && "$(wc -l <<<"$out" | tr -d ' ')" -eq 1 && "$out" == *'Mac 2'*'nothing was recorded or stopped'*'again when'* \
    && ! -e "$SD/roles/design/stopped.json" && ! -e "$SD/stall.json" ]] && ! grep -c 'orchestration send' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok "SP34 途中で切れたら記録を残さない ($call)" || fail "SP34 $call ($rc $out)"
  rm "$ORCA_STUB_DIR/$call.hook" "$ORCA_STUB_DIR/$call.rc" "$ORCA_STUB_DIR/$call"; teardown
done
# つながっているマシンでの失敗と --auto の記録は、今までどおり記録を残す
for record in manual auto; do
  setup; manual_roles; reachable true; cut_on orchestration_worker-stop
  if [[ "$record" == manual ]]; then sed -i.bak '/"runtime"/d' "$ORCA_STUB_DIR/orchestration_worker-stop.hook"
  else jq 'del(.origin,.machine)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"; fi
  out=$(st --role design 2>&1); rc=$?
  [[ "$rc" -eq 1 && "$out" == *'design is recorded as stopped'* && -f "$SD/roles/design/stopped.json" ]] \
    && { [[ "$record" == manual ]] || [[ "$(asked)" -eq 0 ]]; } \
    && ok "SP34b $record の失敗は記録を残す" || fail "SP34b $record ($rc $out)"
  teardown
done

# SP35: Orca のアプリがマシンを切っている間、status はつながると答え、worker-show は手元の記録を ok で返す（WT229 と同じ実物の答え）。
#       記録の server.reachable が false なら、記録する前にも、停止が失敗したあとにも、つながらないのと同じに扱う
CUT="$P/test/fixtures/orca-worker-show-cut.json"
refused() { # 何も残さず、相方にも時計にも触らず、1 行で断った
  [[ "$rc" -eq 1 && "$(wc -l <<<"$out" | tr -d ' ')" -eq 1 && "$out" == *'Mac 2'*'nothing was recorded or stopped'*'again when'* \
    && ! -e "$SD/roles/design/stopped.json" && ! -e "$SD/stall.json" ]] && ! grep -c 'orchestration send' "$ORCA_STUB_DIR/calls.log" >/dev/null
}
for when in before after; do
  setup; manual_roles; reachable true; cp "$ORCA_STUB_DIR/orchestration_worker-show" "$ORCA_STUB_DIR/connected"
  if [[ "$when" == before ]]; then cp "$CUT" "$ORCA_STUB_DIR/orchestration_worker-show"; want=0
  else
    cut_on orchestration_worker-stop; want=1
    sed -i.bak "s#^echo .*\"runtime\".*#cp '$CUT' \"\$ORCA_STUB_DIR/orchestration_worker-show\"#" "$ORCA_STUB_DIR/orchestration_worker-stop.hook"
  fi
  out=$(st --role design 2>&1); rc=$?
  refused && [[ "$(stops | grep -c .)" -eq "$want" ]] && ok "SP35 手元の記録が切断を言えば止めない ($when)" || fail "SP35 $when ($rc $out)"
  # つなぎ直したあとの同じ呼び出しは止まる
  rm -f "$ORCA_STUB_DIR"/orchestration_worker-stop*; mv "$ORCA_STUB_DIR/connected" "$ORCA_STUB_DIR/orchestration_worker-show"
  out=$(st --role design 2>&1); rc=$?
  [[ "$rc" -eq 0 && "$out" == *'stopped design'* && -f "$SD/roles/design/stopped.json" ]] \
    && ok "SP35 つなぎ直せば止まる ($when)" || fail "SP35 back $when ($rc $out)"
  teardown
done
# 手元の役と --auto の記録では、記録の欄を読まず、呼び出しも増やさない
for record in local auto; do
  setup; reachable true
  [[ "$record" == local ]] || { manual_roles; jq 'del(.origin,.machine)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"; }
  cp "$CUT" "$ORCA_STUB_DIR/orchestration_worker-show"; out=$(st --role design 2>&1); rc=$?
  [[ "$rc" -eq 0 && -f "$SD/roles/design/stopped.json" && "$(asked)" -eq 0 && "$(grep -c 'worker-show --dispatch ctx_x ' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
    && ok "SP35 $record は今までどおり" || fail "SP35 $record ($rc $out)"
  teardown
done

echo "failures: $fails"; [[ "$fails" -eq 0 ]]
