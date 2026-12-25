#!/usr/bin/env bash
# 設定層。**未設定はロール既定で埋める**ことと、**設定したのに黙って効かない状態を作らない**こと。
set -uo pipefail
P="$(cd "$(dirname "$0")/.." && pwd)"
S="$P/skills/orca-team-dispatch-task/scripts"
RESOLVE="$S/config-resolve.ts"; EDIT="$S/config-edit.ts"
fails=0; ok() { echo "PASS: $1"; }; fail() { echo "FAIL: $1"; fails=$((fails+1)); }

setup() {
  H=$(mktemp -d); PR=$(mktemp -d); mkdir -p "$PR/.dispatch"
  export ORCA_DISPATCH_CONFIG_HOME="$H"
  G="$H/config.json"; J="$PR/.dispatch/config.json"
}
teardown() { rm -rf "$H" "$PR"; unset ORCA_DISPATCH_CONFIG_HOME; }
res() { node "$RESOLVE" --project-root "$PR" "$@" 2>/dev/null | jq -c '.roles.design'; }
res_err() { node "$RESOLVE" --project-root "$PR" "$@" 2>&1 >/dev/null; }

# CF1: **設定ゼロは各ロールの既定 tuple で走る。**4 ロールすべてを起こして確かめる。
setup
out=$(node "$RESOLVE" --project-root "$PR" --review-mode on --phase-b on 2>/dev/null | jq -c '.roles')
[[ "$out" == '{"design":{"agent":"claude","model":"claude-opus-5-6[1m]","effort":"max"},"design_review":{"agent":"codex","model":"gpt-6.3-astra","effort":"xhigh"},"exec":{"agent":"codex","model":"gpt-6.2-sol","effort":"high","service_tier":"fast"},"exec_review":{"agent":"claude","model":"claude-opus-5-6[1m]","effort":"max"}}' ]] \
  && ok "CF1 設定ゼロで各ロールが既定 tuple になる" || fail "CF1 ($out)"
teardown

# CF1b: ★ **既定 agent 以外へ変えたロールには既定の model / effort を混ぜない。**
#       codex へ claude の model を渡すと worker-start まで気づけない。
setup
echo '{"roles":{"design":{"agent":"codex"}}}' > "$G"
[[ "$(res)" == '{"agent":"codex"}' ]] && ok "CF1b 別 agent には既定 model/effort を付けない" \
  || fail "CF1b ($(res))"
teardown

# CF2: 優先順位は override > project > global。
setup
echo '{"roles":{"design":{"agent":"claude","model":"opus[1m]","effort":"low"}}}' > "$G"
[[ "$(res)" == '{"agent":"claude","model":"opus[1m]","effort":"low"}' ]] || fail "CF2 global"
echo '{"roles":{"design":{"model":"sonnet","effort":"high"}}}' > "$J"
[[ "$(res)" == '{"agent":"claude","model":"sonnet","effort":"high"}' ]] || fail "CF2 project"
[[ "$(res --set design.effort=max)" == '{"agent":"claude","model":"sonnet","effort":"max"}' ]] \
  || fail "CF2 override"
ok "CF2 override > project > global"
teardown

# CF3: **合成はフィールド単位。**project が model だけ持つとき agent は global から来る。
setup
echo '{"roles":{"design":{"agent":"codex","model":"gpt-6-astra","effort":"minimal"}}}' > "$G"
echo '{"roles":{"design":{"effort":"high"}}}' > "$J"
[[ "$(res)" == '{"agent":"codex","model":"gpt-6-astra","effort":"high"}' ]] \
  && ok "CF3 フィールド単位で層を合成" || fail "CF3 ($(res))"
teardown

# CF4: ★ **agent と食い違う model は使わない。**フィールド単位の合成は codex + sonnet を
#      作れてしまう。Orca は起動まで気づかず、失敗は worker-start まで遅れる。
setup
echo '{"roles":{"design":{"agent":"codex","model":"gpt-6-astra"}}}' > "$G"
echo '{"roles":{"design":{"model":"sonnet"}}}' > "$J"
out=$(res); err=$(res_err)
[[ "$out" == '{"agent":"codex","model":"gpt-6-astra"}' && "$err" == *"ignoring claude model 'sonnet'"* ]] \
  && ok "CF4 agent と食い違う model を落とし理由を言う" || fail "CF4 ($out / $err)"
teardown

# CF5: ★ Orca は `--effort requires --model`。model 無しの effort は**渡せない**ので落とす。
#      黙って落とすと「設定したのに効かない」になるため、必ず理由を出す。
#      既定 agent なら既定 model が埋まるので、agent を変えたロールで確かめる。
setup
echo '{"roles":{"design":{"agent":"codex","effort":"high"}}}' > "$G"
out=$(res); err=$(res_err)
[[ "$out" == '{"agent":"codex"}' && "$err" == *'Orca requires --model with --effort'* ]] \
  && ok "CF5 model 無しの effort を理由付きで落とす" || fail "CF5 ($out / $err)"
teardown

# CF6: effort の許容値は agent ごとに違う。claude の max / codex の minimal は互いに無効。
#      無効な値は次の層へ落ちる（claude の design なら既定の max、codex の design なら未設定）。
setup
echo '{"roles":{"design":{"agent":"claude","model":"sonnet","effort":"minimal"}}}' > "$G"
[[ "$(res)" == '{"agent":"claude","model":"sonnet","effort":"max"}' && "$(res_err)" == *'ignoring invalid effort'* ]] \
  || fail "CF6 claude が minimal を受けた"
