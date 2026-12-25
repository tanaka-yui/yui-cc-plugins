#!/usr/bin/env bash
# 続けて頼む light（light_mode=rounds）。1 回分の報告 → 取り込み → 次の依頼 → 終わり。
# ★ **報告を失わない・二重に扱わない・同じ依頼を 2 回送らない**ことと、**1 回分の取り込みをタスクの完了と言わない**こと。
set -uo pipefail
P="$(cd "$(dirname "$0")/.." && pwd)"
fails=0; ok() { echo "PASS: $1"; }; fail() { echo "FAIL: $1"; fails=$((fails+1)); }
# shellcheck source=lib/remote-fixture.sh
source "$P/test/lib/remote-fixture.sh"
N1=1111111111111111; N2=2222222222222222; N3=3333333333333333
G=(git -c user.email=t@e -c user.name=t)
setup() {
  ORCA_STUB_DIR=$(mktemp -d); export ORCA_STUB_DIR ORCA_BIN="$P/test/lib/orca-stub.sh"
  : > "$ORCA_STUB_DIR/calls.log"
  R=$(mktemp -d); git -C "$R" init -q -b main .; echo seed > "$R/file"; git -C "$R" add -A
  "${G[@]}" -C "$R" commit -qm seed; echo .dispatch/ >> "$R/.git/info/exclude"
  WT=$(mktemp -d)/wt; git -C "$R" worktree add -q -b orca/s "$WT"
  SD="$R/.dispatch/s"; mkdir -p "$SD/roles/design"
  jq -nc --arg r "$R" '{run_id:"run_x",parent_handle:"term_p",repo_root:$r}' > "$SD/run.json"
  jq -nc --arg w "$WT" '{run_id:"run_x",weight:"light",light_mode:"rounds",integration:"merge",integration_branch:"main",
    integration_role:"design",roles:{design:{terminal:"term_w",task:"task_x",dispatch:"ctx_x",retained:false,
    worktree_id:"wt_1",worktree_path:$w,branch:"orca/s",worktree_created_by_this_run:true}}}' > "$SD/workers.json"
  echo '{"status":"executing"}' > "$SD/roles/design/status.json"; echo did > "$SD/roles/design/result.md"
  batch; live
  echo '{"ok":true,"result":{"message":{"id":"msg_s"}}}' > "$ORCA_STUB_DIR/orchestration_send"
  echo '{"ok":true,"result":{"messages":[]}}' > "$ORCA_STUB_DIR/orchestration_inbox"
  echo '{"ok":true,"result":{"workers":[]}}' > "$ORCA_STUB_DIR/orchestration_worker-list"
  echo 'make it blue' > "$ORCA_STUB_DIR/request"
}
teardown() { git -C "$R" worktree remove --force "$WT" >/dev/null 2>&1; rm -rf "$ORCA_STUB_DIR" "$R" "$(dirname "$WT")"; unset ORCA_BIN; }
live() { echo "{\"ok\":true,\"result\":{\"dispatch\":{\"status\":\"dispatched\"},\"worker\":{\"state\":\"${1:-active}\"}}}" > "$ORCA_STUB_DIR/orchestration_worker-show"; }
batch() { # message（JSON）の並び。無ければ空の受信箱
  jq -sc '{ok:true,result:{runId:"run_x",deliveryId:"d1",count:length,messages:.}}' <<<"$*" > "$ORCA_STUB_DIR/orchestration_check"
}
mail() { # <id> <type> <subject> <body> [dispatch] [task] [outcome]
  jq -nc --arg i "$1" --arg t "$2" --arg s "$3" --arg b "$4" --arg d "${5:-ctx_x}" --arg k "${6:-task_x}" --arg o "${7:-}" \
    '{id:$i,type:$t,subject:$s,body:$b,from_handle:"term_w",payload:({taskId:$k,dispatchId:$d}+(if $o=="" then {} else {outcome:$o} end)|tojson)}'
}
ready() { mail "${3:-m_$1}" status "round-ready: $1" "$2"; }
w() { node "$P/bin/orca-wait.ts" --status-dir "$SD" "${@:2}" --max-waits "$1" --timeout-ms 1; }
next() { node "$P/bin/orca-round.ts" next --status-dir "$SD" --request-file "$ORCA_STUB_DIR/request"; }
finish() { node "$P/bin/orca-round.ts" finish --status-dir "$SD"; }
m() { node "$P/bin/orca-merge.ts" --status-dir "$SD"; }
work() { echo "$1" > "$WT/$1"; git -C "$WT" add -A; "${G[@]}" -C "$WT" commit -qm "$1"; HEAD_=$(git -C "$WT" rev-parse HEAD); }
state() { jq -r .state "$SD/roles/design/round.json" 2>/dev/null; }
sends() { grep -c "orchestration send .*--subject $1" "$ORCA_STUB_DIR/calls.log"; }
in_main() { git -C "$R" cat-file -e "main:$1" 2>/dev/null; }
merged() { jq -r .merged "$SD/integration-result.json" 2>/dev/null; }
reported() { work "${1:-one}"; batch "$(ready "${2:-$N1}" "$HEAD_")"; w 1 >/dev/null 2>&1; }   # 報告まで済ませる
edit() { jq "$1" "$SD/workers.json" > "$SD/w" && mv "$SD/w" "$SD/workers.json"; }

