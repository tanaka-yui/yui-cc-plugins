#!/usr/bin/env bash
# 完了の待ち受け。**cursor を進めるのは ack だけ** (O22 / O23)。
# ack は「batch 全件を処理した」の宣言であり、見ただけでは処理ではない (O11)。
set -uo pipefail
P="$(cd "$(dirname "$0")/.." && pwd)"
fails=0; ok() { echo "PASS: $1"; }; fail() { echo "FAIL: $1"; fails=$((fails+1)); }
setup() {
  ORCA_STUB_DIR=$(mktemp -d); export ORCA_STUB_DIR ORCA_BIN="$P/test/lib/orca-stub.sh"
  SD=$(mktemp -d); mkdir -p "$SD/roles/design"
  echo '{"run_id":"run_x","parent_handle":"term_p","repo_root":"/tmp"}' > "$SD/run.json"
  echo '{"roles":{"design":{"terminal":"term_w","task":"task_x","dispatch":"ctx_x","retained":false}}}' > "$SD/workers.json"
  echo '{"status":"executing"}' > "$SD/roles/design/status.json"
  echo '{"ok":true,"result":{"runId":"run_x","count":0,"messages":[]}}' > "$ORCA_STUB_DIR/orchestration_check"
  echo '{"ok":true,"result":{"worker":{"state":"active"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
  echo '{"ok":true,"result":{}}' > "$ORCA_STUB_DIR/orchestration_worker-retain"
}
teardown() { rm -rf "$ORCA_STUB_DIR" "$SD"; unset ORCA_BIN; }
msg() { jq -nc --arg o "${1:-succeeded}" --arg i "${2:-m1}" --arg t "${3:-task_x}" \
  '{ok:true,result:{runId:"run_x",deliveryId:"d1",count:1,messages:[
    {id:$i,type:"worker_done",payload:({taskId:$t,dispatchId:"ctx_x",outcome:$o}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"; }
object_msg() { jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d1",count:1,messages:[
    {id:"msg_object",type:"worker_done",payload:{taskId:"task_x",dispatchId:"ctx_x",outcome:"succeeded"},body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"; }
real_msg() { jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d1",count:1,messages:[
    {id:"msg_real",type:"worker_done",payload:({taskId:"task_x",dispatchId:"ctx_x",outcome:"succeeded",filesModified:["README.md"],reportPath:"/tmp/roles/design/result.md"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"; }
rejected_msg() { jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d1",count:1,messages:[
    {id:"msg_rejected",subject:"Rejected worker_done: spike done",type:"worker_done",payload:({taskId:"task_f2917652a612",dispatchId:"ctx_22efecad4b84",outcome:"succeeded",_orcaLifecycleRejection:{code:"dispatch_capability_invalid",reason:"The Dispatch capability is missing."}}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"; }
status_msg() { jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d1",count:1,messages:[
    {id:"msg_status",type:"status",payload:null,body:""}]}}' > "$ORCA_STUB_DIR/orchestration_check"; }
mixed() { jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d2",count:2,messages:[
    {id:"g1",type:"gate_request",payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:"?"},
    {id:"m1",type:"worker_done",payload:({taskId:"task_x",dispatchId:"ctx_x",outcome:"succeeded"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"; }
w() { node "$P/bin/orca-wait.ts" --status-dir "$SD" --max-waits "${1:-1}" --timeout-ms 1; }
dn() { echo '{"status":"done"}' > "$SD/roles/design/status.json"; }
er() { echo '{"status":"error"}' > "$SD/roles/design/status.json"; }

setup; node "$P/bin/orca-wait.ts" --bogus >/dev/null 2>&1
[[ $? -eq 2 ]] && ok "WT1 使用法エラー" || fail "WT1"; teardown

# WT2: check は --terminal を取る。--from は無い
setup; w >/dev/null 2>&1; l=$(grep 'orchestration check' "$ORCA_STUB_DIR/calls.log" | head -1)
[[ "$l" == *--terminal* && "$l" != *--from* ]] && ok "WT2 check の argv" || fail "WT2 ($l)"; teardown

# WT3: **status だけでは終わらない。**worker_done を受けるまで待つ
setup; dn; w >/dev/null 2>&1
[[ $? -ne 0 ]] && ok "WT3 worker_done を待つ" || fail "WT3 status だけで完了した"; teardown

# WT4: succeeded は exit 0 で outcome を stdout に出す
setup; dn; msg; out=$(w 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$out" == *"outcome=succeeded"* ]] && ok "WT4 成功で 0" || fail "WT4 (rc=$rc out=$out)"; teardown

# WT4b: 実 Orca の worker_done.payload は JSON object ではなく JSON 文字列で返る。
setup; dn; real_msg; out=$(w 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$out" == *"outcome=succeeded"* ]] && ok "WT4b 実 receipt の string payload" \
  || fail "WT4b (rc=$rc out=$out)"; teardown

# WT4c: 過去の object receipt も受け続ける。
setup; dn; object_msg; out=$(w 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$out" == *"outcome=succeeded"* ]] && ok "WT4c object payload 互換" \
  || fail "WT4c (rc=$rc out=$out)"; teardown

# WT4d: Orca が reject した worker_done は outcome が succeeded でも完了ではない。
setup; dn
echo '{"roles":{"design":{"terminal":"term_w","task":"task_f2917652a612","dispatch":"ctx_22efecad4b84","retained":false}}}' > "$SD/workers.json"
rejected_msg; out=$(w 2>&1); rc=$?
release_or_ack=$(grep -c 'worker-retain\|--ack' "$ORCA_STUB_DIR/calls.log" || true)
[[ "$rc" -eq 1 && "$out" == *"dispatch_capability_invalid"* && "$out" == *"The Dispatch capability is missing."* \
  && ! -e "$SD/received.json" && "$release_or_ack" -eq 0 ]] \
  && ok "WT4d rejected worker_done を消費しない" || fail "WT4d (rc=$rc out=$out)"; teardown

# WT4e: null payload の status は知らせとして表示し、既読にして待ち続ける（決着にはしない。WT147 も参照）
setup; status_msg; out=$(w 2>&1); rc=$?
retained=$(grep -c 'worker-retain' "$ORCA_STUB_DIR/calls.log" || true)
[[ "$rc" -eq 3 && "$out" == *"sent a status note (msg_status)"* && "$out" != *"handles only worker_done"* \
  && ! -e "$SD/received.json" && "$retained" -eq 0 ]] \
  && ok "WT4e status message は表示して待ち続ける" || fail "WT4e (rc=$rc out=$out)"; teardown

# WT5: **failed は exit 5。**merge へ進ませない
setup; er; msg failed; out=$(w 2>/dev/null); rc=$?
[[ "$rc" -eq 5 && "$out" == *"outcome=failed"* ]] && ok "WT5 失敗で 5" || fail "WT5 (rc=$rc)"; teardown

# WT6: 再実行しても outcome を復元できる（received.json が正本）
setup; er; msg failed; w >/dev/null 2>&1
echo '{"ok":true,"result":{"runId":"run_x","count":0,"messages":[]}}' > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 2>/dev/null); rc=$?
[[ "$rc" -eq 5 && "$out" == *"outcome=failed"* ]] && ok "WT6 outcome を復元" || fail "WT6 (rc=$rc)"; teardown

# WT7: **他タスクの worker_done を自分のものにしない**
setup; dn; msg succeeded m1 other; w >/dev/null 2>&1
[[ $? -ne 0 ]] && ok "WT7 identity で絞る" || fail "WT7 他タスクで完了した"; teardown

# WT8: outcome と status が食い違えば完了扱いにしない
setup; dn; msg failed; w >/dev/null 2>&1
[[ $? -ne 0 && $? -ne 5 ]] || [[ $(w >/dev/null 2>&1; echo $?) -ne 0 ]] \
  && ok "WT8 不一致では成功にしない" || fail "WT8 不一致で成功した"; teardown

# WT9: 再送されても二重に処理しない (at-least-once + 冪等消費)
setup; dn; msg succeeded m1; w >/dev/null 2>&1; msg succeeded m2; w >/dev/null 2>&1
[[ "$(jq 'length' "$SD/received.json")" == "1" ]] && ok "WT9 冪等" || fail "WT9 二重処理"; teardown

# WT10: worker_done は retain してから ack する。解放は Step 6 だけの権限（spec D12）
setup; dn; msg; w >/dev/null 2>&1
r=$(grep -n 'worker-retain' "$ORCA_STUB_DIR/calls.log" | head -1 | cut -d: -f1)
a=$(grep -n -- '--ack' "$ORCA_STUB_DIR/calls.log" | head -1 | cut -d: -f1)
[[ -n "$r" && -n "$a" && "$r" -lt "$a" ]] && ok "WT10 retain が ack より前" || fail "WT10 順序 ($r/$a)"
! grep -q 'worker-release' "$ORCA_STUB_DIR/calls.log" || fail "WT10b release を呼んだ"
[[ "$(jq -r '.roles.design.retained' "$SD/workers.json")" == "true" ]] \
  && ok "WT10c retained を記録" || fail "WT10c"; teardown

# WT11: retain の receipt が ok でなければ ack しない
setup; dn; msg
echo '{"ok":false,"error":"unavailable"}' > "$ORCA_STUB_DIR/orchestration_worker-retain"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *"worker-retain receipt was not ok"* && -e "$SD/received.json" ]] \
  && ! grep -q -- '--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT11 retain 失敗で ack しない" || fail "WT11 (rc=$rc out=$out)"; teardown

# WT11a: receipt が ok:true でも rc が非 0 なら信用せず ack しない
setup; dn; msg
echo '{"ok":true,"result":{}}' > "$ORCA_STUB_DIR/orchestration_worker-retain"
echo 7 > "$ORCA_STUB_DIR/orchestration_worker-retain.rc"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *"worker-retain failed (rc=7)"* ]] \
  && ! grep -q -- '--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT11a retain の ok:true でも非 0 rc は信用しない" || fail "WT11a (rc=$rc out=$out)"; teardown

# WT12: **処理できない型を含む batch は ack しない。**見ただけでは処理ではない (O11)
setup; dn; mixed; w >/dev/null 2>&1; rc=$?
! grep -q -- '--ack' "$ORCA_STUB_DIR/calls.log" && [[ "$rc" -eq 1 ]] \
  && ok "WT12 未対応の型を含む batch を ack しない" || fail "WT12 (rc=$rc)"; teardown

# WT13: **他タスクの worker_done を含む batch も ack しない**（捨てて cursor を進めない）
setup; dn; msg succeeded m1 other; w >/dev/null 2>&1
! grep -q -- '--ack' "$ORCA_STUB_DIR/calls.log" && ok "WT13 foreign を捨てない" \
  || fail "WT13 foreign 込みで ack した"; teardown

# WT14: 停止した worker は 4。**人の入力待ちは healthy**（CLI help の明記）。時間切れは 3
setup; echo '{"ok":true,"result":{"worker":{"state":"stopped"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"; w 3 >/dev/null 2>&1
[[ $? -eq 4 ]] || fail "WT14 停止を見逃した"; teardown
setup; echo '{"ok":true,"result":{"worker":{"state":"idle"},"observation":{"agentWait":"prompt"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"; w 1 >/dev/null 2>&1; rc=$?
l=$(grep 'worker-show' "$ORCA_STUB_DIR/calls.log" | head -1)
[[ "$rc" -eq 3 && "$l" == *--dispatch* && "$l" != *--worker* ]] \
  && ok "WT14 停止・待機・時間切れ・argv" || fail "WT14 (rc=$rc l=$l)"; teardown

# WT15: deliveryId が無い batch は不正。受信記録・retain・ack の副作用を持たない
setup; dn
jq -nc '{ok:true,result:{runId:"run_x",count:1,messages:[
  {id:"m1",type:"worker_done",payload:({taskId:"task_x",dispatchId:"ctx_x",outcome:"succeeded"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 && ! -e "$SD/received.json" ]] \
  && ! grep -q 'worker-retain\|--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT15 deliveryId 欠落は副作用なし" || fail "WT15 (rc=$rc)"; teardown

# WT16: 同じ task/dispatch の逆 outcome は 2 件目の完了として消費せず、ack しない
setup; dn; msg succeeded; w >/dev/null 2>&1
: > "$ORCA_STUB_DIR/calls.log"; msg failed m2; w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 && "$(jq 'length' "$SD/received.json")" == "1" ]] \
  && ! grep -q 'worker-retain\|--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT16 逆 outcome は fail-closed" || fail "WT16 (rc=$rc)"; teardown

# WT17: check transport failure は worker health を証明できないため 4。理由を出し、副作用を持たない
setup; dn; echo '{"ok":false,"error":"unavailable"}' > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *"check receipt was not ok"* && ! -e "$SD/received.json" ]] \
  && ! grep -q 'worker-retain\|--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT17 check ok:false を診断して副作用なし" || fail "WT17 (rc=$rc out=$out)"; teardown

# WT18: worker-show transport failure は 4、ack しない
setup; echo '{"ok":false,"error":"unavailable"}' > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *"worker-show receipt was not ok"* ]] && ! grep -q -- '--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT18b worker-show ok:false を診断して受信失敗" || fail "WT18b (rc=$rc out=$out)"; teardown

# WT18c: ack 側の transport failure も判定不能（4）。batch は replay される。
setup; dn; msg
printf '%s\n' '#!/usr/bin/env bash' \
  'for arg in "$@"; do [[ "$arg" == --ack ]] && printf "1\n" > "$ORCA_STUB_DIR/orchestration_check.rc"; done' \
  > "$ORCA_STUB_DIR/orchestration_check.hook"
chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *"ack transport failed; the batch will replay"* ]] \
  && ok "WT18c ack transport failure は 4" || fail "WT18c (rc=$rc out=$out)"; teardown

# WT18h: ★ **Run を引き継ぐ前に受け取った batch は、ack できなくても処理済みとして捨てる。**run-use は consumer
#        generation を上げ、Orca は前の generation の Delivery への ack を consumer_fenced で断り続ける（2026-12-13 の
#        実機: 引き継いだあとの待機が、同じ pending-batch.json で exit 4 を繰り返した）。この待機の親端末が今の
#        coordinator だと Orca が言うときだけ進む
fenced_ack() {
  printf '%s\n' '#!/usr/bin/env bash' \
    'if [[ " $* " == *" --ack "* ]]; then' \
    '  echo "{\"ok\":false,\"error\":{\"code\":\"consumer_fenced\",\"message\":\"This mailbox Delivery belongs to a fenced consumer generation.\"}}" > "$ORCA_STUB_DIR/orchestration_check"' \
    '  echo 1 > "$ORCA_STUB_DIR/orchestration_check.rc"; : > "$ORCA_STUB_DIR/acked"' \
    'elif [[ -e "$ORCA_STUB_DIR/acked" ]]; then' \
    '  echo "{\"ok\":true,\"result\":{\"runId\":\"run_x\",\"count\":0,\"messages\":[]}}" > "$ORCA_STUB_DIR/orchestration_check"' \
    '  rm -f "$ORCA_STUB_DIR/orchestration_check.rc"' \
    'fi' > "$ORCA_STUB_DIR/orchestration_check.hook"
  chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
  jq -nc --arg h "$1" '{ok:true,result:{run:{id:"run_x",coordinator_handle:$h}}}' > "$ORCA_STUB_DIR/orchestration_run-show"
}
setup; dn; msg; fenced_ack term_p
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *"dropping it"* && ! -e "$SD/pending-batch.json" && -e "$SD/received.json" ]] \
  && ok "WT18h 引き継ぐ前の batch は ack できなくても捨てて進む" || fail "WT18h (rc=$rc out=$out)"; teardown

# WT18i: coordinator が別の端末なら、fence されているのはこの待機。batch を残して 4 にし、引き継ぎの入口を言う
setup; dn; msg; fenced_ack term_other
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *"ack transport failed; the batch will replay"* && -e "$SD/pending-batch.json" ]] \
  && [[ "$out" == *"orca-rebind.ts --status-dir $SD"* && "$out" != *"dropping it"* ]] \
  && ok "WT18i 別の端末が coordinator なら batch を残して引き継ぎを案内する" || fail "WT18i (rc=$rc out=$out)"; teardown

# WT18j: 記録した親端末が閉じていれば（2026-12-13 の実機: check は rc=1 と stable_pane_required）、理由と引き継ぎの入口を言う
setup; dn
echo '{"ok":false,"error":{"code":"stable_pane_required","message":"The coordinator terminal has no stable pane identity."}}' > "$ORCA_STUB_DIR/orchestration_check"
echo 1 > "$ORCA_STUB_DIR/orchestration_check.rc"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *"term_p"*"stable_pane_required"* && "$out" == *"orca-rebind.ts --status-dir $SD"* ]] \
  && ok "WT18j 閉じた親端末は理由と引き継ぎの入口を言う" || fail "WT18j (rc=$rc out=$out)"; teardown

# WT18d: 壊れた receipt は原因を示して止め、ack しない。
setup; dn; msg; printf '%s\n' '{not-json' > "$SD/received.json"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *"received outcome record is invalid or unreadable"* ]] \
  && ! grep -q -- '--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT18d 壊れた receipt を無言で返さない" || fail "WT18d (rc=$rc out=$out)"; teardown

# WT18e: keepalive は stderr に混ざっても check JSON を壊さない (O10)。
setup; dn; msg
printf '%s\n' '#!/usr/bin/env bash' 'printf "keepalive\\n" >&2' > "$ORCA_STUB_DIR/orchestration_check.hook"
chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *"outcome=succeeded"* && "$out" != *keepalive* ]] \
  && ok "WT18e keepalive stderr を JSON に混ぜない" || fail "WT18e (rc=$rc out=$out)"; teardown

# WT18f: **空の received.json を「receipt 0 件」と読まない。**jq は空入力に空を返して 0 で
#        終わるので、検査しないと空のまま追記して write が成功し、ack が通って message が消える
setup; dn; msg; : > "$SD/received.json"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *"received outcome record in $SD is empty"* && ! -s "$SD/received.json" ]] \
  && ! grep -q 'worker-retain\|--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT18f 空の receipt 台帳を ack しない" || fail "WT18f (rc=$rc out=$out)"; teardown

# WT18g: receipt を書けなかったのは **retain の記録に失敗したのと同じ種類の事故**である。
#        ふつうの filesystem エラーなので「再実行しても無駄」の 1 ではなく、
#        「canonical な wait をやり直せ」の 4 に落とす
setup; dn; msg; chmod 500 "$SD"
out=$(w 2>&1); rc=$?
chmod -R 700 "$SD"
[[ "$rc" -eq 4 && "$out" == *"could not record the worker outcome for dispatch 'ctx_x'"* ]] \
  && ! grep -q 'worker-retain\|--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT18g receipt の write 失敗は再実行可能な 4" || fail "WT18g (rc=$rc out=$out)"; teardown

# WT19: null parent handle と非正の待機値は使用法エラー
setup; echo '{"run_id":"run_x","parent_handle":null,"repo_root":"/tmp"}' > "$SD/run.json"
w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 2 ]] && ok "WT19a null handle は使用法エラー" || fail "WT19a (rc=$rc)"; teardown
setup; node "$P/bin/orca-wait.ts" --status-dir "$SD" --max-waits 0 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 2 ]] && ok "WT19b max-waits を検証" || fail "WT19b (rc=$rc)"; teardown
setup; node "$P/bin/orca-wait.ts" --status-dir "$SD" --timeout-ms nope >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 2 ]] && ok "WT19c timeout-ms を検証" || fail "WT19c (rc=$rc)"; teardown

# WT20: Task 3 consumer 契約の string receipt をそのまま保存する
setup; dn; msg; w >/dev/null 2>&1
[[ "$(jq -c . "$SD/received.json")" == '["worker_done|task_x|ctx_x|succeeded"]' ]] \
  && ok "WT20 string receipt 互換" || fail "WT20"; teardown

# --- 2 タスクの集約待機 ---
setup2() {
  setup
  SD2=$(mktemp -d); mkdir -p "$SD2/roles/design"
  echo '{"run_id":"run_x","parent_handle":"term_p","repo_root":"/tmp"}' > "$SD2/run.json"
  echo '{"roles":{"design":{"terminal":"term_w2","task":"task_y","dispatch":"ctx_y","retained":false}}}' \
    > "$SD2/workers.json"
  echo '{"status":"executing"}' > "$SD2/roles/design/status.json"
}
teardown2() { rm -rf "$SD2"; teardown; }
w2() { node "$P/bin/orca-wait.ts" --status-dir "$SD" --status-dir "$SD2" \
         --max-waits "${1:-1}" --timeout-ms 1; }
both_msg() { jq -nc --arg o1 "${1:-succeeded}" --arg o2 "${2:-succeeded}" \
  '{ok:true,result:{runId:"run_x",deliveryId:"d9",count:2,messages:[
    {id:"n1",type:"worker_done",payload:({taskId:"task_x",dispatchId:"ctx_x",outcome:$o1}|tojson),body:""},
    {id:"n2",type:"worker_done",payload:({taskId:"task_y",dispatchId:"ctx_y",outcome:$o2}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"; }
dn2() { echo '{"status":"done"}' > "$SD2/roles/design/status.json"; }
er2() { echo '{"status":"error"}' > "$SD2/roles/design/status.json"; }

# WT21: 1 batch に 2 タスクの worker_done が同居しても、両方を正しく振り分ける
setup2; dn; dn2; both_msg; out=$(w2 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$(jq -c . "$SD/received.json")" == '["worker_done|task_x|ctx_x|succeeded"]' \
   && "$(jq -c . "$SD2/received.json")" == '["worker_done|task_y|ctx_y|succeeded"]' ]] \
  && ok "WT21 receipt を振り分ける" || fail "WT21 (rc=$rc out=$out)"; teardown2

# WT22: settle した dispatch すべてを retain してから ack は 1 回
setup2; dn; dn2; both_msg; w2 >/dev/null 2>&1
[[ "$(grep -c 'worker-retain' "$ORCA_STUB_DIR/calls.log")" -eq 2 \
   && "$(grep -c -- '--ack' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && ok "WT22 retain 2 回・ack 1 回" || fail "WT22"; teardown2

# WT23: 1 件成功・1 件失敗は 5。両方の receipt は残る
setup2; dn; er2; both_msg succeeded failed; w2 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 5 && -s "$SD/received.json" && -s "$SD2/received.json" ]] \
  && ok "WT23 部分失敗は 5" || fail "WT23 (rc=$rc)"; teardown2

# WT24: 期待集合に無い dispatch が混ざったら ack も retain もしない
setup2; dn; dn2
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d9",count:2,messages:[
  {id:"n1",type:"worker_done",payload:({taskId:"task_x",dispatchId:"ctx_x",outcome:"succeeded"}|tojson),body:""},
  {id:"n3",type:"worker_done",payload:({taskId:"task_z",dispatchId:"ctx_z",outcome:"succeeded"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
w2 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 ]] && ! grep -q 'worker-retain\|--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT24 未知の dispatch を含む batch を捨てない" || fail "WT24 (rc=$rc)"; teardown2

# WT25: parent_handle が食い違う status-dir を混ぜたら使用法エラー
setup2; echo '{"run_id":"run_x","parent_handle":"term_q","repo_root":"/tmp"}' > "$SD2/run.json"
w2 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 2 ]] && ok "WT25a parent 不一致は 2" || fail "WT25a (rc=$rc)"; teardown2
setup2; echo '{"run_id":"run_y","parent_handle":"term_p","repo_root":"/tmp"}' > "$SD2/run.json"
w2 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 2 ]] && ok "WT25b run 不一致は 2" || fail "WT25b (rc=$rc)"; teardown2
# WT25c: **同じ (task, dispatch) を 2 つが名乗ったら開始時に閉じる。**idx_of は先頭
#        しか返さないので、batch は片方だけに記録されたまま ack され、もう片方は永久に
#        settle しない。他の identity 不一致と同じ扱いにする。
#        **2 つの dir でも、1 つの dir の 2 役でも同じ事故である**（WT25d が後者）
setup2; cp "$SD/workers.json" "$SD2/workers.json"
out=$(w2 2>&1); rc=$?
[[ "$rc" -eq 2 && "$out" == *"the same dispatch is named twice"* ]] \
  && ok "WT25c 同一 dispatch の重複は 2" || fail "WT25c (rc=$rc out=$out)"; teardown2

# WT26: 片方だけ終端なら終わらない（もう片方を待ち続けて時間切れ 3）。
#       **先に settle した dispatch を health check にかけない** — 実測では決着済みの
#       worker-show は state 'succeeded' を返し、許容集合の外なので、まだ働いている
#       兄弟ごと wait を 4 で落としてしまう
setup2; dn; msg
printf '%s\n' '#!/usr/bin/env bash' \
  'st=active; for a in "$@"; do [[ "$a" == ctx_x ]] && st=succeeded; done' \
  'printf "{\"ok\":true,\"result\":{\"worker\":{\"state\":\"%s\"},\"observation\":{\"agentWait\":null}}}\n" \
     "$st" > "$ORCA_STUB_DIR/orchestration_worker-show"' \
  > "$ORCA_STUB_DIR/orchestration_worker-show.hook"
chmod +x "$ORCA_STUB_DIR/orchestration_worker-show.hook"
out=$(w2 2 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" != *"is 'succeeded'"* ]] \
  && ok "WT26 決着済みを health check せず全件終端まで待つ" || fail "WT26 (rc=$rc out=$out)"; teardown2

# --- レビューモード: 1 タスクに 2 dispatch (Stage B) ---
# ★ ここが壊れると **batch ごと永久に詰まる**。reviewer の worker_done を未知として
#   扱った瞬間、drain は ack せずに戻り、design の成果も取り出せなくなる。
setup_rv() {
  setup
  mkdir -p "$SD/roles/design_review"
  jq -nc '{roles:{
      design:       {terminal:"term_d",task:"task_d",dispatch:"ctx_d",retained:false},
      design_review:{terminal:"term_r",task:"task_r",dispatch:"ctx_r",retained:false}}}' \
    > "$SD/workers.json"
  echo '{"status":"executing"}' > "$SD/roles/design_review/status.json"
}
both_msg() { jq -nc --arg dz "${1:-succeeded}" --arg rv "${2:-succeeded}" \
  '{ok:true,result:{runId:"run_x",deliveryId:"d1",count:2,messages:[
    {id:"m_r",type:"worker_done",payload:({taskId:"task_r",dispatchId:"ctx_r",outcome:$rv}|tojson),body:""},
    {id:"m_d",type:"worker_done",payload:({taskId:"task_d",dispatchId:"ctx_d",outcome:$dz}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"; }
only_d_msg() { jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d1",count:1,messages:[
    {id:"m_d",type:"worker_done",payload:({taskId:"task_d",dispatchId:"ctx_d",outcome:"succeeded"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"; }
only_r_msg() { jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d1",count:1,messages:[
    {id:"m_r",type:"worker_done",payload:({taskId:"task_r",dispatchId:"ctx_r",outcome:"succeeded"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"; }
rvdn() { echo '{"status":"done"}' > "$SD/roles/design_review/status.json"; }

# WT30: 1 batch に 2 役の worker_done が同居しても両方を振り分け、ack は 1 回。
setup_rv; both_msg; dn; rvdn
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 0 ]] \
  && [[ "$(grep -c -- '--ack d1' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && [[ "$(grep -c 'worker-retain' "$ORCA_STUB_DIR/calls.log")" -eq 2 ]] \
  && [[ "$(jq -r '[.roles[].retained] | sort | join(",")' "$SD/workers.json")" == "true,true" ]] \
  && ok "WT30 2 役の worker_done を振り分け、retain 2 回・ack 1 回" || fail "WT30 (rc=$rc out=$out)"; teardown

# WT31: ★ **reviewer の worker_done を待たずに終わらない。**先に戻ると、その message は
#       あとから来て次の batch を詰まらせる。design だけ終端でも 3 (継続) である。
setup_rv; only_d_msg; dn
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && ok "WT31 reviewer の receipt が揃うまで終端にしない" || fail "WT31 (rc=$rc out=$out)"; teardown

# WT32: ★ **タスクの結末を決めるのは design。**reviewer が失敗しても、それは
#       「レビューが付かなかった」であって成果が失われたわけではない。黙らせもしない。
setup_rv; both_msg succeeded failed; dn
echo '{"status":"error"}' > "$SD/roles/design_review/status.json"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *'role=design_review'* && "$out" == *'outcome=failed'* ]] \
  && ok "WT32 reviewer の失敗はタスクを失敗にしない（が黙らせない）" || fail "WT32 (rc=$rc out=$out)"; teardown

# WT33: design が失敗すればタスクは失敗 (5)。reviewer が成功していても変わらない。
setup_rv; both_msg failed succeeded; er; rvdn
w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 5 ]] && ok "WT33 design の失敗はタスクの失敗" || fail "WT33 (rc=$rc)"; teardown

# WT34: 未 dispatch の役は飛ばす。片方だけ task があって dispatch が無いのは
#       **記録の破れ**なので開始時に閉じる（routing できない worker_done が来る）。
setup_rv
jq -nc '{roles:{design:{},design_review:{terminal:"term_r",task:"task_r",dispatch:"ctx_r",retained:false}}}' \
  > "$SD/workers.json"
only_r_msg; w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 3 ]] || fail "WT34 未 dispatch の役を飛ばせていない (rc=$rc)"
jq -nc '{roles:{design:{task:"task_d"},design_review:{task:"task_r",dispatch:"ctx_r"}}}' \
  > "$SD/workers.json"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 2 && "$out" == *"incomplete for role 'design'"* ]] \
  && ok "WT34 未 dispatch は飛ばし、片欠けは開始時に閉じる" || fail "WT34 片欠け (rc=$rc out=$out)"; teardown

# WT35: 1 つの status dir の 2 役が同じ dispatch を名乗ったら開始時に閉じる（WT25c の同型）。
setup_rv
jq -nc '{roles:{design:{task:"task_d",dispatch:"ctx_same"},
                design_review:{task:"task_d",dispatch:"ctx_same"}}}' > "$SD/workers.json"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 2 && "$out" == *"the same dispatch is named twice"* ]] \
  && ok "WT35 同一 dir の 2 役の重複も 2" || fail "WT35 (rc=$rc out=$out)"; teardown

# WT36: ★ **1 タスクに 3 dispatch（design / design_review / exec）でも取りこぼさない。**
#       exec は 2 段目で足されるので、待機の期待集合は **そのときの workers.json** から
#       作られる。集合の作り方が役の数に依存していたら、ここで落ちる。
setup
mkdir -p "$SD/roles/design_review" "$SD/roles/exec"
jq -nc '{integration_role:"exec", roles:{
    design:       {terminal:"t_d",task:"task_d",dispatch:"ctx_d",retained:false},
    design_review:{terminal:"t_r",task:"task_r",dispatch:"ctx_r",retained:false},
    exec:         {terminal:"t_x",task:"task_x2",dispatch:"ctx_x2",retained:false}}}' \
  > "$SD/workers.json"
