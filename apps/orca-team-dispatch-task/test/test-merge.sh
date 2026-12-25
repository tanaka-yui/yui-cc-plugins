#!/usr/bin/env bash
# 成果の merge。**受理の証拠が揃ったときだけ**取り込む。
set -uo pipefail
P="$(cd "$(dirname "$0")/.." && pwd)"
fails=0; ok() { echo "PASS: $1"; }; fail() { echo "FAIL: $1"; fails=$((fails+1)); }
setup() {
  R=$(mktemp -d); git -C "$R" init -q -b main .; echo seed > "$R/README.md"
  git -C "$R" add -A; git -C "$R" -c user.email=t@e -c user.name=t commit -q -m seed
  # worker の worktree は **repo の外**（中に置くと親が常に dirty になる。実測）
  WT=$(mktemp -d)/wt; git -C "$R" worktree add -q -b orca/s "$WT" >/dev/null 2>&1
  MARK="MARK-$$"; echo "$MARK" >> "$WT/README.md"; git -C "$WT" add -A
  git -C "$WT" -c user.email=t@e -c user.name=t commit -q -m work
  SD="$R/.dispatch/s"; mkdir -p "$SD/roles/design"
  printf '.dispatch/\n' >> "$R/.git/info/exclude"
  printf '{"run_id":"run_x","parent_handle":"term_p","repo_root":"%s"}\n' "$R" > "$SD/run.json"
  jq -nc --arg w "$WT" '{run_id:"run_x",integration_branch:"main",integration_role:"design",
    roles:{design:{terminal:"term_w",task:"task_x",dispatch:"ctx_x",retained:false,
      worktree_id:"wt_1",worktree_path:$w,branch:"orca/s"}}}' > "$SD/workers.json"
  echo '{"status":"done"}' > "$SD/roles/design/status.json"
  printf 'did the thing\n' > "$SD/roles/design/result.md"
  printf '["worker_done|task_x|ctx_x|succeeded"]\n' > "$SD/received.json"
}
teardown() { git -C "$R" worktree remove --force "$WT" >/dev/null 2>&1
             rm -rf "$R" "$(dirname "$WT")"; }
m() { node "$P/bin/orca-merge.ts" --status-dir "$SD"; }
in_main() { git -C "$R" show main:README.md 2>/dev/null | grep -c >/dev/null "$MARK"; }

setup; node "$P/bin/orca-merge.ts" --bogus >/dev/null 2>&1
[[ $? -eq 2 ]] && ok "MG1 使用法エラー" || fail "MG1"; teardown

# MG2: 証拠が揃えば merge し、成功を永続化する
setup; m >/dev/null 2>&1
in_main && jq -e '.merged == true and .branch == "orca/s"' "$SD/integration-result.json" >/dev/null 2>&1 \
  && ok "MG2 merge して永続化" || fail "MG2"; teardown

# MG3: **status が done でも、succeeded の worker_done が無ければ merge しない**
#      （status を書いた直後・worker_done 前に止まった worker を取り込まない）
setup; printf '[]\n' > "$SD/received.json"; m >/dev/null 2>&1
[[ $? -eq 1 ]] && ! in_main && ok "MG3 receipt 無しでは merge しない" || fail "MG3"; teardown

# MG4: **failed の receipt では merge しない**
setup; echo '{"status":"error"}' > "$SD/roles/design/status.json"
printf '["worker_done|task_x|ctx_x|failed"]\n' > "$SD/received.json"; m >/dev/null 2>&1
[[ $? -eq 1 ]] && ! in_main && ok "MG4 failed では merge しない" || fail "MG4"; teardown

# MG5: **result.md が無い / 空なら merge しない**
setup; rm -f "$SD/roles/design/result.md"; m >/dev/null 2>&1
[[ $? -eq 1 ]] && ! in_main && ok "MG5a result 欠落で merge しない" || fail "MG5a result 欠落で merge した"; teardown
setup; : > "$SD/roles/design/result.md"; m >/dev/null 2>&1
[[ $? -eq 1 ]] && ! in_main && ok "MG5b result.md を要求する" || fail "MG5b 空 result で merge した"; teardown