# RD1: 使用法
setup; bad=""
for args in "" "more --status-dir $SD" "next --status-dir $SD" "next --request-file x" "finish --status-dir $SD --request-file x" "finish --bogus x" "finish --status-dir"; do
  # shellcheck disable=SC2086
  node "$P/bin/orca-round.ts" $args >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [$args]"
done
: > "$ORCA_STUB_DIR/request"; next >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [empty]"
head -c 120001 /dev/zero | tr '\0' a > "$ORCA_STUB_DIR/request"; next >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [large]"
[[ -z "$bad" ]] && ok 'RD1 使用法エラー' || fail "RD1$bad"; teardown

# RD2: 1 回分の報告で exit 10 に戻る。同じ batch を読み直しても、待機をやり直しても、二度は戻らない。決着とも数えない
setup; work one; batch "$(ready $N1 "$HEAD_")"
out=$(w 1 2>/dev/null); rc=$?
[[ "$rc" -eq 10 && "$out" == "round_ready task=s round=1 branch=orca/s head=$HEAD_ integration=merge status_dir=$SD result=$SD/roles/design/result.md" \
  && "$(state)" == reported && ! -e "$SD/received.json" && ! -e "$SD/pending-batch.json" ]] && ok 'RD2 報告で 10 に戻る' || fail "RD2 ($rc) $out"