for r in design design_review exec; do echo '{"status":"done"}' > "$SD/roles/$r/status.json"; done
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d3",count:3,messages:[
  {id:"a",type:"worker_done",payload:({taskId:"task_d",dispatchId:"ctx_d",outcome:"succeeded"}|tojson),body:""},
  {id:"b",type:"worker_done",payload:({taskId:"task_r",dispatchId:"ctx_r",outcome:"succeeded"}|tojson),body:""},
  {id:"c",type:"worker_done",payload:({taskId:"task_x2",dispatchId:"ctx_x2",outcome:"succeeded"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 0 ]] \
  && [[ "$(grep -c 'worker-retain' "$ORCA_STUB_DIR/calls.log")" -eq 3 ]] \
  && [[ "$(grep -c -- '--ack d3' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && [[ "$(grep -c 'role=' <<<"$out")" -eq 3 ]] \
  && ok "WT36 3 役を 1 batch で drain し retain 3 回・ack 1 回" || fail "WT36 (rc=$rc) $out"
teardown

# WT37: ★ **タスクの結末を決めるのは design のままではいけない。**phase_b=on では成果は
#       exec に載る。design が done でも **exec が失敗していればタスクは失敗**である。
setup
mkdir -p "$SD/roles/exec"
jq -nc '{integration_role:"exec", roles:{
    design:{terminal:"t_d",task:"task_d",dispatch:"ctx_d",retained:false},
    exec:  {terminal:"t_x",task:"task_x2",dispatch:"ctx_x2",retained:false}}}' > "$SD/workers.json"
echo '{"status":"done"}'  > "$SD/roles/design/status.json"
echo '{"status":"error"}' > "$SD/roles/exec/status.json"
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d4",count:2,messages:[
  {id:"a",type:"worker_done",payload:({taskId:"task_d",dispatchId:"ctx_d",outcome:"succeeded"}|tojson),body:""},
  {id:"b",type:"worker_done",payload:({taskId:"task_x2",dispatchId:"ctx_x2",outcome:"failed"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 5 ]] && ok "WT37 phase_b=on では exec の失敗がタスクの失敗" || fail "WT37 (rc=$rc)"
teardown

# WT38: ★ **1 タスク 4 dispatch でも取りこぼさない。**期待集合は workers.json から
#       作られるので、役の数に依存する書き方をしていたらここで落ちる。
setup
for r in design_review exec exec_review; do mkdir -p "$SD/roles/$r"; done
jq -nc '{integration_role:"exec", roles:{
    design:       {task:"t1",dispatch:"c1",retained:false},
    design_review:{task:"t2",dispatch:"c2",retained:false},
    exec:         {task:"t3",dispatch:"c3",retained:false},
    exec_review:  {task:"t4",dispatch:"c4",retained:false}}}' > "$SD/workers.json"
for r in design design_review exec exec_review; do echo '{"status":"done"}' > "$SD/roles/$r/status.json"; done
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d5",count:4,messages:[
  {id:"a",type:"worker_done",payload:({taskId:"t1",dispatchId:"c1",outcome:"succeeded"}|tojson),body:""},
  {id:"b",type:"worker_done",payload:({taskId:"t2",dispatchId:"c2",outcome:"succeeded"}|tojson),body:""},
  {id:"c",type:"worker_done",payload:({taskId:"t3",dispatchId:"c3",outcome:"succeeded"}|tojson),body:""},
  {id:"d",type:"worker_done",payload:({taskId:"t4",dispatchId:"c4",outcome:"succeeded"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 0 ]] \
  && [[ "$(grep -c 'worker-retain' "$ORCA_STUB_DIR/calls.log")" -eq 4 ]] \
  && [[ "$(grep -c -- '--ack d5' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && [[ "$(grep -c 'role=' <<<"$out")" -eq 4 ]] \
  && ok "WT38 4 役を 1 batch で drain し retain 4 回・ack 1 回" || fail "WT38 (rc=$rc) $out"
teardown

question_msg() {   # $1=message id
  jq -nc --arg i "${1:-q1}" '{ok:true,result:{runId:"run_x",deliveryId:"dq",count:1,messages:[
    {id:$i,type:"question",subject:"Question",body:"which layout?",
     payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson)}]}}' \
    > "$ORCA_STUB_DIR/orchestration_check"
}

# WT41c: 質問した役の端末へ飛ぶコマンドを、取り次ぎの案内に添える（遠くの役は --environment 付き）
setup; question_msg q1
jq '.roles.design.environment = "mac2"' "$SD/workers.json" > "$SD/w.tmp" && mv "$SD/w.tmp" "$SD/workers.json"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 6 && "$out" == *"open design's terminal with: '$ORCA_BIN' terminal switch --terminal 'term_w' --environment 'mac2'"* ]] \
  && ok "WT41c 質問した役の端末へ飛ぶコマンドを出す" || fail "WT41c (rc=$rc)"; teardown

# WT41: ★ **`question` は詰まりではなく「人へ取り次げ」である。**worker は `ask` で
#       ブロックしており、**親は `orchestration reply` で答えられる**。未知として扱って
#       batch を止めると、答えれば進む dispatch が永久に止まる（実測で踏んだ）。
setup; question_msg q1
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 6 ]] \
  && [[ "$out" == *'which layout?'* ]] \
  && [[ "$out" == *'orchestration reply --id q1'* ]] \
  && ! grep -q -- '--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT41 question は exit 6 で中継へ回し、ack しない" || fail "WT41 (rc=$rc) $out"
teardown

# WT42: ★ **一度出した質問で二度止まらない。**取り次いだ時点で用は済んでいる
#       （worker が動き出すのは `reply` であって ack ではない）。記録しないと、
#       答えたあとも同じ質問で永久に止まり続ける。
setup; question_msg q1
w >/dev/null 2>&1
[[ "$(jq -c . "$SD/questions.json" 2>/dev/null)" == '["q1"]' ]] || fail "WT42 記録していない"
question_msg q1; dn
out=$(w 2>&1); rc=$?
[[ "$rc" -ne 6 ]] && [[ "$out" == *'already relayed'* ]] \
  && ok "WT42 取り次ぎ済みの質問では止まらない" || fail "WT42 (rc=$rc) $out"
teardown

# WT43: 別の質問なら改めて取り次ぐ（記録は id 単位である）。
setup; question_msg q1; w >/dev/null 2>&1
question_msg q2; out=$(w 2>&1); rc=$?
[[ "$rc" -eq 6 && "$out" == *'--id q2'* ]] \
  && ok "WT43 別の質問は改めて取り次ぐ" || fail "WT43 (rc=$rc)"
teardown

# WT44: ★ **答え終えた質問は queue から流れなければならない。**同じ batch に載っている
#       `worker_done` は、質問が退かない限り永久に後ろで待つ（実測で踏んだ）。
#       1 回目は取り次いで止まり、2 回目は通って batch ごと ack される。
setup; dn
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d9",count:2,messages:[
  {id:"q9",type:"question",payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:"?"},
  {id:"m9",type:"worker_done",payload:({taskId:"task_x",dispatchId:"ctx_x",outcome:"succeeded"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
w >/dev/null 2>&1; rc1=$?
acked1=$(grep -c 'orchestration check.*--ack' "$ORCA_STUB_DIR/calls.log")
w >/dev/null 2>&1; rc2=$?
acked2=$(grep -c 'orchestration check.*--ack' "$ORCA_STUB_DIR/calls.log")
[[ "$rc1" -eq 6 && "$acked1" -eq 0 && "$rc2" -eq 0 && "$acked2" -ge 1 ]] \
  && ok "WT44 答えたあと同じ batch が流れる" || fail "WT44 (rc=$rc1/$rc2 ack=$acked1/$acked2)"
teardown

# ── 起床（アイドルな worker を動かす）────────────────────────────────────
# ★ **配送は起床ではない。**`orchestration send` はメールボックスに入れるだけで、ターンを
#   終えた worker を起こさない（実測 2026-09-10: 1 Run の 4 worker 全員が
#   `completion-accepted` を未読のまま停止した）。返事を出したら端末も叩く。
wsetup() {   # merge_ready を 1 通投げて、親が返事を返す場面を作る
  setup; mkdir -p "$SD/roles/design"; printf 'did it\n' > "$SD/roles/design/result.md"
  echo '{"ok":true,"result":{}}' > "$ORCA_STUB_DIR/terminal_send"
  jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"dm",count:1,messages:[
    {id:"mr",type:"merge_ready",subject:"merge_ready: n1",
     payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:""}]}}' \
    > "$ORCA_STUB_DIR/orchestration_check"
}
typed() { tr '\037' '\n' < "$ORCA_STUB_DIR/argv.log" 2>/dev/null | grep -c '^term_w$'; }

# WT40: 受理を送った直後に、その役の端末を起こす。
wsetup; w >/dev/null 2>&1
grep -q 'terminal send' "$ORCA_STUB_DIR/calls.log" && [[ "$(typed)" -ge 1 ]] \
  && ok "WT60 受理のあとに端末を起こす" || fail "WT60"
teardown

# WT41: 差し戻しでも同じ。**返事を出した以上、読ませなければ意味が無い。**
wsetup; rm -f "$SD/roles/design/result.md"; w >/dev/null 2>&1
a=$(tr '\037' '\n' < "$ORCA_STUB_DIR/argv.log")
grep -q 'completion-remediation' <<<"$a" && grep -qxF 'term_w' <<<"$a" \
  && ok "WT61 差し戻しのあとも起こす" || fail "WT61"
teardown

# WT42: ★ **起こせなくても batch を止めない。**配送は send の exit code で確定している。
#      起床の失敗でそれを覆すと、届いた返事が「届かなかったこと」にされる。
wsetup; echo '{"ok":false,"error":{"message":"gone"}}' > "$ORCA_STUB_DIR/terminal_send"
w >/dev/null 2>&1; rc=$?
[[ "$rc" -ne 4 ]] && grep -q 'completion-accepted' "$ORCA_STUB_DIR/argv.log" \
  && ok "WT62 起床の失敗は batch を止めない" || fail "WT62 (rc=$rc)"
teardown

# WT43: ★ **待機中も起こし直す。**返事の直後の 1 回が空振りしたら、24 時間だれも
#      気づかない。merge_ready_sent のまま返事済みの役だけを、間隔をあけて叩く。
setup; mkdir -p "$SD/roles/design"
echo '{"ok":true,"result":{}}' > "$ORCA_STUB_DIR/terminal_send"
printf '%s\n' '{"phase":"merge_ready_sent","generation":1,"nonce":"n1"}' \
  > "$SD/roles/design/completion.json"
ORCA_WAKE_INTERVAL_SECONDS=0 node "$P/bin/orca-wait.ts" --status-dir "$SD" \
  --max-waits 2 --timeout-ms 1 >/dev/null 2>&1
[[ "$(typed)" -ge 2 ]] && ok "WT63 待機中も起こし直す" || fail "WT63 (typed=$(typed))"
teardown

# WT44: ★ **間隔をあける。**5 分ごとに叩くと 24 時間で 288 回になる。既定は 30 分。
setup; mkdir -p "$SD/roles/design"
echo '{"ok":true,"result":{}}' > "$ORCA_STUB_DIR/terminal_send"
printf '%s\n' '{"phase":"merge_ready_sent","generation":1,"nonce":"n1"}' \
  > "$SD/roles/design/completion.json"
node "$P/bin/orca-wait.ts" --status-dir "$SD" --max-waits 3 --timeout-ms 1 >/dev/null 2>&1
[[ "$(typed)" -eq 1 ]] && ok "WT64 起こし直しは間隔をあける" || fail "WT64 (typed=$(typed))"
teardown

# WT45: 働いている役（merge_ready をまだ出していない）は叩かない。
setup; mkdir -p "$SD/roles/design"
echo '{"ok":true,"result":{}}' > "$ORCA_STUB_DIR/terminal_send"
printf '%s\n' '{"phase":"prepared","generation":1,"nonce":"n1"}' \
  > "$SD/roles/design/completion.json"
ORCA_WAKE_INTERVAL_SECONDS=0 node "$P/bin/orca-wait.ts" --status-dir "$SD" \
  --max-waits 2 --timeout-ms 1 >/dev/null 2>&1
[[ "$(typed)" -eq 0 ]] && ok "WT65 働いている役は叩かない" || fail "WT65 (typed=$(typed))"
teardown

# ── waiter_exists ────────────────────────────────────────────────────────
# ★ 段を足すと待機を一度止めて再起動することになるが、**サーバ側の waiter は
#   すぐには消えない**（実測 2026-09-10: 再起動が waiter_exists で弾かれ、親が降りた）。
#   これは「壊れた」ではなく「まだ空いていない」なので、待って試し直す。
# `--wait` のときだけ失敗させる。最初の drain の check は通さないと、待機に入る前に降りる
fail_on_wait() {   # $1=error code
  cat > "$ORCA_STUB_DIR/orchestration_check.hook" <<EOS
#!/usr/bin/env bash
for a in "\$@"; do
  [[ "\$a" == --wait ]] || continue
  printf '%s\\n' '{"ok":false,"error":{"code":"$1"}}' > "\$ORCA_STUB_DIR/orchestration_check"; exit 0
done
printf '%s\\n' '{"ok":true,"result":{"runId":"run_x","count":0,"messages":[]}}' \
  > "\$ORCA_STUB_DIR/orchestration_check"
EOS
  chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
}
waits() { grep -c 'orchestration check .*--wait' "$ORCA_STUB_DIR/calls.log"; }

setup; fail_on_wait waiter_exists
ORCA_WAITER_RETRY_SECONDS=0 ORCA_WAITER_RETRY_TRIES=3 node "$P/bin/orca-wait.ts" \
  --status-dir "$SD" --max-waits 1 --timeout-ms 1 >/dev/null 2>&1; rc=$?
n=$(waits)
[[ "$rc" -eq 4 && "$n" -eq 4 ]] && ok "WT66 waiter_exists は試し直す" || fail "WT66 (rc=$rc n=$n)"
teardown

# WT47: waiter_exists 以外の失敗は今までどおり即 exit 4（無闇に粘らない）。
setup; fail_on_wait forbidden
ORCA_WAITER_RETRY_SECONDS=0 node "$P/bin/orca-wait.ts" --status-dir "$SD" \
  --max-waits 1 --timeout-ms 1 >/dev/null 2>&1; rc=$?
n=$(waits)
[[ "$rc" -eq 4 && "$n" -eq 1 ]] && ok "WT67 他の失敗は粘らない" || fail "WT67 (rc=$rc n=$n)"
teardown

# WT48: ★ **既定の待機は 24 時間**（5 分 × 288）。worker を 24 時間待たせるのに親が
#      1 時間で降りたら、待たせた意味が無い。
grep -q 'DEFAULT_MAX_WAITS = 288' "$P/bin/orca-wait.ts" && ok "WT68 既定の --max-waits は 288" || fail "WT68"

# WT69: ★ **heartbeat で batch を止めない。**Orca の worker preamble は 5 分ごとに
#      heartbeat を送らせる。未知の型として扱うと、起動した**全 dispatch が永久に詰まる**
#      （実測 2026-09-10）。捨てても失われる内容は無い — outcome も nonce も質問も運ばない。
setup; dn
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"dh",count:2,messages:[
  {id:"hb",type:"heartbeat",payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:""},
  {id:"m1",type:"worker_done",payload:({taskId:"task_x",dispatchId:"ctx_x",outcome:"succeeded"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$out" == *"outcome=succeeded"* ]] \
  && ok "WT69 heartbeat は batch を止めない" || fail "WT69 (rc=$rc out=$out)"
teardown


# WT70: ★ **起動後に増えた段の dispatch で batch を落とさない。**`--phase exec` は、この
#      待機が走っている最中に workers.json へ 2 段目を足す（実測 2026-09-11: exec の
#      merge_ready が unknown dispatch として exit 1 になり、wait を作り直すまで drain
#      できなかった）。ack していない以上 batch は残っているので、読み直して処理する。
setup; dn
mkdir -p "$SD/roles/exec"; echo 'built' > "$SD/roles/exec/result.md"
export WT70_SD="$SD"
cat > "$ORCA_STUB_DIR/orchestration_check.hook" <<'HOOK'
#!/usr/bin/env bash
jq -c '.roles.exec = {"terminal":"term_e","task":"task_x","dispatch":"ctx_e","retained":false}' \
  "$WT70_SD/workers.json" > "$WT70_SD/w.tmp" && mv "$WT70_SD/w.tmp" "$WT70_SD/workers.json"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d70",count:1,messages:[
  {id:"mr70",type:"merge_ready",subject:"merge_ready: n70",payload:({taskId:"task_x",dispatchId:"ctx_e"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 2>&1); rc=$?
[[ "$rc" -ne 1 && "$out" == *"accepted exec"* ]] \
  && ok "WT70 待機中に増えた dispatch を読み直して処理する" || fail "WT70 (rc=$rc out=$out)"
unset WT70_SD; teardown

# WT71: **読み直しても増えていなければ、それは本当に未知である。**ack せずに 1 で止まる。
setup; dn
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d71",count:1,messages:[
  {id:"mr71",type:"merge_ready",subject:"merge_ready: n71",payload:({taskId:"task_x",dispatchId:"ctx_zzz"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 2>&1); rc=$?
acks=$(grep -c -- '--ack' "$ORCA_STUB_DIR/calls.log" || true)
[[ "$rc" -eq 1 && "$acks" -eq 0 && "$out" == *"does not know"* ]] \
  && ok "WT71 読み直しても未知なら ack せずに止まる" || fail "WT71 (rc=$rc acks=$acks out=$out)"
teardown


# ── 無レビューの可視化 ────────────────────────────────────────────────────
# ★ レビュー役が起きているのに verdict が 1 つも残らないまま終わることが起きる
#   （実測 2026-09-11: exec の review 待ちが waiter_exists で始められず、verdict 無しで
#   成果を差し出して succeeded になった）。**差し戻さない。見えるようにする。**
reviewed_setup() {
  setup
  cat > "$SD/workers.json" <<'JSON'
{"integration_role":"exec","roles":{
  "design":{"terminal":"term_d","task":"task_x","dispatch":"ctx_x","retained":false},
  "exec":{"terminal":"term_e","task":"task_x","dispatch":"ctx_e","retained":false},
  "exec_review":{"terminal":"term_er","task":"task_x","dispatch":"ctx_er","retained":false}}}
JSON
  mkdir -p "$SD/roles/exec" "$SD/review"; printf 'built\n' > "$SD/roles/exec/result.md"
}
exec_merge_ready() { jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"dm",count:1,messages:[
  {id:"mr",type:"merge_ready",subject:"merge_ready: nx",payload:({taskId:"task_x",dispatchId:"ctx_e"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"; }

# WT72: verdict が 1 つも無ければ、受理はするが UNREVIEWED と言う。
reviewed_setup; exec_merge_ready; out=$(w 2>&1)
[[ "$out" == *"accepted exec"* && "$out" == *"UNREVIEWED"* ]] \
  && ok "WT72 無レビューの受理を名指しする" || fail "WT72 (out=$out)"; teardown

# WT73: verdict が在って届いていれば黙る。**正常な往復を警告で汚さない。**
reviewed_setup; printf 'ok\nVERDICT: approved\n' > "$SD/review/code-round-1-findings.md"
jq -nc '[{to:"exec",subject:"review-verdict: round 1",message_id:"m1",at:1}]' > "$SD/sent.json"
exec_merge_ready; out=$(w 2>&1)
[[ "$out" == *"accepted exec"* && "$out" != *"UNREVIEWED"* ]] \
  && ok "WT73 verdict が在れば警告しない" || fail "WT73 (out=$out)"; teardown

# WT77: ★ **findings が在っても、届いていなければレビューではない**（実測 2026-09-12:
#       依頼側が先に決着したため verdict が受け取られず、findings だけが残った）。
reviewed_setup; printf 'ok\nVERDICT: approved\n' > "$SD/review/code-round-1-findings.md"
exec_merge_ready; out=$(w 2>&1)
[[ "$out" == *"accepted exec"* && "$out" == *"UNREVIEWED"* ]] \
  && ok "WT77 未配送の findings はレビューと数えない" || fail "WT77 (out=$out)"; teardown

# WT74: 最終行にも載せる。result.md を読まなくても無レビューだと分かる。
reviewed_setup
printf '{"status":"done"}\n' > "$SD/roles/exec/status.json"
jq -nc '["worker_done|task_x|ctx_x|succeeded","worker_done|task_x|ctx_e|succeeded","worker_done|task_x|ctx_er|succeeded"]' \
  > "$SD/received.json"
out=$(w 2>/dev/null); rc=$?
# ★ **行ごとに見る。**文字列全体への glob は行をまたいで一致するので、design の行に
#   載っていないことを確かめたつもりで exec の行の語を拾ってしまう
l_exec=$(grep 'role=exec ' <<<"$out"); l_design=$(grep 'role=design ' <<<"$out")
[[ "$rc" -eq 0 && "$l_exec" == *"review=unreviewed"* && "$l_design" != *"review=unreviewed"* ]] \
  && ok "WT74 最終行に review=unreviewed が載る" || fail "WT74 (rc=$rc out=$out)"; teardown

# WT75: **レビュー役が起きていなければ何も足さない**（review_mode=off の既定を汚さない）。
setup; dn; msg; out=$(w 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$out" != *"review="* ]] \
  && ok "WT75 review_mode=off には足さない" || fail "WT75 (rc=$rc out=$out)"; teardown

# WT76: ★ **「誰も待っていない」をディスクに残す。**この待機は 24 時間常駐するので外から
#      止められることがある（実測 2026-09-11、2 回連続: worker が同じマシンでテストを
#      並列に回し、ハーネスがメモリ逼迫で待機を停止した）。ack 前に落ちるので取りこぼしは
#      無いが、**起動し直す者が居なければ worker は永久に待つ。**気づく手がかりを残す。
setup; dn; msg; w >/dev/null 2>&1
[[ -s "$SD/wait.json" ]] \
  && [[ "$(jq -r '.pid' "$SD/wait.json")" =~ ^[0-9]+$ ]] \
  && [[ "$(jq -r '.beat' "$SD/wait.json")" =~ ^[0-9]+$ ]] \
  && [[ "$(jq -r '.window_ms' "$SD/wait.json")" =~ ^[0-9]+$ ]] \
  && ok "WT76 待機が鼓動を残す" || fail "WT76 ($(cat "$SD/wait.json" 2>/dev/null))"; teardown

# WT78: ★ **報告済みで記録前の worker を停止と読み違えない**（実測 2026-09-19、2 回）。
#       worker は worker_done を送った直後に Orca 側で 'succeeded' になるが、その
#       メッセージを drain するのは次の周回である。ここで 4 で降りると、**まだ働いている
#       兄弟タスクごと待機が落ちる。**receipt が来るまで数周だけ待つ。
setup; echo '{"ok":true,"result":{"worker":{"state":"succeeded"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(w 2 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'has not arrived yet'* ]] \
  && ok "WT78 報告済み・記録前は数周待つ" || fail "WT78 (rc=$rc) $out"; teardown

# WT79: ★ **待つのは数周だけ。**worker_done を送れずに終わった worker は、猶予を使い切った
#       ところで今までどおり 4 になる（recovery の入口を塞がない）。
setup; echo '{"ok":true,"result":{"worker":{"state":"failed"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(ORCA_WAIT_SETTLE_GRACE=1 w 3 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *"is 'failed'"* ]] \
  && ok "WT79 猶予を使い切れば 4" || fail "WT79 (rc=$rc) $out"; teardown

# ── ユーザーが止めた役（orca-stop.ts が stopped.json を書く）──
two_roles() {
  jq -nc '{integration_role:"design",roles:{
    design:{terminal:"term_w",task:"task_x",dispatch:"ctx_x",retained:false},
    design_review:{terminal:"term_r",task:"task_r",dispatch:"ctx_r",retained:false}}}' > "$SD/workers.json"
  mkdir -p "$SD/roles/design_review"
}
stop_role() { mkdir -p "$SD/roles/$1"; echo '{"stopped_at":1,"by":"user"}' > "$SD/roles/$1/stopped.json"; }
# 閉じた端末の worker-show は stopped を返す。reviewer（ctx_r）だけそう返す stub
reviewer_closed() {
  cat > "$ORCA_STUB_DIR/orchestration_worker-show.hook" <<'HOOK'
#!/usr/bin/env bash
case "$*" in *ctx_r*) s=stopped ;; *) s=active ;; esac
printf '{"ok":true,"result":{"worker":{"state":"%s"}}}\n' "$s" > "$ORCA_STUB_DIR/orchestration_worker-show"
HOOK
  chmod +x "$ORCA_STUB_DIR/orchestration_worker-show.hook"
}

# WT80: ★ **成果を載せる役を止めたら、そのタスクは失敗で終わる。**status は書きかけの
#      executing のまま残るので、status を待つと永久に終わらない。
setup; stop_role design
echo '{"ok":true,"result":{"worker":{"state":"stopped"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(w 2>/dev/null); rc=$?
[[ "$rc" -eq 5 && "$out" == *"role=design dispatch=ctx_x status_dir=$SD outcome=stopped"* \
   && "$out" == *"outcome=failed"* ]] \
  && ok "WT80 止めた作る役は失敗で終わる" || fail "WT80 (rc=$rc out=$out)"; teardown

# WT81: ★ **止めた役に worker-show をかけない。**閉じた端末は stopped を返し、かけると
#      まだ働いている兄弟ごと exit 4 で落ちる。
setup; two_roles; stop_role design_review; reviewer_closed
w 1 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 3 ]] && ok "WT81 止めた役を health check にかけない" || fail "WT81 (rc=$rc)"; teardown

# WT82: reviewer を止めても、成果が成功ならタスクは成功。その役の行は outcome=stopped。
setup; two_roles; stop_role design_review; reviewer_closed; dn
echo '["worker_done|task_x|ctx_x|succeeded"]' > "$SD/received.json"
out=$(w 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$out" == *"role=design_review dispatch=ctx_r status_dir=$SD outcome=stopped"* ]] \
  && ok "WT82 止めた reviewer はタスクを失敗にしない" || fail "WT82 (rc=$rc out=$out)"; teardown

# WT83: ★ **止めた役の merge_ready には返事をしない**（端末は閉じている）。batch は処理済みにする。
setup; two_roles; stop_role design_review; reviewer_closed
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"dmr",count:1,messages:[
  {id:"mr",type:"merge_ready",subject:"merge_ready: n1",
   payload:({taskId:"task_r",dispatchId:"ctx_r"}|tojson),body:""}]}}' > "$ORCA_STUB_DIR/orchestration_check"
w 1 >/dev/null 2>&1
! tr '\037' '\n' < "$ORCA_STUB_DIR/argv.log" | grep -c >/dev/null '^completion-' \
  && grep -q -- '--ack dmr' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT83 止めた役の merge_ready に答えない" || fail "WT83"; teardown

# WT83b: ★ **閉じる直前に届いた worker_done は記録するが、retain しない。**閉じた端末に
#       retain をかけると失敗し、batch が永久に ack されない。
setup; two_roles; stop_role design_review; reviewer_closed
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"dwd",count:1,messages:[
  {id:"wd",type:"worker_done",payload:({taskId:"task_r",dispatchId:"ctx_r",outcome:"succeeded"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
w 1 >/dev/null 2>&1
grep -q 'worker_done|task_r|ctx_r|succeeded' "$SD/received.json" 2>/dev/null \
  && ! grep 'worker-retain' "$ORCA_STUB_DIR/calls.log" | grep -c >/dev/null ctx_r \
  && grep -q -- '--ack dwd' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT83b 止めた役の receipt は記録し retain しない" || fail "WT83b"; teardown

# ── 停滞の検知（子は期限を持たないので、見つけるのは親である）──
old() { touch -t 202001010000 "$@"; }
STALL=3600

# WT84: 子が書くものが閾値を越えて変わらなければ exit 8。タスクと役を名指しする
setup; old "$SD/run.json" "$SD/roles/design/status.json"
out=$(ORCA_STALL_AFTER_SECONDS=$STALL w 2>/dev/null); rc=$?
b=$(basename "$SD")
[[ "$rc" -eq 8 && "$out" == *"stalled task=$b status_dir=$SD idle_min="* \
   && "$out" == *"stalled_role task=$b role=design phase=executing terminal=term_w"* ]] \
  && ok "WT84 停滞で 8" || fail "WT84 (rc=$rc out=$out)"; teardown

# WT85: 動いているタスクは停滞ではない（run.json も status.json も新しい）
setup; ORCA_STALL_AFTER_SECONDS=$STALL w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 3 ]] && ok "WT85 動いていれば 8 にしない" || fail "WT85 (rc=$rc)"; teardown

# WT86: ★ **親が書くファイルは変化に数えない。**数えると親の鼓動で常に「変化あり」になる
setup; old "$SD/run.json" "$SD/roles/design/status.json"
echo '[]' > "$SD/received.json"; echo '[]' > "$SD/questions.json"; echo 1 > "$SD/roles/design/.woken"
ORCA_STALL_AFTER_SECONDS=$STALL w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 8 ]] && ok "WT86 親の書き込みで時計を戻さない" || fail "WT86 (rc=$rc)"; teardown

# WT87: ★ **人を待っている役が居れば停滞ではない**（agentWait）。その時点を human.json に残す
setup; old "$SD/run.json" "$SD/roles/design/status.json"
echo '{"ok":true,"result":{"worker":{"state":"active"},"observation":{"agentWait":{"evidence":"hook"}}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
ORCA_STALL_AFTER_SECONDS=$STALL w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 3 && "$(jq -r '.last_human_at' "$SD/human.json" 2>/dev/null)" =~ ^[0-9]+$ ]] \
  && ok "WT87 人の入力待ちで時計を戻す" || fail "WT87 (rc=$rc)"; teardown

# WT88: ★ **答えるのに何時間かかっても、呼び直した直後に停滞としない。**取り次ぎ済みの
#      質問を通した時点（人が答えた直後）で時計を戻す。
setup; old "$SD/run.json" "$SD/roles/design/status.json"
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"dq",count:1,messages:[
  {id:"q1",type:"question",payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:"which?"}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
echo '["q1"]' > "$SD/questions.json"
ORCA_STALL_AFTER_SECONDS=$STALL w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 3 && -f "$SD/human.json" ]] && ok "WT88 答えた直後に停滞としない" || fail "WT88 (rc=$rc)"; teardown

# WT89: snoozed_at（「待ち続ける」と答えた時刻）から数え直す
setup; old "$SD/run.json" "$SD/roles/design/status.json"
printf '{"snoozed_at":%s}\n' "$(date +%s)" > "$SD/stall.json"
ORCA_STALL_AFTER_SECONDS=$STALL w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 3 ]] && ok "WT89 snooze から数え直す" || fail "WT89 (rc=$rc)"; teardown

# WT90: ★ **report は抜けずに記録する。同じ停滞を毎周出さない。**動き出したら記録を消す
setup; old "$SD/run.json" "$SD/roles/design/status.json"
err=$(ORCA_STALL_AFTER_SECONDS=$STALL node "$P/bin/orca-wait.ts" --status-dir "$SD" --max-waits 3 \
        --timeout-ms 1 --on-stall report 2>&1 >/dev/null); rc=$?
n=$(grep -c 'stalled task=' <<<"$err")
d1=$(jq -r '.detected_at // empty' "$SD/stall.json" 2>/dev/null)
echo '{"status":"executing"}' > "$SD/roles/design/status.json"   # 動き出した
ORCA_STALL_AFTER_SECONDS=$STALL node "$P/bin/orca-wait.ts" --status-dir "$SD" --max-waits 1 \
  --timeout-ms 1 --on-stall report >/dev/null 2>&1
[[ "$rc" -eq 3 && "$n" -eq 1 && "$d1" =~ ^[0-9]+$ ]] \
  && jq -e 'has("detected_at") | not' "$SD/stall.json" >/dev/null 2>&1 \
  && ok "WT90 report は 1 回だけ記録し、動けば消す" || fail "WT90 (rc=$rc n=$n d1=$d1)"; teardown

# WT91: ★ **決着済みのタスクを停滞として報告しない**（兄弟がまだ動いているだけ）
setup; dn; echo '["worker_done|task_x|ctx_x|succeeded"]' > "$SD/received.json"
SD2=$(mktemp -d); mkdir -p "$SD2/roles/design"; cp "$SD/run.json" "$SD2/run.json"
echo '{"roles":{"design":{"terminal":"term_y","task":"task_y","dispatch":"ctx_y","retained":false}}}' > "$SD2/workers.json"
echo '{"status":"executing"}' > "$SD2/roles/design/status.json"
old "$SD/run.json" "$SD/roles/design/status.json" "$SD/received.json"
out=$(ORCA_STALL_AFTER_SECONDS=$STALL node "$P/bin/orca-wait.ts" --status-dir "$SD" --status-dir "$SD2" \
        --max-waits 1 --timeout-ms 1 2>/dev/null); rc=$?
[[ "$rc" -eq 3 && "$out" != *stalled* ]] && ok "WT91 決着済みは停滞ではない" || fail "WT91 (rc=$rc out=$out)"
rm -rf "$SD2"; teardown

# WT92: 引数の検査。**rc 2 だけでは未知オプションと区別できない**ので、理由の文言も見る
setup
aerr=$(node "$P/bin/orca-wait.ts" --status-dir "$SD" --on-stall bogus 2>&1 >/dev/null); a=$?
berr=$(node "$P/bin/orca-wait.ts" --status-dir "$SD" --stall-after-min 0 2>&1 >/dev/null); b=$?
[[ "$a" -eq 2 && "$aerr" == *"--on-stall must be ask or report"* \
   && "$b" -eq 2 && "$berr" == *"--stall-after-min must be a positive integer"* ]] \
  && ok "WT92 停滞の引数を検査する" || fail "WT92 (a=$a aerr=$aerr b=$b berr=$berr)"; teardown

# WT93: env override 無しで `--stall-after-min` を受け付け、分を秒へ変換する
setup; old "$SD/run.json" "$SD/roles/design/status.json"
out=$(env -u ORCA_STALL_AFTER_SECONDS node "$P/bin/orca-wait.ts" --status-dir "$SD" \
        --max-waits 1 --timeout-ms 1 --stall-after-min 60 2>/dev/null); rc=$?
[[ "$rc" -eq 8 && "$out" == *"stalled task="* ]] \
  && ok "WT93 stall-after-min を分から秒へ変換して受け付ける" || fail "WT93 (rc=$rc out=$out)"; teardown

# ── phase_b=on の 2 段目と停滞（待機が読み直すのは message が来たときだけ）──
exec_json() {   # 2 段目 exec を記録した workers.json
  jq -nc '{integration_role:"exec",roles:{
    design:{terminal:"term_w",task:"task_x",dispatch:"ctx_x",retained:true},
    exec:{terminal:"term_e",task:"task_e",dispatch:"ctx_e",retained:false}}}'
}
planner_only() {   # 計画役だけが起動済み（exec はまだ）
  jq -nc '{integration_role:"exec",roles:{design:{terminal:"term_w",task:"task_x",dispatch:"ctx_x",retained:false}}}' \
    > "$SD/workers.json"
}

# WT94: ★ **待機の途中で足された exec も停滞の対象にする。**exec の最初の message までは期待集合が
#      読み直されないので、design が決着済みなだけでタスクを決着済みと数えていた。
#      決着済みの design は停滞の行に載せない。exec は最初の check の間に足す（Step 3.5 が、待機が
#      段の終わり（9）を見る前に起こした形。起動前に足されないと 9 で返る — WT95）
setup; planner_only; dn; echo '["worker_done|task_x|ctx_x|succeeded"]' > "$SD/received.json"
mkdir -p "$SD/roles/exec"; echo '{"status":"executing"}' > "$SD/roles/exec/status.json"
cat > "$ORCA_STUB_DIR/orchestration_check.hook" <<HOOK
#!/usr/bin/env bash
echo '$(exec_json)' > "$SD/workers.json"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
old "$SD/run.json" "$SD"/roles/*/status.json "$SD/received.json"
out=$(ORCA_STALL_AFTER_SECONDS=$STALL w 3 2>/dev/null); rc=$?
b=$(basename "$SD")
[[ "$rc" -eq 8 && "$out" == *"stalled_role task=$b role=exec phase=executing terminal=term_e"* \
   && "$out" != *"role=design "* ]] \
  && ok "WT94 待機中に足された exec も停滞を見る" || fail "WT94 (rc=$rc out=$out)"; teardown

# WT95: ★ **Step 3.5 を飛ばしたら黙って 24 時間待たない。**成果を載せる役が起動されていないまま
#      起動済みの役が全部決着したら、停滞の閾値を待たずに段の終わり（9）で返し、その役を名指しする
#      （2 時間後の停滞で知らせていた版は、--stall-after-min を延ばした呼び出しで 1 時間 25 分黙った）
setup; planner_only; dn; echo '["worker_done|task_x|ctx_x|succeeded"]' > "$SD/received.json"
out=$(w 2 2>/dev/null); rc=$?
b=$(basename "$SD")
[[ "$rc" -eq 9 && "$out" == *"unstarted_role task=$b role=exec"* && "$out" != *"stalled_role"* ]] \
  && ok "WT95 起動されていない exec を段の終わりとして知らせる" || fail "WT95 (rc=$rc out=$out)"; teardown

# WT96: ★ **計画役を止めたら、exec を待たずにタスクは失敗で終わる。**exec は起こされないので、
#      integration_role=exec の status を待つと永久に終わらない
setup; planner_only; stop_role design
echo '{"ok":true,"result":{"worker":{"state":"stopped"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(w 2 2>/dev/null); rc=$?
[[ "$rc" -eq 5 && "$out" == *"role=design dispatch=ctx_x status_dir=$SD outcome=stopped"* \
   && "$out" == *"outcome=failed"* ]] \
  && ok "WT96 止めた計画役は失敗で終わる" || fail "WT96 (rc=$rc out=$out)"; teardown

# WT97: 計画役が失敗して終えたら、exec は起こされない（Step 3.5）。同じくタスクは失敗で終わる
setup; planner_only; er; echo '["worker_done|task_x|ctx_x|failed"]' > "$SD/received.json"
out=$(w 2 2>/dev/null); rc=$?
[[ "$rc" -eq 5 && "$out" == *"outcome=failed"* ]] \
  && ok "WT97 失敗した計画役は exec を待たない" || fail "WT97 (rc=$rc out=$out)"; teardown

# WT98: ★ **止めた役を停滞の行に載せない。**載せると、止めたのに同じ役をまた尋ねる
setup; two_roles; stop_role design
echo '{"status":"executing"}' > "$SD/roles/design_review/status.json"
old "$SD/run.json" "$SD"/roles/*/status.json
out=$(ORCA_STALL_AFTER_SECONDS=$STALL w 2>/dev/null); rc=$?
[[ "$rc" -eq 8 && "$out" == *"role=design_review "* && "$out" != *"role=design "* ]] \
  && ok "WT98 止めた役は停滞の行に出ない" || fail "WT98 (rc=$rc out=$out)"; teardown

# WT99: brainstorm の design が書く spec.md も子の変化に数える
setup; old "$SD/run.json" "$SD/roles/design/status.json"; echo spec > "$SD/spec.md"
ORCA_STALL_AFTER_SECONDS=$STALL w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 3 ]] && ok "WT99 spec.md の変化で停滞としない" || fail "WT99 (rc=$rc)"; teardown