# MG6: **待機中に親の checkout が変わったら merge しない**（別ブランチへ成果を入れない）
setup; git -C "$R" checkout -q -b other; m >/dev/null 2>&1
[[ $? -eq 1 ]] && ok "MG6 別ブランチへ入れない" || fail "MG6 別ブランチへ merge した"; teardown

# MG7: branch を記録していなければ推測しない
setup; jq -c 'del(.roles.design.branch)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
m >/dev/null 2>&1
[[ $? -eq 1 ]] && ! in_main && ok "MG7 branch を推測しない" || fail "MG7"; teardown

# MG8: 親 checkout が dirty なら触らない
setup; echo local >> "$R/README.md"; m >/dev/null 2>&1
[[ $? -eq 1 ]] && ! in_main && ok "MG8 dirty な親を触らない" || fail "MG8"; teardown

# MG9: **conflict しても worktree もブランチも残す**（成果を失わない）
setup; echo c >> "$R/README.md"; git -C "$R" add -A
git -C "$R" -c user.email=t@e -c user.name=t commit -q -m c; m >/dev/null 2>&1
[[ $? -eq 1 ]] && [[ -d "$WT" ]] && git -C "$R" show-ref --quiet refs/heads/orca/s \
  && jq -e '.merged == false' "$SD/integration-result.json" >/dev/null 2>&1 \
  && ok "MG9 conflict で残す" || fail "MG9 conflict の扱い"; teardown

# MG10: **merge しても資源を消さない**（Stage 1 は片付けを自動化しない）。再実行も安全
setup; m >/dev/null 2>&1; m >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 ]] && in_main && [[ -d "$WT" ]] \
  && git -C "$R" show-ref --quiet refs/heads/orca/s \
  && ok "MG10 資源を消さず冪等" || fail "MG10 (rc=$rc)"; teardown

# MG11: receipt ledger に format 外の値があれば、succeeded の文字列があっても受理しない
setup; printf '[true,"worker_done|task_x|ctx_x|succeeded"]\n' > "$SD/received.json"; m >/dev/null 2>&1
[[ $? -eq 1 ]] && ! in_main && ok "MG11 receipt format を検証する" || fail "MG11"; teardown

# MG12: ★ **取り込む役を推測しない。**`// "design"` の既定を置くと、記録を書き損ねた
#       dispatch が黙って design のブランチを取り込む。取り込み先の取り違えは成果の
#       喪失につながるので、他の identity と同じく「無ければ止まる」。
setup; jq -c 'del(.integration_role)' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
node "$P/bin/orca-merge.ts" --status-dir "$SD" >/dev/null 2>&1
[[ $? -eq 1 ]] && ! in_main && ok "MG12 integration_role が無ければ止まる" || fail "MG12"; teardown

# MG13: integration_role が指す役のブランチと成果を見る（design 決め打ちではない）。
setup
git -C "$R" branch -q other-branch "orca/s"
jq -c '.integration_role = "other" | .roles.other = (.roles.design | .branch = "other-branch")' \
  "$SD/workers.json" > "$SD/w" && mv "$SD/w" "$SD/workers.json"
mkdir -p "$SD/roles/other"
echo '{"status":"done"}' > "$SD/roles/other/status.json"
printf 'other role result\n' > "$SD/roles/other/result.md"
node "$P/bin/orca-merge.ts" --status-dir "$SD" >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && "$(jq -r '.branch' "$SD/integration-result.json")" == other-branch ]] \
  && ok "MG13 integration_role の指す役を取り込む" || fail "MG13 (rc=$rc)"; teardown