out=$(w 2 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" != *round_ready* && "$out" == *'waits for the request after round 1'* && "$(jq .round "$SD/roles/design/round.json")" == 1 ]] \
  && ok 'RD2 同じ報告で二度戻らない' || fail "RD2 again ($rc) $out"
# 記録したあと、伝える前に落ちた待機は、次の待機が伝える
jq '.announced=false' "$SD/roles/design/round.json" > "$SD/r"; mv "$SD/r" "$SD/roles/design/round.json"; batch
out=$(w 1 2>/dev/null); rc=$?
[[ "$rc" -eq 10 && "$out" == *'round=1 '* ]] && ok 'RD2 伝え損ねた報告は次の待機が伝える' || fail "RD2 lost ($rc) $out"
teardown

# RD3: 次を待つ担当は停滞と数えない。依頼を送ったあとは数える（止まった担当を見失わない）
setup; reported; old() { find "$SD" -type f -exec touch -t 202001010000 {} +; }
export ORCA_STALL_AFTER_SECONDS=60; batch
GIT_COMMITTER_DATE='2020-01-01T00:00:00' "${G[@]}" -C "$WT" commit -q --amend --no-edit; old; w 1 >/dev/null 2>&1; a=$?
next >/dev/null 2>&1; w 1 >/dev/null 2>&1; b=$?; old; w 1 >/dev/null 2>&1; c=$?; unset ORCA_STALL_AFTER_SECONDS
[[ "$a/$b/$c" == 3/3/8 ]] && ok 'RD3 次の依頼を待つ担当は停滞ではない' || fail "RD3 ($a/$b/$c)"; teardown

# RD4: 使えない報告は理由を付けて 1 回だけ差し戻し、親には戻らない
for how in head result nonce; do
  setup; work one; nonce=$N1; body=$HEAD_
  case "$how" in
    head) body=$(git -C "$R" rev-parse main); want='not at the reported' ;;
    result) : > "$SD/roles/design/result.md"; want='result.md is missing or empty' ;;
    nonce) nonce=short; want='must be 16 to 64 hex characters' ;;
  esac
  batch "$(ready "$nonce" "$body")"; out=$(w 2 2>&1); rc=$?
  [[ "$rc" -eq 3 && "$out" == *"$want"* && "$(sends round-remediation)" == 1 ]] && grep -c "send --to dispatch:ctx_x .*round-remediation:.* $nonce" "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok "RD4 $how を差し戻す" || fail "RD4 $how ($rc) $out"
  # 直した報告は新しい nonce で来る
  echo did > "$SD/roles/design/result.md"; batch "$(ready $N2 "$HEAD_")"; w 1 >/dev/null 2>&1; rc=$?
  [[ "$rc" -eq 10 && "$(jq .round "$SD/roles/design/round.json")" == 1 ]] && ok "RD4 $how を直した報告" || fail "RD4 $how fixed ($rc)"
  teardown
done
# 差し戻しを送れなければ ack せず、batch を残す
setup; batch "$(ready $N1 nothing)"; echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"; w 1 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 4 && -f "$SD/pending-batch.json" && ! -e "$SD/roles/design/round.json" ]] && ok 'RD4 送れない差し戻しは batch を残す' || fail "RD4 send ($rc)"; teardown

# RD5: 次の依頼は、報告の nonce を付けて同じ dispatch へ 1 回だけ送る
setup; next >/dev/null 2>&1; early=$?; early_sends=$(sends .)
reported; out=$(next 2>/dev/null); rc=$?
[[ "$early/$early_sends" == 1/0 && "$rc" -eq 0 && "$out" == 'next-request round=1 message=msg_s' && "$(state)" == requested && -f "$SD/human.json" ]] \
  && grep -c "send --to dispatch:ctx_x --type status --subject next-request:.* $N1 --body .*make.*blue.* --from term_p" "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && grep -c 'terminal send --terminal term_w' "$ORCA_STUB_DIR/calls.log" >/dev/null && ok 'RD5 次の依頼を送って起こす' || fail "RD5 ($early/$early_sends/$rc) $out"
next >/dev/null 2>&1; a=$?; finish >/dev/null 2>&1; b=$?
[[ "$a/$b/$(sends next-request)/$(sends finish-request)" == 1/1/1/0 ]] && ok 'RD5 働いている担当へ重ねて送らない' || fail "RD5 twice ($a/$b)"
work two; batch "$(ready $N2 "$HEAD_")"; out=$(w 1 2>/dev/null); rc=$?
[[ "$rc" -eq 10 && "$out" == *'round=2 '*"head=$HEAD_"* ]] && ok 'RD5 2 回目の報告' || fail "RD5 second ($rc) $out"
teardown

# RD6: 送れたか分からないときは、担当のメールボックスを見てから決める
setup; reported; echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"; next >/dev/null 2>&1; a=$?; s=$(state)
rm "$ORCA_STUB_DIR/orchestration_send.rc"; echo 1 > "$ORCA_STUB_DIR/orchestration_inbox.rc"; next >/dev/null 2>&1; b=$?; n=$(sends next-request)
rm "$ORCA_STUB_DIR/orchestration_inbox.rc"; next >/dev/null 2>&1; c=$?
[[ "$a/$s/$b/$n/$c/$(state)/$(sends next-request)" == 1/sending/1/1/0/requested/2 ]] && ok 'RD6 届いていないと読めたら送り直す' || fail "RD6 ($a/$s/$b/$n/$c/$(state))"
teardown
setup; reported; echo 1 > "$ORCA_STUB_DIR/orchestration_send.rc"; next >/dev/null 2>&1; rm "$ORCA_STUB_DIR/orchestration_send.rc"
jq -nc --arg s "next-request: $N1" '{ok:true,result:{messages:[{id:"i",subject:$s}]}}' > "$ORCA_STUB_DIR/orchestration_inbox"
out=$(next 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'was delivered; it was not sent again'* && "$(state)" == requested && "$(sends next-request)" == 1 ]] && ok 'RD6 届いていれば送り直さない' || fail "RD6 found ($rc) $out"
teardown

