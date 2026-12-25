#!/usr/bin/env bash
# 片付けの判定（Step 5 = `orca-cleanup.ts plan`）と実行（Step 6 = `orca-cleanup.ts run`）。
# 以前は test-docs.sh が SKILL.md の [C1]〜[C7] ブロックを取り出して実行していた（SK6c 系 / SK11 / SK13）。
# **確かめる中身（どの状況で何を提示し、何で止まるか）はそのまま移した。**
set -uo pipefail
P="$(cd "$(dirname "$0")/.." && pwd)"
CLEANUP="$P/bin/orca-cleanup.ts"
fails=0; ok() { echo "PASS: $1"; }; fail() { echo "FAIL: $1"; fails=$((fails+1)); }
export ORCA_BIN="$P/test/lib/orca-stub.sh"
BASE_PATH="$PATH"

# --- stub の世界 -------------------------------------------------------------------------
# Orca の状態は 1 件 1 ファイルで持ち、hook が呼び出しごとに応答を組み立てる。
#   workers/<dispatch>        その worker の releaseState（terminalState も同じ値にする）
#                             moved = 端末が followUp に移った元の dispatch の行（terminalState / resource が null で
#                             projection.resource.state が transferred。Orca 1.4.306 の worker-list --full の実測の形）。
#                             blank = state を何も持たない行（transferred とも言わない）
#   workers/<dispatch>.took   「元の dispatch 端末の handle」。その行の resource に priorOwnerDispatchIds と terminalHandle を足す
#   workers/<dispatch>.reason retainedReason / .fail = release が失敗する
#   workers/<dispatch>.owner  ownershipState（無ければ null）。user_owned = ユーザーが操作した端末
#   workers/<dispatch>.after-owner  release のあとの ownershipState
#   workers/<dispatch>.after  release のあとの状態「state [retainedReason]」（無ければ released）。
#                             gone = 一覧から消える / listfail = 次の読み直し 1 回だけ一覧が読めない
#   terminals/<handle>        その端末が居る worktree id（無ければ端末は閉じている）/ .stale = show が rc 0 の ok:false
#   terminals/<handle>.closed 閉じたあとも Orca が覚えている端末: show は ok:true の connected:false、list には出ない
#   lists/<wt>.stale          terminal list が rc 0 の ok:false
#   worktrees/<wt>.fail       worktree rm が失敗する
#   list-retained.fail / list-all.fail  worker-list（--terminal-state retained 付き / 無し）が rc 7 の ok:false
#   list-all.fail.once        次の worker-list（retained 無し）1 回だけ rc 7 の ok:false
#   move-branch               「repo branch」。次の terminal show の前に、その branch へコミットを 1 つ足す（1 回だけ）。
#                             planTask が保存済みと判定したあと、run の確かめ直しの前に手元の branch が動いた形
hooks() {
  local d="$ORCA_STUB_DIR"
  cat > "$d/orchestration_worker-list.hook" <<'HOOK'
#!/usr/bin/env bash
d="$ORCA_STUB_DIR"; out="$d/orchestration_worker-list"; filter=""; prev=""
for a in "$@"; do [[ "$prev" == --terminal-state ]] && filter="$a"; prev="$a"; done
once=""; [[ -z "$filter" && -e "$d/list-all.fail.once" ]] && { once=yes; rm -f "$d/list-all.fail.once"; }
if [[ -e "$d/list-${filter:-all}.fail" || -n "$once" ]]; then
  printf '%s\n' '{"ok":false,"error":"unavailable","result":{"workers":[]}}' > "$out"; printf '7\n' > "$out.rc"; exit 0
fi
rm -f "$out.rc"; rows='[]'
for f in "$d"/workers/*; do
  [[ -f "$f" && "$(basename "$f")" != *.* ]] || continue
  st=$(cat "$f"); [[ -z "$filter" || "$st" == "$filter" ]] || continue
  if [[ "$st" == moved || "$st" == blank ]]; then
    rows=$(jq -c --arg id "$(basename "$f")" --arg st "$st" \
      '. + [{dispatchId:$id,agentTerminalHandle:null,terminalState:null,resource:null}
            + (if $st == "moved" then {projection:{resource:{state:"transferred"}}} else {} end)]' <<<"$rows")
    continue
  fi
  rs=""; [[ -f "$f.reason" ]] && rs=$(cat "$f.reason")
  ow=""; [[ -f "$f.owner" ]] && ow=$(cat "$f.owner")
  from=""; tm=""; [[ -f "$f.took" ]] && read -r from tm < "$f.took"
  rows=$(jq -c --arg id "$(basename "$f")" --arg st "$st" --arg rs "$rs" --arg ow "$ow" --arg from "$from" --arg tm "$tm" \
    '. + [{dispatchId:$id,terminalState:$st,
           resource:({releaseState:$st,retainedReason:(if $rs == "" then null else $rs end),
                      ownershipState:(if $ow == "" then null else $ow end)}
                     + (if $from == "" then {} else {priorOwnerDispatchIds:[$from],terminalHandle:$tm} end))}]' <<<"$rows")
done
jq -nc --argjson w "$rows" '{ok:true,result:{workers:$w,counts:{}}}' > "$out"
HOOK
  cat > "$d/terminal_show.hook" <<'HOOK'
#!/usr/bin/env bash
d="$ORCA_STUB_DIR"; out="$d/terminal_show"; h=""; prev=""
if [[ -f "$d/move-branch" ]]; then
  read -r repo branch < "$d/move-branch"; rm -f "$d/move-branch"
  new=$(git -C "$repo" -c user.email=t@e -c user.name=t commit-tree -p "refs/heads/$branch" -m moved "refs/heads/$branch^{tree}") \
    && git -C "$repo" update-ref "refs/heads/$branch" "$new"
fi
for a in "$@"; do [[ "$prev" == --terminal ]] && h="$a"; prev="$a"; done
rm -f "$out.rc"
if [[ -e "$d/terminals/$h.stale" ]]; then
  # 失敗 receipt に古い成功 state が残っている形。ok を見ずに result だけ読むと通ってしまう
  printf '{"ok":false,"error":"stale","result":{"terminal":{"handle":"%s","worktreeId":"%s"}}}\n' \
    "$h" "$(cat "$d/terminals/$h")" > "$out"
elif [[ -e "$d/terminals/$h.closed" ]]; then
  printf '{"ok":true,"result":{"terminal":{"handle":"%s","worktreeId":"%s","connected":false,"orphaned":true}}}\n' \
    "$h" "$(cat "$d/terminals/$h")" > "$out"
elif [[ -f "$d/terminals/$h" ]]; then
  printf '{"ok":true,"result":{"terminal":{"handle":"%s","worktreeId":"%s"}}}\n' "$h" "$(cat "$d/terminals/$h")" > "$out"
else
  printf '%s\n' '{"ok":false,"error":"gone"}' > "$out"; printf '7\n' > "$out.rc"
fi
HOOK
  cat > "$d/terminal_list.hook" <<'HOOK'
#!/usr/bin/env bash
d="$ORCA_STUB_DIR"; out="$d/terminal_list"; w=""; prev=""
for a in "$@"; do [[ "$prev" == --worktree ]] && w="${a#id:}"; prev="$a"; done
rows='[]'
for f in "$d"/terminals/*; do
  [[ -f "$f" && "$f" != *.stale && ! -e "$f.closed" && "$(cat "$f")" == "$w" ]] || continue
  rows=$(jq -c --arg h "$(basename "$f")" '. + [{handle:$h}]' <<<"$rows")
done
if [[ -e "$d/lists/$w.stale" ]]; then
  jq -nc --argjson t "$rows" '{ok:false,error:"stale",result:{terminals:$t}}' > "$out"
else
  jq -nc --argjson t "$rows" '{ok:true,result:{terminals:$t}}' > "$out"
fi
HOOK
  cat > "$d/orchestration_worker-release.hook" <<'HOOK'
#!/usr/bin/env bash
d="$ORCA_STUB_DIR"; out="$d/orchestration_worker-release"; id=""; prev=""
for a in "$@"; do [[ "$prev" == --dispatch ]] && id="$a"; prev="$a"; done
rm -f "$out.rc"
if [[ -e "$d/workers/$id.fail" ]]; then
  printf '%s\n' '{"ok":false,"error":{"code":"release_unknown","message":"stub refused"}}' > "$out"; printf '1\n' > "$out.rc"
  exit 0
fi
# receipt は ok。実測 O43 のように、ok でも何も解放していないことがある（.after で決める）
printf '%s\n' '{"ok":true,"result":{}}' > "$out"
after=released; [[ -f "$d/workers/$id.after" ]] && after=$(cat "$d/workers/$id.after")
case "$after" in
  gone) rm -f "$d/workers/$id" ;;
  listfail) : > "$d/list-all.fail.once" ;;
  *) read -r st rs <<<"$after"; printf '%s\n' "$st" > "$d/workers/$id"
     [[ -z "$rs" ]] || printf '%s\n' "$rs" > "$d/workers/$id.reason" ;;
esac
if [[ -f "$d/workers/$id.after-owner" ]]; then cp "$d/workers/$id.after-owner" "$d/workers/$id.owner"; fi
HOOK
  cat > "$d/worktree_rm.hook" <<'HOOK'
#!/usr/bin/env bash
d="$ORCA_STUB_DIR"; out="$d/worktree_rm"; w=""; prev=""
for a in "$@"; do [[ "$prev" == --worktree ]] && w="${a#id:}"; prev="$a"; done
rm -f "$out.rc"
if [[ -e "$d/worktrees/$w.fail" ]]; then
  printf '%s\n' '{"ok":false,"error":{"code":"worktree_busy","message":"stub refused"}}' > "$out"; printf '1\n' > "$out.rc"
else
  printf '%s\n' '{"ok":true,"result":{}}' > "$out"
fi
if [[ -f "$d/flip-merged" ]]; then
  printf '%s\n' '{"merged":false}' > "$(cat "$d/flip-merged")/integration-result.json"
fi
if [[ -f "$d/drop-branch" ]]; then read -r repo branch < "$d/drop-branch"; git -C "$repo" branch -D "$branch" >/dev/null 2>&1; fi
HOOK
  chmod +x "$d"/*.hook
}

# 1 つの Run の repo と stub を新しく作る
world() {
  T=$(mktemp -d); T=$(cd "$T" && pwd -P)
  REPO="$T/repo"; mkdir -p "$REPO/.dispatch"
  PLAN_FILE="$REPO/.dispatch/cleanup-run_x.json"
  export ORCA_STUB_DIR="$T/orca"; mkdir -p "$ORCA_STUB_DIR"/{workers,terminals,lists,worktrees}
  : > "$ORCA_STUB_DIR/calls.log"; hooks
  # gh は stub だけ。pr view は URL の最後の 1 語ごとに $GH_STUB_DIR/state-<語> の state を返し、無ければ rc 1。
  # $GH_STUB_DIR/head-<語> があれば、その中身（JSON の値のまま）を headRefOid として足す
  export GH_STUB_DIR="$T/gh"; mkdir -p "$GH_STUB_DIR" "$T/bin"; : > "$GH_STUB_DIR/calls.log"
  { echo '#!/usr/bin/env bash'; printf 'exec %q "$@"\n' "$P/test/lib/gh-stub.sh"; } > "$T/bin/gh"; chmod +x "$T/bin/gh"
  export PATH="$T/bin:$BASE_PATH"
  cat > "$GH_STUB_DIR/pr_view.hook" <<'HOOK'
#!/usr/bin/env bash
d="$GH_STUB_DIR"; url=""; for a in "$@"; do case "$a" in https://*) url="$a" ;; esac; done
n="${url##*/}"; rm -f "$d/pr_view" "$d/pr_view.rc"
if [[ -f "$d/state-$n" ]]; then
  head=""; [[ -f "$d/head-$n" ]] && head=",\"headRefOid\":$(cat "$d/head-$n")"
  printf '{"state":"%s"%s}\n' "$(cat "$d/state-$n")" "$head" > "$d/pr_view"
else printf 'stub: no such pull request\n' > "$d/pr_view"; printf '1\n' > "$d/pr_view.rc"; fi
HOOK
  chmod +x "$GH_STUB_DIR/pr_view.hook"
}
teardown() { rm -rf "$T"; export PATH="$BASE_PATH"; }

# task <slug> [merged] — design 役 1 つのタスク。merged の既定は true
task() {
  local sd="$REPO/.dispatch/$1"; mkdir -p "$sd"
  printf '{"run_id":"run_x","parent_handle":"term_p","repo_root":"%s"}\n' "$REPO" > "$sd/run.json"
  printf '%s\n' '{"roles":{}}' > "$sd/workers.json"
  printf '{"merged":%s}\n' "${2:-true}" > "$sd/integration-result.json"
  role "$1" design
}
# role <slug> <role> — 役を 1 つ足す。checkout は clean、端末は生きていて記録どおり、state は retained
role() {
  local sd="$REPO/.dispatch/$1" n="$1-$2" wp="$T/wt/$1-$2"
  mkdir -p "$wp"; git -C "$wp" init -q -b main .; printf 'seed\n' > "$wp/README.md"
  git -C "$wp" add -A; git -C "$wp" -c user.email=t@e -c user.name=t commit -q -m seed
  jq --arg r "$2" --arg h "term_$n" --arg c "ctx_$n" --arg w "wt_$n" --arg p "$wp" \
    '.roles[$r] = {terminal:$h,dispatch:$c,retained:true,worktree_id:$w,worktree_path:$p,
                   worktree_created_by_this_run:true,worktree_terminals:[$h]}' \
    "$sd/workers.json" > "$sd/w" && mv "$sd/w" "$sd/workers.json"
  printf 'retained\n' > "$ORCA_STUB_DIR/workers/ctx_$n"
  printf 'wt_%s\n' "$n" > "$ORCA_STUB_DIR/terminals/term_$n"
}
# workers.json の 1 役を jq で書き換える: edit <slug> '<jq filter>'
edit() { local sd="$REPO/.dispatch/$1"; jq "$2" "$sd/workers.json" > "$sd/w" && mv "$sd/w" "$sd/workers.json"; }
# 計画ファイルは plan が印字した plan_file 行から読む（Step 6 と同じ）。印字が無ければ既定の場所のまま
plan() {
  OUT=$(node "$CLEANUP" plan "$@" 2>"$T/err"); RC=$?; ERR=$(cat "$T/err")
  local printed; printed=$(sed -n 's/^plan_file=//p' <<<"$OUT"); PLAN_FILE="${printed:-$PLAN_FILE}"
}
run() { OUT=$(node "$CLEANUP" run "$@" 2>"$T/err"); RC=$?; ERR=$(cat "$T/err"); }
auto() { OUT=$(node "$CLEANUP" auto "$@" 2>"$T/err"); RC=$?; ERR=$(cat "$T/err"); }
sweep() { OUT=$(cd "$REPO" && node "$CLEANUP" sweep 2>"$T/err"); RC=$?; ERR=$(cat "$T/err"); }
ghcalls() { grep -c 'pr view' "$GH_STUB_DIR/calls.log"; }
pj() { jq -c "$1" "$PLAN_FILE" 2>/dev/null; }                  # 計画ファイルへの問い合わせ
mutations() { grep -E 'worker-release|worktree rm' "$ORCA_STUB_DIR/calls.log"; }
sd() { printf '%s' "$REPO/.dispatch/$1"; }

# gitrepo — REPO を git にして bare の origin を付ける（1 度だけ）。PR のタスクの branch はここへ push する
gitrepo() {
  [[ -d "$REPO/.git" ]] && return 0
  git init -q --bare "$T/origin.git"
  git -C "$REPO" init -q -b main .; printf 'seed\n' > "$REPO/README.md"; printf '.dispatch/\n' >> "$REPO/.git/info/exclude"
  git -C "$REPO" add -A; git -C "$REPO" -c user.email=t@e -c user.name=t commit -q -m seed
  git -C "$REPO" remote add origin "$T/origin.git"; git -C "$REPO" push -q origin main
}
# prtask <slug> [cleanup] — PR を作ったタスク。branch orca/<slug> を origin へ push し、PR の URL（.../pull/<slug>）を記録する
prtask() {
  task "$1" false; gitrepo
  git -C "$REPO" branch "orca/$1" main; git -C "$REPO" push -q origin "orca/$1"
  edit "$1" ".integration = \"pr\" | .integration_role = \"design\" | .integration_branch = \"main\" | .roles.design.branch = \"orca/$1\" | .cleanup = \"${2:-pr_created}\""
  printf '{"merged":false,"integration":"pr","pr_url":"https://github.com/o/r/pull/%s","branch":"orca/%s","base":"main","repo":"o/r"}\n' \
    "$1" "$1" > "$(sd "$1")/integration-result.json"
}
# unpushed <slug> — orca/<slug> に origin へ送っていないコミットを足す（PR のあとに worker が足したコミット）
unpushed() {
  git -C "$REPO" checkout -q "orca/$1"; printf 'x\n' >> "$REPO/README.md"
  git -C "$REPO" -c user.email=t@e -c user.name=t commit -qam x; git -C "$REPO" checkout -q main
}

# goneonmerge <slug> — merge のときに head branch が消えた形: PR は MERGED、origin の orca/<slug> は無く、手元には残る。
#   手元の orca/<slug> の SHA を HEAD_SHA に入れる（headRefOid に使う）
goneonmerge() {
  HEAD_SHA=$(git -C "$REPO" rev-parse "orca/$1"); git -C "$REPO" push -q origin --delete "orca/$1"
  printf 'MERGED\n' > "$GH_STUB_DIR/state-$1"
}
# prhead <slug> <JSON の値> — pr view の答えに headRefOid を足す（文字列は "\"<sha>\"" の形で渡す）
prhead() { printf '%s\n' "$2" > "$GH_STUB_DIR/head-$1"; }

# CL1: 使用法の誤りは exit 2 で、Orca を 1 度も呼ばない
world; task a; bad=""
for args in "" "plan" "plan --bogus" "run" "run --plan $PLAN_FILE" "bogus"; do
  # shellcheck disable=SC2086
  node "$CLEANUP" $args >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [$args]"
done
[[ -z "$bad" && ! -s "$ORCA_STUB_DIR/calls.log" ]] && ok "CL1 使用法の誤りは exit 2" || fail "CL1:$bad"
teardown

# CL2 (旧 SK6c): 記録が読めなければ Run 全体を止め、Orca を呼ばず、計画も書かない
world; d=$(sd bare); mkdir -p "$d"
printf '%s\n' '{}' > "$d/workers.json"; printf '%s\n' '{}' > "$d/integration-result.json"
plan --status-dir "$d"
[[ "$RC" -eq 1 && "$ERR" == *'required cleanup state is missing'* && ! -e "$PLAN_FILE" \
   && ! -s "$ORCA_STUB_DIR/calls.log" ]] && ok "CL2 記録が無ければ何も呼ばずに止まる" || fail "CL2 (rc=$RC err=$ERR)"
teardown

# CL2b (旧 SK13 の前提): workers.json が壊れていても同じ。Run の既知の集合が作れない
world; task a; printf '{' > "$(sd a)/workers.json"
plan --status-dir "$(sd a)"
[[ "$RC" -eq 1 && "$ERR" == *'required cleanup state is missing'* && ! -e "$PLAN_FILE" \
   && ! -s "$ORCA_STUB_DIR/calls.log" ]] && ok "CL2b workers.json が壊れていれば止まる" || fail "CL2b (rc=$RC err=$ERR)"
teardown

# CL3 (旧 SK6k / SK6m / SK13a / SK13d): 1 つの Run に 2 タスク、片方はレビューの 2 役。
#      通常経路では全部を提示し、**Step 5 は release も rm も呼ばない**
world; task a; task b; role b design_review
plan --status-dir "$(sd a)" --status-dir "$(sd b)"
if [[ "$RC" -eq 0 && "$OUT" == *'every retained worker in this Run is one we recorded'* \
   && "$(tail -1 <<<"$OUT")" == "plan_file=$PLAN_FILE" \
   && "$(pj '.tasks[0].offers.terminal[0].argv')" == '["orchestration","worker-release","--dispatch","ctx_a-design","--json"]' \
   && "$(pj '.tasks[0].offers.worktree[0].argv')" == '["worktree","rm","--worktree","id:wt_a-design","--json"]' \
   && "$(pj '.tasks[0].offers.record[0].path')" == "\"$(sd a)\"" \
   && "$(pj '[.tasks[1].offers.terminal[].dispatch]')" == '["ctx_b-design","ctx_b-design_review"]' \
   && "$(pj '[.tasks[1].offers.worktree[].worktree_id]')" == '["wt_b-design","wt_b-design_review"]' \
   && "$(pj '[.tasks[].stopped]')" == '[null,null]' && -z "$(mutations)" ]]; then
  ok "CL3 通常経路は全部を提示し、何も閉じない"
else
  fail "CL3 (rc=$RC out=$OUT err=$ERR)"
fi

# CL4 (旧 SK6m): reviewer の checkout だけ dirty → **その役の worktree だけ**提示しない
printf 'dirt\n' > "$T/wt/b-design_review/dirty.txt"
plan --status-dir "$(sd a)" --status-dir "$(sd b)"
[[ "$RC" -eq 0 && "$(pj '[.tasks[1].offers.worktree[].role]')" == '["design"]' \
   && "$(pj '.tasks[1].kept[] | select(.kind == "worktree") | [.role, .reasons]')" \
      == '["design_review",["the worker checkout has uncommitted changes"]]' \
   && "$OUT" == *'not offering to remove the design_review worktree:'* ]] \
  && ok "CL4 dirty な役の worktree だけ残す" || fail "CL4 (out=$OUT)"
teardown