# ── 無レビューの成果 ──────────────────────────────────────────────────────
# ★ **レビューを求めておいて verdict が 1 つも無い成果を黙って取り込まない。**
#   実測 2026-09-12: reviewer の verdict が未配送のまま捨てられ（3 Run 中 2 Run）、
#   無レビューの成果が succeeded のまま取り込み待ちになった。worker は差し戻さない
#   （spec 公認の離脱経路を塞ぐことになる）。人の承認を経るここで閉じる。
reviewed_setup() {
  setup
  upd=$(jq -c '.roles.design_review = {"terminal":"term_r","task":"task_x","dispatch":"ctx_r"}' \
          "$SD/workers.json"); printf '%s\n' "$upd" > "$SD/workers.json"
  mkdir -p "$SD/review"
}
# reviewer が verdict を **届けられた** 記録。findings がディスクに在ることとは別の事実である
delivered() { jq -nc '[{to:"design",subject:"review-verdict: round 1",message_id:"m1",at:1}]' \
                > "$SD/sent.json"; }

# MG14: reviewer が起きていて verdict が無ければ merge しない。理由と逃げ道を言う。
reviewed_setup; out=$(m 2>&1); rc=$?
[[ "$rc" -eq 1 ]] && ! in_main && [[ "$out" == *"no delivered verdict exists"* && "$out" == *"--allow-unreviewed"* ]] \
  && ok "MG14 無レビューは取り込まない" || fail "MG14 (rc=$rc out=$out)"; teardown

# MG15: verdict が在って届いていれば通常どおり取り込む。**正常な往復を止めない。**
reviewed_setup; printf 'looks fine\nVERDICT: approved\n' > "$SD/review/plan-round-1-findings.md"
delivered
m >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 ]] && in_main && ok "MG15 verdict が在れば取り込む" || fail "MG15 (rc=$rc)"; teardown

# MG16: **findings が在っても VERDICT 行が無ければ verdict ではない。**
reviewed_setup; printf 'I started reading and stopped\n' > "$SD/review/plan-round-1-findings.md"
m >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 ]] && ! in_main && ok "MG16 VERDICT 行の無い findings は verdict ではない" \
  || fail "MG16 (rc=$rc)"; teardown

# MG17: --allow-unreviewed を明示すれば取り込む。**既定では通らないことが要点である。**
reviewed_setup
node "$P/bin/orca-merge.ts" --status-dir "$SD" --allow-unreviewed >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 ]] && in_main && ok "MG17 明示の override は通る" || fail "MG17 (rc=$rc)"; teardown

# MG18: reviewer が起きていなければ何も足さない（review_mode=off の既定を汚さない）。
setup; mkdir -p "$SD/review"; m >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 ]] && in_main && ok "MG18 reviewer 不在なら従来どおり" || fail "MG18 (rc=$rc)"; teardown

# MG19: ★ **findings が在っても、届いていなければレビューではない。**実測 2026-09-12:
#       依頼側が先に決着したため reviewer の verdict が受け取られず、findings だけが
#       ディスクに残った。ここを findings の有無で見ていると、届かなかったレビューを
#       「済み」と数えて無レビューの成果を取り込む。
reviewed_setup; printf 'needs work\nVERDICT: needs_work\n' > "$SD/review/plan-round-1-findings.md"
out=$(m 2>&1); rc=$?
[[ "$rc" -eq 1 ]] && ! in_main && [[ "$out" == *"no delivered verdict exists"* ]] \
  && ok "MG19 未配送の findings はレビューと数えない" || fail "MG19 (rc=$rc out=$out)"; teardown

# MG20: 配送記録が他の役宛なら、この役のレビューではない。
reviewed_setup; printf 'ok\nVERDICT: approved\n' > "$SD/review/plan-round-1-findings.md"
jq -nc '[{to:"exec",subject:"review-verdict: round 1",message_id:"m1",at:1}]' > "$SD/sent.json"
m >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 ]] && ! in_main && ok "MG20 別の役への配送は数えない" || fail "MG20 (rc=$rc)"; teardown

# MG21: ★ **PR と記録された dispatch を merge しない。**両方やると、レビュー前に成果が入る
setup; jq -c '.integration = "pr"' "$SD/workers.json" > "$SD/w" && mv "$SD/w" "$SD/workers.json"
out=$(m 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'orca-pr.ts'* ]] && ! in_main && [[ ! -e "$SD/integration-result.json" ]] \
  && ok "MG21 PR の dispatch を merge しない" || fail "MG21 (rc=$rc out=$out)"; teardown

