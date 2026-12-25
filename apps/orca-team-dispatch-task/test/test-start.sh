#!/usr/bin/env bash
# worker の起動。**他人の資源を触らない**ことと、**成功していないのに成功を返さない**こと。
set -uo pipefail
P="$(cd "$(dirname "$0")/.." && pwd)"
fails=0; ok() { echo "PASS: $1"; }; fail() { echo "FAIL: $1"; fails=$((fails+1)); }
# ★ テストは **走らせる機械の WSL 状態に依存させない**。実 WSL2 上ではこの変数が
#   実環境から入っており、既定経路が host path 変換に化ける。WSL 経路は ST16* が明示的に張る
unset ORCA_ORCHESTRATION_COMPATIBILITY_HOST_KIND
setup() {
  ORCA_STUB_DIR=$(mktemp -d); export ORCA_STUB_DIR ORCA_BIN="$P/test/lib/orca-stub.sh"
  : > "$ORCA_STUB_DIR/calls.log"
  # ★ **利用者の実 config を読ませない。**隔離しないと、その端末で --setup を一度でも
  #   走らせた瞬間にテストの期待 (agent=claude / model 無し) が壊れる
  export ORCA_DISPATCH_CONFIG_HOME="$ORCA_STUB_DIR/config"
  export ORCA_TERMINAL_HANDLE=term_p
  R=$(mktemp -d); git -C "$R" init -q -b main .
  echo seed > "$R/README.md"; git -C "$R" add -A
  git -C "$R" -c user.email=t@e -c user.name=t commit -q -m seed
  # ★ worker の worktree は **repo の外**。中に置くと親が常に dirty になる（実測）
  WT=$(mktemp -d)/wt; git -C "$R" worktree add -q -b orca/s "$WT" >/dev/null 2>&1
  REQ=$(mktemp); MARK="MARK-$$"; printf 'do %s\n' "$MARK" > "$REQ"
  echo '{"ok":true,"result":{"runtime":{"reachable":true}}}' > "$ORCA_STUB_DIR/status"
  echo '{"ok":true,"result":{"terminal":{"handle":"term_p"}}}' > "$ORCA_STUB_DIR/terminal_show"
  echo '{"ok":true,"result":{"run":{"id":"run_x"}}}' > "$ORCA_STUB_DIR/orchestration_run-create"
  echo '{"ok":true,"result":{"run":{"id":"run_x","coordinator_handle":"term_p"}}}' \
    > "$ORCA_STUB_DIR/orchestration_run-current"
  # 続きの段（--phase exec / --resume）は記録した Run がこの端末の coordinate する Run かを run-show で確かめる
  echo '{"ok":true,"result":{"run":{"id":"run_x","coordinator_handle":"term_p"}}}' \
    > "$ORCA_STUB_DIR/orchestration_run-show"
  echo '{"ok":true,"result":{"worktrees":[]}}' > "$ORCA_STUB_DIR/worktree_list"
  printf '{"ok":true,"result":{"worktree":{"id":"wt_1","path":"%s","branch":"refs/heads/orca/s"}}}\n' \
    "$WT" > "$ORCA_STUB_DIR/worktree_create"
  echo '{"ok":true,"result":{"task":{"id":"task_x"}}}' > "$ORCA_STUB_DIR/orchestration_task-create"
  echo '{"ok":true,"result":{"state":"ready","dispatchId":"ctx_x","effects":[{"kind":"terminal","role":"agent","action":"created","id":"term_w"}]}}' \
    > "$ORCA_STUB_DIR/orchestration_worker-start"
}
teardown() { git -C "$R" worktree remove --force "$WT" >/dev/null 2>&1
             rm -rf "$ORCA_STUB_DIR" "$R" "$REQ" "$(dirname "$WT")"
             unset ORCA_TERMINAL_HANDLE ORCA_BIN ORCA_DISPATCH_CONFIG_HOME; }
start() { node "$P/bin/orca-start.ts" --request-file "$REQ" --slug "${SLUG:-s}" --objective obj \
            --repo-root "$R" "$@"; }
spec() { grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log" | head -1; }
# spec は %q で 8 進のバイト列を含むので、LC_ALL=C で行として読む（UTF-8 のロケールでは照合が外れる）
run_of() { LC_ALL=C grep "orchestration $1" "$ORCA_STUB_DIR/calls.log"; }
every_has_run() {   # $1=サブコマンド  $2=run id。呼び出しが 1 つ以上あり、全部に --run <id> が付く
  local lines; lines=$(run_of "$1"); [[ -n "$lines" ]] || return 1
  ! LC_ALL=C grep -qv -- "--run $2" <<<"$lines"
}
# ★ **実機の receipt に `name` は無い**（実測 2026-09-09）。名前は `displayName` に載る。
#   fixture が `name` を持っていたせいで、再利用経路のテストが全部「嘘の形」で通っていた。
reuse_fixture() { printf '{"ok":true,"result":{"worktrees":[{"id":"wt_old","displayName":"s","path":"%s","branch":"refs/heads/orca/s"}]}}\n' \
  "$WT" > "$ORCA_STUB_DIR/worktree_list"; }

setup; node "$P/bin/orca-start.ts" --bogus >/dev/null 2>&1
[[ $? -eq 2 ]] && ok "ST1 使用法エラー" || fail "ST1"; teardown

# ST1b: **0 byte の依頼は worker へ送らない。**本文を失った dispatch を開始しない。
setup; : > "$REQ"; out=$(start 2>&1); rc=$?
[[ "$rc" -eq 2 && "$out" == *"--request-file must not be empty"* \
  ]] && ! grep -q 'run-create' "$ORCA_STUB_DIR/calls.log" 2>/dev/null \
  && ok "ST1b 空の依頼を拒否" || fail "ST1b (rc=$rc out=$out)"; teardown

# ST2: **親の handle が無ければ何も作らない。**候補が 1 つでも推測しない (O26)
setup; unset ORCA_TERMINAL_HANDLE; start >/dev/null 2>&1
[[ $? -eq 1 ]] && ! grep -q 'worktree create' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST2 handle 不明で何も作らない" || fail "ST2 handle を推測した"; teardown

# ST3: **slug を fail closed に検証する。**`../` で .dispatch の外を対象にできてはならない
setup; SLUG='../../etc' start >/dev/null 2>&1
[[ $? -eq 2 ]] && ! grep -q 'worktree' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST3 traversal slug を拒否" || fail "ST3 traversal slug を受理した"; teardown
setup; SLUG='Bad_Slug' start >/dev/null 2>&1
[[ $? -eq 2 ]] && ok "ST3b 不正な文字を拒否" || fail "ST3b 不正な slug を受理した"; teardown

# ST4: **依頼本文が task-create --spec に載る。**worker へ届く唯一の経路。
#      lifecycle の argv も全部持つ (spec 6-4b)。bare orca は使わせない (O1)
setup; start >/dev/null 2>&1; l=$(spec); miss=""
[[ "$l" == *"$MARK"* ]] || miss="$miss [request]"
# ★ 'ORCA_BIN' は入れない。**`$ORCA_BIN` の参照が spec に出ること自体がバグ**である（ST42）。
#   helper の前の `ORCA_BIN=<実値>` の代入は ST113 が固定する
for n in 'worker_done' '--task-id' '--dispatch-id' '--dispatch-capability' \
         '--from' '--outcome' 'report-status.ts' 'dispatch-show --task'; do
  [[ "$l" == *"$n"* ]] || miss="$miss [$n]"; done
[[ "$l" == *' orca orchestration'* ]] && miss="$miss [bare-orca]"
[[ -z "$miss" ]] && ok "ST4 依頼と lifecycle argv" || fail "ST4 欠落:$miss"; teardown

# ST4b: **ask / escalation を使わせない。**Stage 1 の親はそれを処理できない
setup; start >/dev/null 2>&1; l=$(spec)
[[ "$l" == *'do not send'* || "$l" == *'Do not send'* ]] && [[ "$l" == *escalation* ]] \
  && ok "ST4b ask/escalation を禁じる" || fail "ST4b 禁止が書かれていない"; teardown

# ST5: Run の束縛先が自分でなければ起動しない (O26)。workers.json が identity を持つ。
#      worker-start は --agent を渡す。**--setup skip を渡す**
setup; echo '{"ok":true,"result":{"run":{"id":"run_x","coordinator_handle":"term_o"}}}' \
  > "$ORCA_STUB_DIR/orchestration_run-current"; start >/dev/null 2>&1
grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" && fail "ST5 無関係な Run で起動した"; teardown
setup; start >/dev/null 2>&1
jq -e '.run_id=="run_x" and .roles.design.worktree_id=="wt_1" and .roles.design.branch=="orca/s"
       and .integration_branch=="main"
       and .roles.design.terminal=="term_w" and .roles.design.task=="task_x" and .roles.design.dispatch=="ctx_x"' \
  "$R/.dispatch/s/workers.json" >/dev/null 2>&1 || fail "ST5 workers.json"
ws=$(grep 'worker-start' "$ORCA_STUB_DIR/calls.log" | head -1)
wc_=$(grep 'worktree create' "$ORCA_STUB_DIR/calls.log" | head -1)
[[ "$ws" == *--agent* && "$wc_" == *'--setup skip'* ]] \
  && ok "ST5 束縛・identity・agent・setup skip" || fail "ST5 (ws=$ws wc=$wc_)"; teardown

# ST6: **worktree の再利用は親 repo で絞る**（`--repo` は受け付けない）
setup; start >/dev/null 2>&1
wl=$(grep 'worktree list' "$ORCA_STUB_DIR/calls.log" | head -1)
[[ "$wl" == *"--repo path:$R"* ]] && ok "ST6 親 repo で絞る" || fail "ST6 ($wl)"; teardown
setup; start --repo other >/dev/null 2>&1
[[ $? -eq 2 ]] && ok "ST6c --repo を受け付けない" || fail "ST6c --repo を受理した"; teardown

# ST6d: **list に失敗したら「不在」と解釈しない**（fail closed）
setup; echo 1 > "$ORCA_STUB_DIR/worktree_list.rc"; start >/dev/null 2>&1
[[ $? -eq 1 ]] && ! grep -q 'worktree create' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST6d inspection 失敗で作らない" || fail "ST6d 失敗を不在と読んだ"; teardown

# ST6e: **再利用先が dirty なら渡さない**（前回の未完了変更を成果へ混ぜない）
setup; reuse_fixture; echo dirt > "$WT/dirty.txt"; start >/dev/null 2>&1
[[ $? -eq 1 ]] && ! grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST6e dirty な再利用を拒否" || fail "ST6e dirty を渡した"; teardown

# ST6g: 強制終了して残った設定を dirty 判定の前に回収する。次の役は Claude でもよい。
setup; reuse_fixture
node --input-type=module -e 'const {withWorkerTier}=await import(process.argv[1]); withWorkerTier(process.argv[2],"ultrafast",()=>process.exit(0))' "$P/lib/codex-tier.ts" "$WT"
[[ -f "$WT/.codex/config.toml" ]] && start >/dev/null 2>&1 && [[ ! -e "$WT/.codex" ]] &&
  ok "ST6g 一時設定を回収してから再利用する" || fail "ST6g"
teardown

# ST6f: **rc 非 0 なのに receipt らしき JSON を返す create を成功にしない**
setup; echo 1 > "$ORCA_STUB_DIR/worktree_create.rc"; start >/dev/null 2>&1
[[ $? -eq 1 ]] && ! grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST6f create の rc を見る" || fail "ST6f rc を無視した"; teardown

# ST6b: 同名が複数返ったら曖昧として止まる（勝手に 1 件目を選ばない）
setup; printf '{"ok":true,"result":{"worktrees":[{"id":"a","displayName":"s","path":"%s","branch":"refs/heads/orca/s"},{"id":"b","displayName":"s","path":"/tmp/other","branch":"refs/heads/x"}]}}\n' \
  "$WT" > "$ORCA_STUB_DIR/worktree_list"; start >/dev/null 2>&1
[[ $? -eq 1 ]] && ! grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST6b 曖昧なら止まる" || fail "ST6b 1 件目を勝手に選んだ"; teardown

# ST8: **worker-start は rc 0 + state=ready + dispatch id の 3 つ揃いを要求する。**
#      failed の receipt に dispatchId が残っていても成功にしない。
#      ただし **返ってきた dispatch id は disk に残す** — 記録しないと、その worker の
#      worker_done が共有 Delivery に居座り、兄弟タスクの wait が永久に ack できなくなる
did_on_disk() { jq -r '.roles.design.dispatch // empty' "$R/.dispatch/s/workers.json" 2>/dev/null; }
setup; echo 1 > "$ORCA_STUB_DIR/orchestration_worker-start.rc"
echo '{"ok":false,"result":{"state":"failed","dispatchId":"ctx_x"}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-start"
start >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 && "$(did_on_disk)" == "ctx_x" ]] && ! grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST8 failed receipt を成功にせず削除もせず、dispatch は残す" \
  || fail "ST8 (rc=$rc dispatch='$(did_on_disk)')"; teardown
setup; echo '{"ok":true,"result":{"state":"outcome_unknown","dispatchId":"ctx_x"}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-start"; start >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 && "$(did_on_disk)" == "ctx_x" ]] && ! grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST8b outcome_unknown も同じ" || fail "ST8b (rc=$rc dispatch='$(did_on_disk)')"; teardown
setup; echo '{"ok":true,"result":{"state":"ready"}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
start >/dev/null 2>&1; rc=$?
# dispatch id 自体が返っていないので、記録するものが無い。捏造もしない
[[ "$rc" -eq 1 && -z "$(did_on_disk)" ]] && ! grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST8c ready でも dispatch id が無ければ KEPT" || fail "ST8c (rc=$rc)"; teardown

# ST9: **Task 未作成の段の write 失敗 → identity を出し、自分が作った分だけ戻す**
#      端末は worker-start より後にしか生まれないので、この段では terminal=none
setup; out=$(ORCA_FAIL_WRITE_AT=workers-worktree-design start 2>&1); rc=$?
[[ "$rc" -eq 1 ]] && [[ "$out" == *"worktree=wt_1"* && "$out" == *"terminal=none"* ]] \
  && grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST9 identity を出して自分の分だけ戻す" || fail "ST9 (rc=$rc out=$out)"; teardown

# ST9c: ★ **骨格を書けない段では worktree をまだ作っていない。**tuple の記録は Run の直後
#       （どの役の資源よりも前）なので、ここで落ちても戻すものが無い。
setup; out=$(ORCA_FAIL_WRITE_AT=workers-initial start 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *"Nothing else exists yet"* ]] \
  && ! grep -qE 'worktree create|worktree rm|task-create' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST9c 骨格を書けない段では何も作っていない" || fail "ST9c (rc=$rc out=$out)"; teardown

# ST9b: **Task 成立後の write 失敗は KEPT。**この境界では何も消してはならない。
#       failpoint は呼び出し地点 ID で撃つ — basename 比較では Task 前と区別できない
setup; out=$(ORCA_FAIL_WRITE_AT=workers-after-task-design start 2>&1); rc=$?
[[ "$rc" -eq 1 ]] \
  && [[ "$out" == *"task=task_x"* && "$out" == *KEPT* ]] \
  && grep -q 'orchestration task-create' "$ORCA_STUB_DIR/calls.log" \
  && ! grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ! grep -q 'terminal close' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST9b Task 成立後は KEPT で何も消さない" || fail "ST9b (rc=$rc out=$out)"; teardown

# ST9a: task-create が task id を返したなら、rc 非 0 でも Task の不在を断定せず、何も削除しない。
setup; echo 1 > "$ORCA_STUB_DIR/orchestration_task-create.rc"
out=$(start 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *"task-create failed for design (rc=1) but returned task id task_x"* \
  && "$out" == *"Resources are KEPT"* && "$out" == *"task=task_x"* ]] \
  && ! grep -q 'terminal close\|worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST9a task id 付きの task-create 失敗は KEPT" || fail "ST9a (rc=$rc out=$out)"; teardown

# ST9a2: rc 0 で task id が無い receipt は Task 不在を証明しない。何も cleanup しない。
setup; echo '{"ok":true,"result":{"task":{}}}' > "$ORCA_STUB_DIR/orchestration_task-create"
out=$(start 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *"task-create returned success but no task id for design"* && "$out" == *KEPT* \
  && "$out" == *"worktree=wt_1"* && "$out" == *"terminal=none"* \
  && "$out" == *"task-list --run run_x"* ]] \
  && ! grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ! grep -q 'terminal close' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST9a2 曖昧な task-create は KEPT" || fail "ST9a2 (rc=$rc out=$out)"; teardown

# ST9b2: **Dispatch 成立後の write 失敗も同じ**
setup; out=$(ORCA_FAIL_WRITE_AT=workers-after-dispatch-design start 2>&1); rc=$?
[[ "$rc" -eq 1 ]] && [[ "$out" == *"dispatch=ctx_x"* && "$out" == *KEPT* ]] \
  && ! grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST9b2 Dispatch 成立後も KEPT" || fail "ST9b2 (rc=$rc out=$out)"; teardown

# ST9b3: **Run だけの段では run id を出し、worktree すら作っていない。**
#        提示する inspection の argv は実 CLI と一致すること — `run-show --id`。
#        `--run` は現行 CLI に存在しない
setup; out=$(ORCA_FAIL_WRITE_AT=run start 2>&1); rc=$?
[[ "$rc" -eq 1 ]] && [[ "$out" == *"run=run_x"* ]] \
  && ! grep -q 'worktree create' "$ORCA_STUB_DIR/calls.log" \
  && [[ "$out" == *"run-show --id run_x"* ]] && [[ "$out" != *"run-show --run"* ]] \
  && ok "ST9b3 Run だけの段と run-show の argv" || fail "ST9b3 (rc=$rc out=$out)"; teardown

# ST9c: **再利用した worktree は write 失敗でも消さない**
setup; reuse_fixture; ORCA_FAIL_WRITE_AT=workers-initial start >/dev/null 2>&1
! grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" && ok "ST9c 再利用分は消さない" \
  || fail "ST9c 他人の worktree を消した"; teardown

# ST9d: **正常系は成功を返す**
setup; out=$(start 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *status_dir=* ]] && ok "ST9d 正常系" || fail "ST9d (rc=$rc)"; teardown

# ST10: **`.dispatch/` を info/exclude へ入れる。**入れないと親が常に dirty になり、
#       merge の dirty ガードが必ず発火する（実測で見つけた欠陥）
setup; start >/dev/null 2>&1
grep -qxF '.dispatch/' "$R/.git/info/exclude" 2>/dev/null \
  && [[ -z "$(git -C "$R" status --porcelain)" ]] \
  && ok "ST10 .dispatch を除外して親を clean に保つ" || fail "ST10 親が dirty のまま"; teardown

# ST11: **worker checkout を汚さない。**端末は Orca が作るので、このプロセスは
#       worker checkout に何も書き込んではならない
setup; start >/dev/null 2>&1
[[ -z "$(git -C "$WT" status --porcelain)" ]] \
  && ok "ST11 worker checkout を汚さない" || fail "ST11 worker checkout を汚した"; teardown

# ST14: **ownership と worktree の端末集合を記録する**（片付けの gate が読む）
setup; echo '{"ok":true,"result":{"terminals":[{"handle":"term_w"},{"handle":"term_shell"}]}}' \
  > "$ORCA_STUB_DIR/terminal_list"; start >/dev/null 2>&1
jq -e '.roles.design.worktree_created_by_this_run == true
       and (.roles.design.worktree_terminals | length == 2)' "$R/.dispatch/s/workers.json" >/dev/null 2>&1 \
  && ok "ST14 作成 worktree と端末集合" || fail "ST14 ($(jq -c . "$R/.dispatch/s/workers.json"))"; teardown
setup; reuse_fixture; start >/dev/null 2>&1
jq -e '.roles.design.worktree_created_by_this_run == false' "$R/.dispatch/s/workers.json" >/dev/null 2>&1 \
  && ok "ST14b 再利用は owned=false" || fail "ST14b 再利用を owned にした"; teardown

# ST14c: **terminal list に失敗したら空配列ではなく null を記録する** (round 4 finding 1)。
#        [] にすると、あとの cleanup gate が「未 account 0」と読んで削除を許す
setup; echo 1 > "$ORCA_STUB_DIR/terminal_list.rc"; start >/dev/null 2>&1
jq -e '.roles.design.worktree_terminals == null' "$R/.dispatch/s/workers.json" >/dev/null 2>&1 \
  && ok "ST14c inventory 失敗は null" \
  || fail "ST14c ($(jq -c '.roles.design.worktree_terminals' "$R/.dispatch/s/workers.json"))"; teardown

# ST14d: schema が配列でないときも null
setup; echo '{"ok":true,"result":{"terminals":"nope"}}' > "$ORCA_STUB_DIR/terminal_list"
start >/dev/null 2>&1
jq -e '.roles.design.worktree_terminals == null' "$R/.dispatch/s/workers.json" >/dev/null 2>&1 \
  && ok "ST14d 不正 schema も null" || fail "ST14d"; teardown

# ST13: 既存 slug は上書きしない
setup; mkdir -p "$R/.dispatch/s"; echo x > "$R/.dispatch/s/keep"; start >/dev/null 2>&1
[[ $? -ne 0 && -f "$R/.dispatch/s/keep" ]] && ok "ST13 既存 slug を拒否" || fail "ST13 上書きした"; teardown

# ST20: 端末は Orca に作らせる。terminal create / terminal wait を呼ばない
setup; start >/dev/null 2>&1
! grep -q 'terminal create' "$ORCA_STUB_DIR/calls.log" \
  && ! grep -q 'terminal wait' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST20 端末を自分で作らない" || fail "ST20 terminal create を呼んだ"; teardown

# ST21: worker-start は --agent を渡し、--terminal を渡さない
setup; start >/dev/null 2>&1; l=$(grep 'orchestration worker-start' "$ORCA_STUB_DIR/calls.log" | head -1)
[[ "$l" == *--agent* && "$l" == *claude* && "$l" != *--terminal* ]] \
  && ok "ST21 worker-start の argv" || fail "ST21 ($l)"; teardown

# ST22: 端末 handle は worker-start の receipt から取る
setup; start >/dev/null 2>&1
[[ "$(jq -r '.roles.design.terminal' "$R/.dispatch/s/workers.json")" == "term_w" ]] \
  && ok "ST22 receipt から handle を取る" || fail "ST22"; teardown

# ST23: rc 0 でも handle が無ければ資源を残して止まる。**推測しない**。
#       この時点で dispatch は確実に存在する（ready + id あり）ので、**id を捨てない**
setup; echo '{"ok":true,"result":{"state":"ready","dispatchId":"ctx_x","effects":[]}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-start"
out=$(start 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *"Resources are KEPT"* && "$(did_on_disk)" == "ctx_x" ]] \
  && ! grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST23 handle 不明で資源と dispatch を残す" \
  || fail "ST23 (rc=$rc dispatch='$(did_on_disk)' out=$out)"; teardown

# ST24: --run を渡したら run-create を呼ばず、その Run をこの端末が coordinate しているかを run-show で確かめる
setup; start --run run_x >/dev/null 2>&1
! grep -q 'run-create' "$ORCA_STUB_DIR/calls.log" \
  && grep -q 'run-show --id run_x' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST24 Run に相乗りする" || fail "ST24"; teardown

# ST25: 相乗り先を自分が coordinate していなければ何も作らない
setup
echo '{"ok":true,"result":{"run":{"id":"run_x","coordinator_handle":"term_other"}}}' \
  > "$ORCA_STUB_DIR/orchestration_run-show"
out=$(start --run run_x 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'not coordinated by'* ]] && ! grep -q 'worktree create' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST25 他人の Run に相乗りしない" || fail "ST25 (rc=$rc out=$out)"; teardown

# ST26: ★ 相乗り先が current でなくても、自分が coordinate していれば相乗りし、その Run に作る。
#       Issue モードの 2 バッチ目以降と Step 2 の 2 タスク目以降は --run を渡す。その間に同じ端末で別の Run を
#       作っていると、3.10.17 までは「this terminal is bound to Run ...」で止まっていた
setup
echo '{"ok":true,"result":{"run":{"id":"run_other","coordinator_handle":"term_p"}}}' \
  > "$ORCA_STUB_DIR/orchestration_run-current"
out=$(start --run run_x 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *'run_id=run_x'* ]] && every_has_run task-create run_x && every_has_run worker-start run_x \
  && [[ "$(jq -r '.run_id' "$R/.dispatch/s/run.json")" == run_x ]] \
  && ! grep -qE 'run-create|--run run_other' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST26 current でない Run にも相乗りする" || fail "ST26 (rc=$rc out=$out)"; teardown

# ST26b: 相乗り先の Run が読めなければ何も作らない
setup; echo 1 > "$ORCA_STUB_DIR/orchestration_run-show.rc"
echo '{"ok":false,"error":{"code":"run_not_found","message":"Run run_x was not found."}}' \
  > "$ORCA_STUB_DIR/orchestration_run-show"
out=$(start --run run_x 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'cannot read Run run_x'* ]] && ! grep -q 'worktree create' "$ORCA_STUB_DIR/calls.log" \
  && [[ ! -f "$R/.dispatch/s/run.json" ]] \
  && ok "ST26b 読めない Run に相乗りしない" || fail "ST26b (rc=$rc out=$out)"; teardown

# ST27: run_id を stdout に印字する（2 本目以降が使う）
setup; out=$(start 2>/dev/null)
[[ "$out" == *"run_id=run_x"* ]] && ok "ST27 run_id を印字" || fail "ST27 ($out)"; teardown


# --- WSL2 ---
# Orca 本体は Windows 側で動くので、CLI 境界で path 形式が変わる（実測）:
#   送り: `path:` selector が Linux path だと repo_not_found になる
#   受け: receipt の path は UNC で返り、bash の -d も git -C も解釈できない
# ここでは wslpath を差し替えて、その両方向の変換だけを見る。
setup_wsl() {
  setup
  STUBBIN=$(mktemp -d)
  cat > "$STUBBIN/wslpath" <<'WP'
#!/usr/bin/env bash
[[ -n "${WSLPATH_BROKEN:-}" ]] && exit 1
case "$1" in
  -w) printf '%s%s\n' '\\wsl.localhost\Test' "$(printf '%s' "$2" | tr '/' '\\')" ;;
  -u) v="$2"; v="${v#'\\wsl.localhost\Test'}"; printf '%s\n' "$v" | tr '\\' '/' ;;
  *)  exit 2 ;;
esac
WP
  chmod +x "$STUBBIN/wslpath"
  OLDPATH="$PATH"; PATH="$STUBBIN:$PATH"; export PATH
  export ORCA_ORCHESTRATION_COMPATIBILITY_HOST_KIND=wsl
  WT_WIN=$(wslpath -w "$WT")
  printf '{"ok":true,"result":{"worktree":{"id":"wt_1","path":"%s","branch":"refs/heads/orca/s"}}}\n' \
    "$(printf '%s' "$WT_WIN" | sed 's|\\|\\\\|g')" > "$ORCA_STUB_DIR/worktree_create"
  echo '{"ok":true,"result":{"terminals":[{"handle":"term_w"}]}}' > "$ORCA_STUB_DIR/terminal_list"
}
teardown_wsl() { PATH="$OLDPATH"; export PATH; rm -rf "$STUBBIN"
                 unset ORCA_ORCHESTRATION_COMPATIBILITY_HOST_KIND WSLPATH_BROKEN; teardown; }

# ST28: **repo selector を host 形式で送る。**Linux path のままだと Orca は repo_not_found を返す
setup_wsl; start >/dev/null 2>&1
if grep -F 'worktree' "$ORCA_STUB_DIR/argv.log" | grep -cF >/dev/null 'path:\\wsl.localhost\Test'; then
  ok "ST28 repo selector を host path で送る"