# CL4b: この dispatch が作っていない worktree は、ほかの条件が揃っても提示しない
world; task a; edit a '.roles.design.worktree_created_by_this_run = false'
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].offers.worktree')" == '[]' \
   && "$(pj '.tasks[0].kept[] | select(.kind == "worktree") | .reasons')" \
      == '["this dispatch reused an existing worktree; it is not ours to remove"]' ]] \
  && ok "CL4b 再利用 worktree は残す" || fail "CL4b (out=$OUT)"
teardown

# CL4c: checkout を git で読めなければ、clean と決めつけて提示しない
world; task a; mkdir -p "$T/not-a-checkout"; edit a ".roles.design.worktree_path = \"$T/not-a-checkout\""
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].offers.worktree')" == '[]' \
   && "$(pj '.tasks[0].kept[] | select(.kind == "worktree") | .reasons')" \
      == '["the worker checkout could not be inspected"]' ]] \
  && ok "CL4c 読めない checkout は残す" || fail "CL4c (out=$OUT)"
teardown

# CL5 (旧 SK6d): 記録した端末一覧が null なら「端末 0 件」と取り違えず、削除を提示しない
world; task a; edit a '.roles.design.worktree_terminals = null'
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].offers.worktree')" == '[]' \
   && "$(pj '.tasks[0].kept[] | select(.kind == "worktree") | .reasons')" \
      == '["the terminals in that worktree could not be listed, so nothing is proven"]' ]] \
  && ok "CL5 inventory=null は unknown" || fail "CL5 (out=$OUT)"
teardown

# CL6 (旧 SK6e): 他の確認が全部通っても、記録に無い端末が worktree に居れば削除を提示しない。
#      読んだのは worker-list / terminal show / terminal list だけで、release を呼んでいない
world; task a; printf 'wt_a-design\n' > "$ORCA_STUB_DIR/terminals/term_foreign"
plan --status-dir "$(sd a)"
if [[ "$RC" -eq 0 && "$(pj '.tasks[0].offers.worktree')" == '[]' \
   && "$(pj '.tasks[0].kept[] | select(.kind == "worktree") | .reasons')" \
      == '["a terminal in that worktree is not one we recorded"]' ]] \
   && grep -q 'worker-list' "$ORCA_STUB_DIR/calls.log" && grep -q 'terminal show' "$ORCA_STUB_DIR/calls.log" \
   && grep -q 'terminal list' "$ORCA_STUB_DIR/calls.log" && [[ -z "$(mutations)" ]]; then
  ok "CL6 記録に無い端末が居れば worktree を残す"
else
  fail "CL6 (out=$OUT)"
fi
teardown

# CL7 (旧 SK6f): worker-list の失敗 receipt（rc 7・ok:false・古い workers 配列つき）では Run 全体を止める
world; task a; : > "$ORCA_STUB_DIR/list-retained.fail"
plan --status-dir "$(sd a)"
[[ "$RC" -eq 1 && "$ERR" == *'could not list what Orca still holds for this Run; do not remove anything'* \
   && ! -e "$PLAN_FILE" ]] && ok "CL7a retained の一覧が読めなければ止まる" || fail "CL7a (rc=$RC err=$ERR)"
rm -f "$ORCA_STUB_DIR/list-retained.fail"; : > "$ORCA_STUB_DIR/list-all.fail"
plan --status-dir "$(sd a)"
[[ "$RC" -eq 1 && "$ERR" == *'could not read the release state; do not close anything'* \
   && ! -e "$PLAN_FILE" && -z "$(mutations)" ]] && ok "CL7b release state が読めなければ止まる" || fail "CL7b (rc=$RC err=$ERR)"
teardown

# CL8 (旧 SK6f2): receipt は ok でも **この dispatch が Orca の答えに無い**なら、そのタスクだけ止まる
world; task a; task b; rm -f "$ORCA_STUB_DIR/workers/ctx_a-design"
plan --status-dir "$(sd a)" --status-dir "$(sd b)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].stopped.reasons')" == '["design: could not read the release state; do not close anything"]' \
   && "$(pj '.tasks[0].offers')" == '{"terminal":[],"worktree":[],"record":[]}' \
   && "$(pj '.tasks[1].offers.terminal | length')" == 1 ]] \
  && ok "CL8 Orca の答えに無い dispatch はそのタスクだけ止める" || fail "CL8 (out=$OUT)"
teardown

# CL8b (旧 [C1] の `*)`): この skill の知らない state は読めないのと同じ。そのタスクだけ止まる
world; task a; printf 'bogus\n' > "$ORCA_STUB_DIR/workers/ctx_a-design"
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].stopped.reasons')" == '["design: could not read the release state; do not close anything"]' ]] \
  && ok "CL8b 知らない state で止まる" || fail "CL8b (out=$OUT)"
teardown

# CL8c (旧 [C2]/[C3] の欠落検査): 役の記録に端末が無ければ、そのタスクだけ止まる
world; task a; edit a '.roles.design.terminal = null'
plan --status-dir "$(sd a)"
reason=$(pj '.tasks[0].stopped.reasons[0]')
[[ "$RC" -eq 0 && "$reason" == *'required cleanup state is missing'* \
   && "$reason" == *'terminal in workers.json'* && "$reason" == *'worker-show --dispatch ctx_a-design'* \
   && "$reason" == *'result.worker.agentTerminalHandle to roles.design.terminal'* ]] \
  && ok "CL8c 欠けた terminal と Orca からの補い方を示して止まる" || fail "CL8c (out=$OUT)"
teardown

# CL9 (旧 SK6g): release_pending / release_unknown は止まる合図。報告された worker と
#      inspection の argv を残し、何も提示しない
bad=""
for st in release_unknown release_pending; do
  world; task a; printf '%s\n' "$st" > "$ORCA_STUB_DIR/workers/ctx_a-design"
  plan --status-dir "$(sd a)"
  [[ "$RC" -eq 0 && "$(pj '.tasks[0].stopped.reported[0].resource.releaseState')" == "\"$st\"" \
     && "$(pj '.tasks[0].stopped.inspect')" == '[["orchestration","worker-show","--dispatch","ctx_a-design","--json"]]' \
     && "$OUT" == *'orchestration worker-show --dispatch ctx_a-design --json'* \
     && "$(pj '.tasks[0].offers')" == '{"terminal":[],"worktree":[],"record":[]}' && -z "$(mutations)" ]] \
    || bad="$bad [$st]"
  teardown
done
[[ -z "$bad" ]] && ok "CL9 release_pending / release_unknown で止まる" || fail "CL9:$bad"

# CL10 (旧 SK6g2): 通常の state は止まる理由ではない
bad=""
for st in retained released already_released active reclaimable not_requested; do
  world; task a; printf '%s\n' "$st" > "$ORCA_STUB_DIR/workers/ctx_a-design"
  plan --status-dir "$(sd a)"
  [[ "$RC" -eq 0 && "$(pj '.tasks[0].stopped')" == null ]] || bad="$bad [$st]"
  teardown
done
[[ -z "$bad" ]] && ok "CL10 通常の state では止まらない" || fail "CL10:$bad"

# CL11 (旧 SK6f の show): 端末が在るはずの state で show が失敗 receipt なら、そのタスクは止まる
world; task a; : > "$ORCA_STUB_DIR/terminals/term_a-design.stale"
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].stopped.reasons')" == '["design: could not verify the terminal identity; do not close anything"]' \
   && "$(pj '.tasks[0].offers')" == '{"terminal":[],"worktree":[],"record":[]}' ]] \
  && ok "CL11 identity を確かめられなければ止まる" || fail "CL11 (out=$OUT)"
teardown

# CL12 (旧 SK6f の list): 端末一覧が失敗 receipt なら worktree は提示しない。端末の提示は別の判定なので残る
world; task a; : > "$ORCA_STUB_DIR/lists/wt_a-design.stale"
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].offers.worktree')" == '[]' && "$(pj '.tasks[0].offers.terminal | length')" == 1 \
   && "$(pj '.tasks[0].kept[] | select(.kind == "worktree") | .reasons')" \
      == '["the terminals in that worktree could not be listed, so nothing is proven"]' ]] \
  && ok "CL12 一覧の失敗 receipt は unknown" || fail "CL12 (out=$OUT)"
teardown

# CL13 (旧 SK6h/i/j): released 系では端末を提示せず、show できないことを identity の証明とする
bad=""
for st in released already_released; do
  world; task a; printf '%s\n' "$st" > "$ORCA_STUB_DIR/workers/ctx_a-design"
  rm -f "$ORCA_STUB_DIR/terminals/term_a-design"
  plan --status-dir "$(sd a)"
  [[ "$RC" -eq 0 && "$(pj '.tasks[0].offers.terminal')" == '[]' \
     && "$(pj '.tasks[0].kept[] | select(.kind == "terminal") | .reasons')" \
        == '["Orca already closed the design terminal; nothing to close"]' \
     && "$(pj '.tasks[0].offers.worktree[0].argv')" == '["worktree","rm","--worktree","id:wt_a-design","--json"]' ]] \
    || bad="$bad [$st-gone]"
  # 端末がまだ見えて記録と一致するなら、identity は証明され削除も提示される
  printf 'wt_a-design\n' > "$ORCA_STUB_DIR/terminals/term_a-design"
  plan --status-dir "$(sd a)"
  [[ "$RC" -eq 0 && "$(pj '.tasks[0].offers.worktree | length')" == 1 ]] || bad="$bad [$st-live]"
  teardown
done
[[ -z "$bad" ]] && ok "CL13 released 系は端末を提示せず worktree を提示する" || fail "CL13:$bad"

# CL14 (旧 SK6l): 端末は生きているが記録と違う worktree を報告する → 端末も worktree も提示しない
world; task a; printf 'wt_other\n' > "$ORCA_STUB_DIR/terminals/term_a-design"
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].offers.terminal')" == '[]' && "$(pj '.tasks[0].offers.worktree')" == '[]' \
   && "$(pj '.tasks[0].kept[] | select(.kind == "terminal") | .reasons')" \
      == '["the design terminal no longer matches our state; leave it alone"]' \
   && "$(pj '.tasks[0].kept[] | select(.kind == "worktree") | .reasons')" \
      == '["the terminal identity did not match our state"]' ]] \
  && ok "CL14 identity が合わなければ何も提示しない" || fail "CL14 (out=$OUT)"
teardown

# CL15 (旧 SK11): 記録は merge 済みで、`.dispatch` の直下の本物の status dir のときだけ提示する
world; task a false
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].offers.record')" == '[]' \
   && "$(pj '.tasks[0].kept[] | select(.kind == "record") | .reasons')" \
      == '["the work is not merged yet, so this is the only copy of the request and result"]' \
   && "$(pj '.tasks[0].kept[] | select(.kind == "worktree") | .reasons')" == '["the work is not merged yet"]' ]] \
  && ok "CL15a merge 前は記録を残す" || fail "CL15a (out=$OUT)"
teardown
world; task a; mkdir -p "$T/elsewhere"; mv "$(sd a)" "$T/elsewhere/a"
plan --status-dir "$T/elsewhere/a"
[[ "$RC" -eq 0 && "$PLAN_FILE" == "$T/elsewhere/cleanup-run_x.json" && "$(pj '.tasks[0].offers.record')" == '[]' \
   && "$(pj '.tasks[0].kept[] | select(.kind == "record") | .reasons')" \
      == '["the status directory is not inside .dispatch; do not remove it"]' ]] \
  && ok "CL15b .dispatch の外の記録は提示しない" || fail "CL15b (rc=$RC out=$OUT err=$ERR)"
teardown

# CL16 (旧 SK13): [C7] 記録に無い保持中 worker が居れば Run 全体を止める
world; task a; printf 'retained\n' > "$ORCA_STUB_DIR/workers/ctx_ghost"
plan --status-dir "$(sd a)"
[[ "$RC" -eq 1 && "$ERR" == *'Orca still holds retained workers we did not record:'* && "$ERR" == *ctx_ghost* \
   && ! -e "$PLAN_FILE" ]] && ok "CL16a 記録に無い保持で止まる" || fail "CL16a (rc=$RC err=$ERR)"
teardown
# 兄弟を渡し忘れると、その兄弟は ghost に見えて止まる（だから Run の全タスクを渡す）
world; task a; task b
plan --status-dir "$(sd a)"
[[ "$RC" -eq 1 && "$ERR" == *ctx_b-design* ]] && ok "CL16b 渡し忘れた兄弟は ghost に見える" || fail "CL16b (rc=$RC err=$ERR)"
teardown
# 別の Run の dir を混ぜたら、Orca を呼ぶ前に止まる（既知の集合が広がって本物の ghost を隠すため）
world; task a; task b
jq -c '.run_id = "run_y"' "$(sd b)/run.json" > "$T/r" && mv "$T/r" "$(sd b)/run.json"
plan --status-dir "$(sd a)" --status-dir "$(sd b)"
[[ "$RC" -eq 1 && "$ERR" == *"$(sd b) does not belong to Run run_x"* && ! -s "$ORCA_STUB_DIR/calls.log" ]] \
  && ok "CL16c 別 Run の dir を混ぜたら止まる" || fail "CL16c (rc=$RC err=$ERR)"
teardown

# CL17: 同じ slug の status dir を 2 つ渡したら使用法の誤り（--approve が区別できない）
world; task a; mkdir -p "$T/other/.dispatch"; cp -R "$(sd a)" "$T/other/.dispatch/a"
plan --status-dir "$(sd a)" --status-dir "$T/other/.dispatch/a"
[[ "$RC" -eq 2 && ! -s "$ORCA_STUB_DIR/calls.log" ]] && ok "CL17 slug の重複は使用法の誤り" || fail "CL17 (rc=$RC)"
teardown

# --- run（Step 6）----------------------------------------------------------------------
# CL18: 承認されたものを slug 順に、タスク内は 端末 → worktree → 記録 の順で実行する
#       計画のタスク順（--status-dir の順）が slug 順でなくても、実行は slug 順になる
world; task a; task b
plan --status-dir "$(sd b)" --status-dir "$(sd a)"
run --plan "$PLAN_FILE" --approve b:record --approve b:worktree --approve b:terminal \
    --approve a:terminal --approve a:worktree --approve a:record
expected="orchestration worker-release --dispatch ctx_a-design --json --full
worktree rm --worktree id:wt_a-design --json
orchestration worker-release --dispatch ctx_b-design --json --full
worktree rm --worktree id:wt_b-design --json"
[[ "$RC" -eq 0 && "$(mutations | sed 's/ $//')" == "$expected" && ! -e "$(sd a)" && ! -e "$(sd b)" \
   && "$OUT" == *'removed: design terminal'* && "$OUT" == *"removed: dispatch record $(sd a)"* ]] \
  && ok "CL18 slug 順・端末 → worktree → 記録" || fail "CL18 (rc=$RC out=$OUT calls=$(mutations))"
teardown

# CL19: 承認されなかったものは実行せず、残したと報告する
world; task a
plan --status-dir "$(sd a)"
run --plan "$PLAN_FILE" --approve a:terminal
[[ "$RC" -eq 0 && "$(mutations | sed 's/ $//')" == 'orchestration worker-release --dispatch ctx_a-design --json --full' \
   && -d "$(sd a)" && "$OUT" == *'kept: design worktree id:wt_a-design (not approved)'* ]] \
  && ok "CL19 承認されていないものは残す" || fail "CL19 (out=$OUT)"
teardown

# CL20: 失敗はそのタスクの依存する手順（その役の worktree と記録）を止めるが、他のタスクには影響しない
world; task a; task b; : > "$ORCA_STUB_DIR/workers/ctx_a-design.fail"
plan --status-dir "$(sd a)" --status-dir "$(sd b)"
run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record \
    --approve b:terminal --approve b:worktree --approve b:record
[[ "$RC" -eq 1 && -d "$(sd a)" && ! -e "$(sd b)" \
   && "$(mutations | grep -c 'id:wt_a-design')" -eq 0 && "$(mutations | grep -c 'id:wt_b-design')" -eq 1 \
   && "$OUT" == *'failed: design terminal: rc=1; release_unknown; stub refused'* \
   && "$OUT" == *'not run: design worktree id:wt_a-design (the design terminal step failed)'* ]] \
  && ok "CL20 失敗はそのタスクだけを止める" || fail "CL20 (rc=$RC out=$OUT)"
teardown

# CL21: release が ok でも Orca が端末を保持したまま（user_takeover）なら「閉じた」と言わない。
#       失敗ではないので worktree の段へは進む
world; task a; printf 'retained user_takeover\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.after"
plan --status-dir "$(sd a)"
run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree
[[ "$RC" -eq 0 && "$OUT" == *'Orca kept it (releaseState: retained, retainedReason: user_takeover); it was not closed'* \
   && "$OUT" != *'removed: design terminal'* && "$(mutations | grep -c 'worktree rm --worktree id:wt_a-design')" -eq 1 ]] \
  && ok "CL21 保持された端末を閉じたと言わない" || fail "CL21 (out=$OUT)"
teardown

# CL21b: 読み直して閉じたと確かめられなければ、release が ok でもそのタスクの失敗。後続（worktree・記録）は
#        実行せず、ほかのタスクは進む。user_takeover 以外の理由で保持されたときも同じ（spec 4-2 の例外は
#        user_takeover だけ）。一覧が読めない・その worker が一覧から消えた、も確かめられないのと同じ
bad=""
for after in release_pending release_unknown active 'retained no_owned_resource' gone listfail; do
  world; task a; task b; printf '%s\n' "$after" > "$ORCA_STUB_DIR/workers/ctx_a-design.after"
  plan --status-dir "$(sd a)" --status-dir "$(sd b)"
  run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record \
      --approve b:terminal --approve b:worktree --approve b:record
  [[ "$RC" -eq 1 && -d "$(sd a)" && ! -e "$(sd b)" \
     && "$(mutations | grep -c 'id:wt_a-design')" -eq 0 && "$(mutations | grep -c 'id:wt_b-design')" -eq 1 \
     && "$OUT" == *'failed: design terminal: '* && "$OUT" == *'removed: design terminal'* \
     && "$OUT" == *'not run: design worktree id:wt_a-design (the design terminal step failed)'* ]] \
    || bad="$bad [$after]"
  teardown
done
[[ -z "$bad" ]] && ok "CL21b 閉じたと確かめられない release はそのタスクの失敗" || fail "CL21b:$bad"

# CL22: worktree の削除が失敗したら、記録は消さない
world; task a; : > "$ORCA_STUB_DIR/worktrees/wt_a-design.fail"
plan --status-dir "$(sd a)"
run --plan "$PLAN_FILE" --approve a:worktree --approve a:record
[[ "$RC" -eq 1 && -d "$(sd a)" && "$OUT" == *'failed: design worktree id:wt_a-design'* \
   && "$OUT" == *"not run: dispatch record $(sd a)"* ]] && ok "CL22 失敗のあとは記録を消さない" || fail "CL22 (out=$OUT)"
teardown

# CL23: 計画に無い操作の承認は使用法の誤り。何も実行しない
world; task a; task b false
plan --status-dir "$(sd a)" --status-dir "$(sd b)"
bad=""
for approval in a:bogus zzz:terminal b:record a terminal:; do
  run --plan "$PLAN_FILE" --approve a:terminal --approve "$approval"
  [[ "$RC" -eq 2 ]] || bad="$bad [$approval]"
done
[[ -z "$bad" && -z "$(mutations)" && -d "$(sd a)" ]] && ok "CL23 提示されていない承認では何も実行しない" || fail "CL23:$bad"
teardown

# CL24: plan 後に .dispatch が外部へ移されたら、記録を消す直前の場所の検査で止める
world; task a
plan --status-dir "$(sd a)"
cp "$PLAN_FILE" "$T/plan.json"
mv "$REPO/.dispatch" "$T/elsewhere"
ln -s "$T/elsewhere" "$REPO/.dispatch"
run --plan "$T/plan.json" --approve a:record
[[ "$RC" -eq 1 && -d "$T/elsewhere/a" && "$OUT" == *'the status directory is not inside .dispatch; do not remove it'* ]] \
  && ok "CL24 .dispatch の外は消さない" || fail "CL24 (rc=$RC out=$OUT)"
teardown

# CL24b: plan と run の間だけでなく、worktree の操作後に merge 状態が変わっても記録を消さない
world; task a
plan --status-dir "$(sd a)"
printf '%s\n' "$(sd a)" > "$ORCA_STUB_DIR/flip-merged"
run --plan "$PLAN_FILE" --approve a:worktree --approve a:record
[[ "$RC" -eq 1 && -d "$(sd a)" && "$OUT" == *'failed: dispatch record'* \
   && "$OUT" == *'the work is not merged yet'* && "$(mutations | grep -c 'worktree rm')" -eq 1 ]] \
  && ok "CL24b 削除直前に merge 状態を読み直す" || fail "CL24b (rc=$RC out=$OUT)"
teardown

# CL25: 計画の argv を書き換えたら（--force の追加）、計画ごと拒んで何も実行しない
world; task a
plan --status-dir "$(sd a)"
jq '.tasks[0].offers.worktree[0].argv += ["--force"]' "$PLAN_FILE" > "$T/p" && mv "$T/p" "$PLAN_FILE"
run --plan "$PLAN_FILE" --approve a:worktree
[[ "$RC" -eq 1 && "$ERR" == *'could not read the cleanup plan'* && -z "$(mutations)" ]] \
  && ok "CL25 書き換えた argv は実行しない" || fail "CL25 (rc=$RC err=$ERR)"
teardown

# CL25b: terminal 側の argv も同じ形の検査を受ける
world; task a
plan --status-dir "$(sd a)"
jq '.tasks[0].offers.terminal[0].argv += ["--force"]' "$PLAN_FILE" > "$T/p" && mv "$T/p" "$PLAN_FILE"
run --plan "$PLAN_FILE" --approve a:terminal
[[ "$RC" -eq 1 && "$ERR" == *'could not read the cleanup plan'* && -z "$(mutations)" ]] \
  && ok "CL25b 書き換えた terminal argv は実行しない" || fail "CL25b (rc=$RC err=$ERR)"