# MG22: merge と記録されていても、記録が無くても（旧版）今までどおり merge する
setup; jq -c '.integration = "merge"' "$SD/workers.json" > "$SD/w" && mv "$SD/w" "$SD/workers.json"
m >/dev/null 2>&1; x=$?; in_main; y=$?; teardown
setup; m >/dev/null 2>&1; u=$?; in_main; v=$?; teardown
[[ "$x" -eq 0 && "$y" -eq 0 && "$u" -eq 0 && "$v" -eq 0 ]] \
  && ok "MG22 merge の記録・記録無しは merge する" || fail "MG22 ($x/$y/$u/$v)"

# MG23-25: ★ **衝突を親が手で直して merge したら、orca-merge.ts をもう一度走らせて取り込みを記録する。**
#   3.10.13 の sample-app: 衝突で止まったタスクを手で merge したあとも integration-result.json は merged:false のままで、
#   orca-cleanup.ts plan が「the work is not merged yet」として worktree も record も offer しなかった。
#   記録したブランチが親ブランチの祖先なら、merge を打たずに merged:true を記録する
conflicted() { echo c >> "$R/README.md"; git -C "$R" add -A
  git -C "$R" -c user.email=t@e -c user.name=t commit -q -m c; m >/dev/null 2>&1; }
resolve() { git -C "$R" merge -q orca/s >/dev/null 2>&1; printf 'seed\nc\n%s\n' "$MARK" > "$R/README.md"
  git -C "$R" add -A; git -C "$R" -c user.email=t@e -c user.name=t commit -q -m resolved; }
setup; conflicted; rc1=$?; resolve; head1=$(git -C "$R" rev-parse HEAD)
out=$(m 2>&1); rc2=$?
[[ "$rc1" -eq 1 && "$rc2" -eq 0 && "$(git -C "$R" rev-parse HEAD)" == "$head1" && "$out" == *'already contains orca/s'* ]] \
  && jq -e '.merged == true and .branch == "orca/s" and .base == "main"' "$SD/integration-result.json" >/dev/null 2>&1 \
  && ok "MG23 手で解決した merge を記録する" || fail "MG23 (rc=$rc1/$rc2 out=$out)"; teardown

# MG24: 衝突の案内は、手で解決したあと同じコマンドで記録できることを言う
setup; out=$( { echo c >> "$R/README.md"; git -C "$R" add -A; git -C "$R" -c user.email=t@e -c user.name=t commit -q -m c; m; } 2>&1)
[[ "$out" == *'run this command again to record it'* ]] && ok "MG24 衝突の案内に記録の手順を出す" || fail "MG24 (out=$out)"; teardown

# MG25: 手で解決していない（ブランチが祖先でない）なら、今までどおり merge を試みて衝突で止まる
setup; conflicted; out=$(m 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'merge conflict'* ]] && jq -e '.merged == false' "$SD/integration-result.json" >/dev/null 2>&1 \
  && ok "MG25 未解決なら記録しない" || fail "MG25 (rc=$rc out=$out)"; teardown