echo '{"roles":{"design":{"agent":"codex","model":"gpt-6-astra","effort":"max"}}}' > "$G"
[[ "$(res)" == '{"agent":"codex","model":"gpt-6-astra"}' ]] || fail "CF6 codex が max を受けた"
echo '{"roles":{"design":{"agent":"claude","model":"sonnet","effort":"low"}}}' > "$G"
[[ "$(res)" == '{"agent":"claude","model":"sonnet","effort":"low"}' ]] || fail "CF6 claude の low を落とした"
ok "CF6 effort の許容値は agent ごと"
teardown

# CF7: 利用者は "xHigh" と書きうる。小文字へ正規化して保存・解決する。
setup
echo '{"roles":{"design":{"agent":"claude","model":"sonnet","effort":"XHigh"}}}' > "$G"
[[ "$(res)" == '{"agent":"claude","model":"sonnet","effort":"xhigh"}' ]] \
  && ok "CF7 effort を小文字へ正規化" || fail "CF7 ($(res))"
teardown

# CF8: 型違いは「その層に無い」ではなく「その層が無効」。警告して次の層へ落とす。
setup
echo '{"roles":{"design":{"agent":123,"model":["x"]}}}' > "$G"
out=$(res); err=$(res_err)
[[ "$out" == '{"agent":"claude","model":"claude-opus-5-6[1m]","effort":"max"}' && "$err" == *'ignoring non-string agent'* ]] \
  && ok "CF8 型違いを警告して落とす" || fail "CF8 ($out / $err)"
teardown

# CF9: ★ **壊れた設定を「無い」と読まない。**握り潰すと、書いたはずの model が黙って
#      効かないまま dispatch が走る。
setup
echo '{not json' > "$G"
node "$RESOLVE" --project-root "$PR" >/dev/null 2>&1
[[ $? -eq 1 ]] && ok "CF9 壊れた設定は exit 1" || fail "CF9"
teardown

# CF10: ★ **agent の allowlist を閉じない。**Orca が agent を増やしたとき、ここを直すまで
#       設定できない状態にしない。未知でも通し、検証できないことは言う。
setup
echo '{"roles":{"design":{"agent":"cursor","model":"composer-1","effort":"whatever"}}}' > "$G"
out=$(res); err=$(res_err)
[[ "$out" == '{"agent":"cursor","model":"composer-1","effort":"whatever"}' \
   && "$err" == *"is not one this version knows"* \
   && "$err" == *'cannot validate effort for unknown agent'* ]] \
  && ok "CF10 未知 agent を通し、検証できない旨を言う" || fail "CF10 ($out / $err)"
teardown

# --- config-edit.ts ---

# CF11: 1 コールの複数 --set が 1 度の mv で入る。新規作成もできる。
setup
node "$EDIT" --config "$G" --set roles.design.agent=codex --set roles.design.model=gpt-6-astra \
  --set roles.design.effort=XHIGH >/dev/null 2>&1
[[ "$(jq -c .roles.design "$G")" == '{"agent":"codex","model":"gpt-6-astra","effort":"xhigh"}' ]] \
  && ok "CF11 新規作成と複数 --set" || fail "CF11 ($(cat "$G"))"
teardown

# CF12: ★ **未知の第三者キーを保持する。**設定を編集しただけで他機能の設定が消えてはならない。
setup
echo '{"shell_ready_ms":1500,"loop":{"task_timeout_min":90}}' > "$G"
node "$EDIT" --config "$G" --set roles.design.model=sonnet >/dev/null 2>&1
[[ "$(jq -c '{a:.shell_ready_ms,b:.loop.task_timeout_min,m:.roles.design.model}' "$G")" \
   == '{"a":1500,"b":90,"m":"sonnet"}' ]] \
  && ok "CF12 第三者キーを保持" || fail "CF12 ($(cat "$G"))"
teardown

# CF13: ★ **不正値は 1 つでも書かない。**部分適用すると、agent だけ変わって effort が
#       前のまま残るような組が生まれる。既存ファイルは byte で変わらないこと。
setup
echo '{"roles":{"design":{"agent":"claude","model":"sonnet","effort":"high"}}}' > "$G"
before=$(cat "$G")
node "$EDIT" --config "$G" --set roles.design.model=opus --set roles.design.effort=minimal >/dev/null 2>&1
rc=$?
[[ "$rc" -eq 2 && "$(cat "$G")" == "$before" ]] \
  && ok "CF13 不正値のバッチは 1 つも書かない" || fail "CF13 (rc=$rc)"
node "$EDIT" --config "$G" --set roles.bogus.agent=claude >/dev/null 2>&1
[[ $? -eq 2 && "$(cat "$G")" == "$before" ]] || fail "CF13 未知ロール"
node "$EDIT" --config "$G" --set 'roles.design.model=a"b' >/dev/null 2>&1
[[ $? -eq 2 && "$(cat "$G")" == "$before" ]] || fail "CF13 シェルメタ文字"
teardown

# CF13b: agent 未設定の effort は**そのロールの既定 agent** で検証する。exec の既定は codex。
setup
node "$EDIT" --config "$G" --set roles.exec.effort=minimal >/dev/null 2>&1
[[ $? -eq 0 && "$(jq -r .roles.exec.effort "$G")" == minimal ]] \
  && ok "CF13b ロール既定 agent で effort を検証" || fail "CF13b ($(cat "$G" 2>/dev/null))"