teardown

# CL25c: 別タスクの記録へ path を向けても、承認されたタスクの記録として消せない
world; task a; task b false
plan --status-dir "$(sd a)" --status-dir "$(sd b)"
jq --arg p "$(sd b)" '.tasks[0].offers.record[0].path = $p' "$PLAN_FILE" > "$T/p" && mv "$T/p" "$PLAN_FILE"
run --plan "$PLAN_FILE" --approve a:record
[[ "$RC" -eq 1 && "$ERR" == *'could not read the cleanup plan'* && -d "$(sd a)" && -d "$(sd b)" \
   && -z "$(mutations)" ]] \
  && ok "CL25c 別タスクへの記録の付け替えを拒む" || fail "CL25c (rc=$RC err=$ERR)"
teardown

# CL25d: 未 merge のタスクへ記録 offer を足しても消せない
world; task a false
plan --status-dir "$(sd a)"
jq --arg p "$(sd a)" '.tasks[0].offers.record = [{path:$p}]' "$PLAN_FILE" > "$T/p" && mv "$T/p" "$PLAN_FILE"
run --plan "$PLAN_FILE" --approve a:record
[[ "$RC" -eq 1 && "$ERR" == *'could not read the cleanup plan'* && -d "$(sd a)" && -z "$(mutations)" ]] \
  && ok "CL25d 未 merge の記録 offer を拒む" || fail "CL25d (rc=$RC err=$ERR)"
teardown

# CL25e: dispatch と argv を揃えて変えても、その役の記録に無い端末は release しない
world; task a
plan --status-dir "$(sd a)"
jq '.tasks[0].offers.terminal[0].dispatch = "ctx_other" | .tasks[0].offers.terminal[0].argv[3] = "ctx_other"' \
  "$PLAN_FILE" > "$T/p" && mv "$T/p" "$PLAN_FILE"
run --plan "$PLAN_FILE" --approve a:terminal
[[ "$RC" -eq 1 && "$ERR" == *'could not read the cleanup plan'* && -z "$(mutations)" ]] \
  && ok "CL25e 別 dispatch への付け替えを拒む" || fail "CL25e (rc=$RC err=$ERR)"
teardown

# CL25f: 止まったタスクに offer を後から足しても実行しない
world; task a; printf 'release_unknown\n' > "$ORCA_STUB_DIR/workers/ctx_a-design"
plan --status-dir "$(sd a)"
jq '.tasks[0].offers.worktree = [{role:"design",worktree_id:"wt_a-design",argv:["worktree","rm","--worktree","id:wt_a-design","--json"]}]' \
  "$PLAN_FILE" > "$T/p" && mv "$T/p" "$PLAN_FILE"
run --plan "$PLAN_FILE" --approve a:worktree
[[ "$RC" -eq 1 && "$ERR" == *'could not read the cleanup plan'* && -d "$(sd a)" && -z "$(mutations)" ]] \
  && ok "CL25f 停止したタスクへの offer 追加を拒む" || fail "CL25f (rc=$RC err=$ERR)"
teardown

# CL27: ★ **置き換えた試行は「記録に無い保持」ではない。**orca-recover が --retry-of で置き換えた dispatch は
#       `superseded` に残る。Orca がそれを retained のまま持っていても、Run 全体を止めない
#       （2026-09-23 の P1 の dispatch: 手で workers.json から外した exec が [C7] を止めた）。
#       ★ ただし**その端末と理由を示し、記録は提示しない** — 記録を消すと、次の [C7] がそれを ghost と読む
world; task a; printf 'retained\n' > "$ORCA_STUB_DIR/workers/ctx_old"
plan --status-dir "$(sd a)"; before=$RC
edit a '.roles.design.superseded = ["ctx_old"]'
plan --status-dir "$(sd a)"
[[ "$before" -eq 1 && "$RC" -eq 0 && "$(pj '.tasks[0].stopped')" == null \
   && "$(pj '.tasks[0].offers.record | length')" == 0 \
   && "$(pj '.tasks[0].offers.terminal | length')" == 1 && "$(pj '.tasks[0].offers.worktree | length')" == 1 \
   && "$(pj '[.tasks[0].kept[] | select(.kind == "terminal") | .reasons[0]] | first')" == *'replaced attempt ctx_old (releaseState: retained)'* \
   && "$(pj '[.tasks[0].kept[] | select(.kind == "record") | .reasons[]] | join(" ")')" == *'replaced attempt'* ]] \
  && ok "CL27 置き換えた試行は [C7] を止めず、保持されている間は記録を残す" || fail "CL27 (before=$before rc=$RC out=$OUT)"
teardown

# CL28: ★ **置き換えた試行の release が確定していなければ、そのタスクは何も閉じない・消さない**（[C1] と同じ）。
#       新しい試行が正常でも同じ。inspection の argv を載せる。Run のほかのタスクは続ける
bad=""
for st in release_pending release_unknown; do
  world; task a; task b; printf '%s\n' "$st" > "$ORCA_STUB_DIR/workers/ctx_old"
  edit a '.roles.design.superseded = ["ctx_old"]'
  plan --status-dir "$(sd a)" --status-dir "$(sd b)"
  [[ "$RC" -eq 0 && "$(pj '.tasks[0].stopped.reasons[0]')" == *"replaced attempt ctx_old is $st"* \
     && "$(pj '.tasks[0].stopped.inspect[0]')" == '["orchestration","worker-show","--dispatch","ctx_old","--json"]' \
     && "$(pj '.tasks[0].offers | [.terminal, .worktree, .record] | map(length) | add')" == 0 \
     && "$(pj '.tasks[1].stopped')" == null ]] || bad="$bad [$st]"
  teardown
done
[[ -z "$bad" ]] && ok "CL28 置き換えた試行の release が確定していなければタスクを止める" || fail "CL28:$bad"

# CL29: 置き換えた試行を Orca が一覧に載せていない・知らない state を返すときも、確かめられないので止める
bad=""
world; task a; edit a '.roles.design.superseded = ["ctx_gone"]'
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].stopped.reasons[0]')" == *'replaced attempt ctx_gone'* ]] || bad="$bad [unlisted]"
teardown
world; task a; printf 'weird\n' > "$ORCA_STUB_DIR/workers/ctx_old"; edit a '.roles.design.superseded = ["ctx_old"]'
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].stopped.reasons[0]')" == *'replaced attempt ctx_old'* ]] || bad="$bad [unknown-state]"
teardown
[[ -z "$bad" ]] && ok "CL29 置き換えた試行が確かめられなければ止める" || fail "CL29:$bad"

# CL30: 置き換えた試行を Orca が閉じ終えていれば、いつもどおり記録も提示する
world; task a; printf 'released\n' > "$ORCA_STUB_DIR/workers/ctx_old"; edit a '.roles.design.superseded = ["ctx_old"]'
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].stopped')" == null && "$(pj '.tasks[0].offers.record | length')" == 1 \
   && "$(pj '[.tasks[0].kept[] | select(.kind == "terminal")] | length')" == 0 ]] \
  && ok "CL30 閉じ終えた置き換え元は記録の提示を止めない" || fail "CL30 (rc=$RC out=$OUT)"
teardown
# CL31: ★ **ユーザーが操作した端末（ownershipState: user_owned）には release を提示しない。**Orca はそれを閉じず、
#       retainedReason は Step 3 の user_requested のままのことがある（2026-09-24、web-platform と P2 / P3 の design）。
#       理由を示して残し、worktree と記録は今までどおりの条件で提示する。同じタスクのほかの役はそのまま提示する
world; task a; role a design_review
printf 'user_requested\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.reason"
printf 'user_owned\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.owner"
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].stopped')" == null \
   && "$(pj '[.tasks[0].offers.terminal[].role]')" == '["design_review"]' \
   && "$(pj '[.tasks[0].offers.worktree[].role]')" == '["design","design_review"]' \
   && "$(pj '.tasks[0].offers.record | length')" == 1 \
   && "$(pj '.tasks[0].kept[] | select(.kind == "terminal") | [.role, .reasons]')" \
      == '["design",["the user owns the design terminal (ownershipState: user_owned), so Orca will not release it; removing the design worktree closes it"]]' \
   && "$OUT" == *'keep terminal (design): the user owns the design terminal (ownershipState: user_owned)'* \
   && -z "$(mutations)" ]] \
  && ok "CL31 ユーザー所有の端末は release を提示せず、worktree は提示する" || fail "CL31 (rc=$RC out=$OUT)"
teardown

# CL32: 所有の判定は [C1] と identity の判定を追い越さない。release が未確定ならタスクは止まり、
#       端末が記録と合わなければ「記録と合わない」として端末も worktree も提示しない
bad=""
for st in release_pending release_unknown; do
  world; task a; printf '%s\n' "$st" > "$ORCA_STUB_DIR/workers/ctx_a-design"
  printf 'user_owned\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.owner"
  plan --status-dir "$(sd a)"
  [[ "$RC" -eq 0 && "$(pj '.tasks[0].stopped.reasons[0]')" == *"the worker is $st"* \
     && "$(pj '.tasks[0].offers | [.terminal, .worktree, .record] | map(length) | add')" == 0 ]] || bad="$bad [$st]"
  teardown
done
world; task a; printf 'user_owned\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.owner"
printf 'wt_other\n' > "$ORCA_STUB_DIR/terminals/term_a-design"
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].offers.terminal')" == '[]' && "$(pj '.tasks[0].offers.worktree')" == '[]' \
   && "$(pj '.tasks[0].kept[] | select(.kind == "terminal") | .reasons')" \
      == '["the design terminal no longer matches our state; leave it alone"]' ]] || bad="$bad [identity]"
teardown
[[ -z "$bad" ]] && ok "CL32 所有の判定は [C1] と identity を追い越さない" || fail "CL32:$bad"


# CL33: ★ **報告された不具合（2026-09-24、web-platform の run_da468ac5993f）。**Step 5 のあとでユーザーが design の
#       端末を操作し、worker-release は ok を返しながら何も閉じなかった（retained / user_owned / user_requested）。旧版は
#       user_takeover 以外の保持を失敗にして、同じタスクの残り 3 本の端末と 4 つの worktree を 1 つも実行しなかった。
#       保持として報告し、失敗にせず、残りを全部実行する。修正前の版が書いた計画で run したときも同じ経路を通る
world; task a; role a design_review; role a exec; role a exec_review
plan --status-dir "$(sd a)"
printf 'user_owned\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.owner"
printf 'retained user_requested\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.after"
run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record
[[ "$RC" -eq 0 && ! -e "$(sd a)" \
   && "$(mutations | grep -c 'worker-release')" -eq 4 && "$(mutations | grep -c 'worktree rm')" -eq 4 \
   && "$OUT" == *'kept: design terminal: the user owns it (ownershipState: user_owned, releaseState: retained, retainedReason: user_requested), so Orca did not close it; removing its worktree closes it'* \
   && "$OUT" != *'removed: design terminal'* && "$OUT" != *'failed:'* && "$OUT" != *'not run:'* \
   && "$OUT" == *'removed: exec_review terminal'* && "$OUT" == *'removed: design worktree id:wt_a-design'* ]] \
  && ok "CL33 Step 5 のあとユーザーが操作した端末は保持として報告し、残りを実行する" || fail "CL33 (rc=$RC out=$OUT)"
teardown

# CL33b: 所有は未確定の release を覆さない。読み直しが release_pending / release_unknown なら、user_owned でも
#        その役の失敗（[C1] と同じく、Orca が確定させていない release の上に worktree の削除を積まない）
bad=""
for after in release_pending release_unknown; do
  world; task a; plan --status-dir "$(sd a)"
  printf 'user_owned\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.owner"
  printf '%s\n' "$after" > "$ORCA_STUB_DIR/workers/ctx_a-design.after"
  run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record
  [[ "$RC" -eq 1 && -d "$(sd a)" && "$(mutations | grep -c 'worktree rm')" -eq 0 \
     && "$OUT" == *"failed: design terminal: the release was accepted, but its state reads '$after'"* ]] || bad="$bad [$after]"
  teardown
done
[[ -z "$bad" ]] && ok "CL33b 所有は未確定の release を覆さない" || fail "CL33b:$bad"
# CL34: ★ **失敗が止めるのは、それに依存する手順だけ。**design の端末の解放が失敗しても（receipt の失敗でも、
#       ok のあとに閉じたと確かめられない保持でも）、ほかの役の端末と worktree は実行する。止めるのは design の
#       worktree とタスクの記録（最後の手順）。ほかのタスクは影響を受けない（2026-09-24: 旧版は残り 3 本の端末と
#       4 つの worktree を 1 つも実行しなかった）
bad=""
for how in fail 'retained no_owned_resource'; do
  world; task a; role a design_review; role a exec; task b
  if [[ "$how" == fail ]]; then : > "$ORCA_STUB_DIR/workers/ctx_a-design.fail"
  else printf '%s\n' "$how" > "$ORCA_STUB_DIR/workers/ctx_a-design.after"; fi
  plan --status-dir "$(sd a)" --status-dir "$(sd b)"
  run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record \
      --approve b:terminal --approve b:worktree --approve b:record
  [[ "$RC" -eq 1 && -d "$(sd a)" && ! -e "$(sd b)" \
     && "$(mutations | grep -c 'worker-release --dispatch ctx_a-')" -eq 3 \
     && "$(mutations | grep -cE 'id:wt_a-design( |$)')" -eq 0 \
     && "$(mutations | grep -cE 'id:wt_a-design_review( |$)')" -eq 1 \
     && "$(mutations | grep -cE 'id:wt_a-exec( |$)')" -eq 1 \
     && "$OUT" == *'failed: design terminal: '* \
     && "$OUT" == *'removed: design_review terminal'* && "$OUT" == *'removed: exec terminal'* \
     && "$OUT" == *'not run: design worktree id:wt_a-design (the design terminal step failed)'* \
     && "$OUT" == *"not run: dispatch record $(sd a) (an earlier step for this task failed)"* ]] \
    || bad="$bad [$how]"
  teardown
done
[[ -z "$bad" ]] && ok "CL34 端末の失敗はその役の worktree と記録だけを止める" || fail "CL34:$bad"

# CL35: worktree の削除の失敗も同じ。止めるのはタスクの記録だけで、ほかの役の worktree は実行する
world; task a; role a design_review; : > "$ORCA_STUB_DIR/worktrees/wt_a-design.fail"
plan --status-dir "$(sd a)"
run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record
[[ "$RC" -eq 1 && -d "$(sd a)" && "$(mutations | grep -c 'worker-release')" -eq 2 \
   && "$(mutations | grep -cE 'id:wt_a-design_review( |$)')" -eq 1 \
   && "$OUT" == *'failed: design worktree id:wt_a-design'* \
   && "$OUT" == *'removed: design_review worktree id:wt_a-design_review'* \
   && "$OUT" == *"not run: dispatch record $(sd a) (an earlier step for this task failed)"* ]] \
  && ok "CL35 worktree の失敗は記録だけを止める" || fail "CL35 (rc=$RC out=$OUT)"
teardown
# CL36: ★ **直したあとの流れ全体。**Step 5 の時点で design がユーザー所有なら release は提示されず、run は design に
#       worker-release を打たずに、残り 3 本の端末・4 つの worktree・記録を片付ける（2026-09-24 の Run と同じ 4 役）
world; task a; role a design_review; role a exec; role a exec_review
printf 'user_requested\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.reason"
printf 'user_owned\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.owner"
plan --status-dir "$(sd a)"
run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record
[[ "$RC" -eq 0 && ! -e "$(sd a)" \
   && "$(mutations | grep -cE 'worker-release --dispatch ctx_a-design( |$)')" -eq 0 \
   && "$(mutations | grep -c 'worker-release')" -eq 3 && "$(mutations | grep -c 'worktree rm')" -eq 4 \
   && "$OUT" == *'kept: design terminal: the user owns the design terminal (ownershipState: user_owned)'* ]] \
  && ok "CL36 ユーザー所有の端末には release を打たず、残りを片付ける" || fail "CL36 (rc=$RC out=$OUT)"
teardown
# CL26: zsh から呼んでも同じ結果になる（設計 3-5。呼び出し側のシェルに依存しない）
if command -v zsh >/dev/null 2>&1; then
  world; task a; task b; role b design_review
  plan --status-dir "$(sd a)" --status-dir "$(sd b)"; bash_rc=$RC; bash_out=$OUT; bash_plan=$(cat "$PLAN_FILE")
  zsh_out=$(zsh -c 'node "$1" plan --status-dir "$2" --status-dir "$3"' zsh "$CLEANUP" "$(sd a)" "$(sd b)" 2>/dev/null)
  zsh_rc=$?
  [[ "$zsh_rc" -eq "$bash_rc" && "$zsh_out" == "$bash_out" && "$(cat "$PLAN_FILE")" == "$bash_plan" ]] \
    && ok "CL26 zsh から呼んでも同じ結果" || fail "CL26 (bash=$bash_rc zsh=$zsh_rc)"
  teardown
else
  echo "SKIP: CL26 zsh が無い"
fi

# CL27b: ★ orca-wait.ts が follow_ups に記録した dispatch（終わった役に届いた message で Orca が起動し直した worker）も
#        「記録に無い保持」ではない。保持されている間は端末と理由を示し、記録は残す
world; task a; printf 'retained\n' > "$ORCA_STUB_DIR/workers/ctx_fu"
plan --status-dir "$(sd a)"; before=$RC
edit a '.roles.design.follow_ups = ["ctx_fu"]'
plan --status-dir "$(sd a)"
[[ "$before" -eq 1 && "$RC" -eq 0 && "$(pj '.tasks[0].stopped')" == null \
   && "$(pj '.tasks[0].offers.record | length')" == 0 \
   && "$(pj '[.tasks[0].kept[] | select(.kind == "terminal") | .reasons[0]] | first')" == *'the follow-up ctx_fu (releaseState: retained)'* ]] \
  && ok "CL27b followUp の保持は [C7] を止めず、記録を残す" || fail "CL27b (before=$before rc=$RC out=$OUT)"
teardown

# CL27c: ★ **followUp に端末が移った役は、その端末を持つ followUp の行から state を読む**（3.33.2。2026-12-13 の
#       weight-and-split-ask の Run）。終わった design に mail が届いて Orca が followUp を起こすと、worker-list の元の
#       dispatch の行は resource を失って transferred になり、followUp の行が同じ端末を持つ。followUp が released なら
#       端末は閉じている: 止めずに worktree と記録を提示し、run はそれを片付ける。3.33.1 までは元の行だけを読んで
#       「could not read the release state」で止まり、そのタスクは何も片付けられなかった
# moved <slug> <followUp の state> — design の端末を ctx_fu が引き継いだ形（orca-wait は ctx_fu を follow_ups に記録している）
moved() {
  printf 'moved\n' > "$ORCA_STUB_DIR/workers/ctx_$1-design"
  printf '%s\n' "$2" > "$ORCA_STUB_DIR/workers/ctx_fu"; printf 'ctx_%s-design term_%s-design\n' "$1" "$1" > "$ORCA_STUB_DIR/workers/ctx_fu.took"
  edit "$1" '.roles.design.follow_ups = ["ctx_fu"]'
}
world; task a; moved a released; : > "$ORCA_STUB_DIR/terminals/term_a-design.closed"
plan --status-dir "$(sd a)"; planned="$RC $(pj '[.tasks[0].stopped, (.tasks[0].offers | [.terminal, .worktree, .record] | map(length))]')"
kept=$(pj '[.tasks[0].kept[] | select(.kind == "terminal") | .reasons[0]] | first')
run --plan "$PLAN_FILE" --approve a:worktree --approve a:record
[[ "$planned" == '0 [null,[0,1,1]]' && "$kept" == *'Orca already closed the design terminal'* \
   && "$RC" -eq 0 && ! -e "$(sd a)" && "$(mutations | grep -c 'worker-release')" -eq 0 \
   && "$(mutations | grep -c 'worktree rm')" -eq 1 ]] \
  && ok "CL27c followUp に移って閉じた端末の役は、worktree と記録を片付けられる" \
  || fail "CL27c (planned=$planned kept=$kept rc=$RC out=$OUT err=$ERR)"
teardown
# CL27d: ★ followUp がその端末をまだ持っている間は、今までどおりそのタスクの何も閉じない・消さない。理由はその dispatch を名指しする
#       （元の dispatch への worker-release は released にならない。2026-11-16 の実測）
world; task a; moved a retained
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].offers | [.terminal, .worktree, .record] | map(length)')" == '[0,0,0]' \
   && "$(pj '.tasks[0].stopped.reasons[0]')" == *'design: Orca moved its terminal to dispatch ctx_fu, which still holds it (releaseState: retained); do not close anything'* \
   && -z "$(mutations)" ]] \
  && ok "CL27d followUp が端末を持っている間は何も提示しない" || fail "CL27d (rc=$RC out=$OUT)"
teardown
# CL27e: ★ **誰がその端末を持っているかを 1 行に決められなければ、読めない扱いのまま止まる。**引き継いだと言う行が無い・
#       別の dispatch から引き継いだ行・別の端末を持つ行・同じ端末を引き継いだ行が 2 つ・元の行が transferred と言わない、
#       のどれも証拠にしない（follow_ups の記録だけ、released の行が在るだけ、では読まない）
bad=""
for how in no-owner other-dispatch other-terminal two not-transferred; do
  world; task a; moved a released; : > "$ORCA_STUB_DIR/terminals/term_a-design.closed"
  case "$how" in
    no-owner) rm -f "$ORCA_STUB_DIR/workers/ctx_fu.took" ;;
    other-dispatch) printf 'ctx_other term_a-design\n' > "$ORCA_STUB_DIR/workers/ctx_fu.took" ;;
    other-terminal) printf 'ctx_a-design term_other\n' > "$ORCA_STUB_DIR/workers/ctx_fu.took" ;;
    two) printf 'released\n' > "$ORCA_STUB_DIR/workers/ctx_fu2"; printf 'ctx_a-design term_a-design\n' > "$ORCA_STUB_DIR/workers/ctx_fu2.took"
         edit a '.roles.design.follow_ups = ["ctx_fu", "ctx_fu2"]' ;;
    not-transferred) printf 'blank\n' > "$ORCA_STUB_DIR/workers/ctx_a-design" ;;
  esac
  plan --status-dir "$(sd a)"
  [[ "$RC" -eq 0 && "$(pj '.tasks[0].stopped.reasons')" == '["design: could not read the release state; do not close anything"]' \
     && "$(pj '.tasks[0].offers | [.terminal, .worktree, .record] | map(length)')" == '[0,0,0]' ]] || bad="$bad [$how:$RC:$OUT]"
  teardown