psetup() {
  setup
  jq '.part_of="/tmp/whole"' "$SD/workers.json" > "$SD/w"; mv "$SD/w" "$SD/workers.json"
}
pmerge() { node "$P/bin/orca-merge.ts" --status-dir "$SD" "$@"; }
psetup; out=$(m 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" != *'left out'* ]] && in_main && ok "MG26 部分を取り込む" || fail "MG26 ($out)"
teardown

psetup; echo b > "$WT/b.txt"; git -C "$WT" add b.txt; git -C "$WT" -c user.email=t@e -c user.name=t commit -qm add
git -C "$R" -c user.email=t@e -c user.name=t merge -q -s ours --no-edit orca/s
out=$(m 2>&1); rc=$?
git -C "$R" checkout orca/s -- README.md b.txt
git -C "$R" -c user.email=t@e -c user.name=t commit -qm restore
out2=$(m 2>&1); rc2=$?
[[ "$rc" -eq 1 && "$out" == *'none of its changes are there'* && "$out" == *'--not-used'* && "$rc2" -eq 0 && "$out2" != *'left out'* ]] \
  && ok "MG27 ours を拒否し、戻したら記録" || fail "MG27 ($out / $out2)"
teardown

psetup; echo b > "$WT/b.txt"; git -C "$WT" add b.txt; git -C "$WT" -c user.email=t@e -c user.name=t commit -qm add
git -C "$R" -c user.email=t@e -c user.name=t merge -q -s ours --no-edit orca/s
git -C "$R" checkout orca/s -- README.md; git -C "$R" -c user.email=t@e -c user.name=t commit -qm restore
out=$(m 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" == *'left out of main: b.txt;'* ]] && ok "MG28 落ちたファイルを表示" || fail "MG28 ($out)"
teardown

psetup; before=$(git -C "$R" rev-parse HEAD); out=$(pmerge --not-used 'rebuilt by hand' 2>&1); rc=$?
[[ "$rc" -eq 0 && "$before" == "$(git -C "$R" rev-parse HEAD)" ]] \
  && jq -e '.merged==false and .not_used=="rebuilt by hand" and .branch=="orca/s" and .base=="main"' "$SD/integration-result.json" >/dev/null \
  && ok "MG30 使わない理由を記録" || fail "MG30 ($out)"
pmerge >/dev/null 2>&1
jq -e '.merged and (has("not_used")|not)' "$SD/integration-result.json" >/dev/null \
  && ok "MG31 使わない記録を後の merge で置き換える" || fail "MG31"
teardown

psetup; mkdir "$SD/review"
jq '.roles.design.terminal="term_new" | .roles.design_review={dispatch:"ctx_r"}' "$SD/workers.json" > "$SD/w"
mv "$SD/w" "$SD/workers.json"
printf 'VERDICT: approved\n' > "$SD/review/plan-round-1-findings.md"
echo '[{"from":"term_old","to":"design_review","subject":"review-plan: round 1"},
{"to":"design","subject":"review-verdict: round 1"},
{"from":"term_new","to":"design_review","subject":"review-plan: round 2"}]' > "$SD/sent.json"
out=$(m 2>&1); rc=$?
printf 'VERDICT: approved\n' > "$SD/review/plan-round-2-findings.md"
jq '. += [{"to":"design","subject":"review-verdict: round 2"}]' "$SD/sent.json" > "$SD/sent.tmp"; mv "$SD/sent.tmp" "$SD/sent.json"
out2=$(m 2>&1); rc2=$?
[[ "$rc" -eq 1 && "$out" == *'for the last review its current worker asked for'* && "$rc2" -eq 0 ]] \
  && ok "MG32 今の worker の最後の依頼の判定を確かめる" || fail "MG32 ($out / $out2)"
teardown

psetup; git -C "$R" merge -q --ff-only orca/s
git -C "$R" -c user.email=t@e -c user.name=t commit --allow-empty -qm after
out=$(m 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" != *'left out'* ]] && ok "MG29 fast-forward 済みの部分の成果を確認" || fail "MG29 ($out)"
teardown


setup; git -C "$R" -c user.email=t@e -c user.name=t merge -q -s ours --no-edit orca/s
out=$(m 2>&1); rc=$?
[[ "$rc" -eq 0 && "$out" != *'none of its changes'* ]] \
  && ok "MG27 通常のタスクは手動 merge の確認を保つ" || fail "MG27 ($out)"
teardown

setup; out=$(pmerge --not-used reason 2>&1); rc=$?
[[ "$rc" -eq 2 && "$out" == *'only for a part'* ]] && ok "MG30 部分以外の --not-used を拒否" || fail "MG30 ($out)"
teardown
psetup; pmerge >/dev/null 2>&1
out=$(pmerge --not-used reason 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'already merged'* ]] \
  && jq -e '.merged==true and (has("not_used")|not)' "$SD/integration-result.json" >/dev/null \
  && ok "MG30 merge 済みは使わない扱いに変えない" || fail "MG30 ($out)"
teardown

for mode in manual same reverted; do
  psetup
  case "$mode" in
    same) git -C "$R" checkout orca/s -- README.md;;
  esac
  git -C "$R" -c user.email=t@e -c user.name=t commit --allow-empty -qm on-main
  git -C "$R" -c user.email=t@e -c user.name=t merge -q --no-edit orca/s
  expected=0
  if [[ "$mode" == reverted ]]; then
    git -C "$R" -c user.email=t@e -c user.name=t revert --no-edit -m 1 HEAD >/dev/null
    expected=1
  fi
  out=$(m 2>&1); rc=$?
  [[ "$rc" -eq "$expected" ]] \
    && { [[ "$expected" -ne 0 ]] || [[ "$out" != *'left out'* ]]; } \
    && ok "MG29 $mode の手動取り込みを照合" || fail "MG29 $mode ($out)"
  teardown