# WT100: ★ **決着済みの reviewer でも、依頼側がまだ待っていれば停滞の行に載せる。**verdict を
#       届けられずに終えた reviewer を止める（依頼側へ review-skipped を送る）選択肢が、
#       この行からしか作られない
setup; two_roles; echo '["worker_done|task_r|ctx_r|succeeded"]' > "$SD/received.json"
old "$SD/run.json" "$SD/roles/design/status.json"
out=$(ORCA_STALL_AFTER_SECONDS=$STALL w 2>/dev/null); rc=$?
b=$(basename "$SD")
[[ "$rc" -eq 8 && "$out" == *"stalled_role task=$b role=design_review "* \
   && "$out" == *"stalled_role task=$b role=design "* ]] \
  && ok "WT100 決着済みの reviewer も依頼側が待つ間は載せる" || fail "WT100 (rc=$rc out=$out)"; teardown

# WT101: 計画役がまだ働いている間は unstarted_role を出さない（Step 3.5 はまだ早い）
setup; planner_only; old "$SD/run.json" "$SD/roles/design/status.json"
out=$(ORCA_STALL_AFTER_SECONDS=$STALL w 2>/dev/null); rc=$?
[[ "$rc" -eq 8 && "$out" == *"role=design phase=executing"* && "$out" != *unstarted_role* ]] \
  && ok "WT101 計画役が働く間は unstarted_role を出さない" || fail "WT101 (rc=$rc out=$out)"; teardown

# WT102: ★ **置き換えた試行（superseded）からの message で batch を止めない。**orca-recover が --retry-of で
#        置き換えた dispatch は、役の `dispatch` から外れて `superseded` に残る。その dispatch の message が
#        あとから届いても未知として batch を詰まらせない（処理済みとして通し、receipt にはしない）
setup
jq -c '.roles.design.superseded = ["ctx_old"]' "$SD/workers.json" > "$SD/w" && mv "$SD/w" "$SD/workers.json"
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d1",count:2,messages:[
  {id:"o1",type:"worker_done",payload:({taskId:"task_x",dispatchId:"ctx_old",outcome:"failed"}|tojson),body:""},
  {id:"m1",type:"worker_done",payload:({taskId:"task_x",dispatchId:"ctx_x",outcome:"succeeded"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
dn
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *'superseded'* ]] \
  && [[ "$(grep -c -- '--ack d1' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && [[ "$(jq -c . "$SD/received.json")" == '["worker_done|task_x|ctx_x|succeeded"]' ]] \
  && ok "WT102 superseded の message は batch を止めない" || fail "WT102 (rc=$rc out=$out)"; teardown

# WT103: ★ **待機が読み込んだあとで置き換えられた試行の message を、現行として扱わない。**待機の途中で
#        orca-recover が dispatch を置き換え（古いものを `superseded` へ移し）、そのあとで古い試行の merge_ready /
#        worker_done が届いても、返信も receipt も retain もしない。batch は処理済みとして通し、新しい試行を待ち続ける
setup
cat > "$ORCA_STUB_DIR/orchestration_check.hook" <<HOOK
#!/usr/bin/env bash
case " \$* " in *" --wait "*) ;; *) exit 0 ;; esac
[[ -e "$ORCA_STUB_DIR/replaced" ]] && exit 0
: > "$ORCA_STUB_DIR/replaced"
jq -c '.roles.design.dispatch = "ctx_new" | .roles.design.superseded = ["ctx_x"]' "$SD/workers.json" > "$SD/w" \
  && mv "$SD/w" "$SD/workers.json"
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d1",count:2,messages:[
  {id:"mr",type:"merge_ready",subject:"merge_ready: n1",payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:""},
  {id:"o1",type:"worker_done",payload:({taskId:"task_x",dispatchId:"ctx_x",outcome:"failed"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'superseded'* ]] \
  && [[ "$(grep -c -- '--ack d1' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && ! grep -qE '^orchestration send|worker-retain' "$ORCA_STUB_DIR/calls.log" \
  && [[ ! -e "$SD/received.json" ]] \
  && ok "WT103 待機中に置き換えられた試行の message は現行として扱わない" || fail "WT103 (rc=$rc out=$out)"; teardown

# WT103b: 置換済みの message を通した後は期待集合を読み直し、新しい dispatch の health を見る。
setup
cat > "$ORCA_STUB_DIR/orchestration_check.hook" <<HOOK
#!/usr/bin/env bash
[[ -e "$ORCA_STUB_DIR/replaced" ]] && exit 0
: > "$ORCA_STUB_DIR/replaced"
jq -c '.roles.design.dispatch = "ctx_new" | .roles.design.superseded = ["ctx_x"]' "$SD/workers.json" > "$SD/w" \
  && mv "$SD/w" "$SD/workers.json"
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d1",count:1,messages:[
  {id:"o1",type:"worker_done",payload:({taskId:"task_x",dispatchId:"ctx_x",outcome:"failed"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
HOOK
cat > "$ORCA_STUB_DIR/orchestration_worker-show.hook" <<HOOK
#!/usr/bin/env bash
case " \$* " in
  *" --dispatch ctx_x "*) echo '{"ok":true,"result":{"worker":{"state":"failed"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show" ;;
  *) echo '{"ok":true,"result":{"worker":{"state":"active"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show" ;;
esac
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_check.hook" "$ORCA_STUB_DIR/orchestration_worker-show.hook"
out=$(ORCA_WAIT_SETTLE_GRACE=1 w 4 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'superseded'* && "$out" != *"the worker for dispatch 'ctx_x' is 'failed'"* ]] \
  && [[ ! -e "$SD/received.json" ]] \
  && ok "WT103b 置換後は新しい dispatch の health を見る" || fail "WT103b (rc=$rc out=$out)"; teardown

# WT104: ★ retain 中に workers.json が読めなくなっても、空の記録で上書きせず batch を ack しない。
setup; dn; msg
cat > "$ORCA_STUB_DIR/orchestration_worker-retain.hook" <<HOOK
#!/usr/bin/env bash
: > "$SD/workers.json"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_worker-retain.hook"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *'could not record the retention'* && ! -s "$SD/workers.json" ]] \
  && ! grep -q -- '--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT104 読めない記録を上書きせず ack しない" || fail "WT104 (rc=$rc out=$out)"; teardown

# WT105: ★ 読めない workers.json は superseded ではない。receipt 無しで ack してはならない。
setup; dn; msg
cat > "$ORCA_STUB_DIR/orchestration_check.hook" <<HOOK
#!/usr/bin/env bash
case " \$* " in *" --ack "*) ;; *) : > "$SD/workers.json" ;; esac
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *'cannot read workers.json'* && ! -e "$SD/received.json" ]] \
  && ! grep -q -- '--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT105 読めない記録を superseded と扱わない" || fail "WT105 (rc=$rc out=$out)"; teardown

# WT106: 読めない findings を verdict が有るものとして受理しない。
reviewed_setup; mkdir "$SD/review/code-round-1-findings.md"
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"dm",count:1,messages:[
  {id:"mr",type:"merge_ready",subject:"merge_ready: nx",payload:({taskId:"task_x",dispatchId:"ctx_er"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 2>&1)
[[ "$out" == *'has no VERDICT line'* && "$out" == *'back for remediation'* && "$out" != *'accepted exec_review'* ]] \
  && ok "WT106 読めない findings は差し戻す" || fail "WT106 (out=$out)"; teardown

# ── Orca が start_unknown と言う worker（2026-09-24、web-platform）────────────────────────────
# ★ Orca は依頼を入力したが agent のターン開始を観測できなかった。生死のどちらの証拠でもなく、動いている reviewer にも
#   出続けた。以前はここで exit 4 になり、Step 3 が起動直後に止まった
unconfirmed_show() {   # $1 = worker-show が出す端末
  jq -nc --arg t "$1" '{ok:true,result:{worker:{state:"start_unknown",stage:"turn_start_unobserved",agentTerminalHandle:$t},
    dispatch:{status:"pending"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
}
unrecorded() {   # 起動が終わらなかった役の記録（端末なし・start_incomplete）
  jq -c '.roles.design.terminal = "" | .roles.design.start_incomplete = true' "$SD/workers.json" > "$SD/w" \
    && mv "$SD/w" "$SD/workers.json"
}

# WT107: ★ **start_unknown では待ち続け、dispatch ごとに 1 回だけ言う。**毎周言うと 24 時間で 288 行になる
setup; unconfirmed_show term_w
out=$(w 2 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(grep -c "is 'start_unknown'" <<<"$out")" -eq 1 ]] \
  && ok "WT107 start_unknown では待ち続け、1 回だけ言う" || fail "WT107 (rc=$rc out=$out)"; teardown

# WT108: ★ **記録に端末が無ければ Orca が見せている端末で埋める。**start_incomplete の印は外さない（外すのは
#        ユーザーの判断 = orca-recover.ts --adopt）。起動が終わらなかった役には回復の 1 行も添える
setup; unrecorded; unconfirmed_show term_u
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'orca-recover.ts --status-dir'* && "$out" == *'--role design'* ]] \
  && jq -e '.roles.design | .terminal == "term_u" and .start_incomplete == true and .dispatch == "ctx_x"' \
       "$SD/workers.json" >/dev/null \
  && ok "WT108 記録に無い端末を埋め、印は外さない" || fail "WT108 (rc=$rc out=$out)"; teardown

# WT108b: 記録にある端末は上書きしない
setup; echo '{"ok":true,"result":{"worker":{"state":"active","agentTerminalHandle":"term_u"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(w 1 2>&1)
[[ "$(jq -r '.roles.design.terminal' "$SD/workers.json")" == term_w && "$out" != *'recorded terminal'* ]] \
  && ok "WT108b 記録にある端末は上書きしない" || fail "WT108b (out=$out)"; teardown

# WT108c: 走っている worker でも、記録に端末が無ければ埋める（Orca が後から動いていると認めた起動）
setup; unrecorded; echo '{"ok":true,"result":{"worker":{"state":"active","agentTerminalHandle":"term_u"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
w 1 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 3 && "$(jq -r '.roles.design.terminal' "$SD/workers.json")" == term_u ]] \
  && ok "WT108c 走っている worker の端末も埋める" || fail "WT108c (rc=$rc)"; teardown

# WT109: ★ **死んだ start_unknown の worker は停滞（exit 8）で見つかる。**埋めた端末を stalled_role 行が名指しするので、
#        Step 3 はその画面を読める
setup; unrecorded; unconfirmed_show term_u; old "$SD/run.json" "$SD/roles/design/status.json"
out=$(ORCA_STALL_AFTER_SECONDS=$STALL w 2>/dev/null); rc=$?
b=$(basename "$SD")
[[ "$rc" -eq 8 && "$out" == *"stalled_role task=$b role=design phase=executing terminal=term_u"* ]] \
  && ok "WT109 死んだ start_unknown は停滞として埋めた端末を名指しする" || fail "WT109 (rc=$rc out=$out)"; teardown

# WT110: 緩めたのは start_unknown だけ。outcome_unknown などは今までどおり 4
setup; echo '{"ok":true,"result":{"worker":{"state":"outcome_unknown"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(w 3 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *"is 'outcome_unknown'"* ]] \
  && ok "WT110 outcome_unknown は今までどおり 4" || fail "WT110 (rc=$rc out=$out)"; teardown

# WT111: ★ **印の無い旧形式の記録でも、端末を埋めたあと起動が終わらなかった役のまま残す**（round 1 のレビュー F2）。
#        旧形式は「端末なし・status が starting」で読まれる（lib/dispatch.ts）ので、端末だけ埋めると起動が終わったことに
#        なり、--adopt / --restart が効かなくなる。埋める書き込みで印を明示する（引き受ける側は RC30b がこの状態から見る）
setup
jq -c '.roles.design.terminal = ""' "$SD/workers.json" > "$SD/w" && mv "$SD/w" "$SD/workers.json"
echo '{"status":"starting"}' > "$SD/roles/design/status.json"
unconfirmed_show term_u
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'orca-recover.ts --status-dir'* && "$out" == *'--role design'* ]] \
  && jq -e '.roles.design | .terminal == "term_u" and .start_incomplete == true' "$SD/workers.json" >/dev/null \
  && ok "WT111 旧形式の起動未完了は端末を埋めても起動未完了のまま" || fail "WT111 (rc=$rc out=$out)"; teardown

# WT112: ★ **人を待っている worker でも、端末を埋めて start_unknown を 1 回だけ言う**（round 1 のレビュー F3）。
#        agentWait で先に読み飛ばすと、入力待ちの start_unknown の worker の端末がいつまでも埋まらない。
#        人を待つ間は停滞と数えない（human.json）のは今までどおり
setup; unrecorded
jq -nc '{ok:true,result:{worker:{state:"start_unknown",agentTerminalHandle:"term_u"},observation:{agentWait:"prompt"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(w 2 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(grep -c "is 'start_unknown'" <<<"$out")" -eq 1 && -f "$SD/human.json" ]] \
  && jq -e '.roles.design.terminal == "term_u"' "$SD/workers.json" >/dev/null \
  && ok "WT112 人を待つ start_unknown も端末を埋め、1 回だけ言う" || fail "WT112 (rc=$rc out=$out)"; teardown

# WT112b: 走っていて人を待っている worker も、記録に端末が無ければ埋める
setup; unrecorded
echo '{"ok":true,"result":{"worker":{"state":"idle","agentTerminalHandle":"term_u"},"observation":{"agentWait":"prompt"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
w 1 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 3 && "$(jq -r '.roles.design.terminal' "$SD/workers.json")" == term_u ]] \
  && ok "WT112b 人を待つ live の worker の端末も埋める" || fail "WT112b (rc=$rc)"; teardown

# WT113: worker_done を受理済みなら健康確認を飛ばすので、決着時に空の端末を補う
setup; dn; msg
jq -c '.roles.design.terminal = "" | .roles.design.start_incomplete = true | .roles.design.worktree_id = "wt_finished"' "$SD/workers.json" > "$SD/w" \
  && mv "$SD/w" "$SD/workers.json"
echo '{"ok":true,"result":{"worker":{"state":"succeeded","agentTerminalHandle":"term_finished"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
echo '{"ok":true,"result":{"terminals":[{"handle":"term_finished"},{"handle":"term_user"}]}}' \
  > "$ORCA_STUB_DIR/terminal_list"
w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 ]] && jq -e '.roles.design | .terminal == "term_finished" and (has("start_incomplete") | not) and .worktree_terminals == ["term_finished"]' \
  "$SD/workers.json" >/dev/null \
  && ! grep -q 'terminal list' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT113 決着後の端末と印を補い、所有不明の端末は記録しない" || fail "WT113 (rc=$rc)"; teardown
# ── 端末で人の答えを待つ役（ask_via=terminal の brainstorm）──
# ★ Orca の agentWait はターンを終えて端末で待つ状態を拾わない（実測 2026-09-24、sample-app）。
#   worker が書く awaiting-user.json が、タスクで子が最後に書いたものである間は人を待っているとみなす
marker() { echo '{"asked_at":1}' > "$SD/roles/design/awaiting-user.json"; }

# WT114: 印が最新なら停滞ではない。human.json を残し、どの端末が待っているかを 1 回だけ言う
setup; old "$SD/run.json" "$SD/roles/design/status.json"; marker
err=$(ORCA_STALL_AFTER_SECONDS=$STALL node "$P/bin/orca-wait.ts" --status-dir "$SD" --max-waits 2 \
        --timeout-ms 1 2>&1 >/dev/null); rc=$?
b=$(basename "$SD")
n=$(grep -c "design of $b is waiting for an answer in its terminal term_w" <<<"$err")
[[ "$rc" -eq 3 && "$n" -eq 1 && "$(jq -r '.last_human_at' "$SD/human.json" 2>/dev/null)" =~ ^[0-9]+$ ]] \
  && ok "WT114 端末で答えを待つ役は停滞ではない" || fail "WT114 (rc=$rc n=$n)"; teardown

# WT114b: 端末で答えを待つ役には、その端末へ飛ぶ terminal switch のコマンドを添える
setup; old "$SD/run.json" "$SD/roles/design/status.json"; marker
err=$(ORCA_STALL_AFTER_SECONDS=$STALL node "$P/bin/orca-wait.ts" --status-dir "$SD" --max-waits 2 \
        --timeout-ms 1 2>&1 >/dev/null); rc=$?
[[ "$rc" -eq 3 && "$err" == *"open design's terminal with: '$ORCA_BIN' terminal switch --terminal 'term_w'"* ]] \
  && ok "WT114b 答えを待つ端末へ飛ぶコマンドを出す" || fail "WT114b (rc=$rc)"; teardown

# WT115: ★ 印のあとに子の書き込みがあれば印は古い。今までどおり停滞として知らせる
setup; marker; old "$SD/run.json" "$SD/roles/design/awaiting-user.json"
touch -t 202001010100 "$SD/roles/design/status.json"
ORCA_STALL_AFTER_SECONDS=$STALL w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 8 ]] && ok "WT115 印より新しい書き込みがあれば停滞" || fail "WT115 (rc=$rc)"; teardown

# WT116: ★ 答えに何時間かかっても停滞にしない（印が古くても、最新である限り人を待っている）
setup; marker; old "$SD/run.json" "$SD/roles/design/status.json" "$SD/roles/design/awaiting-user.json"
ORCA_STALL_AFTER_SECONDS=$STALL w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 3 ]] && ok "WT116 古い印でも最新なら停滞ではない" || fail "WT116 (rc=$rc)"; teardown

# WT117: ★ 答えを待つ役（completion がまだ無い）には催促の行を打たない。打てば回答欄に入る
setup; marker; echo '{"ok":true,"result":{}}' > "$ORCA_STUB_DIR/terminal_send"
ORCA_WAKE_INTERVAL_SECONDS=0 node "$P/bin/orca-wait.ts" --status-dir "$SD" \
  --max-waits 2 --timeout-ms 1 >/dev/null 2>&1
[[ "$(typed)" -eq 0 ]] && ok "WT117 答えを待つ役は叩かない" || fail "WT117 (typed=$(typed))"; teardown