teardown

# CF14: unset は指定したキーだけを消す。
setup
echo '{"keep":1,"roles":{"design":{"agent":"codex","model":"gpt-6-astra","effort":"high"}}}' > "$G"
node "$EDIT" --config "$G" --unset roles.design.effort --unset roles.design.model >/dev/null 2>&1
[[ "$(jq -c '{k:.keep,d:.roles.design}' "$G")" == '{"k":1,"d":{"agent":"codex"}}' ]] \
  && ok "CF14 unset は指定キーだけ消す" || fail "CF14 ($(cat "$G"))"
teardown

# CF15: --get は未設定なら空、--show は不在なら {}。存在しないことをエラーにしない。
setup
[[ -z "$(node "$EDIT" --config "$G" --get roles.design.model 2>/dev/null)" ]] || fail "CF15 未設定の --get"
[[ "$(node "$EDIT" --config "$G" --show 2>/dev/null)" == '{}' ]] || fail "CF15 不在の --show"
node "$EDIT" --config "$G" --set roles.design.model=sonnet >/dev/null 2>&1
[[ "$(node "$EDIT" --config "$G" --get roles.design.model 2>/dev/null)" == sonnet ]] \
  && ok "CF15 --get / --show" || fail "CF15 --get"
teardown

# CF16: ★ effort の検証に要る agent は、同一バッチ → 既存 config → 既定 の順で決まる。
#       cmux 版はここで `--engine` を呼び出し側に要求していたが、agent が engine そのもの
#       である以上、呼び出し側に渡させる理由が無い。
setup
echo '{"roles":{"design":{"agent":"codex"}}}' > "$G"
node "$EDIT" --config "$G" --set roles.design.effort=minimal >/dev/null 2>&1
[[ $? -eq 0 ]] || fail "CF16 既存 config の agent を見なかった"
node "$EDIT" --config "$G" --set roles.design.agent=claude --set roles.design.effort=minimal >/dev/null 2>&1
[[ $? -eq 2 ]] && ok "CF16 agent は同一バッチ → 既存 config → 既定 の順で決まる" || fail "CF16 同一バッチ"
teardown

# CF17: ★ **「ファイルが在る」と「設定されている」を混同しない。**第三者キーしか無い
#       config.json を「設定済み」と読むと、S0 の問いかけが永久に出なくなる。
setup
[[ "$(node "$RESOLVE" --project-root "$PR" 2>/dev/null | jq -r .configured)" == false ]] \
  || fail "CF17 設定ゼロ"
echo '{"shell_ready_ms":1500}' > "$G"
[[ "$(node "$RESOLVE" --project-root "$PR" 2>/dev/null | jq -r .configured)" == false ]] \
  || fail "CF17 第三者キーだけ"
echo '{"roles":{}}' > "$G"
[[ "$(node "$RESOLVE" --project-root "$PR" 2>/dev/null | jq -r .configured)" == false ]] \
  || fail "CF17 空の roles"
echo '{"roles":{"design":{"model":"sonnet"}}}' > "$G"
[[ "$(node "$RESOLVE" --project-root "$PR" 2>/dev/null | jq -r .configured)" == true ]] \
  || fail "CF17 global に roles"
rm -f "$G"; echo '{"roles":{"design":{"model":"sonnet"}}}' > "$J"
[[ "$(node "$RESOLVE" --project-root "$PR" 2>/dev/null | jq -r .configured)" == true ]] \
  && ok "CF17 configured は roles の有無で決まる" || fail "CF17 project に roles"
teardown

# --- review_mode (Stage B) ---
rm_() { node "$RESOLVE" --project-root "$PR" "$@" 2>/dev/null | jq -r '.review_mode'; }
roles_() { node "$RESOLVE" --project-root "$PR" "$@" 2>/dev/null | jq -r '.roles | keys | join(",")'; }

# CF18: ★ **既定は off。**Stage A の利用者に頼んでいないロールを勝手に起こさない。
#       CF1 / ST31 と同じ「未設定の挙動を変えない」原則である。
setup
[[ "$(rm_)" == off && "$(roles_)" == design ]] \
  && ok "CF18 review_mode の既定は off でロールは design だけ" || fail "CF18 ($(rm_) / $(roles_))"
teardown

# CF19: on なら design と design_review の 2 ロールになる。
setup
echo '{"review_mode":"on"}' > "$G"
[[ "$(rm_)" == on && "$(roles_)" == "design,design_review" ]] \
  && ok "CF19 on で design_review が増える" || fail "CF19 ($(rm_) / $(roles_))"
teardown

# CF20: on / off 以外は警告して次の層へ落とす。型違いも同じ。
setup
echo '{"review_mode":"maybe"}' > "$G"
err=$(node "$RESOLVE" --project-root "$PR" 2>&1 >/dev/null)
[[ "$(rm_)" == off && "$err" == *"ignoring invalid review_mode 'maybe'"* ]] || fail "CF20 不正値"
echo '{"review_mode":true}' > "$G"
err=$(node "$RESOLVE" --project-root "$PR" 2>&1 >/dev/null)
[[ "$(rm_)" == off && "$err" == *'ignoring non-string review_mode'* ]] || fail "CF20 型違い"
echo '{"review_mode":"maybe"}' > "$G"; echo '{"review_mode":"on"}' > "$J"
[[ "$(rm_)" == on ]] && ok "CF20 不正な review_mode を警告して落とす" || fail "CF20 層またぎ"
teardown