done
[[ -z "$bad" ]] && ok "CL27e 端末の持ち主を 1 行に決められなければ止まる" || fail "CL27e:$bad"
# CL27f: ★ PR で持ち帰ったタスクも同じ行から読む。閉じた端末を「残っている」と数えて記録を残さない
world; prtask a; moved a released; : > "$ORCA_STUB_DIR/terminals/term_a-design.closed"
plan --status-dir "$(sd a)" --pr-saved "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].stopped')" == null && "$(pj '.tasks[0].offers.worktree | length')" == 1 \
   && "$(pj '.tasks[0].offers.record[0].path')" == "\"$(sd a)\"" && "$OUT" != *'part of this task stays'* ]] \
  && ok "CL27f PR のタスクでも、followUp に移って閉じた端末を残りに数えない" || fail "CL27f (rc=$RC out=$OUT err=$ERR)"
teardown

# CL15c: ★ 衝突のあと親が手で merge したタスクは、記録が merged:false のままなので offer しない（record を消す根拠は
#        orca-merge.ts の記録だけ）。ただしブランチが親ブランチに入っていれば、記録の仕方を理由に添える（3.10.13、sample-app）
world; task a false
git -C "$REPO" init -q -b main .; printf 'seed\n' > "$REPO/README.md"; printf '.dispatch/\n' >> "$REPO/.git/info/exclude"
git -C "$REPO" add -A; git -C "$REPO" -c user.email=t@e -c user.name=t commit -q -m seed
git -C "$REPO" branch orca/a
edit a '.integration_role = "design" | .integration_branch = "main" | .roles.design.branch = "orca/a"'
plan --status-dir "$(sd a)"
reasons=$(pj '[.tasks[0].kept[] | select(.kind == "record") | .reasons[]] | join(" | ")')
git -C "$REPO" checkout -q -b orca/b; printf 'x\n' >> "$REPO/README.md"
git -C "$REPO" -c user.email=t@e -c user.name=t commit -qam x; git -C "$REPO" checkout -q main
edit a '.roles.design.branch = "orca/b"'
plan --status-dir "$(sd a)"
unmerged=$(pj '[.tasks[0].kept[] | select(.kind == "record") | .reasons[]] | join(" | ")')
[[ "$RC" -eq 0 && "$(pj '.tasks[0].offers.record | length')" == 0 \
   && "$reasons" == *'orca/a is already in main; if it was merged by hand, record it with: node '*'orca-merge.ts --status-dir '"$(sd a)"* \
   && "$unmerged" != *'already in'* ]] \
  && ok "CL15c 手で merge したブランチには記録の仕方を添え、offer はしない" || fail "CL15c (reasons=$reasons unmerged=$unmerged)"
teardown

# CL40: 保存済み PR だけを追加の入力で提示する。plan は変更しない
world; prtask a
plan --status-dir "$(sd a)"
before="$(pj '[.tasks[0].offers.worktree, .tasks[0].offers.record, .tasks[0].pr_saved]')"
plan --status-dir "$(sd a)" --pr-saved "$(sd a)"
[[ "$before" == '[[],[],null]' && "$RC" -eq 0 && "$(pj '.tasks[0].offers.worktree | length')" == 1 \
   && "$(pj '.tasks[0].offers.record[0].path')" == "\"$(sd a)\"" && "$(pj '.tasks[0].pr_saved')" == true && -z "$(mutations)" ]] \
  && ok "CL40 保存済み PR を提示する" || fail "CL40 (rc=$RC out=$OUT err=$ERR)"
teardown

# CL40b: 人が操作した端末の worktree と記録は無人で消さない
bad=""
for how in owner takeover; do
  world; prtask a; role a design_review
  if [[ "$how" == owner ]]; then printf 'user_owned\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.owner"
  else printf 'user_takeover\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.reason"; fi
  plan --status-dir "$(sd a)" --pr-saved "$(sd a)"
  [[ "$RC" -eq 0 && "$(pj '[.tasks[0].offers.worktree[].role]')" == '["design_review"]' \
     && "$(pj '.tasks[0].offers.record | length')" == 0 \
     && "$OUT" == *'the user operated the design terminal, so removing this worktree would close it without asking'* \
     && "$OUT" == *'part of this task stays ('* && "$OUT" == *'design worktree'* ]] || bad="$bad [$how:$RC:$ERR]"
  teardown
done
[[ -z "$bad" ]] && ok "CL40b 人の端末と worktree と記録を残す" || fail "CL40b:$bad"

world; prtask a; role a design_review; printf 'dirt\n' > "$T/wt/a-design_review/dirty.txt"
plan --status-dir "$(sd a)" --pr-saved "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '[.tasks[0].offers.worktree[].role]')" == '["design"]' \
   && "$(pj '.tasks[0].offers.record | length')" == 0 \
   && "$OUT" == *'part of this task stays (design_review worktree), so the record that points at it stays too'* ]] \
  && ok "CL40c dirty な役があれば記録も残す" || fail "CL40c $OUT $ERR"
teardown

bad=""
for how in unpushed deleted; do
  world; prtask a
  if [[ "$how" == unpushed ]]; then unpushed a; else git -C "$REPO" push -q origin --delete orca/a; fi
  plan --status-dir "$(sd a)" --pr-saved "$(sd a)"
  [[ "$RC" -eq 0 && "$(pj '[.tasks[0].offers.worktree, .tasks[0].offers.record, .tasks[0].pr_saved]')" == '[[],[],null]' \
     && "$(pj '[.tasks[0].kept[] | select(.kind == "worktree" or .kind == "record") | .reasons | index("the branch has commits that are not on origin") != null]')" == '[true,true]' ]] \
    || bad="$bad [$how:$RC:$ERR]"
  teardown
done
[[ -z "$bad" ]] && ok "CL41/CL41b origin 不一致と branch 削除は保存済みでない" || fail "CL41/CL41b:$bad"

world; prtask a; printf '{"merged":false,"integration":"pr"}\n' > "$(sd a)/integration-result.json"
plan --status-dir "$(sd a)" --pr-saved "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '[.tasks[0].offers.worktree, .tasks[0].offers.record]')" == '[[],[]]' \
   && "$(pj '.tasks[0].kept[] | select(.kind == "record") | .reasons')" == *'the pull request is not recorded'* \
   && "$OUT" != *'orca-merge.ts'* ]] && ok "CL42 PR の記録が無ければ残す" || fail "CL42 $OUT $ERR"
teardown

world; prtask a; task b
plan --status-dir "$(sd a)" --pr-saved "$(sd b)"; rc1=$RC; err1=$ERR
plan --status-dir "$(sd a)" --pr-saved ''; rc2=$RC; err2=$ERR
[[ "$rc1" -eq 2 && "$err1" == *'is not one of the --status-dir values'* \
   && "$rc2" -eq 2 && "$err2" == *'--pr-saved must not be empty'* && ! -e "$PLAN_FILE" && ! -s "$ORCA_STUB_DIR/calls.log" ]] \
  && ok "CL43 pr-saved の入力を検査する" || fail "CL43 (rc=$rc1/$rc2 err=$err1/$err2)"
teardown

world; prtask a; plan --status-dir "$(sd a)" --pr-saved "$(sd a)"; plan_rc=$RC; unpushed a
run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record
[[ "$plan_rc" -eq 0 && "$RC" -eq 1 && "$ERR" == *'could not read the cleanup plan'* && -d "$(sd a)" && -z "$(mutations)" ]] \
  && ok "CL43b run は origin を確かめ直す" || fail "CL43b $RC $OUT $ERR"
teardown

world; prtask a; plan --status-dir "$(sd a)" --pr-saved "$(sd a)"
run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record
[[ "$RC" -eq 0 && ! -e "$(sd a)" && "$(mutations | grep -c worker-release)" == 1 && "$(mutations | grep -c 'worktree rm')" == 1 \
   && "$OUT" == *"removed: dispatch record $(sd a)"* ]] && ok "CL43c run が保存済みの計画を実行する" || fail "CL43c $RC $OUT $ERR"
teardown

bad=""
for how in branch record; do
  world; prtask a; plan --status-dir "$(sd a)" --pr-saved "$(sd a)"
  if [[ "$how" == branch ]]; then printf '%s orca/a\n' "$REPO" > "$ORCA_STUB_DIR/drop-branch"
  else printf '%s\n' "$(sd a)" > "$ORCA_STUB_DIR/flip-merged"; fi
  run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record
  if [[ "$how" == branch ]]; then [[ "$RC" -eq 0 && ! -e "$(sd a)" ]] || bad="$bad [branch:$RC:$OUT:$ERR]"
  else [[ "$RC" -eq 1 && -d "$(sd a)" && "$OUT" == *"failed: dispatch record $(sd a): the pull request is not recorded"* ]] || bad="$bad [record:$RC:$OUT:$ERR]"; fi
  teardown
done
[[ -z "$bad" ]] && ok "CL43d 記録削除は PR の記録を再確認し、削除済み branch は見ない" || fail "CL43d:$bad"

bad=""
for how in owner takeover; do
  world; prtask a; role a design_review; plan --status-dir "$(sd a)" --pr-saved "$(sd a)"
  if [[ "$how" == owner ]]; then
    printf 'user_owned\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.owner"
    printf 'retained user_requested\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.after"
  else printf 'retained user_takeover\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.after"; fi
  run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record
  [[ "$RC" -eq 0 && -d "$(sd a)" && "$(mutations | grep -c worker-release)" == 2 \
     && "$(mutations | grep -cE 'id:wt_a-design( |$)')" == 0 && "$(mutations | grep -c 'id:wt_a-design_review')" == 1 \
     && "$OUT" == *'not run: design worktree id:wt_a-design (the user took over the design terminal after the plan, so its worktree stays)'* \
     && "$OUT" == *"not run: dispatch record $(sd a) (part of this task stays with the user (design terminal), so the record that points at it stays too)"* \
     && "$OUT" == *'removed: design_review worktree id:wt_a-design_review'* && "$OUT" != *'failed:'* ]] || bad="$bad [$how:$RC:$OUT:$ERR]"
  teardown
done
[[ -z "$bad" ]] && ok "CL43e plan の後のユーザー操作も保護する" || fail "CL43e:$bad"

bad=""
for how in unpushed norecord; do
  world; prtask a; printf 'dirt\n' > "$T/wt/a-design/dirty.txt"
  plan --status-dir "$(sd a)" --pr-saved "$(sd a)"
  [[ "$(pj '.tasks[0].pr_saved')" == true \
     && "$(pj '.tasks[0].offers.worktree | length')" == 0 && "$(pj '.tasks[0].offers.terminal | length')" == 1 ]] || bad="$bad [plan:$how:$ERR]"
  if [[ "$how" == unpushed ]]; then unpushed a; else printf '{"merged":false,"integration":"pr"}\n' > "$(sd a)/integration-result.json"; fi
  run --plan "$PLAN_FILE" --approve a:terminal
  [[ "$RC" -eq 1 && "$ERR" == *'could not read the cleanup plan'* && -z "$(mutations)" ]] || bad="$bad [$how:$RC:$OUT:$ERR]"
  teardown
done
[[ -z "$bad" ]] && ok "CL43f 端末だけを提示した計画も確かめ直す" || fail "CL43f:$bad"

# CL44: 同じ Run の全記録を読み、対象だけを片付ける
world; prtask a; task b false
auto --status-dir "$(sd a)"
[[ "$RC" -eq 0 && ! -e "$(sd a)" && -d "$(sd b)" \
   && "$(mutations | grep -c 'worker-release --dispatch ctx_a-design')" == 1 && "$(mutations | grep -c 'id:wt_a-design')" == 1 \
   && -z "$(mutations | grep -E 'ctx_b-|wt_b-')" && "$OUT$ERR" != *'did not record'* \
   && "$OUT" == *"removed: dispatch record $(sd a)"* && "$OUT" != *'b terminal'* ]] \
  && ok "CL44 auto は対象だけ片付ける" || fail "CL44 $RC $OUT $ERR"
teardown

world; prtask a; task b false; printf 'user_owned\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.owner"
auto --status-dir "$(sd a)"; bad=""
[[ "$RC" -eq 0 && -d "$(sd a)" && -z "$(mutations)" && "$OUT" == *'the user owns the design terminal'* \
   && "$OUT" == *'the user operated the design terminal, so removing this worktree would close it without asking'* \
   && "$OUT" == *'a: nothing to clean up'* ]] || bad="[auto:$RC:$OUT:$ERR]"
plan --status-dir "$(sd a)" --status-dir "$(sd b)"
[[ "$RC" -eq 0 ]] || bad="$bad [plan:$RC:$ERR]"
[[ -z "$bad" ]] && ok "CL44b 人の端末と記録が残り、次の plan も通る" || fail "CL44b:$bad"
teardown

world; prtask a; printf '{"merged":false,"reason":"gh pr create failed for orca/a"}\n' > "$(sd a)/integration-result.json"
auto --status-dir "$(sd a)"
[[ "$RC" -eq 0 && -d "$(sd a)" && -z "$(mutations)" \
   && "$OUT" == *'a: the pull request is not proven saved, so nothing was cleaned up'* && "$OUT" == *'the pull request is not recorded'* ]] \
  && ok "CL44c 保存が証明できなければ端末にも触らない" || fail "CL44c $RC $OUT $ERR"
teardown

world; prtask a; role a design_review; task b false
printf 'user_owned\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.after-owner"
printf 'retained user_requested\n' > "$ORCA_STUB_DIR/workers/ctx_a-design.after"
auto --status-dir "$(sd a)"; bad=""
[[ "$RC" -eq 0 && -d "$(sd a)" && "$(mutations | grep -c worker-release)" == 2 \
   && "$(mutations | grep -cE 'id:wt_a-design( |$)')" == 0 && "$(mutations | grep -c 'id:wt_a-design_review')" == 1 \
   && -z "$(mutations | grep -E 'ctx_b-|wt_b-')" \
   && "$OUT" == *'not run: design worktree id:wt_a-design (the user took over the design terminal after the plan, so its worktree stays)'* \
   && "$OUT" == *"not run: dispatch record $(sd a) (part of this task stays with the user (design terminal), so the record that points at it stays too)"* ]] \
  || bad="[auto:$RC:$OUT:$ERR]"
plan --status-dir "$(sd a)" --status-dir "$(sd b)"
[[ "$RC" -eq 0 ]] || bad="$bad [plan:$RC:$ERR]"
[[ -z "$bad" ]] && ok "CL44d auto も plan 後のユーザー操作を保護する" || fail "CL44d:$bad"
teardown

bad=""
for mode in end pr_merged absent; do
  world; prtask a
  if [[ "$mode" == absent ]]; then edit a 'del(.cleanup)'; expected=end; else edit a ".cleanup = \"$mode\""; expected="$mode"; fi
  auto --status-dir "$(sd a)"
  [[ "$RC" -eq 0 && "$OUT" == *"cleanup mode is $expected; nothing to do"* && ! -s "$ORCA_STUB_DIR/calls.log" && -d "$(sd a)" ]] \
    || bad="$bad [$mode:$RC:$OUT:$ERR]"
  teardown
done
[[ -z "$bad" ]] && ok "CL45 対象外の mode と旧記録は何もしない" || fail "CL45:$bad"

world; prtask a; role a design_review; printf 'user_owned\n' > "$ORCA_STUB_DIR/workers/ctx_a-design_review.owner"
auto --status-dir "$(sd a)"
[[ "$RC" -eq 0 && -d "$(sd a)" && "$(mutations | grep -c worker-release)" == 1 \
   && "$(mutations | grep -cE 'id:wt_a-design( |$)')" == 1 && "$(mutations | grep -c 'id:wt_a-design_review')" == 0 \
   && "$OUT" == *'kept: design_review terminal: the user owns the design_review terminal'* \
   && "$OUT" == *'kept: design_review worktree: the user operated the design_review terminal'* \
   && "$OUT" == *'kept: dispatch record: part of this task stays (design_review terminal, design_review worktree), so the record that points at it stays too'* ]] \
  && ok "CL46 保持したものの理由を表示する" || fail "CL46 $RC $OUT $ERR"
teardown

world; prtask a; printf 'dirt\n' > "$T/wt/a-design/dirty.txt"
auto --status-dir "$(sd a)"
[[ "$RC" -eq 0 && -d "$(sd a)" && "$(mutations | grep -c worker-release)" == 1 && "$(mutations | grep -c 'worktree rm')" == 0 \
   && "$OUT" == *'kept: design worktree: the worker checkout has uncommitted changes'* \
   && "$OUT" == *'kept: dispatch record: part of this task stays (design worktree), so the record that points at it stays too'* ]] \
  && ok "CL46b dirty な worktree と記録は残す" || fail "CL46b $RC $OUT $ERR"
teardown

world; prtask a; edit a '.transport = "mail"'
auto --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$OUT" == *'a was started by --auto (transport: mail); nothing to do'* && ! -s "$ORCA_STUB_DIR/calls.log" && -d "$(sd a)" ]] \
  && ok "CL47 mail の記録には触らない" || fail "CL47 $RC $OUT $ERR"
teardown

world; prtask a
auto; rc1=$RC; err1=$ERR
auto --status-dir ''; rc2=$RC
auto --status-dir "$(sd a)" --bogus; rc3=$RC
[[ "$rc1" -eq 2 && "$err1" == *'auto needs --status-dir'* && "$rc2" -eq 2 && "$rc3" -eq 2 && ! -s "$ORCA_STUB_DIR/calls.log" ]] \
  && ok "CL47b auto の使用法を検査する" || fail "CL47b $rc1/$rc2/$rc3 $err1"
teardown

# CL48: MERGED の対象だけを片付け、同じ Run の OPEN は触らない（gh はフラグを先に置く D6 の形。printf %q は , を \, と書く）
world; prtask x pr_merged; prtask y pr_merged
printf 'MERGED\n' > "$GH_STUB_DIR/state-x"; printf 'OPEN\n' > "$GH_STUB_DIR/state-y"
sweep
[[ "$RC" -eq 0 && ! -e "$(sd x)" && -d "$(sd y)" && "$(mutations | grep -cE 'ctx_x-design|wt_x-design')" == 2 \
   && -z "$(mutations | grep -E 'ctx_y-|wt_y-')" && "$(ghcalls)" == 2 ]] && grep -q '^pr view --json state\\,headRefOid https://github.com/o/r/pull/x' "$GH_STUB_DIR/calls.log" \
  && ok "CL48 MERGED だけ片付ける" || fail "CL48 $RC $OUT $ERR"
teardown

# CL48b: gh が headRefOid を返さない（head-<語> が無い）とき、今までどおり origin だけで判定し、head branch が消えた PR は残す。
#        head が手元と一致する形は CL53
world; prtask x pr_merged; git -C "$REPO" push -q origin --delete orca/x; printf 'MERGED\n' > "$GH_STUB_DIR/state-x"
sweep
[[ "$RC" -eq 0 && -d "$(sd x)" && -z "$(mutations)" \
   && "$OUT" == *'x: the pull request is not proven saved, so nothing was cleaned up'* \
   && "$OUT" == *'the branch has commits that are not on origin'* \
   && "$OUT" != *'head of the merged pull request'* && "$(pj '.tasks[0].pr_head')" == null ]] \
  && ok "CL48b headRefOid が返らず head branch が無い PR は残す" || fail "CL48b $RC $OUT $ERR"
teardown

world; prtask x pr_merged; role x design_review; printf 'MERGED\n' > "$GH_STUB_DIR/state-x"
printf 'retained user_takeover\n' > "$ORCA_STUB_DIR/workers/ctx_x-design.after"
sweep
[[ "$RC" -eq 0 && -d "$(sd x)" && "$(mutations | grep -cE 'id:wt_x-design( |$)')" == 0 \
   && "$(mutations | grep -c 'id:wt_x-design_review')" == 1 \
   && "$OUT" == *'not run: design worktree id:wt_x-design (the user took over the design terminal after the plan, so its worktree stays)'* \
   && "$OUT" == *"not run: dispatch record $(sd x) (part of this task stays with the user (design terminal), so the record that points at it stays too)"* ]] \
  && ok "CL48c sweep も plan 後のユーザー操作を保護する" || fail "CL48c $RC $OUT $ERR"
teardown

world; prtask x pr_merged; prtask y pr_merged; printf 'CLOSED\n' > "$GH_STUB_DIR/state-x"
sweep
[[ "$RC" -eq 0 && -d "$(sd x)" && -d "$(sd y)" && -z "$(mutations)" \
   && "$OUT" == *'could not read https://github.com/o/r/pull/y; left as is'* && "$OUT" != *'pull/x; left as is'* ]] \
  && ok "CL49 CLOSED と gh の失敗は残す" || fail "CL49 $RC $OUT $ERR"
teardown