# WT118: ★ **止めた役の印は数えない。**答えを待つ design を止めたあと reviewer が決着しなければ、
#        印が最新のまま残り、停滞が二度と知らされない（最終レビューの指摘）
setup; old "$SD/run.json" "$SD/roles/design/status.json"; marker
mkdir -p "$SD/roles/design_review"; echo '{"status":"executing"}' > "$SD/roles/design_review/status.json"
echo '{"stopped_at":1,"by":"user"}' > "$SD/roles/design/stopped.json"
old "$SD/roles/design_review/status.json" "$SD/roles/design/stopped.json" "$SD/roles/design/awaiting-user.json"
jq -nc '{roles:{design:{terminal:"term_w",task:"task_x",dispatch:"ctx_x",retained:false},
  design_review:{terminal:"term_r",task:"task_r",dispatch:"ctx_r",retained:false}}}' > "$SD/workers.json"
old "$SD/workers.json"
err=$(ORCA_STALL_AFTER_SECONDS=$STALL node "$P/bin/orca-wait.ts" --status-dir "$SD" --max-waits 1 \
        --timeout-ms 1 2>&1 >/dev/null); rc=$?
[[ "$rc" -eq 8 && "$err" != *"is waiting for an answer"* ]] \
  && ok "WT118 止めた役の印は数えない" || fail "WT118 (rc=$rc)"; teardown

# WT156: exec がレビューの上限で端末に尋ねている間も停滞にしない（印は exec の role dir に書かれる）
setup; mkdir -p "$SD/roles/exec"; echo '{"status":"executing"}' > "$SD/roles/exec/status.json"
jq -nc '{roles:{design:{terminal:"term_w",task:"task_x",dispatch:"ctx_x",retained:false},
  exec:{terminal:"term_e",task:"task_e",dispatch:"ctx_e",retained:false}}}' > "$SD/workers.json"
old "$SD/run.json" "$SD/workers.json" "$SD/roles/design/status.json" "$SD/roles/exec/status.json"
echo '{"asked_at":1}' > "$SD/roles/exec/awaiting-user.json"
err=$(ORCA_STALL_AFTER_SECONDS=$STALL node "$P/bin/orca-wait.ts" --status-dir "$SD" --max-waits 2 \
        --timeout-ms 1 2>&1 >/dev/null); rc=$?
[[ "$rc" -eq 3 && "$err" == *"exec of $(basename "$SD") is waiting for an answer in its terminal term_e"* ]] \
  && ok "WT156 exec が端末で答えを待つ間は停滞ではない" || fail "WT156 (rc=$rc) $err"; teardown

# --- Orca が拒否した worker_done（_orcaLifecycleRejection） ---
# ★ 拒否通知 1 件で batch を止めると、同じ batch が受信箱の先頭に居座り、再起動しても同じ場所で止まる。
#   後ろの merge_ready に誰も答えず Run 全体が止まる（2026-10-01、web-platform の実測）。
#   dispatch が決着済みか、同じ batch に同じ dispatch の正常な worker_done があれば、拒否は記録だけして通す。
rejected() { jq -nc --arg t "$1" --arg d "$2" --arg i "${3:-rj}" \
  '{id:$i,type:"worker_done",subject:"Rejected worker_done: round 2 approved",
    payload:({taskId:$t,dispatchId:$d,outcome:"succeeded",
      _orcaLifecycleRejection:{code:"dispatch_capability_invalid",reason:"The Dispatch capability is invalid."}}|tojson),body:""}'; }
done_of() { jq -nc --arg t "$1" --arg d "$2" --arg i "$3" \
  '{id:$i,type:"worker_done",payload:({taskId:$t,dispatchId:$d,outcome:"succeeded"}|tojson),body:""}'; }
heartbeat() { jq -nc --arg i "$1" '{id:$i,type:"heartbeat",payload:"{}",body:""}'; }
batch_of() { jq -sc '{ok:true,result:{runId:"run_x",deliveryId:"d1",count:length,messages:.}}' \
  > "$ORCA_STUB_DIR/orchestration_check"; }

# WT119: 実測の batch。reviewer の拒否通知が先頭、同じ dispatch の正常な worker_done と design の worker_done が後ろ
setup_rv; dn; rvdn
{ rejected task_r ctx_r msg_rejected; done_of task_r ctx_r m_r; done_of task_d ctx_d m_d
  heartbeat h1; heartbeat h2; } | batch_of
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *"dispatch_capability_invalid"* && "$out" == *"ctx_r"* ]] \
  && [[ "$(grep -c -- '--ack d1' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && [[ "$(jq -c 'sort' "$SD/received.json")" == '["worker_done|task_d|ctx_d|succeeded","worker_done|task_r|ctx_r|succeeded"]' ]] \
  && ok "WT119 同じ batch に正常な worker_done があれば拒否通知で止めない" || fail "WT119 (rc=$rc out=$out)"; teardown

# WT120: 正常な worker_done を受領済みの dispatch に、あとから拒否通知だけが届いても止めない
setup; dn
echo '["worker_done|task_x|ctx_x|succeeded"]' > "$SD/received.json"
rejected task_x ctx_x | batch_of
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *"dispatch_capability_invalid"* ]] \
  && [[ "$(grep -c -- '--ack d1' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && [[ "$(jq -c . "$SD/received.json")" == '["worker_done|task_x|ctx_x|succeeded"]' ]] \
  && ok "WT120 受領済みの dispatch の拒否通知は通す" || fail "WT120 (rc=$rc out=$out)"; teardown

# WT121: 止めた役（決着済み）の拒否通知も通す。worker_done は二度と来ない
setup
echo '{"stopped_at":1,"by":"user"}' > "$SD/roles/design/stopped.json"
rejected task_x ctx_x | batch_of
out=$(w 2>&1); rc=$?
[[ "$(grep -c -- '--ack d1' "$ORCA_STUB_DIR/calls.log")" -eq 1 && ! -e "$SD/received.json" ]] \
  && ok "WT121 止めた役の拒否通知は通す" || fail "WT121 (rc=$rc out=$out)"; teardown

# WT122: 置き換えた試行（superseded）の拒否通知も、その試行の worker_done と同じく通す（WT102 の同型）
setup; dn
jq -c '.roles.design.superseded = ["ctx_old"]' "$SD/workers.json" > "$SD/w" && mv "$SD/w" "$SD/workers.json"
{ rejected task_x ctx_old; done_of task_x ctx_x m1; } | batch_of
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *'superseded'* ]] \
  && [[ "$(grep -c -- '--ack d1' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && [[ "$(jq -c . "$SD/received.json")" == '["worker_done|task_x|ctx_x|succeeded"]' ]] \
  && ok "WT122 superseded の拒否通知は通す" || fail "WT122 (rc=$rc out=$out)"; teardown

# WT123: ★ 同じ batch の正常な worker_done が**別の dispatch** のものなら、拒否された dispatch はまだ決着していない。
#        今までどおり止めて人に見せ、何も受領しない（WT4d の同型）
setup_rv; dn; rvdn
{ rejected task_r ctx_r; done_of task_d ctx_d m_d; } | batch_of
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *"dispatch_capability_invalid"* && ! -e "$SD/received.json" ]] \
  && ! grep -q -- '--ack\|worker-retain' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT123 正常な worker_done が届いていない dispatch の拒否は止める" || fail "WT123 (rc=$rc out=$out)"; teardown

# ★ 実際に配送される batch は --peek の一覧より小さい。2026-10-01 の実測（3.10.2）: 受け取った batch は
#   heartbeat と拒否通知の 2 件だけで、正常な worker_done は次の batch に居た。batch の中だけを見ると止まる。
#   stub の check を 3 つに分ける: --peek は受信箱全体、ack 前は 1 本目の batch、ack 後は 2 本目の batch
queue_of() { jq -sc --arg b "$2" '{ok:true,result:{runId:"run_x",deliveryId:$b,count:length,messages:.}}' \
  > "$ORCA_STUB_DIR/$1"; }
queue_hook() {
  printf '%s\n' '#!/usr/bin/env bash' \
    'case " $* " in *" --ack "*) : > "$ORCA_STUB_DIR/acked"; exit 0 ;; esac' \
    'if [[ " $* " == *" --peek "* ]]; then src=peek.json' \
    'elif [[ -e "$ORCA_STUB_DIR/acked" ]]; then src=b2.json; else src=b1.json; fi' \
    'cp "$ORCA_STUB_DIR/$src" "$ORCA_STUB_DIR/orchestration_check"' \
    > "$ORCA_STUB_DIR/orchestration_check.hook"
  chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
}

# WT124: 実測の配送。拒否通知だけの batch は、受信箱に同じ dispatch の正常な worker_done があれば通して ack し、
#        次の batch でその worker_done を受領する。--peek は cursor を動かさない（--ack と併用しない）
setup_rv; dn; rvdn
{ heartbeat h0; rejected task_r ctx_r msg_rejected; } | queue_of b1.json d1
{ heartbeat h0; rejected task_r ctx_r msg_rejected; done_of task_r ctx_r m_r; done_of task_d ctx_d m_d
  heartbeat h1; } | queue_of peek.json d1
{ done_of task_r ctx_r m_r; done_of task_d ctx_d m_d; heartbeat h1; } | queue_of b2.json d2
queue_hook
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *"dispatch_capability_invalid"* && "$out" == *"later batch"* ]] \
  && [[ "$(grep -c -- '--ack d1' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && [[ "$(grep -c -- '--ack d2' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && ! grep -- '--peek' "$ORCA_STUB_DIR/calls.log" | grep -c >/dev/null -- '--ack' \
  && [[ "$(jq -c 'sort' "$SD/received.json")" == '["worker_done|task_d|ctx_d|succeeded","worker_done|task_r|ctx_r|succeeded"]' ]] \
  && ok "WT124 後ろの batch に正常な worker_done があれば拒否通知で止めない" || fail "WT124 (rc=$rc out=$out)"; teardown

# WT125: 受信箱のどこにも同じ dispatch の正常な worker_done が無ければ、今までどおり止めて何も受領しない
setup_rv; dn; rvdn
{ heartbeat h0; rejected task_r ctx_r msg_rejected; } | queue_of b1.json d1
{ heartbeat h0; rejected task_r ctx_r msg_rejected; done_of task_d ctx_d m_d; } | queue_of peek.json d1
cp "$ORCA_STUB_DIR/b1.json" "$ORCA_STUB_DIR/b2.json"
queue_hook
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *"the batch is not acknowledged"* && ! -e "$SD/received.json" ]] \
  && ! grep -q -- '--ack\|worker-retain' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT125 受信箱に正常な worker_done が無い拒否は止める" || fail "WT125 (rc=$rc out=$out)"; teardown

# WT126: 受信箱を覗けなければ「無い」と決めつけず、ack せずに transport 不明（4）で返す
setup_rv; dn; rvdn
{ heartbeat h0; rejected task_r ctx_r msg_rejected; } | queue_of b1.json d1
echo '{"ok":false,"error":{"code":"unavailable"}}' > "$ORCA_STUB_DIR/peek.json"
cp "$ORCA_STUB_DIR/b1.json" "$ORCA_STUB_DIR/b2.json"
queue_hook
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 4 && ! -e "$SD/received.json" ]] && ! grep -q -- '--ack' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT126 受信箱を覗けなければ ack しない" || fail "WT126 (rc=$rc out=$out)"; teardown

# ── phase_b=on の design の段の終わり（2026-10-11 の実測: design と design_review の worker_done を受けたあと、
#    roles/exec の無い status dir を待って 1 時間 25 分、何も言わずに回り続けた）──
design_stage() {   # $1 の status dir を、計画役と reviewer だけが起動済み・両方 done の design の段にする
  mkdir -p "$1/roles/design" "$1/roles/design_review"
  jq -nc --arg d "$2" --arg r "$3" '{integration_role:"exec",roles:{
    design:{terminal:"term_d",task:("task_"+$d),dispatch:("ctx_"+$d),retained:false},
    design_review:{terminal:"term_r",task:("task_"+$r),dispatch:("ctx_"+$r),retained:false}}}' > "$1/workers.json"
  for r in design design_review; do echo '{"status":"done"}' > "$1/roles/$r/status.json"; done
}
stage_msgs() {   # 引数の (task, dispatch) の接尾辞ごとに succeeded の worker_done を 1 件ずつ
  jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d_stage",count:($ARGS.positional|length),
    messages:[$ARGS.positional[] as $s | {id:("m_"+$s),type:"worker_done",
      payload:({taskId:("task_"+$s),dispatchId:("ctx_"+$s),outcome:"succeeded"}|tojson),body:""}]}}' \
    --args "$@" > "$ORCA_STUB_DIR/orchestration_check"
}

# WT127: ★ **design の段が終わり exec がまだ無い status dir を待つと、9 で返る。**--max-waits を使い切るまで
#        黙って回らない。stdout に役ごとの task= 行と、起動されていない役の unstarted_role 行を出す
setup; design_stage "$SD" d r; stage_msgs d r
out=$(w 3 2>"$ORCA_STUB_DIR/err"); rc=$?; err=$(cat "$ORCA_STUB_DIR/err")
b=$(basename "$SD")
[[ "$rc" -eq 9 && "$out" == *"task=task_d role=design dispatch=ctx_d status_dir=$SD outcome=succeeded"* \
   && "$out" == *"task=task_r role=design_review dispatch=ctx_r status_dir=$SD outcome=succeeded"* \
   && "$out" == *"unstarted_role task=$b role=exec"* && "$out" != *"outcome=failed"* \
   && "$err" == *"exec of $b has not been started"* ]] \
  && ! grep -q -- '--wait' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT127 design の段の終わりで 9 を返す" || fail "WT127 (rc=$rc out=$out err=$err)"; teardown

# WT128: 実測の形。exec の段の dir と一緒に待っても、両方が終われば 9 で返る（exec の段の dir は
#        unstarted_role に載せない）
setup2
jq -nc '{integration_role:"exec",roles:{
  design:{terminal:"term_w",task:"task_x",dispatch:"ctx_x",retained:true},
  exec:{terminal:"term_e",task:"task_e",dispatch:"ctx_e",retained:false}}}' > "$SD/workers.json"
mkdir -p "$SD/roles/exec"; dn; echo '{"status":"done"}' > "$SD/roles/exec/status.json"
echo '["worker_done|task_x|ctx_x|succeeded"]' > "$SD/received.json"
design_stage "$SD2" d r; stage_msgs e d r
out=$(w2 3 2>/dev/null); rc=$?
b=$(basename "$SD"); b2=$(basename "$SD2")
[[ "$rc" -eq 9 && "$out" == *"task=task_e role=exec dispatch=ctx_e status_dir=$SD outcome=succeeded"* \
   && "$out" == *"unstarted_role task=$b2 role=exec"* && "$out" != *"unstarted_role task=$b "* ]] \
  && ok "WT128 exec の段の dir と一緒でも 9 で返る" || fail "WT128 (rc=$rc out=$out)"; teardown2

# WT129: もう一方がまだ働いている間は返さない（全部が終わったら返る）。ただし段の終わりは 1 回だけ log に出す
setup2; design_stage "$SD2" d r; stage_msgs d r
out=$(w2 3 2>"$ORCA_STUB_DIR/err"); rc=$?
n=$(grep -c "exec of $(basename "$SD2") has not been started" "$ORCA_STUB_DIR/err")
[[ "$rc" -eq 3 && "$n" -eq 1 ]] \
  && ok "WT129 他の dir が働く間は待ち、段の終わりを 1 回だけ言う" || fail "WT129 (rc=$rc n=$n err=$(cat "$ORCA_STUB_DIR/err"))"; teardown2

