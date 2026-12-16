#!/usr/bin/env bash
# worker がレビューの依頼と verdict を待つ口（scripts/await-mail.ts）。
# ★ 2026-12-08、unki-note の admin-referrals-2: design が round 2 の verdict を `check --peek --wait` で待つと、
#   未読のまま残った round 1 の verdict だけを返してすぐ戻った。`--peek` は既読にしないので以後もすぐ戻り、
#   前景の sleep を禁じられた Claude Code は「数秒置いて呼び直す」を守れず空回りした。
#   1 回の呼び出しの中で、合う件名が届くか窓が尽きるまで待ち切ること。
set -uo pipefail
P="$(cd "$(dirname "$0")/.." && pwd)"
A="$P/skills/orca-team-dispatch-task/scripts/await-mail.ts"
fails=0; ok() { echo "PASS: $1"; }; fail() { echo "FAIL: $1"; fails=$((fails+1)); }

setup() {
  ORCA_STUB_DIR=$(mktemp -d); export ORCA_STUB_DIR ORCA_BIN="$P/test/lib/orca-stub.sh"
  export ORCA_AWAIT_WINDOW_MS=600 ORCA_MAIL_POLL_MS=50
  cp "$P/test/lib/check-hook.sh" "$ORCA_STUB_DIR/orchestration_check.hook"
  msgs > "$ORCA_STUB_DIR/peek.json"
}
teardown() { rm -rf "$ORCA_STUB_DIR"; unset ORCA_STUB_DIR ORCA_BIN ORCA_AWAIT_WINDOW_MS ORCA_MAIL_POLL_MS; }
msgs() {   # 件名ごとに 1 通の check 応答（id は件名、本文は「<件名> body」）
  jq -nc '{ok:true,result:{count:($ARGS.positional|length),
           messages:[$ARGS.positional[]|{id:.,type:"status",subject:.,body:(. + " body")}]}}' --args "$@"
}
calls() { tr '\037' ' ' < "$ORCA_STUB_DIR/argv.log" 2>/dev/null; }
waited() { calls | grep -c -- '--wait'; }
verdict() { node "$A" --terminal term_w --subject "review-verdict: round $1" --subject 'review-skipped:'; }
now_ms() { node -e 'console.log(Date.now())'; }

# AM1: 使用法の誤りは 2 で、受信箱を読まない（selector を Orca に推測させない）
setup; bad=""
node "$A" --subject 'x:' >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [no-terminal]"
node "$A" --terminal term_w >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [no-subject]"
node "$A" --terminal term_w --subject >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [no-value]"
node "$A" --terminal term_w --subject 'x:' --bogus y >/dev/null 2>&1; [[ $? -eq 2 ]] || bad="$bad [unknown]"
[[ -s "$ORCA_STUB_DIR/argv.log" ]] && bad="$bad [called-orca]"
[[ -z "$bad" ]] && ok "AM1 使用法の誤りは 2 で読まない" || fail "AM1:$bad"; teardown