else
  fail "ST28 repo selector が Linux path のまま ($(grep -F worktree "$ORCA_STUB_DIR/argv.log" | head -1))"
fi; teardown_wsl

# ST28b: **receipt の path を local 形式へ戻す。**戻さないと -d も git -C も落ち、
#        workers.json に bash が使えない path が残って片付け ([C3] の git -C "$WP") が壊れる
setup_wsl; start >/dev/null 2>&1
got=$(jq -r '.roles.design.worktree_path // empty' "$R/.dispatch/s/workers.json" 2>/dev/null)
[[ "$got" == "$WT" ]] && ok "ST28b receipt の path を local へ戻す" \
  || fail "ST28b workers.json の path=[$got] 期待=[$WT]"; teardown_wsl

# ST28c: **変換できなければ何も作らない。**推測した path で他人の repo を触らせない
setup_wsl; WSLPATH_BROKEN=1 start >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 ]] && ! grep -q 'run-create' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST28c 変換失敗なら何も作らない" || fail "ST28c (rc=$rc)"; teardown_wsl

# ST28d: **wslpath が無ければ変換しない。**HOST_KIND だけを根拠に変換すると、
#        wslpath の無い環境で全 path が空文字になり、誤った checkout を触りうる
setup; export ORCA_ORCHESTRATION_COMPATIBILITY_HOST_KIND=wsl
OLDPATH="$PATH"
if WPD=$(command -v wslpath 2>/dev/null); then
  WPD=$(dirname "$WPD")
  PATH=$(printf '%s' "$OLDPATH" | tr ':' '\n' | grep -vxF "$WPD" | tr '\n' ':'); PATH="${PATH%:}"
  export PATH
fi
start >/dev/null 2>&1
got=$(jq -r '.roles.design.worktree_path // empty' "$R/.dispatch/s/workers.json" 2>/dev/null)
PATH="$OLDPATH"; export PATH; unset ORCA_ORCHESTRATION_COMPATIBILITY_HOST_KIND
[[ "$got" == "$WT" ]] && ok "ST28d wslpath が無ければ変換しない" \
  || fail "ST28d path=[$got] 期待=[$WT]"; teardown

# ST29: **ORCA_BIN 未設定なら ORCA_CLI_COMMAND を使う。**WSL2 の Orca は PATH 上の
#       `orca-ide` を export する。macOS の固定 path 決め打ちでは起動できない
setup; STUBBIN=$(mktemp -d)
{ echo '#!/usr/bin/env bash'; printf 'exec %q "$@"\n' "$P/test/lib/orca-stub.sh"; } > "$STUBBIN/orca-ide"
chmod +x "$STUBBIN/orca-ide"
OLDPATH="$PATH"; PATH="$STUBBIN:$PATH"; export PATH
unset ORCA_BIN; export ORCA_CLI_COMMAND=orca-ide
start >/dev/null 2>&1; rc=$?
PATH="$OLDPATH"; export PATH; rm -rf "$STUBBIN"; unset ORCA_CLI_COMMAND
[[ "$rc" -eq 0 ]] && grep -q 'run-create' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST29 ORCA_CLI_COMMAND を既定にする" || fail "ST29 (rc=$rc)"; teardown

# ST30: **config が worker-start の argv になる。**ここが繋がっていなければ、
#       config.json はただのファイルであって設定ではない
setup
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
echo '{"roles":{"design":{"agent":"codex","model":"gpt-6-astra","effort":"xhigh"}}}' \
  > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
start >/dev/null 2>&1
ws=$(grep 'worker-start' "$ORCA_STUB_DIR/calls.log" | head -1)
[[ "$ws" == *'--agent codex'* && "$ws" == *'--model gpt-6-astra'* && "$ws" == *'--effort xhigh'* ]] \
  && ok "ST30 config が --agent/--model/--effort になる" || fail "ST30 [$ws]"; teardown

# ST31: ★ **設定ゼロなら design は既定 tuple で起動する。**lib/config.ts の既定が
#       worker-start の argv まで届いていることを固定する
setup; start >/dev/null 2>&1
ws=$(grep 'worker-start' "$ORCA_STUB_DIR/calls.log" | head -1)
printf -v qm '%q' 'claude-opus-5-6[1m]'
[[ "$ws" == *'--agent claude'* && "$ws" == *"--model $qm"* && "$ws" == *'--effort max'* ]] \
  && ok "ST31 設定ゼロなら既定の model/effort を渡す" || fail "ST31 [$ws]"; teardown

# ST31b: Sol の速度は Codex の起動時だけ見え、Orca には推論の強さを渡す。
capture_tier() {
  printf '#!/bin/bash\ngrep "^service_tier =" "%s/.codex/config.toml" > "$ORCA_STUB_DIR/tier"\n' "${1:-$WT}" > "$ORCA_STUB_DIR/orchestration_worker-start.hook"
  chmod +x "$ORCA_STUB_DIR/orchestration_worker-start.hook"
}
setup; capture_tier
out=$(start --agent codex --model gpt-6.2-sol --effort xhigh --service-tier ultrafast 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(cat "$ORCA_STUB_DIR/tier")" == 'service_tier = "ultrafast"' && ! -e "$WT/.codex" ]] &&
  grep -c -- '--model gpt-6.2-sol --effort xhigh' "$ORCA_STUB_DIR/calls.log" >/dev/null &&
  jq -e '.roles.design.service_tier=="ultrafast"' "$R/.dispatch/s/workers.json" >/dev/null &&
  ok ST31b || fail "ST31b $out"; teardown

setup; out=$(start --agent codex --model gpt-6.3-astra --effort ultrafast 2>&1); rc=$?
[[ "$rc" -ne 0 && "$out" == *'requires codex with gpt-6.2-sol'* && ! -d "$R/.dispatch/s" ]] &&
  ok ST31c || fail "ST31c $out"; teardown

# ST32: ★ **壊れた設定では資源を 1 つも作らない。**設定の解決は worktree と Task より前。
#       あとで落ちると、片付けの要る残骸だけが残る
setup
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"; echo '{not json' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
start >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 ]] && ! grep -qE 'worktree create|task-create|worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST32 壊れた設定では何も作らない" || fail "ST32 (rc=$rc)"; teardown

# ST33: 解決した tuple を workers.json に残す。receipt 無しで「何で走ったか」に答えるため。
#       未設定の model/effort は**キーを置かない**（未設定と空文字を混ぜない）
setup
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
#      （既定 agent 以外なら effort の既定は付かない）
echo '{"roles":{"design":{"agent":"codex","model":"gpt-6-sol"}}}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
start >/dev/null 2>&1
d=$(jq -c '.roles.design | {agent,model,effort:(has("effort"))}' "$R/.dispatch/s/workers.json" 2>/dev/null)
[[ "$d" == '{"agent":"codex","model":"gpt-6-sol","effort":false}' ]] \
  && ok "ST33 解決した tuple を workers.json に残す" || fail "ST33 [$d]"; teardown

# ST34: 1 回きりの上書きは config より強い。config を書き換えずに 1 回だけ別の値で試せる
setup
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
echo '{"roles":{"design":{"agent":"claude","model":"sonnet","effort":"low"}}}' \
  > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
start --model 'opus[1m]' --effort max >/dev/null 2>&1
ws=$(grep 'worker-start' "$ORCA_STUB_DIR/calls.log" | head -1)
# calls.log は argv を %q で記録するので、期待値も同じ引用を通してから比べる
printf -v qm '%q' 'opus[1m]'
[[ "$ws" == *"--model $qm"* && "$ws" == *'--effort max'* ]] \
  && ok "ST34 1 回きりの上書きが config より強い" || fail "ST34 [$ws]"; teardown

# ST40: ★ **worktree の名前は receipt の `displayName` から引く。**実機の
#       `worktree list` に `name` は存在せず（実測 2026-09-09）、`.name` で照合していた間
#       この経路は常に 0 件で、再利用も「同名が複数」の防御も一度も動いていなかった。
setup; reuse_fixture; start >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 ]] && ! grep -q 'worktree create' "$ORCA_STUB_DIR/calls.log" \
  && [[ "$(jq -r '.roles.design.worktree_id' "$R/.dispatch/s/workers.json")" == wt_old ]] \
  && [[ "$(jq -r '.roles.design.worktree_created_by_this_run' "$R/.dispatch/s/workers.json")" == false ]] \
  && ok "ST40 displayName で既存 worktree を再利用する" || fail "ST40 (rc=$rc)"; teardown

# ST42: ★ **worker へ渡す spec に `$ORCA_BIN` を書かない。**worker の shell にその変数は
#       無い（実測 2026-09-09: worker が「$ORCA_BIN was empty; used orca-ide」と報告した）。
#       変数名のまま渡すと、STATUS PROTOCOL の worker_done が空コマンドとして落ちる。
setup; start >/dev/null 2>&1
sp=$(spec)
[[ "$sp" != *'$ORCA_BIN'* ]] && [[ "$sp" == *"$ORCA_BIN"* ]] \
  && ok "ST42 spec は ORCA_BIN の実値を焼き込む" || fail "ST42 [$(printf '%.200s' "$sp")]"; teardown

# --- review_mode=on の 2 ロール起動 (Stage B) ---
review_on() {
  mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
  printf '%s\n' '{"review_mode":"on"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
  # 2 つ目の worktree を create が返せるようにする（1 回目=reviewer, 2 回目=design）
  WT2=$(mktemp -d)/wt2; git -C "$R" worktree add -q -b orca/s-review "$WT2" >/dev/null 2>&1
  cat > "$ORCA_STUB_DIR/worktree_create.hook" <<HOOK
#!/usr/bin/env bash
n=\$(cat "$ORCA_STUB_DIR/n" 2>/dev/null || echo 0); n=\$((n+1)); echo "\$n" > "$ORCA_STUB_DIR/n"
if [ "\$n" = 1 ]; then
  printf '{"ok":true,"result":{"worktree":{"id":"wt_r","path":"%s","branch":"refs/heads/orca/s-review"}}}\n' "$WT2" > "$ORCA_STUB_DIR/worktree_create"
else
  printf '{"ok":true,"result":{"worktree":{"id":"wt_1","path":"%s","branch":"refs/heads/orca/s"}}}\n' "$WT" > "$ORCA_STUB_DIR/worktree_create"
fi
HOOK
  chmod +x "$ORCA_STUB_DIR/worktree_create.hook"
}
ws_lines() { grep 'worker-start' "$ORCA_STUB_DIR/calls.log"; }

# ST35: ★ **reviewer を先に起こす** (spec 5-1 T4a)。design は起動直後にレビューを依頼しうるので、
#       その時点で reviewer の dispatch が workers.json に無いと依頼が宛先不明になる。
setup; review_on; start >/dev/null 2>&1; rc=$?
first=$(ws_lines | head -1); n=$(ws_lines | wc -l)
[[ "$rc" -eq 0 && "$n" -eq 2 && "$first" == *'id:wt_r'* ]] \
  && ok "ST35 review_mode=on は reviewer を先に 2 本起こす" || fail "ST35 (rc=$rc n=$n first=$first)"; teardown

# ST36: ★ **reviewer が起きなければ design を起こさない。**依頼先の無いレビュー要求で
#       design が待ち続けるより、1 件も起こさないほうが片付けが簡単である。
setup; review_on; echo 1 > "$ORCA_STUB_DIR/orchestration_worker-start.rc"
start >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 && "$(ws_lines | wc -l)" -eq 1 ]] \
  && ok "ST36 reviewer が起きなければ design を起こさない" || fail "ST36 (rc=$rc n=$(ws_lines | wc -l))"; teardown

# ST37: ★ **design が失敗しても reviewer の資源は消さない** (Task 成立後は削除しない / O19)。
setup; review_on
cat > "$ORCA_STUB_DIR/orchestration_worker-start.hook" <<'HOOK'
#!/usr/bin/env bash
n=$(cat "$ORCA_STUB_DIR/wsn" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$ORCA_STUB_DIR/wsn"
if [ "$n" = 2 ]; then echo 1 > "$ORCA_STUB_DIR/orchestration_worker-start.rc"; fi
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_worker-start.hook"
start >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 ]] && ! grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && [[ "$(jq -r '.roles.design_review.dispatch' "$R/.dispatch/s/workers.json")" == ctx_x ]] \
  && ok "ST37 design の失敗で reviewer を消さない" || fail "ST37 (rc=$rc)"; teardown

# ST38: review_mode=off は Stage A のまま worker-start 1 回。
setup; start >/dev/null 2>&1
[[ "$(ws_lines | wc -l)" -eq 1 ]] \
  && [[ "$(jq -r '.roles | keys | join(",")' "$R/.dispatch/s/workers.json")" == design ]] \
  && ok "ST38 review_mode=off は 1 ロールのまま" || fail "ST38"; teardown

# ST39: ★ **2 ロールは別々の worktree を持つ。**同じ checkout に同居させると、reviewer の
#       ビルドやテストが design の編集と衝突する（計画 Task 1 の判断）。
setup; review_on; start >/dev/null 2>&1
d=$(jq -r '.roles.design.worktree_id' "$R/.dispatch/s/workers.json")
r=$(jq -r '.roles.design_review.worktree_id' "$R/.dispatch/s/workers.json")
[[ "$d" == wt_1 && "$r" == wt_r ]] \
  && ok "ST39 ロールごとに別の worktree" || fail "ST39 (design=$d review=$r)"; teardown

# ST43: reviewer の spec は **実装させない**と明示し、design の spec には往復手順が載る。
setup; review_on; start >/dev/null 2>&1
specs=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log")
rv=$(head -1 <<<"$specs"); dz=$(tail -1 <<<"$specs")
miss=""
[[ "$rv" == *'You do not implement anything'* ]] || miss="$miss [reviewer-no-impl]"
[[ "$rv" == *'VERDICT:'* ]] || miss="$miss [reviewer-verdict]"
[[ "$rv" == *'review-plan:'* ]] || miss="$miss [reviewer-waits]"
[[ "$dz" == *'review-plan:'* ]] || miss="$miss [design-requests]"
[[ "$dz" == *'abort-reviewer:'* ]] || miss="$miss [design-releases]"
[[ "$dz" == *'The round limit starts at 5'* ]] || miss="$miss [round-cap]"
[[ "$dz" == *'Stop after round 2'* ]] && miss="$miss [old-round-cap]"
[[ -z "$miss" ]] && ok "ST43 両ロールの spec に往復手順が載る" || fail "ST43:$miss"; teardown

# ST44: review_mode=off なら design の spec に往復手順を**書かない**（居ない相手を指さない）。
setup; start >/dev/null 2>&1
[[ "$(spec)" != *'review-plan:'* ]] && [[ "$(spec)" != *'abort-reviewer:'* ]] \
  && ok "ST44 off の spec に往復手順を書かない" || fail "ST44"; teardown

# ST45: workers.json は **取り込む役**を記録する。merge も PR も同じ値を読む。
setup; start >/dev/null 2>&1
[[ "$(jq -r '.integration_role' "$R/.dispatch/s/workers.json")" == design ]] \
  && ok "ST45 integration_role を記録する" || fail "ST45"; teardown

# --- Phase B 委譲 (F-a) ---
phase_b_on() {
  mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
  printf '%s\n' '{"phase_b":"on"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
  WTX=$(mktemp -d)/wtx; git -C "$R" worktree add -q -b orca/s-exec "$WTX" >/dev/null 2>&1
  cat > "$ORCA_STUB_DIR/worktree_create.hook" <<HOOK
#!/usr/bin/env bash
n=\$(cat "$ORCA_STUB_DIR/pbn" 2>/dev/null || echo 0); n=\$((n+1)); echo "\$n" > "$ORCA_STUB_DIR/pbn"
if [ "\$n" = 1 ]; then
  printf '{"ok":true,"result":{"worktree":{"id":"wt_1","path":"%s","branch":"refs/heads/orca/s"}}}\n' "$WT" > "$ORCA_STUB_DIR/worktree_create"
else
  printf '{"ok":true,"result":{"worktree":{"id":"wt_x","path":"%s","branch":"refs/heads/orca/s-exec"}}}\n' "$WTX" > "$ORCA_STUB_DIR/worktree_create"
fi
HOOK
  chmod +x "$ORCA_STUB_DIR/worktree_create.hook"
}
design_done() {
  mkdir -p "$R/.dispatch/s/roles/design"
  printf '{"status":"done"}\n' > "$R/.dispatch/s/roles/design/status.json"
  printf 'the plan\n' > "$R/.dispatch/s/plan.md"
}
exec_phase() { node "$P/bin/orca-start.ts" --slug s --repo-root "$R" --phase exec "$@"; }

setup; phase_b_on; start >/dev/null 2>&1; design_done; capture_tier "$WTX"
out=$(exec_phase --effort ultrafast 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(cat "$ORCA_STUB_DIR/tier")" == 'service_tier = "ultrafast"' && ! -e "$WTX/.codex" ]] &&
  grep -c -- '--model gpt-6.2-sol --effort high' "$ORCA_STUB_DIR/calls.log" >/dev/null &&
  jq -e '.roles.exec.service_tier=="ultrafast" and (.roles.design | has("service_tier")|not)' "$R/.dispatch/s/workers.json" >/dev/null &&
  ok ST45b || fail "ST45b $out"; teardown

# ST46: ★ **phase_b=on の design は実装しない。**実装役が別に居るのに両方が書くと、
#       同じ変更が 2 つのブランチに載って取り込みが壊れる。
setup; phase_b_on; start >/dev/null 2>&1
sp=$(spec); miss=""
[[ "$sp" == *'PLAN ONLY'* ]] || miss="$miss [plan-only]"
[[ "$sp" == *'commit nothing'* ]] || miss="$miss [no-commit]"
[[ "$sp" == *'plan.md'* ]] || miss="$miss [names-plan]"
[[ -z "$miss" ]] && ok "ST46 phase_b=on の design は計画だけ" || fail "ST46:$miss"
# 1 段目では exec を起こさない
[[ "$(grep -c 'worker-start' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  || fail "ST46 1 段目で exec を起こした"
teardown

# ST47: exec の spec は plan.md の絶対パスを名指しし、**plan を編集するなと言う**。
setup; phase_b_on; start >/dev/null 2>&1; design_done
: > "$ORCA_STUB_DIR/calls.log"
exec_phase >/dev/null 2>&1; rc=$?
sp=$(spec); miss=""
[[ "$rc" -eq 0 ]] || miss="$miss [rc=$rc]"
[[ "$sp" == *"$R/.dispatch/s/plan.md"* ]] || miss="$miss [absolute-plan-path]"
[[ "$sp" == *'Do not edit'* ]] || miss="$miss [do-not-edit]"
[[ "$sp" == *'commit it on this branch'* ]] || miss="$miss [implements]"
[[ -z "$miss" ]] && ok "ST47 exec の spec は plan を名指しする" || fail "ST47:$miss"
teardown

# ST48: ★ **design が終わっていなければ exec を起こさない。**計画が無いまま実装させない。
setup; phase_b_on; start >/dev/null 2>&1
printf '{"status":"error"}\n' > "$R/.dispatch/s/roles/design/status.json"
printf 'the plan\n' > "$R/.dispatch/s/plan.md"
: > "$ORCA_STUB_DIR/calls.log"
out=$(exec_phase 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'not done'* ]] \
  && ! grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST48 design が done でなければ exec を起こさない" || fail "ST48 (rc=$rc) $out"
teardown

# ST49: ★ **空の計画で実装させない。**plan.md が無い／空なら exec は何を作るか知らない。
setup; phase_b_on; start >/dev/null 2>&1
mkdir -p "$R/.dispatch/s/roles/design"
printf '{"status":"done"}\n' > "$R/.dispatch/s/roles/design/status.json"
: > "$ORCA_STUB_DIR/calls.log"
out=$(exec_phase 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'plan.md is missing or empty'* ]] \
  && ! grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" || fail "ST49 plan 不在"
: > "$R/.dispatch/s/plan.md"
out=$(exec_phase 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'plan.md is missing or empty'* ]] \
  && ok "ST49 空の計画では exec を起こさない" || fail "ST49 空 plan (rc=$rc)"
teardown

# ST50: exec は **1 段目の Run を引き継ぎ**、自分の worktree とブランチを持つ。
setup; phase_b_on; start >/dev/null 2>&1; design_done
# ★ **1 段目のログを混ぜない。**「exec 段が run-create を呼んでいない」ことを見たいので、
#   ここで区切らないと 1 段目の run-create を数えてしまう。
: > "$ORCA_STUB_DIR/calls.log"
exec_phase >/dev/null 2>&1
w="$R/.dispatch/s/workers.json"
[[ "$(jq -r '.roles.exec.worktree_id' "$w")" == wt_x ]] \
  && [[ "$(jq -r '.roles.exec.branch' "$w")" == orca/s-exec ]] \
  && [[ "$(jq -r '.roles.design.worktree_id' "$w")" == wt_1 ]] \
  && [[ "$(jq -r '.run_id' "$w")" == run_x ]] \
  && ! grep -qE 'run-create|run-current' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST50 exec は Run を引き継ぎ自分の worktree を持つ" || fail "ST50 ($(jq -c '.roles|keys' "$w"))"
teardown

# ST51: ★ **取り込む役が exec になる。**merge も PR もこの 1 箇所を読む。
setup; phase_b_on; start >/dev/null 2>&1
[[ "$(jq -r '.integration_role' "$R/.dispatch/s/workers.json")" == exec ]] \
  && ok "ST51 phase_b=on なら取り込む役は exec" || fail "ST51"; teardown

# ST52: exec を二重に起こさない（同じ計画から 2 本の実装が走ると取り込みが壊れる）。
setup; phase_b_on; start >/dev/null 2>&1; design_done
exec_phase >/dev/null 2>&1
: > "$ORCA_STUB_DIR/calls.log"
out=$(exec_phase 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'already started'* ]] \
  && ! grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST52 exec を二重に起こさない" || fail "ST52 (rc=$rc) $out"
teardown

# ST53: phase_b=off で --phase exec を呼んだら、起こす役が無いと言って止まる。
setup; start >/dev/null 2>&1
out=$(exec_phase 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'phase_b is off'* ]] \
  && ok "ST53 phase_b=off では exec 段が無い" || fail "ST53 (rc=$rc) $out"; teardown

# ST54: ★ **役ごとに違う worktree 名を使う。**`design` 以外を一律 `-review` にしていたので、
#       `exec` が `<slug>-review` を名乗り、**review_mode と phase_b を同時に on にすると
#       design_review と衝突した**（実機で発見）。
setup; review_on
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
printf '%s\n' '{"review_mode":"on","phase_b":"on"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
start >/dev/null 2>&1
names=$(tr '\037' '\n' < "$ORCA_STUB_DIR/argv.log" | grep -A1 -- '--name' | grep -v -- '--name' | grep -v '^--$' | sort -u)
[[ "$(grep -c 's-design-review' <<<"$names")" -eq 1 ]] \
  && ! grep -qx 's-review' <<<"$names" \
  && ok "ST54 役ごとに違う worktree 名（design_review は s-design-review）" || fail "ST54 [$names]"
teardown

# ST55: 既定では `--setup skip` のまま（setup hook を要する repo は今までどおり対象外）。
setup; start >/dev/null 2>&1
wc_=$(grep 'worktree create' "$ORCA_STUB_DIR/calls.log" | head -1)
[[ "$wc_" == *'--setup skip'* ]] && ok "ST55 既定は --setup skip" || fail "ST55 [$wc_]"; teardown

# ST56: ★ **setup が失敗した worktree で作業させない。**依存の無いまま実装すると、
#       なぜ失敗したか分からない成果ができる。作った worktree は戻して止まる。
setup
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"; printf '%s\n' '{"setup":"run"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
printf '{"ok":true,"result":{"worktree":{"id":"wt_1","path":"%s","branch":"refs/heads/orca/s"},"setup":{"state":"failed"}}}\n' \
  "$WT" > "$ORCA_STUB_DIR/worktree_create"
out=$(start 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'setup hook did not succeed'* ]] \
  && ! grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" \
  && grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST56 setup 失敗では worker を起こさず戻す" || fail "ST56 (rc=$rc) $out"; teardown

# ST57: setup=run が成功した receipt では今までどおり起動する。
setup
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"; printf '%s\n' '{"setup":"run"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
printf '{"ok":true,"result":{"worktree":{"id":"wt_1","path":"%s","branch":"refs/heads/orca/s"},"setup":{"state":"succeeded"}}}\n' \
  "$WT" > "$ORCA_STUB_DIR/worktree_create"
start >/dev/null 2>&1; rc=$?
wc_=$(grep 'worktree create' "$ORCA_STUB_DIR/calls.log" | head -1)
[[ "$rc" -eq 0 && "$wc_" == *'--setup run'* ]] \
  && grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST57 setup=run が成功すれば起動する" || fail "ST57 (rc=$rc)"; teardown

# --- Phase B-R (F-b の残り) ---
four_roles() {
  mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
  printf '%s\n' '{"review_mode":"on","phase_b":"on"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
  for n in 1 2 3 4; do
    eval "W$n=\$(mktemp -d)/w$n"; eval "git -C \"$R\" worktree add -q -b orca/s-$n \"\$W$n\" >/dev/null 2>&1"
  done
  cat > "$ORCA_STUB_DIR/worktree_create.hook" <<HOOK
#!/usr/bin/env bash
n=\$(cat "$ORCA_STUB_DIR/frn" 2>/dev/null || echo 0); n=\$((n+1)); echo "\$n" > "$ORCA_STUB_DIR/frn"
eval "p=\\\$W\$n"
printf '{"ok":true,"result":{"worktree":{"id":"wt_%s","path":"%s","branch":"refs/heads/orca/s-%s"}}}\n' "\$n" "\$p" "\$n" > "$ORCA_STUB_DIR/worktree_create"
HOOK
  chmod +x "$ORCA_STUB_DIR/worktree_create.hook"
  export W1 W2 W3 W4
}

# ST58: ★ **exec_review は exec より先に起きる。**exec は起動直後にレビューを依頼しうるので、
#       その時点で宛先が workers.json に無いと詰まる（T4a と同じ理由）。
setup; four_roles; start >/dev/null 2>&1; design_done
: > "$ORCA_STUB_DIR/calls.log"
exec_phase >/dev/null 2>&1; rc=$?
order=$(grep 'worker-start' "$ORCA_STUB_DIR/calls.log" | sed 's/.*--worktree \([^ ]*\).*/\1/')
w=$(jq -r '.roles | keys | join(",")' "$R/.dispatch/s/workers.json")
[[ "$rc" -eq 0 ]] && [[ "$(wc -l <<<"$order")" -eq 2 ]] \
  && [[ "$w" == "design,design_review,exec,exec_review" ]] \
  && ok "ST58 2 段目は exec_review → exec の順で 2 本" || fail "ST58 (rc=$rc order=[$order] roles=$w)"
teardown