# WT130: もう一方が働いたまま閾値を越えたら、停滞の報告が起動されていない役を名指しする（旧 WT95 の経路）
setup2; design_stage "$SD2" d r; echo '["worker_done|task_d|ctx_d|succeeded","worker_done|task_r|ctx_r|succeeded"]' > "$SD2/received.json"
old "$SD/run.json" "$SD/roles/design/status.json" "$SD2/run.json" "$SD2"/roles/*/status.json "$SD2/received.json"
out=$(ORCA_STALL_AFTER_SECONDS=$STALL w2 2 2>/dev/null); rc=$?
b2=$(basename "$SD2")
[[ "$rc" -eq 8 && "$out" == *"unstarted_role task=$b2 role=exec"* ]] \
  && ok "WT130 他の dir が働く間の停滞は unstarted_role を名指しする" || fail "WT130 (rc=$rc out=$out)"; teardown2

# WT131: Step 3.5 が exec を起こしたあと（待機はまだ exec の message を見ていない）は 9 で返らない
setup; design_stage "$SD" d r; stage_msgs d r
cat > "$ORCA_STUB_DIR/orchestration_check.hook" <<HOOK
#!/usr/bin/env bash
jq -c '.roles.exec = {terminal:"term_e",task:"task_e",dispatch:"ctx_e",retained:false}' "$SD/workers.json" > "$SD/w" \
  && mv "$SD/w" "$SD/workers.json"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
mkdir -p "$SD/roles/exec"; echo '{"status":"executing"}' > "$SD/roles/exec/status.json"
out=$(w 3 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" != *unstarted_role* ]] \
  && ok "WT131 起動済みの exec は待つ" || fail "WT131 (rc=$rc out=$out)"; teardown

# WT132: 全役が決着したのに集約できない（status.json が receipt と食い違う）ときは、理由を 1 回だけ言う
setup; dn; msg
echo '{"status":"executing"}' > "$SD/roles/design/status.json"
out=$(w 3 2>"$ORCA_STUB_DIR/err"); rc=$?
n=$(grep -c "design of $(basename "$SD") settled as succeeded but its status.json says 'executing'" "$ORCA_STUB_DIR/err")
[[ "$rc" -eq 3 && "$n" -eq 1 ]] \
  && ok "WT132 集約できない理由を 1 回だけ言う" || fail "WT132 (rc=$rc n=$n err=$(cat "$ORCA_STUB_DIR/err"))"; teardown

# WT133: ★ **Orca 1.4.246 の簡潔表示でも生きている worker を止めない。**worker-show の既定が `result.worker` を持たない
#   形になり、待機が state を '' と読んで exit 4 で止まった（2026-11-02、sample-app の design）。呼び出しは --full で読み、
#   それでも簡潔表示が返れば result.state を読む
setup; echo '{"ok":true,"result":{"dispatchId":"ctx_x","liveness":"live","runId":"run_x","stage":"input_accepted","state":"ready","taskId":"task_x","terminal":"term_w","terminalState":"retained"}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(w 1 2>&1); rc=$?
l=$(grep 'worker-show' "$ORCA_STUB_DIR/calls.log" | head -1)
[[ "$rc" -eq 3 && "$l" == *'--json --full'* && "$out" != *"is ''"* ]] \
  && ok "WT133 簡潔表示の worker-show でも live と読む" || fail "WT133 (rc=$rc l=$l out=$out)"; teardown

# WT134-136: ★ **Orca が自動で出す escalation で止まらない。**worker_done を送らずにターンを終えるたびに来る
#   （ask_via=terminal の design は尋ねるたびに、スリープで API が切れたときは on an error の方が来る）。
#   2026-11-02、sample-app: `carries a message this version cannot handle (type='escalation' ...)` で exit 1 になり、
#   未読の 3 件が queue に残った。dispatch は開いたままなので、1 行言って既読にし、待ち続ける
esc() { jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d_esc",count:3,messages:[
    {id:"msg_stop_1",type:"escalation",subject:"Worker stopped without reporting",
     payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:"Worker term_w ended its turn without sending worker_done for task task_x. The Dispatch is still open."},
    {id:"msg_stop_2",type:"escalation",subject:"Worker stopped on an error without reporting",
     payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:"Worker term_w ended its turn on an error without sending worker_done for task task_x. The Dispatch is still open."},
    {id:"msg_stop_3",type:"escalation",subject:"Worker stopped without reporting",
     payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:"..."}]}}' > "$ORCA_STUB_DIR/orchestration_check"; }
setup; esc
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && grep -q -- '--ack d_esc' "$ORCA_STUB_DIR/calls.log" && [[ ! -e "$SD/received.json" \
   && "$out" == *"design (dispatch ctx_x) ended its turn without reporting (Orca: 'Worker stopped on an error without reporting')"* \
   && "$out" != *'cannot handle'* ]] \
  && ok "WT134 escalation は既読にして待ち続ける" || fail "WT134 (rc=$rc out=$out)"; teardown

setup; esc; echo '{"asked_at":1}' > "$SD/roles/design/awaiting-user.json"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'design ended its turn to wait for an answer in its terminal'* \
   && "$out" != *'without reporting (Orca'* ]] && grep -q -- '--ack d_esc' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT135 人を待っている役の escalation は人待ちとして言う" || fail "WT135 (rc=$rc out=$out)"; teardown

# WT136: 同じ batch の worker_done は今までどおり受領する
setup; dn
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d_mix",count:2,messages:[
    {id:"msg_stop_1",type:"escalation",subject:"Worker stopped without reporting",payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:""},
    {id:"m1",type:"worker_done",payload:({taskId:"task_x",dispatchId:"ctx_x",outcome:"succeeded"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
w 1 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && -e "$SD/received.json" ]] && grep -q -- '--ack d_mix' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT136 escalation と同じ batch の worker_done を受領する" || fail "WT136 (rc=$rc)"; teardown

# WT137: ★ Orca の escalation は taskId が空のことがある（2026-11-03、sample-app）。dispatch id だけで引いて既読にする
setup; jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d_notask",count:1,messages:[
    {id:"msg_stop_9",type:"escalation",subject:"Worker stopped without reporting",
     payload:({taskId:"",dispatchId:"ctx_x"}|tojson),body:""}]}}' > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'design (dispatch ctx_x) ended its turn without reporting'* && "$out" != *'does not know'* ]] \
  && grep -q -- '--ack d_notask' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT137 taskId の無い escalation を dispatch で引く" || fail "WT137 (rc=$rc out=$out)"; teardown

# WT138-141: ★ **Orca の consuming check は返した batch をその場で既読にする**（`--ack` は要らない）。
#   2026-11-02、sample-app: 待機ループの `check --wait`（consuming）が返した batch を捨て、merge_ready が返事なしに
#   既読になった。止まった batch も queue に残らなかった。待つのは --peek --wait、受け取った batch は
#   pending-batch.json に残して、処理し切るまで次の drain が読み直す
setup; w 2 >/dev/null 2>&1
grep -q '^orchestration check --terminal term_p --run run_x --peek --wait ' "$ORCA_STUB_DIR/calls.log" \
  && ! grep -qE '^orchestration check --terminal term_p (--run run_x )?--wait ' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT138 待つ呼び出しは --peek --wait（batch を既読にしない）" || fail "WT138 ($(grep -- '--wait' "$ORCA_STUB_DIR/calls.log" | head -1))"
teardown

empty_check() { echo '{"ok":true,"result":{"runId":"run_x","deliveryId":null,"count":0,"messages":[]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"; }
# WT139: 止まった batch は pending-batch.json に残り、Orca がもう返さなくても次の待機が読み直す。案内は inbox を示す
setup; jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d_odd",count:1,messages:[
    {id:"x1",type:"handoff",payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:""}]}}' > "$ORCA_STUB_DIR/orchestration_check"
out1=$(w 1 2>&1); rc1=$?
saved=$(jq -r '.deliveryId' "$SD/pending-batch.json" 2>/dev/null)
empty_check; out2=$(w 1 2>&1); rc2=$?
[[ "$rc1" -eq 1 && "$saved" == d_odd && "$out1" == *'orchestration inbox --terminal run:run_x'* && "$out1" != *'--peek --json'* \
   && "$rc2" -eq 1 && "$out2" == *'reading again batch d_odd'* && "$out2" == *"type='handoff'"* && -e "$SD/pending-batch.json" ]] \
  && ok "WT139 止まった batch を残して読み直す" || fail "WT139 (rc=$rc1/$rc2 saved=$saved out1=$out1 out2=$out2)"
teardown

# WT140: ★ 実測の形。merge_ready の前で止まった batch（質問の取り次ぎ）でも、次の待機が merge_ready に答える
setup; mkdir -p "$SD/roles/design"; printf 'did it\n' > "$SD/roles/design/result.md"
echo '{"ok":true,"result":{}}' > "$ORCA_STUB_DIR/terminal_send"
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d_q",count:2,messages:[
    {id:"q1",type:"question",payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:"which one?"},
    {id:"mr",type:"merge_ready",subject:"merge_ready: n1",payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
w 1 >/dev/null 2>&1; rc1=$?
sent1=$(grep -c 'completion-accepted' "$ORCA_STUB_DIR/argv.log")
empty_check; out=$(w 1 2>&1); rc2=$?
[[ "$rc1" -eq 6 && "$sent1" -eq 0 && "$rc2" -eq 3 && "$out" == *'accepted design (dispatch ctx_x)'* \
   && ! -e "$SD/pending-batch.json" ]] && grep -q 'completion-accepted' "$ORCA_STUB_DIR/argv.log" \
  && ok "WT140 止まった batch の merge_ready に次の待機が答える" || fail "WT140 (rc=$rc1/$rc2 sent1=$sent1 out=$out)"
teardown

# WT141: 処理し切った batch は残さない（次の drain は Orca の新しい batch を読む）
setup; dn; msg; w 1 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && ! -e "$SD/pending-batch.json" ]] && ok "WT141 処理し切った batch は消す" || fail "WT141 (rc=$rc)"
teardown

# WT142-146: ★ **worker_done だけを失った役を決着させる。**3.10.8 / 3.10.9 の待機は Orca が既読にした batch を捨て、
#   その worker_done はもう届かない。Orca が succeeded / completed と言い、親が成果を受理している（completion.json が
#   accepted か settled）のに、待機は猶予のあと exit 4 を繰り返した（2026-11-03、sample-app の task-c）
lost_setup() {   # $1: completion の phase、$2: worker の state、$3: dispatch の status
  setup; dn; empty_check
  printf '{"phase":"%s","generation":1,"nonce":"n1"}\n' "$1" > "$SD/roles/design/completion.json"
  jq -nc --arg w "${2:-succeeded}" --arg d "${3:-completed}" '{ok:true,result:{worker:{state:$w},dispatch:{status:$d}}}' \
    > "$ORCA_STUB_DIR/orchestration_worker-show"
}
wl() { ORCA_WAIT_SETTLE_GRACE=0 w "${1:-2}"; }
lost_setup settled; out=$(wl 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(jq -r '.[0]' "$SD/received.json" 2>/dev/null)" == 'worker_done|task_x|ctx_x|succeeded' \
   && "$(jq -r '.roles.design.retained' "$SD/workers.json")" == true \
   && "$out" == *'recorded design (dispatch ctx_x) as succeeded'* ]] \
   && grep -q '^orchestration worker-retain --dispatch ctx_x' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT142 worker_done を失った受理済みの役を決着させる" || fail "WT142 (rc=$rc out=$out)"; teardown

lost_setup accepted; wl >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && -e "$SD/received.json" ]] && ok "WT143 accepted でも決着させる" || fail "WT143 (rc=$rc)"; teardown

# WT144: 親が受理していない役（merge_ready_sent）・Orca が completed と言わない役は、今までどおり 4
lost_setup merge_ready_sent; wl >/dev/null 2>&1; rc1=$?; r1=$([[ -e "$SD/received.json" ]] && echo y); teardown
lost_setup settled succeeded pending; wl >/dev/null 2>&1; rc2=$?; r2=$([[ -e "$SD/received.json" ]] && echo y); teardown
lost_setup settled failed failed; wl >/dev/null 2>&1; rc3=$?; r3=$([[ -e "$SD/received.json" ]] && echo y); teardown
[[ "$rc1" -eq 4 && "$rc2" -eq 4 && "$rc3" -eq 4 && -z "$r1$r2$r3" ]] \
  && ok "WT144 証拠が揃わない役は記録せず 4" || fail "WT144 (rc=$rc1/$rc2/$rc3 r=$r1$r2$r3)"

# WT145: ★ 受信箱にまだ worker_done が残っていれば、合成せず drain に任せて待つ
lost_setup settled
cat > "$ORCA_STUB_DIR/orchestration_check.hook" <<HOOK
#!/usr/bin/env bash
if [[ " \$* " == *" --peek "* && " \$* " != *" --wait "* ]]; then
  jq -nc '{ok:true,result:{count:1,messages:[{id:"m1",type:"worker_done",
    payload:({taskId:"task_x",dispatchId:"ctx_x",outcome:"succeeded"}|tojson),body:""}]}}'
else
  echo '{"ok":true,"result":{"runId":"run_x","deliveryId":null,"count":0,"messages":[]}}'
fi > "$ORCA_STUB_DIR/orchestration_check"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
out=$(wl 2 2>&1); rc=$?
[[ "$rc" -eq 3 && ! -e "$SD/received.json" && "$out" != *'recorded design'* ]] \
  && ok "WT145 受信箱に残る worker_done は drain に任せる" || fail "WT145 (rc=$rc out=$out)"; teardown

# WT146: 受信箱を覗けなければ合成しない（今までどおり 4）
lost_setup settled
cat > "$ORCA_STUB_DIR/orchestration_check.hook" <<HOOK
#!/usr/bin/env bash
if [[ " \$* " == *" --peek "* && " \$* " != *" --wait "* ]]; then echo '{"ok":false}'
else echo '{"ok":true,"result":{"runId":"run_x","deliveryId":null,"count":0,"messages":[]}}'; fi > "$ORCA_STUB_DIR/orchestration_check"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
wl >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 4 && ! -e "$SD/received.json" ]] && ok "WT146 受信箱を覗けなければ記録しない" || fail "WT146 (rc=$rc)"; teardown

# WT147-149: ★ **worker が run 宛てに送る status で止まらない。**2026-11-03、sample-app の design が依頼者からの追加依頼を
#   `orchestration send --type status` で知らせると「handles only worker_done」の exit 1 になり、pending-batch.json の
#   batch を読み直すたびに同じ所で止まった。payload の無い status は中身を表示して既読にし、待ち続ける
st() { jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d_st",count:1,messages:[
    {id:"msg_st1",type:"status",from_handle:"term_w",subject:"追加依頼",payload:null,body:"依頼者から追加の依頼があった"}]}}' \
    > "$ORCA_STUB_DIR/orchestration_check"; }
setup; st
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'design (dispatch ctx_x) sent a status note (msg_st1)'* && "$out" == *'依頼者から追加の依頼があった'* \
   && "$out" != *'handles only worker_done'* && ! -e "$SD/pending-batch.json" && ! -e "$SD/received.json" ]] \
  && grep -q -- '--ack d_st' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT147 run 宛ての status は表示して待ち続ける" || fail "WT147 (rc=$rc out=$out)"; teardown

# WT148: 止まった 3.10.11 が残した batch も、次の待機が読み直して先へ進み、残さない
setup; st; cp "$ORCA_STUB_DIR/orchestration_check" "$SD/pending-batch.json"
jq '.result' "$SD/pending-batch.json" > "$SD/p.tmp" && mv "$SD/p.tmp" "$SD/pending-batch.json"
empty_check; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'reading again batch d_st'* && "$out" == *'sent a status note'* && ! -e "$SD/pending-batch.json" ]] \
  && ok "WT148 残った status の batch を読み直して進む" || fail "WT148 (rc=$rc out=$out)"; teardown

# WT149: Orca が拒否した送信の通知（_orcaLifecycleRejection を持つ status）は今までどおり拒否として扱う
setup; jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d_rj",count:1,messages:[
    {id:"msg_rj",type:"status",from_handle:"term_w",subject:"Rejected worker_done",body:"",
     payload:({taskId:"task_x",dispatchId:"ctx_x",_orcaLifecycleRejection:{code:"c",reason:"r"}}|tojson)}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 1 2>&1); rc=$?
[[ "$out" == *'was rejected by Orca'* && "$out" != *'status note'* ]] \
  && ok "WT149 拒否の通知は status note として扱わない" || fail "WT149 (rc=$rc out=$out)"; teardown

# WT150-153: ★ **Orca が終わった dispatch に起こした followUp で止まらない。**Orca は終わった dispatch に status が届くと、
#   followUpOf の新しい dispatch を作って worker を起動し直す。2026-11-03、sample-app: 読み直した merge_ready への 2 度目の
#   completion-accepted で followUp ができ、その escalation が「does not know」の exit 1 になって pending-batch.json ごと
#   次の待機も止めた。followUpOf を辿って役に結び付け、follow_ups に記録して読み流す
fu_show() { cat > "$ORCA_STUB_DIR/orchestration_worker-show.hook" <<'HOOK'
#!/usr/bin/env bash
case " $* " in
  *" --dispatch ctx_fu2 "*) echo '{"ok":true,"result":{"worker":{"state":"blocked"},"dispatch":{"status":"dispatched","followUpOf":"ctx_fu"}}}' ;;
  *" --dispatch ctx_fu "*) echo '{"ok":true,"result":{"worker":{"state":"blocked"},"dispatch":{"status":"completed","followUpOf":"ctx_x"}}}' ;;
  *" --dispatch ctx_stray "*) echo '{"ok":true,"result":{"worker":{"state":"active"},"dispatch":{"status":"dispatched"}}}' ;;
  *) echo '{"ok":true,"result":{"worker":{"state":"active"}}}' ;;
esac > "$ORCA_STUB_DIR/orchestration_worker-show"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_worker-show.hook"; }
setup; fu_show; jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d_fu",count:1,messages:[
    {id:"msg_fu",type:"escalation",subject:"Worker stopped without reporting",
     payload:({taskId:"",dispatchId:"ctx_fu"}|tojson),body:""}]}}' > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'dispatch ctx_fu is a follow-up of ctx_x that Orca started for design'* && "$out" != *'does not know'* \
   && "$(jq -c '.roles.design.follow_ups' "$SD/workers.json")" == '["ctx_fu"]' && ! -e "$SD/pending-batch.json" ]] \
  && grep -q -- '--ack d_fu' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT150 followUp の escalation を元の役に結び付けて読み流す" || fail "WT150 (rc=$rc out=$out)"; teardown

# WT151: followUp の followUp も辿る。followUp の worker_done は決着にしない（決着は元の dispatch が運ぶ）
setup; fu_show; jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d_fu2",count:1,messages:[
    {id:"msg_fu2",type:"worker_done",payload:({taskId:"task_fu2",dispatchId:"ctx_fu2",outcome:"succeeded"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *"ignoring worker_done from dispatch 'ctx_fu2': it comes from a follow-up dispatch"* \
   && "$(jq -c '.roles.design.follow_ups' "$SD/workers.json")" == '["ctx_fu2"]' && ! -e "$SD/received.json" ]] \
  && ok "WT151 followUp の followUp を辿り、その worker_done では決着させない" || fail "WT151 (rc=$rc out=$out)"; teardown

# WT152: followUpOf を持たない知らない dispatch は、今までどおり「does not know」で止まる
setup; fu_show; jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d_stray",count:1,messages:[
    {id:"msg_s",type:"escalation",subject:"Worker stopped without reporting",payload:({taskId:"",dispatchId:"ctx_stray"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'does not know'* && "$(jq -c '.roles.design.follow_ups' "$SD/workers.json")" == null ]] \
  && ok "WT152 followUp でない知らない dispatch は今までどおり止まる" || fail "WT152 (rc=$rc out=$out)"; teardown

# WT153: ★ 返事済み（completion.json が同じ nonce で accepted / settled）の merge_ready には二度返さない。
#   読み直した batch の merge_ready に 2 度目の completion-accepted を送ったのが followUp の起点だった
setup; printf 'did it\n' > "$SD/roles/design/result.md"
echo '{"ok":true,"result":{}}' > "$ORCA_STUB_DIR/terminal_send"
jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"d_mr",count:1,messages:[
    {id:"mr",type:"merge_ready",subject:"merge_ready: n1",payload:({taskId:"task_x",dispatchId:"ctx_x"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
echo '{"phase":"settled","generation":1,"nonce":"n1"}' > "$SD/roles/design/completion.json"
out=$(w 1 2>&1); rc1=$?
sent1=$(grep -c 'completion-accepted' "$ORCA_STUB_DIR/argv.log" 2>/dev/null); sent1=${sent1:-0}
echo '{"phase":"settled","generation":1,"nonce":"n0"}' > "$SD/roles/design/completion.json"
w 1 >/dev/null 2>&1
sent2=$(grep -c 'completion-accepted' "$ORCA_STUB_DIR/argv.log" 2>/dev/null)
[[ "$rc1" -eq 3 && "$sent1" -eq 0 && "$out" == *'already accepted (settled); not answering it again'* && "$sent2" -ge 1 ]] \
  && ok "WT153 返事済みの merge_ready には二度返さない" || fail "WT153 (rc=$rc1 sent1=$sent1 sent2=$sent2 out=$out)"; teardown

# WT154-155: ★ **同じ親端末から 2 つ目の Run を起動しても、自分の Run の message を受け取る。**`--run` の無い check は
#   親端末の「bound Run」= 最後に作った Run を返す。2026-11-04、php-app: run_850837 の待機が run_ac38 の
#   merge_ready を読んで「does not know」で止まり、自分の exec の merge_ready 2 通を拾えなくなった
setup; w 2 >/dev/null 2>&1
n_all=$(grep -c '^orchestration check ' "$ORCA_STUB_DIR/calls.log")
n_run=$(grep -c '^orchestration check --terminal term_p --run run_x ' "$ORCA_STUB_DIR/calls.log")
[[ "$n_all" -ge 2 && "$n_all" -eq "$n_run" ]] \
  && ok "WT154 親の check はすべて --run で自分の Run に絞る" || fail "WT154 (all=$n_all run=$n_run $(grep '^orchestration check' "$ORCA_STUB_DIR/calls.log" | head -3))"
teardown

# WT155: それでも別の Run の batch が来たら、この Run の pending-batch.json に混ぜず、別名で残して持ち主を言う
setup; jq -nc '{ok:true,result:{runId:"run_other",deliveryId:"d_other",count:1,messages:[
    {id:"mr9",type:"merge_ready",subject:"merge_ready: n9",payload:({taskId:"task_o",dispatchId:"ctx_o"}|tojson),body:""}]}}' \
  > "$ORCA_STUB_DIR/orchestration_check"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'of Run run_other, not this wait'"'"'s Run run_x'* && ! -e "$SD/pending-batch.json" \
   && "$(jq -r '.deliveryId' "$SD/foreign-batch-run_other.json" 2>/dev/null)" == d_other && "$out" != *'does not know'* ]] \
  && ok "WT155 別の Run の batch を混ぜず、別名で残す" || fail "WT155 (rc=$rc out=$out)"; teardown

# WT157-168: mail envelopes, idempotent acceptance, heartbeat and remote completion.
mail_setup() {
 setup
 MR=$(mktemp -d); MO=$(mktemp -d)
 git -C "$MO" init -q --bare
 git -C "$MR" init -q -b main
 echo seed > "$MR/file"; git -C "$MR" add file
 git -C "$MR" -c user.email=t@e -c user.name=t commit -qm seed
 git -C "$MR" remote add origin "$MO"; git -C "$MR" push -q origin main
 MH=$(git -C "$MR" rev-parse HEAD); MN=0123456789abcdef
 jq --arg r "$MR" '.repo_root=$r' "$SD/run.json" > "$SD/r"; mv "$SD/r" "$SD/run.json"
 jq '.transport="mail" | .integration_role="design" | .roles.design.branch="main"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
 echo '{"ok":true,"result":{"message":{"id":"msg_r"}}}' > "$ORCA_STUB_DIR/orchestration_send"
 ENVELOPE=$(jq -nc --arg n "$MN" --arg h "$MH" '{version:1,nonce:$n,branch:"main",head:$h,files:{"result.md":"mail result"}}')
}
mail_teardown() { rm -rf "$MR" "$MO"; teardown; }
mail_message() {
 jq -nc --arg b "${2:-$ENVELOPE}" --arg t "${1:-merge_ready}" --arg n "$MN" --arg o "${3:-succeeded}" \
 '{ok:true,result:{runId:"run_x",deliveryId:"mail_batch",messages:[{id:"mail_m",type:$t,subject:(if $t=="merge_ready" then "merge_ready: "+$n else "heartbeat: progress" end),body:$b,payload:{taskId:"task_x",dispatchId:"ctx_x",outcome:$o}}]}}' > "$ORCA_STUB_DIR/orchestration_check"
}
mail_setup; mail_message; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(cat "$SD/roles/design/result.md" 2>/dev/null)" == 'mail result' && "$(jq -r .phase "$SD/roles/design/completion.json" 2>/dev/null)" == accepted ]] && grep -q 'completion-accepted:' "$ORCA_STUB_DIR/calls.log" && ok WT157 || fail "WT157 $rc $out"
w 1 >/dev/null 2>&1
[[ "$(grep -c 'orchestration send .*completion-accepted:' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] && ok WT161 || fail WT161
mail_teardown
for bad in json branch push; do
 mail_setup
 case "$bad" in json) ENVELOPE=broken ;; branch) ENVELOPE=$(jq '.branch="other"' <<<"$ENVELOPE") ;; push) ENVELOPE=$(jq '.head=("b"*40)' <<<"$ENVELOPE") ;; esac
 mail_message; out=$(w 1 2>&1); rc=$?
 [[ "$rc" -eq 3 ]] && grep -q 'completion-remediation:' "$ORCA_STUB_DIR/calls.log" && grep -q -- '--ack mail_batch' "$ORCA_STUB_DIR/calls.log" && ok "WT158-160 $bad" || fail "WT158-160 $bad $rc $out"
 mail_teardown
done
mail_setup; mail_message; echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 4 && "$(jq -r .phase "$SD/roles/design/completion.json" 2>/dev/null)" == accepting ]] && ! grep -q -- '--ack mail_batch' "$ORCA_STUB_DIR/calls.log" && ok 'WT161b uncertain acceptance is held' || fail "WT161b first $rc $out"
echo '{"ok":true,"result":{"messages":[{"id":"msg_r","subject":"completion-accepted: 0123456789abcdef"}]}}' > "$ORCA_STUB_DIR/orchestration_inbox"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(jq -r .phase "$SD/roles/design/completion.json")" == accepted && "$(grep -c 'orchestration send' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] && ok WT161b || fail "WT161b replay $rc $out"
mail_teardown
for inbox in absent unreadable; do
 mail_setup; mail_message
 printf '{"nonce":"%s","phase":"accepting","head":"%s"}' "$MN" "$MH" > "$SD/roles/design/completion.json"
 echo '{"ok":true,"result":{"messages":[]}}' > "$ORCA_STUB_DIR/orchestration_inbox"
 [[ "$inbox" == unreadable ]] && echo 1 > "$ORCA_STUB_DIR/orchestration_inbox.rc"
 out=$(w 1 2>&1); rc=$?
 if [[ "$inbox" == absent ]]; then
  [[ "$rc" -eq 3 && "$(jq -r .phase "$SD/roles/design/completion.json")" == accepted && "$(grep -c 'orchestration send' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] && ok WT161c || fail "WT161c $rc $out"
 else
  [[ "$rc" -eq 4 && "$(jq -r .phase "$SD/roles/design/completion.json")" == accepting ]] && ! grep -q 'orchestration send' "$ORCA_STUB_DIR/calls.log" && ok WT161d || fail "WT161d $rc $out"
 fi
 mail_teardown
done
# WT170: 2026-11-16 の実機。遠くの dispatch への send は relay の messageId を返し、受信箱は --environment を要る
mail_setup; mail_message
jq '.roles.design.environment="env-1"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
echo '{"ok":true,"result":{"relay":{"messageId":"relay_r","dispatchId":"ctx_x","destination":"worker"}}}' > "$ORCA_STUB_DIR/orchestration_send"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(jq -r .phase "$SD/roles/design/completion.json" 2>/dev/null)" == accepted && "$(jq -r .message_id "$SD/roles/design/completion.json" 2>/dev/null)" == relay_r && "$(grep -c 'orchestration send' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] && ok 'WT170 remote relay receipt confirms acceptance' || fail "WT170 relay $rc $out"
mail_teardown
mail_setup; mail_message
jq '.roles.design.environment="env-1"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
printf '{"nonce":"%s","phase":"accepting","head":"%s"}' "$MN" "$MH" > "$SD/roles/design/completion.json"
echo '{"ok":true,"result":{"messages":[{"id":"relay_r","subject":"completion-accepted: 0123456789abcdef"}]}}' > "$ORCA_STUB_DIR/orchestration_inbox"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(jq -r .phase "$SD/roles/design/completion.json")" == accepted ]] && grep -q 'orchestration inbox --environment env-1 ' "$ORCA_STUB_DIR/calls.log" && ! grep -q 'orchestration send' "$ORCA_STUB_DIR/calls.log" && ok 'WT170b remote inbox is read on its environment' || fail "WT170b $rc $out"
mail_teardown
# WT171: 遠くの worker は --to 付きの send を拒まれる（federated dispatch）。レビューのメールは親が相手へ転送する
relay_setup() {
 mail_setup
 jq '.roles.design_review={agent:"codex",dispatch:"ctx_r",task:"task_r",terminal:"term_r"}' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
 echo '{"ok":true,"result":{"dispatch":{"status":"dispatched"},"worker":{"state":"active"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
}
relay_message() { # <subject> <dispatchId or empty>
 jq -nc --arg s "$1" --arg d "$2" '{ok:true,result:{runId:"run_x",deliveryId:"mail_batch",messages:[{id:"mail_rr",type:"status",from_handle:"term_x",subject:$s,body:"round body",payload:(if $d=="" then null else {taskId:"task_x",dispatchId:$d} end)}]}}' > "$ORCA_STUB_DIR/orchestration_check"
}
relay_setup; relay_message 'review-request: plan round 1' ctx_x; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && grep -q 'orchestration send --to dispatch:ctx_r --type status --subject review-request:' "$ORCA_STUB_DIR/calls.log" && jq -e 'index("mail_rr")' "$SD/roles/design/relayed.json" >/dev/null 2>&1 && ok 'WT171 review request is forwarded to the reviewer' || fail "WT171 $rc $out"
w 1 >/dev/null 2>&1
[[ "$(grep -c 'send --to dispatch:ctx_r .*review-request:' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] && ok 'WT171 forwarded once across re-reads' || fail 'WT171 duplicate forward'
mail_teardown
relay_setup; relay_message 'review-verdict: plan round 1' ctx_r; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && grep -q 'orchestration send --to dispatch:ctx_x --type status --subject review-verdict:' "$ORCA_STUB_DIR/calls.log" && ok 'WT171b verdict is forwarded to the requester' || fail "WT171b $rc $out"
mail_teardown
relay_setup; relay_message 'review-request: plan round 1' ctx_x
echo '{"ok":true,"result":{"dispatch":{"status":"completed"},"worker":{"state":"succeeded"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && ! grep -q 'send --to dispatch:ctx_r' "$ORCA_STUB_DIR/calls.log" && grep -q 'send --to dispatch:ctx_x --type status --subject review-unavailable:' "$ORCA_STUB_DIR/calls.log" && ok 'WT171c a finished reviewer gets nothing; the requester hears review-unavailable' || fail "WT171c $rc $out"
mail_teardown
relay_setup; relay_message 'abort-reviewer: done' ctx_x
echo '{"ok":true,"result":{"dispatch":{"status":"completed"},"worker":{"state":"succeeded"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && ! grep -q 'orchestration send' "$ORCA_STUB_DIR/calls.log" && jq -e 'index("mail_rr")' "$SD/roles/design/relayed.json" >/dev/null 2>&1 && ok 'WT171d mail for a finished counterpart is recorded and dropped' || fail "WT171d $rc $out"
mail_teardown
relay_setup; relay_message 'review-request: plan round 1' ctx_x; echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 4 && ! -f "$SD/roles/design/relayed.json" ]] && ! grep -q -- '--ack mail_batch' "$ORCA_STUB_DIR/calls.log" && ok 'WT171e a failed forward keeps the batch' || fail "WT171e $rc $out"
mail_teardown
relay_setup; relay_message 'review-request: plan round 1' ''; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && ! grep -q 'orchestration send' "$ORCA_STUB_DIR/calls.log" && ok 'WT171f without payload.dispatchId the message is only a note' || fail "WT171f $rc $out"
mail_teardown
mail_setup; mail_message
mkdir "$SD/roles/design/completion.json"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 4 ]] && ! grep -qE 'orchestration send|--ack mail_batch' "$ORCA_STUB_DIR/calls.log" && ok 'WT161 write failure' || fail "WT161 write failure $rc $out"
mail_teardown
mail_setup; mail_message status '-'; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && -f "$SD/roles/design/heartbeat.json" && "$out" == *'design heartbeat: progress'* ]] && ok WT162 || fail "WT162 $rc $out"; mail_teardown
for env in env-1 local; do
 mail_setup
 git -C "$MR" fetch -q origin main:remote-result
 git -C "$MR" push -q origin remote-result
 git -C "$MR" branch -D remote-result >/dev/null
 jq --arg e "$env" '.roles.design.branch="remote-result" | .roles.design.environment=(if $e=="local" then null else $e end)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
 mail_message worker_done; out=$(w 1 2>&1); rc=$?
 [[ "$rc" -eq 0 && "$(jq -r .status "$SD/roles/design/status.json")" == done ]] && ok "WT163 $env status" || fail "WT163 $env status $rc $out"
 git -C "$MR" show-ref --verify --quiet refs/heads/remote-result; brc=$?
 [[ "$env" == env-1 && "$brc" -eq 0 || "$env" == local && "$brc" -ne 0 ]] && ok "WT163 $env fetch" || fail "WT163 $env fetch"
 mail_teardown
done
mail_setup
jq --arg p "$MR" '.roles.design.environment="env-1" | .roles.design.worktree_path=$p' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
node --input-type=module -e "import { utimesSync } from 'node:fs'; for(const p of ['run.json','workers.json','roles/design/status.json'])utimesSync('$SD/'+p,1,1)"
last=$(node --input-type=module -e "import { workerLastChange } from '$P/lib/awaiting.ts'; console.log(workerLastChange('$SD'))")
[[ "$last" -eq 1 ]] && ok WT164 || fail "WT164 $last"
mail_teardown
for body in valid broken; do
 mail_setup; [[ "$body" == broken ]] && ENVELOPE=broken
 mail_message worker_done "$ENVELOPE" failed; out=$(w 1 2>&1); rc=$?
 [[ "$rc" -eq 5 && "$(jq -r .status "$SD/roles/design/status.json")" == error ]] && ok "WT167 $body status" || fail "WT167 $body $rc $out"
 [[ "$body" == valid && -f "$SD/roles/design/result.md" || "$body" == broken && ! -f "$SD/roles/design/result.md" ]] && ok "WT167 $body artifacts" || fail "WT167 $body artifacts"
 mail_teardown
done
for result in missing invalid valid; do
 mail_setup; jq '.integration_role="exec"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
 ENVELOPE=$(jq '.files["plan.md"]="full plan"' <<<"$ENVELOPE")
 [[ "$result" == invalid ]] && ENVELOPE=$(jq '.files["plan-result.json"]="{}"' <<<"$ENVELOPE")
 [[ "$result" == valid ]] && ENVELOPE=$(jq '.files["plan-result.json"]="{\"decisions\":[],\"review\":{\"unresolved\":[],\"declined\":[]}}"' <<<"$ENVELOPE")
 mail_message; out=$(w 1 2>&1); rc=$?
 if [[ "$result" == valid ]]; then grep -q 'completion-accepted:' "$ORCA_STUB_DIR/calls.log" && [[ -f "$SD/plan-result.json" ]] && ok "WT168 $result" || fail "WT168 $result $rc $out"
 else [[ "$out" == *'plan-result.json is missing or invalid'* ]] && grep -q 'completion-remediation:' "$ORCA_STUB_DIR/calls.log" && ok "WT168 $result" || fail "WT168 $result $rc $out"; fi
 mail_teardown
done

# WT211: 手で起こした遠くの計画役は plan-result.json 無しで受理する。origin の無い同じ封筒は --auto の記録なので差し戻す
for origin in manual auto; do
 mail_setup; jq --arg o "$origin" '.integration_role="exec" | if $o=="manual" then .origin=$o else . end' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
 ENVELOPE=$(jq '.files["plan.md"]="full plan"' <<<"$ENVELOPE")
 mail_message; out=$(w 1 2>&1); rc=$?
 if [[ "$origin" == manual ]]; then [[ "$(jq -r .phase "$SD/roles/design/completion.json" 2>/dev/null)" == accepted && -f "$SD/plan.md" ]] && ok "WT211 $origin" || fail "WT211 $origin $rc $out"
 else [[ "$out" == *'plan-result.json is missing or invalid'* ]] && grep -q 'completion-remediation:' "$ORCA_STUB_DIR/calls.log" && ok "WT211 $origin" || fail "WT211 $origin $rc $out"; fi
 mail_teardown
done

# WT211b: 手動の計画役が失敗を報告する封筒は result.md だけ（plan.md を外す）。書き出して失敗として決着する
mail_setup; jq '.integration_role="exec" | .origin="manual"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
mail_message worker_done "$ENVELOPE" failed; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 5 && "$(jq -r .status "$SD/roles/design/status.json")" == error && "$(cat "$SD/roles/design/result.md" 2>/dev/null)" == 'mail result' && ! -e "$SD/plan.md" ]] && ok WT211b || fail "WT211b $rc $out"
mail_teardown

# WT212-217: 手で起こした遠くのタスク（origin: manual）のレビューの記録と、マシンが切れている間の待機
manual_remote() { # relay_setup の 2 役を、Mac 2（env-1）で動く手動の記録にする
 relay_setup
 jq '.origin="manual" | .machine="Mac 2" | .environment="env-1" | .roles[].environment="env-1"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
 reachable true
}
reachable() { jq -nc --argjson r "$1" '{ok:true,result:{runtime:{reachable:$r}}}' > "$ORCA_STUB_DIR/status"; }
stub_hook() { { echo '#!/usr/bin/env bash'; cat; } > "$ORCA_STUB_DIR/$1.hook"; chmod +x "$ORCA_STUB_DIR/$1.hook"; }
away_lines() { grep -c 'Mac 2 is not reachable' <<<"$1"; }
verdict_message() { # <dispatchId> <plan|code>
 relay_message "review-verdict: $2 round 1" "$1"
 jq '.result.messages[0].body="1. fix it\n\nVERDICT: approved"' "$ORCA_STUB_DIR/orchestration_check" > "$ORCA_STUB_DIR/m"; mv "$ORCA_STUB_DIR/m" "$ORCA_STUB_DIR/orchestration_check"
}
manual_remote; verdict_message ctx_r plan; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(cat "$SD/review/plan-round-1-findings.md" 2>/dev/null)" == $'1. fix it\n\nVERDICT: approved' ]] \
 && jq -e 'length==1 and (.[0]|.to=="design" and .subject=="review-verdict: plan round 1" and .message_id=="msg_r" and .from=="term_p" and (.at|type=="number"))' "$SD/sent.json" >/dev/null 2>&1 \
 && [[ "$(node "$P/bin/review-state.ts" --status-dir "$SD" --role design)" == reviewed ]] && ok 'WT212 a forwarded verdict is recorded' || fail "WT212 $rc $out"
w 1 >/dev/null 2>&1
[[ "$(jq length "$SD/sent.json" 2>/dev/null)" == 1 ]] && ok 'WT212 re-reading the batch records nothing more' || fail 'WT212 duplicate record'
mail_teardown
manual_remote; jq '.roles.exec=(.roles.design|.dispatch="ctx_e"|.task="task_e") | .roles.exec_review=(.roles.design_review|.dispatch="ctx_er"|.task="task_er")' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
verdict_message ctx_er code; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && -f "$SD/review/code-round-1-findings.md" && "$(jq -r '.[].to' "$SD/sent.json" 2>/dev/null)" == exec ]] && ok 'WT212b a code verdict is recorded for exec' || fail "WT212b $rc $out"
mail_teardown
# WT218: 手で起こした遠くのタスクが終わっても、手元の branch も追跡 ref も動かさない（成果は origin にあり、orca-pr.ts が取る）
manual_remote; git -C "$MR" branch -q work; git -C "$MR" push -q origin work
git -C "$MR" branch -qf work "$(git -C "$MR" -c user.email=t@e -c user.name=t commit-tree -p main -m mine 'main^{tree}')"
jq '.roles.design.branch="work"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
before=$(git -C "$MR" for-each-ref); mail_message worker_done "$(jq -c '.branch="work"' <<<"$ENVELOPE")"; out=$(w 1 2>&1); rc=$?
[[ "$(jq -r .status "$SD/roles/design/status.json" 2>/dev/null)" == done && "$(git -C "$MR" for-each-ref)" == "$before" && "$out" != *'could not fetch'* ]] \
 && ok 'WT218 a finished remote task leaves the local branches alone' || fail "WT218 $rc $out"
mail_teardown
# WT219: 手で起こした遠くの計画役の封筒は、受理のときも失敗の報告のときも、--auto だけが読むファイルを受けない
manual_remote; jq '.integration_role="exec"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
ENVELOPE=$(jq -c '.files["plan.md"]="full plan" | .files["plan-result.json"]="{\"decisions\":[],\"review\":{\"unresolved\":[],\"declined\":[]}}"' <<<"$ENVELOPE")
mail_message; out=$(w 1 2>&1)
[[ "$out" == *'plan-result.json is not allowed for design'* && ! -e "$SD/plan-result.json" && ! -e "$SD/plan.md" ]] \
 && grep -c 'completion-remediation:' "$ORCA_STUB_DIR/calls.log" >/dev/null && ok 'WT219 a manual planner cannot offer plan-result.json' || fail "WT219 $out"
mail_message worker_done "$ENVELOPE" failed; out=$(w 1 2>&1)
[[ "$out" == *'plan-result.json is not allowed for design'* && ! -e "$SD/plan-result.json" ]] && ok 'WT219 nor in a failed worker_done' || fail "WT219 failed $out"
mail_teardown
# 種類が送り主と合わない・件名の形が違う verdict は、転送だけして記録しない
for subject in 'review-verdict: code round 1' 'review-verdict: plan round 100' 'review-verdict: plan round 1 again'; do
 manual_remote; relay_message "$subject" ctx_r; out=$(w 1 2>&1); rc=$?
 [[ "$rc" -eq 3 && "$out" == *"forwarded '$subject'"* && ! -e "$SD/sent.json" && ! -e "$SD/review" ]] && ok "WT212c $subject" || fail "WT212c $subject $rc $out"
 mail_teardown
done
# 書けなくても待機は続き、二度転送しない
manual_remote; verdict_message ctx_r plan; echo broken > "$SD/review"; mkdir "$SD/sent.json"
out=$(w 2 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'could not be recorded'* && "$(grep -c 'send --to dispatch:ctx_x ' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] && ok 'WT212d a failed record never forwards twice' || fail "WT212d $rc $out"
mail_teardown
manual_remote; jq 'del(.origin)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
verdict_message ctx_r plan; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *"forwarded 'review-verdict:"* && ! -e "$SD/sent.json" && ! -e "$SD/review" ]] && ok 'WT213 --auto records nothing' || fail "WT213 $rc $out"
mail_teardown
manual_remote; verdict_message ctx_r plan; echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 4 && ! -e "$SD/sent.json" && ! -e "$SD/review" && -f "$SD/pending-batch.json" ]] && ! grep -c -- '--ack mail_batch' "$ORCA_STUB_DIR/calls.log" >/dev/null && ok 'WT214 a failed forward records nothing and keeps the batch' || fail "WT214 $rc $out"
mail_teardown

# WT215: 2 役が同じマシンに居ても、切断 1 回につき 1 行
manual_remote; reachable false; echo 1 > "$ORCA_STUB_DIR/orchestration_worker-show.rc"
out=$(w 2 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(away_lines "$out")" -eq 1 ]] && ok 'WT215 a disconnected machine does not end the wait' || fail "WT215 $rc $out"
mail_teardown
# worker-show は 1 周に 2 回（2 役）。1・2 周目は切れ、3 周目につながり、4 周目にまた切れる
manual_remote; reachable false
stub_hook orchestration_worker-show <<'HOOK'
echo x >> "$ORCA_STUB_DIR/shows"; n=$(grep -c x "$ORCA_STUB_DIR/shows")
if [[ "$n" -eq 5 || "$n" -eq 6 ]]; then rm -f "$ORCA_STUB_DIR/orchestration_worker-show.rc"; else echo 1 > "$ORCA_STUB_DIR/orchestration_worker-show.rc"; fi
HOOK
out=$(w 5 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(away_lines "$out")" -eq 2 ]] && ok 'WT215 the next disconnect is said again' || fail "WT215 again $rc $out"
mail_teardown
# 片方の役だけ読めないままでも、毎周言わない
manual_remote; reachable false
stub_hook orchestration_worker-show <<'HOOK'
rm -f "$ORCA_STUB_DIR/orchestration_worker-show.rc"
[[ "$*" != *ctx_r* ]] || echo 1 > "$ORCA_STUB_DIR/orchestration_worker-show.rc"
HOOK
out=$(w 3 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(away_lines "$out")" -eq 1 ]] && ok 'WT215 one readable role does not repeat the line' || fail "WT215 partial $rc $out"
mail_teardown

# WT215b: 切れている間は batch の中の send も失敗する。そのメールを取り置いて待ち続け、戻ったら 1 回だけ転送する
manual_remote; reachable false; relay_message 'review-request: plan round 1' ctx_x
stub_hook orchestration_send <<'HOOK'
echo x >> "$ORCA_STUB_DIR/sends"
grep -c '"reachable":false' "$ORCA_STUB_DIR/status" > "$ORCA_STUB_DIR/orchestration_send.rc"
HOOK
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(away_lines "$out")" -eq 1 && "$(jq -c 'map(.id)' "$SD/held-messages.json" 2>/dev/null)" == '["mail_rr"]' && ! -e "$SD/pending-batch.json" && ! -e "$SD/roles/design/relayed.json" ]] && grep -c -- '--ack mail_batch' "$ORCA_STUB_DIR/calls.log" >/dev/null && ok 'WT215b a failed forward to a disconnected machine is held and the wait goes on' || fail "WT215b $rc $out"
reachable true; out=$(w 4 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(away_lines "$out")" -eq 0 && "$(grep -c "forwarded 'review-request:" <<<"$out")" -eq 1 && "$(jq -c . "$SD/roles/design/relayed.json" 2>/dev/null)" == '["mail_rr"]' && "$(wc -l < "$ORCA_STUB_DIR/sends")" -eq 2 && ! -e "$SD/pending-batch.json" && ! -e "$SD/held-messages.json" ]] && ok 'WT215b the held request is forwarded once after the machine returns' || fail "WT215b return $rc $out"
mail_teardown
manual_remote; reachable false; mail_message; echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"; echo 1 > "$ORCA_STUB_DIR/orchestration_inbox.rc"
out=$(w 2 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(jq -r .phase "$SD/roles/design/completion.json")" == accepting ]] && ok 'WT215b an acceptance that cannot be sent waits too' || fail "WT215b accept $rc $out"
mail_teardown
# worker_done を記録したあとの worker-retain だけが失敗した役も、まだ決着の途中
manual_remote; jq 'del(.roles.design_review)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
reachable false; mail_message worker_done; echo 1 > "$ORCA_STUB_DIR/orchestration_worker-retain.rc"
out=$(w 2 2>&1); rc=$?; rm "$ORCA_STUB_DIR/orchestration_worker-retain.rc"; reachable true; out2=$(w 2 2>&1); rc2=$?
[[ "$rc" -eq 3 && "$rc2" -eq 0 ]] && ok 'WT215b a role whose settling is cut off waits too' || fail "WT215b retain $rc $rc2 $out / $out2"
mail_teardown
slow_wait() { stub_hook orchestration_check <<< '[[ "$*" != *--wait* ]] || sleep 1'; } # 1 周を 1 秒にする
# 記録したが保持できていない役だけが残ったタスクも、停滞として知らせる。保持まで済んだ別のタスクは知らせない
manual_remote; jq 'del(.roles.design_review)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
SD2=$(mktemp -d); mkdir -p "$SD2/roles/design"; cp "$SD/run.json" "$SD2"; echo '{"status":"done"}' > "$SD2/roles/design/status.json"
jq '.roles.design|=(.dispatch="ctx_f"|.task="task_f"|.retained=true)' "$SD/workers.json" > "$SD2/workers.json"; echo '["worker_done|task_f|ctx_f|succeeded"]' > "$SD2/received.json"
reachable false; mail_message worker_done; echo 1 > "$ORCA_STUB_DIR/orchestration_worker-retain.rc"; slow_wait
out=$(ORCA_STALL_AFTER_SECONDS=1 node "$P/bin/orca-wait.ts" --status-dir "$SD" --status-dir "$SD2" --max-waits 6 --timeout-ms 1000 2>/dev/null); rc=$?
[[ "$rc" -eq 8 && "$(grep -c '^stalled task=' <<<"$out")" -eq 1 ]] && grep -c "^stalled_role task=$(basename "$SD") role=design .* reachable=no machine=Mac 2$" <<<"$out" >/dev/null && ok 'WT215d a role that is recorded but not retained is reported as a stall' || fail "WT215d $rc $out"
rm -rf "$SD2"; mail_teardown
# 差し戻しの返事そのものが送れないときも、停滞の時計は毎周戻らない
manual_remote; reachable false; ENVELOPE=$(jq '.head=("b"*40)' <<<"$ENVELOPE"); mail_message; echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"; slow_wait
out=$(ORCA_STALL_AFTER_SECONDS=2 node "$P/bin/orca-wait.ts" --status-dir "$SD" --max-waits 8 --timeout-ms 1000 2>&1); rc=$?
[[ "$rc" -eq 8 && "$(jq -r .phase "$SD/roles/design/completion.json")" == remediated ]] && ok 'WT215d an answer that cannot be sent does not hide the stall' || fail "WT215d remediation $rc $out"
mail_teardown
# WT215e: 取り置いたあとの同じ周回の読み直しは、処理し終えた message を飛ばす。手元のタスクへの差し戻しと起床を繰り返さない
local_task() { # 同じ Run の手元のタスク（SD2）
 SD2=$(mktemp -d); mkdir -p "$SD2/roles/design"; cp "$SD/run.json" "$SD2"; echo '{"status":"executing"}' > "$SD2/roles/design/status.json"
 echo '{"roles":{"design":{"terminal":"term_l","task":"task_l","dispatch":"ctx_l","retained":false}}}' > "$SD2/workers.json"
}
around_relay() { # <relay の前の message の配列> <後ろの message の配列>
 relay_message 'review-request: plan round 1' ctx_x
 jq --argjson b "$1" --argjson a "$2" '.result.messages |= $b+.+$a' "$ORCA_STUB_DIR/orchestration_check" > "$ORCA_STUB_DIR/m"; mv "$ORCA_STUB_DIR/m" "$ORCA_STUB_DIR/orchestration_check"
}
fail_sends_to_reviewer() { # <回数> 遠くのレビュー役への send だけを、その回数まで失敗させる
 echo "$1" > "$ORCA_STUB_DIR/limit"
 stub_hook orchestration_send <<'HOOK'
rm -f "$ORCA_STUB_DIR/orchestration_send.rc"; [[ "$*" == *dispatch:ctx_r* ]] || exit 0
echo x >> "$ORCA_STUB_DIR/sends"
[[ "$(grep -c x "$ORCA_STUB_DIR/sends")" -gt "$(cat "$ORCA_STUB_DIR/limit")" ]] || echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"
HOOK
}
with_local() { node "$P/bin/orca-wait.ts" --status-dir "$SD" --status-dir "$SD2" --max-waits "$1" --timeout-ms 1; }
LP='{"taskId":"task_l","dispatchId":"ctx_l"}'
before=$(jq -nc --argjson p "$LP" '[{id:"n",type:"status",payload:null,subject:"note"},{id:"q1",type:"question",payload:$p,body:"old?"},{id:"mr",type:"merge_ready",subject:"merge_ready: n1",payload:$p}]')
after=$(jq -nc --argjson p "$LP" '[{id:"q2",type:"question",payload:$p,body:"new?"}]')
manual_remote; reachable false; local_task; echo '["q1"]' > "$SD2/questions.json"; around_relay "$before" "$after"; fail_sends_to_reviewer 3
out=$(with_local 6 2>&1); rc=$?
[[ "$(grep -c 'completion-remediation: n1\|completion-remediation:\\ n1' "$ORCA_STUB_DIR/calls.log")" -eq 1 && "$(grep -c 'terminal send --terminal term_l' "$ORCA_STUB_DIR/calls.log")" -eq 1 \
 && "$(grep -c 'was already relayed' <<<"$out")" -eq 1 && "$(grep -c 'sent a status note (n)' <<<"$out")" -eq 1 ]] && ok 'WT215e handled messages are not replayed' || fail "WT215e $rc $out"
[[ "$rc" -eq 6 && "$out" == *'new?'* && "$(wc -l < "$ORCA_STUB_DIR/sends")" -eq 1 && "$(jq -c 'map(.id)' "$SD/held-messages.json")" == '["mail_rr"]' ]] && ok 'WT215e the rest of the batch is read while the machine is away' || fail "WT215e rest $rc $out"
rm -rf "$SD2"; mail_teardown
# 決着は batch の最後にまとめて行うので、worker_done は飛ばさない
before=$(jq -nc '[{id:"wd",type:"worker_done",payload:{taskId:"task_l",dispatchId:"ctx_l",outcome:"succeeded"},body:""}]')
manual_remote; reachable false; local_task; echo '{"status":"done"}' > "$SD2/roles/design/status.json"; around_relay "$before" '[]'; fail_sends_to_reviewer 3
out=$(with_local 4 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(jq -c . "$SD2/received.json" 2>/dev/null)" == '["worker_done|task_l|ctx_l|succeeded"]' && ! -e "$SD/pending-batch.json" ]] && grep -c -- '--ack mail_batch' "$ORCA_STUB_DIR/calls.log" >/dev/null && ok 'WT215e a worker_done in the kept batch still settles' || fail "WT215e done $rc $out"
rm -rf "$SD2"; mail_teardown
# 決着の途中で取り置いた batch でも、先に決着した役の保持をやり直さない
before=$(jq -nc '[{id:"wl",type:"worker_done",payload:{taskId:"task_l",dispatchId:"ctx_l",outcome:"succeeded"},body:""},{id:"wx",type:"worker_done",payload:{taskId:"task_x",dispatchId:"ctx_x",outcome:"succeeded"},body:""}]')
manual_remote; reachable false; local_task; echo '{"status":"done"}' > "$SD2/roles/design/status.json"; around_relay "$before" '[]'
jq '.result.messages |= .[:2]' "$ORCA_STUB_DIR/orchestration_check" > "$ORCA_STUB_DIR/m"; mv "$ORCA_STUB_DIR/m" "$ORCA_STUB_DIR/orchestration_check"
stub_hook orchestration_worker-retain <<'HOOK'
rm -f "$ORCA_STUB_DIR/orchestration_worker-retain.rc"; [[ "$*" != *ctx_x* ]] || echo 1 > "$ORCA_STUB_DIR/orchestration_worker-retain.rc"
HOOK
# ack した batch は二度返らない
stub_hook orchestration_check <<< '[[ "$*" != *--ack* ]] || echo "{\"ok\":true,\"result\":{\"messages\":[]}}" > "$ORCA_STUB_DIR/orchestration_check"'
out=$(with_local 3 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(grep -c 'worker-retain --dispatch ctx_l ' "$ORCA_STUB_DIR/calls.log")" -eq 1 && "$(grep -c 'worker-retain --dispatch ctx_x ' "$ORCA_STUB_DIR/calls.log")" -eq 1 && "$(jq -c 'map(.id)' "$SD/held-messages.json")" == '["wx"]' ]] && ok 'WT215e a role settled from the kept batch is not settled again' || fail "WT215e settle $rc $out"
rm -rf "$SD2"; mail_teardown
# 取り置く前に読んだ heartbeat は 1 回だけ。停滞の時計は毎周戻らない
manual_remote; reachable false; relay_message 'review-request: plan round 1' ctx_x; echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"
jq '.result.messages |= [(.[0]|.id="hb"|.subject="heartbeat: working")]+.' "$ORCA_STUB_DIR/orchestration_check" > "$ORCA_STUB_DIR/m"; mv "$ORCA_STUB_DIR/m" "$ORCA_STUB_DIR/orchestration_check"
old "$SD/run.json" "$SD/roles/design/status.json"; slow_wait
out=$(ORCA_STALL_AFTER_SECONDS=2 node "$P/bin/orca-wait.ts" --status-dir "$SD" --max-waits 8 --timeout-ms 1000 2>&1); rc=$?
[[ "$rc" -eq 8 && "$(grep -c 'stalled_role .* reachable=no machine=Mac 2$' <<<"$out")" -eq 2 ]] && ok 'WT215b re-reading the kept batch does not hide the stall' || fail "WT215b stall $rc $out"
mail_teardown
# 取り置けずに残した batch の後ろに未読があると --wait はすぐ返る。それでも 1 周は窓の長さを保つ
manual_remote; mkdir "$SD/held-messages.json"; reachable false; relay_message 'review-request: plan round 1' ctx_x; echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"
began=$SECONDS; node "$P/bin/orca-wait.ts" --status-dir "$SD" --max-waits 2 --timeout-ms 4000 >/dev/null 2>&1; rc=$?; took=$((SECONDS-began))
[[ "$rc" -eq 3 && "$took" -ge 7 ]] && ok 'WT215b a kept batch does not burn through --max-waits' || fail "WT215b window $rc $took"
mail_teardown
# 取り置いたメールの中か後ろに worker_done が居るかもしれない間は、終わった worker の猶予を数えない
manual_remote; reachable false; relay_message 'review-request: plan round 1' ctx_x; echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"
echo '{"ok":true,"result":{"dispatch":{"status":"dispatched"},"worker":{"state":"failed"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(w 5 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && ok 'WT215b a finished worker whose worker_done is stuck does not end the wait' || fail "WT215b settled $rc $out"
mail_teardown
# 遠くの役が 1 つも無ければ、送れない batch は今までどおり 4（マシンにつながるときは WT214）
manual_remote; jq '.roles[] |= del(.environment)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
reachable false; relay_message 'review-request: plan round 1' ctx_x; echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 4 ]] && ! grep -c '^status' "$ORCA_STUB_DIR/calls.log" >/dev/null && ok 'WT215b without a remote role the failure ends the wait' || fail "WT215b local $rc $out"
mail_teardown

# WT216: つながるマシン・手元の役・--auto の記録で読めないのは、今までどおり 4。尋ねるのは手動の遠くの役だけ
for mode in reachable local auto; do
 manual_remote; echo 1 > "$ORCA_STUB_DIR/orchestration_worker-show.rc"
 case "$mode" in
  local) reachable false; filter='.roles[] |= del(.environment)';;
  auto) reachable false; filter='del(.origin)';;
  *) filter=.;;
 esac
 jq "$filter" "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
 out=$(w 2 2>&1); rc=$?; asked=$(grep -c '^status --environment env-1 ' "$ORCA_STUB_DIR/calls.log")
 [[ "$rc" -eq 4 && "$out" == *'worker-show failed (rc=1)'* && "$out" != *'not reachable'* && ( "$mode" == reachable && "$asked" -eq 1 || "$mode" != reachable && "$asked" -eq 0 ) ]] && ok "WT216 $mode" || fail "WT216 $mode $rc $asked $out"
 mail_teardown
done
manual_remote; w 2 >/dev/null 2>&1
! grep -c '^status' "$ORCA_STUB_DIR/calls.log" >/dev/null && ok 'WT216 a readable worker costs no extra call' || fail 'WT216 extra call'
mail_teardown

# WT217: 停滞の行は、今切れているマシンの役にだけ印を足す
for state in away back; do
 manual_remote; old "$SD/run.json" "$SD/roles/design/status.json"
 [[ "$state" == back ]] || { reachable false; echo 1 > "$ORCA_STUB_DIR/orchestration_worker-show.rc"; }
 out=$(ORCA_STALL_AFTER_SECONDS=$STALL w 1 2>/dev/null); rc=$?; b=$(basename "$SD")
 line="stalled_role task=$b role=design phase=executing terminal=term_w"
 [[ "$state" == back ]] || line="$line reachable=no machine=Mac 2"
 [[ "$rc" -eq 8 ]] && grep -cxF "$line" <<<"$out" >/dev/null && ok "WT217 $state" || fail "WT217 $state $rc $out"
 mail_teardown
done

# WT217b: 遠くの役は orca-recover.ts が扱わないので、止めて別の slug で起こし直す手順を言う
manual_remote; jq '.roles.design.start_incomplete=true' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
echo '{"ok":true,"result":{"worker":{"state":"start_unknown"},"dispatch":{"status":"pending"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *"orca-stop.ts --status-dir $SD --role design"* && "$out" == *'another slug'* && "$out" != *orca-recover.ts* ]] && ok WT217b || fail "WT217b $rc $out"
mail_teardown

# WT220-228: つながらないマシンのメールだけを held-messages.json に取り置き、ほかのタスクの待機を進める。
# 受信箱は実物と同じく、check が返した batch を二度返さない。down がある間は env-1 の dispatch への呼び出しが失敗する
two_machines() {
 manual_remote; local_task; touch "$ORCA_STUB_DIR/down"
 echo '{"ok":true,"result":{"messages":[]}}' > "$ORCA_STUB_DIR/orchestration_inbox"
 echo '{"status":"done"}' > "$SD2/roles/design/status.json"; echo local > "$SD2/roles/design/result.md"
 stub_hook status <<'HOOK'
[[ -e "$ORCA_STUB_DIR/down" ]] && r=false || r=true
echo "{\"ok\":true,\"result\":{\"runtime\":{\"reachable\":$r}}}" > "$ORCA_STUB_DIR/status"
HOOK
 for call in orchestration_send orchestration_worker-show orchestration_worker-retain; do
  { echo "rc='$call.rc'"; cat <<'HOOK'
echo 0 > "$ORCA_STUB_DIR/$rc"; [[ "$*" == *ctx_[xr]* ]] || exit 0
if [[ -e "$ORCA_STUB_DIR/down" ]]; then echo 1 > "$ORCA_STUB_DIR/$rc"; exit 0; fi
[[ "$2" == send ]] || exit 0
while [[ "$1" != --subject ]]; do shift; done; echo "$2" >> "$ORCA_STUB_DIR/arrived"
[[ ! -e "$ORCA_STUB_DIR/cut" ]] || mv "$ORCA_STUB_DIR/cut" "$ORCA_STUB_DIR/down"
HOOK
  } | stub_hook "$call"
 done
 stub_hook orchestration_check <<'HOOK'
echo '{"ok":true,"result":{"messages":[]}}' > "$ORCA_STUB_DIR/orchestration_check"
n=$(cat "$ORCA_STUB_DIR/waits" 2>/dev/null || echo 0)
case "$*" in
 *--ack*) ;;
 *--wait*) n=$((n+1)); echo "$n" > "$ORCA_STUB_DIR/waits"
  [[ ! -e "$ORCA_STUB_DIR/up-$n" ]] || { mv "$ORCA_STUB_DIR/down" "$ORCA_STUB_DIR/was-down"; echo UP >> "$ORCA_STUB_DIR/calls.log"; } ;;
 *--peek*) ;;
 *) for q in "$ORCA_STUB_DIR"/queue-*; do [[ -e "$q" && "${q##*-}" -le "$n" ]] && { mv "$q" "$ORCA_STUB_DIR/orchestration_check"; break; }; done ;;
esac
HOOK
}
machine_up() { mv "$ORCA_STUB_DIR/down" "$ORCA_STUB_DIR/was-down"; }
two_done() { rm -rf "${SD2:?}"; mail_teardown; }
arrives() { # <何回目の待機のあとに届くか> <message の配列>
 jq -nc --arg n "$1" --argjson m "$2" '{ok:true,result:{runId:"run_x",deliveryId:("b"+$n),messages:$m}}' > "$ORCA_STUB_DIR/queue-$1"
}
back_at() { touch "$ORCA_STUB_DIR/up-$1"; }
remote_mail() { # <relay|offer|done|rejected|question> <id> [件名]
 jq -nc --arg k "$1" --arg i "$2" --arg s "${3:-review-request: plan round 1}" --arg n "$MN" --arg b "$ENVELOPE" '{id:$i,from_handle:"term_x",payload:{taskId:"task_x",dispatchId:"ctx_x"}} +
  (if $k=="relay" then {type:"status",subject:$s,body:"round body"} elif $k=="offer" then {type:"merge_ready",subject:("merge_ready: "+$n),body:$b}
   elif $k=="question" then {type:"question",body:"which one?"} else {type:"worker_done",body:$b} end)
  | if $k=="done" then .payload.outcome="succeeded" elif $k=="rejected" then .payload._orcaLifecycleRejection={code:"c",reason:"r"} else . end'
}
LOCAL_OFFER=$(jq -nc --argjson p "$LP" '{id:"lo",type:"merge_ready",subject:"merge_ready: n1",payload:$p}')
calls() { grep -c -- "$1" "$ORCA_STUB_DIR/calls.log"; }
before_up() { sed '/^UP$/,$d' "$ORCA_STUB_DIR/calls.log" | grep -c -- "$1"; }
after_up() { sed '1,/^UP$/d' "$ORCA_STUB_DIR/calls.log" | grep -c -- "$1"; }
ends_clean() { [[ ! -e "$SD/held-messages.json" && ! -e "$SD/pending-batch.json" && ! -e "$SD2/pending-batch.json" ]]; }
LOCAL_ACCEPTED='dispatch:ctx_l .*completion-accepted'

# WT220: 同じ batch の先頭に遠くのメールがあっても、手元の merge_ready は切れている間に受理し、batch も ack する。戻ったら 1 回だけ片付ける
for kind in relay offer done; do
 two_machines; arrives 0 "[$(remote_mail "$kind" m1),$LOCAL_OFFER]"; back_at 3
 out=$(with_local 5 2>&1); rc=$?
 case "$kind" in relay) want='send --to dispatch:ctx_r .*review-request';; offer) want='send --to dispatch:ctx_x .*completion-accepted';; *) want='worker-retain --dispatch ctx_x';; esac
 [[ "$rc" -eq 3 && "$(before_up "$LOCAL_ACCEPTED")" -eq 1 && "$(before_up '--ack b0')" -eq 1 && "$(calls "$LOCAL_ACCEPTED")" -eq 1 && "$(before_up "$want")" -le 1 && "$(after_up "$want")" -eq 1 && "$(away_lines "$out")" -eq 1 ]] \
  && ends_clean && ok "WT220 $kind" || fail "WT220 $kind $rc $out"
 [[ "$kind" != done || "$(jq -c . "$SD/received.json")" == '["worker_done|task_x|ctx_x|succeeded"]' && "$(jq .roles.design.retained "$SD/workers.json")" == true ]] && ok "WT220 $kind settles" || fail "WT220 $kind settle"
 two_done
done

# WT221: 切れている間に待機を起こし直しても、取り置いたメールは残る。手元のタスクだけの待機も止まらない
two_machines; arrives 0 "[$(remote_mail relay m1),$LOCAL_OFFER]"; with_local 1 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 3 && "$(jq -c 'map(.id)' "$SD/held-messages.json" 2>/dev/null)" == '["m1"]' && ! -e "$SD/pending-batch.json" && ! -e "$SD2/pending-batch.json" && ! -e "$SD2/held-messages.json" ]] && ok 'WT221 held in the status dir of its own task' || fail "WT221 held $rc"
node "$P/bin/orca-wait.ts" --status-dir "$SD2" --max-waits 1 --timeout-ms 1 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 3 ]] && ok 'WT221 a wait for the local task alone goes on' || fail "WT221 alone $rc"
out=$(with_local 1 2>&1); rc=$?
[[ "$rc" -eq 3 && -e "$SD/held-messages.json" && "$(away_lines "$out")" -eq 1 && ! -e "$ORCA_STUB_DIR/arrived" ]] && ok 'WT221 a restarted wait keeps it while the machine is away' || fail "WT221 restart $rc $out"
machine_up; out=$(with_local 2 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(cat "$ORCA_STUB_DIR/arrived")" == 'review-request: plan round 1' && "$(calls "$LOCAL_ACCEPTED")" -eq 1 ]] && ends_clean && ok 'WT221 a restarted wait answers it once' || fail "WT221 back $rc $out"
two_done
# 取り置いてから batch を書き直すまで・書き直してから ack するまでに落ちても、失わず二重にもしない
for crash in before-rewrite before-ack; do
 for link in up down; do
  two_machines; if [[ "$link" == down ]]; then back_at 2; else machine_up; fi
  ENVELOPE=$(jq '.head=("b"*40)' <<<"$ENVELOPE") # 差し戻しは二度読めば二度送るので、二重の処理がここに出る
  [[ "$crash" == before-rewrite ]] && rest="[$(remote_mail offer m1),$LOCAL_OFFER]" || rest="[$LOCAL_OFFER]"
  echo "[$(remote_mail offer m1)]" > "$SD/held-messages.json"
  for d in "$SD" "$SD2"; do jq -nc --argjson m "$rest" '{runId:"run_x",deliveryId:"b0",messages:$m}' > "$d/pending-batch.json"; done
  out=$(with_local 3 2>&1); rc=$?
  [[ "$rc" -eq 3 && "$(cat "$ORCA_STUB_DIR/arrived")" == "completion-remediation: $MN" && "$(calls "$LOCAL_ACCEPTED")" -eq 1 && "$(before_up '--ack b0')" -eq 1 ]] && ends_clean && ok "WT221b $crash $link" || fail "WT221b $crash $link $rc $out"
  two_done
 done
done

# WT222: 遠くのメールを取り置いている間も、手元の役の終わりと停滞は今までどおり見つける
two_machines; arrives 0 "[$(remote_mail relay m1)]"
stub_hook orchestration_worker-show <<'HOOK'
s=failed; rc=0; [[ "$*" != *ctx_[xr]* ]] || { s=active; rc=1; }
echo "$rc" > "$ORCA_STUB_DIR/orchestration_worker-show.rc"
echo "{\"ok\":true,\"result\":{\"dispatch\":{\"status\":\"dispatched\"},\"worker\":{\"state\":\"$s\"}}}" > "$ORCA_STUB_DIR/orchestration_worker-show"
HOOK
out=$(with_local 8 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *"the worker for dispatch 'ctx_l' is 'failed'"* && -e "$SD/held-messages.json" ]] && ok 'WT222 a local worker that ended is found' || fail "WT222 grace $rc $out"
two_done
two_machines; arrives 0 "[$(remote_mail relay m1)]"; old "$SD2/run.json" "$SD2/roles/design/status.json" "$SD2/roles/design/result.md"
out=$(ORCA_STALL_AFTER_SECONDS=$STALL with_local 3 2>/dev/null); rc=$?
[[ "$rc" -eq 8 && "$(grep '^stalled task=' <<<"$out")" == "stalled task=$(basename "$SD2") "* ]] && ok 'WT222 a stalled local task is reported alone' || fail "WT222 stall $rc $out"
two_done
# 決着して保持も済んだ役でも、取り置いたメールがある間は終わりにせず、停滞として知らせる
two_machines; jq 'del(.roles.design_review) | .roles.design.retained=true' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
echo '{"status":"done"}' > "$SD/roles/design/status.json"
echo '["worker_done|task_x|ctx_x|succeeded"]' > "$SD/received.json"; echo '["worker_done|task_l|ctx_l|succeeded"]' > "$SD2/received.json"
echo "[$(remote_mail relay m1 'abort-reviewer: done')]" > "$SD/held-messages.json"; old "$SD/run.json" "$SD/roles/design/status.json"
out=$(ORCA_STALL_AFTER_SECONDS=$STALL with_local 1 2>/dev/null); rc=$?
[[ "$rc" -eq 8 && "$(grep -c '^stalled task=' <<<"$out")" -eq 1 ]] && grep -c "^stalled_role task=$(basename "$SD") role=design .* reachable=no machine=Mac 2$" <<<"$out" >/dev/null && ok 'WT222 a settled role with held mail is not finished' || fail "WT222 settled $rc $out"
machine_up; with_local 1 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 ]] && ends_clean && ok 'WT222 it finishes once the mail is handled' || fail "WT222 finish $rc"
two_done

# WT223: つながったり切れたりしても、遠くのメールは届いた順に 1 回ずつ
two_machines; for n in 0 1 4; do arrives "$n" "[$(remote_mail relay "m$n" "review-request: plan round $((n+1))")]"; done
back_at 2; touch "$ORCA_STUB_DIR/cut"; back_at 5
out=$(with_local 7 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(tr '\n' , < "$ORCA_STUB_DIR/arrived")" == 'review-request: plan round 1,review-request: plan round 2,review-request: plan round 5,' ]] && ends_clean && ok 'WT223 a flapping machine keeps the order' || fail "WT223 $rc $(cat "$ORCA_STUB_DIR/arrived") $out"
two_done

# WT224: 取り置けなければ、今までどおり batch をまるごと残す
two_machines; arrives 0 "[$(remote_mail relay m1),$LOCAL_OFFER]"; mkdir "$SD/held-messages.json"
out=$(with_local 2 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(jq -c '.messages|map(.id)' "$SD/pending-batch.json")" == '["m1","lo"]' && "$(calls '--ack')" -eq 0 ]] && ok 'WT224 mail that cannot be held keeps the whole batch' || fail "WT224 $rc $out"
two_done
# つながるのに読めないときは、黙って進まない
two_machines; machine_up; echo broken > "$SD/held-messages.json"; out=$(with_local 1 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *"cannot read $SD/held-messages.json"* ]] && ok 'WT224 unreadable held mail is not passed over' || fail "WT224 unreadable $rc $out"
two_done

# WT225: 取り置いたメールの処理が、つながるマシンで失敗したら 4。処理し終えた分だけがファイルから消える
two_machines; machine_up; echo "[$(remote_mail relay m0 'note'),$(remote_mail relay m1)]" > "$SD/held-messages.json"
stub_hook orchestration_send <<< 'echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"'
out=$(with_local 1 2>&1); rc=$?
[[ "$rc" -eq 4 && "$(jq -c 'map(.id)' "$SD/held-messages.json")" == '["m1"]' ]] && ok 'WT225 a failure on a reachable machine ends the wait and keeps the rest' || fail "WT225 $rc $out"
two_done

# WT226: 取り置いた拒否の通知は、あとから取り置いた正常な worker_done で決着する
two_machines; arrives 0 "[$(remote_mail relay m1),$(remote_mail rejected m2)]"; arrives 1 "[$(remote_mail done m3)]"; back_at 3
out=$(with_local 4 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(jq -c . "$SD/received.json")" == '["worker_done|task_x|ctx_x|succeeded"]' ]] && ends_clean && ok 'WT226 a rejection held with its worker_done' || fail "WT226 $rc $out"
two_done

# WT227: 取り置いた質問は、戻ったら 1 回だけ取り次ぐ
two_machines; arrives 0 "[$(remote_mail relay m1),$(remote_mail question m2)]"; back_at 2
out=$(with_local 4 2>&1); rc=$?; out2=$(with_local 1 2>&1); rc2=$?
[[ "$rc" -eq 6 && "$out" == *'which one?'* && "$rc2" -eq 3 && "$(wc -l < "$ORCA_STUB_DIR/arrived")" -eq 1 ]] && ends_clean && ok 'WT227 a held question is relayed once' || fail "WT227 $rc $rc2 $out / $out2"
two_done

# WT228: 取り置く前に処理し終えたメールは取り置かない。id の無いメールは、どれも落とさない
two_machines; back_at 3; arrives 0 "[$(remote_mail relay m0 'a note'),$(remote_mail relay m1),$(remote_mail relay '' 'note 2')]"
arrives 1 "[$(remote_mail relay '' 'note 3')]"
out=$(with_local 4 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(grep -c '^orca-wait:   a note$' <<<"$out")" -eq 1 && "$(grep -c '^orca-wait:   note [23]$' <<<"$out")" -eq 2 ]] && ends_clean && ok WT228 || fail "WT228 $rc $out"
two_done

# WT229: Orca のアプリがマシンを切っても、CLI の status はつながり、worker-show は手元の記録（ready）を返す。記録の server.reachable が
# false なら切れているとみなす。応答は 2026-12-23 に実際の切断中に読んだもの（Orca 1.4.317）
record_show() { # <reachable|-（欄ごと無し）> [state] 記録の応答を返す
 jq --arg r "$1" --arg s "${2:-ready}" '.result.worker.state=$s | if $r=="-" then del(.result.server) else .result.server.reachable=($r=="true") end' \
  "$P/test/fixtures/orca-worker-show-cut.json" > "$ORCA_STUB_DIR/orchestration_worker-show"
}
manual_remote; cp "$P/test/fixtures/orca-worker-show-cut.json" "$ORCA_STUB_DIR/orchestration_worker-show"; old "$SD/run.json" "$SD/roles/design/status.json"
out=$(ORCA_STALL_AFTER_SECONDS=$STALL w 1 2>&1); rc=$?
[[ "$rc" -eq 8 && "$(away_lines "$out")" -eq 1 && "$(grep -c '^stalled_role .* reachable=no machine=Mac 2$' <<<"$out")" -eq 2 ]] && ok 'WT229 the record of a cut machine counts as away' || fail "WT229 $rc $out"
mail_teardown
# 記録の state では何も決めない。猶予も数えず、4 でも終わらず、マシンに尋ねもしない
for state in ready succeeded failed stopped; do
 manual_remote; record_show false "$state"; out=$(w 6 2>&1); rc=$?
 [[ "$rc" -eq 3 && "$(away_lines "$out")" -eq 1 && "$out" != *'has not arrived yet'* ]] && ! grep -c '^status' "$ORCA_STUB_DIR/calls.log" >/dev/null && ok "WT229 the cached state $state decides nothing" || fail "WT229 $state $rc $out"
 mail_teardown
done
# 戻ったと読むのは false と言わなくなった答えだけ。戻れば state を今までどおり読み、次の切断はもう一度言う
for back in true -; do
 manual_remote; for r in false "$back"; do record_show "$r"; mv "$ORCA_STUB_DIR/orchestration_worker-show" "$ORCA_STUB_DIR/show-$([[ "$r" == false ]] && echo cut || echo up)"; done
 stub_hook orchestration_worker-show <<'HOOK'
echo x >> "$ORCA_STUB_DIR/shows"; n=$(grep -c x "$ORCA_STUB_DIR/shows")
if [[ "$n" -eq 5 || "$n" -eq 6 ]]; then f=up; else f=cut; fi; cp "$ORCA_STUB_DIR/show-$f" "$ORCA_STUB_DIR/orchestration_worker-show"
HOOK
 out=$(w 5 2>&1); rc=$?
 [[ "$rc" -eq 3 && "$(away_lines "$out")" -eq 2 ]] && ok "WT229 the next cut is said again ($back)" || fail "WT229 again $back $rc $out"
 mail_teardown
 manual_remote; record_show "$back" stopped; out=$(w 2 2>&1); rc=$?
 [[ "$rc" -eq 4 && "$(away_lines "$out")" -eq 0 ]] && ok "WT229 a connected machine is read as before ($back)" || fail "WT229 up $back $rc $out"
 mail_teardown
done
# 片方の役の答えだけが false でも、切断は 1 回。同じ周回のもう片方の答えでは戻さない
manual_remote
stub_hook orchestration_worker-show <<'HOOK'
[[ "$*" == *ctx_r* ]] && r=false || r=true
echo "{\"ok\":true,\"result\":{\"dispatch\":{\"status\":\"dispatched\"},\"worker\":{\"state\":\"ready\"},\"server\":{\"reachable\":$r}}}" > "$ORCA_STUB_DIR/orchestration_worker-show"
HOOK
out=$(w 4 2>&1); rc=$?
[[ "$rc" -eq 3 && "$(away_lines "$out")" -eq 1 ]] && ok 'WT229 one role that says away is enough' || fail "WT229 partial $rc $out"
mail_teardown
# 手元の役と --auto の記録は、欄があっても今までどおり
for filter in '.roles[] |= del(.environment)' 'del(.origin)'; do
 manual_remote; jq "$filter" "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"; record_show false stopped; out=$(w 2 2>&1); rc=$?
 [[ "$rc" -eq 4 && "$(away_lines "$out")" -eq 0 ]] && ok "WT229 $filter" || fail "WT229 $filter $rc $out"
 mail_teardown
done

# WT230-232: 同じ Run で起こしたのに待機に入れていないタスク（起動が途中で止まった、手で起こした遠くのタスク）からのメール
outside() { # SD（遠くのタスク far。設計役は Task だけで dispatch が無い）を外して、SD2（手元のタスク near）だけを待つ
 two_machines; machine_up; mkdir "$MR/.dispatch"
 mv "$SD" "$MR/.dispatch/far"; SD="$MR/.dispatch/far"; mv "$SD2" "$MR/.dispatch/near"; SD2="$MR/.dispatch/near"
 jq '.roles.design.dispatch="" | .roles.design_review+={superseded:["ctx_old"],follow_ups:["ctx_fu"]}' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
}
near() { node "$P/bin/orca-wait.ts" --status-dir "$SD2" --max-waits 2 --timeout-ms 1 "$@" 2>&1; }
from_review() { # <type> <id> [dispatch]
 jq -nc --arg t "$1" --arg i "$2" --arg d "${3:-ctx_r}" '{id:$i,type:$t,subject:"Mail did not reach the stopped worker",body:"b",payload:{taskId:"task_r",dispatchId:$d,outcome:"succeeded"}}'
}
NOT_IN='design_review of far, a task of this Run that is not in this wait'
# WT230: 止めた役のメールは 1 行ずつ言って読み流し、batch は今までどおり ack する
outside; stop_role design_review
arrives 0 "[$(from_review escalation o1),$(from_review worker_done o2),$(from_review question o3),$(from_review merge_ready o4),$(from_review worker_done o5 | jq -c '.payload._orcaLifecycleRejection={code:"c",reason:"r"}'),$(from_review worker_done o6 ctx_old),$(from_review escalation o7 ctx_fu),$LOCAL_OFFER]"
out=$(near); rc=$?
[[ "$rc" -eq 3 && "$(grep -c 'the user stopped design_review of far, a task that is not in this wait' <<<"$out")" -eq 7 && "$(calls "$LOCAL_ACCEPTED")" -eq 1 && "$(calls '--ack b0')" -eq 1 && ! -e "$SD/received.json" ]] \
 && ends_clean && ok 'WT230 mail of a stopped role outside the wait is passed over' || fail "WT230 $rc $out"
two_done
# 決着した役のメールも読み流す
for type in escalation worker_done merge_ready question; do
 outside; echo '["worker_done|task_r|ctx_r|succeeded"]' > "$SD/received.json"
 arrives 0 "[$(from_review "$type" o1),$LOCAL_OFFER]"; out=$(near); rc=$?
 [[ "$rc" -eq 3 && "$(grep -c 'design_review of far, a task that is not in this wait, has already settled (succeeded)' <<<"$out")" -eq 1 && "$out" != *'the user stopped'* && "$(calls "$LOCAL_ACCEPTED")" -eq 1 && "$(calls '--ack b0')" -eq 1 ]] \
  && ends_clean && ok "WT230 a settled role outside the wait is passed over ($type)" || fail "WT230 settled $type $rc $out"
 two_done
done
# 読み流すのは、手で起こした遠くのタスクの、止めたか決着した役だけ。前の試行の決着は数えない
for mode in running old-receipt local auto settled-local settled-auto other-run; do
 outside
 case "$mode" in running) ;; old-receipt) echo '["worker_done|task_r|ctx_old|succeeded"]' > "$SD/received.json";; settled-*) echo '["worker_done|task_r|ctx_r|succeeded"]' > "$SD/received.json";; *) stop_role design_review;; esac
 case "$mode" in *local) f='del(.origin,.transport,.machine)|.roles[]|=del(.environment)';; *auto) f='del(.origin)';; *) f=.;; esac
 jq "$f" "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
 [[ "$mode" != other-run ]] || { jq '.run_id="run_y"' "$SD/run.json" > "$SD/r"; mv "$SD/r" "$SD/run.json"; }
 arrives 0 "[$(from_review escalation o1),$LOCAL_OFFER]"; out=$(near); rc=$?
 want=1; [[ "$mode" != other-run ]] || want=0
 [[ "$rc" -eq 1 && "$out" == *'does not know'* && "$(grep -c "$NOT_IN" <<<"$out")" -eq "$want" && "$(calls '--ack')" -eq 0 && -e "$SD2/pending-batch.json" ]] && ok "WT230 $mode still stops the wait" || fail "WT230 $mode $rc $out"
 two_done
done
# WT231: 止めていない役なら 1 で止まり、どのタスクのどの役かと、続け方を言う。言ったとおりに両方を待てば進む
for kind in manual local; do
 outside; f='.roles.design.dispatch="ctx_x"'; [[ "$kind" == manual ]] || f="$f|del(.origin,.transport,.machine)|.roles[]|=del(.environment)"
 jq "$f" "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
 arrives 0 "[$(from_review escalation o1),$LOCAL_OFFER]"; out=$(near); rc=$?
 flag=$(sed -n "s/.*$NOT_IN.*run this wait again with \(--status-dir .*\) as well\$/\1/p" <<<"$out")
 eval "near $flag" > "$ORCA_STUB_DIR/again"; rc2=$?
 [[ "$rc" -eq 1 && -n "$flag" && "$out" != *orca-stop.ts* && "$rc2" -eq 3 && "$(calls "$LOCAL_ACCEPTED")" -eq 1 ]] && ends_clean && ok "WT231 $kind: waiting for both goes on" || fail "WT231 $kind $rc $rc2 $out / $(cat "$ORCA_STUB_DIR/again")"
 two_done
done
# 起動が途中で止まったタスクなら、先に起動を終わらせるか、示した停止であきらめる。止めたあとは同じ待機が進む。
# task-create より前で止まった起動は、依頼側に Task も残らない。まだ起こしていない実装の段は、途中とは読まない
for missing in dispatch task; do
outside; [[ "$missing" == dispatch ]] || { jq 'del(.roles.design.task)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"; }
arrives 0 "[$(from_review worker_done o1),$LOCAL_OFFER]"; out=$(near); rc=$?
stop=$(sed -n "s/.*$NOT_IN.*did not complete.*continue with.*--status-dir .* as well\. Or give that task up with: \(node .*\); then run this wait again as it was\.\$/\1/p" <<<"$out")
echo '{"ok":true,"result":{"dispatch":{"status":"dispatched"},"worker":{"state":"active"},"projection":{"liveness":{"verdict":"exited"}}}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
stopped=$(bash -c "$stop" 2>&1); rc2=$?; out2=$(near); rc3=$?
[[ "$rc" -eq 1 && "$stop" == *'--role design_review' && "$rc2" -eq 0 && -f "$SD/roles/design_review/stopped.json" && "$rc3" -eq 3 && "$(calls "$LOCAL_ACCEPTED")" -eq 1 ]] && ends_clean && ok "WT231 giving the incomplete task up unblocks the wait ($missing)" || fail "WT231 $missing $rc $rc2 $rc3 $out / $stopped / $out2"
two_done
done
outside; jq '.roles.design.dispatch="ctx_x" | .roles+={exec:{agent:"claude"},exec_review:{agent:"codex"}}' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
arrives 0 "[$(from_review escalation o1),$LOCAL_OFFER]"; out=$(near); rc=$?
[[ "$rc" -eq 1 && "$out" == *"$NOT_IN; run this wait again"* && "$out" != *'did not complete'* ]] && ok 'WT231 a stage not started yet is not an incomplete start' || fail "WT231 stage $rc $out"
two_done
# WT232: 起動が途中のタスクを待機に入れたら、起動を終わらせるか外すように言う。手元と --auto の文は変えない
for mode in manual auto; do
 outside; [[ "$mode" == manual ]] || { jq 'del(.origin)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"; }
 out=$(near --status-dir "$SD"); rc=$?; line="orca-wait: the dispatch identity is incomplete for role 'design' in $SD"
 [[ "$rc" -eq 2 ]] && case "$mode" in manual) [[ "$out" == "$line"*'continue with'*'leave this task out'* ]];; *) [[ "$out" == "$line" ]];; esac && ok "WT232 $mode" || fail "WT232 $mode $rc $out"
 two_done
done

# WT233: 取り置いたメールで止まったら、そのファイルを名指しし、示した cat がそのまま走る
for kind in unknown unhandled; do
 two_machines; machine_up
 if [[ "$kind" == unknown ]]; then f='.payload.dispatchId="ctx_z"'; else f='.type="gate_request"'; fi
 echo "[$(remote_mail done m1 | jq -c "$f")]" > "$SD/held-messages.json"
 out=$(with_local 1 2>&1); rc=$?; show=$(sed -n 's/^orca-wait:   \(cat .*\)$/\1/p' <<<"$out")
 [[ "$rc" -eq 1 && "$out" != *pending-batch.json* && "$out" == *"kept in $SD/held-messages.json"* && "$(bash -c "$show" | jq -r '.[0].id')" == m1 ]] && ok "WT233 $kind" || fail "WT233 $kind $rc $out"
 two_done
done
# WT234: 読めない held-messages.json も、取り置いたメールがあるのと同じに停滞として知らせる
two_machines; jq 'del(.roles.design_review) | .roles.design.retained=true' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
echo '{"status":"done"}' > "$SD/roles/design/status.json"; echo broken > "$SD/held-messages.json"
echo '["worker_done|task_x|ctx_x|succeeded"]' > "$SD/received.json"; echo '["worker_done|task_l|ctx_l|succeeded"]' > "$SD2/received.json"
old "$SD/run.json" "$SD/roles/design/status.json"
out=$(ORCA_STALL_AFTER_SECONDS=$STALL with_local 1 2>/dev/null); rc=$?
[[ "$rc" -eq 8 && "$(grep -c '^stalled task=' <<<"$out")" -eq 1 ]] && grep -c "^stalled_role task=$(basename "$SD") role=design .* reachable=no machine=Mac 2$" <<<"$out" >/dev/null && ok 'WT234 unreadable held mail is not a silent wait' || fail "WT234 $rc $out"
two_done
# WT235: 止めた役への配送が届かなかったという escalation は、止めた役のものとして読み流す。手元と --auto の文は変えない
for mode in manual auto local running; do
 manual_remote; [[ "$mode" == running ]] || stop_role design_review
 case "$mode" in auto) f='del(.origin)';; local) f='del(.origin,.transport,.machine)|.roles[]|=del(.environment)';; *) f=.;; esac
 jq "$f" "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
 jq -nc '{ok:true,result:{runId:"run_x",deliveryId:"mail_batch",messages:[{id:"e1",type:"escalation",subject:"Mail did not reach the stopped worker",payload:{taskId:"task_r",dispatchId:"ctx_r"}}]}}' > "$ORCA_STUB_DIR/orchestration_check"
 out=$(w 1 2>&1); rc=$?
 [[ "$rc" -eq 3 ]] && case "$mode" in manual) [[ "$out" == *"'Mail did not reach the stopped worker'"*'the user stopped it'* && "$out" != *'still open'* ]];; *) [[ "$out" == *'its dispatch is still open'* ]];; esac && ok "WT235 $mode" || fail "WT235 $mode $rc $out"
 mail_teardown
done

# WT169: mail heartbeat attribution trusts payload identity before the terminal display name.
for identity in payload fallback unknown; do
 mail_setup
 mkdir -p "$SD/roles/exec"
 echo '{"status":"executing"}' > "$SD/roles/exec/status.json"
 jq '.roles.exec={task:"task_y",dispatch:"ctx_y",terminal:"term_other",branch:"exec",environment:"env-1"}' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
 mail_message status '-'
 jq --arg identity "$identity" '.result.messages[0].from_handle="term_w" | .result.messages[0].payload=(if $identity=="fallback" then null elif $identity=="payload" then {taskId:"task_y",dispatchId:"ctx_y"} else {taskId:"task_z",dispatchId:"ctx_unknown"} end)' "$ORCA_STUB_DIR/orchestration_check" > "$SD/m"; mv "$SD/m" "$ORCA_STUB_DIR/orchestration_check"
 out=$(w 1 2>&1); rc=$?
 case "$identity" in
  payload) [[ "$rc" -eq 3 && -f "$SD/roles/exec/heartbeat.json" && ! -e "$SD/roles/design/heartbeat.json" ]] && ok 'WT169 payload priority' || fail "WT169 payload $rc $out" ;;
  fallback) [[ "$rc" -eq 3 && -f "$SD/roles/design/heartbeat.json" && ! -e "$SD/roles/exec/heartbeat.json" ]] && ok 'WT169 handle fallback' || fail "WT169 fallback $rc $out" ;;
  unknown) [[ "$rc" -eq 3 && ! -e "$SD/roles/design/heartbeat.json" && ! -e "$SD/roles/exec/heartbeat.json" ]] && ok 'WT169 unknown payload is not attributed' || fail "WT169 unknown $rc $out" ;;
 esac
 mail_teardown
done


# WT172-176: 封筒の全リポジトリを照合し、受理した head を再開時にも保存する。
multi_setup() {
 mail_setup
 MR2=$(mktemp -d); MO2=$(mktemp -d)
 git -C "$MO2" init -q --bare
 git -C "$MR2" init -q -b main
 echo second > "$MR2/file"; git -C "$MR2" add file
 git -C "$MR2" -c user.email=t@e -c user.name=t commit -qm second
 git -C "$MR2" remote add origin "$MO2"; git -C "$MR2" push -q origin main
 MH2=$(git -C "$MR2" rev-parse HEAD)
 jq --arg r "$MR" --arg r2 "$MR2" '.repos=[{repo:"acme/api",checkout:$r,host_repo:("path:"+$r),base_branch:"origin/main",integration_branch:"main"},{repo:"acme/web",checkout:$r2,host_repo:("path:"+$r2),base_branch:"origin/main",integration_branch:"main"}] | .roles.design.worktree_path=$r | .roles.design.extra={"acme/web":{worktree_id:"wt2",worktree_path:$r2,branch:"main"}}' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
 ENVELOPE2=$(jq -nc --arg n "$MN" --arg h "$MH" --arg h2 "$MH2" '{version:2,nonce:$n,heads:[{repo:"acme/api",branch:"main",head:$h},{repo:"acme/web",branch:"main",head:$h2}],files:{"result.md":"multi result"}}')
}
multi_teardown() { rm -rf "$MR2" "$MO2"; mail_teardown; }
multi_setup; mail_message merge_ready "$ENVELOPE2"; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && jq -e --arg h "$MH" --arg h2 "$MH2" '.phase=="accepted" and .head==$h and .heads=={"acme/api":$h,"acme/web":$h2}' "$SD/roles/design/completion.json" >/dev/null 2>&1 \
 && ok WT172 || fail "WT172 rc=$rc $out"
multi_teardown

for inbox in found absent; do
 multi_setup; mail_message merge_ready "$ENVELOPE2"
 jq -n --arg n "$MN" --arg h "$MH" --arg h2 "$MH2" '{nonce:$n,phase:"accepting",head:$h,heads:{"acme/api":$h,"acme/web":$h2}}' > "$SD/roles/design/completion.json"
 if [[ "$inbox" == found ]]; then
  echo '{"ok":true,"result":{"messages":[{"id":"msg_r","subject":"completion-accepted: 0123456789abcdef"}]}}' > "$ORCA_STUB_DIR/orchestration_inbox"
 else
  echo '{"ok":true,"result":{"messages":[]}}' > "$ORCA_STUB_DIR/orchestration_inbox"
 fi
 out=$(w 1 2>&1); rc=$?
 [[ "$rc" -eq 3 ]] && jq -e --arg h "$MH" --arg h2 "$MH2" '.phase=="accepted" and .heads=={"acme/api":$h,"acme/web":$h2}' "$SD/roles/design/completion.json" >/dev/null 2>&1 \
  && ok "WT172b $inbox" || fail "WT172b $inbox rc=$rc $out"
 multi_teardown
done

multi_setup; mail_message; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'version 2'* ]] && grep -q 'completion-remediation:' "$ORCA_STUB_DIR/calls.log" && grep -q -- '--ack mail_batch' "$ORCA_STUB_DIR/calls.log" \
 && ok WT173 || fail "WT173 rc=$rc $out"
multi_teardown

multi_setup; bad=$(jq '.heads[1].head=("b"*40)' <<<"$ENVELOPE2"); mail_message merge_ready "$bad"; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'acme/web'* && "$out" == *'not pushed'* ]] && grep -q 'completion-remediation:' "$ORCA_STUB_DIR/calls.log" \
 && ok WT174 || fail "WT174 rc=$rc $out"
multi_teardown

for env in env-1 local; do
 multi_setup
 for path in "$MR" "$MR2"; do
  git -C "$path" push -q origin main:remote-result
 done
 jq --arg e "$env" '.roles.design.branch="remote-result" | .roles.design.extra["acme/web"].branch="remote-result" | .roles.design.environment=(if $e=="local" then null else $e end)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
 mail_message worker_done; out=$(w 1 2>&1); rc=$?
 fetched=0
 for path in "$MR" "$MR2"; do git -C "$path" show-ref --verify --quiet refs/heads/remote-result && fetched=$((fetched+1)); done
 [[ "$rc" -eq 0 && "$env" == env-1 && "$fetched" -eq 2 || "$rc" -eq 0 && "$env" == local && "$fetched" -eq 0 ]] \
  && ok "WT175 $env" || fail "WT175 $env fetched=$fetched rc=$rc $out"
 multi_teardown
done
mail_setup; mail_message; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && jq -e '.phase=="accepted" and has("heads")==false' "$SD/roles/design/completion.json" >/dev/null 2>&1 \
 && ok WT176 || fail "WT176 rc=$rc $out"
mail_teardown


# WT176b: 1 対象では不正な版 2 も従来と同じ理由で差し戻す。
for shape in valid malformed nonce; do
 mail_setup
 body=$(jq '.version=2 | .heads=[{repo:"acme/api",branch:.branch,head:.head}]' <<<"$ENVELOPE")
 [[ "$shape" == malformed ]] && body=$(jq '.heads=[]' <<<"$body")
 [[ "$shape" == nonce ]] && body=$(jq '.nonce="fedcba9876543210"' <<<"$body")
 mail_message merge_ready "$body"; out=$(w 1 2>&1); rc=$?
 [[ "$rc" -eq 3 && "$out" == *'envelope must be a version 1 object'* ]] \
  && grep -q 'completion-remediation:' "$ORCA_STUB_DIR/calls.log" \
  && ok "WT176b $shape" || fail "WT176b $shape rc=$rc $out"
 mail_teardown
done

# WT177: 主が古くても 2 つ目の local worktree の編集と commit が停滞の時計を戻す。
multi_setup
jq '.roles.design.worktree_path=""' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
node --input-type=module -e "import { utimesSync } from 'node:fs'; for(const p of ['run.json','workers.json','roles/design/status.json'])utimesSync('$SD/'+p,1,1)"
echo change > "$MR2/changed"
last=$(node --input-type=module -e "import { workerLastChange } from '$P/lib/awaiting.ts'; console.log(workerLastChange('$SD'))")
[[ "$last" -gt 1 ]] && ok 'WT177 edits' || fail "WT177 edits $last"
git -C "$MR2" add changed; git -C "$MR2" -c user.email=t@e -c user.name=t commit -qm change
last=$(node --input-type=module -e "import { workerLastChange } from '$P/lib/awaiting.ts'; console.log(workerLastChange('$SD'))")
[[ "$last" -gt 1 ]] && ok 'WT177 commits' || fail "WT177 commits $last"
multi_teardown


source "$P/test/lib/parts-fixture.sh"
parts_setup() { setup; nested_orca; split_task "$SD" design; }
p() { ORCA_TERMINAL_HANDLE=term_w node "$P/bin/orca-wait.ts" --parts-of "$SD" --max-waits "${1:-1}" --timeout-ms 1; }

parts_setup; part "$SD" api running; part "$SD" ui merged
echo '{"status":"done"}' > "$SD/.dispatch/ui/roles/exec/status.json"
out=$(p 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && grep -c 'inbox --run run_n' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && grep -c 'check --terminal term_w --run run_n --json' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ! grep -c -- '--ack' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "WT178 部分の Run の既読メールを読む" || fail "WT178 ($out)"
teardown

parts_setup; part "$SD" api running
out=$(node "$P/bin/orca-wait.ts" --status-dir "$SD/.dispatch/api" --max-waits 1 --timeout-ms 1 2>&1); rc=$?
[[ "$rc" -eq 2 && "$out" == *'wait for all parts'* && ! -f "$ORCA_STUB_DIR/calls.log" ]] \
  && ok "WT179 部分の単独待機を拒否" || fail "WT179 ($out)"
teardown

parts_setup; part "$SD" api running
echo '{"status":"done"}' > "$SD/.dispatch/api/roles/exec/status.json"
mail accepted status term_p run:run_n 'completion-accepted: n'
mail review status term_r run:run_n 'review-verdict: round 2'
mail done worker_done term_api run:run_n 'done' '{"taskId":"task_api","dispatchId":"ctx_api","outcome":"succeeded"}'
sed -i.bak 's/"read":0/"read":1/' "$ORCA_STUB_DIR/inbox.jsonl"
out=$(p 2>&1); rc=$?
if [[ "$rc" -eq 0 && "$out" == *'outcome=succeeded'* && "$out" == *'left accepted'* ]] && \
  jq -e '. == ["accepted","review","done"]' "$SD/parts-seen.json" >/dev/null; then
  scripts="$P/skills/orca-team-dispatch-task/scripts"
  echo '{"phase":"merge_ready_sent","nonce":"n"}' > "$SD/roles/design/completion.json"
  accepted=$(node "$scripts/completion.ts" --role-dir "$SD/roles/design" --terminal term_w await)
  verdict=$(node "$scripts/await-mail.ts" --terminal term_w --parts-of "$SD" --subject 'review-verdict: round 2')
  [[ "$accepted" == accepted && "$verdict" == 'review-verdict: round 2' ]] \
    && ok "WT180 既読の完了を取り込み、親とレビュー役からの返事を残す" || fail "WT180 ($accepted / $verdict)"
else
  fail "WT180 ($out)"
fi
teardown

parts_setup; part "$SD" api running; part "$SD" db running
mail q1 question term_api run:run_n 'Question' '{"taskId":"task_api","dispatchId":"ctx_api"}'
mail q2 question term_db run:run_n 'Question' '{"taskId":"task_db","dispatchId":"ctx_db"}'
mail idle status run:run_n dispatch:ctx_api 'Re: Question' null q1 \
  'Your coordinator stopped without answering your question and has no worker running for it. Decide it yourself and say what you chose when you report. If an answer comes later, it still reaches you.'
mail takeover status run:run_n dispatch:ctx_api 'Re: Question' null q1 \
  'No one coordinates Run run_n now, so no one will read your question. Decide it yourself and say what you chose when you report.'
mail removed status run:run_n dispatch:ctx_db 'Re: Question' null q2 \
  'Your question was removed before your coordinator read it. Decide it yourself and say what you chose when you report.'
out=$(p 2>&1); rc=$?
mail a1 status run:run_n dispatch:ctx_api 'Re: Question' null q1
out2=$(p 2>&1); rc2=$?
[[ "$rc" -eq 6 && "$rc2" -eq 6 && "$out" == *'--id q1'* && "$out" == *'--id q2'* \
  && "$out2" != *'--id q1'* && "$out2" == *'--id q2'* && ! -f "$SD/.dispatch/api/questions.json" ]] \
  && ok "WT182 答えが届くまで全質問を表示" || fail "WT182 ($out / $out2)"
teardown

parts_setup; part "$SD" api stopping; mkdir "$ORCA_STUB_DIR/worker"
echo 'stop_unknown dispatched' > "$ORCA_STUB_DIR/worker/ctx_api"
out=$(p 2>&1); rc=$?
echo 'stop_unknown failed' > "$ORCA_STUB_DIR/worker/ctx_api"
out2=$(p 2 2>&1); rc2=$?
[[ "$rc" -eq 3 && "$out" == *'Orca does not say that its worker ended'* && "$rc2" -eq 5 \
  && "$out2" == *'outcome=failed'* ]] && jq -e '.confirmed_at|type=="number"' "$SD/.dispatch/api/roles/exec/stopped.json" >/dev/null \
  && ok "WT192 停止を確認するまで待つ" || fail "WT192 ($out / $out2)"
teardown


parts_setup; part "$SD" api running; part "$SD" ui merged
echo '{"status":"done"}' > "$SD/.dispatch/ui/roles/exec/status.json"
echo '{"status":"done"}' > "$SD/.dispatch/api/roles/exec/status.json"
mail late status term_ui run:run_n 'already sent'
mail done worker_done term_api run:run_n 'done' '{"taskId":"task_api","dispatchId":"ctx_api","outcome":"succeeded"}'
out=$(p 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *'outcome=succeeded'* && "$out" == *'already sent'* ]] \
  && ok "WT181 決着済み部分から届いた遅い知らせを処理" || fail "WT181 ($out)"
teardown

parts_setup; part "$SD" api running
echo '{"status":"done"}' > "$SD/.dispatch/api/roles/exec/status.json"
mail done worker_done term_api run:run_n 'done' '{"taskId":"task_api","dispatchId":"ctx_api","outcome":"succeeded"}'
mail bad gate_request term_api run:run_n 'unknown' '{"taskId":"task_api","dispatchId":"ctx_api"}'
out=$(p 2>&1); rc=$?
before=false; [[ ! -e "$SD/parts-seen.json" && ! -e "$SD/.dispatch/api/pending-batch.json" ]] && before=true
sed -i.bak '$d' "$ORCA_STUB_DIR/inbox.jsonl"
out2=$(p 2>&1); rc2=$?
[[ "$rc" -eq 1 && "$before" == true && "$rc2" -eq 0 ]] \
  && jq -e '. == ["done"]' "$SD/parts-seen.json" >/dev/null \
  && ok "WT183 扱えない行があれば既読の完了を次に拾う" || fail "WT183 ($out / $out2)"
teardown

setup; split_task "$SD" design; part "$SD" api running; part "$SD" ui merged
old "$SD/run.json" "$SD/roles/design/status.json" "$SD/.dispatch/"*/run.json "$SD/.dispatch/ui/roles/exec/status.json"
ORCA_STALL_AFTER_SECONDS=$STALL w >/dev/null 2>&1; fresh=$?
old "$SD/.dispatch/api/roles/exec/status.json"
out=$(ORCA_STALL_AFTER_SECONDS=$STALL w 2>&1); rc=$?
[[ "$fresh" -eq 3 && "$rc" -eq 8 && "$out" == *"stalled task=$(basename "$SD")/api status_dir=$SD/.dispatch/api"* \
  && "$out" != *"stalled task=$(basename "$SD")/ui"* ]] \
  && ok "WT184 部分の進捗で親の停滞を数え、未決着の部分を表示" || fail "WT184 ($fresh/$rc $out)"