done

for mode in split undelivered no_request no_terminal; do
  psetup; mkdir "$SD/review"
  jq --arg mode "$mode" '
    .roles.design.terminal="term_new" | .roles.design_review={dispatch:"ctx_r"} |
    if $mode=="split" then del(.part_of) | .split="on"
    elif $mode=="no_terminal" then del(.roles.design.terminal) else . end' "$SD/workers.json" > "$SD/w"
  mv "$SD/w" "$SD/workers.json"
  printf 'VERDICT: approved\n' > "$SD/review/plan-round-1-findings.md"
  printf 'VERDICT: approved\n' > "$SD/review/plan-round-2-findings.md"
  jq -cn --arg mode "$mode" '
    [{from:"term_old",to:"design_review",subject:"review-plan: round 1"},{to:"design",subject:"review-verdict: round 1"}] |
    if $mode=="no_request" then . else .+[{from:"term_new",to:"design_review",subject:"review-plan: round 2"}] end |
    if $mode=="no_terminal" then .+[{to:"design",subject:"review-verdict: round 2"}] else . end' > "$SD/sent.json"
  out=$(m 2>&1); rc=$?
  [[ "$rc" -eq 1 && "$out" == *'for the last review its current worker asked for'* ]] \
    && ok "MG32 $mode で過去のレビューを数えない" || fail "MG32 $mode ($out)"
  if [[ "$mode" == split ]]; then
    out=$(pmerge --allow-unreviewed 2>&1); rc=$?
    [[ "$rc" -eq 0 ]] && in_main && ok "MG32 明示した場合だけ未レビューでも取り込む" || fail "MG32 ($out)"
  fi
  teardown
done


psetup; pmerge --not-used reason >/dev/null 2>&1
echo local >> "$R/README.md"
git -C "$R" add README.md; git -C "$R" -c user.email=t@e -c user.name=t commit -qm local
out=$(m 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'merge conflict'* && -d "$WT" ]] \
  && jq -e '.merged==false and (has("not_used")|not) and (.reason|length>0)' "$SD/integration-result.json" >/dev/null \
  && ok "MG26・MG31 衝突では worktree を保ち、以前の不採用記録を更新" || fail "MG26・MG31 ($out)"
teardown

plan_merge_setup() {
  setup
  jq --arg integration "${1:-merge}" '.weight="design-only" | .integration_role="exec" |
    .roles.exec={agent:"codex"} | .integration=$integration' "$SD/workers.json" > "$SD/w"
  mv "$SD/w" "$SD/workers.json"
  printf '# Plan\n' > "$SD/plan.md"
}
unused_plan() { node "$P/bin/orca-merge.ts" --status-dir "$SD" --not-used 'too big'; }

for integration in merge pr; do
  plan_merge_setup "$integration"
  head_before=$(git -C "$R" rev-parse HEAD)
  out=$(unused_plan 2>&1); rc=$?
  [[ "$rc" -eq 0 && "$head_before" == "$(git -C "$R" rev-parse HEAD)" ]] &&
    jq -e '.merged==false and .not_used=="too big" and .branch=="orca/s" and .base=="main"' "$SD/integration-result.json" >/dev/null \
    && ok "MG33 設計だけを使わないと記録する $integration" || fail "MG33 $integration ($out)"
  teardown
done