# ST59: ★ **依頼のラベルとファイル名を役ごとに分ける。**design は review-plan: / plan-*、
#       exec は review-code: / code-*。**2 人の reviewer が同じ findings 名を使うと
#       片方の findings を上書きする。**
setup; four_roles; start >/dev/null 2>&1
# review_mode=on の 1 段目は design_review → design の順なので、design の spec は 2 本目
dsp=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log" | tail -1)
drv=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log" | head -1)
design_done; : > "$ORCA_STUB_DIR/calls.log"; exec_phase >/dev/null 2>&1
specs=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log")
xrv=$(head -1 <<<"$specs"); xsp=$(tail -1 <<<"$specs")
miss=""
[[ "$dsp" == *'review-plan:'* ]] || miss="$miss [design-label]"
[[ "$dsp" == *'plan-round-<n>-request.md'* ]] || miss="$miss [design-file]"
[[ "$drv" == *'plan-round-<n>-findings.md'* ]] || miss="$miss [design-reviewer-file]"
[[ "$drv" == *'--to design'* ]] || miss="$miss [design-reviewer-target]"
[[ "$xsp" == *'review-code:'* ]] || miss="$miss [exec-label]"
[[ "$xsp" == *'code-round-<n>-request.md'* ]] || miss="$miss [exec-file]"
[[ "$xrv" == *'code-round-<n>-findings.md'* ]] || miss="$miss [exec-reviewer-file]"
[[ "$xrv" == *'--to exec'* ]] || miss="$miss [exec-reviewer-target]"
[[ -z "$miss" ]] && ok "ST59 役ごとにラベルとファイル名を分ける" || fail "ST59:$miss"
teardown

# ST60: ★ **spec に渡すコマンドが、そのまま shell で動く形になっていること。**
#       ヒアドキュメントとダブルクォート文字列でエスケープの段数が違うので、片方だけ 1 段多いと
#       `"\$ORCA_TERMINAL_HANDLE"` のような**展開されない変数**や、行末に `\\` が並んだ**壊れた継続行**が
#       worker へ渡る。★ **spec は複数行なので、1 行ずつではなく spec 全体を見る**（以前の版は `read` で
#       1 行ずつ読んでいたので、行をまたぐ `\\` + 改行を一度も検出できなかった。2026-09-24 に design の
#       レビュー手順で 3 件見つかった: 行末の `\\`、描画時に展開された親の handle（`"\term_..."`）、
#       レビュー手順の最後の行と次の段落が改行なしで繋がる）
setup; four_roles; start >/dev/null 2>&1; design_done; exec_phase >/dev/null 2>&1
bad=""; n=0
while IFS= read -r -d $'\036' sp; do
  n=$((n + 1))
  [[ "$sp" == *'\$ORCA_TERMINAL_HANDLE'* ]] && bad="$bad [escaped-var]"
  [[ "$sp" == *'\\'$'\n'* ]] && bad="$bad [double-continuation]"
  [[ "$sp" == *'--terminal "\'* ]] && bad="$bad [expanded-handle]"
  if [[ "$sp" == *"the work is finished'"* && "$sp" != *"the work is finished'"$'\n\n'* ]]; then
    bad="$bad [glued-paragraph]"
  fi
  # 依頼側のレビュー手順は、worker 自身のメールボックスを待つ（親の handle を埋め込まない）
  if [[ "$sp" == *'REVIEW PROTOCOL'* && "$sp" != *'await-mail.ts'*' --terminal <handle> \'$'\n'* ]]; then
    bad="$bad [own-mailbox]"
  fi
  # ★ 2026-10-01: codex の shell_environment_policy.inherit=core で env が落ち、exec がレビュー依頼を
  #   送れず UNREVIEWED で受理された。**worker の command は env の handle に頼らない** — preamble の
  #   handle を明示して渡す（orca-send は --from、completion await は --terminal）
  [[ "$sp" == *'ORCA_TERMINAL_HANDLE'* ]] && bad="$bad [env-handle]"
  [[ "$sp" == *'--role-dir '*' --terminal <handle> await'* ]] || bad="$bad [await-handle]"
  [[ "$(grep -c -- '--from <handle> --to ' <<<"$sp")" -eq "$(grep -c 'orca-send.ts' <<<"$sp")" ]] \
    || bad="$bad [send-handle]"
done < <(awk -v RS='\037' 'prev == "--spec" { printf "%s\036", $0 } { prev = $0 }' "$ORCA_STUB_DIR/argv.log")
[[ "$n" -eq 4 && -z "$bad" ]] && ok "ST60 spec のコマンドがそのまま動く形になっている" || fail "ST60 (n=$n):$bad"
teardown
# ST61: 既定 (direct) では取りかかり方の指示を足さない — **現行の挙動を変えない**。
setup; start >/dev/null 2>&1
sp=$(spec)
[[ "$sp" != *'superpowers:brainstorming'* ]] && [[ "$sp" != *'Decide the approach before'* ]] \
  && ok "ST61 direct は指示を足さない" || fail "ST61"; teardown

# ST62: brainstorm × ask_via=parent は superpowers の skill を名指しし、**質問の出し方まで指定する**。
#       worker は質問を印字して止まるのではなく `orchestration ask` を使い、親は
#       `orchestration reply` で答える。既定の terminal は ST109 が固定する
setup
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"; printf '%s\n' '{"design_mode":"brainstorm","ask_via":"parent"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
start >/dev/null 2>&1; sp=$(spec); miss=""
[[ "$sp" == *'superpowers:brainstorming'* ]] || miss="$miss [skill]"
[[ "$sp" == *'orchestration ask'* ]] || miss="$miss [ask]"
[[ "$sp" == *'not by printing a question and stopping'* ]] || miss="$miss [no-print]"
[[ "$sp" == *'one question at a time'* ]] || miss="$miss [one-at-a-time]"
[[ "$sp" == *'ask once'* ]] && miss="$miss [ask-once-present]"
[[ "$sp" == *'superpowers:writing-plans'* ]] || miss="$miss [writing-plans]"
[[ "$sp" == *'not installed'* ]] || miss="$miss [degrade]"
[[ -z "$miss" ]] && ok "ST62 brainstorm の指示" || fail "ST62:$miss"; teardown

# ST63: ★ **`ask` は許し、escalation は許さない。**親には `reply` の口があるが
#       escalation を処理する口が無い（実測: 親の queue を永久に塞いだ）。
#       direct の spec は ask を勧めない（尋ねる相手が居る前提を作らない）。
setup; start >/dev/null 2>&1; sp=$(spec); miss=""
[[ "$sp" == *'Do not send escalations'* ]] || miss="$miss [no-escalation]"
[[ "$sp" == *'when this task told you to ask'* ]] || miss="$miss [conditional-ask]"
[[ -z "$miss" ]] && ok "ST63 ask は条件付きで許し escalation は許さない" || fail "ST63:$miss"; teardown

# ST64: plan は「触る前に手順を決めて記録せよ」と言う。
setup
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"; printf '%s\n' '{"design_mode":"plan"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
start >/dev/null 2>&1
[[ "$(spec)" == *'Decide the approach before you touch anything'* ]] \
  && ok "ST64 plan の指示" || fail "ST64"; teardown

# ST65: ★ **取りかかり方の指示は design にだけ載る。**exec は計画に従う役であり、
#       reviewer は何も作らない。両方に載せると誰が決めるのか分からなくなる。
setup; review_on
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
printf '%s\n' '{"review_mode":"on","phase_b":"on","design_mode":"brainstorm"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
start >/dev/null 2>&1; design_done; printf 'plan\n' > "$R/.dispatch/s/plan.md"
drv=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log" | head -1)
: > "$ORCA_STUB_DIR/calls.log"; exec_phase >/dev/null 2>&1
xs=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log")
[[ "$drv" != *'superpowers:brainstorming'* ]] && [[ "$xs" != *'superpowers:brainstorming'* ]] \
  && ok "ST65 取りかかり方の指示は design にだけ" || fail "ST65"; teardown

# ── 待ち方（途中で止まらないこと）────────────────────────────────────────
# ★ **2026-09-10 の停止の本体がここだった。**旧 STATUS PROTOCOL は merge_ready を送った
#   あと "End your turn here" と worker にターンを閉じさせ、"When you are woken" と
#   続けていた。だが `orchestration send` はメールボックスに入れるだけで**アイドルな
#   worker を起こさない** — 1 Run の 4 worker 全員が未読のまま停止した。

# ST66: ★ **ターンを閉じさせない。**この 1 行が入っていた時期の dispatch は必ず止まる。
setup; start >/dev/null 2>&1; sp=$(spec)
[[ "$sp" != *'End your turn here'* ]] \
  && ok "ST66 待つためにターンを閉じさせない" || fail "ST66"; teardown

# ST67: 完了の待機は `completion.ts await` の呼び直しで、その 3 つの答えが spec に載る。
#      **`expired` は載せない** — worker は自分の時計で待機をやめない。
setup; start >/dev/null 2>&1; sp=$(spec); miss=""
for w in 'completion.ts --role-dir' ' await' 'accepted' 'remediation' 'waiting'; do
  [[ "$sp" == *"$w"* ]] || miss="$miss [$w]"; done
[[ "$sp" == *'expired'* ]] && miss="$miss [expired-present]"
[[ -z "$miss" ]] && ok "ST67 await の 3 つの答えが載る" || fail "ST67:$miss"; teardown

# ST68: ★ **`waiting` は呼び直す指示とセットでなければ意味が無い。**「もう一度呼べ」を
#      書かないと、agent は 1 回空振りしただけで自分の判断で降りる。
setup; start >/dev/null 2>&1; sp=$(spec)
[[ "$sp" == *'Run it again'* ]] \
  && ok "ST68 空振りは呼び直させる" || fail "ST68"; teardown

# ST69: レビューの待機にも同じ歯止めを置く（依頼側・reviewer 側の両方）。
setup; review_on; start >/dev/null 2>&1
specs=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log")
rv=$(head -1 <<<"$specs"); dz=$(tail -1 <<<"$specs")
[[ "$rv" == *'Do not end your turn'* ]] && [[ "$dz" == *'Do not end your turn'* ]] \
  && ok "ST69 レビューの待機も閉じさせない" || fail "ST69"; teardown

# ST70: ★ **shell 変数が turn をまたいで生き残る前提を置かない。**worker の bash 呼び出しは
#      1 回ごとに別の shell である。`NONCE=$(... prepare)` を C で置いて D で
#      `$NONCE` を参照する形は、C と D を別々に実行した瞬間に **nonce の無い merge_ready**
#      になり、親が「nonce が無い」と言って **batch ごと詰まる**。記録から読み直させる。
setup; start >/dev/null 2>&1; sp=$(spec)
[[ "$sp" != *'NONCE'* ]] && [[ "$sp" == *' nonce'* ]] \
  && ok "ST70 nonce は記録から読み直す" || fail "ST70"; teardown

# ST71: ★ **判定に使う文字列がそのまま届くこと。**design の spec は二重引用符の中で
#      組み立てられるので、バックティックの escape を 1 つ間違えると「バックスラッシュ +
#      コマンド置換の開始」と読まれ、`review-verdict:` と `VERDICT: approved` が**指示文
#      から消える**（実測 2026-09-10）。消えると design は verdict を判定できない。
setup; review_on; start >/dev/null 2>&1
dz=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log" | tail -1); miss=""
for w in '`review-verdict:`' '`VERDICT: approved`'; do
  [[ "$dz" == *"$w"* ]] || miss="$miss [$w]"; done
[[ "$dz" != *'\`'* ]] || miss="$miss [escaped-backtick-leaked]"
[[ -z "$miss" ]] && ok "ST71 判定文字列がそのまま載る" || fail "ST71:$miss"; teardown


# ST72: ★ **レビューの待機は `await-mail.ts` で件名を待ち切る。`--peek --wait` を直接打たせない。**`--peek` は
#       既読にしないので前の round のメッセージが未読で残り、`--wait` がすぐ返る。2026-12-08、notes-app の
#       task-b-2 の design は round 2 の verdict を待てず、前景の sleep を禁じられた Claude Code で
#       「数秒置いて呼び直す」を守れずに空回りした。`waiter_exists` の再試行も helper が受け持つ（AM 系）
setup
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
printf '%s\n' '{"review_mode":"on","phase_b":"on"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
start >/dev/null 2>&1; design_done
exec_phase >/dev/null 2>&1
# ★ spec は複数行なので **1 本の文字列として見る**。行ごとに読むと、同じ段落の
#   別の行に在る 2 つの目印が決して同時に一致しない
specs=$(awk -v RS='\037' 'prev == "--spec" { print } { prev = $0 }' "$ORCA_STUB_DIR/argv.log")
miss=""
[[ "$specs" == *'--peek --wait'* ]] && miss="$miss [direct-peek-wait]"
grep -cE "await-mail\.ts'? --terminal <handle>" <<<"$specs" >/dev/null || miss="$miss [helper]"
[[ "$specs" == *"--subject 'review-verdict: round <n>' --subject 'review-skipped:'"* ]] || miss="$miss [requester]"
[[ "$specs" == *"--subject 'review-plan: round <n>' --subject 'abort-reviewer:'"* ]] || miss="$miss [plan-reviewer]"
[[ "$specs" == *"--subject 'review-code: round <n>' --subject 'abort-reviewer:'"* ]] || miss="$miss [code-reviewer]"
[[ "$specs" == *'wait a few seconds'* ]] && miss="$miss [sleep-asked]"
[[ "$specs" == *'only a `review-skipped:` message justifies it'* ]] || miss="$miss [worker-skip]"
[[ -z "$miss" ]] && ok "ST72 レビューの待機は await-mail.ts で待ち切る" || fail "ST72:$miss"; teardown

# ── worktree の基点 ──────────────────────────────────────────────────────
# ★ **`worktree create` に基点を渡す口が無い。**基点を決めるのは Orca であり、実測では
#   先のタスクを親へ取り込んで HEAD が進んだあとに切った worktree が、取り込み前の base の
#   ままだった。そこで実装させると、既に入っている変更を知らないまま働くので持ち帰りで衝突する。
advance() {   # 親 checkout を 1 commit 進める
  printf 'more\n' >> "$R/README.md"; git -C "$R" add -A
  git -C "$R" -c user.email=t@e -c user.name=t commit -q -m advance
}

# ST73: 親が進んでいたら、作った worktree を親の HEAD まで早送りしてから起動する。
setup; advance
start >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && "$(git -C "$WT" rev-parse HEAD)" == "$(git -C "$R" rev-parse HEAD)" ]] \
  && ok "ST73 古い基点を親の HEAD まで早送りする" \
  || fail "ST73 (rc=$rc wt=$(git -C "$WT" rev-parse --short HEAD) rr=$(git -C "$R" rev-parse --short HEAD))"
teardown

# ST74: **祖先関係が無ければ混ぜない。**別の歴史を早送りで繋ぐことはできない。
setup
printf 'theirs\n' > "$WT/OTHER.md"; git -C "$WT" add -A
git -C "$WT" -c user.email=t@e -c user.name=t commit -q -m diverge
advance
out=$(start 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *"unrelated to the parent checkout"* ]] \
  && grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST74 別の歴史では起動せず、作った worktree を戻す" || fail "ST74 (rc=$rc out=$out)"
teardown

# ST75: **一致していれば何もしない。**正常な起動に余計な操作を足さない。
setup; out=$(start 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" != *"fast-forwarded"* ]] \
  && ok "ST75 一致していれば触らない" || fail "ST75 (rc=$rc out=$out)"
teardown

# ★ **`worktree create` は最初の端末（空のシェル）を必ず 1 枚作る**（実測 2026-09-19）。
#   worker-start は既存 worktree に agent 端末を**別に**作るので、閉じないと空端末が残る。
#   receipt は handle を返さない（startupTerminal=null）ので、worker-start の前に列挙する。
startup_term() { echo '{"ok":true,"result":{"terminals":[{"handle":"term_s"}]}}' > "$ORCA_STUB_DIR/terminal_list"; }
closes() { grep 'terminal close' "$ORCA_STUB_DIR/calls.log" | head -1; }

# ST76: 作った worktree の空端末を、worker が ready になった後にペイン単位で閉じる。
#       `--tab` は付けない — agent が同じタブに split で置かれる設定だと agent ごと閉じる
setup; startup_term; start >/dev/null 2>&1; rc=$?
c=$(closes); ws_n=$(grep -n 'worker-start' "$ORCA_STUB_DIR/calls.log" | head -1 | cut -d: -f1)
cl_n=$(grep -n 'terminal close' "$ORCA_STUB_DIR/calls.log" | head -1 | cut -d: -f1)
[[ "$rc" -eq 0 && "$c" == *term_s* && "$c" != *--tab* && -n "$cl_n" && "$cl_n" -gt "$ws_n" ]] \
  && ok "ST76 空の最初の端末を worker-start の後に閉じる" || fail "ST76 (rc=$rc close=$c)"; teardown

# ST77: **再利用した worktree の端末には触らない。**人が使っている端末かもしれない
setup; reuse_fixture; startup_term; start >/dev/null 2>&1
[[ -z "$(closes)" ]] && ok "ST77 再利用 worktree の端末は閉じない" || fail "ST77 ($(closes))"; teardown

# ST78: **setup=run では閉じない。**setup hook がどの端末で走るかを証明できない
setup; startup_term
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"; printf '%s\n' '{"setup":"run"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
printf '{"ok":true,"result":{"worktree":{"id":"wt_1","path":"%s","branch":"refs/heads/orca/s"},"setup":{"state":"succeeded"}}}\n' \
  "$WT" > "$ORCA_STUB_DIR/worktree_create"
start >/dev/null 2>&1
[[ -z "$(closes)" ]] && ok "ST78 setup=run では閉じない" || fail "ST78 ($(closes))"; teardown

# ST79: **1 枚でなければ閉じない。**repo 設定のタブ等と区別できない。列挙失敗も同じ
setup; echo '{"ok":true,"result":{"terminals":[{"handle":"term_s"},{"handle":"term_t"}]}}' \
  > "$ORCA_STUB_DIR/terminal_list"; start >/dev/null 2>&1; a=$(closes); teardown
setup; echo 1 > "$ORCA_STUB_DIR/terminal_list.rc"; start >/dev/null 2>&1; b=$(closes)
[[ -z "$a" && -z "$b" ]] && ok "ST79 1 枚と確定できなければ閉じない" || fail "ST79 (a=$a b=$b)"; teardown

# ST80: **閉じられなくても dispatch は成功のまま。**見た目の問題で worker を失敗扱いにしない
setup; startup_term; echo 1 > "$ORCA_STUB_DIR/terminal_close.rc"; out=$(start 2>&1); rc=$?
[[ "$rc" -eq 0 && -n "$(closes)" && "$out" == *"could not close"* ]] \
  && jq -e '.roles.design.dispatch == "ctx_x"' "$R/.dispatch/s/workers.json" >/dev/null 2>&1 \
  && ok "ST80 close 失敗でも成功を返す" || fail "ST80 (rc=$rc out=$out)"; teardown

# ST81: ★ **exec 段のやり直しで exec_review を二重に起こさない。**exec_review が起きたあと
#       exec の worktree create だけが落ちた（実測 2026-09-19）。やり直しが exec_review から
#       起こし直すと、先に起きた reviewer が workers.json から外れて取り残される。
setup; four_roles; start >/dev/null 2>&1; design_done
cat > "$ORCA_STUB_DIR/worktree_create.hook" <<HOOK
#!/usr/bin/env bash
n=\$(cat "$ORCA_STUB_DIR/frn" 2>/dev/null || echo 0); n=\$((n+1)); echo "\$n" > "$ORCA_STUB_DIR/frn"
rm -f "$ORCA_STUB_DIR/worktree_create.rc"
if [ "\$n" = 4 ]; then
  printf '{"ok":false,"error":{"code":"git_failed","message":"boom"}}\n' > "$ORCA_STUB_DIR/worktree_create"
  echo 1 > "$ORCA_STUB_DIR/worktree_create.rc"; exit 0
fi
[ "\$n" -gt 4 ] && n=4
eval "p=\\\$W\$n"
printf '{"ok":true,"result":{"worktree":{"id":"wt_%s","path":"%s","branch":"refs/heads/orca/s-%s"}}}\n' "\$n" "\$p" "\$n" > "$ORCA_STUB_DIR/worktree_create"
HOOK
exec_phase >/dev/null 2>&1; rc1=$?
: > "$ORCA_STUB_DIR/calls.log"
out=$(exec_phase 2>&1); rc2=$?
w="$R/.dispatch/s/workers.json"
[[ "$rc1" -eq 1 && "$rc2" -eq 0 ]] \
  && [[ "$(grep -c 'worker-start' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && [[ "$(grep -c 'worktree create' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && [[ "$(jq -r '.roles.exec_review.worktree_id' "$w")" == wt_3 ]] \
  && [[ "$(jq -r '.roles.exec.worktree_id' "$w")" == wt_4 ]] \
  && [[ "$out" == *'exec_review has already started'* ]] \
  && ok "ST81 exec 段のやり直しは exec だけを起こす" || fail "ST81 (rc1=$rc1 rc2=$rc2) $out"
teardown

# ST82: **worktree create の失敗理由を言う。**rc だけでは原因が残らない（実測 2026-09-19:
#       stderr を捨てていたので、何が起きたかを誰も読めなかった）。
setup
echo '{"ok":false,"error":{"code":"git_failed","message":"boom"}}' > "$ORCA_STUB_DIR/worktree_create"
echo 1 > "$ORCA_STUB_DIR/worktree_create.rc"
out=$(start 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'worktree create failed for design (rc=1); git_failed: boom'* ]] \
  && ok "ST82 worktree create の失敗理由を出す" || fail "ST82 (rc=$rc) $out"; teardown

# --- runtime_unavailable の後で現れた worktree (実測 2026-09-19、3 回続けて) ---
settle_fast() { export ORCA_CREATE_SETTLE_SECS=3 ORCA_CREATE_SETTLE_INTERVAL=1; }
unavailable() {
  echo '{"ok":false,"error":{"code":"runtime_unavailable","message":"The Orca runtime closed the connection before responding."}}' \
    > "$ORCA_STUB_DIR/worktree_create"
  echo 1 > "$ORCA_STUB_DIR/worktree_create.rc"
}
# 1 回目の list（作る前の確認）は空、2 回目以降は後から現れた worktree を返す
late_list() {
  cat > "$ORCA_STUB_DIR/worktree_list.hook" <<HOOK
#!/usr/bin/env bash
n=\$(cat "$ORCA_STUB_DIR/ln" 2>/dev/null || echo 0); n=\$((n+1)); echo "\$n" > "$ORCA_STUB_DIR/ln"
if [ "\$n" -ge 2 ]; then
  printf '{"ok":true,"result":{"worktrees":[{"id":"wt_late","displayName":"s","path":"%s","branch":"refs/heads/orca/s"}]}}\n' "$WT" > "$ORCA_STUB_DIR/worktree_list"
fi
HOOK
  chmod +x "$ORCA_STUB_DIR/worktree_list.hook"
}

# ST83: ★ **接続が切れても、Orca が作り終えた worktree は自分のものとして使う。**作る前に
#       同名が無いことを確かめてあるので、後から現れたものはこの呼び出しが作ったものである。
setup; settle_fast; unavailable; late_list
out=$(start 2>&1); rc=$?
w="$R/.dispatch/s/workers.json"
[[ "$rc" -eq 0 && "$out" == *'adopting it'* ]] \
  && [[ "$(jq -r '.roles.design.worktree_id' "$w")" == wt_late ]] \
  && [[ "$(jq -r '.roles.design.worktree_created_by_this_run' "$w")" == true ]] \
  && grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST83 runtime_unavailable の後に現れた worktree を使う" || fail "ST83 (rc=$rc) $out"
teardown

# ST84: 待っても現れなければ、今までどおり起動しない。
setup; settle_fast; unavailable
out=$(start 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'runtime_unavailable'* && "$out" == *'did not appear'* ]] \
  && ! grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST84 現れなければ起動しない" || fail "ST84 (rc=$rc) $out"; teardown

# ST85: ★ **setup=run では拾わない。**receipt が無いので setup hook の成否を証明できない。
#       拾った worktree は消さずに残す（Orca が作り終えたものを勝手に消さない）。
setup; settle_fast; unavailable; late_list
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"; printf '%s\n' '{"setup":"run"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
out=$(start 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'cannot verify'* && "$out" == *'KEPT'* ]] \
  && ! grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ! grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST85 setup=run では拾わず残す" || fail "ST85 (rc=$rc) $out"; teardown

# ST86: 接続切れ以外の失敗は待たない（作れなかったと Orca が答えている）。
setup; settle_fast
echo '{"ok":false,"error":{"code":"git_failed","message":"boom"}}' > "$ORCA_STUB_DIR/worktree_create"
echo 1 > "$ORCA_STUB_DIR/worktree_create.rc"
start >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 && "$(grep -c 'worktree list' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && ok "ST86 接続切れ以外の失敗では待たない" || fail "ST86 (rc=$rc)"; teardown
unset ORCA_CREATE_SETTLE_SECS ORCA_CREATE_SETTLE_INTERVAL

# --- design 段の再開 ---
resume() { node "$P/bin/orca-start.ts" --slug s --repo-root "$R" --resume "$@"; }

# ST87: ★ **design 段を再開できる。**reviewer が起きたあと design の起動だけが落ちると、
#       status dir が残るので同じ slug では始め直せない（実測 2026-09-19）。--resume は
#       記録済みの依頼と Run を使い、dispatch の無い役だけを起こす。
setup; review_on
cat > "$ORCA_STUB_DIR/worktree_create.hook" <<HOOK
#!/usr/bin/env bash
n=\$(cat "$ORCA_STUB_DIR/n" 2>/dev/null || echo 0); n=\$((n+1)); echo "\$n" > "$ORCA_STUB_DIR/n"
rm -f "$ORCA_STUB_DIR/worktree_create.rc"
case "\$n" in
  1) printf '{"ok":true,"result":{"worktree":{"id":"wt_r","path":"%s","branch":"refs/heads/orca/s-review"}}}\n' "$WT2" > "$ORCA_STUB_DIR/worktree_create" ;;
  2) printf '{"ok":false,"error":{"code":"git_failed","message":"boom"}}\n' > "$ORCA_STUB_DIR/worktree_create"
     echo 1 > "$ORCA_STUB_DIR/worktree_create.rc" ;;
  *) printf '{"ok":true,"result":{"worktree":{"id":"wt_1","path":"%s","branch":"refs/heads/orca/s"}}}\n' "$WT" > "$ORCA_STUB_DIR/worktree_create" ;;
esac
HOOK
start >/dev/null 2>&1; rc1=$?
req_before=$(cat "$R/.dispatch/s/request.md")
: > "$ORCA_STUB_DIR/calls.log"
out=$(resume 2>&1); rc2=$?
w="$R/.dispatch/s/workers.json"
[[ "$rc1" -eq 1 && "$rc2" -eq 0 ]] \
  && [[ "$(ws_lines | wc -l)" -eq 1 && "$(ws_lines)" == *'id:wt_1'* ]] \
  && [[ "$(jq -r '.roles.design_review.worktree_id' "$w")" == wt_r ]] \
  && [[ "$(jq -r '.roles.design.worktree_id' "$w")" == wt_1 ]] \
  && [[ "$(cat "$R/.dispatch/s/request.md")" == "$req_before" ]] \
  && ! grep -qE 'run-create|run-current' "$ORCA_STUB_DIR/calls.log" \
  && [[ "$out" == *'design_review has already started'* ]] \
  && ok "ST87 --resume は dispatch の無い役だけを起こす" || fail "ST87 (rc1=$rc1 rc2=$rc2) $out"
teardown

# ST88: 再開するものが無ければ何も起こさない。design が起動済み / status dir が無い /
#       exec 段に付けた、のいずれでも止まる。
setup; out=$(resume 2>&1); rc=$?
a=""; [[ "$rc" -eq 1 && "$out" == *'nothing to resume'* ]] && a=y; teardown
setup; start >/dev/null 2>&1; : > "$ORCA_STUB_DIR/calls.log"
out=$(resume 2>&1); rc=$?
b=""; [[ "$rc" -eq 1 && "$out" == *'design role has already started'* ]] \
  && ! grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" && b=y