# CF21: ★ **使っていないロールの設定を dispatch に見せない。**off のとき
#       design_review の tuple は解決結果に出さない（設定自体は残る）。
setup
echo '{"review_mode":"off","roles":{"design_review":{"agent":"codex","model":"gpt-6-astra"}}}' > "$G"
[[ "$(roles_)" == design ]] || fail "CF21 off なのに出た"
[[ "$(node "$EDIT" --config "$G" --get roles.design_review.agent 2>/dev/null)" == codex ]] \
  && ok "CF21 off でも設定は残るが解決結果には出ない" || fail "CF21 設定が消えた"
teardown

# CF22: ★ **off の間も design_review を設定できる。**できないと on にする前に準備ができない。
#       「この版が知っているロール」と「今動くロール」を分けた理由がこれである。
setup
node "$EDIT" --config "$G" --set roles.design_review.agent=codex \
  --set roles.design_review.model=gpt-6-astra --set roles.design_review.effort=xhigh >/dev/null 2>&1
rc=$?
[[ "$rc" -eq 0 && "$(jq -c .roles.design_review "$G")" == '{"agent":"codex","model":"gpt-6-astra","effort":"xhigh"}' ]] \
  && ok "CF22 off でも design_review を設定できる" || fail "CF22 (rc=$rc)"
teardown

# CF23: config-edit が review_mode を扱う。--unset roles は review_mode を消さない。
setup
node "$EDIT" --config "$G" --set review_mode=on --set roles.design.model=sonnet >/dev/null 2>&1
[[ "$(jq -r .review_mode "$G")" == on ]] || fail "CF23 set"
[[ "$(node "$EDIT" --config "$G" --get review_mode 2>/dev/null)" == on ]] || fail "CF23 get"
node "$EDIT" --config "$G" --set review_mode=maybe >/dev/null 2>&1
[[ $? -eq 2 && "$(jq -r .review_mode "$G")" == on ]] || fail "CF23 不正値を書いた"
node "$EDIT" --config "$G" --unset roles >/dev/null 2>&1
[[ "$(jq -r '.review_mode, (.roles|type)' "$G" | tr '\n' ' ')" == "on null " ]] \
  && ok "CF23 review_mode の set/get と --unset roles の独立" || fail "CF23 ($(cat "$G"))"
teardown

# CF24: review_mode だけを設定した利用者にも S0 を二度と尋ねない。
setup
echo '{"review_mode":"on"}' > "$G"
[[ "$(node "$RESOLVE" --project-root "$PR" 2>/dev/null | jq -r .configured)" == true ]] \
  && ok "CF24 review_mode だけでも configured" || fail "CF24"
teardown

# CF25: --review-mode は 1 回きりの上書きで、両方の層より強い。
setup
echo '{"review_mode":"on"}' > "$G"
[[ "$(roles_ --review-mode off)" == design ]] \
  && ok "CF25 --review-mode の 1 回きり上書き" || fail "CF25 ($(roles_ --review-mode off))"
teardown

# --- phase_b と integration_role (F-a) ---
pb_() { node "$RESOLVE" --project-root "$PR" "$@" 2>/dev/null | jq -r '.phase_b'; }
ir_() { node "$RESOLVE" --project-root "$PR" "$@" 2>/dev/null | jq -r '.integration_role'; }

# CF26: ★ **既定は off。**設定していない利用者の dispatch を 1 ミリも変えない
#       （CF1 / CF18 / ST31 と同じ原則）。
setup
[[ "$(pb_)" == off && "$(roles_)" == design && "$(ir_)" == design ]] \
  && ok "CF26 phase_b の既定は off で取り込む役は design" || fail "CF26 ($(pb_)/$(roles_)/$(ir_))"
teardown

# CF27: ★ on で exec が増え、**取り込む役が exec になる**。merge も PR もこの値を読む。
setup
echo '{"phase_b":"on"}' > "$G"
[[ "$(roles_)" == "design,exec" && "$(ir_)" == exec ]] \
  && ok "CF27 on で exec が増え取り込む役が exec に" || fail "CF27 ($(roles_)/$(ir_))"
teardown

# CF28: on / off 以外は警告して次の層へ落とす。
setup
echo '{"phase_b":"sometimes"}' > "$G"
err=$(node "$RESOLVE" --project-root "$PR" 2>&1 >/dev/null)
[[ "$(pb_)" == off && "$err" == *"ignoring invalid phase_b 'sometimes'"* ]] || fail "CF28 不正値"
echo '{"phase_b":1}' > "$G"
err=$(node "$RESOLVE" --project-root "$PR" 2>&1 >/dev/null)
[[ "$(pb_)" == off && "$err" == *'ignoring non-string phase_b'* ]] \
  && ok "CF28 不正な phase_b を警告して落とす" || fail "CF28 型違い"
teardown

# CF29: ★ off の間も exec の tuple を設定できる（on にする前に準備できる）。CF22 と同型。
setup
node "$EDIT" --config "$G" --set roles.exec.agent=codex --set roles.exec.model=gpt-6-astra \
  >/dev/null 2>&1
[[ $? -eq 0 && "$(jq -r '.roles.exec.agent' "$G")" == codex ]] \
  && [[ "$(roles_)" == design ]] \
  && ok "CF29 off でも exec を設定でき、解決結果には出ない" || fail "CF29"
teardown