printf '{"snoozed_at":%s}\n' "$(date +%s)" > "$SD/.dispatch/api/stall.json"
ORCA_STALL_AFTER_SECONDS=$STALL w >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 3 ]] && ok "WT185 部分の snooze は親にも効く" || fail "WT185 ($rc)"
teardown

wsetup; split_task "$SD" design
part "$SD" api running; part "$SD" ui succeeded; part "$SD" db failed
out=$(w 2>&1)
[[ "$out" == *'api (still open: exec)'* && "$out" == *'ui (succeeded, neither merged nor recorded as not used)'* \
  && "$out" == *'db (failed, neither merged nor recorded as not used)'* ]] \
  && ok "WT186 未決着または未統合の部分を名指しして差し戻す" || fail "WT186 ($out)"
teardown

wsetup; split_task "$SD" design; part "$SD" api stopping; part "$SD" db running; part "$SD" ui not_used
printf bad > "$SD/.dispatch/db/workers.json"
out=$(w 2>&1)
[[ "$out" == *'api (still open: exec)'* && "$out" == *'db (its record cannot be read)'* && "$out" != *'ui ('* ]] \
  && ok "WT187 停止未確認・記録破損の部分があれば差し戻す" || fail "WT187 ($out)"
teardown

setup; split_task "$SD" design; part "$SD" api running; part "$SD" ui not_used
er; msg failed; out=$(w 2>&1); rc=$?; slug=$(basename "$SD")
[[ "$rc" -eq 5 && "$out" == *"running_part task=$slug/api role=exec"* \
  && "$out" == *"not_used_part task=$slug/ui why="*'outcome=failed'* && "$out" == *"orca-stop.ts --status-dir $SD --role design"* ]] \
  && ok "WT188 決着したタスクに残る部分と使わない部分を表示" || fail "WT188 ($out)"