out=$(resume --phase exec 2>&1); rc=$?
c=""; [[ "$rc" -eq 2 ]] && c=y
[[ -n "$a" && -n "$b" && -n "$c" ]] && ok "ST88 再開するものが無ければ止まる" || fail "ST88 (a=$a b=$b c=$c)"
teardown

# ST89: ★ **子に待機の期限を持たせない。**2026-09-23: design が brainstorm でユーザーの回答を
#      待つ間に、reviewer が「1 時間依頼なし」で自分から終了し、レビューが付かなかった。
setup; review_on; start >/dev/null 2>&1
specs=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log")
rv=$(head -1 <<<"$specs"); dz=$(tail -1 <<<"$specs"); bad=""
for s in "$rv" "$dz"; do
  for w in 'six times' 'one hour' 'another hour' '24 hours'; do
    [[ "$s" == *"$w"* ]] && bad="$bad [$w]"; done
  [[ "$s" == *'no time limit'* ]] || bad="$bad [no-time-limit]"
done
[[ -z "$bad" ]] && ok "ST89 待機に期限を書かない" || fail "ST89:$bad"; teardown

# ST90: 依頼側は `review-skipped:` を「reviewer が止められた」と読み、レビュー無しで進む。
setup; review_on; start >/dev/null 2>&1
dz=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log" | tail -1)
[[ "$dz" == *'review-skipped:'* && "$dz" == *'Skip step 7'* ]] \
  && ok "ST90 review-skipped の扱いが載る" || fail "ST90"; teardown

# ST91: 取り込み方は起動時に workers.json へ記録する。省略すれば設定値（既定 merge）
setup; start --integration pr >/dev/null 2>&1
a=$(jq -r '.integration // empty' "$R/.dispatch/s/workers.json" 2>/dev/null); teardown
setup; start >/dev/null 2>&1
b=$(jq -r '.integration // empty' "$R/.dispatch/s/workers.json" 2>/dev/null); teardown
[[ "$a" == pr && "$b" == merge ]] && ok "ST91 取り込み方を記録する" || fail "ST91 (a=$a b=$b)"

# ST92: ★ **続きの起動で取り込み方を変えさせない。**記録と違う値で 2 段目を起こすと、merge と PR が食い違う
setup; phase_b_on; start >/dev/null 2>&1; design_done
exec_phase --integration pr >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 2 && "$(jq -r '.integration' "$R/.dispatch/s/workers.json")" == merge ]] \
  && ok "ST92 続きの起動は取り込み方を受け取らない" || fail "ST92 (rc=$rc)"; teardown

# ST93: 不正な値では何も作らない（設定の解決で止まる）
setup; start --integration squash >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 ]] && ! grep -q 'worktree create\|worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST93 不正な取り込み方で何も作らない" || fail "ST93 (rc=$rc)"; teardown

# ── brainstorm は brainstorming → writing-plans の順（2026-09-23: writing-plans を呼ばず、
#    spec と plan を混ぜた plan.md を 1 本書いて終えた）──
bs_config() {   # $1=phase_b
  mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
  printf '{"phase_b":"%s","design_mode":"brainstorm"}\n' "$1" > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
}

# ST94: phase_b=on は spec.md と plan.md を status dir に書いて終える。skill の保存先と commit を上書きする
setup; phase_b_on; bs_config on; start >/dev/null 2>&1; sp=$(spec); miss=""
for w in 'superpowers:brainstorming' 'superpowers:writing-plans' "$R/.dispatch/s/spec.md" \
         "$R/.dispatch/s/plan.md" 'not under docs/' 'commit nothing' 'Stop once the plan is written' \
         "apart from $R/.dispatch/s/spec.md"; do
  [[ "$sp" == *"$w"* ]] || miss="$miss [$w]"; done
[[ "$sp" == *'subagent-driven-development'* ]] && miss="$miss [builds]"
[[ -z "$miss" ]] && ok "ST94 brainstorm × phase_b=on は計画まで" || fail "ST94:$miss"; teardown

# ST95: phase_b=off は計画のあと Subagent-driven で実装し、実行方法を尋ねない
setup; bs_config off; start >/dev/null 2>&1; sp=$(spec); miss=""
for w in 'superpowers:writing-plans' 'superpowers:subagent-driven-development' \
         'commit the work on this branch' 'Do not ask how to execute'; do
  [[ "$sp" == *"$w"* ]] || miss="$miss [$w]"; done
[[ -z "$miss" ]] && ok "ST95 brainstorm × phase_b=off は Subagent-driven で作る" || fail "ST95:$miss"; teardown

# ST96: ★ **writing-plans は brainstorm だけ。**direct（--issue の既定）と plan は phase_b=on でも今のまま
bad=""
for m in direct plan; do
  setup; phase_b_on
  printf '{"phase_b":"on","design_mode":"%s"}\n' "$m" > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
  start >/dev/null 2>&1; sp=$(spec)
  [[ "$sp" == *'writing-plans'* || "$sp" == *'spec.md'* ]] && bad="$bad [$m]"
  [[ "$sp" == *'PLAN ONLY'* ]] || bad="$bad [$m:plan-only]"
  teardown
done
[[ -z "$bad" ]] && ok "ST96 direct と plan は writing-plans を呼ばない" || fail "ST96:$bad"

# ST97: exec は spec.md があれば読む。skill は名指ししない
setup; phase_b_on; bs_config on; start >/dev/null 2>&1; design_done
: > "$ORCA_STUB_DIR/calls.log"; exec_phase >/dev/null 2>&1
xs=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log" | tail -1); miss=""
[[ "$xs" == *"$R/.dispatch/s/spec.md"* ]] || miss="$miss [spec]"
[[ "$xs" == *'superpowers:'* ]] && miss="$miss [skill]"
[[ -z "$miss" ]] && ok "ST97 exec は spec.md を読む" || fail "ST97:$miss"; teardown

# ST98: 共通の STATUS PROTOCOL も「1 回にまとめて尋ねよ」と言わない
setup; start >/dev/null 2>&1
[[ "$(spec)" != *'Ask once'* ]] && ok "ST98 ask を 1 回に縛らない" || fail "ST98"; teardown

# ST99: ★ **phase_b=off の brainstorm は finishing-a-development-branch を走らせない。**Subagent-driven は
#      最後にそれを呼び、merge / PR / 破棄を尋ねる。取り込み方は Step 1b でユーザーが選んでおり、
#      取り込むのは親である。phase_b=on は実装しないので書かない
setup; bs_config off; start >/dev/null 2>&1; sp=$(spec); miss=""
for w in 'Do not run' 'superpowers:finishing-a-development-branch' 'stop after committing; the parent brings the branch home'; do
  [[ "$sp" == *"$w"* ]] || miss="$miss [$w]"; done
teardown
setup; phase_b_on; bs_config on; start >/dev/null 2>&1
[[ "$(spec)" == *'finishing-a-development-branch'* ]] && miss="$miss [phase_b=on]"
[[ -z "$miss" ]] && ok "ST99 brainstorm は取り込みを親に残す" || fail "ST99:$miss"; teardown

# ST100: ★ **起動が終わらなかった exec を「もう起きている」と言わない。**やり直す口（orca-recover.ts）を
#        名指しする（2026-09-23 の P1 の dispatch: worker-start が terminal_handle_stale で failed を返し、
#        exec を起こし直す手段が無かった）。自分では何も起こさない
setup; phase_b_on; start >/dev/null 2>&1; design_done
echo 1 > "$ORCA_STUB_DIR/orchestration_worker-start.rc"
echo '{"ok":false,"result":{"state":"failed","dispatchId":"ctx_e"}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
exec_phase >/dev/null 2>&1
: > "$ORCA_STUB_DIR/calls.log"
out=$(exec_phase 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'the exec start did not complete'* && "$out" == *'orca-recover.ts --status-dir'* \
   && "$out" == *'--role exec'* && "$out" != *'already started'* ]] \
  && ! grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST100 起動が終わらなかった exec はやり直しの口を名指しする" || fail "ST100 (rc=$rc) $out"
teardown

# ST101: 起動が終わらなかった design も同じ（--resume は「もう起きている」ではなく回復を名指しする）
setup
echo 1 > "$ORCA_STUB_DIR/orchestration_worker-start.rc"
echo '{"ok":false,"result":{"state":"failed","dispatchId":"ctx_x"}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
start >/dev/null 2>&1
: > "$ORCA_STUB_DIR/calls.log"
out=$(resume 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'the design start did not complete'* && "$out" == *'--role design'* ]] \
  && ! grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST101 起動が終わらなかった design は回復を名指しする" || fail "ST101 (rc=$rc) $out"
teardown

# ST102: ★ **ready にならなかった起動には `start_incomplete` の印を付ける。**次の回復（orca-recover.ts）は、
#        役の status や古い completion より先にこの印で「最新の試行が起きていない」を読む。ready になった起動には付けない
setup; echo 1 > "$ORCA_STUB_DIR/orchestration_worker-start.rc"
echo '{"ok":false,"result":{"state":"failed","dispatchId":"ctx_x"}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
start >/dev/null 2>&1
a=$(jq -r '.roles.design.start_incomplete // "absent"' "$R/.dispatch/s/workers.json"); teardown
setup; start >/dev/null 2>&1
b=$(jq -r '.roles.design.start_incomplete // "absent"' "$R/.dispatch/s/workers.json")
[[ "$a" == true && "$b" == absent ]] && ok "ST102 ready にならなかった起動に印を付ける" || fail "ST102 ($a/$b)"; teardown

