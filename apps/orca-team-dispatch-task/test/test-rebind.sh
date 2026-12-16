#!/usr/bin/env bash
# 親端末が入れ替わった dispatch の引き継ぎ（bin/orca-rebind.ts）。**生きている親から奪わないこと**と、
# **この端末のほかの Run の束縛を外さないこと**が全部である。
set -uo pipefail
P="$(cd "$(dirname "$0")/.." && pwd)"
R="$P/bin/orca-rebind.ts"
fails=0; ok() { echo "PASS: $1"; }; fail() { echo "FAIL: $1"; fails=$((fails+1)); }

setup() {
  ORCA_STUB_DIR=$(mktemp -d); export ORCA_STUB_DIR ORCA_BIN="$P/test/lib/orca-stub.sh"
  : > "$ORCA_STUB_DIR/calls.log"; : > "$ORCA_STUB_DIR/argv.log"
  SD=$(mktemp -d); SD2=$(mktemp -d)
  for d in "$SD" "$SD2"; do
    printf '{"run_id":"run_x","parent_handle":"term_old","repo_root":"/tmp"}\n' > "$d/run.json"
    echo '{"roles":{"design":{"task":"task_x","dispatch":"ctx_1"}}}' > "$d/workers.json"
  done
  coordinator term_old; closed; runs '[]'
  echo '{"ok":true,"result":{"run":{"id":"run_x","coordinator_handle":"term_new","consumer_generation":2}}}' \
    > "$ORCA_STUB_DIR/orchestration_run-use"
}
teardown() { rm -rf "$ORCA_STUB_DIR" "$SD" "$SD2"; unset ORCA_BIN ORCA_STUB_DIR; }
coordinator() { jq -nc --arg h "$1" '{ok:true,result:{run:{id:"run_x",coordinator_handle:$h}}}' > "$ORCA_STUB_DIR/orchestration_run-show"; }
# 2026-12-13 の実機: 閉じた端末の handle への terminal show は rc=1 と error.code terminal_handle_stale
closed() { echo '{"ok":false,"error":{"code":"terminal_handle_stale","message":"terminal_handle_stale"}}' > "$ORCA_STUB_DIR/terminal_show"; echo 1 > "$ORCA_STUB_DIR/terminal_show.rc"; }
open_() { jq -nc --argjson c "$1" '{ok:true,result:{terminal:{handle:"term_old",connected:$c}}}' > "$ORCA_STUB_DIR/terminal_show"; rm -f "$ORCA_STUB_DIR/terminal_show.rc"; }
runs() { jq -nc --argjson r "$1" '{ok:true,result:{runs:$r,nextCursor:null}}' > "$ORCA_STUB_DIR/orchestration_run-list"; }
reb() { ORCA_TERMINAL_HANDLE=term_new node "$R" "$@"; }
parent() { jq -r '.parent_handle' "$1/run.json"; }
used() { grep -c '^orchestration run-use' "$ORCA_STUB_DIR/calls.log"; }

# RB1: ★ **記録の端末が閉じていれば、Run をこの端末へ引き継ぎ、渡した status dir を全部書き換える。**ほかの欄は残す
setup
out=$(reb --status-dir "$SD" --status-dir "$SD2" 2>/dev/null); rc=$?
use=$(grep '^orchestration run-use' "$ORCA_STUB_DIR/calls.log" | head -1)
[[ "$rc" -eq 0 && "$use" == *'--id run_x'* && "$use" == *'--from term_new'* ]] \
  && [[ "$(parent "$SD")" == term_new && "$(parent "$SD2")" == term_new && "$(jq -r '.run_id + .repo_root' "$SD/run.json")" == 'run_x/tmp' ]] \
  && [[ "$out" == *'parent_handle=term_new'* && "$out" == *'run_id=run_x'* ]] \
  && ok "RB1 閉じた親から引き継いで記録する" || fail "RB1 (rc=$rc use=$use out=$out)"
teardown

# RB2: ★ **生きている親からは奪わない。**そこで走っている待機が fence されて止まる
setup; open_ true
out=$(reb --status-dir "$SD" 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'is open'* && "$(used)" -eq 0 && "$(parent "$SD")" == term_old ]] \
  && ok "RB2 開いている親からは奪わない" || fail "RB2 (rc=$rc out=$out)"
teardown

# RB3: 端末が閉じたと確かめられなければ奪わない（推測しない）
setup; echo '{"ok":false,"error":{"code":"runtime_unavailable","message":"x"}}' > "$ORCA_STUB_DIR/terminal_show"
out=$(reb --status-dir "$SD" 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'cannot confirm'* && "$(used)" -eq 0 && "$(parent "$SD")" == term_old ]] \
  && ok "RB3 閉じたと確かめられなければ奪わない" || fail "RB3 (rc=$rc out=$out)"
teardown

# RB4: connected でない端末は閉じている（lib/auto-coordinator.ts と同じ読み方）
setup; open_ false
reb --status-dir "$SD" >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && "$(used)" -eq 1 && "$(parent "$SD")" == term_new ]] \
  && ok "RB4 connected でない親からは引き継ぐ" || fail "RB4 (rc=$rc)"