teardown

parts_setup; part "$SD" api running; part "$SD" ui running
ap="$SD/.dispatch/api"
jq 'del(.roles.exec.dispatch)' "$ap/workers.json" > "$ap/w"; mv "$ap/w" "$ap/workers.json"
out=$(p 2>&1); rc=$?
[[ "$rc" -eq 9 && "$out" == *'skipping the incomplete dispatch record for exec'* \
  && "$out" == *'unstarted_role task=api role=exec state=not_started'* ]] \
  && ! grep -c 'worker-show --dispatch ctx_api' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "WT189 task だけの役は起動を続けるよう知らせる" || fail "WT189 ($out)"
teardown

wsetup; split_task "$SD" design; split_without_mark "$SD"; part "$SD" api running
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && grep -c 'the parts are not finished' "$ORCA_STUB_DIR/argv.log" >/dev/null &&
  ! grep -c 'completion-accepted' "$ORCA_STUB_DIR/argv.log" >/dev/null \
  && ok "WT190 印が無くても孫タスクの決着までは受理しない" || fail "WT190 ($out)"
teardown

parts_setup; part "$SD" api running
mail q1 question term_api run:run_n 'Question' '{"taskId":"task_api","dispatchId":"ctx_api"}' '' 'what to build?'
sed -i.bak 's/"read":0/"read":1/' "$ORCA_STUB_DIR/inbox.jsonl"
jq -cn 'range(2;1202) | {id:("m"+tostring),sequence:.,type:"status",subject:"note",from_handle:"term_api",to_handle:"run:run_n",read:1}' \
  >> "$ORCA_STUB_DIR/inbox.jsonl"