# RD7: 終わった・止めた・切れている担当へは送らない（終わった dispatch へ送ると Orca が別の worker を起こす）
for how in ended stopped away unreadable replaced once; do
  setup; reported
  case "$how" in
    ended) live succeeded ;;
    stopped) echo '{"confirmed_at":1}' > "$SD/roles/design/stopped.json" ;;
    away) echo '{"ok":true,"result":{"worker":{"state":"ready"},"server":{"reachable":false}}}' > "$ORCA_STUB_DIR/orchestration_worker-show" ;;
    unreadable) echo 1 > "$ORCA_STUB_DIR/orchestration_worker-show.rc" ;;
    replaced) edit '.roles.design.dispatch="ctx_y"' ;;
    once) edit 'del(.light_mode)' ;;
  esac
  next >/dev/null 2>&1; a=$?; finish >/dev/null 2>&1; b=$?
  [[ "$a/$b/$(sends next-request)/$(sends finish-request)" == 1/1/0/0 ]] && ok "RD7 $how の担当へ送らない" || fail "RD7 $how ($a/$b)"; teardown
done

# RD8: 終わりを伝える前の完了の申告は差し戻し、伝えたあとは今までどおり受理して決着する
setup; reported; batch "$(mail o1 merge_ready "merge_ready: aa" '')"; out=$(w 1 2>&1)
[[ "$out" == *'has not said that this task is finished'* && "$(sends completion-remediation)" -ge 1 && "$(sends completion-accepted)" == 0 ]] && ok 'RD8 終わりの前の申告を差し戻す' || fail "RD8 $out"
batch; out=$(finish 2>/dev/null); rc=$?; finish >/dev/null 2>&1; again=$?
[[ "$rc/$again/$(state)/$(sends finish-request)" == 0/0/finishing/1 && "$out" == 'finish-request round=1 message=msg_s' ]] && ok 'RD8 終わりは 1 回だけ伝える' || fail "RD8 finish ($rc/$again) $out"
batch "$(mail o2 merge_ready "merge_ready: bb" '')"; w 1 >/dev/null 2>&1; accepted=$(sends completion-accepted); [[ "$accepted" -ge 1 ]] && accepted=1
echo '{"status":"done"}' > "$SD/roles/design/status.json"; batch "$(mail o3 worker_done done '' ctx_x task_x succeeded)"; w 1 >/dev/null 2>&1; rc=$?
[[ "$accepted/$rc" == 1/0 ]] && ok 'RD8 終わりのあとは受理して 0 で終わる' || fail "RD8 done ($accepted/$rc)"
m >/dev/null 2>&1; [[ "$(merged)" == true ]] && in_main one && ok 'RD8 終わったタスクは完了として取り込む' || fail "RD8 merge ($(merged))"
teardown