world; prtask a pr_merged; printf '{"merged":false,"integration":"pr"}\n' > "$(sd a)/integration-result.json"
prtask b pr_merged; edit b 'del(.cleanup)'; prtask c end; prtask d pr_created
for s in a b c d; do printf 'MERGED\n' > "$GH_STUB_DIR/state-$s"; done
sweep
[[ "$RC" -eq 0 && "$(ghcalls)" == 0 && -z "$(mutations)" && "$OUT" == *'sweep: nothing to clean up'* \
   && -d "$(sd a)" && -d "$(sd b)" && -d "$(sd c)" && -d "$(sd d)" ]] \
  && ok "CL50 候補が無ければ gh も Orca も呼ばない" || fail "CL50 $RC $OUT $ERR"
teardown

world; prtask x pr_merged; edit x '.transport = "mail"'; printf 'MERGED\n' > "$GH_STUB_DIR/state-x"
sweep
[[ "$RC" -eq 0 && "$(ghcalls)" == 0 && -d "$(sd x)" && -z "$(mutations)" ]] \
  && ok "CL51 mail の記録を sweep しない" || fail "CL51 $RC $OUT $ERR"
teardown

world; gitrepo; rm -rf "$REPO/.dispatch"; sweep; rc1=$RC; out1=$OUT
out2=$(cd "$T" && node "$CLEANUP" sweep 2>/dev/null); rc2=$?
(cd "$REPO" && node "$CLEANUP" sweep --bogus) >/dev/null 2>&1; rc3=$?
[[ "$rc1" -eq 0 && "$out1" == *'sweep: nothing to clean up'* && "$rc2" -eq 0 \
   && "$out2" == *'sweep: not inside a git repository; nothing to sweep'* && "$rc3" -eq 2 \
   && "$(ghcalls)" == 0 && ! -s "$ORCA_STUB_DIR/calls.log" ]] && ok "CL52 空の repo と git の外と使用法" || fail "CL52 $rc1/$rc2/$rc3 $out1 $out2"
teardown

# CL53: merge で head branch が origin から消えても、headRefOid が手元の branch と同じなら端末・worktree・記録を片付ける。
#       計画には判定に使った head を pr_head として残す
world; prtask x pr_merged; goneonmerge x; prhead x "\"$HEAD_SHA\""
sweep
[[ "$RC" -eq 0 && ! -e "$(sd x)" && "$(mutations | grep -c 'worker-release --dispatch ctx_x-design')" == 1 \
   && "$(mutations | grep -c 'id:wt_x-design')" == 1 && "$OUT" == *"removed: dispatch record $(sd x)"* \
   && "$(pj '.tasks[0].pr_saved')" == true && "$(pj '.tasks[0].pr_head')" == "\"$HEAD_SHA\"" ]] \
   && grep -q '^pr view --json state\\,headRefOid https://github.com/o/r/pull/x' "$GH_STUB_DIR/calls.log" \
  && ok "CL53 head branch が消えても headRefOid が手元と同じなら片付ける" || fail "CL53 $RC $OUT $ERR"
teardown

# CL53b: 同じ Run の 2 つの merge 済みの PR。head が手元と同じ x だけを片付け、merge のあとにコミットを足した y には触らない
world; prtask x pr_merged; prtask y pr_merged
goneonmerge x; prhead x "\"$HEAD_SHA\""; goneonmerge y; prhead y "\"$HEAD_SHA\""; unpushed y
sweep
[[ "$RC" -eq 0 && ! -e "$(sd x)" && -d "$(sd y)" && "$(mutations | grep -cE 'ctx_x-design|wt_x-design')" == 2 \
   && -z "$(mutations | grep -E 'ctx_y-|wt_y-')" && "$OUT$ERR" != *'did not record'* && "$(ghcalls)" == 2 \
   && "$OUT" == *'y: the pull request is not proven saved, so nothing was cleaned up'* ]] \
  && ok "CL53b 同じ Run で head が一致するタスクだけを片付ける" || fail "CL53b $RC $OUT $ERR"
teardown

# CL53c: head の一致で保存済みにしたタスクでも、plan のあとにユーザーが操作した端末の worktree と記録は残す（CL48c と同じ形）
world; prtask x pr_merged; role x design_review; goneonmerge x; prhead x "\"$HEAD_SHA\""
printf 'retained user_takeover\n' > "$ORCA_STUB_DIR/workers/ctx_x-design.after"
sweep
[[ "$RC" -eq 0 && -d "$(sd x)" && "$(mutations | grep -cE 'id:wt_x-design( |$)')" == 0 \
   && "$(mutations | grep -c 'id:wt_x-design_review')" == 1 \
   && "$OUT" == *'not run: design worktree id:wt_x-design (the user took over the design terminal after the plan, so its worktree stays)'* \
   && "$OUT" == *"not run: dispatch record $(sd x) (part of this task stays with the user (design terminal), so the record that points at it stays too)"* ]] \
  && ok "CL53c head の一致でも plan 後のユーザー操作を保護する" || fail "CL53c $RC $OUT $ERR"
teardown

# CL54: head branch が消え、headRefOid が手元の branch と違うときは何も片付けず、理由を表示する。
#   ahead     = merge のあとに手元へコミットを足した
#   elsewhere = PR の head が手元の branch に無いコミット（GitHub で足されたコミットなど）
#   nolocal   = 手元の branch が無い
bad=""
for how in ahead elsewhere nolocal; do
  world; prtask x pr_merged; goneonmerge x
  case "$how" in
    ahead) prhead x "\"$HEAD_SHA\""; unpushed x ;;
    elsewhere) prhead x '"1234567890abcdef1234567890abcdef12345678"' ;;
    nolocal) prhead x "\"$HEAD_SHA\""; git -C "$REPO" branch -D orca/x >/dev/null ;;
  esac
  sweep
  [[ "$RC" -eq 0 && -d "$(sd x)" && -z "$(mutations)" && "$(pj '.tasks[0].pr_saved')" == null \
     && "$OUT" == *'x: the pull request is not proven saved, so nothing was cleaned up'* \
     && "$OUT" == *'the branch matches neither origin nor the head of the merged pull request'* \
     && "$OUT" != *'the branch has commits that are not on origin'* ]] || bad="$bad [$how:$RC:$OUT:$ERR]"
  teardown
done
[[ -z "$bad" ]] && ok "CL54 headRefOid が手元と違えば残して理由を言う" || fail "CL54:$bad"

# CL55: headRefOid が 40〜64 桁の小文字の hex でなければ、無いのと同じく origin だけで判定する（今の振る舞いと文言のまま）。
#       無い形は CL48b
bad=""
for how in empty short upper word null number; do
  world; prtask x pr_merged; goneonmerge x
  case "$how" in
    empty) prhead x '""' ;;
    short) prhead x "\"${HEAD_SHA:0:39}\"" ;;
    upper) prhead x "\"$(tr 'a-f' 'A-F' <<<"$HEAD_SHA")\"" ;;
    word) prhead x '"merged"' ;;
    null) prhead x null ;;
    number) prhead x 1234 ;;
  esac
  sweep
  [[ "$RC" -eq 0 && -d "$(sd x)" && -z "$(mutations)" && "$(pj '.tasks[0].pr_head')" == null \
     && "$OUT" == *'x: the pull request is not proven saved, so nothing was cleaned up'* \
     && "$OUT" == *'the branch has commits that are not on origin'* && "$OUT" != *'head of the merged pull request'* ]] \
    || bad="$bad [$how:$RC:$OUT:$ERR]"
  teardown
done
[[ -z "$bad" ]] && ok "CL55 不正な形の headRefOid は無いのと同じに扱う" || fail "CL55:$bad"

# CL56: planTask が head の一致で保存済みと判定したあとに手元の branch が動けば、run の確かめ直し（readPlan）が計画ごと拒む。
#       sweep は拒んだことを stdout に出して 0 で終わる
world; prtask x pr_merged; goneonmerge x; prhead x "\"$HEAD_SHA\""
printf '%s orca/x\n' "$REPO" > "$ORCA_STUB_DIR/move-branch"
sweep
[[ "$RC" -eq 0 && -d "$(sd x)" && -z "$(mutations)" && ! -e "$ORCA_STUB_DIR/move-branch" \
   && "$(git -C "$REPO" rev-parse orca/x)" != "$HEAD_SHA" \
   && "$(pj '.tasks[0].pr_saved')" == true && "$(pj '.tasks[0].pr_head')" == "\"$HEAD_SHA\"" \
   && "$OUT" == *'could not read the cleanup plan '*'cleanup-run_x.json; nothing was run'* ]] \
  && ok "CL56 plan のあとに手元の branch が動けば run の確かめ直しで拒む" || fail "CL56 $RC $OUT $ERR"
teardown

# CL57: 対象は sweep だけ。plan --pr-saved と auto は gh を読まず、pr_head を書かず、origin だけで判定する
bad=""
world; prtask a; plan --status-dir "$(sd a)" --pr-saved "$(sd a)"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].pr_saved')" == true && "$(pj '.tasks[0].pr_head')" == null && "$(ghcalls)" == 0 ]] \
  || bad="$bad [plan:$RC:$ERR]"
teardown
world; prtask a; goneonmerge a; prhead a "\"$HEAD_SHA\""
auto --status-dir "$(sd a)"
[[ "$RC" -eq 0 && -d "$(sd a)" && -z "$(mutations)" && "$(ghcalls)" == 0 \
   && "$OUT" == *'a: the pull request is not proven saved, so nothing was cleaned up'* \
   && "$OUT" == *'the branch has commits that are not on origin'* ]] || bad="$bad [auto:$RC:$OUT:$ERR]"
teardown
[[ -z "$bad" ]] && ok "CL57 plan --pr-saved と auto は head を読まない" || fail "CL57:$bad"


source "$P/test/lib/parts-fixture.sh"
part_world() {
  world; task s; gitrepo
  SD=$(sd s); split_task "$SD" design "$REPO"; nested_orca
  rm "$ORCA_STUB_DIR/terminals/term_s-design"
  edit s '.roles.design.worktree_terminals=["term_w"]'
  echo wt_s-design > "$ORCA_STUB_DIR/terminals/term_w"
}
part_checkout() {
  AP="$SD/.dispatch/api"; AW="$T/wt/api"
  git -C "$REPO" worktree add -qb orca/api "$AW"
  part "$SD" api "$1" "$AW"
  echo retained > "$ORCA_STUB_DIR/workers/ctx_api"
  printf 'r1::%s\n' "$AW" > "$ORCA_STUB_DIR/terminals/term_api"
}
part_reviewer() {
  local dir="$SD/.dispatch/api-review"
  RW="$T/wt/api-review"; git -C "$REPO" worktree add -qb orca/api-review "$RW"
  part "$SD" api-review merged "$RW"
  jq --slurpfile reviewer "$dir/workers.json" '.roles.exec_review=$reviewer[0].roles.exec' "$AP/workers.json" > "$AP/w"
  mv "$AP/w" "$AP/workers.json"
  jq -sc 'add' "$AP/received.json" "$dir/received.json" > "$AP/receipts"; mv "$AP/receipts" "$AP/received.json"
  rm -rf "$dir"
  echo retained > "$ORCA_STUB_DIR/workers/ctx_api-review"
  printf 'r1::%s\n' "$RW" > "$ORCA_STUB_DIR/terminals/term_api-review"
}
part_world; part_checkout not_used
auto --status-dir "$AP"
[[ "$RC" -eq 0 && "$OUT" == *'nothing was cleaned up'* && -z "$(mutations)" ]] \
  && ok "CL58 merge していない部分は自動で片付けない" || fail "CL58 ($OUT / $ERR)"
teardown

part_world; part_checkout merged; part_reviewer; part "$SD" ui running
printf 'retained\n' > "$ORCA_STUB_DIR/workers/ctx_ui"
# この Run の worker-list には親の役が含まれない。
rm "$ORCA_STUB_DIR/workers/ctx_s-design"
auto --status-dir "$AP"
[[ "$RC" -eq 0 && ! -d "$AW" && ! -d "$RW" && -d "$AP" && -d "$SD/.dispatch/ui" ]] \
  && [[ "$(grep -c '^worktree rm --worktree identity:wt2:local:inst_api' "$ORCA_STUB_DIR/calls.log")" -eq 2 ]] \
  && ! grep -c '^worktree rm .*--force' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ! grep -c 'worker-release.*ctx_ui' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "CL59 merge 済みの部分の端末と worktree だけ消す" || fail "CL59 ($OUT / $ERR)"
teardown

part_world; part_checkout merged; part_reviewer; rm "$ORCA_STUB_DIR/workers/ctx_s-design"
echo user_owned > "$ORCA_STUB_DIR/workers/ctx_api.owner"
auto --status-dir "$AP"
[[ "$RC" -eq 0 && -d "$AW" && ! -d "$RW" && "$OUT" == *'the user operated'* ]] \
  && ! grep -cx 'worktree rm --worktree identity:wt2:local:inst_api --json ' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "CL60 人が引き継いだ部分を残す" || fail "CL60 ($OUT / $ERR)"
teardown

part_world; part_checkout merged; rm "$ORCA_STUB_DIR/workers/ctx_s-design"
plan --status-dir "$AP"
before="$OUT"
jq -c '.instanceId="different" | .identity.key="wt2:local:different"' "$ORCA_STUB_DIR/worktrees.jsonl" > "$ORCA_STUB_DIR/worktrees.tmp"
mv "$ORCA_STUB_DIR/worktrees.tmp" "$ORCA_STUB_DIR/worktrees.jsonl"
run --plan "$PLAN_FILE" --approve api:worktree
[[ "$RC" -eq 1 && "$before" == *'offer worktree (exec)'* && "$OUT" == *'is not listed any more'* && -d "$AW" ]] \
  && ! grep -c 'worktree rm' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "CL61 承認前に入れ替わった worktree を消さない" || fail "CL61 ($before / $OUT / $ERR)"
teardown

part_world; part "$SD" api stopping
plan --status-dir "$SD"
[[ "$RC" -eq 0 && "$OUT" == *'api (still open: exec)'* && "$OUT" != *'offer record:'* && "$OUT" != *'offer worktree (design)'* ]] \
  && ok "CL62 部分が開いている間はまとめ役の worktree と記録を残す" || fail "CL62 ($OUT / $ERR)"
teardown

part_world; part "$SD" api merged
plan --status-dir "$SD"
before="$OUT"; rm "$SD/.dispatch/api/received.json"
run --plan "$PLAN_FILE" --approve s:worktree --approve s:record
[[ "$RC" -eq 1 && "$before" == *'offer worktree (design)'* && "$OUT" == *'api (still open: exec)'* && -d "$SD" ]] \
  && ok "CL63 計画のあとにも部分の状態を調べる" || fail "CL63 ($before / $OUT / $ERR)"
teardown

part_world; part "$SD" api merged
printf broken > "$SD/.dispatch/api/workers.json"
plan --status-dir "$SD"
[[ "$RC" -eq 0 && "$OUT" == *'api (its record cannot be read)'* && "$OUT" != *'offer record:'* ]] \
  && ok "CL64 部分の記録が壊れていれば親の記録を残す" || fail "CL64 ($OUT / $ERR)"
teardown


# 起動が残した印を、親の計画が作成不明・発見・削除の順に読み直す。
part_world; divided_task "$SD" off
git -C "$REPO" worktree add -qb orca/s "$T/coord"
jq --arg path "$T/coord" '.roles.design += {worktree_path:$path,branch:"orca/s"}' "$SD/workers.json" > "$SD/w"
mv "$SD/w" "$SD/workers.json"
REQ="$T/brief"; echo 'build api' > "$REQ"
echo '{"ok":true,"result":{"runtime":{"reachable":true}}}' > "$ORCA_STUB_DIR/status"
echo runtime_unavailable > "$ORCA_STUB_DIR/create.fail"
out=$(ORCA_TERMINAL_HANDLE=term_w ORCA_CREATE_SETTLE_SECS=0 ORCA_DISPATCH_CONFIG_HOME="$T/config" \
  node "$P/bin/orca-start.ts" --part-of "$SD" --slug api --request-file "$REQ" 2>&1); failed=$?
AP="$SD/.dispatch/api"
plan --status-dir "$SD"; blocked="$OUT"
stamp=$(jq -r '.roles.design.creates[0].stamp' "$AP/workers.json")
AW="$T/wt/api"; git -C "$REPO" worktree add -qb orca/api "$AW"
jq -nc --arg path "$AW" --arg stamp "$stamp" '{path:$path,comment:$stamp,id:("r1::"+$path),
  instanceId:"inst_late",identity:{key:"wt2:local:inst_late"}}' > "$ORCA_STUB_DIR/worktrees.jsonl"
rm "$ORCA_STUB_DIR/workers/ctx_s-design"
plan --status-dir "$AP"; found="$OUT"
printf 'retained\n' > "$ORCA_STUB_DIR/workers/ctx_s-design"
: > "$ORCA_STUB_DIR/worktrees.jsonl"
plan --status-dir "$SD"
[[ "$failed" -eq 1 && "$blocked" == *'it is not known whether Orca made a worktree for design'* \
  && "$found" == *"$AW"*'worktree rm --worktree identity:wt2:local:inst_late'* \
  && "$OUT" == *'offer worktree (design)'* && "$OUT" == *'offer record:'* ]] \
  && ok "CL65 起動結果が不明の間は記録を保ち、印で遅い worktree を見つける" || fail "CL65 ($out / $blocked / $found / $OUT)"
teardown


part_world; part_checkout merged; rm "$ORCA_STUB_DIR/workers/ctx_s-design"
export ORCA_ORCHESTRATION_COMPATIBILITY_HOST_KIND=wsl PARTS_FIXTURE="$P/test/lib/parts-fixture.sh"
cat > "$T/bin/wslpath" <<'HOOK'
#!/usr/bin/env bash
prefix='\\wsl.localhost\Test'
case "$1" in
  -w) printf '%s%s\n' "$prefix" "$2";;
  -u) [[ "$2" == "$prefix"* ]] && printf '%s\n' "${2#"$prefix"}";;
esac
HOOK
rm "$ORCA_STUB_DIR/worktree_list.hook"
cat > "$ORCA_STUB_DIR/worktree_list.hook" <<'HOOK'
#!/usr/bin/env bash
prefix='\\wsl.localhost\Test'
args=()
prev=""
for arg in "$@"; do
  if [[ "$prev" == --repo ]]; then
    if [[ "$arg" != "path:$prefix"* ]]; then
      echo '{"ok":false,"error":{"code":"repo_not_found"}}' > "$ORCA_STUB_DIR/worktree_list"
      echo 1 > "$ORCA_STUB_DIR/worktree_list.rc"
      exit 0
    fi
    arg="path:$(wslpath -u "${arg#path:}")"
  fi
  args+=("$arg"); prev="$arg"
done
bash "$PARTS_FIXTURE" "${args[@]}"
jq -c --arg prefix "$prefix" '.result.worktrees |= map(.path = ($prefix + .path))' \
  "$ORCA_STUB_DIR/worktree_list" > "$ORCA_STUB_DIR/list.tmp"
mv "$ORCA_STUB_DIR/list.tmp" "$ORCA_STUB_DIR/worktree_list"
HOOK
chmod +x "$T/bin/wslpath" "$ORCA_STUB_DIR/worktree_list.hook"
path=$(node --input-type=module -e 'const [module, sd, part] = process.argv.slice(1)
  const { listWorktrees, partWorktrees } = await import(module)
  const all = listWorktrees(sd)
  if (all) console.log(partWorktrees(part, all).listed[0]?.path ?? "")' "$P/lib/parts.ts" "$SD" "$AP")
auto --status-dir "$AP"
[[ "$RC" -eq 0 && "$path" == "$AW" && ! -e "$AW" ]] \
  && grep -c 'worktree rm --worktree identity:wt2:local:inst_api' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "CL66 WSL2 で worktree の一覧とパスを変換して片付ける" || fail "CL66 ($path / $OUT / $ERR)"
unset ORCA_ORCHESTRATION_COMPATIBILITY_HOST_KIND PARTS_FIXTURE
teardown


part_world; part_checkout merged; rm "$ORCA_STUB_DIR/workers/ctx_s-design"
jq '.roles.exec_review={task:"task_r",dispatch:"ctx_r",terminal:"term_r"}' "$AP/workers.json" > "$AP/w"
mv "$AP/w" "$AP/workers.json"
printf 'retained\n' > "$ORCA_STUB_DIR/workers/ctx_r"
auto --status-dir "$AP"
[[ "$RC" -eq 0 && "$OUT" == *'still has open roles (exec_review)'* && -d "$AW" && -z "$(mutations)" ]] \
  && ok "CL58 reviewer が決着するまで自動片付けを延期" || fail "CL58 ($OUT / $ERR)"
teardown

for mode in other_instance branch plan_branch; do
  part_world; part_checkout merged; rm "$ORCA_STUB_DIR/workers/ctx_s-design"
  if [[ "$mode" != plan_branch ]]; then plan --status-dir "$AP"; fi
  case "$mode" in
    other_instance)
      jq -c '.instanceId="other"' "$ORCA_STUB_DIR/worktrees.jsonl" > "$ORCA_STUB_DIR/list.tmp"
      mv "$ORCA_STUB_DIR/list.tmp" "$ORCA_STUB_DIR/worktrees.jsonl";;
    *) git -C "$AW" checkout -qb unrelated;;
  esac
  case "$mode" in
    plan_branch)
      plan --status-dir "$AP"
      [[ "$RC" -eq 0 && "$OUT" == *'is not on orca/api'* && "$OUT" != *'offer worktree'* ]] ;;
    *)
      run --plan "$PLAN_FILE" --approve api:worktree
      [[ "$RC" -eq 1 && "$OUT" == *'nothing was removed'* ]] ;;
  esac
  safe=$?
  [[ "$safe" -eq 0 && -d "$AW" ]] && ! grep -c '^worktree rm' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok "CL61 $mode を検出して worktree を保持" || fail "CL61 $mode ($OUT / $ERR)"
  teardown
done