# CF30: ★ **両方 on のときだけ 4 役。**`exec_review` は phase_b が on でないと起こさない
#       — レビューする実装役が居ない。
setup
echo '{"review_mode":"on","phase_b":"on"}' > "$G"
[[ "$(roles_)" == "design,design_review,exec,exec_review" && "$(ir_)" == exec ]] \
  && ok "CF30 両方 on で 4 役" || fail "CF30 ($(roles_))"
teardown

# CF37: review_mode=on / phase_b=off では exec_review を起こさない。
setup
echo '{"review_mode":"on","phase_b":"off"}' > "$G"
[[ "$(roles_)" == "design,design_review" ]] \
  && ok "CF37 phase_b=off なら exec_review は起きない" || fail "CF37 ($(roles_))"
teardown

# CF38: review_mode=off / phase_b=on でも exec_review は起きない。
setup
echo '{"review_mode":"off","phase_b":"on"}' > "$G"
[[ "$(roles_)" == "design,exec" ]] \
  && ok "CF38 review_mode=off なら exec_review は起きない" || fail "CF38 ($(roles_))"
teardown

# CF31: --phase-b の 1 回きり上書きは両方の層より強い。
setup
echo '{"phase_b":"on"}' > "$G"
[[ "$(pb_ --phase-b off)" == off && "$(ir_ --phase-b off)" == design ]] \
  && ok "CF31 --phase-b の 1 回きり上書き" || fail "CF31"
teardown

# CF32: phase_b だけを設定した利用者にも S0 を二度と尋ねない。
setup
echo '{"phase_b":"on"}' > "$G"
[[ "$(node "$RESOLVE" --project-root "$PR" 2>/dev/null | jq -r .configured)" == true ]] \
  && ok "CF32 phase_b だけでも configured" || fail "CF32"
teardown

# CF33: config-edit が phase_b を扱い、--unset roles では消えない。
setup
node "$EDIT" --config "$G" --set phase_b=on --set roles.design.model=sonnet >/dev/null 2>&1
[[ "$(node "$EDIT" --config "$G" --get phase_b 2>/dev/null)" == on ]] || fail "CF33 get"
node "$EDIT" --config "$G" --set phase_b=maybe >/dev/null 2>&1
[[ $? -eq 2 && "$(jq -r '.phase_b' "$G")" == on ]] || fail "CF33 不正値を書いた"
node "$EDIT" --config "$G" --unset roles >/dev/null 2>&1
[[ "$(jq -r '.phase_b' "$G")" == on ]] \
  && ok "CF33 phase_b の set/get と --unset roles の独立" || fail "CF33"
teardown

# --- setup hook (F-h) ---
su_() { node "$RESOLVE" --project-root "$PR" "$@" 2>/dev/null | jq -r '.setup'; }

# CF34: 既定は skip（現行の挙動）。
setup
[[ "$(su_)" == skip ]] && ok "CF34 setup の既定は skip" || fail "CF34"
teardown

# CF35: run を選べる。1 回きりの上書きも効く。
setup
echo '{"setup":"run"}' > "$G"
[[ "$(su_)" == run && "$(su_ --setup skip)" == skip ]] \
  && ok "CF35 setup=run と 1 回きりの上書き" || fail "CF35"
teardown

# CF36: skip / run 以外は警告して落とす。
setup
echo '{"setup":"maybe"}' > "$G"
err=$(node "$RESOLVE" --project-root "$PR" 2>&1 >/dev/null)
[[ "$(su_)" == skip && "$err" == *"ignoring invalid setup 'maybe'"* ]] \
  && ok "CF36 不正な setup を警告して落とす" || fail "CF36"
teardown

# --- design_mode (取りかかり方の選択) ---
dm_() { node "$RESOLVE" --project-root "$PR" "$@" 2>/dev/null | jq -r '.design_mode'; }

# CF39: 既定は direct（現行 = 指示を足さない）。
setup
[[ "$(dm_)" == direct ]] && ok "CF39 design_mode の既定は direct" || fail "CF39 ($(dm_))"
teardown

# CF40: plan / brainstorm を選べる。1 回きりの上書きも効く。
setup
echo '{"design_mode":"brainstorm"}' > "$G"
[[ "$(dm_)" == brainstorm && "$(dm_ --design-mode plan)" == plan ]] \
  && ok "CF40 design_mode の選択と 1 回きりの上書き" || fail "CF40"
teardown

# CF41: 3 値以外は警告して落とす。
setup
echo '{"design_mode":"vibes"}' > "$G"
err=$(node "$RESOLVE" --project-root "$PR" 2>&1 >/dev/null)
[[ "$(dm_)" == direct && "$err" == *"ignoring invalid design_mode 'vibes'"* ]] \
  && ok "CF41 不正な design_mode を警告して落とす" || fail "CF41"
teardown

# CF42: zsh から呼んでも同じ結果になる（設計 3-5。呼び出し側のシェルに依存しない）
if command -v zsh >/dev/null 2>&1; then
  setup; echo '{"review_mode":"on","roles":{"design":{"model":"sonnet"}}}' > "$G"
  b=$(bash -c 'node "$1" --project-root "$2" --set design.effort=high' bash "$RESOLVE" "$PR" 2>&1); brc=$?
  z=$(zsh -c 'node "$1" --project-root "$2" --set design.effort=high' zsh "$RESOLVE" "$PR" 2>&1); zrc=$?
  [[ "$brc" -eq 0 && "$zrc" -eq 0 && -n "$b" && "$b" == "$z" ]] \
    && ok "CF42 zsh から呼んでも同じ結果" || fail "CF42 ($brc/$zrc)"
  teardown