# RD9: 同じ batch のほかのタスクの申告にも答え、ほかのタスクだけの決着では終わらない
setup; SD2="$R/.dispatch/b"; mkdir -p "$SD2/roles/design"; cp "$SD/run.json" "$SD2/run.json"; echo did > "$SD2/roles/design/result.md"
echo '{"integration_role":"design","roles":{"design":{"terminal":"term_b","task":"task_b","dispatch":"ctx_b","retained":false}}}' > "$SD2/workers.json"
work one; batch "$(ready $N1 "$HEAD_") $(mail o1 merge_ready 'merge_ready: cc' '' ctx_b task_b)"; w 1 --status-dir "$SD2" >/dev/null 2>&1; a=$?
echo '{"status":"done"}' > "$SD2/roles/design/status.json"; batch "$(mail o2 worker_done done '' ctx_b task_b succeeded)"; w 1 --status-dir "$SD2" >/dev/null 2>&1; b=$?
[[ "$a/$b/$(sends completion-accepted)" == 10/3/1 && -f "$SD2/received.json" ]] && ok 'RD9 ほかのタスクの待機を壊さない' || fail "RD9 ($a/$b)"
# 1 回で終わる light と、ほかの重さの round-ready は、今までどおり知らせとして読み流す
edit 'del(.light_mode)'; rm "$SD/roles/design/round.json"; batch "$(ready $N1 "$HEAD_")"; out=$(w 1 2>&1); rc=$?
[[ "$rc" -eq 3 && "$out" == *'sent a status note'* && ! -e "$SD/roles/design/round.json" ]] && ok 'RD9 once の動きは変わらない' || fail "RD9 once ($rc) $out"
teardown

# RD10: 1 回分ごとの取り込み。何度打っても同じで、報告していない commit は入れず、完了とは記録しない
setup; reported one; first=$HEAD_; work later
m >/dev/null 2>&1; a=$?; at=$(git -C "$R" rev-parse main); m >/dev/null 2>&1; b=$?
[[ "$a/$b/$(merged)" == 0/0/false && "$at" == "$(git -C "$R" rev-parse main)" && "$(jq -r .head "$SD/integration-result.json")" == "$first" ]] && in_main one && ! in_main later \
  && ok 'RD10 報告された所まで取り込む' || fail "RD10 ($a/$b/$(merged))"
plan=$(node "$P/bin/orca-cleanup.ts" plan --status-dir "$SD" 2>&1)
[[ "$plan" == *'still takes requests'* && "$plan" != *'offer '* ]] && ok 'RD10 受け付け中のタスクは片付けに出さない' || fail "RD10 plan $plan"
next >/dev/null 2>&1; reported two $N2; m >/dev/null 2>&1; a=$?
[[ "$a/$(merged)" == 0/false ]] && in_main two && in_main later && ok 'RD10 2 回目も取り込む' || fail "RD10 second ($a)"
# 衝突は何も変えずに戻す
echo mine > "$R/three"; git -C "$R" add -A; "${G[@]}" -C "$R" commit -qm mine; at=$(git -C "$R" rev-parse main)
reported three $N3; out=$(m 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'merge conflict with round 3'* && "$at" == "$(git -C "$R" rev-parse main)" && -z "$(git -C "$R" status --porcelain)" ]] && ok 'RD10 衝突では何も変えない' || fail "RD10 conflict ($rc) $out"
teardown

# RD11: 担当を止めたら、最後の報告のあとに commit が無いときだけ、タスクの成果の全部として記録する
for how in same more unconfirmed; do
  setup; reported; [[ "$how" != more ]] || work later; echo '{"confirmed_at":1}' > "$SD/roles/design/stopped.json"
  [[ "$how" == unconfirmed ]] || live stopped; m >/dev/null 2>&1; rc=$?
  want=true; [[ "$how" == same ]] || want=false
  [[ "$rc/$(merged)" == "0/$want" ]] && in_main one && ok "RD11 止めた担当（${how}）" || fail "RD11 $how ($rc/$(merged))"; teardown
done