for mode in unrecorded worktree unlisted truncated; do
  part_world
  case "$mode" in
    unrecorded) part "$SD" api succeeded; why='neither merged nor recorded as not used';;
    worktree) part_checkout merged; why='its worktree is still there';;
    unlisted) part "$SD" api merged; touch "$ORCA_STUB_DIR/worktree_list.fail"; why='its worktrees cannot be listed';;
    truncated)
      part "$SD" api merged
      rm "$ORCA_STUB_DIR/worktree_list.hook"
      echo '{"ok":true,"result":{"worktrees":[],"truncated":true}}' > "$ORCA_STUB_DIR/worktree_list"
      why='its worktrees cannot be listed';;
  esac
  if [[ "$mode" == worktree ]]; then rm "$ORCA_STUB_DIR/workers/ctx_api"; fi
  plan --status-dir "$SD"
  [[ "$RC" -eq 0 && "$OUT" == *"$why"* && "$OUT" != *'offer worktree (design)'* && "$OUT" != *'offer record:'* ]] \
    && ok "CL62・CL64 $mode ではタスクの worktree と記録を保持" || fail "CL62・CL64 $mode ($OUT / $ERR)"
  teardown
done


# 基点の照合で失敗して残った worktree は、存在を説明するだけにする。
part_world; divided_task "$SD" off
git -C "$REPO" worktree add -qb orca/s "$T/coord"
git -C "$T/coord" -c user.email=t@e -c user.name=t commit --allow-empty -qm newer
jq --arg path "$T/coord" '.roles.design += {worktree_path:$path,branch:"orca/s"}' "$SD/workers.json" > "$SD/w"
mv "$SD/w" "$SD/workers.json"
REQ="$T/brief"; echo 'build api' > "$REQ"
echo '{"ok":true,"result":{"runtime":{"reachable":true}}}' > "$ORCA_STUB_DIR/status"
git -C "$REPO" rev-parse HEAD > "$ORCA_STUB_DIR/create.base"
out=$(ORCA_TERMINAL_HANDLE=term_w ORCA_DISPATCH_CONFIG_HOME="$T/config" \
  node "$P/bin/orca-start.ts" --part-of "$SD" --slug api --request-file "$REQ" 2>&1); failed=$?
AP="$SD/.dispatch/api"
plan --status-dir "$SD"; blocked="$OUT"
rm "$ORCA_STUB_DIR/workers/ctx_s-design"
plan --status-dir "$AP"; found="$OUT"
printf 'retained\n' > "$ORCA_STUB_DIR/workers/ctx_s-design"
jq -c '.instanceId="other" | .identity.key="wt2:local:other"' "$ORCA_STUB_DIR/worktrees.jsonl" > "$ORCA_STUB_DIR/list.tmp"
mv "$ORCA_STUB_DIR/list.tmp" "$ORCA_STUB_DIR/worktrees.jsonl"
plan --status-dir "$SD"
[[ "$failed" -eq 1 && "$out" == *'it is left as it is'* && "$blocked" == *'api (its worktree is still there)'* \
  && "$found" == *'a start that failed made a worktree'*'worktree rm --worktree identity:'* \
  && "$found" != *'offer worktree'* && "$OUT" == *'offer worktree (design)'* && "$OUT" == *'offer record:'* ]] \
  && ok "CL65 基点不一致で残った worktree を案内し、同じ場所の別の worktree は数えない" \
  || fail "CL65 ($out / $blocked / $found / $OUT)"
teardown


part_world; part_checkout not_used; rm "$ORCA_STUB_DIR/workers/ctx_s-design"
plan --status-dir "$AP"
[[ "$RC" -eq 0 && "$OUT" == *'not used: out of scope'* && "$OUT" == *'offer worktree (exec)'* && "$OUT" != *'offer record:'* ]] \
  && ok "CL61 使わない部分を理由とともに片付け候補にする" || fail "CL61 ($OUT)"
rm "$AP/integration-result.json"
plan --status-dir "$AP"
[[ "$RC" -eq 0 && "$OUT" == *'--not-used'* && "$OUT" != *'offer worktree'* ]] \
  && ok "CL61 取り込みが未決定の部分は候補にしない" || fail "CL61 ($OUT)"
teardown

part_world; part_checkout merged; rm "$ORCA_STUB_DIR/workers/ctx_s-design"
plan --status-dir "$AP"
jq 'del(.tasks[0].offers.worktree[0].identity)' "$PLAN_FILE" > "$PLAN_FILE.tmp"
mv "$PLAN_FILE.tmp" "$PLAN_FILE"
run --plan "$PLAN_FILE" --approve api:worktree
[[ "$RC" -eq 1 && "$ERR" == *'nothing was run'* && -z "$(mutations)" ]] \
  && ok "CL61 承認時に identity が欠けた計画を拒否" || fail "CL61 ($OUT / $ERR)"
teardown

part_world; part_checkout merged; rm "$ORCA_STUB_DIR/workers/ctx_s-design"
mv "$ORCA_STUB_DIR/orchestration_worker-release.hook" "$ORCA_STUB_DIR/release.original"
cat > "$ORCA_STUB_DIR/orchestration_worker-release.hook" <<'HOOK'
#!/usr/bin/env bash
"$ORCA_STUB_DIR/release.original" "$@"
jq -c '.instanceId="swapped" | .identity.key="wt2:local:swapped"' \
  "$ORCA_STUB_DIR/worktrees.jsonl" > "$ORCA_STUB_DIR/list.tmp"
mv "$ORCA_STUB_DIR/list.tmp" "$ORCA_STUB_DIR/worktrees.jsonl"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_worker-release.hook"
auto --status-dir "$AP"
[[ "$RC" -eq 1 && "$OUT" == *'is not listed any more'* && -d "$AW" ]] \
  && ! grep -c '^worktree rm' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "CL61 自動片付け中の端末解放後にも identity を確認" || fail "CL61 ($OUT / $ERR)"
teardown

part_world; role s design_review; part "$SD" api merged
plan --status-dir "$SD"
rm "$SD/.dispatch/api/received.json"
rm "$ORCA_STUB_DIR/worktree_rm.hook"; hooks
run --plan "$PLAN_FILE" --approve s:worktree --approve s:record
[[ "$RC" -eq 1 && "$OUT" == *'failed: design worktree'* && "$OUT" == *'removed: design_review worktree'* \
  && -d "$SD" ]] && ok "CL63 まとめ役が保留でも別の役の承認を実行" || fail "CL63 ($OUT / $ERR)"
teardown

world; prtask s; SD=$(sd s); split_task "$SD" design "$REPO"; nested_orca
rm "$ORCA_STUB_DIR/terminals/term_s-design"
edit s '.roles.design.worktree_terminals=["term_w"]'
echo wt_s-design > "$ORCA_STUB_DIR/terminals/term_w"
part "$SD" api merged; AP="$SD/.dispatch/api"
touch "$ORCA_STUB_DIR/worktree_list.fail"
auto --status-dir "$SD"
[[ "$RC" -eq 0 && "$OUT" == *'its worktrees cannot be listed'* && -d "$SD" ]] \
  && ! grep -c '^worktree rm' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "CL64 PR 作成時の自動片付けも部分の一覧を要求" || fail "CL64 ($OUT / $ERR)"
jq '.cleanup="pr_merged"' "$AP/workers.json" > "$AP/w"; mv "$AP/w" "$AP/workers.json"
echo '{"pr_url":"https://github.com/o/r/pull/api"}' > "$AP/integration-result.json"
echo MERGED > "$GH_STUB_DIR/state-api"
sweep
[[ "$RC" -eq 0 && "$OUT" == 'sweep: nothing to clean up' && ! -s "$GH_STUB_DIR/calls.log" ]] \
  && ok "CL64 sweep は部分を独立したタスクとして拾わない" || fail "CL64 ($OUT / $ERR)"
teardown


part_world; part_checkout merged; rm "$ORCA_STUB_DIR/workers/ctx_s-design"
plan --status-dir "$AP"
export PARTS_FIXTURE="$P/test/lib/parts-fixture.sh"
rm "$ORCA_STUB_DIR/worktree_list.hook"
cat > "$ORCA_STUB_DIR/worktree_list.hook" <<'HOOK'
#!/usr/bin/env bash
bash "$PARTS_FIXTURE" "$@"
jq -c '.instanceId="after_read" | .identity.key="wt2:local:after_read"' \
  "$ORCA_STUB_DIR/worktrees.jsonl" > "$ORCA_STUB_DIR/list.tmp"
mv "$ORCA_STUB_DIR/list.tmp" "$ORCA_STUB_DIR/worktrees.jsonl"
HOOK
chmod +x "$ORCA_STUB_DIR/worktree_list.hook"
run --plan "$PLAN_FILE" --approve api:worktree
[[ "$RC" -eq 1 && "$OUT" == *'selector_not_found'* && -d "$AW" ]] \
  && [[ "$(grep -c '^worktree rm --worktree identity:wt2:local:inst_api ' "$ORCA_STUB_DIR/calls.log")" -eq 1 ]] \
  && jq -e '.instanceId=="after_read"' "$ORCA_STUB_DIR/worktrees.jsonl" >/dev/null \
  && ok "CL61 最後の照会直後に差し替わっても元の identity だけを削除対象にする" || fail "CL61 ($OUT / $ERR)"
unset PARTS_FIXTURE
teardown

part_world; split_without_mark "$SD"
part "$SD" api running
plan --status-dir "$SD"
[[ "$RC" -eq 0 && "$OUT" == *'api (still open: exec)'* && "$OUT" != *'offer worktree (design)'* &&
  "$OUT" != *'offer record:'* ]] && ok "CL73 印が無くても開いている部分を先に片付ける" || fail "CL73 ($OUT / $ERR)"
teardown

plan_only_task() {
  task p false
  edit p '.weight="design-only" | .integration_role="exec" | .roles.design.task="task_p" | .roles.exec={agent:"codex"}'
  PD=$(sd p)
  mkdir -p "$PD/roles/design"
  echo '["worker_done|task_p|ctx_p-design|succeeded"]' > "$PD/received.json"
  echo '{"status":"done"}' > "$PD/roles/design/status.json"
  printf '# Plan\n' > "$PD/plan.md"
}
ignore_plan() {
  node "$P/bin/orca-merge.ts" --status-dir "$PD" --not-used 'too big'
}
own() { echo user_owned > "$ORCA_STUB_DIR/workers/ctx_$1-design.owner"; }

world; plan_only_task
plan --status-dir "$PD"
base_offer=$(pj '.tasks[0].offers')
[[ "$RC" -eq 0 && "$OUT" == *'Step 3.5'* && "$OUT" == *'--not-used'* &&
  "$OUT" != *'the work is not merged yet, so this is the only copy'* &&
  "$(pj '[.tasks[0].offers.terminal|length]')" == '[1]' &&
  "$(pj '[.tasks[0].offers.worktree,.tasks[0].offers.record]')" == '[[],[]]' ]] \
  && ok "CL67 計画だけなら端末だけを提示する" || fail "CL67 ($OUT / $ERR)"
plan --status-dir "$PD" --pr-saved "$PD"
[[ "$RC" -eq 0 && "$(pj '.tasks[0].offers')" == "$base_offer" ]] \
  && ok "CL67 PR の指定でも計画を保持する" || fail "CL67 pr-saved ($OUT / $ERR)"
for status in failed stopped; do
  if [[ "$status" == failed ]]; then
    echo '{"status":"error"}' > "$PD/roles/design/status.json"
    echo '["worker_done|task_p|ctx_p-design|failed"]' > "$PD/received.json"
  else
    echo '{}' > "$PD/roles/design/stopped.json"
    echo '[]' > "$PD/received.json"
  fi
  plan --status-dir "$PD"
  [[ "$RC" -eq 0 && "$OUT" == *'--not-used'* && "$OUT" != *'Step 3.5'* ]] \
    && ok "CL67 $status の計画を実装へ案内しない" || fail "CL67 $status ($OUT / $ERR)"
done
teardown

for status in done failed; do
  world; plan_only_task
  if [[ "$status" == failed ]]; then
    echo '{"status":"error"}' > "$PD/roles/design/status.json"
    echo '["worker_done|task_p|ctx_p-design|failed"]' > "$PD/received.json"
    id=CL70
  else id=CL68; fi
  if ignore_plan 2>"$T/drop.err"; then
    plan --status-dir "$PD"
    [[ "$RC" -eq 0 && "$OUT" == *'not used: too big'* &&
      "$OUT" == *'offer terminal (design)'* && "$OUT" == *'offer worktree (design)'* && "$OUT" == *'offer record:'* ]] &&
      { run --plan "$PLAN_FILE" --approve p:terminal --approve p:worktree --approve p:record
        [[ "$RC" -eq 0 && ! -e "$PD" ]]; } \
      && ok "$id 使わないと決めた設計を片付ける" || fail "$id ($OUT / $ERR)"
  else fail "$id ($(cat "$T/drop.err"))"; fi
  teardown
done

world; plan_only_task
echo '{"merged":false,"not_used":"too big"}' > "$PD/integration-result.json"
plan --status-dir "$PD"
echo '{}' > "$PD/building.json"
run --plan "$PLAN_FILE" --approve p:terminal
[[ "$RC" -eq 1 && "$ERR" == *'could not read the cleanup plan'* && -z "$(mutations)" ]] \
  && ok "CL69 実装開始後は以前の片付け計画を実行しない" || fail "CL69 ($OUT / $ERR)"
for state in worktree overwritten; do
  if [[ "$state" == worktree ]]; then edit p '.roles.exec.worktree_id="wt_partial"'
  else edit p 'del(.roles.exec.worktree_id)'; fi
  plan --status-dir "$PD"
  [[ "$RC" -eq 0 && "$OUT" != *'offer worktree'* && "$OUT" != *'offer record:'* ]] \
    && ok "CL69b 実装起動の途中は以前の不採用記録を使わない $state" || fail "CL69b $state ($OUT / $ERR)"
done
teardown

for first in a p legacy; do
  world; task a; own a; plan_only_task
  case "$first" in
    p)
      echo '{"merged":false,"not_used":"too big"}' > "$PD/integration-result.json"
      own p; removed=p; remaining=a ;;
    legacy) edit p 'del(.weight)'; removed=a; remaining=p ;;
    *) removed=a; remaining=p ;;
  esac
  plan --status-dir "$(sd a)" --status-dir "$PD"
  run --plan "$PLAN_FILE" --approve "$removed:worktree" --approve "$removed:record"
  first_rc=$RC; ledger="$REPO/.dispatch/cleared-run_x.txt"
  plan --status-dir "$(sd "$remaining")"
  if [[ "$first_rc" -eq 0 && "$first" == legacy && "$RC" -eq 1 && ! -e "$ledger" && "$ERR" == *ctx_a-design* ]] ||
    [[ "$first_rc" -eq 0 && "$first" != legacy && "$RC" -eq 0 && "$(sed '/^$/d' "$ledger" 2>/dev/null)" == "ctx_$removed-design" ]]; then
    ok "CL71 同じ Run の残りを片付ける $first"
  else fail "CL71 $first ($first_rc/$RC $OUT / $ERR)"; fi
  teardown
done

world; task a; task b; plan_only_task
echo '{"merged":false,"not_used":"too big"}' > "$PD/integration-result.json"
for slug in p a b; do own "$slug"; done
plan --status-dir "$PD" --status-dir "$(sd a)" --status-dir "$(sd b)"
run --plan "$PLAN_FILE" --approve p:worktree --approve p:record
p_rc=$RC
plan --status-dir "$(sd a)" --status-dir "$(sd b)"
run --plan "$PLAN_FILE" --approve a:worktree --approve a:record
a_rc=$RC
plan --status-dir "$(sd b)"
ledger="$REPO/.dispatch/cleared-run_x.txt"
[[ "$p_rc/$a_rc/$RC" == 0/0/0 && "$(sed '/^$/d' "$ledger" 2>/dev/null | paste -sd ' ' -)" == 'ctx_p-design ctx_a-design' ]] \
  && ok "CL71b 設計だけを先に片付けても控えを継続する" || fail "CL71b ($p_rc/$a_rc/$RC $OUT / $ERR)"
teardown

world; task a; task b; plan_only_task; own a; own b
plan --status-dir "$(sd a)" --status-dir "$(sd b)" --status-dir "$PD"
for slug in a b; do jq --arg slug "$slug" '.tasks |= map(select(.slug==$slug))' "$PLAN_FILE" > "$T/plan-$slug.json"; done
(node "$CLEANUP" run --plan "$T/plan-a.json" --approve a:record > "$T/a.out" 2>&1) & child_a=$!
(node "$CLEANUP" run --plan "$T/plan-b.json" --approve b:record > "$T/b.out" 2>&1) & child_b=$!
wait "$child_a"; a_rc=$?; wait "$child_b"; b_rc=$?
ledger="$REPO/.dispatch/cleared-run_x.txt"
[[ "$a_rc/$b_rc" == 0/0 && "$(sed '/^$/d' "$ledger" 2>/dev/null | sort | paste -sd ' ' -)" == 'ctx_a-design ctx_b-design' ]] \
  && ok "CL71c 同時に記録を消しても両方を控える" || fail "CL71c ($a_rc/$b_rc $(cat "$T/a.out" "$T/b.out"))"
teardown

world; task a; plan_only_task
mkdir "$REPO/.dispatch/cleared-run_x.txt"
plan --status-dir "$(sd a)" --status-dir "$PD"
run --plan "$PLAN_FILE" --approve a:record
[[ "$RC" -eq 1 && -d "$(sd a)" && "$OUT" == *'failed: dispatch record'* && "$OUT" == *'nothing was removed'* ]] \
  && ok "CL72 控えが書けなければ記録を残す" || fail "CL72 ($OUT / $ERR)"
teardown


part_world; divided_task "$SD"; full_part "$SD" api merged "$T/wt"
ap="$SD/.dispatch/api"
git -C "$REPO" worktree add -qb orca/s "$T/coord"
jq --arg path "$T/coord" '.roles.design.worktree_path=$path' "$SD/workers.json" > "$SD/w"
mv "$SD/w" "$SD/workers.json"
rm "$ORCA_STUB_DIR/workers/ctx_s-design"
for name in design design_review exec exec_review; do
  echo retained > "$ORCA_STUB_DIR/workers/ctx_api_$name"
  printf 'r1::%s\n' "$T/wt/api-$name" > "$ORCA_STUB_DIR/terminals/term_api_$name"
done
auto --status-dir "$ap"
clean=true
for name in design design_review exec exec_review; do
  [[ ! -e "$T/wt/api-$name" && "$(cat "$ORCA_STUB_DIR/workers/ctx_api_$name")" == released ]] || clean=false
done
[[ "$RC" -eq 0 && "$clean" == true && -d "$T/coord" && -e "$ORCA_STUB_DIR/terminals/term_w" ]] \
  && [[ "$(grep -c '^worktree rm --worktree identity:wt2:local:inst_api_' "$ORCA_STUB_DIR/calls.log")" -eq 4 ]] \
  && ok 'CL74 孫タスクの 4 役を片付ける' || fail "CL74 ($OUT / $ERR)"
teardown

part_world; divided_task "$SD"; full_part "$SD" api planned
ap="$SD/.dispatch/api"
node "$P/bin/orca-merge.ts" --status-dir "$ap" --not-used 'out of scope' >/dev/null
rm "$ORCA_STUB_DIR/workers/ctx_s-design"
plan --status-dir "$ap"
[[ "$RC" -eq 0 && "$OUT" == *'not used: out of scope'* ]] \
  && ok 'CL75 計画済みの孫タスクを使わない理由を表示する' || fail "CL75 ($OUT / $ERR)"
echo retained > "$ORCA_STUB_DIR/workers/ctx_s-design"
plan --status-dir "$SD"
[[ "$RC" -eq 0 && "$OUT" != *'parts of this task are in the way'* && "$OUT" == *'offer record:'* ]] \
  && ok 'CL75 使わない孫タスクが親の片付けを止めない' || fail "CL75 parent ($OUT / $ERR)"
teardown

# --- 手で起こした遠くのタスク（CL76〜87） -------------------------------------------------
# 遠くのマシンの状態は $ORCA_STUB_DIR/remote/env-1 に持つ。`--environment env-1` の付いた呼び出しだけがこれを読む
#   workers/<dispatch>     worker-show の liveness.verdict（無ければ rc 1）。worker-release で exited になる / .stays = 変わらない
#   worktrees.json         worktree list の行の配列 / worktrees.truncated = 途中までの一覧
#   terminals/<handle>     その端末が居る worktree の path
#   $ORCA_STUB_DIR/after-release = worker-release のあとに走らせるスクリプト
#   away                   何を聞いても rc 1 / <list|terminals>.fail = その一覧だけ rc 1 / rm.fail = rm を断る
remote_hooks() {
  local d="$ORCA_STUB_DIR" name real
  mkdir -p "$d/remote/env-1"/{workers,terminals}; echo '[]' > "$d/remote/env-1/worktrees.json"
  for name in terminal_list worktree_rm orchestration_worker-release; do mv "$d/$name.hook" "$d/$name.local"; done
  cat > "$d/remote.hook" <<'HOOK'
#!/usr/bin/env bash
d="$ORCA_STUB_DIR"; name=$(basename "$0" .hook); out="$d/$name"; env=""; id=""; w=""; prev=""
for a in "$@"; do
  case "$prev" in --environment) env="$a" ;; --dispatch) id="$a" ;; --worktree) w="${a#path:}" ;; esac; prev="$a"
done
if [[ "$name" == orchestration_worker-release ]]; then
  "$d/$name.local" "$@"; f="$d/remote/env-1/workers/$id"
  [[ ! -f "$f" || -e "$f.stays" ]] || echo exited > "$f"
  [[ ! -f "$d/after-release" ]] || bash "$d/after-release"
  exit 0