for variant in open unreadable; do
  plan_merge_setup
  if [[ "$variant" == open ]]; then
    jq '.roles.design_review={task:"task_r",dispatch:"ctx_r"}' "$SD/workers.json" > "$SD/w"
    mv "$SD/w" "$SD/workers.json"
    why=design_review
  else echo broken > "$SD/received.json"; why='cannot read the dispatch state'; fi
  out=$(unused_plan 2>&1); rc=$?
  [[ "$rc" -eq 1 && "$out" == *"$why"* && ! -e "$SD/integration-result.json" ]] \
    && ok "MG34 計画段階が決着するまで不採用を記録しない $variant" || fail "MG34 $variant ($out)"
  teardown
done

plan_merge_setup; echo '{}' > "$SD/building.json"
out=$(unused_plan 2>&1); rc=$?
[[ "$rc" -eq 2 && "$out" == *'only for a part'* && ! -e "$SD/integration-result.json" ]] \
  && ok "MG35 実装開始後は計画の不採用を記録しない" || fail "MG35 ($out)"
teardown

plan_merge_setup
echo '{"merged":false,"not_used":"too big","branch":"orca/s","base":"main"}' > "$SD/integration-result.json"
echo '{}' > "$SD/building.json"
jq '.roles.exec=.roles.design | .roles.exec.task="task_e" | .roles.exec.dispatch="ctx_e"' "$SD/workers.json" > "$SD/w"
mv "$SD/w" "$SD/workers.json"
cp -R "$SD/roles/design" "$SD/roles/exec"
echo '["worker_done|task_x|ctx_x|succeeded","worker_done|task_e|ctx_e|succeeded"]' > "$SD/received.json"
out=$(m 2>&1); rc=$?
[[ "$rc" -eq 0 ]] && in_main && jq -e '.merged==true and (has("not_used")|not)' "$SD/integration-result.json" >/dev/null \
  && ok "MG36 実装を始めた後の merge は不採用記録を書き換える" || fail "MG36 ($out)"
teardown


source "$P/test/lib/parts-fixture.sh"
setup; divided_task "$SD"; divided_review "$SD" 2
first=$(m 2>&1); first_rc=$?
divided_review "$SD" 2 "$(git -C "$WT" rev-parse HEAD)"
same_round=$(node "$P/bin/review-state.ts" --status-dir "$SD" --role design)
git -C "$WT" -c user.email=t@e -c user.name=t commit --allow-empty -qm correction
stale=$(m 2>&1); stale_rc=$?
if [[ "$first_rc/$stale_rc" == 1/1 && "$same_round" == reviewed && "$first" == *'merged whole'* && "$stale" == *'merged whole'* ]] && ! in_main; then
  divided_review "$SD" 3 "$(git -C "$WT" rev-parse HEAD)"
  out=$(m 2>&1); rc=$?
  [[ "$rc" -eq 0 ]] && in_main && ok 'MG37 現在のコミットの全体レビューで取り込む' || fail "MG37 ($out)"
else fail "MG37 ($first / $stale)"; fi
teardown

setup; divided_task "$SD"; divided_review "$SD" 2 "$(git -C "$WT" rev-parse HEAD)"
git -C "$WT" -c user.email=t@e -c user.name=t commit --allow-empty -qm correction
out=$(node "$P/bin/orca-merge.ts" --status-dir "$SD" --allow-unreviewed 2>&1); rc=$?
[[ "$rc" -eq 0 ]] && in_main && ok 'MG37 明示した場合は古い判定でも取り込む' || fail "MG37 override ($out)"
teardown

for state in planned design_failed; do
  setup; divided_task "$SD"; full_part "$SD" api "$state"
  ap="$SD/.dispatch/api"
  out=$(node "$P/bin/orca-merge.ts" --status-dir "$ap" --not-used why 2>&1); rc=$?
  [[ "$rc" -eq 0 ]] && jq -e '.not_used=="why" and .merged==false' "$ap/integration-result.json" >/dev/null \
    && ok "MG38 $state を使わないと記録する" || fail "MG38 $state ($out)"
  teardown
done

echo "---"; echo "failures: $fails"; exit "$fails"