# AM2: ★ 前の round の verdict が未読で残っていても、今の round の verdict が届くまで 1 回の呼び出しで待つ。
#      未読がある間は --wait を打たない（すぐ返るだけ）
setup
msgs 'review-verdict: round 1' > "$ORCA_STUB_DIR/peek.json"
msgs 'review-verdict: round 1' 'review-verdict: round 2' > "$ORCA_STUB_DIR/late.json"; echo 4 > "$ORCA_STUB_DIR/late.after"
out=$(verdict 2 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$(head -1 <<<"$out")" == 'review-verdict: round 2' && "$(sed -n 2p <<<"$out")" == 'review-verdict: round 2 body' \
   && "$(waited)" -eq 0 && "$(cat "$ORCA_STUB_DIR/n")" -eq 5 ]] \
  && ok "AM2 古い round の verdict を飛ばして今の round まで待ち切る" \
  || fail "AM2 (rc=$rc out=$out waits=$(waited) n=$(cat "$ORCA_STUB_DIR/n"))"
teardown

# AM3: 古い未読しか来なければ、窓が尽きてから waiting。読み直しは間を置き、空回りしない
setup; export ORCA_AWAIT_WINDOW_MS=1000 ORCA_MAIL_POLL_MS=200
msgs 'review-verdict: round 1' > "$ORCA_STUB_DIR/peek.json"
t0=$(now_ms); out=$(verdict 2 2>/dev/null); rc=$?; elapsed=$(( $(now_ms) - t0 )); n=$(cat "$ORCA_STUB_DIR/n")
[[ "$rc" -eq 0 && "$out" == waiting && "$elapsed" -ge 1000 && "$n" -le 8 && "$(waited)" -eq 0 ]] \
  && ok "AM3 古い未読だけなら窓が尽きてから waiting" || fail "AM3 (rc=$rc out=$out elapsed=$elapsed n=$n)"
teardown

# AM4: 未読が無ければ --peek --wait でブロックし、--ack は決して付けない。待ちが運んだメッセージを拾う
setup; msgs 'review-skipped: reviewer stopped' > "$ORCA_STUB_DIR/wait.json"
out=$(verdict 1 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$(head -1 <<<"$out")" == 'review-skipped: reviewer stopped' ]] \
  && calls | grep -c -- '--terminal term_w --peek --wait --timeout-ms' >/dev/null \
  && ! calls | grep -c -- '--ack' >/dev/null \
  && ok "AM4 未読が無ければ --peek --wait で待つ（--ack 無し）" || fail "AM4 (rc=$rc out=$out)"
teardown

# AM5: 何も届かず待ちが空で返れば waiting（呼び直させる）
setup; out=$(verdict 1 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$out" == waiting ]] && ok "AM5 空の待ちは waiting" || fail "AM5 (rc=$rc out=$out)"; teardown

# AM6: reviewer の待ち。答えた round の依頼が未読で残っていても、次の round の依頼か abort-reviewer: を待つ。
#      round 1 は round 10 に合わない
setup
msgs 'review-plan: round 1' 'review-plan: round 10' > "$ORCA_STUB_DIR/peek.json"
msgs 'review-plan: round 1' 'review-plan: round 10' 'abort-reviewer: done' > "$ORCA_STUB_DIR/late.json"
echo 2 > "$ORCA_STUB_DIR/late.after"
out=$(node "$A" --terminal term_r --subject 'review-plan: round 2' --subject 'abort-reviewer:' 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$(head -1 <<<"$out")" == 'abort-reviewer: done' ]] \
  && ok "AM6 2 つ目の件名でも合い、round 1 は round 10 に合わない" || fail "AM6 (rc=$rc out=$out)"
teardown

# AM7: ★ `waiter_exists` は「壊れた」ではない。窓の中で間を置いて続け、1 で返さない
setup
printf '%s\n' '{"ok":false,"error":{"code":"waiter_exists","message":"a waiter is already active"}}' \
  > "$ORCA_STUB_DIR/wait.json"
msgs 'review-verdict: round 1' > "$ORCA_STUB_DIR/late.json"; echo 3 > "$ORCA_STUB_DIR/late.after"
out=$(ORCA_WAITER_RETRY_SECONDS=0 verdict 1 2>/dev/null); rc=$?
[[ "$rc" -eq 0 && "$(head -1 <<<"$out")" == 'review-verdict: round 1' ]] \
  && ok "AM7 waiter_exists は窓の中で再試行する" || fail "AM7 (rc=$rc out=$out)"
teardown

# AM8: 受信箱が読めないのは「まだ来ていない」とは違う。1 で返す
setup; rm -f "$ORCA_STUB_DIR/orchestration_check.hook"; echo 1 > "$ORCA_STUB_DIR/orchestration_check.rc"
verdict 1 >/dev/null 2>&1; rc=$?
[[ "$rc" -eq 1 ]] && ok "AM8 transport 障害は 1" || fail "AM8 (rc=$rc)"; teardown


# shellcheck source=test/lib/parts-fixture.sh
source "$P/test/lib/parts-fixture.sh"
setup; nested_orca; SD="$ORCA_STUB_DIR/task"; split_task "$SD" exec
split_await() { node "$A" --terminal "${1:-term_w}" --subject "review-verdict: round $2" --subject 'review-skipped:' --parts-of "$SD"; }
mail sibling status term_api_review dispatch:ctx_api 'review-verdict: round 1'
out=$(split_await term_w 1 2>/dev/null)
mail old status term_r run:run_n 'review-verdict: round 1'
sed -i.bak 's/"read":0/"read":1/' "$ORCA_STUB_DIR/inbox.jsonl"
got=$(split_await term_w 1 2>/dev/null)
[[ "$out" == waiting && "$got" == 'review-verdict: round 1' ]] && ok "AM9 まとめ役に来た既読の判定だけ読む" || fail "AM9 ($out/$got)"
out=$(split_await term_new 2 2>/dev/null)
mail new status term_r run:run_n 'review-verdict: round 2'
sed -i.bak 's/"read":0/"read":1/' "$ORCA_STUB_DIR/inbox.jsonl"
got=$(split_await term_new 2 2>/dev/null)
jq -c 'if .id=="new" then .sequence=1 else . end' "$ORCA_STUB_DIR/inbox.jsonl" > "$ORCA_STUB_DIR/inbox.tmp"
mv "$ORCA_STUB_DIR/inbox.tmp" "$ORCA_STUB_DIR/inbox.jsonl"
early=$(split_await term_new 2 2>/dev/null)
[[ "$out" == waiting && "$got" == 'review-verdict: round 2' && "$early" == "$got" ]] \
  && ok "AM10 判定の到着順に関係なく前の子の判定を飛ばす" || fail "AM10 ($out/$got/$early)"
rm "$SD/parts.json"; : > "$ORCA_STUB_DIR/calls.log"
mail early status term_r dispatch:ctx_x 'review-verdict: round 3'
sed -i.bak 's/"read":0/"read":1/' "$ORCA_STUB_DIR/inbox.jsonl"
out=$(split_await term_w 3 2>/dev/null)
[[ "$out" == 'review-verdict: round 3' ]] && grep -c -- 'inbox --terminal dispatch:ctx_x' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ! grep -c -- 'inbox --terminal run:' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "AM11 Run ができる前の既読を読む" || fail "AM11 ($out)"
mail skip status term_p dispatch:ctx_x 'review-skipped: round 4'
mail later status term_r dispatch:ctx_x 'review-verdict: round 4'
sed -i.bak 's/"read":0/"read":1/' "$ORCA_STUB_DIR/inbox.jsonl"
out=$(split_await term_w 4 2>/dev/null)
[[ "$out" == 'review-skipped: round 4' ]] && ok "AM12 先に届いた知らせを返す" || fail "AM12 ($out)"
teardown

setup; msgs 'review-plan: round 1' 'review-plan: round 3' 'review-plan: round 10' > "$ORCA_STUB_DIR/peek.json"
out=$(node "$A" --terminal term_r --subject 'review-plan: round 2' --subject 'abort-reviewer:' --or-later 2>/dev/null)
[[ "$(head -1 <<<"$out")" == 'review-plan: round 10' ]] && ok "AM13 新しい番号を待てる" || fail "AM13 ($out)"
teardown

for mode in earlier abort exact; do
  setup
  flags=(--or-later)
  expected=waiting
  case "$mode" in
    earlier) msgs 'review-plan: round 1' > "$ORCA_STUB_DIR/peek.json";;
    abort) msgs 'abort-reviewer: done' > "$ORCA_STUB_DIR/peek.json"; expected='abort-reviewer: done';;
    exact) msgs 'review-plan: round 3' > "$ORCA_STUB_DIR/peek.json"; flags=();;
  esac
  out=$(node "$A" --terminal term_r --subject 'review-plan: round 2' --subject 'abort-reviewer:' "${flags[@]+"${flags[@]}"}" 2>/dev/null); rc=$?
  [[ "$rc" -eq 0 && "$(head -1 <<<"$out")" == "$expected" ]] \
    && ok "AM13 $mode の応答を判定" || fail "AM13 $mode ($out)"
  teardown
done


setup; msgs 'review-skipped: round 1' 'review-verdict: round 1' > "$ORCA_STUB_DIR/peek.json"
out=$(node "$A" --terminal term_r --subject 'review-verdict: round 1' --subject 'review-skipped:' 2>/dev/null)
[[ "$(head -1 <<<"$out")" == 'review-skipped: round 1' ]] \
  && ! grep -c '^orchestration inbox' "$ORCA_STUB_DIR/calls.log" >/dev/null \
  && ok "AM11・AM12 従来の受信箱と到着順を保つ" || fail "AM11・AM12 ($out)"
teardown

echo "failures: $fails"; [[ "$fails" -eq 0 ]]