teardown

# RB5: ★ **この端末が別の Run を coordinate していれば引き継がない。**run-use はその束縛を外す
setup; runs '[{"id":"run_x","coordinator_handle":"term_old"},{"id":"run_other","coordinator_handle":"term_new"},{"id":"run_else","coordinator_handle":"term_z"}]'
out=$(reb --status-dir "$SD" 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'run_other'* && "$out" != *'run_else'* && "$(used)" -eq 0 && "$(parent "$SD")" == term_old ]] \
  && ok "RB5 別の Run を持つ端末では引き継がない" || fail "RB5 (rc=$rc out=$out)"
teardown

# RB6: Run の一覧が読めなければ引き継がない。2 ページ目も読む
setup; echo '{"ok":false,"error":{"code":"x"}}' > "$ORCA_STUB_DIR/orchestration_run-list"
reb --status-dir "$SD" >/dev/null 2>&1; a=$?; n=$(used)
cat > "$ORCA_STUB_DIR/orchestration_run-list.hook" <<'HOOK'
#!/usr/bin/env bash
if [[ "$*" == *'--cursor c2'* ]]; then echo '{"ok":true,"result":{"runs":[{"id":"run_old","coordinator_handle":"term_new"}],"nextCursor":null}}'
else echo '{"ok":true,"result":{"runs":[],"nextCursor":"c2"}}'; fi > "$ORCA_STUB_DIR/orchestration_run-list"
HOOK
chmod +x "$ORCA_STUB_DIR/orchestration_run-list.hook"
out=$(reb --status-dir "$SD" 2>&1); b=$?
[[ "$a" -eq 1 && "$n" -eq 0 && "$b" -eq 1 && "$out" == *'run_old'* && "$(used)" -eq 0 ]] \
  && ok "RB6 一覧が読めなければ引き継がず、続きのページも読む" || fail "RB6 ($a/$n/$b out=$out)"
teardown

# RB7: Orca が引き継ぎを断ったら、記録を書き換えない
setup; echo '{"ok":false,"error":{"code":"consumer_fenced","message":"x"}}' > "$ORCA_STUB_DIR/orchestration_run-use"
out=$(reb --status-dir "$SD" 2>&1); rc=$?
[[ "$rc" -eq 1 && "$out" == *'nothing was recorded'* && "$(parent "$SD")" == term_old ]] \
  && ok "RB7 run-use が通らなければ記録しない" || fail "RB7 (rc=$rc out=$out)"
teardown

# RB8: --dry-run は言うだけ
setup
out=$(reb --status-dir "$SD" --dry-run 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$out" == *'take Run run_x over from term_old to term_new'* && "$(used)" -eq 0 && "$(parent "$SD")" == term_old ]] \
  && ok "RB8 --dry-run は何も変えない" || fail "RB8 (rc=$rc out=$out)"
teardown

# RB9: ★ **Orca が既にこの端末を coordinator と言うなら、記録だけを書き直す**（run-use のあとで書けなかったとき、
#      同じ Run の status dir をあとから渡したとき）。端末も一覧も見ず、run-use も打たない
setup; coordinator term_new; open_ true
reb --status-dir "$SD" >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 0 && "$(used)" -eq 0 && "$(parent "$SD")" == term_new && "$(parent "$SD2")" == term_old ]] \
  && ! grep -qE 'terminal show|run-list' "$ORCA_STUB_DIR/calls.log" \
  && ok "RB9 coordinator が既にこの端末なら記録だけ直す" || fail "RB9 (rc=$rc)"
out=$(reb --status-dir "$SD" 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$out" == *'nothing to do'* ]] && ok "RB9b 引き継ぎ済みなら何もしない" || fail "RB9b (rc=$rc out=$out)"
teardown

# RB10: 端末の外・別々の Run・部分の status dir では何もしない
setup
a=$(env -u ORCA_TERMINAL_HANDLE node "$R" --status-dir "$SD" 2>&1); ra=$?
printf '{"run_id":"run_y","parent_handle":"term_old"}\n' > "$SD2/run.json"
reb --status-dir "$SD" --status-dir "$SD2" >/dev/null 2>&1; rb=$?
printf '{"run_id":"run_x","parent_handle":"term_old"}\n' > "$SD2/run.json"
echo '{"part_of":"/tmp/task","roles":{}}' > "$SD2/workers.json"
c=$(reb --status-dir "$SD2" 2>&1); rc_=$?
reb >/dev/null 2>&1; rd=$?
[[ "$ra" -eq 1 && "$a" == *'ORCA_TERMINAL_HANDLE is not set'* && "$rb" -eq 2 && "$rc_" -eq 1 && "$c" == *'part of a split task'* && "$rd" -eq 2 ]] \
  && [[ "$(used)" -eq 0 && "$(parent "$SD")" == term_old ]] \
  && ok "RB10 端末の外・別の Run・部分では何もしない" || fail "RB10 ($ra/$rb/$rc_/$rd a=$a c=$c)"
teardown

echo "failures: $fails"; [[ "$fails" -eq 0 ]]