else
  echo "SKIP: CF42 zsh が無い"
fi
# CF43: --project-root を省けば、いまの git の toplevel を project root にする。SKILL.md の S0 / S1 / Step 1b は
#       `RR=$(git rev-parse --show-toplevel)` を block に書かない。サブディレクトリから呼んでも toplevel
setup; git -C "$PR" init -q; mkdir -p "$PR/sub"
echo '{"roles":{"design":{"model":"sonnet"}}}' > "$J"
top=$(git -C "$PR" rev-parse --show-toplevel)
a=$(cd "$PR" && node "$RESOLVE" 2>/dev/null | jq -r '.roles.design.model, .project_config' | tr '\n' ' ')
b=$(cd "$PR/sub" && node "$RESOLVE" 2>/dev/null | jq -r '.roles.design.model, .project_config' | tr '\n' ' ')
[[ "$a" == "sonnet $top/.dispatch/config.json " && "$b" == "$a" ]] \
  && ok "CF43 --project-root を省けば git の toplevel" || fail "CF43 ($a / $b)"
teardown

# CF44: git の外で --project-root を省いたら exit 2（何も解決しない）
setup
out=$(cd "$H" && node "$RESOLVE" 2>&1); rc=$?
[[ "$rc" -eq 2 && "$out" == *'not in a git repo'* ]] && ok "CF44 git の外では 2" || fail "CF44 (rc=$rc)"
teardown

# CF45: config-edit の --layer は、S1 / S4 / R の block が jq で取り出していた層のファイルを自分で決める。
#       project 層の .dispatch が無ければ書くときに作る（S4 の `mkdir -p` を block に書かない）
setup; git -C "$PR" init -q; rm -rf "$PR/.dispatch"
node "$EDIT" --layer global --set roles.design.model=sonnet >/dev/null 2>&1 || fail "CF45 global set"
(cd "$PR" && node "$EDIT" --layer project --set review_mode=on >/dev/null 2>&1) || fail "CF45 project set"
node "$EDIT" --layer project --project-root "$PR" --set phase_b=on >/dev/null 2>&1 || fail "CF45 project-root"
g=$(node "$EDIT" --layer global --get roles.design.model 2>/dev/null)
p=$(cd "$PR" && node "$EDIT" --layer project --show 2>/dev/null | jq -c .)
(cd "$PR" && node "$EDIT" --layer project --unset review_mode >/dev/null 2>&1)
[[ "$g" == sonnet && "$(jq -r .roles.design.model "$G")" == sonnet \
   && "$p" == '{"review_mode":"on","phase_b":"on"}' && "$(jq -c . "$J")" == '{"phase_b":"on"}' ]] \
  && ok "CF45 --layer global / project" || fail "CF45 ($g / $p / $(cat "$J" 2>/dev/null))"
teardown

# CF46: --config と --layer はどちらか 1 つ。不正な層・どちらも無い・git の外の project 層は使用法の誤り（2）
setup; bad=""
node "$EDIT" --config "$G" --layer global --show >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [both]"
node "$EDIT" --layer bogus --show >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [bogus]"
node "$EDIT" --show >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [neither]"
node "$EDIT" --config "$G" --project-root "$PR" --show >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [root-with-config]"
out=$(cd "$H" && node "$EDIT" --layer project --show 2>&1); rc=$?
[[ "$rc" -eq 2 && "$out" == *'not in a git repo'* ]] || bad="$bad [project-outside-git:$rc]"
[[ -z "$bad" ]] && ok "CF46 --config と --layer の使用法" || fail "CF46:$bad"
teardown

# CF47: zsh から S0 / S1 の block と同じ形で呼んでも同じ結果になる（設計 3-5）
if command -v zsh >/dev/null 2>&1; then
  setup; git -C "$PR" init -q; echo '{"review_mode":"on"}' > "$G"
  b=$(cd "$PR" && bash -c 'node "$1"; node "$2" --layer global --show' bash "$RESOLVE" "$EDIT" 2>&1); brc=$?
  z=$(cd "$PR" && zsh -c 'node "$1"; node "$2" --layer global --show' zsh "$RESOLVE" "$EDIT" 2>&1); zrc=$?
  [[ "$brc" -eq 0 && "$zrc" -eq 0 && -n "$b" && "$b" == "$z" ]] \
    && ok "CF47 zsh から呼んでも同じ結果" || fail "CF47 ($brc/$zrc)"
  teardown
else
  echo "SKIP: CF47 zsh が無い"
fi

# CF48: ★ **--reset は無いファイルを作らない**（SKILL.md の R）。unset だけの呼び出しは、ファイルが無ければ
#       何も書かずに 0 で終わる。ディレクトリも作らない。set があれば今までどおり作る
T48=$(mktemp -d)
node "$EDIT" --config "$T48/sub/config.json" --unset roles >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && ! -e "$T48/sub" ]] \
  && ok "CF48 unset だけなら無いファイルを作らない" || fail "CF48 (rc=$rc)"
node "$EDIT" --config "$T48/sub/config.json" --set review_mode=on >/dev/null 2>&1
[[ "$(jq -r .review_mode "$T48/sub/config.json" 2>/dev/null)" == on ]] \
  && ok "CF48b set は無いファイルを作る" || fail "CF48b"
rm -rf "$T48"

# --- ask_via (brainstorm の質問先) ---
av_() { node "$RESOLVE" --project-root "$PR" "$@" 2>/dev/null | jq -r '.ask_via'; }