# RD12: 別のパソコンの担当。報告は封筒で届き、origin と一致したときだけ使う。親は fetch した commit を直接 merge する
remote_setup() {
  setup; remote_origin "$R"; edit '.transport="mail" | .origin="manual" | .machine="Mac 2" | .roles.design.environment="env-1"'
  rm -f "$SD/roles/design/result.md"; echo '{"ok":true,"result":{"runtime":{"reachable":true}}}' > "$ORCA_STUB_DIR/status"
}
push() { git -C "$WT" push -q origin HEAD:refs/heads/orca/s; }
envelope() { jq -nc --arg n "$1" --arg h "$2" --arg b "${3:-orca/s}" '{version:1,nonce:$n,branch:$b,head:$h,files:{"result.md":"remote result"}}'; }
remote_ready() { batch "$(ready "$1" "$(envelope "$1" "$HEAD_")")"; }
remote_teardown_() { remote_teardown; teardown; }
remote_setup; work one; remote_ready $N1; out=$(w 1 2>&1); a=$?
[[ "$a" -eq 3 && "$out" == *'is not pushed to origin at'* ]] && ok 'RD12 push していない報告を差し戻す' || fail "RD12 ($a) $out"
push; remote_ready $N2; w 1 >/dev/null 2>&1; a=$?
[[ "$a" -eq 10 && "$(cat "$SD/roles/design/result.md")" == 'remote result' ]] && ok 'RD12 封筒の報告' || fail "RD12 envelope ($a)"
# 手元の同じ名前のブランチは人のものかもしれない。読まず、動かさない
git -C "$R" worktree remove --force "$WT"; git -C "$R" branch -qf orca/s main; mine=$(git -C "$R" rev-parse orca/s)
m >/dev/null 2>&1; a=$?; m >/dev/null 2>&1; b=$?
[[ "$a/$b/$(merged)" == 0/0/false && "$mine" == "$(git -C "$R" rev-parse orca/s)" ]] && in_main one && ok 'RD12 origin の成果を直接取り込む' || fail "RD12 merge ($a/$b/$(merged))"
echo '{"ok":true,"result":{"relay":{"messageId":"relay_1"}}}' > "$ORCA_STUB_DIR/orchestration_send"; out=$(next 2>/dev/null)
[[ "$out" == 'next-request round=1 message=relay_1' ]] && grep -c 'terminal send --environment env-1 --terminal term_w' "$ORCA_STUB_DIR/calls.log" >/dev/null && ok 'RD12 遠くへ次の依頼' || fail "RD12 next $out"
# 報告のあとに origin が進んでいれば、報告と違う物は入れない
git -C "$R" worktree add -q "$WT" "$HEAD_" --detach; work two; push; at=$(git -C "$R" rev-parse main); out=$(m 2>&1); a=$?
[[ "$a" -eq 1 && "$out" == *'not at the reported'* && "$at" == "$(git -C "$R" rev-parse main)" ]] && ok 'RD12 報告と違う HEAD は取り込まない' || fail "RD12 moved ($a) $out"
remote_ready $N3; w 1 >/dev/null 2>&1; m >/dev/null 2>&1; a=$?; finish >/dev/null 2>&1; b=$?
[[ "$a/$b/$(state)" == 0/0/finishing ]] && in_main two && ok 'RD12 2 回目の取り込みと終わり' || fail "RD12 finish ($a/$b)"
nonce=4444444444444444; batch "$(mail o1 merge_ready "merge_ready: $nonce" "$(envelope $nonce "$HEAD_")")"; w 1 >/dev/null 2>&1
batch "$(mail o2 worker_done done '' ctx_x task_x succeeded)"; w 1 >/dev/null 2>&1; a=$?; m >/dev/null 2>&1; b=$?
[[ "$a/$b/$(merged)" == 0/0/true ]] && ok 'RD12 終わったら完了として記録する' || fail "RD12 done ($a/$b/$(merged))"
remote_teardown_
# 止めた担当からは次の報告が来ない。origin が先へ進んでいても、報告された所までは取り込み、完了とは言わない
remote_setup; work one; push; remote_ready $N1; w 1 >/dev/null 2>&1; work later; push; echo '{"confirmed_at":1}' > "$SD/roles/design/stopped.json"; live stopped
m >/dev/null 2>&1; a=$?
[[ "$a/$(merged)" == 0/false ]] && in_main one && ! in_main later && ok 'RD12 止めた遠くの担当の最後の報告' || fail "RD12 stopped ($a/$(merged))"
remote_teardown_
# origin を読めなければ「push していない」と担当に言わず、batch を残す
remote_setup; work one; push; remote_ready $N1; mv "$REMOTE_BARE" "$REMOTE_BARE.off"; w 1 >/dev/null 2>&1; a=$?; n=$(sends round-remediation)
mv "$REMOTE_BARE.off" "$REMOTE_BARE"; w 1 >/dev/null 2>&1; b=$?
[[ "$a/$n/$b" == 4/0/10 ]] && ok 'RD12 origin を読めない間は報告を捨てない' || fail "RD12 unreadable ($a/$n/$b)"
remote_teardown_
# origin を読めなければ何も入れない
remote_setup; work one; push; remote_ready $N1; w 1 >/dev/null 2>&1; rm -rf "$REMOTE_BARE"; out=$(m 2>&1); a=$?
[[ "$a" -eq 1 && "$out" == *'could not fetch orca/s from origin; nothing was merged'* ]] && ! in_main one && ok 'RD12 fetch できなければ取り込まない' || fail "RD12 fetch ($a) $out"
remote_teardown_