# ST103: ★ request 本文の置換は文字列をそのまま渡す。replaceAll の置換文字列は $& / $$ / $' / $` を解釈する。
setup
cat > "$REQ" <<'REQUEST'
REQUEST-TOKENS: $'\n' $$ $& $`
REQUEST
expected=$(cat "$REQ")
start >/dev/null 2>&1
sp=$(awk -v RS='\037' 'prev == "--spec" { print $0; exit } { prev = $0 }' "$ORCA_STUB_DIR/argv.log")
[[ "$sp" == *"$expected"* ]] && ok "ST103 依頼文のドル記号をそのまま渡す" || fail "ST103 依頼文が書き換わった"; teardown

# ST104: ★ **codex がフォルダの信頼を求めて止まった起動は、解き方をその場で言う。**2026-09-24 の web-platform:
#        起動が agent-trust-workspace で failed になり、worker-show を読むまで原因が分からなかった。codex は信頼を
#        worktree ではなく本体の checkout の root に記録する（resolve_root_git_project_for_trust）ので、そこを名指しする
setup; echo 1 > "$ORCA_STUB_DIR/orchestration_worker-start.rc"
echo '{"ok":false,"result":{"state":"failed","dispatchId":"ctx_x"}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
echo '{"ok":true,"result":{"worker":{"state":"failed","agentTerminalHandle":"term_w","lastError":"Agent startup blocked: agent-trust-workspace"},"dispatch":{"status":"failed"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
out=$(start 2>&1); rc=$?
root=$(dirname "$(git -C "$WT" rev-parse --path-format=absolute --git-common-dir)")
[[ "$rc" -eq 1 && "$root" != "$WT" && "$out" == *"[projects.\"$root\"]"* && "$out" == *'trust_level = "trusted"'* \
   && "$out" == *'term_w'* && "$out" == *'orca-recover.ts --status-dir'* && "$out" == *'--role design'* ]] \
  && ok "ST104 信頼で止まった起動は本体の checkout を名指しして案内する" || fail "ST104 (rc=$rc root=$root) $out"
teardown

# ST105: ふつうの起動失敗には信頼の案内を出さない
setup; echo 1 > "$ORCA_STUB_DIR/orchestration_worker-start.rc"
echo '{"ok":false,"result":{"state":"failed","dispatchId":"ctx_x"}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
out=$(start 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'did not report ready'* && "$out" != *'trust_level'* ]] \
  && ok "ST105 ふつうの起動失敗には信頼の案内を出さない" || fail "ST105 (rc=$rc) $out"
teardown

# ST106: ready を返さなくても、Orca が示す端末を dispatch とともに記録する
setup
echo '{"ok":true,"result":{"state":"start_unknown","dispatchId":"ctx_x"}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
echo '{"ok":true,"result":{"worker":{"state":"start_unknown","agentTerminalHandle":"term_unconfirmed"}}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-show"
echo '{"ok":true,"result":{"terminals":[{"handle":"term_unconfirmed"}]}}' \
  > "$ORCA_STUB_DIR/terminal_list"
start >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 ]] && jq -e '.roles.design | .dispatch == "ctx_x" and .terminal == "term_unconfirmed" and .start_incomplete == true and .worktree_terminals == ["term_unconfirmed"]' \
  "$R/.dispatch/s/workers.json" >/dev/null \
  && ok "ST106 起動未完了でも Orca の端末を記録する" || fail "ST106 (rc=$rc)"
teardown

# ST107: `--run ''` は --run を渡さないのと同じく Run を作る。SKILL.md の Step 2 は最初のタスクで RUN を空のまま
#        `--run "$RUN"` で渡す（`${RUN:+--run "$RUN"}` は zsh では 1 語になり、`unknown option` で落ちた）
setup; out=$(start --run '' 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$out" == *'run_id=run_x'* ]] && grep -q 'run-create' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST107 空の --run は Run を作る" || fail "ST107 (rc=$rc out=$out)"; teardown

# ST108: zsh から Step 2 の形（--run "$RUN"）で呼んでも bash と同じく相乗りする（設計 3-5）
if command -v zsh >/dev/null 2>&1; then
  bad=""
  for shell in bash zsh; do
    setup
    "$shell" -c 'node "$1" --request-file "$2" --slug s --objective obj --repo-root "$3" --run "$4"' \
      "$shell" "$P/bin/orca-start.ts" "$REQ" "$R" run_x >/dev/null 2>&1 || bad="$bad [$shell-rc]"
    grep -q 'run-create' "$ORCA_STUB_DIR/calls.log" && bad="$bad [$shell-created]"
    grep -q 'run-show --id run_x' "$ORCA_STUB_DIR/calls.log" || bad="$bad [$shell-unbound]"
    teardown
  done
  [[ -z "$bad" ]] && ok "ST108 zsh からも --run の値が別の引数で届く" || fail "ST108:$bad"
else
  echo "SKIP: ST108 zsh が無い"
fi

# ── brainstorm の質問先（ask_via）──────────────────────────────────────
# ★ 2026-09-24 の sample-app: 指示文が `orchestration ask` を指示していたので、brainstorming の質問が全部
#   exit 6 で親に届き、親が中継していた。文書の意図は「worker の端末で直接尋ねる」だった
bs_only() { mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
            printf '%s\n' '{"design_mode":"brainstorm"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"; }

# ST109: 既定（terminal）は端末で尋ね、印を書いてからターンを終える。ask は使わせない
setup; bs_only; start >/dev/null 2>&1; sp=$(spec); miss=""
[[ "$sp" == *'Ask the user in this terminal'* ]] || miss="$miss [terminal]"
[[ "$sp" == *'awaiting-user.ts'* ]] || miss="$miss [marker]"
[[ "$sp" == *"--role-dir $R/.dispatch/s/roles/design"* ]] || miss="$miss [role-dir]"
[[ "$sp" == *'only place where you end your turn to wait'* ]] || miss="$miss [only-here]"
[[ "$sp" == *'Do not use `orchestration ask`'* ]] || miss="$miss [no-ask]"
[[ "$sp" == *'Ask through `orchestration ask`'* ]] && miss="$miss [parent-text]"
[[ "$sp" == *'one question at a time'* ]] || miss="$miss [one-at-a-time]"
[[ -z "$miss" ]] && ok "ST109 brainstorm × terminal は端末で尋ねる" || fail "ST109:$miss"; teardown

# ST110: --ask-via parent は 1 回きりの上書きとして今の文面に戻す
setup; bs_only; start --ask-via parent >/dev/null 2>&1; sp=$(spec); miss=""
[[ "$sp" == *'Ask through `orchestration ask`'* ]] || miss="$miss [parent-text]"
[[ "$sp" == *'awaiting-user.ts'* ]] && miss="$miss [marker]"
[[ "$sp" == *'Ask the user in this terminal'* ]] && miss="$miss [terminal]"
[[ -z "$miss" ]] && ok "ST110 --ask-via parent は親経由で尋ねる" || fail "ST110:$miss"; teardown

# ST111: ★ **ask_via は brainstorm の design にだけ効く。**plan と direct の指示文は変わらない
bad=""
for mode in plan direct; do
  setup; start --design-mode "$mode" --ask-via terminal >/dev/null 2>&1; sp=$(spec)
  [[ -n "$sp" ]] || bad="$bad [$mode:not-started]"
  [[ "$sp" == *'awaiting-user.ts'* || "$sp" == *'Ask the user in this terminal'* ]] && bad="$bad [$mode]"
  teardown
done
[[ -z "$bad" ]] && ok "ST111 ask_via は plan と direct を変えない" || fail "ST111:$bad"

# ST112: 不正な値では何も作らない（設定の解決で止まる）
setup; start --ask-via slack >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 ]] && ! grep -q 'worktree create\|worker-start' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST112 不正な ask_via で何も作らない" || fail "ST112 (rc=$rc)"; teardown

# ST113: ★ **worker が走らせる helper にも、親が解決した Orca CLI を焼き込む。**2026-10-20 の実測: WSL2 の codex
#        （shell_environment_policy.inherit=core）は ORCA_BIN も ORCA_CLI_COMMAND も shell に渡さず、helper の
#        orcaBin() が macOS の app bundle の path に落ちて orca-send.ts / completion.ts が exit 1 で失敗した。
#        design_review の判定も exec のレビュー依頼も届かず、実装は未レビューのまま受理された。
#        直接呼ぶ CLI は ST42 で実値になっていたので、helper だけが env に頼っていた
setup; four_roles; start >/dev/null 2>&1; design_done; exec_phase >/dev/null 2>&1
echo '{"ok":true,"result":{"message":{"id":"msg_1"}}}' > "$ORCA_STUB_DIR/orchestration_send"
bad=""; n=0; sent=""
while IFS= read -r -d $'\036' sp; do
  n=$((n + 1))
  [[ "$(grep -oE 'node [^ ]+\.ts' <<<"$sp" | wc -l)" -eq "$(grep -oF "ORCA_BIN=$ORCA_BIN node " <<<"$sp" | wc -l)" ]] \
    || bad="$bad [unpinned-helper]"
  # reviewer の step 4 を、env から CLI を消した shell でそのまま走らせる
  if [[ "$sp" == *'review-plan:'* && "$sp" == *'REVIEWER FOR TASK'* ]]; then
    cmd=$(awk '/orca-send.ts/ && /review-verdict/ { print; exit } /orca-send.ts/ { line = $0; next }
               line != "" { print line; print; exit }' <<<"$sp")
    cmd=${cmd//<handle>/term_r}; cmd=${cmd//<n>/1}; cmd=${cmd//<absolute path to your findings file>/\/tmp\/f.md}
    env -u ORCA_BIN -u ORCA_CLI_COMMAND bash -c "$cmd" >/dev/null 2>&1 && sent=yes
  fi
done < <(awk -v RS='\037' 'prev == "--spec" { printf "%s\036", $0 } { prev = $0 }' "$ORCA_STUB_DIR/argv.log")
[[ "$n" -eq 4 && -z "$bad" && "$sent" == yes ]] && grep -q 'orchestration send --to dispatch:' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST113 helper は env 無しでも親の Orca CLI を使う" || fail "ST113 (n=$n sent=$sent):$bad"
teardown

# ── レビューの上限（5 ラウンドごとに人へ尋ねる）────────────────────────
# 1 段目の design と 2 段目の exec の spec を取る。引数は 1 段目の start に渡す
both_specs() {
  four_roles; start "$@" >/dev/null 2>&1
  dz=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log" | tail -1)
  design_done; : > "$ORCA_STUB_DIR/calls.log"; exec_phase >/dev/null 2>&1
  ex=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log" | tail -1)
}
ASK_CMD='orchestration ask --question'

# ST114: 既定（terminal）は design も exec も 5 ラウンド目で尋ね、役の role dir に印を書いてからターンを終える
setup; both_specs; miss=""
for pair in "design:$dz" "exec:$ex"; do
  role=${pair%%:*}; s=${pair#*:}
  [[ "$s" == *'The round limit starts at 5'* ]] || miss="$miss [$role:limit]"
  [[ "$s" == *'up to 5 more rounds'* ]] || miss="$miss [$role:question]"
  [[ "$s" == *'raise the limit by 5'* ]] || miss="$miss [$role:extend]"
  [[ "$s" == *'awaiting-user.ts'* ]] || miss="$miss [$role:marker]"
  [[ "$s" == *"--role-dir $R/.dispatch/s/roles/$role"* ]] || miss="$miss [$role:role-dir]"
  [[ "$s" == *"$ASK_CMD"* ]] && miss="$miss [$role:parent-text]"
done
[[ -z "$miss" ]] && ok "ST114 terminal は design も exec も端末で追加を尋ねる" || fail "ST114:$miss"; teardown

# ST115: ★ ask_via=parent は ask で尋ねる。worker の ask は --wait なしだとすぐ返るので --wait と --resume を載せる。
#        1 回きりの --ask-via は workers.json に残り、2 段目の exec にも効く（記録が無いと exec だけ既定の terminal になる）
setup; both_specs --ask-via parent; miss=""
for pair in "design:$dz" "exec:$ex"; do
  role=${pair%%:*}; s=${pair#*:}
  [[ "$s" == *'up to 5 more rounds'* ]] || miss="$miss [$role:question]"
  [[ "$s" == *"$ASK_CMD"* ]] || miss="$miss [$role:ask]"
  [[ "$s" == *'--from <handle> --wait --timeout-ms'* ]] || miss="$miss [$role:wait]"
  [[ "$s" == *'--resume'* ]] || miss="$miss [$role:resume]"
  [[ "$s" == *'awaiting-user.ts'* ]] && miss="$miss [$role:marker]"
done
[[ "$(jq -r '.ask_via' "$R/.dispatch/s/workers.json")" == parent ]] || miss="$miss [recorded]"
[[ -z "$miss" ]] && ok "ST115 parent は design も exec も ask で追加を尋ねる" || fail "ST115:$miss"; teardown

# ST116: ★ **無人の実行には尋ねる相手が居ない。**terminal で尋ねると、印が停滞の検知を止めたまま永久に待つ
setup; both_specs --unattended; miss=""
for pair in "design:$dz" "exec:$ex"; do
  role=${pair%%:*}; s=${pair#*:}
  [[ "$s" == *'Stop at round 5'* ]] || miss="$miss [$role:stop]"
  [[ "$s" == *'up to 5 more rounds'* ]] && miss="$miss [$role:question]"
  [[ "$s" == *'awaiting-user.ts'* ]] && miss="$miss [$role:marker]"
  [[ "$s" == *"$ASK_CMD"* ]] && miss="$miss [$role:ask]"
done
[[ "$(jq -r '.ask_via' "$R/.dispatch/s/workers.json")" == none ]] || miss="$miss [recorded]"
[[ -z "$miss" ]] && ok "ST116 無人の実行は尋ねずに 5 ラウンドで止める" || fail "ST116:$miss"; teardown

# ST117: --peek は既読にしないので、前のラウンドの verdict も返る。今のラウンドの verdict を探させる
setup; both_specs; miss=""
for s in "$dz" "$ex"; do
  [[ "$s" == *'names the round you just requested'* ]] || miss="$miss [round]"
  [[ "$s" == *'has not arrived yet'* ]] || miss="$miss [stale]"
done
[[ -z "$miss" ]] && ok "ST117 今のラウンドの verdict を探させる" || fail "ST117:$miss"; teardown

# ST118: 「ターンを終えてよいのはここだけ」と「ask は brainstorm の節だけ」を、上限の質問に合わせて直す
setup; bs_only; review_on; printf '%s\n' '{"review_mode":"on","design_mode":"brainstorm"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
start >/dev/null 2>&1; sp=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log" | tail -1); miss=""
[[ "$sp" == *'Apart from the round-limit question in the review protocol'* ]] || miss="$miss [turn]"
[[ "$sp" == *'see the brainstorming section and the review protocol'* ]] || miss="$miss [closing]"
[[ -z "$miss" ]] && ok "ST118 上限の質問を例外として書く" || fail "ST118:$miss"; teardown

# --- Run を明示する（2026-11-10、3.10.16 の実測） ---
# 同じ親端末から別の repo で Run B を作ったあと、Run A の --phase exec が exec と exec_review を Run B に作った。
# task-create も worker-start も --run を渡さず、Orca は親端末が最後に作った Run（current）に載せていた。
# Run A の待機には exec の通知が一度も届かず、Run B の待機は知らない dispatch の escalation で exit 1 になった。
other_current() {   # 親端末の current を別の Run にする（別の repo で Run を作った状態）
  echo '{"ok":true,"result":{"run":{"id":"run_other","coordinator_handle":"term_p"}}}' \
    > "$ORCA_STUB_DIR/orchestration_run-current"
}

# ST119: 新規の起動でも task-create と worker-start に記録する Run を渡す
setup; review_on; start >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 ]] && every_has_run task-create run_x && every_has_run worker-start run_x \
  && ok "ST119 新規の task-create / worker-start に --run" || fail "ST119 (rc=$rc) $(run_of task-create | head -c 300)"
teardown

# ST120: ★ --phase exec は、親端末の current が別の Run でも、run.json の Run に exec を作る
setup; four_roles; start >/dev/null 2>&1; design_done; other_current
: > "$ORCA_STUB_DIR/calls.log"
out=$(exec_phase 2>&1); rc=$?
[[ "$rc" -eq 0 ]] && every_has_run task-create run_x && every_has_run worker-start run_x \
  && [[ "$(grep -c 'orchestration task-create' "$ORCA_STUB_DIR/calls.log")" -eq 2 ]] \
  && ! grep -q -- '--run run_other' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST120 --phase exec は記録した Run に作る" || fail "ST120 (rc=$rc) $out"
teardown

# ST121: ★ --resume も同じ
setup; review_on
cat > "$ORCA_STUB_DIR/worktree_create.hook" <<HOOK
#!/usr/bin/env bash
n=\$(cat "$ORCA_STUB_DIR/n" 2>/dev/null || echo 0); n=\$((n+1)); echo "\$n" > "$ORCA_STUB_DIR/n"
rm -f "$ORCA_STUB_DIR/worktree_create.rc"
case "\$n" in
  1) printf '{"ok":true,"result":{"worktree":{"id":"wt_r","path":"%s","branch":"refs/heads/orca/s-review"}}}\n' "$WT2" > "$ORCA_STUB_DIR/worktree_create" ;;
  2) printf '{"ok":false,"error":{"code":"git_failed","message":"boom"}}\n' > "$ORCA_STUB_DIR/worktree_create"
     echo 1 > "$ORCA_STUB_DIR/worktree_create.rc" ;;
  *) printf '{"ok":true,"result":{"worktree":{"id":"wt_1","path":"%s","branch":"refs/heads/orca/s"}}}\n' "$WT" > "$ORCA_STUB_DIR/worktree_create" ;;
esac
HOOK
chmod +x "$ORCA_STUB_DIR/worktree_create.hook"
start >/dev/null 2>&1; other_current
: > "$ORCA_STUB_DIR/calls.log"
out=$(resume 2>&1); rc=$?
[[ "$rc" -eq 0 ]] && every_has_run task-create run_x && every_has_run worker-start run_x \
  && ok "ST121 --resume は記録した Run に作る" || fail "ST121 (rc=$rc) $out"
teardown

# ST122: ★ 記録した Run をこの端末が coordinate していなければ、続きの段は何も作らずに止まる
#        （run-use で別の Run に移した端末など。Orca も task-create を拒むが、worktree を作る前に止める）
setup; phase_b_on; start >/dev/null 2>&1; design_done
echo '{"ok":true,"result":{"run":{"id":"run_x","coordinator_handle":null}}}' \
  > "$ORCA_STUB_DIR/orchestration_run-show"
: > "$ORCA_STUB_DIR/calls.log"
out=$(exec_phase 2>&1); rc=$?
a=""; [[ "$rc" -eq 1 && "$out" == *'run_x'* && "$out" == *'not coordinated by'* ]] \
  && ! grep -qE 'worktree create|task-create|worker-start' "$ORCA_STUB_DIR/calls.log" && a=y
echo 1 > "$ORCA_STUB_DIR/orchestration_run-show.rc"
echo '{"ok":false,"error":{"code":"run_not_found","message":"Run run_x was not found."}}' \
  > "$ORCA_STUB_DIR/orchestration_run-show"
out2=$(exec_phase 2>&1); rc2=$?
b=""; [[ "$rc2" -eq 1 && "$out2" == *'cannot read Run run_x'* ]] \
  && ! grep -qE 'worktree create|task-create|worker-start' "$ORCA_STUB_DIR/calls.log" && b=y
[[ -n "$a" && -n "$b" ]] && ok "ST122 coordinate していない Run では続きを作らない" \
  || fail "ST122 (a=$a b=$b) $out / $out2"
teardown

# ST123: ★ Task が別の Run に作られたら worker を起こさず、資源を残して理由を言う
setup; phase_b_on; start >/dev/null 2>&1; design_done
echo '{"ok":true,"result":{"task":{"id":"task_y","run_id":"run_other"}}}' \
  > "$ORCA_STUB_DIR/orchestration_task-create"
: > "$ORCA_STUB_DIR/calls.log"
out=$(exec_phase 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'run_other'* && "$out" == *'run_x'* && "$out" == *KEPT* ]] \
  && ! grep -qE 'worker-start|worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST123 別の Run の Task では worker を起こさない" || fail "ST123 (rc=$rc) $out"
teardown

# ST124: ★ dispatch が別の Run に作られたら、役の dispatch として記録せず、止め方を言って止まる
setup; phase_b_on; start >/dev/null 2>&1; design_done
echo '{"ok":true,"result":{"runId":"run_other","state":"ready","dispatchId":"ctx_y","effects":[{"kind":"terminal","role":"agent","action":"created","id":"term_y"}]}}' \
  > "$ORCA_STUB_DIR/orchestration_worker-start"
: > "$ORCA_STUB_DIR/calls.log"
out=$(exec_phase 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'run_other'* && "$out" == *'worker-stop --dispatch ctx_y'* && "$out" == *KEPT* ]] \
  && [[ "$(jq -r '.roles.exec.dispatch // empty' "$R/.dispatch/s/workers.json")" == '' ]] \
  && ! grep -q 'worktree rm' "$ORCA_STUB_DIR/calls.log" \
  && ok "ST124 別の Run の dispatch を記録しない" || fail "ST124 (rc=$rc) $out"
teardown

# ST125-129: one-shot role switches persist across continued phases.
setup; review_on
printf '%s\n' '{"review_mode":"off"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
out=$(start --review-mode on 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(ws_lines | wc -l | tr -d ' ')" -eq 2 && "$(jq -r .review_mode "$R/.dispatch/s/workers.json")" == on ]] && ok ST125 || fail "ST125 (rc=$rc) $out"
git -C "$R" worktree remove --force "$WT2" >/dev/null 2>&1; rm -rf "$(dirname "$WT2")"; teardown

setup; out=$(start --phase-b on 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(jq -r .integration_role "$R/.dispatch/s/workers.json")" == exec && "$(jq -r .phase_b "$R/.dispatch/s/workers.json")" == on ]] && ok ST126 || fail "ST126 (rc=$rc) $out"; teardown

for flag in '--review-mode maybe' '--phase-b yes'; do
  setup; start $flag >/dev/null 2>&1; rc=$?
  [[ "$rc" -eq 2 && ! -e "$R/.dispatch/s" ]] && ok "ST127 $flag" || fail "ST127 $flag (rc=$rc)"; teardown
done
setup; start >/dev/null 2>&1
jq -e 'has("review_mode") == false and has("phase_b") == false' "$R/.dispatch/s/workers.json" >/dev/null && ok 'ST127 no switches preserves legacy record' || fail 'ST127 legacy record'; teardown

setup; phase_b_on
printf '%s\n' '{"phase_b":"off"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
start --phase-b on >/dev/null 2>&1; design_done; : > "$ORCA_STUB_DIR/calls.log"
out=$(exec_phase 2>&1); rc=$?
[[ "$rc" -eq 0 ]] && grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" && ok ST128 || fail "ST128 (rc=$rc) $out"
git -C "$R" worktree remove --force "$WTX" >/dev/null 2>&1; rm -rf "$(dirname "$WTX")"; teardown

setup; start --phase-b on >/dev/null 2>&1; design_done; : > "$ORCA_STUB_DIR/calls.log"
out=$(exec_phase --phase-b off 2>&1); rc=$?
[[ "$rc" -eq 2 ]] && ! grep -q 'worker-start' "$ORCA_STUB_DIR/calls.log" && ok ST129 || fail "ST129 (rc=$rc) $out"; teardown


# ST130-137: mail workers create their worktree on the selected host.
mail_fixture() {
  echo '{"ok":true,"result":{"state":"ready","dispatchId":"ctx_x","runId":"run_x","effects":[{"kind":"worktree","id":"remote_wt"},{"kind":"terminal","role":"agent","id":"term_w"}]}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
  printf '{"ok":true,"result":{"worktrees":[{"id":"remote_wt","path":"%s","branch":"refs/heads/orca/mail"}]}}\n' "$WT" > "$ORCA_STUB_DIR/worktree_list"
}
mail_start() { start --transport mail --host-repo id:R --base-branch origin/main --worker-orca orca "$@"; }
setup_wsl; capture_tier
jq '{ok:true,result:{worktrees:[.result.worktree]}}' "$ORCA_STUB_DIR/worktree_create" > "$ORCA_STUB_DIR/worktree_list"
out=$(mail_start --agent codex --model gpt-6.2-sol 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(cat "$ORCA_STUB_DIR/tier")" == 'service_tier = "fast"' && ! -e "$WT/.codex" ]] &&
  jq -e --arg path "$WT" '.roles.design.worktree_path == $path' "$R/.dispatch/s/workers.json" >/dev/null &&
  grep -c -- 'worker-start --task task_x --worktree id:wt_1 --agent codex' "$ORCA_STUB_DIR/calls.log" >/dev/null &&
  ok ST130a || fail "ST130a $out"; teardown_wsl
setup; mail_fixture; capture_tier
out=$(mail_start --on env-1 --agent codex --model gpt-6.2-sol --service-tier ultrafast 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *"host's Codex settings"* && ! -s "$ORCA_STUB_DIR/tier" ]] &&
  grep -c -- '--on env-1 --worktree new-top-level' "$ORCA_STUB_DIR/calls.log" >/dev/null &&
  ok ST130b || fail "ST130b $out"; teardown
# ST130c: 送信前の拒否が確定すれば同じ Task と worktree で再開する。結果不明や変更済みなら触らない。
for condition in refused unknown dirty missing; do
  setup; capture_tier
  jq '{ok:true,result:{worktrees:[.result.worktree]}}' "$ORCA_STUB_DIR/worktree_create" > "$ORCA_STUB_DIR/worktree_list"
  mv "$ORCA_STUB_DIR/orchestration_worker-start" "$ORCA_STUB_DIR/ready"
  echo 1 > "$ORCA_STUB_DIR/orchestration_worker-start.rc"
  if [[ "$condition" != unknown ]]; then
    echo '{"ok":false,"error":{"code":"invalid_argument","data":{"requestSent":false}}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
  fi
  mail_start --agent codex --model gpt-6.2-sol >/dev/null 2>&1; first=$?
  rm "$ORCA_STUB_DIR/orchestration_worker-start.rc"
  mv "$ORCA_STUB_DIR/ready" "$ORCA_STUB_DIR/orchestration_worker-start"
  [[ "$condition" == dirty ]] && echo user > "$WT/user"
  [[ "$condition" == missing ]] && echo '{"ok":true,"result":{"worktrees":[]}}' > "$ORCA_STUB_DIR/worktree_list"
  out=$(node "$P/bin/orca-start.ts" --repo-root "$R" --slug s --resume --agent codex --model gpt-6.2-sol --service-tier ultrafast 2>&1); rc=$?
  expected=1; calls=1
  if [[ "$condition" == refused ]]; then
    expected=0; calls=2
    [[ "$(cat "$ORCA_STUB_DIR/tier")" == 'service_tier = "ultrafast"' && ! -e "$WT/.codex" ]] || fail "ST130c tier"
  fi
  [[ "$first" -eq 1 && "$rc" -eq "$expected" && "$(grep -c '^worktree create' "$ORCA_STUB_DIR/calls.log")" -eq 1 &&
     "$(grep -c '^orchestration task-create' "$ORCA_STUB_DIR/calls.log")" -eq 1 &&
     "$(grep -c '^orchestration worker-start' "$ORCA_STUB_DIR/calls.log")" -eq "$calls" ]] &&
    ok "ST130c $condition" || fail "ST130c $condition $out"
  teardown
done
# ST130d: 使用できない作成結果も記録しておき、再試行で別の worktree を増やさない。
for change in '.result.setup.state="failed"' 'del(.result.worktree.branch)' 'del(.result.worktree.path)'; do
  setup
  mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
  echo '{"setup":"run"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
  jq "$change" "$ORCA_STUB_DIR/worktree_create" > "$ORCA_STUB_DIR/next"
  mv "$ORCA_STUB_DIR/next" "$ORCA_STUB_DIR/worktree_create"
  mail_start --agent codex --model gpt-6.2-sol >/dev/null 2>&1; first=$?
  out=$(resume --agent codex --model gpt-6.2-sol 2>&1); rc=$?
  [[ "$first" -eq 1 && "$rc" -eq 1 && "$out" == *KEPT* && "$(grep -c '^worktree create' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] &&
    jq -e '.roles.design.worktree_id == "wt_1"' "$R/.dispatch/s/workers.json" >/dev/null &&
    ! grep -q '^orchestration worker-start' "$ORCA_STUB_DIR/calls.log" &&
    ok "ST130d $change" || fail "ST130d $change $out"
  teardown
done
setup; mail_fixture; out=$(mail_start --on env-1 2>&1); rc=$?
[[ "$rc" -eq 0 ]] && ! grep -q 'worktree create' "$ORCA_STUB_DIR/calls.log" \
  && grep -q 'worker-start --task task_x --on env-1 --worktree new-top-level --repo id:R --name s --base-branch origin/main --setup skip' "$ORCA_STUB_DIR/calls.log" \
  && grep -q 'worktree list --environment env-1' "$ORCA_STUB_DIR/calls.log" \
  && ok ST130 || fail "ST130 (rc=$rc) $out"
jq -e '.transport=="mail" and .environment=="env-1" and .host_repo=="id:R" and .worker_orca=="orca" and .base_branch=="origin/main" and .roles.design.environment=="env-1" and .roles.design.branch=="orca/mail" and .roles.design.terminal=="term_w" and .roles.design.worktree_terminals==["term_w"]' "$R/.dispatch/s/workers.json" >/dev/null 2>&1 && ok ST131 || fail ST131
l=$(spec); [[ "$l" == *"$MARK"* && "$l" != *"$P"* && "$l" != *'.dispatch/'* && "$l" != *'/Applications/Orca.app'* ]] && ok ST132 || fail ST132
teardown
setup; mail_fixture
OTHER=$(mktemp -d); git -C "$OTHER" init -q -b other; echo other > "$OTHER/file"; git -C "$OTHER" add file; git -C "$OTHER" -c user.email=t@e -c user.name=t commit -qm other
before=$(git -C "$OTHER" rev-parse HEAD)
printf '{"ok":true,"result":{"worktrees":[{"id":"remote_wt","path":"%s","branch":"refs/heads/orca/mail"}]}}\n' "$OTHER" > "$ORCA_STUB_DIR/worktree_list"
out=$(mail_start --on env-1 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(git -C "$OTHER" rev-parse HEAD)" == "$before" && -z "$(git -C "$OTHER" status --porcelain)" ]] && ok ST131b || fail "ST131b $out"
rm -rf "$OTHER"; teardown
setup; mail_fixture; out=$(mail_start 2>&1); rc=$?
[[ "$rc" -eq 0 ]] && ! grep -qE 'worktree create|worktree list --environment|terminal list|terminal close' "$ORCA_STUB_DIR/calls.log" && ok ST133 || fail "ST133 $out"; teardown
setup; mail_fixture; echo '{"ok":true,"result":{"worktrees":[]}}' > "$ORCA_STUB_DIR/worktree_list"
out=$(mail_start --on env-1 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'Resources are KEPT.'* ]] && jq -e '.roles.design.start_incomplete==true and .roles.design.worktree_id=="remote_wt" and .roles.design.dispatch=="ctx_x"' "$R/.dispatch/s/workers.json" >/dev/null && ok ST134 || fail "ST134 $out"; teardown
for arg in '--on env-1' '--host-repo id:R' '--base-branch origin/main' '--worker-orca orca' '--transport bogus' '--transport mail'; do
 setup; out=$(start $arg 2>&1); rc=$?
 [[ "$rc" -eq 2 && ! -e "$R/.dispatch/s" ]] && ok "ST135 $arg" || fail "ST135 $arg $out"; teardown
done
setup; mail_fixture; mail_start --on env-1 --phase-b on >/dev/null 2>&1
printf '{"status":"done"}' > "$R/.dispatch/s/roles/design/status.json"; echo PLAN_MAIL_FULL > "$R/.dispatch/s/plan.md"
: > "$ORCA_STUB_DIR/calls.log"
out=$(node "$P/bin/orca-start.ts" --slug s --repo-root "$R" --phase exec 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(spec)" == *PLAN_MAIL_FULL* ]] && grep -q -- '--on env-1' "$ORCA_STUB_DIR/calls.log" && ok ST136 || fail "ST136 $out"
for phase in '--phase exec' '--resume'; do
 node "$P/bin/orca-start.ts" --slug s --repo-root "$R" $phase --transport mail >/dev/null 2>&1; rc=$?
 [[ "$rc" -eq 2 ]] && ok "ST136 $phase flags" || fail "ST136 $phase flags $rc"
done
teardown
setup; mail_fixture
cat > "$ORCA_STUB_DIR/orchestration_worker-start.hook" <<'HOOK'
#!/bin/bash
n=0; [[ -f "$ORCA_STUB_DIR/mail-count" ]] && n=$(cat "$ORCA_STUB_DIR/mail-count"); n=$((n+1)); echo "$n" > "$ORCA_STUB_DIR/mail-count"
printf '{"ok":true,"result":{"state":"ready","dispatchId":"ctx_mail_%s","effects":[{"kind":"worktree","id":"remote_wt"},{"kind":"terminal","role":"agent","id":"term_w"}]}}' "$n" > "$ORCA_STUB_DIR/orchestration_worker-start"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_worker-start.hook"
out=$(mail_start --review-mode on --on env-1 2>&1); rc=$?
l=$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log" | tail -1)
# 2026-11-16 から、レビューのメールは親を通す（遠くの worker は --to 付きの send を拒まれる）。宛先は指示文に書かない
[[ "$rc" -eq 0 && "$l" == *'review-request: plan round'* && "$l" != *'--to dispatch:'* ]] && ok ST137 || fail "ST137 $out"; teardown

# ST138: cleanup は起動時に workers.json へ記録する。設定が pr_created なら pr_created、--cleanup が勝つ、何も無ければ end
cl_config() { mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"; printf '{"cleanup":"%s"}\n' "$1" > "$ORCA_DISPATCH_CONFIG_HOME/config.json"; }
cl_of() { jq -r '.cleanup // empty' "$R/.dispatch/s/workers.json" 2>/dev/null; }
setup; cl_config pr_created; start --integration pr >/dev/null 2>&1; a=$(cl_of); teardown
setup; cl_config pr_created; start --integration pr --cleanup pr_merged >/dev/null 2>&1; b=$(cl_of); teardown
setup; start --integration pr >/dev/null 2>&1; c=$(cl_of); teardown
[[ "$a" == pr_created && "$b" == pr_merged && "$c" == end ]] && ok "ST138 cleanup を記録する" || fail "ST138 (a=$a b=$b c=$c)"

# ST139: merge の取り込みと --transport mail（--auto の起動）は、設定や --cleanup にかかわらず end を記録する
setup; cl_config pr_merged; start --integration merge >/dev/null 2>&1; a=$(cl_of); teardown
setup; start --integration merge --cleanup pr_created >/dev/null 2>&1; b=$(cl_of); teardown
setup; cl_config pr_merged; mail_fixture; mail_start --integration pr --on env-1 >/dev/null 2>&1; c=$(cl_of); teardown
[[ "$a" == end && "$b" == end && "$c" == end ]] && ok "ST139 merge と mail は end" || fail "ST139 (a=$a b=$b c=$c)"

# ST140: 続きの起動（--phase exec / --resume）に --cleanup を渡すと使用法の誤り（--integration と同じ）。記録は変わらない
setup; phase_b_on; start --integration pr --cleanup pr_created >/dev/null 2>&1; design_done
e1=$(exec_phase --cleanup pr_merged 2>&1 >/dev/null); rc1=$?
e2=$(node "$P/bin/orca-start.ts" --slug s --repo-root "$R" --resume --cleanup end 2>&1 >/dev/null); rc2=$?
[[ "$rc1" -eq 2 && "$rc2" -eq 2 && "$e1" == *'--cleanup is fixed when the dispatch starts'* \
   && "$e2" == *'--cleanup is fixed when the dispatch starts'* && "$(cl_of)" == pr_created ]] \
  && ok "ST140 続きの起動は cleanup を受け取らない" || fail "ST140 (rc1=$rc1 rc2=$rc2 now=$(cl_of))"
teardown


# ST141-145: 2 つ目の worktree を記録してから役を起こす。
multi_fixture() {
  mail_fixture
  R2=$(mktemp -d); git -C "$R2" init -q -b develop
  echo second > "$R2/file"; git -C "$R2" add file
  git -C "$R2" -c user.email=t@e -c user.name=t commit -qm seed
  REPOS=$(mktemp)
  jq -n --arg r "$R" --arg r2 "$R2" '[{repo:"acme/api",checkout:$r,host_repo:"id:R",base_branch:"origin/main"},{repo:"acme/web",checkout:$r2,host_repo:("path:"+$r2),base_branch:"origin/develop"}]' > "$REPOS"
  export MULTI_PATH="$R2" MULTI_RECEIPT="$P/test/fixtures/orca-worktree-create.json" MULTI_PRIMARY="$WT"
  cat > "$ORCA_STUB_DIR/worktree_create.hook" <<'HOOK'
#!/bin/bash
if [[ " $* " == *' --repo id:R '* ]]; then
  jq --arg p "$MULTI_PRIMARY" '.result.worktree.path=$p | .result.worktree.id="remote_wt"' "$MULTI_RECEIPT" > "$ORCA_STUB_DIR/worktree_create"
  exit
fi
n=0; [[ -f "$ORCA_STUB_DIR/multi-count" ]] && n=$(cat "$ORCA_STUB_DIR/multi-count")
n=$((n+1)); echo "$n" > "$ORCA_STUB_DIR/multi-count"
jq --arg p "$MULTI_PATH" --arg id "extra-$n" '.result.worktree.path=$p | .result.worktree.id=$id' "$MULTI_RECEIPT" > "$ORCA_STUB_DIR/worktree_create"
if [[ -f "$ORCA_STUB_DIR/fail-extra-second" && "$n" -eq 2 ]]; then echo 1 > "$ORCA_STUB_DIR/worktree_create.rc"; fi
HOOK
  chmod +x "$ORCA_STUB_DIR/worktree_create.hook"
}
multi_start() { mail_start --repos-file "$REPOS" "$@"; }
multi_teardown() { rm -rf "$R2" "$REPOS"; unset MULTI_PATH MULTI_RECEIPT MULTI_PRIMARY; teardown; }
multi_workers() {
 cat > "$ORCA_STUB_DIR/orchestration_worker-start.hook" <<'HOOK'
#!/bin/bash
n=0; [[ -f "$ORCA_STUB_DIR/mail-count" ]] && n=$(cat "$ORCA_STUB_DIR/mail-count"); n=$((n+1)); echo "$n" > "$ORCA_STUB_DIR/mail-count"
printf '{"ok":true,"result":{"state":"ready","dispatchId":"ctx_mail_%s","effects":[{"kind":"worktree","id":"remote_wt"},{"kind":"terminal","role":"agent","id":"term_w"}]}}' "$n" > "$ORCA_STUB_DIR/orchestration_worker-start"
HOOK
 chmod +x "$ORCA_STUB_DIR/orchestration_worker-start.hook"
}
setup; multi_fixture; out=$(multi_start --on env-1 2>&1); rc=$?
jq -e --arg r "$R" --arg r2 "$R2" '.repos[0].repo=="acme/api" and .repos[0].checkout==$r and .repos[0].integration_branch=="main" and .repos[1].checkout==$r2 and .repos[1].integration_branch=="develop" and .host_repo==.repos[0].host_repo and .base_branch==.repos[0].base_branch' "$R/.dispatch/s/workers.json" >/dev/null 2>&1 \
 && jq -e --arg r "$R" '.repo_root==$r' "$R/.dispatch/s/run.json" >/dev/null 2>&1 && [[ "$rc" -eq 0 ]] && ok ST141 || fail "ST141 rc=$rc $out"
l=$(grep -n 'worktree create' "$ORCA_STUB_DIR/calls.log" | head -1 | cut -d: -f1); w=$(grep -n 'orchestration worker-start' "$ORCA_STUB_DIR/calls.log" | head -1 | cut -d: -f1)
[[ -n "$l" && -n "$w" && "$l" -lt "$w" ]] \
 && grep -q "worktree create --environment env-1 --name s --repo path:$R2 --base-branch origin/develop --no-parent --setup skip --json" "$ORCA_STUB_DIR/calls.log" \
 && jq -e --arg p "$R2" '.roles.design.extra["acme/web"]|.worktree_id=="extra-1" and .worktree_path==$p and .branch=="tanaka-yui/receipt-probe"' "$R/.dispatch/s/workers.json" >/dev/null 2>&1 \
 && ok ST142 || fail "ST142 $out"
multi_teardown

setup; multi_fixture; multi_workers; touch "$ORCA_STUB_DIR/fail-extra-second"
out=$(multi_start --review-mode on 2>&1); rc=$?
[[ "$rc" -eq 1 && "$(grep -c 'orchestration task-create' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
 && jq -e '.roles.design_review.extra["acme/web"].worktree_id=="extra-1"' "$R/.dispatch/s/workers.json" >/dev/null 2>&1 \
 && ok ST143 || fail "ST143 rc=$rc $out"
multi_teardown

setup; multi_fixture
out=$(ORCA_FAIL_WRITE_AT=workers-extra-design multi_start 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *KEPT* && "$out" == *extra-1* && "$out" == *"$R2"* && "$out" == *'worktree rm'* ]] \
 && ! grep -qE 'task-create|worker-start' "$ORCA_STUB_DIR/calls.log" && ok ST143b || fail "ST143b rc=$rc $out"
multi_teardown

setup; multi_fixture; echo 1 > "$ORCA_STUB_DIR/orchestration_task-create.rc"
multi_start >/dev/null 2>&1; rm "$ORCA_STUB_DIR/orchestration_task-create.rc"
out=$(node "$P/bin/orca-start.ts" --slug s --repo-root "$R" --resume 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(grep -c 'worktree create' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
 && [[ "$(grep 'orchestration task-create' "$ORCA_STUB_DIR/calls.log" | tail -1)" == *"$R2"* ]] && ok ST143c || fail "ST143c rc=$rc $out"
multi_teardown

setup; multi_fixture; echo 1 > "$ORCA_STUB_DIR/orchestration_task-create.rc"
out=$(multi_start --on env-1 2>&1); rc=$?
[[ "$rc" -eq 1 ]] && jq -e '.roles.design.environment=="env-1" and .roles.design.extra["acme/web"].worktree_id=="extra-1"' "$R/.dispatch/s/workers.json" >/dev/null 2>&1 \
 && ok ST143d || fail "ST143d rc=$rc $out"
multi_teardown

setup; multi_fixture
for mode in '' '--resume' '--phase exec'; do
 node "$P/bin/orca-start.ts" --slug s --repo-root "$R" $mode --repos-file "$REPOS" >/dev/null 2>&1; rc=$?
 [[ "$rc" -eq 2 ]] && ok "ST144 $mode" || fail "ST144 $mode rc=$rc"
done
multi_workers; multi_start --review-mode on --phase-b on >/dev/null 2>&1
printf '{"status":"done"}' > "$R/.dispatch/s/roles/design/status.json"; echo PLAN > "$R/.dispatch/s/plan.md"
: > "$ORCA_STUB_DIR/calls.log"
out=$(node "$P/bin/orca-start.ts" --slug s --repo-root "$R" --phase exec 2>&1); rc=$?
[[ "$rc" -eq 0 ]] && grep -q 'worktree create --name s-exec-review' "$ORCA_STUB_DIR/calls.log" \
 && grep -q 'worktree create --name s-exec ' "$ORCA_STUB_DIR/calls.log" \
 && jq -e '.roles.exec.extra["acme/web"].worktree_id!=null and .roles.exec_review.extra["acme/web"].worktree_id!=null' "$R/.dispatch/s/workers.json" >/dev/null 2>&1 \
 && ok 'ST144 phase exec' || fail "ST144 phase exec rc=$rc $out"
multi_teardown

setup; mail_fixture; mail_start >/dev/null 2>&1
! grep -q 'worktree create' "$ORCA_STUB_DIR/calls.log" \
 && jq -e 'has("repos")==false and (.roles.design|has("extra")==false)' "$R/.dispatch/s/workers.json" >/dev/null \
 && ok ST145 || fail ST145
teardown

# ST146: -- で始まる目的の文を変えずに 1 語で渡す
setup
out=$(node "$P/bin/orca-start.ts" --request-file "$REQ" --slug s --objective '--fix: login fails' --repo-root "$R" 2>&1); rc=$?
words=$(tr '\037' '\n' < "$ORCA_STUB_DIR/argv.log")
if [[ "$rc" -eq 0 ]] && grep -qxF -- '--objective=--fix: login fails' <<<"$words" && ! grep -qx -- '--objective' <<<"$words"; then
  ok "ST146 -- で始まる目的の文を 1 語で渡す"
else
  fail "ST146 (rc=$rc out=$out)"
fi
teardown


# ST147: 古い分割指定は入口から消す。
setup; out=$(start --split on 2>&1); rc=$?
[[ "$rc" -eq 2 && "$out" == *'unknown option: --split'* ]] \
  && ! grep -c 'worktree create' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "ST147 旧版の分割指定を拒否" || fail "ST147 ($out)"
teardown

setup; four_roles; SD="$R/.dispatch/s"
echo '{"review_mode":"on","phase_b":"on"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
out=$(start --weight divide 2>&1); rc=$?
args=$(tr '\037' '\n' < "$ORCA_STUB_DIR/argv.log")
[[ "$rc" -eq 0 && -d "$SD/parts" && -s "$SD/split-guide.md" && ! -e "$SD/parts.json" ]] \
  && jq -e '.split=="on" and .integration_role=="design" and .phase_b=="off" and .part_config.phase_b=="on"
    and (.roles|keys)==["design","design_review"] and (.part_config.roles|keys)==["design","design_review","exec","exec_review"]' \
    "$SD/workers.json" >/dev/null \
  && [[ "$args" == *'You do not build it'* && "$args" == *'--parts-of'* && "$args" == *'one more than the highest round'* \
    && "$args" == *'Your reviewer looks twice'* && "$args" == *'merged whole <commit>'* && "$args" == *'You review twice'* \
    && "$args" == *'--or-later'* && "$args" == *'**Neither line is from the user'* && "$args" != *'## Parts'* ]] \
  && ok "ST149 進行役の 2 役を起こし孫タスクの 4 役を記録する" || fail "ST149 ($out)"
teardown; unset W1 W2 W3 W4

setup; bs_config off; out=$(start --weight divide --design-mode brainstorm 2>&1); rc=$?
args=$(tr '\037' '\n' < "$ORCA_STUB_DIR/argv.log")
[[ "$rc" -eq 0 && "$args" == *'superpowers:brainstorming'* && "$args" != *'superpowers:writing-plans'* \
  && "$args" != *'superpowers:subagent-driven-development'* ]] \
  && ok "ST150 相談してから分ける" || fail "ST150 ($out)"
teardown

setup; out=$(ORCA_FAIL_WRITE_AT=split-guide start --weight divide 2>&1); rc=$?
[[ "$rc" -eq 1 ]] && grep -c 'worktree rm --worktree id:wt_1' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ! grep -c 'task-create' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "ST151 手順書の書き込みに失敗したら起こさない" || fail "ST151 ($out)"
teardown

source "$P/test/lib/parts-fixture.sh"
part_setup() {
  setup
  SD="$R/.dispatch/s"
  split_task "$SD" design "$R"
  divided_task "$SD" "${1:-off}" "${2:-on}"
  jq --arg wt "$WT" '.roles.design += {branch:"orca/s",worktree_path:$wt}' "$SD/workers.json" > "$SD/workers.tmp"
  mv "$SD/workers.tmp" "$SD/workers.json"
  rm "$SD/parts.json"
  printf '.dispatch/\n' >> "$R/.git/info/exclude"
  nested_orca
  export ORCA_CREATE_SETTLE_SECS=0 ORCA_TERMINAL_HANDLE=term_w
}
part_start() { node "$P/bin/orca-start.ts" --part-of "$SD" --slug api "$@"; }
part_exec() { node "$P/bin/orca-start.ts" --part-of "$SD" --slug api --phase exec "$@"; }

part_setup; out=$(part_start --request-file "$REQ" 2>&1); rc=$?; AP="$SD/.dispatch/api"
[[ "$rc" -eq 0 && "$out" == *"status_dir=$AP"* && "$out" == *'run_id=run_n'* ]] \
  && every_has_run worker-start run_n && every_has_run task-create run_n \
  && grep -c -- '--base-branch refs/heads/orca/s' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && grep -c -- 'worker-start.*--worktree identity:' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && jq -e --arg sd "$SD" '.part_of==$sd and .review_mode=="off" and .integration_role=="exec" and .ask_via=="coordinator" and (.roles.design.creates[0].answer|length>0)' "$AP/workers.json" >/dev/null \
  && ok "ST152 部分の基点・Run・worktree identity を指定" || fail "ST152 ($out)"
args=$(tr '\037' '\n' < "$ORCA_STUB_DIR/argv.log")
[[ "$args" == *'PLAN ONLY'* && "$args" == *"$AP/plan.md"* && "$args" == *"$SD/division.md"* \
  && "$args" == *'**Change only the files your brief gives you.**'* \
  && "$args" == *'told: "unanswered"'* && "$args" == *'told: "dropped"'* && "$args" == *'--resume <message id>'* ]] \
  && ok "ST161 部分の役に担当と質問の待ち直しを伝える" || fail "ST161"
out=$(node "$P/bin/orca-start.ts" --part-of "$SD" --slug ui --request-file "$REQ" 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *'run_id=run_n'* && "$(grep -c '^orchestration run-create' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && ok "ST152 同じタスクの次の部分は既存の Run を使う" || fail "ST152 ($out)"
teardown

part_setup; out=$(ORCA_TERMINAL_HANDLE=term_p part_start --request-file "$REQ" 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'nothing was created' && ! -e "$SD/.dispatch/api" ]] \
  && ! grep -c -E 'worktree create|orchestration run-create' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "ST154 別の端末からの起動を拒否" || fail "ST154 ($out)"
teardown

part_setup
for id in a b c d; do part "$SD" "$id" running; done
out=$(part_start --request-file "$REQ" 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'4 parts are already running'* ]] \
  && ok "ST155 4 部分を待つ" || fail "ST155 ($out)"
teardown

part_setup; git -C "$WT" -c user.email=t@e -c user.name=t commit --allow-empty -qm advance
echo git > "$ORCA_STUB_DIR/create.swap"
out=$(part_start --request-file "$REQ" 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'it is left as it is'* && -d "$SD/.dispatch/api" ]] \
  && ! grep -c -E 'worktree rm|orchestration (task-create|worker-start)' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "ST157 入れ替わった checkout に触らない" || fail "ST157 ($out)"
teardown

part_setup; echo '{"ok":false,"error":{"code":"nested_worker_depth_exceeded"}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
echo 1 > "$ORCA_STUB_DIR/orchestration_worker-start.rc"
echo '{"ok":true,"result":{"dispatch":null}}' > "$ORCA_STUB_DIR/orchestration_dispatch-show"
out=$(part_start --request-file "$REQ" 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'Nested worker depth'* && "$out" == *'Ask the user'* \
  && "$out" != *'build the whole plan yourself'* && "$out" == *'nothing was created' \
  && ! -e "$SD/.dispatch/api" && -f "$SD/parts.json" ]] \
  && grep -c -- 'worktree rm --worktree identity:' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "ST163 深さの拒否で作った worktree を戻す" || fail "ST163 ($out)"
teardown; unset ORCA_CREATE_SETTLE_SECS


# 役ごとに異なる Task と dispatch を返す。後から来る --resume の照会にも使う。
part_review_setup() {
  part_setup on on
  cat > "$ORCA_STUB_DIR/orchestration_task-create.hook" <<'HOOK'
#!/usr/bin/env bash
prev=""; role=""
for arg in "$@"; do [[ "$prev" != --task-title ]] || role="${arg##*/}"; prev="$arg"; done
jq -cn --arg role "$role" '{ok:true,result:{task:{id:("task_"+$role),run_id:"run_n"}}}' > "$ORCA_STUB_DIR/orchestration_task-create"
HOOK
  cat > "$ORCA_STUB_DIR/orchestration_worker-start.hook" <<'HOOK'
#!/usr/bin/env bash
prev=""; role=""
for arg in "$@"; do [[ "$prev" != --task ]] || role="${arg#task_}"; prev="$arg"; done
jq -cn --arg role "$role" '{ok:true,result:{state:"ready",runId:"run_n",dispatchId:("ctx_"+$role),
  effects:[{kind:"terminal",role:"agent",id:("term_"+$role)}]}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
if [[ -f "$ORCA_STUB_DIR/fail-next-tree" && "$role" == "$(cat "$ORCA_STUB_DIR/fail-next-tree")" ]]; then
  echo worktree_create_failed > "$ORCA_STUB_DIR/create.fail"
fi
HOOK
  chmod +x "$ORCA_STUB_DIR"/orchestration_{task-create,worker-start}.hook
}
part_review_setup; out=$(part_start --request-file "$REQ" 2>&1); rc=$?
starts=$(LC_ALL=C grep 'orchestration worker-start' "$ORCA_STUB_DIR/calls.log")
args=$(tr '\037' '\n' < "$ORCA_STUB_DIR/argv.log")
[[ "$rc" -eq 0 && "$starts" == *'--task task_design_review'*$'\n'*'--task task_design '* ]] \
  && ok "ST153 部分の reviewer を先に起こす" || fail "ST153 ($out)"
[[ "$args" == *'**That worker works on one part of a larger task.**'* \
  && "$args" == *'Leave your own worktree on its branch'* && "$args" == *'--or-later'* ]] \
  && ok "ST162 部分レビューの範囲と次の番号を伝える" || fail "ST162"
teardown

part_setup; echo worktree_create_failed > "$ORCA_STUB_DIR/create.fail"; touch "$ORCA_STUB_DIR/create.made" "$ORCA_STUB_DIR/rm.fail"
out=$(part_start --request-file "$REQ" 2>&1); rc=$?
old=$(jq -r '.instanceId' "$ORCA_STUB_DIR/worktrees.jsonl")
git -C "$WT" -c user.email=t@e -c user.name=t commit --allow-empty -qm newer
rm "$ORCA_STUB_DIR/create.fail" "$ORCA_STUB_DIR/create.made"; : > "$ORCA_STUB_DIR/calls.log"
out2=$(part_start --resume 2>&1); rc2=$?
new=$(jq -r '.roles.design.creates[-1].answer' "$SD/.dispatch/api/workers.json")
path=$(jq -r --arg id "$new" 'select(.instanceId==$id)|.path' "$ORCA_STUB_DIR/worktrees.jsonl")
[[ "$rc" -eq 1 && "$rc2" -eq 0 && "$new" != "$old" && -n "$path" \
  && "$(git -C "$path" rev-parse HEAD)" == "$(git -C "$WT" rev-parse HEAD)" ]] \
  && ! grep -c 'worktree rm' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "ST156 失敗した worktree を残して新しい起点から再開" || fail "ST156 ($out / $out2)"
teardown

part_setup; split_task "$SD" design "$R"; part "$SD" ui merged
jq '.roles.design.terminal="term_new"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
out=$(ORCA_TERMINAL_HANDLE=term_new part_start --request-file "$REQ" 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(jq -r '.parent_handle' "$SD/.dispatch/ui/run.json")" == term_new ]] \
  && grep -c 'run-use --id run_n --from term_new' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "ST158 新しいまとめ役が同じ Run を引き継ぐ" || fail "ST158 ($out)"
teardown

part_review_setup; echo design_review > "$ORCA_STUB_DIR/fail-next-tree"
out=$(part_start --request-file "$REQ" 2>&1); rc=$?
ap="$SD/.dispatch/api"; before=$(jq -c '.roles.design_review' "$ap/workers.json")
rm "$ORCA_STUB_DIR/fail-next-tree" "$ORCA_STUB_DIR/create.fail"
out2=$(part_start --resume 2>&1); rc2=$?
[[ "$rc" -eq 1 && "$rc2" -eq 0 && "$before" == "$(jq -c '.roles.design_review' "$ap/workers.json")" ]] \
  && [[ "$(grep -c 'worker-start --task task_design_review ' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && ok "ST159 起動済み reviewer を再起動せず部分を続ける" || fail "ST159 ($out / $out2)"
teardown

part_review_setup
out=$(ORCA_FAIL_WRITE_AT=workers-after-dispatch-design_review part_start --request-file "$REQ" 2>&1); rc=$?
# 起動は済んだが、orphan の補助記録も残る前にプロセスが落ちた状態。
ap="$SD/.dispatch/api"
jq 'del(.roles.design_review.dispatch,.roles.design_review.terminal,.roles.design_review.start_incomplete)' "$ap/workers.json" > "$ap/w"
mv "$ap/w" "$ap/workers.json"
echo '{"ok":true,"result":{"dispatch":{"id":"ctx_design_review","run_id":"run_n"}}}' > "$ORCA_STUB_DIR/orchestration_dispatch-show"
out2=$(part_start --resume 2>&1); rc2=$?
[[ "$rc" -eq 1 && "$rc2" -eq 0 && "$(jq -r '.roles.design_review.dispatch' "$ap/workers.json")" == ctx_design_review ]] \
  && [[ "$(grep -c 'worker-start --task task_design_review ' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && ok "ST160 起動したが記録前に落ちた役を Orca から復元" || fail "ST160 ($out / $out2)"
teardown; unset ORCA_CREATE_SETTLE_SECS


for mode in dirty checkout duplicate; do
  part_setup
  case "$mode" in
    dirty) echo change >> "$WT/README.md"; reason='has uncommitted changes';;
    checkout) git -C "$WT" checkout -qb other; reason="is on 'other', not on orca/s";;
    duplicate) part "$SD" api not_started; reason='part api already exists';;
  esac
  out=$(part_start --request-file "$REQ" 2>&1); rc=$?
  [[ "$rc" -eq 1 && "$out" == *"$reason"*'nothing was created' ]] \
    && ! grep -cE '^orchestration run-create|^worktree create' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && { [[ "$mode" == duplicate ]] || [[ ! -e "$SD/.dispatch/api" ]]; } \
    && ok "ST154 $mode の状態では起動しない" || fail "ST154 $mode ($out)"
  teardown
done

part_setup; part "$SD" a running; part "$SD" b running; part "$SD" c running; part "$SD" d stopping
out=$(part_start --request-file "$REQ" 2>&1); rc=$?
part "$SD" d stopped; out2=$(part_start --request-file "$REQ" 2>&1); rc2=$?
[[ "$rc" -eq 1 && "$out" == *'4 parts are already running'* && "$rc2" -eq 0 ]] \
  && ok "ST155 停止確認までは上限に数える" || fail "ST155 ($out / $out2)"
teardown

part_setup; full_part "$SD" api designing
echo '{"confirmed_at":1}' > "$SD/.dispatch/api/roles/design/stopped.json"
jq 'del(.roles.design.dispatch)' "$SD/.dispatch/api/workers.json" > "$SD/w"
mv "$SD/w" "$SD/.dispatch/api/workers.json"
out=$(part_start --resume 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'was told to stop'* ]] \
  && ! grep -c 'worktree create' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "ST156 停止済みの部分は再開しない" || fail "ST156 ($out)"
teardown

for base in behind ahead unrelated; do
  part_setup
  git -C "$WT" -c user.email=t@e -c user.name=t commit --allow-empty -qm start
  case "$base" in
    behind) git -C "$WT" rev-parse HEAD^ > "$ORCA_STUB_DIR/create.base";;
    ahead) git -C "$WT" -c user.email=t@e -c user.name=t commit-tree -p HEAD -m ahead 'HEAD^{tree}' > "$ORCA_STUB_DIR/create.base";;
    unrelated) git -C "$WT" -c user.email=t@e -c user.name=t commit-tree -m unrelated 'HEAD^{tree}' > "$ORCA_STUB_DIR/create.base";;
  esac
  out=$(part_start --request-file "$REQ" 2>&1); rc=$?
  [[ "$rc" -eq 1 && "$out" == *'it is left as it is'* ]] \
    && [[ "$(git -C "$ORCA_STUB_DIR/s_api" rev-parse HEAD)" == "$(cat "$ORCA_STUB_DIR/create.base")" ]] \
    && ! grep -cE '^worktree rm|^orchestration (task-create|worker-start)' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok "ST157 起点が $base なら checkout を保つ" || fail "ST157 $base ($out)"
  teardown
done

for mode in setup rm_fail creating created; do
  part_setup
  case "$mode" in
    setup|rm_fail)
      jq '.part_config.setup="run"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
      echo failed > "$ORCA_STUB_DIR/create.setup"
      [[ "$mode" != rm_fail ]] || touch "$ORCA_STUB_DIR/rm.fail"
      out=$(part_start --request-file "$REQ" 2>&1); rc=$?;;
    *) out=$(ORCA_FAIL_WRITE_AT="workers-$mode-design" part_start --request-file "$REQ" 2>&1); rc=$?;;
  esac
  safe=false
  case "$mode" in
    creating) if ! grep -c '^worktree create' "$ORCA_STUB_DIR/calls.log" >/dev/null; then safe=true; fi;;
    rm_fail) if [[ -f "$SD/.dispatch/api/workers.json" && "$out" == *'--resume'* ]]; then safe=true; fi;;
    *) if [[ ! -d "$SD/.dispatch/api" ]] && grep -c '^worktree rm --worktree identity:' "$ORCA_STUB_DIR/calls.log" >/dev/null; then safe=true; fi;;
  esac
  [[ "$rc" -eq 1 && "$safe" == true ]] && ! grep -c '^orchestration task-create' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok "ST157 $mode の失敗から安全に止まる" || fail "ST157 $mode ($out)"
  teardown
done

for mode in unreadable unknown; do
  part_review_setup
  ORCA_FAIL_WRITE_AT=workers-after-dispatch-design_review part_start --request-file "$REQ" >/dev/null 2>&1
  ap="$SD/.dispatch/api"
  jq 'del(.roles.design_review.dispatch,.roles.design_review.terminal,.roles.design_review.start_incomplete)' "$ap/workers.json" > "$ap/w"
  mv "$ap/w" "$ap/workers.json"
  case "$mode" in
    unreadable) echo 1 > "$ORCA_STUB_DIR/orchestration_dispatch-show.rc"; reason='cannot read whether design_review was started';;
    unknown)
      echo '{"ok":true,"result":{"dispatch":{"id":"ctx_design_review","run_id":"run_n"}}}' > "$ORCA_STUB_DIR/orchestration_dispatch-show"
      mkdir "$ORCA_STUB_DIR/worker"; echo 'start_unknown dispatched' > "$ORCA_STUB_DIR/worker/ctx_design_review"
      reason='orca-recover.ts';;
  esac
  out=$(part_start --resume 2>&1); rc=$?
  [[ "$rc" -eq 1 && "$out" == *"$reason"* && "$(grep -c '^orchestration worker-start' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
    && ok "ST160 $mode の起動は再開しない" || fail "ST160 $mode ($out)"
  teardown
done

for fault in timeout ambiguous adopted; do
  part_setup
  code=worker_start_failed; [[ "$fault" != timeout ]] || code=runtime_timeout
  jq -cn --arg code "$code" '{ok:false,error:{code:$code}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
  echo 1 > "$ORCA_STUB_DIR/orchestration_worker-start.rc"
  case "$fault" in
    timeout) echo '{"ok":true,"result":{"dispatch":null}}' > "$ORCA_STUB_DIR/orchestration_dispatch-show";;
    ambiguous) echo 1 > "$ORCA_STUB_DIR/orchestration_dispatch-show.rc";;
    adopted) echo '{"ok":true,"result":{"dispatch":{"id":"ctx_other","run_id":"run_n"}}}' > "$ORCA_STUB_DIR/orchestration_dispatch-show";;
  esac
  out=$(part_start --request-file "$REQ" 2>&1); rc=$?; ap="$SD/.dispatch/api"
  [[ "$rc" -eq 1 && -d "$ap" ]] && jq -e '.roles.design.task|length>0' "$ap/workers.json" >/dev/null \
    && ! grep -c '^worktree rm' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok "ST163 $fault の作成済み worktree を保つ" || fail "ST163 $fault ($out)"
  teardown
done
unset ORCA_CREATE_SETTLE_SECS


part_setup; foreign="$ORCA_STUB_DIR/s_api"
git -C "$R" worktree add -qb orca/foreign "$foreign"
jq -cn --arg path "$foreign" '{id:("r1::"+$path),path:$path,displayName:"s_api",branch:"refs/heads/orca/foreign",
   instanceId:"human",identity:{key:"wt2:local:human"}}' > "$ORCA_STUB_DIR/worktrees.jsonl"
out=$(part_start --request-file "$REQ" 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(git -C "$foreign" symbolic-ref --short HEAD)" == orca/foreign ]] \
  && grep -c 'worker-start.*--worktree identity:' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ! grep -c 'identity:wt2:local:human' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "ST156 別の人が作った同名 worktree を再利用しない" || fail "ST156 ($out)"
teardown

part_setup; git -C "$WT" -c user.email=t@e -c user.name=t commit --allow-empty -qm advance
echo orca > "$ORCA_STUB_DIR/create.swap"
out=$(part_start --request-file "$REQ" 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'nothing was created' && ! -e "$SD/.dispatch/api" && -d "$ORCA_STUB_DIR/s_api" ]] \
  && ! grep -cE 'worktree rm|orchestration (task-create|worker-start)' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "ST157 Orca で入れ替わった worktree に触れない" || fail "ST157 ($out)"
teardown

for mode in refused made timeout; do
  part_setup
  code=worktree_create_failed
  [[ "$mode" != timeout ]] || code=runtime_unavailable
  [[ "$mode" != made ]] || touch "$ORCA_STUB_DIR/create.made"
  echo "$code" > "$ORCA_STUB_DIR/create.fail"
  out=$(part_start --request-file "$REQ" 2>&1); rc=$?
  safe=false
  if [[ "$mode" == timeout ]]; then
    ap="$SD/.dispatch/api"
    if jq -e '.roles.design.creates[0].answer==""' "$ap/workers.json" >/dev/null; then
      rm "$ORCA_STUB_DIR/create.fail"
      later=$(part_start --resume 2>&1)
      [[ $? -eq 0 && "$later" == *'run_id=run_n'* ]] && safe=true
    fi
  elif [[ "$out" == *'nothing was created' && ! -d "$SD/.dispatch/api" ]]; then
    if [[ "$mode" == refused ]] || grep -c '^worktree rm --worktree identity:' "$ORCA_STUB_DIR/calls.log" >/dev/null; then safe=true; fi
  fi
  [[ "$rc" -eq 1 && "$safe" == true ]] && ok "ST157 create $mode の結果を保持する" || fail "ST157 $mode ($out)"
  teardown
done
unset ORCA_CREATE_SETTLE_SECS


part_review_setup
ORCA_FAIL_WRITE_AT=workers-after-dispatch-design_review part_start --request-file "$REQ" >/dev/null 2>&1
ap="$SD/.dispatch/api"
jq 'del(.roles.design_review.dispatch,.roles.design_review.terminal,.roles.design_review.start_incomplete)' "$ap/workers.json" > "$ap/w"
mv "$ap/w" "$ap/workers.json"
echo '{"ok":true,"result":{"dispatch":null}}' > "$ORCA_STUB_DIR/orchestration_dispatch-show"
out=$(part_start --resume 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(grep -c 'worker-start --task task_design_review ' "$ORCA_STUB_DIR/calls.log")" -eq 2 ]] \
  && ok "ST160 Task だけと確認できた reviewer を起動" || fail "ST160 ($out)"
teardown; unset ORCA_CREATE_SETTLE_SECS

snapshot() {
  mkdir -p "$1"
  node -e '
    const { readFileSync, writeFileSync } = require("node:fs")
    const { basename, join } = require("node:path")
    const { createHash } = require("node:crypto")
    const [log, out, count, ...rest] = process.argv.slice(1)
    const hide = (text) => rest.slice(Number(count)).reduce((now, place, i) => (place ? now.replaceAll(place, `@${i}@`) : now), text)
    const save = (name, text) => {
      writeFileSync(join(out, name), hide(text))
      console.log(createHash("sha256").update(hide(text)).digest("hex").slice(0, 16))
    }
    const words = readFileSync(log, "utf8").split("\x1f")
    let n = 0
    words.forEach((word, i) => { if (words[i - 1] === "--spec") save(`spec-${++n}`, word) })
    save("calls", words.map((word, i) => (words[i - 1] === "--spec" ? "<spec>" : word)).join(" "))
    for (const file of rest.slice(0, Number(count))) save(basename(file), readFileSync(file, "utf8"))
  ' "$ORCA_STUB_DIR/argv.log" "$1" "$(($# - 1))" "${@:2}" "$R" "$P" "$WT" "${W1:-}" "${W2:-}" "${W3:-}" "${W4:-}"
}
between() { :; }
take() {
  local out=$1 config=$2; shift 2
  setup; SD="$R/.dispatch/s"; printf 'do the thing\n' > "$REQ"; four_roles
  printf '%s\n' "$config" > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
  start "$@" > "$ORCA_STUB_DIR/out" 2>&1; rc=$?
  if [[ "$(jq -r .integration_role "$SD/workers.json" 2>/dev/null)" == exec ]]; then
    design_done; between; exec_phase >> "$ORCA_STUB_DIR/out" 2>&1; rc=$((rc + $?))
  fi
  got=''
  if [[ "$rc" -eq 0 ]]; then
    got=$(snapshot "$out" "$SD/workers.json" | tr '\n' ' ')
  else
    cat "$ORCA_STUB_DIR/out" >&2
  fi
  for n in 1 2 3 4; do eval "git -C \"$R\" worktree remove --force \"\$W$n\"" >/dev/null 2>&1; done
  teardown; unset W1 W2 W3 W4
}

# 重さ無しの指示や呼び出しを意図して変えたら、基準値を取り直す。
T=$(mktemp -d)
two='{"review_mode":"on"}'
four='{"review_mode":"on","phase_b":"on"}'
fixed_start() {
  local scene=$1 expected=$2; shift 2
  take "$T/$scene" "$@"
  [[ "$rc" -eq 0 && "$got" == "$expected " ]] && ok "ST164 $scene" || fail "ST164 $scene: $got"
}
fixed_start direct '89b9e61f1bc8fa6d cd0d1c52c45bba76 0732748201bb9861' '{}'
fixed_start plan '5b352fea6f3fe5ad 028bee2da2f8d7d0 df457f2a0eb433b3 bfe82c77df17dd7b' "$two" --design-mode plan
fixed_start plan-parent '5b352fea6f3fe5ad eb18fe8b827ce3d4 df457f2a0eb433b3 e98d411fe25b7dba' "$two" --design-mode plan --ask-via parent
fixed_start brainstorm '5b352fea6f3fe5ad a5861d8390842071 df457f2a0eb433b3 bfe82c77df17dd7b' "$two" --design-mode brainstorm
fixed_start brainstorm-parent '5b352fea6f3fe5ad 58a899979410cd0c df457f2a0eb433b3 e98d411fe25b7dba' "$two" --design-mode brainstorm --ask-via parent
fixed_start four-plan '5b352fea6f3fe5ad f8ffa9d6e20c9e38 34b83ef465027787 147f3d1e8be083f3 1730c629b6be4d4a 1a1196e97cb275f7' "$four" --design-mode plan
fixed_start four-brainstorm-parent '5b352fea6f3fe5ad 4c4b89ccfbf6514f 34b83ef465027787 22e4e5a53636303e 1730c629b6be4d4a e8fb323fba265d49' "$four" --design-mode brainstorm --ask-via parent
fixed_start four-unattended '5b352fea6f3fe5ad 425a16028469e553 34b83ef465027787 420d6e03d9a83fc4 1730c629b6be4d4a 1f2aa6253ec0115b' "$four" --design-mode plan --unattended

for variant in answer parts-record child marked off ordinary; do
  for phase in resume exec; do
    setup; four_roles; SD="$R/.dispatch/s"; mkdir -p "$SD/roles/design"
    printf 'do the thing\n' > "$SD/request.md"
    jq -cn --arg root "$R" '{run_id:"run_x",parent_handle:"term_p",repo_root:$root}' > "$SD/run.json"
    echo '{"run_id":"run_x","integration_branch":"main","integration_role":"exec","integration":"merge","cleanup":"end","ask_via":"terminal","weight":"configured","phase_b":"on","roles":{"design":{},"exec":{}}}' > "$SD/workers.json"
    case "$variant" in
      answer) echo '{"split":"on"}' > "$SD/split.json";;
      parts-record) echo '{"run_id":"run_n","parent_handle":"term_w"}' > "$SD/parts.json";;
      child) part "$SD" api running;;
      marked) jq '.split="on"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json";;
      off) echo '{"split":"off"}' > "$SD/split.json";;
    esac
    if [[ "$phase" == resume ]]; then
      out=$(resume 2>&1); rc=$?
    else
      design_done
      out=$(exec_phase 2>&1); rc=$?
    fi
    case "$variant" in
      off|ordinary)
        [[ "$rc" -eq 0 ]] && ok "ST164 $variant $phase は通常どおり起きる" || fail "ST164 $variant $phase ($out)";;
      *)
        [[ "$rc" -eq 1 && "$out" == *'divided by an older version'* ]] \
          && ! grep -cE 'worktree create|worker-start' "$ORCA_STUB_DIR/calls.log" >/dev/null \
          && ok "ST164 $variant $phase は旧版の分割を断る" || fail "ST164 $variant $phase ($out)";;
    esac
    teardown; unset W1 W2 W3 W4
  done
done

light='{"review_mode":"on","phase_b":"on","roles":{"light":{"agent":"codex","model":"gpt-6.2-sol","effort":"medium"}}}'
take "$T/light" "$light" --weight light
take "$T/light-explicit" "$light" --design-mode plan --review-mode off --phase-b off --agent codex --model gpt-6.2-sol --effort medium
# 軽いタスクの指示は、作業の決まりの段落が 1 つ増えるだけで、ほかは一字も変わらない
without_rules() { perl -0pe 's/WORKING RULES\n.*?at the same time\.\n\n\n//s' "$1"; }
rules_count=$(grep -c '^WORKING RULES$' "$T/light/spec-1")
[[ "$rules_count" -eq 1 ]] && cmp -s <(without_rules "$T/light/spec-1") "$T/light-explicit/spec-1" && cmp -s "$T/light/calls" "$T/light-explicit/calls" &&
  [[ ! -e "$T/light/spec-2" ]] &&
  jq -e '.weight=="light" and .design_mode=="plan" and .review_mode=="off" and .phase_b=="off"
    and .integration_role=="design" and (.roles|keys)==["design"]
    and (.roles.design | [.agent,.model,.effort])==["codex","gpt-6.2-sol","medium"]' "$T/light/workers.json" >/dev/null \
  && ok "ST165 軽いタスクは専用の組で一人だけ起こす" || fail "ST165"

setup
out=$(start --weight light 2>&1); rc=$?
[[ "$rc" -eq 0 ]] && jq -e '.roles.design | [.agent,.model,.effort]==["claude","claude-opus-5-6[1m]","high"]' "$R/.dispatch/s/workers.json" >/dev/null \
  && ok "ST166 simple 用の組が未設定なら Opus で起こす" || fail "ST166 ($out)"
teardown

for phase_b in off on; do
  cfg=$two; [[ "$phase_b" == off ]] || cfg=$four
  take "$T/configured-$phase_b" "$cfg" --weight configured
  take "$T/configured-reference-$phase_b" "$cfg" --design-mode plan
  record="$T/configured-$phase_b/workers.json"
  jq -c 'del(.weight,.design_mode,.review_mode,.phase_b)' "$record" > "$T/without-weight"
  jq -e --arg phase "$phase_b" '.review_mode=="on" and .phase_b==$phase' "$record" >/dev/null &&
    cmp -s "$T/without-weight" "$T/configured-reference-$phase_b/workers.json" &&
    cmp -s "$T/configured-$phase_b/calls" "$T/configured-reference-$phase_b/calls" \
    && ok "ST167 設定どおり phase_b=$phase_b" || fail "ST167 $phase_b"
done

take "$T/discuss" "$two" --weight discuss
jq -e '.design_mode=="brainstorm"' "$T/discuss/workers.json" >/dev/null &&
  grep -c 'superpowers:brainstorming' "$T/discuss/spec-2" >/dev/null \
  && ok "ST168 相談から始める" || fail "ST168"

setup; SD="$R/.dispatch/s"
if start --weight design-only >/dev/null && jq -e '.phase_b=="on" and .integration_role=="exec"
     and (.roles.design.dispatch|length)>0 and (.roles.exec.dispatch|not)' "$SD/workers.json" >/dev/null; then
  design_done
  exec_phase >/dev/null && [[ -f "$SD/building.json" ]] && jq -e 'has("building")|not' "$SD/workers.json" >/dev/null \
    && ok "ST169 実装はあとから起こす" || fail "ST169 exec"
else
  fail "ST169 design"
fi
teardown

for variant in weighted legacy; do
  setup; four_roles; SD="$R/.dispatch/s"
  flags=(--design-mode plan)
  [[ "$variant" != weighted ]] || flags=(--weight design-only)
  start "${flags[@]}" >/dev/null 2>&1; first=$?
  design_done; git -C "$R" checkout -qb other
  : > "$ORCA_STUB_DIR/calls.log"
  out=$(exec_phase 2>&1); rc=$?
  if [[ "$first" -eq 0 && ! -e "$SD/building.json" ]] &&
    { [[ "$variant" == weighted && "$rc" -eq 1 && "$out" == *other* && "$out" == *main* ]] &&
      ! grep -c 'worktree create' "$ORCA_STUB_DIR/calls.log" >/dev/null ||
      [[ "$variant" == legacy && "$rc" -eq 0 ]]; }; then
    ok "ST169b checkout が変わった場合 $variant"
  else
    fail "ST169b $variant ($out)"
  fi
  teardown; unset W1 W2 W3 W4
done

setup; four_roles; SD="$R/.dispatch/s"
printf '%s\n' '{"phase_b":"on"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
start --weight design-only >/dev/null 2>&1; first=$?
design_done
: > "$ORCA_STUB_DIR/calls.log"
out=$(ORCA_FAIL_WRITE_AT=building exec_phase 2>&1); blocked=$?
if [[ "$first" -eq 0 && "$blocked" -eq 1 ]] &&
  ! grep -cE 'worktree create|task-create' "$ORCA_STUB_DIR/calls.log" >/dev/null; then
  echo '{"ok":true,"result":{"task":{"id":"task_wrong","run_id":"run_wrong"}}}' > "$ORCA_STUB_DIR/orchestration_task-create"
  exec_phase >/dev/null 2>&1; partial=$?
  if [[ "$partial" -eq 1 && -e "$SD/building.json" ]] &&
    jq -e '.roles.exec | .worktree_id and (has("task")|not) and (has("dispatch")|not)' "$SD/workers.json" >/dev/null; then
    echo '{"ok":true,"result":{"task":{"id":"task_exec","run_id":"run_x"}}}' > "$ORCA_STUB_DIR/orchestration_task-create"
    exec_phase >/dev/null && ok "ST169c 途中で止まった起動を再開する" || fail "ST169c retry"
  else fail "ST169c partial"; fi
else fail "ST169c building ($out)"; fi
teardown; unset W1 W2 W3 W4

setup; four_roles; SD="$R/.dispatch/s"
if start --weight design-only >/dev/null 2>&1; then
  design_done
  echo '{"merged":false,"not_used":"too big","base":"main","branch":"orca/s-2"}' > "$SD/integration-result.json"
  git -C "$R" worktree remove --force "$W2" && git -C "$R" branch -D orca/s-2 >/dev/null &&
    exec_phase >/dev/null && [[ -f "$SD/building.json" ]] &&
    jq -e '.roles.exec.dispatch|length>0' "$SD/workers.json" >/dev/null \
    && ok "ST169d 一度使わないと記録しても実装を始められる" || fail "ST169d exec"
else fail "ST169d design"; fi
teardown; unset W1 W2 W3 W4

take "$T/light-review" "$light" --weight light --review-mode on
take "$T/design-discuss" "$four" --weight design-only --design-mode brainstorm
jq -e '.review_mode=="on" and (.roles|keys)==["design","design_review"]' "$T/light-review/workers.json" >/dev/null &&
  jq -e '.design_mode=="brainstorm"' "$T/design-discuss/workers.json" >/dev/null \
  && ok "ST170 明示した旗が重さの既定値に優先する" || fail "ST170"

for args in '--weight heavy' '--weight configured --unattended' \
  '--weight configured --transport mail --host-repo owner/repo --base-branch main --worker-orca /bin/orca' \
  '--weight design-only --phase-b off' '--weight light --phase-b on' '--weight divide --unattended' \
  '--weight divide --transport mail --host-repo owner/repo --base-branch main --worker-orca /bin/orca' \
  '--resume --weight light' '--resume --weight divide' '--phase exec --weight light'; do
  setup
  read -r -a flags <<<"$args"
  case "$args" in
    --resume*) out=$(resume "${flags[@]:1}" 2>&1); rc=$? ;;
    --phase*) out=$(exec_phase --weight light 2>&1); rc=$? ;;
    *) out=$(start "${flags[@]}" 2>&1); rc=$? ;;
  esac
  [[ "$rc" -eq 2 && "$out" == *--weight* ]] && ! grep -c 'run-create' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok "ST171 $args" || fail "ST171 $args ($out)"
  teardown
done
# 空の重さは旗を省いた場合と同じ。
take "$T/empty-weight" '{}' --weight ''
[[ "$rc" -eq 0 && "$got" == '89b9e61f1bc8fa6d cd0d1c52c45bba76 0732748201bb9861 ' ]] \
  && ok "ST171 空の重さは指定なしと同じ" || fail "ST171 empty-weight: $got"

for mode in with-light without-light; do
  setup; four_roles; SD="$R/.dispatch/s"; mkdir -p "$SD"
  printf 'do the thing\n' > "$SD/request.md"
  jq -cn --arg root "$R" '{run_id:"run_x",parent_handle:"term_p",repo_root:$root}' > "$SD/run.json"
  echo '{"run_id":"run_x","integration_branch":"main","integration_role":"design","integration":"merge","cleanup":"end","ask_via":"terminal","weight":"light","design_mode":"plan","review_mode":"off","phase_b":"off","roles":{}}' > "$SD/workers.json"
  cfg=$four; [[ "$mode" != with-light ]] || cfg=$(jq -c '.design_mode="brainstorm"' <<<"$light")
  printf '%s\n' "$cfg" > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
  out=$(resume 2>&1); rc=$?
  if [[ "$mode" == with-light && "$rc" -eq 0 ]]; then
    snapshot "$T/resumed-light" >/dev/null
    cmp -s "$T/light/spec-1" "$T/resumed-light/spec-1" && [[ ! -e "$T/resumed-light/spec-2" ]] \
      && ok "ST172 記録した進め方を再開する" || fail "ST172 light spec"
  elif [[ "$mode" == without-light && "$rc" -eq 0 ]] &&
    jq -e '.roles.design | [.agent,.effort]==["claude","high"]' "$SD/workers.json" >/dev/null; then
    ok "ST172 simple 用の組がなくなったら既定で再開する"
  else fail "ST172 $mode ($out)"; fi
  teardown; unset W1 W2 W3 W4
done

for review in on off; do
  if [[ "$review" == on ]]; then
    cfg=$four
    between() { echo '{}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"; }
  else
    cfg='{"phase_b":"on"}'
    between() { printf '%s\n' "$four" > "$ORCA_DISPATCH_CONFIG_HOME/config.json"; }
  fi
  take "$T/recorded-$review" "$cfg" --weight configured
  [[ "$rc" -eq 0 ]] &&
    jq -e --arg review "$review" '.roles | (.exec.dispatch|length)>0
      and ((.exec_review.dispatch|type) == (if $review=="on" then "string" else "null" end))' "$T/recorded-$review/workers.json" >/dev/null \
    && ok "ST172 段をまたいでレビュー構成を維持する $review" || fail "ST172 $review"
done
between() { :; }

for weight in configured design-only discuss; do
  mode=plan; [[ "$weight" != discuss ]] || mode=brainstorm
  take "$T/possible" "$four" --weight "$weight"
  take "$T/legacy" "$four" --design-mode "$mode"
  equivalent=true
  for n in 1 2 3 4; do
    cmp -s "$T/possible/spec-$n" "$T/legacy/spec-$n" || equivalent=false
  done
  [[ "$equivalent" == true ]] && ok "ST173 $weight と従来の指示が一致する" || fail "ST173 $weight"
done
take "$T/possible-one" '{}' --weight configured
take "$T/legacy-one" '{}' --design-mode plan
cmp -s "$T/possible-one/spec-1" "$T/legacy-one/spec-1" && ok "ST173 review 無しの設計役" || fail "ST173 one"

for weight in divide configured design-only discuss light; do
  setup; four_roles; SD="$R/.dispatch/s"
  cfg=$four; [[ "$weight" != light ]] || cfg=$light
  printf '%s\n' "$cfg" > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
  out=$(start --weight "$weight" 2>&1); rc=$?
  if [[ "$rc" -eq 0 && "$weight" == divide && -d "$SD/parts" && -s "$SD/split-guide.md" ]] ||
    [[ "$rc" -eq 0 && "$weight" != divide && ! -e "$SD/parts" && ! -e "$SD/split-guide.md" ]]; then
    ok "ST175 $weight の手順書の有無"
  else fail "ST175 $weight ($out)"; fi
  teardown; unset W1 W2 W3 W4
done

take "$T/light-review-explicit" "$light" --design-mode plan --review-mode on --phase-b off --agent codex --model gpt-6.2-sol --effort medium
# 作業の決まりが載るのは作る役だけで、レビュー役の指示は変わらない
cmp -s "$T/light-review/spec-1" "$T/light-review-explicit/spec-1" &&
  [[ "$(grep -c '^WORKING RULES$' "$T/light-review/spec-2")" -eq 1 ]] &&
  cmp -s <(without_rules "$T/light-review/spec-2") "$T/light-review-explicit/spec-2" \
  && ok "ST177 軽いタスクの指示文はレビュー付きでも同じ" || fail "ST177"

setup; four_roles; SD="$R/.dispatch/s"
start --weight configured >/dev/null 2>&1; first=$?
design_done; printf '\n## Parts\n' >> "$SD/plan.md"
out=$(exec_phase 2>&1); rc=$?
[[ "$first/$rc" == 0/0 ]] && ok 'ST180 計画の見出しにかかわらず実装を起こす' || fail "ST180 ($out)"
teardown; unset W1 W2 W3 W4

take "$T/divide-options" "$four" --weight divide --agent codex --model gpt-6.2-sol --effort high --phase-b off
jq -e '(.roles.design|[.agent,.model,.effort])==["codex","gpt-6.2-sol","high"] and .phase_b=="off"
  and .part_config.phase_b=="off" and .part_config.review_mode=="on"
  and (.part_config.roles|keys)==["design","design_review"] and .part_config.roles.design.agent=="claude"' \
  "$T/divide-options/workers.json" >/dev/null && ok "ST189 指定の届く先" || fail "ST189"
take "$T/divide-no-review" "$four" --weight divide --review-mode off
jq -e '(.roles|keys)==["design"] and (.part_config.roles|keys)==["design","exec"]' "$T/divide-no-review/workers.json" >/dev/null \
  && ! grep -c 'looks twice' "$T/divide-no-review/spec-1" >/dev/null \
  && ok "ST189 レビュー無しは両方に効く" || fail "ST189 review"

setup; four_roles; SD="$R/.dispatch/s"; mkdir -p "$SD"
cp "$REQ" "$SD/request.md"
jq -cn --arg root "$R" '{run_id:"run_x",parent_handle:"term_p",repo_root:$root}' > "$SD/run.json"
echo '{"run_id":"run_x","integration_branch":"main","integration_role":"design","integration":"merge","cleanup":"end","ask_via":"terminal","weight":"divide","split":"on","design_mode":"plan","review_mode":"on","phase_b":"off","roles":{},"part_config":{"review_mode":"on","phase_b":"on","setup":"skip","roles":{"design":{"agent":"claude"},"design_review":{"agent":"codex"},"exec":{"agent":"codex"},"exec_review":{"agent":"claude"}}}}' > "$SD/workers.json"
before=$(jq -c '.part_config' "$SD/workers.json")
echo '{"phase_b":"off","review_mode":"off","setup":"run"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
out=$(resume --phase-b off 2>&1); conflict=$?
out2=$(resume --phase-b on 2>&1); rc=$?
[[ "$conflict/$rc" == 2/0 && "$out" == *'differs from the recorded value'* && "$before" == "$(jq -c '.part_config' "$SD/workers.json")" ]] \
  && ok 'ST190 再開は孫タスクの設定を読み直さない' || fail "ST190 ($out / $out2)"
out=$(exec_phase 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'phase_b is off; there is no exec role to start'* ]] \
  && ok 'ST191 進行役の実装の段を断る' || fail "ST191 ($out)"
teardown; unset W1 W2 W3 W4

rm -rf "$T"

# ST181: 実装の段は、今の子のブランチから、その孫タスクの計画で起こす。
part_review_setup; full_part "$SD" api planned; ap="$SD/.dispatch/api"
echo '{"confirmed_at":1}' > "$ap/roles/design_review/stopped.json"
git -C "$WT" -c user.email=t@e -c user.name=t commit --allow-empty -qm merged-other
out=$(part_exec 2>&1); rc=$?
starts=$(LC_ALL=C grep 'orchestration worker-start' "$ORCA_STUB_DIR/calls.log"); args=$(tr '\037' '\n' < "$ORCA_STUB_DIR/argv.log")
[[ "$rc" -eq 0 && "$starts" == *'--task task_exec_review'*$'\n'*'--task task_exec '* \
  && "$(git -C "$ORCA_STUB_DIR/s_api-exec" rev-parse HEAD)" == "$(git -C "$WT" rev-parse HEAD)" \
  && "$args" == *"$ap/plan.md"* && "$args" != *"$SD/plan.md"* && "$args" == *"$SD/division.md"* \
  && "$args" == *'only this branch is merged'* && "$args" == *'**Change only the files your brief gives you.**'* \
  && "$args" == *'told: "unanswered"'* && "$args" == *'told: "dropped"'* && "$args" == *'--resume <message id>'* \
  && "$args" == *'Ask the worker that coordinates'* ]] \
  && ok "ST181 実装の段を起こす" || fail "ST181 ($out)"
teardown

for mode in nested undivided old missing-resume missing-exec merged not-used stopped design-build dispatched incomplete designing no-plan; do
  part_review_setup; command=exec
  case "$mode" in
    nested) jq '.part_of="/tmp/parent"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"; reason='is itself a part';;
    undivided) jq 'del(.split)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"; reason='is not being built in parts';;
    old) jq 'del(.part_config)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"; reason='divided by an older version';;
    missing-resume) command=resume; reason='there is no part api to resume';;
    missing-exec) reason='there is no part api to build';;
    merged) full_part "$SD" api merged; reason='is already merged';;
    not-used)
      full_part "$SD" api planned; full_part "$SD" ui building
      echo '{"not_used":"why"}' > "$SD/.dispatch/api/integration-result.json"
      jq '.at_once=1' "$SD/division.json" > "$SD/d"; mv "$SD/d" "$SD/division.json"
      reason='was recorded as not used';;
    stopped)
      full_part "$SD" api planned; echo '{}' > "$SD/.dispatch/api/roles/exec/stopped.json"
      reason='was told to stop';;
    design-build)
      divided_task "$SD" on off; full_part "$SD" api designing; reason='its design builds it';;
    dispatched) full_part "$SD" api building; reason='the exec role has already started';;
    incomplete)
      full_part "$SD" api building; ap="$SD/.dispatch/api"; reason='the exec start did not complete'
      jq '.roles.exec.start_incomplete=true' "$ap/workers.json" > "$ap/w"; mv "$ap/w" "$ap/workers.json";;
    designing) full_part "$SD" api designing; reason='is running, not planned';;
    no-plan) full_part "$SD" api planned; rm "$SD/.dispatch/api/plan.md"; reason='plan.md is missing or empty';;
  esac
  if [[ "$command" == resume ]]; then out=$(part_start --resume 2>&1); else out=$(part_exec 2>&1); fi
  rc=$?
  [[ "$rc" -eq 1 && "$out" == *"$reason"*'nothing was created' ]] \
    && ! grep -cE 'worktree create|orchestration run-create' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok "ST182 $mode を拒否する" || fail "ST182 $mode ($out)"
  teardown
done

part_review_setup; rm "$SD/division.json"
for mode in new resume exec; do
  case "$mode" in
    new) out=$(part_start --request-file "$REQ" 2>&1);;
    resume) out=$(part_start --resume 2>&1);;
    exec) out=$(part_exec 2>&1);;
  esac
  rc=$?
  [[ "$rc" -eq 1 && "$out" == *record-division.ts*'nothing was created' && "$out" == *division.md* ]] \
    && ok "ST183 OK がなければ $mode は起動しない" || fail "ST183 $mode ($out)"
done
teardown

part_review_setup
record_part_approval() { node "$P/skills/orca-team-dispatch-task/scripts/record-division.ts" --status-dir "$SD" "$@"; }
record_part_approval --parts api >/dev/null
full_part "$SD" api planned
echo 'db' >> "$SD/division.md"
out=$(node "$P/bin/orca-start.ts" --part-of "$SD" --slug db --request-file "$REQ" 2>&1); rc=$?
out2=$(part_exec 2>&1); rc2=$?
record_part_approval --add api-2 --why 'correction' >/dev/null
out3=$(node "$P/bin/orca-start.ts" --part-of "$SD" --slug api-2 --request-file "$REQ" 2>&1); rc3=$?
[[ "$rc/$rc2/$rc3" == 1/0/0 && "$out" == *'is not in the division the user agreed to'* && ! -e "$SD/.dispatch/db" ]] \
  && ok "ST183 OK のある孫タスクだけを起こす" || fail "ST183 ($out / $out2 / $out3)"
teardown

for mode in added planned waiting_review; do
  part_review_setup; record_part_approval --parts api,ui >/dev/null
  case "$mode" in
    added) record_part_approval --add api-2 --why 'correction' >/dev/null;;
    *) full_part "$SD" api "$mode";;
  esac
  record_part_approval --parts ui >/dev/null
  case "$mode" in
    added) out=$(node "$P/bin/orca-start.ts" --part-of "$SD" --slug api-2 --request-file "$REQ" 2>&1);;
    planned) out=$(part_exec 2>&1);;
    waiting_review) out=$(part_start --resume 2>&1);;
  esac
  rc=$?
  [[ "$rc" -eq 1 && "$out" == *'is not in the division the user agreed to'* ]] \
    && { [[ "$mode" == added ]] || [[ "$out" == *--not-used* ]]; } \
    && ! grep -cE 'worktree create|orchestration worker-start' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok "ST183 外した $mode は起動しない" || fail "ST183 $mode ($out)"
  teardown
done

part_review_setup; full_part "$SD" api planned; full_part "$SD" ui planned
jq '.at_once=1' "$SD/division.json" > "$SD/d"; mv "$SD/d" "$SD/division.json"
out=$(part_exec 2>&1); rc=$?
out2=$(node "$P/bin/orca-start.ts" --part-of "$SD" --slug db --request-file "$REQ" 2>&1); rc2=$?
[[ "$rc/$rc2" == 0/1 && "$out2" == *'2 parts are already running'* && ! -e "$SD/.dispatch/db" ]] \
  && ok "ST184 上限は新しい孫タスクだけに効く" || fail "ST184 ($out / $out2)"
teardown
part_review_setup; full_part "$SD" api waiting_review; full_part "$SD" ui building
jq '.at_once=1' "$SD/division.json" > "$SD/d"; mv "$SD/d" "$SD/division.json"
out=$(part_start --resume 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(grep -c 'orchestration worker-start' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && grep -c 'worker-start --task task_design ' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "ST184 起動途中の孫タスクは続けられる" || fail "ST184 resume ($out)"
teardown

for review in on off; do
  for phase_b in on off; do
    part_review_setup; divided_task "$SD" "$review" "$phase_b"
    out=$(part_start --request-file "$REQ" 2>&1); rc=$?
    order=$(LC_ALL=C sed -nE 's/^orchestration worker-start --task task_([^ ]+).*/\1/p' "$ORCA_STUB_DIR/calls.log")
    args=$(tr '\037' '\n' < "$ORCA_STUB_DIR/argv.log")
    expected=design; [[ "$review" == off ]] || expected=$'design_review\ndesign'
    role=design; [[ "$phase_b" == off ]] || role=exec
    [[ "$rc" -eq 0 && "$order" == "$expected" && "$(jq -r '.integration_role' "$SD/.dispatch/api/workers.json")" == "$role" ]] \
      && ok "ST185 $review/$phase_b の設計の役を起こす" || fail "ST185 $review/$phase_b ($out / $order)"
    if [[ "$phase_b" == off ]]; then
      out2=$(part_exec 2>&1); rc2=$?
      [[ "$rc2" -eq 1 && "$out2" == *'its design builds it'* && "$args" == *'Do the work in this worktree'* \
        && "$args" == *'only this branch is merged'* ]] && ok 'ST185 設計が成果を作る' || fail "ST185 ($out2)"
    fi
    teardown
  done
done

part_review_setup
jq '.part_config.roles |= map_values(.+{model:"frozen-model",effort:"high"})' "$SD/workers.json" > "$SD/w"
mv "$SD/w" "$SD/workers.json"
mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
echo '{"review_mode":"off","phase_b":"off","roles":{"design":{"agent":"codex","model":"changed"}}}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
out=$(part_start --request-file "$REQ" 2>&1); rc=$?
full_part "$SD" api planned
out2=$(part_exec 2>&1); rc2=$?
starts=$(LC_ALL=C grep 'orchestration worker-start' "$ORCA_STUB_DIR/calls.log")
[[ "$rc/$rc2" == 0/0 && "$(grep -c -- '--model frozen-model --effort high' <<< "$starts")" -eq 4 ]] \
  && grep -cE 'task_design .*--agent claude' <<< "$starts" >/dev/null \
  && grep -cE 'task_exec .*--agent codex' <<< "$starts" >/dev/null \
  && ok 'ST186 両段で dispatch 時の役の組を使う' || fail "ST186 ($out / $out2 / $starts)"
teardown

part_setup
for mode in invalid-phase mixed-request mixed-resume extra; do
  case "$mode" in
    invalid-phase) args=(--phase other --request-file "$REQ");;
    mixed-request) args=(--phase exec --request-file "$REQ");;
    mixed-resume) args=(--phase exec --resume);;
    extra) args=(--request-file "$REQ" --agent codex);;
  esac
  out=$(part_start "${args[@]}" 2>&1); rc=$?
  [[ "$rc" -eq 2 && ! -e "$SD/.dispatch/api" ]] && ok "ST187 $mode を拒否する" || fail "ST187 $mode ($out)"
done
teardown

part_review_setup; full_part "$SD" api planned; echo exec_review > "$ORCA_STUB_DIR/fail-next-tree"
out=$(part_exec 2>&1); rc=$?
rm -f "$ORCA_STUB_DIR/fail-next-tree" "$ORCA_STUB_DIR/create.fail"
out2=$(part_exec 2>&1); rc2=$?
[[ "$rc" -eq 1 && "$out" == *'continue with:'*'--phase exec'* && "$rc2" -eq 0 && -s "$SD/.dispatch/api/plan.md" ]] \
  && [[ "$(grep -c 'worker-start --task task_exec_review ' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && ok "ST188 途中で止まった実装の段を続ける" || fail "ST188 ($out / $out2)"
teardown

part_setup
for pid in $$ 99999999; do
  echo "$pid" > "$SD/parts.lock"
  reason='delete it and run this again'; [[ "$pid" != $$ ]] || reason='another start command is still running'
  out=$(part_start --request-file "$REQ" 2>&1); rc=$?
  [[ "$rc" -eq 1 && "$out" == *"$pid"*"$reason"* && "$(cat "$SD/parts.lock")" == "$pid" ]] \
    && ! grep -cE 'worktree create|orchestration run-create' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok 'ST192 既存の印を保持する' || fail "ST192 ($out)"
done
rm "$SD/parts.lock"; rm "$SD/division.json"
part_start --request-file "$REQ" >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 && ! -e "$SD/parts.lock" ]] && ok 'ST192 断ると自分の印を外す' || fail "ST192 refusal ($rc)"
record_part_approval --parts api >/dev/null
out=$(part_start --request-file "$REQ" 2>&1); rc=$?
[[ "$rc" -eq 0 && ! -e "$SD/parts.lock" ]] && ok 'ST192 起動すると自分の印を外す' || fail "ST192 ($out)"
teardown

# ST193-201: --machine は、設定から遠くのマシンを引いて light と configured を mail で起こす。
# shellcheck source=lib/remote-fixture.sh
source "$P/test/lib/remote-fixture.sh"
remote_fixture() {   # $1=global 設定に足す JSON
  remote_origin "$R" && remote_config "${1:-}" || fail "remote_fixture"
  mail_fixture
  echo '{"ok":true,"result":{"worktrees":[{"id":"remote_wt","path":"/nonexistent-remote/worktrees/s","branch":"refs/heads/orca/mail"}]}}' \
    > "$ORCA_STUB_DIR/worktree_list"
}
machine_start() { start --machine env-1 "$@"; }
machine_teardown() { remote_teardown; teardown; }
nothing_created() {
  [[ ! -e "$R/.dispatch/s" ]] && ! grep -cE 'run-create|task-create|worker-start|worktree create' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ! grep -cxF '.dispatch/' "$R/.git/info/exclude" >/dev/null
}
full_specs() { awk -v RS='\037' 'prev == "--spec" { print $0 } { prev = $0 }' "$ORCA_STUB_DIR/argv.log"; }

setup; remote_fixture '{"cleanup":"pr_created","design_mode":"brainstorm"}'
[[ "$(git -C "$R" remote get-url origin)" == git@github.com:o/r.git \
  && "$(git -C "$R" ls-remote origin refs/heads/main | cut -f1)" == "$(git -C "$R" rev-parse HEAD)" ]] \
  && ok "ST193 fixture の origin" || fail "ST193 fixture"
out=$(machine_start --weight configured --ask-via terminal 2>&1); rc=$?
fixed=$(grep 'fixed to' <<<"$out")
[[ "$rc" -eq 0 && "$(wc -l <<<"$fixed" | tr -d ' ')" -eq 1 && "$fixed" == *'integration is fixed to pr'* && "$fixed" == *'ask_via is fixed to parent'* ]] \
  && ! grep -c 'worktree create' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && grep -c 'worker-start --task task_x --on env-1 --worktree new-top-level --repo id:R --name s --base-branch origin/main ' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "ST193 --machine で遠くに起こす" || fail "ST193 (rc=$rc) $out"
jq -e --arg checkout "$REMOTE_CHECKOUT" '.transport=="mail" and .origin=="manual" and .machine=="Mac 2" and .environment=="env-1"
  and .host_repo=="id:R" and .base_branch=="origin/main" and .worker_orca=="/remote/bin/orca" and .machine_checkout==$checkout
  and .integration=="pr" and .ask_via=="parent" and .cleanup=="pr_created" and .integration_branch=="main"
  and .weight=="configured" and .design_mode=="plan" and .review_mode=="off" and .phase_b=="off"
  and .roles.design.environment=="env-1" and .roles.design.dispatch=="ctx_x"' "$R/.dispatch/s/workers.json" >/dev/null \
  && ok "ST193 記録の形" || fail "ST193 record $(jq -c . "$R/.dispatch/s/workers.json")"
[[ "$(full_specs)" == *"$MARK"* && "$(full_specs)" != *auto-result.json* ]] && ok "ST193 手動の指示文" || fail "ST193 spec"
machine_teardown

# ST208: 直接の取り込みは、旗か remote_integration で選んだときだけ。PR のための片付け方は記録しない
for how in flag setting; do
  extra='{"cleanup":"pr_created"}'; flags=(--integration merge); [[ "$how" == flag ]] || { extra='{"cleanup":"pr_created","integration":"pr","remote_integration":"merge"}'; flags=(); }
  setup; remote_fixture "$extra"; out=$(machine_start --weight configured ${flags[@]+"${flags[@]}"} 2>&1); rc=$?
  [[ "$rc" -eq 0 ]] && jq -e '.integration=="merge" and .cleanup=="end" and .origin=="manual"' "$R/.dispatch/s/workers.json" >/dev/null \
    && ok "ST208 遠くの成果を直接取り込む（${how}）" || fail "ST208 $how (rc=$rc) $out"
  machine_teardown
done
setup; remote_fixture '{"remote_integration":"merge"}'; machine_start --weight configured --integration pr >/dev/null 2>&1
a=$(jq -r .integration "$R/.dispatch/s/workers.json"); machine_teardown
setup; mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"; echo '{"remote_integration":"merge","integration":"pr"}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"; start >/dev/null 2>&1
b=$(jq -r .integration "$R/.dispatch/s/workers.json"); teardown
[[ "$a/$b" == pr/pr ]] && ok 'ST208 旗が設定に勝ち、手元のタスクには効かない' || fail "ST208 precedence ($a/$b)"

# ST209: 続けて頼む light。記録と指示文に載り、選ばなければ今までどおり 1 回で終わる
light='"roles":{"light":{"agent":"codex","model":"gpt-6.2-sol","effort":"high"}}'
light_run() {   # $1=設定 $2=here|remote 残り=旗。LM=記録された light_mode、SPEC=指示文
  local config=$1 where=$2; shift 2; setup
  if [[ "$where" == remote ]]; then remote_fixture "$config"; out=$(machine_start --weight light "$@" 2>&1); rc=$?
  else mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"; echo "$config" > "$ORCA_DISPATCH_CONFIG_HOME/config.json"; out=$(start --weight light "$@" 2>&1); rc=$?; fi
  LM=$(jq -r '.light_mode // "none"' "$R/.dispatch/s/workers.json" 2>/dev/null); SPEC=$(full_specs)
  if [[ "$where" == remote ]]; then machine_teardown; else teardown; fi
}
for where in here remote; do
  light_run "{$light}" "$where"; a=$LM; [[ "$SPEC" == *'You may use subagents'*'.claude/agents/'* && "$SPEC" != *round-ready* ]] || a=spec
  light_run "{$light}" "$where" --light-mode rounds; b=$LM; [[ "$SPEC" == *'You may use subagents'*'.claude/agents/'* && "$SPEC" == *'round-ready: <nonce>'* && "$SPEC" == *'finish-request: <nonce>'* ]] || b=spec
  light_run "{\"light_mode\":\"rounds\",$light}" "$where"; c=$LM
  light_run "{\"light_mode\":\"rounds\",$light}" "$where" --light-mode once; d=$LM
  light_run "{\"light_mode\":\"rounds\",$light}" "$where" --review-mode on; e=$LM; [[ "$out" == *'runs as a single request'* ]] || e=quiet
  [[ "$a/$b/$c/$d/$e" == none/rounds/rounds/none/none ]] && ok "ST209 続けて頼む light（${where}）" || fail "ST209 $where ($a/$b/$c/$d/$e) $out"
done
setup; mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"; echo "{\"light_mode\":\"rounds\",$light}" > "$ORCA_DISPATCH_CONFIG_HOME/config.json"; start --weight configured >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && "$(full_specs)" != *'You may use subagents'* && "$(jq -r '.light_mode // "none"' "$R/.dispatch/s/workers.json")" == none ]] && ok 'ST209 ほかの重さには効かない' || fail "ST209 configured ($rc)"; teardown
setup; bad=""
for args in '--weight configured --light-mode rounds' '--light-mode rounds' '--weight light --light-mode often' '--weight light --light-mode rounds --review-mode on'; do
  # shellcheck disable=SC2086
  start $args >/dev/null 2>&1; [[ $? -eq 2 && ! -e "$R/.dispatch/s" ]] || bad="$bad [$args]"
done
node "$P/bin/orca-start.ts" --slug s --repo-root "$R" --resume --light-mode rounds >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [resume]"
[[ -z "$bad" ]] && ok 'ST209 使えない組み合わせ' || fail "ST209$bad"; teardown

# 設定がもう pr と parent なら、固定したと言わない。2 つ目のタスクは同じ Run に入る
setup; remote_fixture '{"integration":"pr","ask_via":"parent"}'
out=$(machine_start --weight configured --run run_x 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" != *'fixed to'* ]] && ! grep -c 'run-create' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && every_has_run worker-start run_x && ok "ST193b 同じ Run に足す" || fail "ST193b (rc=$rc) $out"
machine_teardown

setup; remote_fixture '{"review_mode":"on","phase_b":"on","roles":{"light":{"agent":"codex","model":"gpt-6.2-sol","effort":"high"}}}'
out=$(machine_start --weight light 2>&1); rc=$?
[[ "$rc" -eq 0 && "$(grep -c 'orchestration worker-start' "$ORCA_STUB_DIR/calls.log")" -eq 1 && "$(full_specs)" != *auto-result.json* ]] \
  && grep -c -- '--on env-1 .*--agent codex --model gpt-6.2-sol --effort high' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && jq -e '.weight=="light" and (.roles|keys)==["design"] and .roles.design.agent=="codex"' "$R/.dispatch/s/workers.json" >/dev/null \
  && ok "ST194 light は一人だけ" || fail "ST194 (rc=$rc) $out"
machine_teardown

unsupported='cannot run on another machine yet; use light or configured, or start it on this machine'
while IFS='|' read -r args want; do
  setup; remote_fixture; read -r -a flags <<<"$args"
  out=$(machine_start "${flags[@]}" 2>&1); rc=$?
  [[ "$rc" -eq 2 && "$out" == *"$want"* && "$out" != *'unknown option'* ]] && nothing_created \
    && ok "ST195 $args" || fail "ST195 $args (rc=$rc) $out"
  machine_teardown
done <<ROWS
--weight discuss|--weight discuss $unsupported
--weight design-only|--weight design-only $unsupported
--weight divide|--weight divide $unsupported
--effort high|$unsupported
--weight configured --design-mode brainstorm|--design-mode brainstorm
--weight configured --transport mail --host-repo id:R --base-branch origin/main --worker-orca orca|--machine cannot be combined with
--weight configured --on env-2|--machine cannot be combined with
--weight configured --unattended|--machine cannot be combined with
ROWS
setup; remote_fixture
out=$(start --machine '' --weight light 2>&1); rc=$?
out2=$(node "$P/bin/orca-start.ts" --slug s --repo-root "$R" --resume --machine env-1 2>&1); rc2=$?
out3=$(exec_phase --machine env-1 2>&1); rc3=$?
out4=$(node "$P/bin/orca-start.ts" --part-of "$R" --slug s --request-file "$REQ" --machine env-1 2>&1); rc4=$?
[[ "$rc/$rc2/$rc3/$rc4" == 2/2/2/2 && "$out$out2$out3$out4" != *'unknown option'* ]] && nothing_created \
  && ok "ST195 空の値・続きの段・孫タスク" || fail "ST195 ($out / $out2 / $out3 / $out4)"
machine_teardown

seed_commit() { git -C "$R" -c user.email=t@e -c user.name=t commit -q --allow-empty -m "$1"; }
for mode in ahead behind diverged absent; do
  setup; remote_fixture
  case "$mode" in
    ahead) seed_commit local;;
    behind) seed_commit theirs; git -C "$R" push -q origin main; git -C "$R" reset -q --hard HEAD~1;;
    diverged) seed_commit theirs; git -C "$R" push -q origin main; git -C "$R" reset -q --hard HEAD~1; seed_commit ours;;
    absent) git -C "$R" checkout -q -b feature;;
  esac
  before=$(git -C "$REMOTE_BARE" for-each-ref)
  local_sha=$(git -C "$R" rev-parse HEAD); theirs=$(git -C "$REMOTE_BARE" rev-parse main)
  [[ "$mode" != absent ]] || theirs='not on origin'
  out=$(machine_start --weight configured 2>&1); rc=$?
  [[ "$rc" -eq 1 && "$out" == *"$local_sha"* && "$out" == *"$theirs"* && "$out" == *push* \
    && "$(git -C "$REMOTE_BARE" for-each-ref)" == "$before" ]] && nothing_created \
    && ok "ST196 $mode" || fail "ST196 $mode (rc=$rc) $out"
  machine_teardown
done

# 今すぐ起こさない役も、あとで起こす役なら先に確かめる
while IFS='|' read -r role args config; do
  setup; remote_fixture "$config"; remote_edit '.remote.machines[0].agents=["claude"]'
  read -r -a flags <<<"$args"
  out=$(machine_start "${flags[@]}" 2>&1); rc=$?
  line=$(grep "'$role'" <<<"$out")
  [[ "$rc" -eq 1 && "$line" == *codex* && "$line" == *'Mac 2'* ]] && nothing_created \
    && ok "ST197 $role $args" || fail "ST197 $role $args (rc=$rc) $out"
  machine_teardown
done <<'ROWS'
exec|--weight configured|{"phase_b":"on"}
design_review|--weight configured|{"review_mode":"on"}
exec_review|--weight configured|{"review_mode":"on","phase_b":"on","roles":{"design_review":{"agent":"claude"},"exec":{"agent":"claude"},"exec_review":{"agent":"codex"}}}
design|--weight light|{"roles":{"light":{"agent":"codex"}}}
ROWS

setup; remote_fixture '{"review_mode":"on","phase_b":"on"}'; multi_workers
out=$(machine_start --weight configured 2>&1); rc=$?
remote_edit '.remote={enabled:false,machines:[]}'
printf '{"status":"done"}\n' > "$R/.dispatch/s/roles/design/status.json"
plan=$'# 計画\n\n1. `lib/a.ts` を直す\n2. $HOME は展開しない'
printf '%s\n' "$plan" > "$R/.dispatch/s/plan.md"
: > "$ORCA_STUB_DIR/calls.log"; : > "$ORCA_STUB_DIR/argv.log"
out2=$(exec_phase 2>&1); rc2=$?
[[ "$rc/$rc2" == 0/0 && "$(grep 'worker-start' "$ORCA_STUB_DIR/calls.log" | sed -E 's/.*--on ([^ ]+) .*--name ([^ ]+) .*/\1 \2/' | paste -sd, -)" == 'env-1 s-exec-review,env-1 s-exec' \
  && "$(full_specs)" == *"$plan"* && "$(full_specs)" != *auto-result.json* ]] \
  && jq -e '.origin=="manual" and .machine=="Mac 2" and .ask_via=="parent" and .integration=="pr"' "$R/.dispatch/s/workers.json" >/dev/null \
  && ok "ST198 実装の段は記録だけで同じマシンに起きる" || fail "ST198 ($rc/$rc2) $out / $out2"
machine_teardown

# どの理由でも、--machine の無い同じ起動は通る
while IFS='|' read -r mode filter want; do
  setup; remote_fixture; remote_edit "$filter"
  out=$(machine_start --weight configured 2>&1); rc=$?
  nothing_created; clean=$?
  out2=$(start --weight configured 2>&1); rc2=$?
  [[ "$rc/$clean/$rc2" == 1/0/0 && "$out" == *"$want"* ]] && ok "ST199 $mode" || fail "ST199 $mode ($rc/$clean/$rc2) $out / $out2"
  case "$mode" in unregistered|no-repo|unverified)
    [[ "$out" == *'orca-remote.ts'*'--environment env-1'* && "$(grep -o -- "--repo-root $R" <<<"$out" | wc -l | tr -d ' ')" == 2 ]] \
      && ok "ST199 $mode の直し方" || fail "ST199 $mode $out";; esac
  machine_teardown
done <<'ROWS'
broken|.remote.machines[0].maxParts=9|maxParts
off|.remote.enabled=false|turned off
unregistered|.remote.machines[0].environment="env-9"|env-1
no-repo|.remote.machines[0].repos={}|o/r
unverified|.remote.machines[0].repos["o/r"].verified=false|not verified
ROWS

setup; remote_fixture '{"cleanup":"pr_merged"}'; machine_start --weight configured >/dev/null 2>&1; a=$(cl_of); machine_teardown
setup; cl_config pr_merged; mail_fixture; mail_start --integration pr --on env-1 >/dev/null 2>&1; b=$(cl_of)
jq -e '[has("origin","machine","machine_checkout")]==[false,false,false]' "$R/.dispatch/s/workers.json" >/dev/null \
  && [[ "$a" == pr_merged && "$b" == end ]] && ok "ST200 手動だけ片付け方を記録する" || fail "ST200 (a=$a b=$b)"
teardown

# ST201: 遠くの役は orca-recover.ts が置き換えない。効く手順だけを言う
blocked_start() {
  echo 1 > "$ORCA_STUB_DIR/orchestration_worker-start.rc"
  echo '{"ok":false,"result":{"state":"failed","dispatchId":"ctx_x"}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
  echo '{"ok":true,"result":{"worker":{"state":"failed","agentTerminalHandle":"term_w","lastError":"Agent startup blocked: agent-trust-workspace"}}}' \
    > "$ORCA_STUB_DIR/orchestration_worker-show"
}
setup; remote_fixture '{"roles":{"design":{"agent":"codex"}}}'; blocked_start
# 返事に端末が載っていても、理由は worker-show まで読む
echo '{"ok":false,"result":{"state":"failed","dispatchId":"ctx_x","effects":[{"kind":"terminal","role":"agent","id":"term_w"}]}}' > "$ORCA_STUB_DIR/orchestration_worker-start"
out=$(machine_start --weight configured 2>&1); rc=$?
out2=$(node "$P/bin/orca-start.ts" --slug s --repo-root "$R" --resume 2>&1); rc2=$?
[[ "$rc" -eq 1 && "$out" == *'Mac 2'* && "$out" == *'~/.codex/config.toml'* && "$out" == *"[projects.\"$REMOTE_CHECKOUT\"]"* \
  && "$out" == *'trust_level = "trusted"'* && "$out" == *'orca-stop.ts --status-dir'*'--role design'* && "$out" == *'another slug'* \
  && "$out" != *orca-recover.ts* && "$out" != *--resume* ]] \
  && jq -e '.roles.design | .start_incomplete and .terminal=="term_w"' "$R/.dispatch/s/workers.json" >/dev/null \
  && ok "ST201 遠くのフォルダの信頼" || fail "ST201 (rc=$rc) $out"
[[ "$rc2" -eq 1 && "$out2" == *'orca-stop.ts --status-dir'* && "$out2" == *'another slug'* && "$out2" != *orca-recover.ts* ]] \
  && ok "ST201 起動が終わらなかった遠くの役" || fail "ST201 resume (rc=$rc2) $out2"
machine_teardown
setup; mail_fixture; blocked_start; out=$(mail_start --on env-1 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" != *trust_level* ]] && ok "ST201 --auto の起動は今までどおり" || fail "ST201 auto $out"
teardown

# ST202-206: つながらないマシンには何も作らない。dispatch id が返らずに止まった起動は、続け方とやめ方を言う
machine_away() {   # このマシンの Orca は動いている。--environment の付いた status だけが「つながらない」と言う
  cat > "$ORCA_STUB_DIR/status.hook" <<'HOOK'
#!/bin/bash
[[ " $* " == *' --environment '* ]] && r=false || r=true
echo "{\"ok\":true,\"result\":{\"runtime\":{\"reachable\":$r}}}" > "$ORCA_STUB_DIR/status"
HOOK
  chmod +x "$ORCA_STUB_DIR/status.hook"
}
# n 回目の worker-start だけ、dispatch id 無しで断らせる（ほかは multi_workers と同じ）
lost_start() {
  multi_workers; mv "$ORCA_STUB_DIR/orchestration_worker-start.hook" "$ORCA_STUB_DIR/start.ok"
  cat > "$ORCA_STUB_DIR/orchestration_worker-start.hook" <<HOOK
#!/bin/bash
"\$ORCA_STUB_DIR/start.ok"; rm -f "\$ORCA_STUB_DIR/orchestration_worker-start.rc"
if [[ "\$(cat "\$ORCA_STUB_DIR/mail-count")" == $1 ]]; then
  echo '{"ok":false,"error":{"code":"remote_runtime_unavailable","message":"gone"}}' > "\$ORCA_STUB_DIR/orchestration_worker-start"
  echo 1 > "\$ORCA_STUB_DIR/orchestration_worker-start.rc"
fi
HOOK
  chmod +x "$ORCA_STUB_DIR/orchestration_worker-start.hook"
}
# 案内のコマンドを、書いてある変数だけで走らせる
run_printed() { env -u ORCA_BIN -u ORCA_TERMINAL_HANDLE bash -c "$1" 2>&1; }
continue_line() { sed -n 's/.*continue with: //p' <<<"$1"; }
starts() { grep -c 'orchestration worker-start' "$ORCA_STUB_DIR/calls.log"; }

setup; remote_fixture; machine_away
out=$(machine_start --weight configured 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'Mac 2 is not reachable'*'nothing was created'* ]] && nothing_created \
  && ok "ST202 つながらないマシンには何も作らない" || fail "ST202 (rc=$rc) $out"
machine_teardown

for how in resume exec; do
  setup; remote_fixture '{"review_mode":"on","phase_b":"on"}'
  if [[ "$how" == resume ]]; then lost_start 2; else multi_workers; fi
  machine_start --weight configured >/dev/null 2>&1; design_done
  before=$(jq -cS . "$R/.dispatch/s/workers.json"); n=$(starts); machine_away
  if [[ "$how" == resume ]]; then out=$(node "$P/bin/orca-start.ts" --slug s --repo-root "$R" --resume 2>&1); else out=$(exec_phase 2>&1); fi; rc=$?
  [[ "$rc" -eq 1 && "$out" == *'Mac 2 is not reachable'*'nothing new was started'* && "$(starts)" == "$n" \
     && "$(jq -cS . "$R/.dispatch/s/workers.json")" == "$before" && ! -e "$R/.dispatch/s/building.json" && ! -e "$R/.dispatch/s/roles/exec" ]] \
    && ok "ST203 続きの段もつながらなければ始めない（${how}）" || fail "ST203 $how (rc=$rc) $out"
  machine_teardown
done

# 設計のレビュー役が起きたあとで切れた。続きのコマンドは、渡した 1 回きりの指定も含めてそのまま走る
setup; remote_fixture '{"review_mode":"on"}'; lost_start 2
out=$(machine_start --weight configured --model claude-sonnet-5-5 --effort high 2>&1); rc=$?
next=$(continue_line "$out"); stop=$(grep -o 'node [^ ]*orca-stop.ts --status-dir [^ ]* --role design_review' <<<"$out")
again=$(run_printed "$next"); rc2=$?
[[ "$rc/$rc2" == 1/0 && "$out" == *'Mac 2'* && "$next" == *"--slug s --repo-root $R --resume"* && -n "$stop" && "$out" != *'--role design '* \
   && "$(starts)" == 3 && "$(tail -1 <<<"$(grep 'worker-start' "$ORCA_STUB_DIR/calls.log")")" == *'--model claude-sonnet-5-5 --effort high'* ]] \
  && jq -e '.roles.design.dispatch=="ctx_mail_3" and .roles.design_review.dispatch=="ctx_mail_1"' "$R/.dispatch/s/workers.json" >/dev/null \
  && ok "ST204 dispatch id が返らなければ、続け方と走っている役の止め方を言う" || fail "ST204 (rc=$rc/$rc2) $out / $again"
echo '{"ok":true,"result":{"dispatch":{"status":"dispatched"},"worker":{"state":"active"},"projection":{"liveness":{"verdict":"exited"}}}}' > "$ORCA_STUB_DIR/orchestration_worker-show"
stopped=$(run_printed "ORCA_BIN=$ORCA_BIN $stop"); rc3=$?
[[ "$rc3" -eq 0 && -f "$R/.dispatch/s/roles/design_review/stopped.json" ]] && ok "ST204 示した停止がそのまま走る" || fail "ST204 stop (rc=$rc3) $stopped"
machine_teardown

# 実装の段。終わった設計の役は「走っている」に数えない
setup; remote_fixture '{"review_mode":"on","phase_b":"on"}'; lost_start 4
machine_start --weight configured >/dev/null 2>&1; design_done
jq -c '[.roles[]|"worker_done|\(.task)|\(.dispatch)|x"]' "$R/.dispatch/s/workers.json" > "$R/.dispatch/s/received.json"
out=$(exec_phase 2>&1); rc=$?; next=$(continue_line "$out"); again=$(run_printed "$next"); rc2=$?
[[ "$rc/$rc2" == 1/0 && "$next" == *'--phase exec'* && "$out" == *'--role exec_review'* && "$out" != *'--role design'* ]] \
  && jq -e '.roles.exec.dispatch=="ctx_mail_5"' "$R/.dispatch/s/workers.json" >/dev/null \
  && ok "ST205 実装の段の続け方" || fail "ST205 (rc=$rc/$rc2) $out / $again"
machine_teardown

# dispatch id が返った失敗は、止めて別の slug で起こし直す。もう走っている役も止めるように言う
setup; remote_fixture '{"review_mode":"on"}'; lost_start 2
sed -i.bak "s/.*remote_runtime_unavailable.*/  echo '{\"ok\":false,\"result\":{\"state\":\"failed\",\"dispatchId\":\"ctx_d\"}}' > \"\$ORCA_STUB_DIR\/orchestration_worker-start\"/" "$ORCA_STUB_DIR/orchestration_worker-start.hook"
out=$(machine_start --weight configured 2>&1); rc=$?
out2=$(node "$P/bin/orca-start.ts" --slug s --repo-root "$R" --resume 2>&1); rc2=$?
[[ "$rc/$rc2" == 1/1 && "$out" == *'--role design;'*'--role design_review'*'another slug'* && "$out" != *'continue with'* \
   && "$out2" == *'--role design;'*'--role design_review'*'another slug'* ]] \
  && ok "ST206 起動が終わらなかったら、走っているほかの役も名指しする" || fail "ST206 (rc=$rc/$rc2) $out / $out2"
machine_teardown
setup; mail_fixture; lost_start 1; out=$(mail_start --on env-1 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" != *'continue with'* ]] && ! grep -c '^status --environment' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "ST206 --auto の起動は今までどおり" || fail "ST206 auto $out"
teardown

# ST207: 続きの段は origin のブランチから始まる。この checkout の同じ名前のブランチに origin に無いコミットがあれば、始めずに言う
for how in resume exec; do for mode in ahead diverged behind nobranch noorigin; do
  setup; remote_fixture '{"phase_b":"on"}'
  if [[ "$how" == resume ]]; then lost_start 1; else multi_workers; fi
  machine_start --weight configured >/dev/null 2>&1; design_done; n=$(starts)
  # origin だけを進める。手元の追跡 ref は古いまま
  push_theirs() { git -C "$REMOTE_BARE" update-ref refs/heads/main "$(git -C "$REMOTE_BARE" -c user.email=t@e -c user.name=t commit-tree -p main -m theirs 'main^{tree}')"; }
  case "$mode" in
    ahead) seed_commit local ;;
    diverged) seed_commit local; push_theirs ;;
    behind) push_theirs ;;
    nobranch) git -C "$R" checkout -q -b elsewhere; git -C "$R" branch -qD main ;;
    noorigin) rm -rf "$REMOTE_BARE" ;;
  esac
  here=$(git -C "$R" rev-parse HEAD); theirs=$(git -C "$REMOTE_BARE" rev-parse main 2>/dev/null)
  if [[ "$how" == resume ]]; then out=$(node "$P/bin/orca-start.ts" --slug s --repo-root "$R" --resume 2>&1); else out=$(exec_phase 2>&1); fi; rc=$?
  case "$mode" in
    ahead|diverged) [[ "$rc" -eq 1 && "$(starts)" == "$n" && "$out" == *"$here"* && "$out" == *"$theirs"* && "$out" == *'push it, then run this again'* && ! -e "$R/.dispatch/s/building.json" ]] ;;
    behind|nobranch) [[ "$rc" -eq 0 && "$(starts)" == $((n + 1)) ]] ;;
    noorigin) [[ "$rc" -eq 1 && "$(starts)" == "$n" && "$out" == *'could not fetch main from origin'*'nothing new was started'* && ! -e "$R/.dispatch/s/building.json" ]] ;;
  esac && ok "ST207 $how $mode" || fail "ST207 $how $mode (rc=$rc) $out"
  machine_teardown
done; done

echo "---"; echo "failures: $fails"; exit "$fails"