# CF49: 既定は terminal（brainstorm の worker は自分の端末で尋ねる。文書が意図していた挙動）
setup
[[ "$(av_)" == terminal ]] && ok "CF49 ask_via の既定は terminal" || fail "CF49 ($(av_))"
teardown

# CF50: parent を選べる。1 回きりの上書きは両方の層より強い
setup
echo '{"ask_via":"parent"}' > "$G"
[[ "$(av_)" == parent && "$(av_ --ask-via terminal)" == terminal ]] \
  && ok "CF50 ask_via の選択と 1 回きりの上書き" || fail "CF50"
teardown

# CF51: 2 値以外は警告して落とす。不正な上書きは使用法の誤り
setup
echo '{"ask_via":"slack"}' > "$G"
err=$(node "$RESOLVE" --project-root "$PR" 2>&1 >/dev/null)
node "$RESOLVE" --project-root "$PR" --ask-via slack >/dev/null 2>&1; rc=$?
[[ "$(av_)" == terminal && "$err" == *"ignoring invalid ask_via 'slack'"* && "$rc" -eq 2 ]] \
  && ok "CF51 不正な ask_via を落とす" || fail "CF51 (rc=$rc err=$err)"
teardown

# CF52: config-edit が ask_via を書き、ask_via だけの利用者にも S0 を二度と尋ねない
setup
node "$EDIT" --config "$G" --set ask_via=parent >/dev/null 2>&1
[[ "$(jq -r '.ask_via' "$G")" == parent \
   && "$(node "$RESOLVE" --project-root "$PR" 2>/dev/null | jq -r '.configured')" == true ]] \
  && ok "CF52 config-edit が ask_via を扱う" || fail "CF52"
teardown

# CF53: cleanup は end / pr_created / pr_merged。config-edit で書け、config-resolve が解決する。何も無ければ end、1 回きりの上書きが勝つ
setup
cl_() { node "$RESOLVE" --project-root "$PR" "$@" 2>/dev/null | jq -r '.cleanup'; }
a=$(cl_)
node "$EDIT" --layer global --set cleanup=pr_merged >/dev/null 2>&1
b=$(cl_); c=$(cl_ --cleanup pr_created)
[[ "$a" == end && "$b" == pr_merged && "$c" == pr_created && "$(jq -r '.cleanup' "$G")" == pr_merged ]] \
  && ok "CF53 cleanup を書けて、解決できる" || fail "CF53 (a=$a b=$b c=$c)"
teardown

# CF54: 3 値以外は書かない（ファイルは変わらない）。不正な 1 回きりの上書きも使用法の誤り
setup
echo '{"cleanup":"pr_created"}' > "$G"; before=$(cat "$G")
err=$(node "$EDIT" --layer global --set cleanup=later 2>&1 >/dev/null); rc=$?
rerr=$(node "$RESOLVE" --project-root "$PR" --cleanup later 2>&1 >/dev/null); rrc=$?
[[ "$rc" -eq 2 && "$err" == *'invalid value for cleanup: later'* && "$rrc" -eq 2 && "$rerr" == *'invalid --cleanup: later'* \
   && "$(cat "$G")" == "$before" ]] && ok "CF54 不正な cleanup を拒む" || fail "CF54 (rc=$rc rrc=$rrc err=$err rerr=$rerr)"
teardown

# CF55: close_on_merge は off / on。既定は off（merge しても閉じず、Testing のまま人の動作確認を待つ）。
#       config-edit で書け、1 回きりの上書きが勝つ。2 値以外は拒む
setup
cm_() { node "$RESOLVE" --project-root "$PR" "$@" 2>/dev/null | jq -r '.close_on_merge'; }
a=$(cm_)
node "$EDIT" --layer global --set close_on_merge=on >/dev/null 2>&1
b=$(cm_); c=$(cm_ --close-on-merge off)
node "$RESOLVE" --project-root "$PR" --close-on-merge later >/dev/null 2>&1; rrc=$?
[[ "$a" == off && "$b" == on && "$c" == off && "$(jq -r '.close_on_merge' "$G")" == on && "$rrc" -eq 2 ]] \
  && ok "CF55 close_on_merge を書けて、解決できる" || fail "CF55 (a=$a b=$b c=$c rrc=$rrc)"
teardown

# CF62: light_mode と remote_integration。既定は今までの動き（once / pr）で、書いた値と 1 回きりの値が順に勝つ
setup
new_() { node "$RESOLVE" --project-root "$PR" "$@" 2>/dev/null | jq -r '.light_mode+"/"+.remote_integration+"/"+.integration'; }
a=$(new_); node "$EDIT" --layer global --set light_mode=rounds --set remote_integration=merge >/dev/null 2>&1
b=$(new_); c=$(new_ --light-mode once --remote-integration pr); bad=0
for flag in --light-mode --remote-integration; do node "$RESOLVE" --project-root "$PR" "$flag" later >/dev/null 2>&1; [[ $? -eq 2 ]] || bad=1; done
[[ "$a" == once/pr/merge && "$b" == rounds/merge/merge && "$c" == once/pr/merge && "$bad" == 0 ]] \
  && ok "CF62 light_mode と remote_integration" || fail "CF62 ($a / $b / $c / $bad)"
teardown

light_config() { node "$RESOLVE" --project-root "$PR" "$@"; }