# RD13: 端末の表は、次の依頼を待つ担当をそう言う
setup; reported; out=$(node "$P/bin/orca-state.ts" terminals --status-dir "$SD" 2>/dev/null)
[[ "$out" == *次の依頼待ち* ]] && ok 'RD13 端末の表' || fail "RD13 $out"; teardown

# RD14: 待機が知らない dispatch の報告を既読にして失わない
setup; SD2="$R/.dispatch/b"; mkdir -p "$SD2/roles/design"; cp "$SD/run.json" "$SD2/run.json"
echo '{"integration_role":"design","roles":{"design":{"terminal":"term_b","task":"task_b","dispatch":"ctx_b","retained":false}}}' > "$SD2/workers.json"
work one; batch "$(ready $N1 "$HEAD_")"; out=$(node "$P/bin/orca-wait.ts" --status-dir "$SD2" --max-waits 1 --timeout-ms 1 2>&1); a=$?; acks=$(grep -c -- '--ack' "$ORCA_STUB_DIR/calls.log")
w 1 --status-dir "$SD2" >/dev/null 2>&1; b=$?
[[ "$a/$acks/$b" == 1/0/10 ]] && ok 'RD14 待機に入れていないタスクの報告を残す' || fail "RD14 ($a/$acks/$b) $out"; teardown

# RD15: 送る直前に届いた新しい報告を、古い記録で消さない
for command in next finish; do
  setup; reported
  jq --arg n $N2 '.round=2 | .nonce=$n | .seen+=[$n] | .announced=false' "$SD/roles/design/round.json" > "$ORCA_STUB_DIR/newer"
  printf '#!/bin/sh\ncp %q %q\n' "$ORCA_STUB_DIR/newer" "$SD/roles/design/round.json" > "$ORCA_STUB_DIR/orchestration_worker-show.hook"; chmod +x "$ORCA_STUB_DIR/orchestration_worker-show.hook"
  $command >/dev/null 2>&1; a=$?
  [[ "$a/$(sends "$command-request")/$(jq .round "$SD/roles/design/round.json")/$(state)" == 1/0/2/reported ]] && ok "RD15 $command は新しい報告を消さない" || fail "RD15 $command ($a/$(state))"; teardown
done

# RD16: 終わった担当の使えない報告には何も送らない。読めなければ batch を残す
setup; batch "$(ready $N1 nothing)"; live failed; w 1 >/dev/null 2>&1; a=$(sends round-remediation); teardown
setup; batch "$(ready $N1 nothing)"; echo 1 > "$ORCA_STUB_DIR/orchestration_worker-show.rc"; w 1 >/dev/null 2>&1; b=$?; n=$(sends round-remediation); [[ -f "$SD/pending-batch.json" ]]; kept=$?; teardown
[[ "$a/$b/$n/$kept" == 0/4/0/0 ]] && ok 'RD16 終わった dispatch へ差し戻さない' || fail "RD16 ($a/$b/$n/$kept)"

echo "---"; echo "failures: $fails"; exit "$fails"