jq -sc '[.[].id]' "$ORCA_STUB_DIR/inbox.jsonl" > "$SD/parts-seen.json"
out=$(p 2>&1); rc=$?
[[ "$rc" -eq 6 && "$out" == *'what to build?'* ]] \
  && grep -c -- 'inbox --run run_n --limit 1000 ' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && grep -c -- 'inbox --run run_n --limit 10000 ' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "WT191 上限より古い既読の質問を残す" || fail "WT191 ($out)"
echo 10000 > "$ORCA_STUB_DIR/inbox-limit.fail"
before=$(cat "$SD/parts-seen.json")
out=$(p 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *'cannot read the whole mailbox'* && "$before" == "$(cat "$SD/parts-seen.json")" ]] \
  && ok "WT191 全件を読めなければ処理を進めない" || fail "WT191 ($out)"
teardown

parts_setup; part "$SD" api running
jq -cn 'range(1;121) | {id:("m"+tostring),sequence:.,type:"status",subject:"note",from_handle:"term_api",to_handle:"run:run_n",read:0}' \
  > "$ORCA_STUB_DIR/inbox.jsonl"
out=$(p 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && jq -e 'length==120' "$SD/parts-seen.json" >/dev/null \
  && [[ "$(grep -c -- 'check --terminal term_w --run run_n --json' "$ORCA_STUB_DIR/calls.log")" -ge 4 ]] \
  && ok "WT193 未読を空にしてから待つ" || fail "WT193 (rc=$rc)"
teardown


setup; out=$(ORCA_TERMINAL_HANDLE=term_w node "$P/bin/orca-wait.ts" --parts-of "$SD" --max-waits 1 --timeout-ms 1 2>&1); rc=$?
[[ "$rc" -eq 2 && "$out" == *'is not being built in parts'* ]] \
  && ok "WT179 分けていないタスクは拒否" || fail "WT179 ($out)"
teardown

parts_setup
out=$(p 2>&1); rc=$?
[[ "$rc" -eq 2 && "$out" == *'has been started'* ]] && ok "WT179 部分が起きるまで何も待たない" || fail "WT179 ($out)"
part "$SD" api running
bin="$P/bin/orca-wait.ts"
out=$(ORCA_TERMINAL_HANDLE=term_w node "$bin" --parts-of "$SD" --status-dir "$SD" --max-waits 1 --timeout-ms 1 2>&1); rc=$?
out2=$(ORCA_TERMINAL_HANDLE=term_p node "$bin" --parts-of "$SD" --max-waits 1 --timeout-ms 1 2>&1); rc2=$?
[[ "$rc" -eq 2 && "$out" == *'cannot be combined'* && "$rc2" -eq 2 && "$out2" == *'coordinates the parts'* && ! -f "$ORCA_STUB_DIR/calls.log" ]] \
  && ok "WT179 引数の混在と別のまとめ役を拒否" || fail "WT179 ($out / $out2)"
jq '.roles.design.terminal="term_new"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
touch "$ORCA_STUB_DIR/orchestration_run-use.fail"
out=$(ORCA_TERMINAL_HANDLE=term_new node "$bin" --parts-of "$SD" --max-waits 1 --timeout-ms 1 2>&1); rc=$?
rm "$ORCA_STUB_DIR/orchestration_run-use.fail"
out2=$(ORCA_TERMINAL_HANDLE=term_new node "$bin" --parts-of "$SD" --max-waits 1 --timeout-ms 1 2>&1); rc2=$?
[[ "$rc" -eq 4 && "$out" == *'cannot hold the Run'* && "$rc2" -eq 3 \
  && "$(jq -r '.parent_handle' "$SD/.dispatch/api/run.json")" == term_new ]] \
  && ok "WT179 Run を引き継げるまで待機を始めない" || fail "WT179 ($out / $out2)"
teardown

parts_setup; part "$SD" api running
export PARTS_FIXTURE="$P/test/lib/parts-fixture.sh" PARTS_STATUS_DIR="$SD"
rm "$ORCA_STUB_DIR/orchestration_check.hook"
cat > "$ORCA_STUB_DIR/orchestration_check.hook" <<'HOOK'
#!/usr/bin/env bash
source "$PARTS_FIXTURE"
if [[ " $* " == *' --wait '* && ! -e "$PARTS_STATUS_DIR/.dispatch/web" ]]; then
  for slug in api web; do
    [[ "$slug" == api ]] || part "$PARTS_STATUS_DIR" "$slug" running
    echo '{"status":"done"}' > "$PARTS_STATUS_DIR/.dispatch/$slug/roles/exec/status.json"
    mail "done_$slug" worker_done "term_$slug" run:run_n done \
      "{\"taskId\":\"task_$slug\",\"dispatchId\":\"ctx_$slug\",\"outcome\":\"succeeded\"}"
  done
fi
bash "$PARTS_FIXTURE" "$@"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
out=$(p 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *'outcome=succeeded'* ]] \
  && jq -e 'index("done_web") != null' "$SD/parts-seen.json" >/dev/null \
  && ok "WT181 待機中に増えた部分の完了も受け取る" || fail "WT181 ($out)"
unset PARTS_FIXTURE PARTS_STATUS_DIR
teardown

wsetup; split_task "$SD" design; part "$SD" api merged; part "$SD" ui not_used
out=$(w 2>&1)
[[ "$out" == *'accepted design'* ]] && ok "WT186 取り込みと不採用をすべて記録したら受理" || fail "WT186 ($out)"
teardown

wsetup; split_task "$SD" design; part "$SD" api not_started; ap="$SD/.dispatch/api"
jq '.roles.exec_review={task:"task_r",dispatch:"ctx_r",terminal:"term_r"}' "$ap/workers.json" > "$ap/w"
mv "$ap/w" "$ap/workers.json"
mkdir "$ap/roles/exec_review"; echo '{"confirmed_at":1}' > "$ap/roles/exec_review/stopped.json"
out=$(w 2>&1)
[[ "$out" == *'api (not_started, neither merged nor recorded as not used)'* ]] \
  && ok "WT187 reviewer だけ起きた部分も処置を求める" || fail "WT187 ($out)"
teardown

parts_setup; part "$SD" api stopping; touch "$ORCA_STUB_DIR/orchestration_worker-show.fail"
out=$(p 2>&1); rc=$?
[[ "$rc" -eq 4 ]] && ok "WT192 停止の照会に失敗したら再確認が必要" || fail "WT192 ($out)"
teardown

# WT215c: 止めている途中の役の照会が失敗しても、手動の遠くの役でマシンが切れているなら待ち続ける
for reach in false true; do
  parts_setup; part "$SD" api stopping; touch "$ORCA_STUB_DIR/orchestration_worker-show.fail"; reachable "$reach"
  ap="$SD/.dispatch/api"
  jq '.transport="mail" | .origin="manual" | .machine="Mac 2" | .roles.exec.environment="env-1"' "$ap/workers.json" > "$ap/w"; mv "$ap/w" "$ap/workers.json"
  out=$(p 2 2>&1); rc=$?
  [[ "$reach" == false && "$rc" -eq 3 && "$(away_lines "$out")" -eq 1 || "$reach" == true && "$rc" -eq 4 && "$(away_lines "$out")" -eq 0 ]] \
    && ok "WT215c reachable=$reach" || fail "WT215c $reach $rc ($out)"
  teardown
done

for mode in ended unreadable; do
  wsetup; split_task "$SD" design
  case "$mode" in
    ended) echo '{"ok":true,"result":{"worker":{"state":"stopped"},"dispatch":{"status":"failed"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show";;
    unreadable) echo 1 > "$ORCA_STUB_DIR/orchestration_worker-show.rc";;
  esac
  out=$(w 2>&1); rc=$?
  [[ "$rc" -eq 4 ]] && ! grep -c '^orchestration send' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok "WT194 $mode の worker に受理を送らない" || fail "WT194 $mode ($out)"
  teardown
done


parts_setup; part "$SD" api running
mail note status term_api run:run_n working
chmod 500 "$SD"
out=$(p 2>&1); rc=$?
chmod 700 "$SD"
[[ "$rc" -eq 4 && "$out" == *'could not write parts-seen.json'* && ! -e "$SD/parts-seen.json" ]] \
  && ok "WT183 処理済み ID を記録できなければ再実行に回す" || fail "WT183 ($out)"
teardown

parts_setup; part "$SD" api running
mail note status term_api run:run_n working
touch "$ORCA_STUB_DIR/check.repeat"
out=$(p 2>&1); rc=$?
[[ "$rc" -eq 4 && "$out" == *'same or missing message id'* && ! -e "$SD/parts-seen.json" ]] \
  && ok "WT193 同じ未読 ID が続けば失敗を返す" || fail "WT193 ($out)"
teardown

set_weight() {
  jq --arg weight "$2" '.weight=$weight' "$1/workers.json" > "$1/w"
  mv "$1/w" "$1/workers.json"
}

wsetup; planner_only; set_weight "$SD" configured
printf '# Plan\n\n## Parts\n' > "$SD/plan.md"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 3 ]] && grep -c 'completion-accepted:' "$ORCA_STUB_DIR/argv.log" >/dev/null \
  && ok 'WT195 見出しにかかわらず計画を受理する' || fail "WT195 ($out)"
teardown

setup; design_stage "$SD" d r; set_weight "$SD" design-only; stage_msgs d r
printf '# Plan\n' > "$SD/plan.md"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *"planned_task task=$(basename "$SD") plan=$SD/plan.md"* &&
  "$out" == *'outcome=succeeded'* && "$out" != *unstarted_role* ]] \
  && ok "WT199 設計だけで正常終了する" || fail "WT199 ($out)"
teardown

setup2; design_stage "$SD" a ar; set_weight "$SD" configured
design_stage "$SD2" b br; set_weight "$SD2" design-only; stage_msgs a ar b br
out=$(w2 2>&1); rc=$?
[[ "$rc" -eq 9 && "$out" == *"unstarted_role task=$(basename "$SD") role=exec"* &&
  "$out" == *"planned_task task=$(basename "$SD2") plan=$SD2/plan.md"* &&
  "$out" != *"unstarted_role task=$(basename "$SD2")"* && "$out" != *"planned_task task=$(basename "$SD")"* ]] \
  && ok "WT200 設計だけの行と実装待ちの行を一緒に表示する" || fail "WT200 ($out)"
teardown2

for ended in failed stopped; do
  setup; planner_only; set_weight "$SD" design-only
  if [[ "$ended" == failed ]]; then
    er; msg failed
  else
    stop_role design
    echo '{"ok":true,"result":{"worker":{"state":"stopped"}}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
  fi
  out=$(w 2>&1); rc=$?
  [[ "$rc" -eq 5 && "$out" != *planned_task* ]] && ok "WT201 設計役の $ended は失敗" || fail "WT201 $ended ($out)"
  teardown
done

for state in worktree overwritten task running done; do
  setup; design_stage "$SD" d r; set_weight "$SD" design-only
  echo '["worker_done|task_d|ctx_d|succeeded","worker_done|task_r|ctx_r|succeeded"]' > "$SD/received.json"
  echo '{}' > "$SD/building.json"
  exec_record='{"agent":"codex"}'
  case "$state" in
    worktree) exec_record='{"agent":"codex","worktree_id":"wt_e"}' ;;
    task) exec_record='{"agent":"codex","worktree_id":"wt_e","task":"task_e"}' ;;
    running|done) exec_record='{"agent":"codex","worktree_id":"wt_e","task":"task_e","dispatch":"ctx_e","terminal":"term_e"}' ;;
  esac
  jq --argjson exec "$exec_record" '.roles.exec=$exec' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
  if [[ "$state" == done || "$state" == running ]]; then
    mkdir -p "$SD/roles/exec"; echo '{"status":"executing"}' > "$SD/roles/exec/status.json"
    if [[ "$state" == done ]]; then echo '{"status":"done"}' > "$SD/roles/exec/status.json"; stage_msgs e; fi
  fi
  out=$(w 2>&1); rc=$?
  case "$state" in
    worktree|overwritten) expected=9; phrase="unstarted_role task=$(basename "$SD") role=exec" ;;
    task) expected=2; phrase='the dispatch identity is incomplete' ;;
    running) expected=3; phrase='' ;;
    done) expected=0; phrase='outcome=succeeded' ;;
  esac
  [[ "$rc" -eq "$expected" && "$out" == *"$phrase"* && "$out" != *planned_task* ]] \
    && ok "WT203 起動の段階に応じて待つ $state" || fail "WT203 $state ($rc $out)"
  teardown
done

for previous in undecided not-used; do
  setup2; design_stage "$SD2" d r; set_weight "$SD2" design-only
  echo '["worker_done|task_d|ctx_d|succeeded","worker_done|task_r|ctx_r|succeeded"]' > "$SD2/received.json"
  [[ "$previous" != not-used ]] || echo '{"merged":false,"not_used":"too big"}' > "$SD2/integration-result.json"
  export BUILD_WAIT_DIR="$SD2" BUILD_WAIT_ACTIVE="$SD"
  cat > "$ORCA_STUB_DIR/orchestration_check.hook" <<'HOOK'
#!/usr/bin/env bash
[[ " $* " == *' --wait '* ]] || exit 0
n=$(cat "$ORCA_STUB_DIR/round" 2>/dev/null || echo 0)
n=$((n+1)); echo "$n" > "$ORCA_STUB_DIR/round"
case "$n" in
  1)
    echo '{}' > "$BUILD_WAIT_DIR/building.json"
    edit='.roles.exec={agent:"codex",worktree_id:"wt_e"}'
    ;;
  2) edit='.roles.exec.task="task_e"' ;;
  3) edit='.roles.exec += {dispatch:"ctx_e",terminal:"term_e"}' ;;
  4|5)
    task=task_e; dispatch=ctx_e; dir="$BUILD_WAIT_DIR"; role=exec
    if [[ "$n" -eq 5 ]]; then task=task_x; dispatch=ctx_x; dir="$BUILD_WAIT_ACTIVE"; role=design; fi
    mkdir -p "$dir/roles/$role"
    echo '{"status":"done"}' > "$dir/roles/$role/status.json"
    jq -nc --arg n "$n" --arg task "$task" --arg dispatch "$dispatch"       '{ok:true,result:{runId:"run_x",deliveryId:("d"+$n),count:1,messages:[
        {id:("m"+$n),type:"worker_done",payload:{taskId:$task,dispatchId:$dispatch,outcome:"succeeded"}}]}}'       > "$ORCA_STUB_DIR/orchestration_check"
    exit 0 ;;
  *) exit 0 ;;
esac
jq -c "$edit" "$BUILD_WAIT_DIR/workers.json" > "$BUILD_WAIT_DIR/w"
mv "$BUILD_WAIT_DIR/w" "$BUILD_WAIT_DIR/workers.json"
HOOK
  chmod +x "$ORCA_STUB_DIR/orchestration_check.hook"
  out=$(w2 7 2>&1); rc=$?
  [[ "$rc" -eq 0 && "$out" == *'a dispatch was added after this wait started'* && "$out" != *planned_task* ]] \
    && ok "WT203b 待機中に起動した実装を拾う $previous" || fail "WT203b $previous ($rc $out)"
  unset BUILD_WAIT_DIR BUILD_WAIT_ACTIVE
  teardown2
done

setup; design_stage "$SD" d r; set_weight "$SD" design-only
printf '# Plan\n' > "$SD/plan.md"
echo '["worker_done|task_d|ctx_d|succeeded","worker_done|task_r|ctx_r|succeeded"]' > "$SD/received.json"
jq '.roles.design.terminal=""' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
export STARTING_DURING_FINISH="$SD"
cat > "$ORCA_STUB_DIR/orchestration_worker-show.hook" <<'HOOK'
#!/usr/bin/env bash
echo '{}' > "$STARTING_DURING_FINISH/building.json"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_worker-show.hook"
out=$(w 2>&1); rc=$?
[[ "$rc" -eq 9 && "$out" == *"unstarted_role task=$(basename "$SD") role=exec"* &&
  "$out" != *planned_task* ]] \
  && ok "WT203c 端末の照合中に実装が始まれば終了コードを更新する" || fail "WT203c ($rc $out)"
unset STARTING_DURING_FINISH
teardown

for building in none new old; do
  setup2; design_stage "$SD2" d r; set_weight "$SD2" design-only
  echo '["worker_done|task_d|ctx_d|succeeded","worker_done|task_r|ctx_r|succeeded"]' > "$SD2/received.json"
  old "$SD2/run.json" "$SD2"/roles/*/status.json "$SD2/received.json"
  [[ "$building" != none ]] || old "$SD/run.json" "$SD/roles/design/status.json"
  [[ "$building" == none ]] || echo '{}' > "$SD2/building.json"
  [[ "$building" != old ]] || old "$SD2/building.json"
  out=$(ORCA_STALL_AFTER_SECONDS=$STALL w2 2 2>&1); rc=$?
  b=$(basename "$SD2")
  case "$building" in
    none) [[ "$rc" -eq 8 && "$out" != *"task=$b"* ]] ;;
    new) [[ "$rc" -eq 3 && "$out" != *"task=$b"* ]] ;;
    old) [[ "$rc" -eq 8 && "$out" == *"unstarted_role task=$b role=exec"* ]] ;;
  esac
  [[ $? -eq 0 ]] && ok "WT204 停滞判定 building=$building" || fail "WT204 $building ($rc $out)"
  teardown2
done

for row in 'on planned exec planned' 'on waiting_code_review exec planned' 'on review_only exec not_started' \
  'on waiting_review exec not_started' 'off review_only design not_started'; do
  read -r phase state role want <<< "$row"
  parts_setup; divided_task "$SD" on "$phase"; full_part "$SD" api "$state"; part "$SD" ui running
  out=$(p 2>&1); rc=$?
  [[ "$rc" -eq 9 && "$out" == *"unstarted_role task=api role=$role state=$want"* && "$out" != *'outcome=unknown'* \
    && "$out" != *'task=task_ui '* ]] \
    && ok "WT206 ほかが動いていても $role の $want を知らせる" || fail "WT206 $row ($out)"
  teardown
done
parts_setup; divided_task "$SD"; full_part "$SD" ui merged; full_part "$SD" api planned
echo '{"not_used":"out of scope"}' > "$SD/.dispatch/api/integration-result.json"
out=$(p 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" != *unstarted_role* ]] && ok "WT207 使わない孫タスクの実装を求めない" || fail "WT207 ($out)"
teardown

for state in design_failed designing; do
  parts_setup; divided_task "$SD"; full_part "$SD" api "$state"
  want=3; [[ "$state" != design_failed ]] || want=5
  out=$(p 2>&1); rc=$?
  [[ "$rc" -eq "$want" && "$out" != *unstarted_role* ]] \
    && ok "WT208 $state の設計は実装の準備ができていない" || fail "WT208 $state ($out)"
  teardown
done

for mode in none merged legacy; do
  wsetup; divided_task "$SD"
  full_part "$SD" api planned
  echo '{"not_used":"out of scope"}' > "$SD/.dispatch/api/integration-result.json"
  case "$mode" in
    merged) full_part "$SD" ui merged;;
    legacy) jq 'del(.weight)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json";;
  esac
  out=$(w 2>&1)
  if [[ "$mode" == none ]]; then
    grep -c 'no part has been merged' "$ORCA_STUB_DIR/argv.log" >/dev/null \
      && ! grep -c 'completion-accepted' "$ORCA_STUB_DIR/argv.log" >/dev/null \
      && ok 'WT209 取り込みが 0 件なら差し戻す' || fail "WT209 ($out)"
  else
    grep -c 'completion-accepted' "$ORCA_STUB_DIR/argv.log" >/dev/null \
      && ok "WT209 $mode は受理する" || fail "WT209 $mode ($out)"
  fi
  teardown
done

parts_setup; divided_task "$SD"; full_part "$SD" api designing
mail q210 question term_api_design run:run_n 'Question' '{"taskId":"task_api_design","dispatchId":"ctx_api_design"}' '' 'what to build?'
out=$(p 2>&1); rc=$?
[[ "$rc" -eq 6 && "$out" == *'division.md'* && "$out" == *'ask the user first'* ]] \
  && ok 'WT210 孫タスクの質問を進行役が受ける' || fail "WT210 ($out)"
teardown

echo "---"; echo "failures: $fails"; exit "$fails"