setup
empty=$(light_config)
node "$EDIT" --layer global --set roles.light.agent=claude --set roles.light.model=sonnet --set roles.light.effort=high
out=$(light_config)
DEFAULT_LIGHT='.light == {agent:"claude",model:"claude-opus-5-6[1m]",effort:"high"}'
jq -e "$DEFAULT_LIGHT" <<<"$empty" >/dev/null &&
  jq -e '.light == {agent:"claude",model:"sonnet",effort:"high"} and (.roles|keys)==["design"]
    and (keys_unsorted|last)=="light" and .configured==false' <<<"$out" >/dev/null \
  && ok "CF56 simple 用の組は、未設定なら Opus で、設定すればその値" || fail "CF56 ($out)"
echo '{"roles":{"light":{"effort":"low"}}}' > "$J"
project=$(light_config)
override=$(light_config --set light.agent=codex --set light.model=gpt-6.2-sol)
agent=$(light_config --set light.agent=codex 2>"$H/err")
jq -e '.light == {agent:"claude",model:"sonnet",effort:"low"}' <<<"$project" >/dev/null &&
  jq -e '.light == {agent:"codex",model:"gpt-6.2-sol",effort:"low",service_tier:"fast"}' <<<"$override" >/dev/null &&
  jq -e '.light == {agent:"codex"}' <<<"$agent" >/dev/null &&
  grep -c 'ignoring claude model' "$H/err" >/dev/null && grep -c 'effort is dropped' "$H/err" >/dev/null \
  && ok "CF57 軽い用の組は層ごとの値を同じ順序で解決する" || fail "CF57 ($project / $override / $agent)"
teardown

setup
echo '{"roles":{"light":{"model":"sonnet"}}}' > "$J"
out=$(light_config 2>"$H/err")
err=$(node "$EDIT" --layer global --set roles.light.effort=minimal 2>&1); rc=$?
jq -e '.light == {agent:"claude",model:"sonnet",effort:"high"}' <<<"$out" >/dev/null &&
  [[ ! -s "$H/err" && "$rc" -eq 2 && "$err" == *'invalid value for roles.light.effort'* && ! -e "$G" ]] \
  && ok "CF58 agent の無い simple 用の組は、既定の agent で補って検証する" || fail "CF58 ($out / $err)"
teardown

setup
removed=true
for key in roles.light roles; do
  node "$EDIT" --layer global --set roles.light.agent=codex &&
    node "$EDIT" --layer global --unset "$key" &&
    light_config | jq -e "$DEFAULT_LIGHT" >/dev/null || removed=false
done
[[ "$removed" == true ]] && ok "CF59 simple 用の組を消すと既定に戻る" || fail "CF59"
teardown

# CF63: agent と食い違う model は、解決で捨てられるので保存しない。知らない綴りと、同じ呼び出しでの agent の変更は通す
setup; bad=""
err=$(node "$EDIT" --layer global --set roles.design.model=gpt-6.3-astra 2>&1); [[ $? -eq 2 && "$err" == *'is a codex model, but roles.design uses claude'* && ! -e "$G" ]] || bad="$bad [default $err]"
node "$EDIT" --layer global --set roles.design.model=gpt-6.3-astra --set roles.design.agent=codex 2>/dev/null || bad="$bad [batch]"
node "$EDIT" --layer project --project-root "$PR" --set roles.design.model=sonnet 2>/dev/null && bad="$bad [global-agent]"
node "$EDIT" --layer global --set roles.design.model=my-model 2>/dev/null || bad="$bad [unknown]"
[[ -z "$bad" ]] && ok "CF63 agent と食い違う model を保存しない" || fail "CF63:$bad"
teardown

# CF60: 速度は推論とは別。model を最後に指定でき、上の層が違うモデルなら引き継がない。
setup
exec_config() { node "$RESOLVE" --project-root "$PR" --phase-b on "$@" | jq -c '.roles.exec'; }
node "$EDIT" --layer global --set roles.exec.service_tier=UltraFast --set roles.exec.effort=xhigh --set roles.exec.model=gpt-6.2-sol &&
  exec_config | jq -e '.effort=="xhigh" and .service_tier=="ultrafast"' >/dev/null &&
  node "$EDIT" --layer project --project-root "$PR" --set roles.exec.service_tier=fast &&
  exec_config | jq -e '.effort=="xhigh" and .service_tier=="fast"' >/dev/null &&
  exec_config --set exec.effort=UltraFast | jq -e '.effort=="xhigh" and .service_tier=="ultrafast"' >/dev/null &&
  exec_config --set exec.model=gpt-6.3-astra | jq -e '.effort=="xhigh" and (has("service_tier")|not)' >/dev/null &&
  node "$EDIT" --layer global --set roles.exec.effort=fast &&
  jq -e '.roles.exec | .effort=="xhigh" and .service_tier=="fast"' "$G" >/dev/null &&
  ok "CF60 Sol の速度は effort と独立" || fail "CF60"
before=$(cat "$G")
for setting in roles.exec.service_tier=ultrafast roles.exec.effort=ultrafast; do
  node "$EDIT" --layer global --set "$setting" --set roles.exec.model=gpt-6.3-astra >/dev/null 2>&1
  [[ $? -eq 2 && "$(cat "$G")" == "$before" ]] || fail "CF61 $setting"
done
node "$EDIT" --layer global --set roles.exec.service_tier=slow >/dev/null 2>&1
[[ $? -eq 2 && "$(cat "$G")" == "$before" ]] && ok "CF61 無効な速度を書き込まない" || fail "CF61"
teardown

echo "failures: $fails"; [[ "$fails" -eq 0 ]]
