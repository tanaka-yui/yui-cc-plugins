#!/usr/bin/env bash
# orca-stub.sh の `orchestration check` 用 hook。呼ばれるたびに応答を差し替える。
#   peek.json: --wait の無い呼び出しの応答 / wait.json: --wait 付きの応答（無ければ peek.json）
#   late.json と late.after: 呼び出しが late.after 回を超えたら、--wait の有無に関わらず late.json を返す
#   n: 呼び出しの回数
set -uo pipefail
n=$(( $(cat "$ORCA_STUB_DIR/n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$ORCA_STUB_DIR/n"
src=peek.json
for a in "$@"; do [[ "$a" == --wait && -f "$ORCA_STUB_DIR/wait.json" ]] && src=wait.json; done
[[ -f "$ORCA_STUB_DIR/late.json" && "$n" -gt "$(cat "$ORCA_STUB_DIR/late.after")" ]] && src=late.json
cp "$ORCA_STUB_DIR/$src" "$ORCA_STUB_DIR/orchestration_check"