fi
if [[ -z "$env" ]]; then
  rm -f "$out" "$out.rc"; [[ ! -x "$d/$name.local" ]] || "$d/$name.local" "$@"; exit 0
fi
r="$d/remote/$env"; rm -f "$out.rc"
refuse() { printf '{"ok":false,"error":{"code":"%s","message":"stub refused"}}\n' "$1" > "$out"; echo 1 > "$out.rc"; exit 0; }
[[ -d "$r" && ! -e "$r/away" ]] || refuse remote_runtime_unavailable
case "$name" in
  status) printf '%s\n' '{"ok":true,"result":{"runtime":{"reachable":true}}}' > "$out" ;;
  orchestration_worker-show)
    [[ -f "$r/workers/$id" ]] || refuse dispatch_not_found
    printf '{"ok":true,"result":{"projection":{"liveness":{"verdict":"%s"}}}}\n' "$(cat "$r/workers/$id")" > "$out" ;;
  worktree_list)
    [[ ! -e "$r/list.fail" ]] || refuse unavailable
    truncated=false; [[ ! -e "$r/worktrees.truncated" ]] || truncated=true
    jq -c --argjson t "$truncated" '{ok:true,result:{worktrees:.,truncated:$t}}' "$r/worktrees.json" > "$out" ;;
  terminal_list)
    [[ ! -e "$r/terminals.fail" ]] || refuse unavailable
    rows='[]'
    for f in "$r"/terminals/*; do
      [[ -f "$f" && "$(cat "$f")" == "$w" ]] || continue
      rows=$(jq -c --arg h "$(basename "$f")" '. + [{handle:$h}]' <<<"$rows")
    done
    jq -c '{ok:true,result:{terminals:.}}' <<<"$rows" > "$out" ;;
  worktree_rm) [[ ! -e "$r/rm.fail" ]] || refuse worktree_dirty; printf '%s\n' '{"ok":true,"result":{}}' > "$out" ;;
esac
HOOK
  chmod +x "$d/remote.hook"
  for name in status terminal_list worktree_rm worktree_list orchestration_worker-show orchestration_worker-release; do
    ln -sf remote.hook "$d/$name.hook"
  done
  # 遠くの path に git を打っていないことを、打った git の全部から確かめる
  real=$(command -v git); GIT_LOG="$T/git.log"; : > "$GIT_LOG"
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> %q\nexec %q "$@"\n' "$GIT_LOG" "$real" > "$T/bin/git"; chmod +x "$T/bin/git"
}
# newcommit <parent> — origin のどこにも無いコミットを REPO に作って、その SHA を出す
newcommit() { git -C "$REPO" -c user.email=t@e -c user.name=t commit-tree -p "$1" -m "$RANDOM$RANDOM" "$1^{tree}"; }
# remoterole <slug> <role> <branch> <head> — 役を遠くのものにする。親の worker-list には行が無い
remoterole() {
  local sd="$REPO/.dispatch/$1" n="$1-$2" path="/nonexistent-remote/wt/$1-$2" r="$ORCA_STUB_DIR/remote/env-1"
  edit "$1" ".roles[\"$2\"] += {environment:\"env-1\",worktree_path:\"$path\",branch:\"$3\"}"
  rm -rf "$T/wt/$n" "$ORCA_STUB_DIR/terminals/term_$n" "$ORCA_STUB_DIR/workers/ctx_$n"
  echo gone > "$ORCA_STUB_DIR/workers/ctx_$n.after"
  mkdir -p "$sd/roles/$2"; printf '{"phase":"accepted","head":"%s"}\n' "$4" > "$sd/roles/$2/completion.json"
  echo live > "$r/workers/ctx_$n"; echo "$path" > "$r/terminals/term_$n"
  rows ". + [{id:\"wt_$n\",path:\"$path\",branch:\"refs/heads/$3\",head:\"$4\"}]"
}
# remotetask <slug> [cleanup] — PR を作った遠くのタスク。成果のコミット（HEAD_SHA）は origin の orca/<slug> と手元に在る
remotetask() {
  [[ -d "$ORCA_STUB_DIR/remote" ]] || remote_hooks
  prtask "$1" "${2:-pr_created}"; HEAD_SHA=$(newcommit main)
  git -C "$REPO" update-ref "refs/heads/orca/$1" "$HEAD_SHA"; git -C "$REPO" push -q origin "orca/$1"
  edit "$1" '.transport = "mail" | .origin = "manual" | .machine = "Mac 2"'
  remoterole "$1" design "orca/$1" "$HEAD_SHA"
}
rows() { local f="$ORCA_STUB_DIR/remote/env-1/worktrees.json"; jq -c "$1" "$f" > "$f.new" && mv "$f.new" "$f"; }
# took <dispatch> <state> <from> <terminal> — 親の一覧に、端末を引き継いだ行を足す
took() { echo "$2" > "$ORCA_STUB_DIR/workers/$1"; echo "$3 $4" > "$ORCA_STUB_DIR/workers/$1.took"; }
RM_ARGV='worktree rm --environment env-1 --worktree path:/nonexistent-remote/wt'
removed() { grep -c "^$RM_ARGV/$1 --delete-branch --json \$" "$ORCA_STUB_DIR/calls.log"; }   # 決めた argv での rm の回数
kepttask() { [[ -d "$(sd "$1")" ]] && ! grep -c 'worktree rm' "$ORCA_STUB_DIR/calls.log" >/dev/null; }
REMOTE_KEYS='[.tasks[0].offers | (.terminal,.worktree,.record) | length]'

# CL76: 停止と保存の証拠があれば、release → rm → 記録の順に片付ける。親の一覧に行が無くても、state の無い行でも進む
for row in none stateless; do
  world; remotetask a
  [[ "$row" == none ]] || { echo blank > "$ORCA_STUB_DIR/workers/ctx_a-design"; echo blank > "$ORCA_STUB_DIR/workers/ctx_a-design.after"; }
  auto --status-dir "$(sd a)"
  [[ "$RC" -eq 0 && ! -e "$(sd a)" && "$(removed a-design)" == 1 && "$(mutations | wc -l | tr -d ' ')" == 2 \
     && "$(mutations | head -1)" == 'orchestration worker-release --dispatch ctx_a-design --json --full ' \
     && "$(pj '.tasks[0].offers.worktree[0]')" == '{"role":"design","worktree_id":"wt_a-design","environment":"env-1","path":"/nonexistent-remote/wt/a-design","argv":["worktree","rm","--environment","env-1","--worktree","path:/nonexistent-remote/wt/a-design","--delete-branch","--json"]}' \
     && "$OUT" == *'the branch orca/a may remain in the checkout on Mac 2; Orca keeps a branch it cannot prove merged'* \
     && "$(grep -c 'nonexistent-remote' "$GIT_LOG")" == 0 && -s "$GIT_LOG" ]] \
    && ! grep -c -- '--force\|terminal show' "$ORCA_STUB_DIR/calls.log" >/dev/null \
    && ok "CL76 遠くのタスクを片付ける（${row}）" || fail "CL76 $row ($RC $OUT $ERR)"
  teardown
done

# CL76b: レビュー役も片付ける。マシンの worktree の一覧は計画ごとに 1 度だけ読み、branch の案内は実装役だけに出す
world; remotetask a; role a design_review; remoterole a design_review orca/a-review "$(git -C "$REPO" rev-parse main)"
plan --status-dir "$(sd a)" --pr-saved "$(sd a)"; lists=$(grep -c '^worktree list --environment env-1 --limit 1000 --json' "$ORCA_STUB_DIR/calls.log")
auto --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$lists" == 1 && ! -e "$(sd a)" && "$(removed a-design)" == 1 && "$(removed a-design_review)" == 1 \
   && "$(grep -c 'may remain in the checkout' <<<"$OUT")" == 1 && "$OUT" != *'the branch orca/a-review may remain'* ]] \
  && ok "CL76b 役ごとに片付け、一覧は 1 度だけ読む" || fail "CL76b ($lists $RC $OUT $ERR)"
teardown

# CL77: 一覧の行が、保存済みの成果の worktree だと言えなければ残す
for how in unsaved nohead emptyhead nothead otherbranch nobranch; do
  world; remotetask a
  case "$how" in
    unsaved) rows ".[0].head = \"$(newcommit "$HEAD_SHA")\""; want='is not proven saved on origin' ;;
    nohead) rows 'del(.[0].head)'; want='the HEAD of that worktree on Mac 2 could not be read' ;;
    emptyhead) rows '.[0].head = ""'; want='the HEAD of that worktree on Mac 2 could not be read' ;;
    nothead) rows '.[0].head = "main"'; want='the HEAD of that worktree on Mac 2 could not be read' ;;
    otherbranch) rows '.[0].branch = "refs/heads/other"'; want='is on other, not on the recorded branch orca/a' ;;
    nobranch) rows 'del(.[0].branch)'; edit a 'del(.roles.design.branch) | .integration_role = "exec" | .roles.exec = {branch:"orca/a"}'; want='not on the recorded branch' ;;
  esac
  auto --status-dir "$(sd a)"
  [[ "$RC" -eq 0 && "$OUT" == *"$want"* && "$OUT" == *'Mac 2'* && "$OUT" == *'part of this task stays (design worktree)'* ]] && kepttask a \
    && ok "CL77 $how なら worktree も記録も残す" || fail "CL77 $how ($RC $OUT $ERR)"
  teardown
done

# CL78: つながらないマシンは、そのタスクだけを止める
world; remotetask a; prtask b; : > "$ORCA_STUB_DIR/remote/env-1/away"
plan --status-dir "$(sd a)" --status-dir "$(sd b)" --pr-saved "$(sd a)" --pr-saved "$(sd b)"
stopped=$(pj '[.tasks[].stopped != null]'); why=$(pj '.tasks[0].stopped.reasons'); offers=$(pj "$REMOTE_KEYS")
run --plan "$PLAN_FILE" --approve b:terminal --approve b:worktree --approve b:record
[[ "$RC" -eq 0 && "$stopped" == '[true,false]' && "$offers" == '[0,0,0]' && "$why" == *'Mac 2'* && ! -e "$(sd b)" && -d "$(sd a)" ]] \
  && ok "CL78 読めないマシンのタスクだけが止まる" || fail "CL78 ($stopped $why $RC $OUT $ERR)"
auto --status-dir "$(sd a)"
[[ "$RC" -eq 0 && -d "$(sd a)" && -z "$(mutations | grep ctx_a-)" && "$OUT" == *'Mac 2'* ]] \
  && ok "CL78 auto も何もしない" || fail "CL78 auto ($RC $OUT $ERR)"
teardown

# CL79: 記録に無い端末がある・一覧が読めない・一覧が途中までなら、worktree を提示しない
for how in foreign list terminals truncated; do
  world; remotetask a; r="$ORCA_STUB_DIR/remote/env-1"
  case "$how" in
    foreign) echo /nonexistent-remote/wt/a-design > "$r/terminals/term_foreign"; want='a terminal in that worktree is not one we recorded' ;;
    list) : > "$r/list.fail"; want='the worktrees on Mac 2 could not be listed' ;;
    terminals) : > "$r/terminals.fail"; want='the terminals in that worktree could not be listed' ;;
    truncated) echo '[]' > "$r/worktrees.json"; : > "$r/worktrees.truncated"; want='the worktrees on Mac 2 could not be listed' ;;
  esac
  plan --status-dir "$(sd a)" --pr-saved "$(sd a)"
  [[ "$RC" -eq 0 && "$(pj "$REMOTE_KEYS")" == '[1,0,0]' && "$OUT" == *"$want"* ]] \
    && ok "CL79 $how なら worktree を提示しない" || fail "CL79 $how ($RC $OUT $ERR)"
  teardown
done

# CL80: squash merge で branch が origin から消えたあと。受理した head・PR の head・一覧の HEAD が全部同じときだけ片付ける
for how in same pr accepted listed unmerged; do
  world; remotetask x pr_merged; goneonmerge x; prhead x "\"$HEAD_SHA\""; other=$(newcommit "$HEAD_SHA")
  case "$how" in
    pr) prhead x "\"$other\"" ;;
    accepted) printf '{"phase":"accepted","head":"%s"}\n' "$other" > "$(sd x)/roles/design/completion.json" ;;
    listed) rows ".[0].head = \"$other\"" ;;
    unmerged) printf '{"phase":"accepted","head":"%s"}\n' "$other" > "$(sd x)/roles/design/completion.json"; rows ".[0].head = \"$other\"" ;;
  esac
  sweep
  if [[ "$how" == same ]]; then
    [[ "$RC" -eq 0 && ! -e "$(sd x)" && "$(removed x-design)" == 1 ]] && ok "CL80 3 つの head が同じなら片付ける" || fail "CL80 same ($RC $OUT $ERR)"
  else
    [[ "$RC" -eq 0 && "$OUT" == *'x'* ]] && kepttask x && ok "CL80 $how の head が違えば残す" || fail "CL80 $how ($RC $OUT $ERR)"
  fi
  teardown
done

# CL81: plan のあとに変わったら、消す直前の確かめ直しで止める
for how in unsaved nohead branch running away list terminal followup unrecorded unrecordedheld workerlist gonerunning gonefollowup; do
  world; remotetask a; r="$ORCA_STUB_DIR/remote/env-1"; echo exited > "$r/workers/ctx_a-design"
  plan --status-dir "$(sd a)" --pr-saved "$(sd a)"; offers=$(pj "$REMOTE_KEYS")
  case "$how" in
    unsaved) rows ".[0].head = \"$(newcommit "$HEAD_SHA")\""; want='is not proven saved on origin' ;;
    nohead) rows 'del(.[0].head)'; want='the HEAD of that worktree on Mac 2 could not be read' ;;
    branch) rows '.[0].branch = "refs/heads/other"'; want='is on other' ;;
    running) echo live > "$r/workers/ctx_a-design"; want='still running on Mac 2' ;;
    away) : > "$r/away"; want='could not read the worker on Mac 2' ;;
    list) : > "$r/list.fail"; want='the worktrees on Mac 2 could not be listed' ;;
    terminal) echo /nonexistent-remote/wt/a-design > "$r/terminals/term_foreign"; want='is not one we recorded' ;;
    unrecorded) took ctx_new active ctx_a-design term_a-design; echo live > "$r/workers/ctx_new"; want='ctx_new is still running on Mac 2' ;;
    unrecordedheld) took ctx_new release_pending ctx_a-design term_a-design; echo exited > "$r/workers/ctx_new"; want='ctx_new is release_pending' ;;
    gonerunning) rows '[]'; echo live > "$r/workers/ctx_a-design"; want='the worker is still running on Mac 2' ;;
    gonefollowup) rows '[]'; took ctx_new active ctx_a-design term_a-design; echo live > "$r/workers/ctx_new"; want='ctx_new is still running on Mac 2' ;;
    workerlist) : > "$ORCA_STUB_DIR/list-all.fail"; want='could not list the workers of this Run' ;;
    followup) edit a '.roles.design.follow_ups = ["ctx_f"]'; echo live > "$r/workers/ctx_f"; want='still running on Mac 2' ;;
  esac
  run --plan "$PLAN_FILE" --approve a:worktree --approve a:record
  [[ "$offers" == '[0,1,1]' && "$RC" -eq 1 && "$OUT" == *'failed: design worktree'*"$want"*'nothing was removed'* \
     && "$OUT" == *'not run: dispatch record'* ]] && kepttask a \
    && ok "CL81 plan のあとの $how で rm を打たない" || fail "CL81 $how ($offers $RC $OUT $ERR)"
  teardown
done

# CL81b: 一覧が読めて worktree がもう無ければ、済んだものとして数える（plan のあとに消えたときも）
for when in before after; do
  world; remotetask a; echo exited > "$ORCA_STUB_DIR/remote/env-1/workers/ctx_a-design"
  [[ "$when" == after ]] || rows '[]'
  plan --status-dir "$(sd a)" --pr-saved "$(sd a)"; offers=$(pj "$REMOTE_KEYS"); said=$OUT; rows '[]'
  if [[ "$when" == before ]]; then want='[0,0,1]'; run --plan "$PLAN_FILE" --approve a:record
  else want='[0,1,1]'; run --plan "$PLAN_FILE" --approve a:worktree --approve a:record; fi
  [[ "$offers" == "$want" && "$RC" -eq 0 && ! -e "$(sd a)" && -z "$(mutations)" && "$said$OUT" == *'already gone'* \
     && "$OUT" != *'may remain in the checkout'* ]] \
    && ok "CL81b もう無い worktree は残りに数えない（${when}）" || fail "CL81b $when ($offers $RC $said $OUT $ERR)"
  teardown
done

# CL81c: release が ok でも、そのマシンが exited と言わなければ閉じたと言わない。worktree も記録も残す
world; remotetask a; : > "$ORCA_STUB_DIR/remote/env-1/workers/ctx_a-design.stays"
auto --status-dir "$(sd a)"
[[ "$RC" -eq 1 && "$OUT" == *'failed: design terminal'*'Mac 2'* && "$OUT" == *'not run: design worktree'* ]] && kepttask a \
  && ok "CL81c exited にならない release は失敗" || fail "CL81c ($RC $OUT $ERR)"
teardown

# CL81d: run の途中で役の記録が計画と違うものになれば、確かめ直しを飛ばして rm を打たない
for how in origin environment path; do
  world; remotetask a
  case "$how" in
    origin) f='del(.origin)' ;;
    environment) f='.roles.design.environment = "env-2"' ;;
    path) f='.roles.design.worktree_path = "/elsewhere"' ;;
  esac
  printf "jq '%s' '%s' > '%s' && mv '%s' '%s'\n" "$f" "$(sd a)/workers.json" "$T/w" "$T/w" "$(sd a)/workers.json" > "$ORCA_STUB_DIR/after-release"
  # env-2 も同じ答えを返す。違いを見つけるのは記録の照合だけになる
  cp -R "$ORCA_STUB_DIR/remote/env-1" "$ORCA_STUB_DIR/remote/env-2"; echo exited > "$ORCA_STUB_DIR/remote/env-2/workers/ctx_a-design"
  auto --status-dir "$(sd a)"
  [[ "$RC" -eq 1 && "$OUT" == *'failed: design worktree'*'nothing was removed'* ]] && kepttask a \
    && ok "CL81d run の途中で $how が変われば残す" || fail "CL81d $how ($RC $OUT $ERR)"
  teardown
done

# CL82: 計画の書き換えは計画ごと拒む。argv も揃えて書き換えた形を含む
for how in force environment path dropped halved local local-field; do
  world; remotetask a; prtask b
  plan --status-dir "$(sd a)" --status-dir "$(sd b)" --pr-saved "$(sd a)" --pr-saved "$(sd b)"
  case "$how" in
    force) f='.tasks[0].offers.worktree[0].argv += ["--force"]' ;;
    environment) f='.tasks[0].offers.worktree[0] |= (.environment = "env-2" | .argv[3] = "env-2")' ;;
    path) f='.tasks[0].offers.worktree[0] |= (.path = "/elsewhere" | .argv[5] = "path:/elsewhere")' ;;
    dropped) f='.tasks[0].offers.worktree[0] |= (del(.environment,.path) | .argv = ["worktree","rm","--worktree","id:wt_a-design","--json"])' ;;
    halved) f='.tasks[0].offers.worktree[0] |= (del(.path) | .argv = ["worktree","rm","--worktree","id:wt_a-design","--json"])' ;;
    local) f='.tasks[1].offers.worktree[0] |= (.environment = "env-1" | .path = "/x" | .argv = ["worktree","rm","--environment","env-1","--worktree","path:/x","--delete-branch","--json"])' ;;
    local-field) f='.tasks[1].offers.worktree[0].environment = "env-1"' ;;
  esac
  before=$(pj '[.tasks[].offers.worktree|length]')
  jq "$f" "$PLAN_FILE" > "$PLAN_FILE.new" && mv "$PLAN_FILE.new" "$PLAN_FILE"
  run --plan "$PLAN_FILE" --approve a:worktree --approve b:worktree
  [[ "$before" == '[1,1]' && "$RC" -eq 1 && "$ERR" == *'could not read the cleanup plan'* && -z "$(mutations)" ]] \
    && ok "CL82 書き換えた計画を拒む（${how}）" || fail "CL82 $how ($before $RC $OUT $ERR)"
  teardown
done

# CL83: origin の無い mail の記録（--auto）には auto も sweep も触らず、plan も遠くへ尋ねない
world; remotetask x pr_merged; edit x 'del(.origin)'; printf 'MERGED\n' > "$GH_STUB_DIR/state-x"
sweep; rc1=$RC; edit x '.cleanup = "pr_created"'; auto --status-dir "$(sd x)"
[[ "$rc1/$RC" == 0/0 && "$OUT" == *'x was started by --auto (transport: mail); nothing to do'* && "$(ghcalls)" == 0 \
   && ! -s "$ORCA_STUB_DIR/calls.log" && -d "$(sd x)" ]] && ok "CL83 --auto の記録には触らない" || fail "CL83 ($rc1/$RC $OUT $ERR)"
plan --status-dir "$(sd x)" --pr-saved "$(sd x)"
[[ "$RC" -eq 0 && "$OUT" == *'could not read the release state; do not close anything'* ]] \
  && ! grep -c -- '--environment' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "CL83 --auto の記録の plan は今までどおり" || fail "CL83 plan ($RC $OUT $ERR)"
teardown

# CL84: 未コミットの変更などで Orca が rm を断れば、worktree と記録を残して 1 を返す
world; remotetask a; : > "$ORCA_STUB_DIR/remote/env-1/rm.fail"
auto --status-dir "$(sd a)"
[[ "$RC" -eq 1 && -d "$(sd a)" && "$(removed a-design)" == 1 && "$OUT" == *'failed: design worktree'*'worktree_dirty'* \
   && "$OUT" != *'may remain in the checkout'* && "$OUT" == *'not run: dispatch record'* ]] \
  && ok "CL84 断られた rm は失敗として残す" || fail "CL84 ($RC $OUT $ERR)"
teardown

# CL85: 親の一覧が user_owned と言う行は、手元の役と同じく release を提示せず、無人では worktree を残す
world; remotetask a; echo retained > "$ORCA_STUB_DIR/workers/ctx_a-design"; echo user_owned > "$ORCA_STUB_DIR/workers/ctx_a-design.owner"
plan --status-dir "$(sd a)" --pr-saved "$(sd a)"; asked=$OUT
auto --status-dir "$(sd a)"
[[ "$RC" -eq 0 && -z "$(mutations)" && -d "$(sd a)" && "$asked" != *'offer terminal'* && "$asked" != *'removing the design worktree closes it'* \
   && "$OUT" == *'the user operated the design terminal, so removing this worktree would close it without asking'* ]] \
  && ok "CL85 ユーザーが操作した遠くの端末は残す" || fail "CL85 ($RC $asked $OUT $ERR)"
echo exited > "$ORCA_STUB_DIR/remote/env-1/workers/ctx_a-design"; auto --status-dir "$(sd a)"
[[ "$RC" -eq 0 && ! -e "$(sd a)" && "$(removed a-design)" == 1 ]] \
  && ok "CL85 終わった worker の行の所有は妨げない" || fail "CL85 exited ($RC $OUT $ERR)"
teardown
world; remotetask a; : > "$ORCA_STUB_DIR/remote/env-1/workers/ctx_a-design.stays"
echo 'retained user_requested' > "$ORCA_STUB_DIR/workers/ctx_a-design.after"; echo user_owned > "$ORCA_STUB_DIR/workers/ctx_a-design.after-owner"
auto --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$OUT" == *'kept: design terminal: the user owns it'* && "$OUT" == *'the user took over the design terminal after the plan'* ]] && kepttask a \
  && ok "CL85 plan のあとにユーザーが操作した端末も残す" || fail "CL85 after ($RC $OUT $ERR)"
teardown

# CL86: followUp と置き換えた試行も、そのマシンに尋ねて決める
for how in exited running unreadable held; do
  world; remotetask a; r="$ORCA_STUB_DIR/remote/env-1"; echo exited > "$r/workers/ctx_a-design"
  edit a '.roles.design.follow_ups = ["ctx_f"] | .roles.design.superseded = ["ctx_o"]'; echo exited > "$r/workers/ctx_o"
  case "$how" in
    exited) echo exited > "$r/workers/ctx_f" ;;
    running) echo live > "$r/workers/ctx_f" ;;
    held) echo exited > "$r/workers/ctx_f"; echo release_pending > "$ORCA_STUB_DIR/workers/ctx_f" ;;
  esac
  auto --status-dir "$(sd a)"
  case "$how" in
    exited) [[ "$RC" -eq 0 && ! -e "$(sd a)" && "$(removed a-design)" == 1 ]] ;;
    running) [[ "$RC" -eq 0 && "$OUT" == *'the follow-up ctx_f is still running on Mac 2'* && "$(pj '.tasks[0].stopped')" == null ]] && kepttask a ;;
    unreadable) [[ "$RC" -eq 0 && "$OUT" == *'could not read the follow-up ctx_f on Mac 2'* && "$(pj "$REMOTE_KEYS")" == '[0,0,0]' ]] && kepttask a ;;
    held) [[ "$RC" -eq 0 && "$OUT" == *'the follow-up ctx_f is release_pending'* && "$(pj "$REMOTE_KEYS")" == '[0,0,0]' ]] && kepttask a ;;
  esac && ok "CL86 followUp が $how" || fail "CL86 $how ($RC $OUT $ERR)"
  teardown
done

# CL87: release が未確定の行と、欠けた記録は、今までどおりそのタスクを止める
for how in held terminal worktree_id worktree_path; do
  world; remotetask a; echo exited > "$ORCA_STUB_DIR/remote/env-1/workers/ctx_a-design"
  if [[ "$how" == held ]]; then echo release_unknown > "$ORCA_STUB_DIR/workers/ctx_a-design"; want='the worker is release_unknown'
  else edit a "del(.roles.design.$how)"; want="required cleanup state is missing; do not close or remove anything ($how in workers.json)"; fi
  auto --status-dir "$(sd a)"
  [[ "$RC" -eq 0 && "$OUT" == *"$want"* && "$(pj '.tasks[0].stopped != null')" == true && -z "$(mutations)" ]] && kepttask a \
    && ok "CL87 $how で止まる" || fail "CL87 $how ($RC $OUT $ERR)"
  teardown
done
# CL87b: この dispatch が作っていない worktree は、遠くでも提示しない
world; remotetask a; edit a '.roles.design.worktree_created_by_this_run = false'
auto --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$OUT" == *'this dispatch reused an existing worktree'* ]] && kepttask a \
  && ok "CL87b 再利用した worktree は残す" || fail "CL87b ($RC $OUT $ERR)"
teardown

# CL89: ★ follow_ups にまだ無い followUp も、親の一覧がこの役の dispatch か端末を引き継いだと言えば、記録した followUp と
#       同じに扱う（待機が記録するのは、その followUp から message が届いたときだけ）。workers.json には書かない
for how in moved norow terminal attempt exited unreadable held unrelated; do
  world; remotetask a; r="$ORCA_STUB_DIR/remote/env-1"; echo exited > "$r/workers/ctx_a-design"; echo live > "$r/workers/ctx_new"
  took ctx_new active ctx_a-design term_a-design; want='ctx_new is still running on Mac 2'
  case "$how" in
    moved) echo moved > "$ORCA_STUB_DIR/workers/ctx_a-design" ;;
    terminal) took ctx_new active ctx_other term_a-design ;;
    attempt) edit a '.roles.design.follow_ups = ["ctx_f"]'; echo exited > "$r/workers/ctx_f"; took ctx_new active ctx_f term_other ;;
    exited) echo exited > "$r/workers/ctx_new" ;;
    unreadable) rm "$r/workers/ctx_new"; want='could not read the unrecorded follow-up ctx_new on Mac 2' ;;
    held) took ctx_new release_pending ctx_a-design term_a-design; want='ctx_new is release_pending' ;;
    unrelated) took ctx_new active ctx_other term_other ;;
  esac
  cp "$(sd a)/workers.json" "$T/before.json"
  auto --status-dir "$(sd a)"
  case "$how" in
    exited|unrelated) [[ "$RC" -eq 0 && ! -e "$(sd a)" && "$(removed a-design)" == 1 ]] ;;
    unreadable|held) [[ "$RC" -eq 0 && "$OUT" == *"$want"* && "$(pj '.tasks[0].stopped != null')" == true ]] && kepttask a ;;
    *) [[ "$RC" -eq 0 && "$OUT" == *"$want"* && "$(pj '.tasks[0].stopped')" == null ]] && kepttask a && cmp -s "$T/before.json" "$(sd a)/workers.json" ;;
  esac && ok "CL89 記録に無い followUp（${how}）" || fail "CL89 $how ($RC $OUT $ERR)"
  teardown
done

# CL90: ★ 元の dispatch が live のままでも（worker_done のあと解放するまでそう読める）、同じ端末で followUp が走っていれば
#       release を提示しない。端末について言う理由は、走っている試行の 1 行だけ
for how in recorded unrecorded exited; do
  world; remotetask a; r="$ORCA_STUB_DIR/remote/env-1"; echo live > "$r/workers/ctx_new"
  if [[ "$how" == unrecorded ]]; then took ctx_new active ctx_a-design term_a-design; else edit a '.roles.design.follow_ups = ["ctx_new"]'; fi
  [[ "$how" != exited ]] || echo exited > "$r/workers/ctx_new"
  auto --status-dir "$(sd a)"
  if [[ "$how" == exited ]]; then
    [[ "$RC" -eq 0 && ! -e "$(sd a)" && "$(removed a-design)" == 1 && "$(mutations | grep -c 'worker-release --dispatch ctx_a-design')" == 1 ]]
  else
    [[ "$RC" -eq 0 && -z "$(mutations)" && "$OUT" != *'removed: design terminal'* && "$(grep -c 'keep terminal\|kept: design terminal' <<<"$OUT")" == 1 \
       && "$OUT" == *'ctx_new is still running on Mac 2; it is not offered here'* \
       && "$OUT" == *'part of this task stays (design terminal, design worktree)'* ]] && kepttask a
  fi && ok "CL90 元の dispatch が live で followUp が ${how}" || fail "CL90 $how ($RC $OUT $ERR)"
  teardown
done

# CL88: 遠くのタスクの手元の branch は、このタスクの成果とは限らない。保存済みの判定に使わず、PR の head か origin の branch で決める。
#       worktree ごとの証拠（一覧の HEAD）は今までどおり別に確かめる
# later <slug> — PR のあとに遠くで足され、origin の branch へ push されたコミット（LATER）。手元の branch と受理した head は古いまま
later() {
  LATER=$(newcommit "$HEAD_SHA"); git -C "$REPO" push -q origin "$LATER:refs/heads/orca/$1"; rows ".[0].head = \"$LATER\""
}
world; remotetask a; later a
plan --status-dir "$(sd a)" --pr-saved "$(sd a)"; offers=$(pj "$REMOTE_KEYS")
run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record
[[ "$offers" == '[1,1,1]' && "$RC" -eq 0 && ! -e "$(sd a)" && "$(removed a-design)" == 1 && "$(git -C "$REPO" rev-parse orca/a)" == "$HEAD_SHA" ]] \
  && ok "CL88 PR のあとに push されたコミットがあっても片付ける" || fail "CL88 plan ($offers $RC $OUT $ERR)"
teardown
for how in branch merge squash; do
  world; remotetask x pr_merged; later x; printf 'MERGED\n' > "$GH_STUB_DIR/state-x"; prhead x "\"$LATER\""
  case "$how" in
    merge) merge=$(git -C "$REPO" -c user.email=t@e -c user.name=t commit-tree -p main -p "$LATER" -m merge 'main^{tree}')
      git -C "$REPO" push -q origin "$merge:refs/heads/main" ":refs/heads/orca/x" ;;
    squash) git -C "$REPO" push -q origin --delete orca/x ;;
  esac
  sweep
  if [[ "$how" == squash ]]; then
    # 受理した head より新しいコミットは、origin のどこにも無ければ残す。理由は worktree のコミットについて言う
    [[ "$RC" -eq 0 && "$OUT" == *'the commit of that worktree on Mac 2 is not proven saved on origin'* \
       && "$OUT" != *'matches neither'* && "$OUT" != *'not on origin'* ]] && kepttask x
  else
    [[ "$RC" -eq 0 && ! -e "$(sd x)" && "$(removed x-design)" == 1 ]]
  fi && ok "CL88 merge 済みの PR に後から足したコミット（${how}）" || fail "CL88 $how ($RC $OUT $ERR)"
  teardown
done

# CL88b: 手元に branch が無くても、origin にあれば片付ける
world; remotetask a; git -C "$REPO" branch -qD orca/a
auto --status-dir "$(sd a)"
[[ "$RC" -eq 0 && ! -e "$(sd a)" && "$(removed a-design)" == 1 ]] && ok "CL88b 手元に branch が無くても片付ける" || fail "CL88b ($RC $OUT $ERR)"
teardown

# CL88c: origin に branch が無い・origin を読めないとき、merge 済みの PR の head も無ければ何もしない
for how in gone unreadable nohead nobranch; do
  world; remotetask a; want='the branch orca/a is not on origin, and no head of a merged pull request is known'
  if [[ "$how" == unreadable ]]; then
    git -C "$REPO" remote set-url origin "$T/missing.git"; want='origin could not be read, and no head of a merged pull request is known'
  elif [[ "$how" == nobranch ]]; then edit a 'del(.roles.design.branch)'; want='no branch is recorded, and no head of a merged pull request is known'
  else git -C "$REPO" push -q origin --delete orca/a; fi
  if [[ "$how" == nohead ]]; then edit a '.cleanup = "pr_merged"'; printf 'MERGED\n' > "$GH_STUB_DIR/state-a"; sweep; else auto --status-dir "$(sd a)"; fi
  [[ "$RC" -eq 0 && "$OUT" == *'the pull request is not proven saved, so nothing was cleaned up'* && "$OUT" == *"$want"* \
     && "$OUT" != *'has commits that are not on origin'* && -z "$(mutations)" && -d "$(sd a)" ]] \
    && ok "CL88c 保存を確かめられなければ残す（${how}）" || fail "CL88c $how ($RC $OUT $ERR)"
  teardown
done

# CL88d: 手元のタスクは今までどおり、手元の branch が origin と一致しなければ同じ文言で残す
for how in stale unpushed; do
  world; prtask a
  if [[ "$how" == unpushed ]]; then unpushed a
  else git -C "$REPO" push -q origin "$(newcommit orca/a):refs/heads/orca/a"; fi
  auto --status-dir "$(sd a)"
  [[ "$RC" -eq 0 && "$OUT" == *'the branch has commits that are not on origin'* && "$OUT" != *'no head of a merged'* && -z "$(mutations)" && -d "$(sd a)" ]] \
    && ok "CL88d 手元のタスクの判定は変わらない（${how}）" || fail "CL88d $how ($RC $OUT $ERR)"
  teardown
done

# CL91: 遠くのタスクと同じ名前の手元の branch が取り込み先に入っていても、merge の記録の仕方は案内しない（成果は PR だけで届く）
world; remotetask a; edit a '.integration_branch = "main"'; git -C "$REPO" update-ref refs/heads/orca/a main
rm -f "$(sd a)/integration-result.json"
plan --status-dir "$(sd a)"
[[ "$RC" -eq 0 && "$OUT$(pj '.tasks[0].kept')" != *orca-merge.ts* ]] && kepttask a \
  && ok "CL91 遠くのタスクに手での merge を案内しない" || fail "CL91 ($RC $OUT $ERR)"
teardown

# CL92: 記録した worktree の id が別の path で一覧に在れば、もう無いとは言わない。worktree も記録も残す（plan のときも、plan のあとでも）
for when in before after; do
  world; remotetask a; echo exited > "$ORCA_STUB_DIR/remote/env-1/workers/ctx_a-design"
  [[ "$when" == after ]] || rows '.[0].path = "/moved/a-design"'
  plan --status-dir "$(sd a)" --pr-saved "$(sd a)"; offers=$(pj "$REMOTE_KEYS"); said=$OUT; rows '.[0].path = "/moved/a-design"'
  if [[ "$when" == before ]]; then want='[0,0,0]'; run --plan "$PLAN_FILE" --approve a:record
  else want='[0,1,1]'; run --plan "$PLAN_FILE" --approve a:worktree --approve a:record; fi
  [[ "$offers" == "$want" && "$said$OUT" == *'Mac 2 lists the recorded worktree at /moved/a-design'* && "$said$OUT" != *'already gone'* ]] && kepttask a \
    && ok "CL92 id が別の path に在れば残す（${when}）" || fail "CL92 $when ($offers $RC $said $OUT $ERR)"
  teardown
done

# CL93: 遠くのタスクの記録を消すときは、その役の dispatch（置き換えた試行と followUp も）を控える。Orca が retained と言い続けても、
#       同じ Run のほかのタスクの片付けは止まらない
world; remotetask a; task b; own b; r="$ORCA_STUB_DIR/remote/env-1"
edit a '.roles.design.follow_ups = ["ctx_f"] | .roles.design.superseded = ["ctx_o"]'; echo exited > "$r/workers/ctx_f"; echo exited > "$r/workers/ctx_o"
auto --status-dir "$(sd a)"; a_rc=$RC; a_out=$OUT
for id in ctx_a-design ctx_f ctx_o; do echo retained > "$ORCA_STUB_DIR/workers/$id"; done
plan --status-dir "$(sd b)"
[[ "$a_rc/$RC" == 0/0 && ! -e "$(sd a)" && "$(sed '/^$/d' "$REPO/.dispatch/cleared-run_x.txt" 2>/dev/null | sort | paste -sd ' ' -)" == 'ctx_a-design ctx_f ctx_o' ]] \
  && ok "CL93 消した遠くのタスクの dispatch を控える" || fail "CL93 ($a_rc/$RC $a_out / $OUT / $ERR)"
teardown

# CL94: つながらないと分かったマシンには、同じ plan と run の中では 1 度しか尋ねない。ほかの役とほかのタスクは同じ理由で残す
two_remote_tasks() {
  world; remotetask a; remotetask c; role a design_review; remoterole a design_review orca/a-review "$(git -C "$REPO" rev-parse main)"
}
to_env() { grep -c -- '--environment env-1' "$ORCA_STUB_DIR/calls.log"; }
two_remote_tasks; : > "$ORCA_STUB_DIR/remote/env-1/away"
plan --status-dir "$(sd a)" --status-dir "$(sd c)" --pr-saved "$(sd a)" --pr-saved "$(sd c)"
[[ "$RC" -eq 0 && "$(to_env)" == 2 && "$(grep -c 'could not read the worker on Mac 2; do not close anything' <<<"$OUT")" == 3 ]] \
  && ok "CL94 plan は切れたマシンに 1 度だけ尋ねる" || fail "CL94 plan ($(to_env) $RC $OUT $ERR)"
teardown
for step in terminal worktree; do
  two_remote_tasks; [[ "$step" == terminal ]] || for id in a-design a-design_review c-design; do echo exited > "$ORCA_STUB_DIR/remote/env-1/workers/ctx_$id"; done
  plan --status-dir "$(sd a)" --status-dir "$(sd c)" --pr-saved "$(sd a)" --pr-saved "$(sd c)"
  : > "$ORCA_STUB_DIR/remote/env-1/away"; : > "$ORCA_STUB_DIR/calls.log"
  # release は親の Orca が受けて、そのマシンへ渡す
  printf '#!/usr/bin/env bash\necho %q > "$ORCA_STUB_DIR/orchestration_worker-release"; echo 1 > "$ORCA_STUB_DIR/orchestration_worker-release.rc"\n' \
    '{"ok":false,"error":{"code":"remote_runtime_unavailable","message":"gone"}}' > "$T/release"
  rm "$ORCA_STUB_DIR/orchestration_worker-release.hook"; cp "$T/release" "$ORCA_STUB_DIR/orchestration_worker-release.hook"; chmod +x "$ORCA_STUB_DIR/orchestration_worker-release.hook"
  run --plan "$PLAN_FILE" --approve "a:$step" --approve "c:$step"
  if [[ "$step" == terminal ]]; then want='Mac 2 is not reachable, so its terminal is not proven closed'; calls=1; else want='could not read the worker on Mac 2; nothing was removed'; calls=2; fi
  [[ "$RC" -eq 1 && "$(to_env)" == "$calls" && "$(grep -c "$want" <<<"$OUT")" == 3 && "$(grep -c 'worker-release' "$ORCA_STUB_DIR/calls.log")" -le 1 ]] && kepttask a \
    && ok "CL94 run の $step も 1 度だけ尋ねる" || fail "CL94 $step ($(to_env) $RC $OUT $ERR)"
  teardown
done

# CL95: PR なしで取り込んだ遠くのタスク。その worktree の commit が親のブランチに入っているときだけ提示し、強制の削除はしない
mergedremote() { remotetask a end; edit a '.integration="merge" | .integration_branch="main" | .cleanup="end"'; echo '{"merged":true,"branch":"orca/a","base":"main"}' > "$(sd a)/integration-result.json"; }
world; mergedremote; git -C "$REPO" update-ref refs/heads/main "$HEAD_SHA"; plan --status-dir "$(sd a)"; offers=$(pj "$REMOTE_KEYS" | tr -d ' \n')
argv=$(pj '.tasks[0].offers.worktree[0].argv' | tr -d '\n')
[[ "$RC" -eq 0 && "$offers" == '[1,1,1]' && "$argv" == *--delete-branch* && "$argv" != *--force* ]] && ok "CL95 取り込んだ commit なら提示する" || fail "CL95 ($offers $RC $OUT $ERR)"
run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record
[[ "$RC" -eq 0 && ! -e "$(sd a)" && "$(removed a-design)" == 1 && "$OUT" == *'git push origin --delete orca/a'* ]] && ok "CL95 片付けて、origin に残るブランチを言う" || fail "CL95 run ($RC $OUT $ERR)"
teardown
for how in notin newer unknown; do
  world; mergedremote; want='is not proven to be in main'
  case "$how" in
    notin) ;; # merge した記録はあるが、親のブランチに無い（origin には在る）
    newer) git -C "$REPO" update-ref refs/heads/main "$HEAD_SHA"; rows ".[0].head = \"$(newcommit "$HEAD_SHA")\"" ;;
    unknown) git -C "$REPO" update-ref refs/heads/main "$HEAD_SHA"; rows '.[0].head = "1111111111111111111111111111111111111111"' ;;
  esac
  plan --status-dir "$(sd a)"; offers=$(pj "$REMOTE_KEYS" | tr -d ' \n')
  [[ "$RC" -eq 0 && "$offers" == '[1,0,0]' && "$OUT" == *"$want"* ]] && kepttask a && ok "CL95 $how なら worktree も記録も残す" || fail "CL95 $how ($offers $RC $OUT $ERR)"
  teardown
done
# 遠くの Orca が、変更の残る worktree の削除を断れば、記録も残す
world; mergedremote; git -C "$REPO" update-ref refs/heads/main "$HEAD_SHA"; touch "$ORCA_STUB_DIR/remote/env-1/rm.fail"; plan --status-dir "$(sd a)"
run --plan "$PLAN_FILE" --approve a:terminal --approve a:worktree --approve a:record
[[ "$RC" -eq 1 && -d "$(sd a)" ]] && ok "CL95 断られた削除で記録を消さない" || fail "CL95 dirty ($RC $OUT $ERR)"
teardown

echo "---"; echo "failures: $fails"; exit "$fails"
