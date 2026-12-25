#!/usr/bin/env bash
# 文書が実行可能な正本であり、**ユーザー向けの文の owner が 1 つ**であることを検査する。
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"; P="$ROOT/apps/orca-team-dispatch-task"
S="$P/skills/orca-team-dispatch-task/SKILL.md"; G="$P/skills/orca-team-dispatch-task/references/guide-ja.md"
fails=0; ok() { echo "PASS: $1"; }; fail() { echo "FAIL: $1"; fails=$((fails+1)); }
[[ -f "$S" && -f "$G" ]] && ok "SK1 SKILL.md と guide-ja.md" || { fail "SK1"; echo "failures: 1"; exit 1; }
grep -q '^## Output Language$' "$S" \
  && grep -q 'All user-facing questions, option labels, tables, and progress reports MUST be' "$S" \
  && ok "SK2 Output Language" || fail "SK2"

# SK3: 参照する bin/*.sh と bin/*.ts が実在する
miss=""; while IFS= read -r r; do [[ -f "$P/$r" ]] || miss="$miss $r"; done \
  < <(grep -oE 'bin/[A-Za-z0-9._-]+\.(sh|ts)' "$S" | sort -u)
[[ -z "$miss" ]] && ok "SK3 参照先が実在" || fail "SK3 実在しない参照:$miss"

# SK4: **まだ実装していないものを宣言しない**
#      spec の follow-up を実装し終えたので、残る禁止語は `journal` だけである。
#      **`journal` は残す** — spec 10-2 の裁定どおり exactly-once の journal は作らない
#      (`completion.json` は crash 回復のためだけの記録である)。**この語が SKILL.md に
#      現れたら、撤回した設計へ戻ろうとしている合図である。**
bad=""; for w in journal; do
  grep -q -- "$w" "$S" && bad="$bad [$w]"; done
[[ -z "$bad" ]] && ok "SK4 未実装を宣言しない" || fail "SK4 未実装の宣言:$bad"

# SK5: **bare orca を書かない** (O1)。文書の中でも
if grep -nE '(^|[^_A-Za-z/$])orca (orchestration|terminal|worktree) ' "$S" "$G" >/dev/null 2>&1; then
  fail "SK5 bare orca を書いている ($(grep -nE '(^|[^_A-Za-z/$])orca (orchestration|terminal|worktree) ' "$S" "$G" | head -2))"
else ok "SK5 常に \$ORCA_BIN 経由"; fi

# SK6: **placeholder を見せない。**片付けの値は orca-cleanup.ts が state から埋め、selector の id: も
#      そちらが付ける（test-cleanup.sh の CL3 が argv を固定する）。文書には release を実行する行も、
#      raw な worktree id も置かない
bad=""
grep -q '<the worker terminal>' "$S" && bad="$bad [placeholder]"
grep -q '"$ORCA_BIN" orchestration worker-release' "$S" && bad="$bad [release-executed]"
grep -qE 'worktree rm --worktree \$WT( |$)' "$S" && bad="$bad [raw-id]"
[[ -z "$bad" ]] && ok "SK6 片付けの値は文書に置かない" || fail "SK6:$bad"
# SK6b: request は固定 heredoc へ入れず、次の tool call へ実パスを渡す。
bad=""
grep -q "file-write tool.*\$REQ" "$S" || bad="$bad [file-write-request]"
grep -q "shell heredoc" "$S" || bad="$bad [request-collision-explained]"
step1=$(mktemp)
awk '/^## Step 1: Write the request down$/ { section=1; next }
     section && /^```bash$/ { block=1; next }
     block && /^```$/ { exit }
     block { print }' "$S" | sed 's/^SLUG=.*/SLUG=test/' > "$step1"
handoff=$(bash "$step1" 2>/dev/null); req_path="${handoff#request_file=}"
[[ "$handoff" == request_file=* && -n "$req_path" && -f "$req_path" ]] \
  || bad="$bad [printed-request-handoff]"
grep -q '<<' "$step1" && bad="$bad [request-heredoc]"
rm -f "$step1" "$req_path"
[[ -z "$bad" ]] && ok "SK6b REQ を安全に実パスで引き継ぐ" || fail "SK6b:$bad"

# SK6n: ★ **Issue モードの block も、前の block の変数が無ければ fail closed する。**
#        `$SCRIPTS` が空のまま素通しすると `/issue-fetch.ts` を黙って叩き、何も起きて
#        いないのに成功したように見える。cleanup の SK6c と同じ不変条件である。
bad=""
issec=$(mktemp)
awk '/^## Issue mode$/{s=1} s&&/^## Step 1:/{exit} s' "$S" > "$issec"
nth_block() { awk -v n="$1" '/^```bash$/{b++; if(b==n){f=1; next}} f&&/^```$/{exit} f{print}' "$issec"; }
probe=$(mktemp -d)
# ★ **I0 以外のすべての block を検査する。**block を足したときに検査から漏れないよう、
#    数え上げは節そのものから取る（数を書き写すと必ずずれる）。
nblocks=$(grep -c '^```bash$' "$issec")
[[ "$nblocks" -ge 5 ]] || bad="$bad [issue-blocks-shrank:$nblocks]"
for ((n = 2; n <= nblocks; n++)); do
  blk="$probe/i$n.sh"; nth_block "$n" > "$blk"
  # block が無ければ検査対象も無い（節を減らしたときに黙って緩まないよう明示する）
  [[ -s "$blk" ]] || { bad="$bad [I$n-missing]"; continue; }
  # ★ **前段の変数を使う block だけが対象。**何も引き継がない block（その場で値を
  #   決めるだけのもの）には守るべきものが無い。使っているのに守っていないものを捕まえる。
  grep -qE '\$\{?(SCRIPTS|STATE|PLUGIN|NUM|SLUG|REQ)\b' "$blk" || continue
  out=$(env -u SCRIPTS -u STATE -u NUM -u SLUG -u REQ -u PLUGIN bash "$blk" 2>&1); rc=$?
  # ★ **「非 0 で終わった」では足りない。**変数が空のまま絶対パスを組み立てて
  #   `/bin/orca-issue.ts` を叩き、たまたま存在しなくて落ちるのも非 0 である。
  #   **ガード自身が発火したこと**（`: "${VAR:?...}"` の message）を要求する。
  if [[ "$rc" -eq 0 || "$out" != *'run the'* ]]; then
    bad="$bad [I$n-not-fail-closed]"
  fi
done
rm -rf "$probe" "$issec"
[[ -z "$bad" ]] && ok "SK6n Issue モードの block が fail closed" || fail "SK6n:$bad"

# SK7: 片付けの安全条件（release の state 分類 / merged / clean / --force）
miss=""
for n in 'release_pending' 'release_unknown' 'retained' 'already_released' \
         'merged' 'dirty' '--force' 'worktreeId'; do
  grep -qi -- "$n" "$S" || miss="$miss [$n]"; done
[[ -z "$miss" ]] && ok "SK7 安全条件" || fail "SK7 欠落:$miss"

# SK8: **運用規則の ID 集合が SKILL.md と guide-ja.md で一致する。**
#      件数比較だと中身を入れ替えても通るので、安定 ID を突き合わせる
ids_s=$(grep -oE '\[C[0-9]+\]' "$S" | sort -u | tr '\n' ' ')
ids_g=$(grep -oE '\[C[0-9]+\]' "$G" | sort -u | tr '\n' ' ')
[[ -n "$ids_s" && "$ids_s" == "$ids_g" ]] && ok "SK8 規則 ID が一致 ($ids_s)" \
  || fail "SK8 規則 ID が不一致 (S=[$ids_s] G=[$ids_g])"

# SK8b: **提示する CLI サブコマンドの集合も一致する**（訳が要約に化けるのを防ぐ）
cli_s=$(grep -oE '(orchestration [a-z-]+|terminal (show|close)|worktree rm)' "$S" | sort -u | tr '\n' ' ')
cli_g=$(grep -oE '(orchestration [a-z-]+|terminal (show|close)|worktree rm)' "$G" | sort -u | tr '\n' ' ')
[[ -n "$cli_s" && "$cli_s" == "$cli_g" ]] && ok "SK8b CLI 集合が一致" \
  || fail "SK8b CLI 集合が不一致 (S=[$cli_s] G=[$cli_g])"

# SK8c: 制限の件数も一致する
ns=$(awk '/^## Known limitations$/,/^## State on disk$/' "$S" | grep -c '^| .* | .* |$')
ng=$(awk '/^## 既知の制限$/,/^## ディスク上の状態$/' "$G" | grep -c '^| .* | .* |$')
[[ "$ns" -eq "$ng" && "$ns" -ge 6 ]] && ok "SK8c 制限が $ns 件で一致" || fail "SK8c 件数 (S=$ns G=$ng)"

# SK8d: 訳は正本の操作手順を省略しない。すべての bash block を順序どおり完全に写す。
#         本文は翻訳してよいが、実行するコマンドを別物にしてはいけない。
extract_bash_blocks() {
  awk '/^```bash$/ { in_block=1; next }
       in_block && /^```$/ { printf "\\034"; in_block=0; next }
       in_block { print }' "$1"
}
blocks_s=$(mktemp); blocks_g=$(mktemp)
extract_bash_blocks "$S" >"$blocks_s"; extract_bash_blocks "$G" >"$blocks_g"
if cmp -s "$blocks_s" "$blocks_g"; then
  ok "SK8d bash block が完全一致"
else
  fail "SK8d guide-ja.md が操作 block を省略または変更している"
fi
rm -f "$blocks_s" "$blocks_g"

# SK8e: 訳は順序付きの見出し・表構造を正本と共有し、訳だけの運用節を持たない。
# 見出しは翻訳の差を canonical name に写してから順序まで比較する。未知の見出しは
# unknown として残るため、改名・置換・追加を同じ構造と取り違えない。
normalise_headings() {
  local mode="$1" file="$2" line
  while IFS= read -r line; do
    case "$mode:$line" in
      skill:'# Orca Team Dispatch'|guide:'# Orca Team Dispatch') echo 'h1:orca-team-dispatch' ;;
      skill:'## Output Language'|guide:'## 出力言語') echo 'h2:output-language' ;;
      skill:'## Configuration'|guide:'## 設定') echo 'h2:configuration' ;;
      skill:'## Auto mode'|guide:'## Auto モード') echo 'h2:auto-mode' ;;
      skill:'## Issue mode'|guide:'## Issue モード') echo 'h2:issue-mode' ;;
      skill:'## Step 1: Write the request down'|guide:'## Step 1: 依頼を書き出す') echo 'h2:step-1' ;;
      skill:'## Step 1b: Ask how each task starts'|guide:'## Step 1b: 各タスクの取りかかり方を尋ねる') echo 'h2:step-1b' ;;
      skill:'## Step 2: Start'|guide:'## Step 2: 開始') echo 'h2:step-2' ;;
      skill:'## Step 3: Wait'|guide:'## Step 3: 待つ') echo 'h2:step-3' ;;
      # Step 3.5 は phase_b=on のときだけの段であり、訳側の題は自由に付けられる。
      # 固定文字列で綴じると、訳を書いた瞬間に unknown 同士の不一致で落ちる。
      skill:'## Step 3.5: '*|guide:'## Step 3.5: '*) echo 'h2:step-3-5' ;;
      skill:'## Step 4: Bring the result home'|guide:'## Step 4: 成果を持ち帰る') echo 'h2:step-4' ;;
      skill:'## Step 5: Give the user the exact cleanup commands'|guide:'## Step 5: ユーザーへ正確な片付けコマンドを渡す') echo 'h2:step-5' ;;
      skill:'## Step 6: Ask once, then run what the user approves'|guide:'## Step 6: 一度だけ尋ね、承認されたものを実行する') echo 'h2:step-6' ;;
      skill:'## Known limitations'|guide:'## 既知の制限') echo 'h2:known-limitations' ;;
      skill:'## State on disk'|guide:'## ディスク上の状態') echo 'h2:state-on-disk' ;;
      *) printf 'unknown:%s\n' "$line" ;;
    esac
  done < <(grep -E '^#{1,2} ' "$file")
}
heading_structure_matches() {
  [[ "$(normalise_headings skill "$1")" == "$(normalise_headings guide "$2")" ]]
}
normalise_table_structure() {
  awk '
    /^\|/ {
      if (!in_table) { table += 1; in_table = 1; }
      fields = split($0, cell, "|");
      kind = (cell[2] ~ /^---/) ? "separator" : "row";
      printf "table:%d:%s:columns:%d\\n", table, kind, fields - 2;
      next
    }
    { in_table = 0 }
  ' "$1"
}
table_structure_matches() {
  [[ "$(normalise_table_structure "$1")" == "$(normalise_table_structure "$2")" ]]
}
if heading_structure_matches "$S" "$G" && table_structure_matches "$S" "$G" \
  && ! grep -q '対応セクションなし' "$G"; then
  ok "SK8e guide-ja.md の構造が正本と一致"
else
  fail "SK8e guide-ja.md の構造が正本と一致しない"
fi

# SK8f: 同じ見出し数でも、名前の差し替えは構造一致として受け入れてはいけない。
fixture_s=$(mktemp); fixture_g=$(mktemp)
printf '%s\n' '# Orca Team Dispatch' '## Output Language' '## Step 1: Write the request down' >"$fixture_s"
printf '%s\n' '# Orca Team Dispatch' '## 出力言語' '## Step 9: 置換された見出し' >"$fixture_g"
if heading_structure_matches "$fixture_s" "$fixture_g"; then
  fail "SK8f 同数の見出し drift を受け入れた"
else
  ok "SK8f 同数の見出し drift を拒否"
fi
rm -f "$fixture_s" "$fixture_g"

# SK8g: 訳だけに運用節を足しても、同じ構造として受け入れてはいけない。
fixture_s=$(mktemp); fixture_g=$(mktemp)
printf '%s\n' '# Orca Team Dispatch' '## Output Language' >"$fixture_s"
printf '%s\n' '# Orca Team Dispatch' '## 出力言語' '## Step 1: 依頼を書き出す' >"$fixture_g"
if heading_structure_matches "$fixture_s" "$fixture_g"; then
  fail "SK8g guide-only の運用節を受け入れた"
else
  ok "SK8g guide-only の運用節を拒否"
fi
rm -f "$fixture_s" "$fixture_g"

# SK9: **README は運用手順を持たない**（正本は 1 つ）
if grep -qE 'worker-release|worktree rm|terminal close|task-list --run' "$P/README.md"; then
  fail "SK9 README が片付け手順を重複して持っている"
else ok "SK9 README は非 normative"; fi

# SK9b: release_unknown は手動 ack せず、receipt/result を確認したうえでだけ手動統合できる。
#       元の親端末の queue は残るため、次回 dispatch は別の Orca terminal から開始する。
if grep -q 'do not proceed to Step 4' "$S" \
   && grep -q 'Step 4 へ進まない' "$G" \
   && grep -q '\$SD/received.json' "$S" \
   && grep -q '\$SD/roles/design/result.md' "$S" \
   && grep -q 'manual integration does not unblock that queue' "$S" \
   && grep -q 'ORCA_TERMINAL_HANDLE' "$S" \
   && grep -q '手動統合で queue は解消されない' "$G" \
   && grep -q 'ORCA_TERMINAL_HANDLE' "$G" \
   && awk '/^## Known limitations$/,/^## State on disk$/' "$S" | grep -c >/dev/null 'release_unknown' \
   && awk '/^## 既知の制限$/,/^## ディスク上の状態$/' "$G" | grep -c >/dev/null 'release_unknown' \
   && awk '/^## Known limitations$/,/^## State on disk$/' "$S" \
      | grep -c >/dev/null 'stays unacknowledged and blocks its parent terminal' \
   && awk '/^## 既知の制限$/,/^## ディスク上の状態$/' "$G" \
      | grep -c >/dev/null 'acknowledge されないまま親 terminal の queue を block' \
   && ! grep -q 'A `release_unknown` batch' "$S" \
   && ! grep -q 'leave the original parent queue' "$S" \
   && ! grep -q '元の親 queue は blocked のまま' "$G"; then
  ok "SK9b release_unknown の成果導線と親端末制限を明示"
else
  fail "SK9b release_unknown の成果導線または親端末制限が不足"
fi

# SK9c: C3 は C2 の shell 変数を受け取らず、自身で terminal identity を証明する。
if ! grep -q 'IDENTITY_OK.*comes from \[C2\]' "$S" \
   && ! grep -q 'IDENTITY_OK.*\[C2\] の結果' "$G"; then
  ok "SK9c C3 の identity 証明は独立"
else
  fail "SK9c C3 が C2 の変数を要求している"
fi

# SK12: Step 6 は Step 5 の印字だけを実行する。順序・停止条件・非改変・**尋ねない条件**を
#       正本と訳の両方で明示すること。
miss=""
grep -q '^## Step 6: Ask once, then run what the user approves$' "$S" || miss="$miss [step6-heading]"
grep -q '^## Step 6: 一度だけ尋ね、承認されたものを実行する$' "$G" || miss="$miss [step6-heading-ja]"
grep -q 'exactly as Step 5 printed it' "$S" || miss="$miss [verbatim]"
grep -q 'Step 5 が印字したとおりに実行する' "$G" || miss="$miss [verbatim-ja]"
grep -q 'terminal, then worktree, then dispatch record' "$S" || miss="$miss [order]"
grep -q '端末 → worktree → dispatch 記録 の順' "$G" || miss="$miss [order-ja]"
grep -q 'it counted only when `.ok == true`' "$S" || miss="$miss [receipt-gate]"
grep -q 'there is nothing to approve' "$S" || miss="$miss [no-print-no-ask]"
grep -q 'Never offer an action Step 5 declined to print' "$S" || miss="$miss [no-extra-option]"
awk '/^## Step 6: /,/^## Known limitations$/' "$S" | grep -c >/dev/null -- '--force' || miss="$miss [no-force]"
awk '/^## Step 6: /,/^## 既知の制限$/' "$G" | grep -c >/dev/null -- '--force' || miss="$miss [no-force-ja]"
[[ -z "$miss" ]] && ok "SK12 Step 6 の実行規則" || fail "SK12:$miss"

# SK14: N 並列の契約が両文書に明記されている
bad=""
for f in "$S" "$G"; do
  grep -q -- '--run' "$f" || bad="$bad [--run:$(basename "$f")]"
  grep -q -- '--status-dir' "$f" || bad="$bad [--status-dir:$(basename "$f")]"
done
for pat in released retained already_released release_pending release_unknown; do
  grep -q "$pat" "$S" || bad="$bad [$pat]"
done
[[ -z "$bad" ]] && ok "SK14 N 並列と release state の契約" || fail "SK14:$bad"

# SK15: 上限 4 タスクと質問の割り方が両文書にある。Step 1b は 1 回にまとめたので、上限の理由は Step 6 だけ
grep -q 'at most four tasks at once' "$S" && grep -q 'Step 6 asks one question per task' "$S" \
  && ! grep -q 'Step 1b and Step 6 each ask' "$S" \
  && grep -q '一度に 4 タスクまで' "$G" && grep -q 'Step 6 がタスクごとに 1 問' "$G" \
  && ! grep -q 'Step 1b と Step 6 がそれぞれタスクごとに 1 問' "$G" \
  && ok "SK15 質問の割り方" || fail "SK15"

# SK17: 進め方は dispatch ごとにタスク単位の単一選択で尋ね、Step 2 に渡す。
bad=""
grep -q '^## Step 1b: Ask how each task starts' "$S" || bad="$bad [step-1b:SKILL]"
grep -q '^## Step 1b: 各タスクの取りかかり方を尋ねる' "$G" || bad="$bad [step-1b:guide]"
step1b_s=$(sed -n '/^## Step 1b: /,/^## Step 2: /p' "$S")
step1b_g=$(sed -n '/^## Step 1b: /,/^## Step 2: /p' "$G")
for section in "$step1b_s" "$step1b_g"; do
  for term in '`light`' '`configured`' '`discuss`' '`design-only`' '`divide`' 'superpowers:brainstorming' '--issue' '`roles.light`' '`Simple`'; do
    grep -Fq -- "$term" <<<"$section" || bad="$bad [$term]"
  done
  grep -Fq 'multiSelect' <<<"$section" && bad="$bad [multiSelect]"
done
grep -Fq 'one single-select question per task' <<<"$step1b_s" || bad="$bad [per-task:SKILL]"
grep -Fq 'the first call covers two tasks' <<<"$step1b_s" || bad="$bad [first-call:SKILL]"
grep -Fq 'タスクごとに 1 問の単一選択' <<<"$step1b_g" || bad="$bad [per-task:guide]"
grep -Fq '最初の呼び出しでは 2 タスク' <<<"$step1b_g" || bad="$bad [first-call:guide]"
for f in "$S" "$G"; do
  grep -Fq 'WEIGHT:?' "$f" || bad="$bad [guard:$(basename "$f")]"
  grep -Fq -- '--weight "$WEIGHT"' "$f" || bad="$bad [flag:$(basename "$f")]"
  grep -Fq 'DESIGN_MODE' "$f" && bad="$bad [old-var:$(basename "$f")]"
done
[[ -z "$bad" ]] && ok "SK17 進め方をタスクごとに尋ねる" || fail "SK17:$bad"

# SK18: 親は設計しない（cmux 版の当初の思想）。宣言が description・本文・訳の全部にある
bad=""
sed -n '/^---$/,/^---$/p' "$S" | grep -c >/dev/null '親は設計しない' || bad="$bad [description]"
grep -q '^\*\*No parent-side design\.\*\*' "$S" || bad="$bad [body:SKILL]"
grep -q '^\*\*親は設計しない。\*\*' "$G" || bad="$bad [body:guide]"
step1_s=$(sed -n '/^## Step 1: /,/^## Step 1b: /p' "$S")
grep -q 'superpowers:brainstorming' <<<"$step1_s" || bad="$bad [step1-no-brainstorm]"
[[ -z "$bad" ]] && ok "SK18 親は設計せずすぐ dispatch する" || fail "SK18:$bad"

# SK19: 取り込み方は Step 1b の同じ呼び出しで毎回尋ね、Step 2 のガードが省略を実行不能にする。
#       Step 4 は記録された値を `orca-state.ts integration` で読む（設計 6 章で jq の block から入口へ移した）
bad=""
step1b_s=$(sed -n '/^## Step 1b: /,/^## Step 2: /p' "$S")
step1b_g=$(sed -n '/^## Step 1b: /,/^## Step 2: /p' "$G")
for section in "$step1b_s" "$step1b_g"; do
  grep -q 'Wait and merge' <<<"$section" || bad="$bad [wait-and-merge]"
  grep -q 'PR per task' <<<"$section" || bad="$bad [pr-per-task]"
  grep -q 'INTEGRATION' <<<"$section" || bad="$bad [integration-var]"
done
for f in "$S" "$G"; do
  grep -q 'INTEGRATION:?' "$f" || bad="$bad [guard:$(basename "$f")]"
  grep -q -- '--integration "\$INTEGRATION"' "$f" || bad="$bad [flag:$(basename "$f")]"
  sed -n '/^## Step 4: /,/^## Step 5: /p' "$f" | grep -cF >/dev/null 'orca-state.ts" integration --status-dir "$SD"' \
    || bad="$bad [step4-reads-record:$(basename "$f")]"
done
[[ -z "$bad" ]] && ok "SK19 取り込み方を毎回尋ねて記録する" || fail "SK19:$bad"

# SK20: 停滞は exit 8 で知らされ、止めるかどうかはユーザーが決める。無人の --issue は尋ねない
bad=""
for f in "$S" "$G"; do
  grep -q '^| 8 |' "$f" || bad="$bad [exit8:$(basename "$f")]"
  grep -q 'orca-stop.ts" --status-dir "\$SD" --snooze' "$f" || bad="$bad [snooze:$(basename "$f")]"
  grep -q 'orca-stop.ts" --status-dir "\$SD" --role "\$ROLE"' "$f" || bad="$bad [stop:$(basename "$f")]"
  grep -q -- '--on-stall report' "$f" || bad="$bad [issue-report:$(basename "$f")]"
  grep -q 'stopped.json' "$f" || bad="$bad [state:$(basename "$f")]"
done
[[ -z "$bad" ]] && ok "SK20 停滞はユーザーが決める" || fail "SK20:$bad"

# SK21: brainstorm は brainstorming → spec.md → writing-plans の順で、両文書の表がそう言う
bad=""
for f in "$S" "$G"; do
  grep -q 'superpowers:writing-plans' "$f" || bad="$bad [writing-plans:$(basename "$f")]"
  grep -q 'superpowers:subagent-driven-development' "$f" || bad="$bad [sdd:$(basename "$f")]"
  grep -q 'spec.md' "$f" || bad="$bad [spec:$(basename "$f")]"
done
[[ -z "$bad" ]] && ok "SK21 brainstorm は writing-plans まで進む" || fail "SK21:$bad"

# SK22: 停滞と止めた役の後始末が両文書にある。切り離した待機は exit 8 で黙って終わらない
bad=""
for f in "$S" "$G"; do
  b=$(basename "$f")
  grep -q -- '--on-stall report >> "\$SD/wait.log"' "$f" || bad="$bad [detached-report:$b]"
  grep -q 'unstarted_role' "$f" || bad="$bad [unstarted:$b]"
  sed -n '/^## Step 3\.5: /,/^## Step 4: /p' "$f" | grep -c >/dev/null 'roles/design/stopped.json' \
    || bad="$bad [3.5-stopped:$b]"
  sed -n '/^## Step 3: /,/^### /p' "$f" | grep -c >/dev/null 'orca-pr.ts' || bad="$bad [manual-pr:$b]"
done
grep -q 'go to Step 3.5,$' "$S" && grep -q '^then run the same wait again' "$S" || bad="$bad [rerun:SKILL]"
grep -q 'そのあと同じ待機をもう一度走らせて' "$G" || bad="$bad [rerun:guide]"
grep -q 'past four stalled tasks' "$S" || bad="$bad [four:SKILL]"
grep -q '4 つを超えたら' "$G" || bad="$bad [four:guide]"
[[ -z "$bad" ]] && ok "SK22 停滞と止めた役の後始末" || fail "SK22:$bad"

# SK23: 片付けの判定と実行は orca-cleanup.ts が持つ（設計 4-3）。Step 5 / Step 6 / I4 はそれを呼び、
#       文書に残すのは判定の意味（ユーザーにどう言うか）だけ。両文書で同じ
bad=""
for f in "$S" "$G"; do
  b=$(basename "$f")
  step5=$(awk '/^## Step 5: /{s=1} /^## Step 6: /{s=0} s' "$f")
  step6=$(awk '/^## Step 6: /{s=1; print; next} s && /^## /{exit} s' "$f")
  i4=$(awk '/^### I4\. /{s=1; print; next} s && /^##/{exit} s' "$f")
  grep -qF 'node "$PLUGIN/bin/orca-cleanup.ts" plan --status-dir' <<<"$step5" || bad="$bad [step5-plan:$b]"
  grep -qF 'node "$PLUGIN/bin/orca-cleanup.ts" run --plan' <<<"$step6" || bad="$bad [step6-run:$b]"
  grep -qF 'orca-cleanup.ts plan' <<<"$i4" || bad="$bad [i4-plan:$b]"
  # 判定を文書の bash block へ戻さない（呼び出し側のシェルで走るため。設計 1 章）。
  # block に置いてよいのは PLUGIN のガードと orca-cleanup.ts の呼び出し（とその続きの行）だけ
  extra=$(printf '%s\n%s\n' "$step5" "$step6" | awk '/^```bash$/{k=1; next} k && /^```$/{k=0} k' \
    | grep -vE '^[[:space:]]*(#|$)' \
    | grep -vE '^: "\$\{PLUGIN:\?|^node "\$PLUGIN/bin/orca-cleanup\.ts" (plan|run) |^[[:space:]]+--(status-dir|approve) ')
  [[ -z "$extra" ]] || bad="$bad [logic-in-block:$b]"
  for id in C1 C2 C3 C4 C5 C7; do grep -qF "[$id]" <<<"$step5" || bad="$bad [$id:$b]"; done
  grep -qF '[C6]' <<<"$step6" || bad="$bad [C6:$b]"
  grep -q 'Node 22.18' <<<"$step5" || bad="$bad [node-floor:$b]"
done
[[ -z "$bad" ]] && ok "SK23 片付けは orca-cleanup.ts を呼び、判定の意味を両文書に残す" || fail "SK23:$bad"

# SK24: 文書の bash block は呼び出し側のシェルで走る（mac も WSL も zsh）。zsh は `$VAR` を単語に
#       分けないので、`for <var> in $<VAR>` は値全体を 1 語として回る（2026-09-23 の [C1] 誤停止。設計 3-5）
word_split_loops() {
  awk '/^```bash$/{k=1; next} k && /^```$/{k=0} k' "$1" \
    | grep -nE 'for[[:space:]]+[A-Za-z_][A-Za-z0-9_]*[[:space:]]+in[[:space:]]+\$\{?[A-Za-z_]'
}
bad=""
for f in "$S" "$G"; do
  hits=$(word_split_loops "$f") && bad="$bad [$(basename "$f"): $hits]"
done
# 検査そのものが効くこと。regex を緩めたり壊したりしたら、ここで落ちる
probe=$(mktemp)
printf '%s\n' '```bash' 'for ROLE in $ROLES; do :; done' '```' '```bash' 'for d in "${SDS[@]}"; do :; done' '```' > "$probe"
[[ "$(word_split_loops "$probe" | wc -l)" -eq 1 ]] || bad="$bad [checker]"
rm -f "$probe"
[[ -z "$bad" ]] && ok "SK24 bash block は単語分割に頼らない" || fail "SK24:$bad"

# SK25: 入口は全部 TypeScript（設計 3-4「同じ振る舞いを 2 つ置かない」）。bin/ と scripts/ に .sh を置かず、
#       文書も .sh の入口を名指ししない（呼べない入口を教えると、呼び出し側が bash で .ts を叩いて落ちる）
bad=""
for f in "$P"/bin/*.sh "$P"/skills/orca-team-dispatch-task/scripts/*.sh; do [[ -e "$f" ]] && bad="$bad [$(basename "$f")]"; done
names='orca-(wait|start|stop|merge|pr|issue|issue-loop|recover|send|wake|state)|review-state|completion|report-status|config-(lib|resolve|edit)|issue-fetch'
hits=$(grep -nE "(^|[^[:alnum:]_-])($names)\.sh" "$S" "$G" "$P/README.md" "$P/CLAUDE.md" | head -3)
[[ -z "$hits" ]] || bad="$bad [$hits]"
[[ -z "$bad" ]] && ok "SK25 入口は全部 .ts で、文書もそれを名指しする" || fail "SK25:$bad"

# SK26: ★ **文書の bash block に判定を書かない**（設計 1 章・6 章）。block は呼び出し側のシェル（mac も WSL も
#       zsh）で走り、shell 変数は tool call を跨がない。置いてよいのは空行、コメント、ガード `: "${VAR:?...}"`
#       （1 行に 1 つ。文言に `'`、`$`、バッククォートを書かない — bash は `"${VAR:?...'...}"` の `'` を引用の開始と読み、block 全体が
#       構文エラーになる）、入口の呼び出し（`node "$PLUGIN/...`・`"$ORCA_BIN" ...`・`gh repo view ...`）とその続きの
#       行だけ。呼び出しの行は `$(`・バッククォート・`${` を持たず、`"..."` の外は英数字と `-_./=:,@%+` と空白だけ。
#       例外は 1 行目で見分ける 3 つ: 冒頭の PLUGIN / ORCA_BIN の定義、Step 1 の依頼ファイル（SK6b が走らせる）、
#       切り離した待機（SK22 が固定する）。awk は gawk / mawk / BSD awk で同じに動く形（`[$]` など）で書く
block_logic() {   # $1 = file。違反した行を「<block 番号>: <行>」で出す
  awk -v q="'" '
    BEGIN { guard = "^: \"[$][{][A-Za-z_][A-Za-z0-9_]*:[?][^\"$`" q "]*[}]\"$" }
    /^```bash$/ { k = 1; b++; n = 0; exempt = 0; cont = 0; next }
    k && /^```$/ { k = 0; next }
    !k { next }
    {
      n++
      if (n == 1 && ($0 ~ /^PLUGIN="<PLUGIN_ROOT>"$/ || $0 ~ /^SLUG=</ || $0 ~ /^setsid nohup /)) exempt = 1
      if (exempt || $0 ~ /^[[:space:]]*(#|$)/) next
      if (!cont && $0 ~ guard) next
      bare = $0; gsub(/"[^"]*"/, "", bare); sub(/\\$/, "", bare)
      start = cont || $0 ~ /^(node "[$]PLUGIN\/|"[$]ORCA_BIN" |gh repo view )/
      if (!start || $0 ~ /[$][(]|`|[$][{]/ || bare ~ /[^-A-Za-z0-9_.\/=:,@%+ ]/) print b ": " $0
      cont = ($0 ~ /\\$/)
    }' "$1"
}
bad=""
for f in "$S" "$G"; do
  hits=$(block_logic "$f")
  [[ -z "$hits" ]] || bad="$bad [$(basename "$f"): $(head -3 <<<"$hits" | tr '\n' ' ')]"
done
# 検査そのものが効くこと。規則を緩めたり壊したりしたら、ここで落ちる
probe=$(mktemp)
printf '%s\n' '```bash' ': "${PLUGIN:?run the block at the top of this file first}"' \
  'node "$PLUGIN/bin/x.ts" --run "$RUN" \' '  --slug "<slug printed above>"' '```' \
  '```bash' 'node "$PLUGIN/bin/x.ts" ${RUN:+--run "$RUN"}' '```' \
  '```bash' 'OUT=$(node "$PLUGIN/bin/x.ts")' '```' \
  '```bash' 'jq -r .integration "$SD/workers.json"' '```' \
  '```bash' '"$ORCA_BIN" account list --json | jq .result' '```' \
  '```bash' ": \"\${SLUG:?set SLUG to that task's slug}\"" 'node "$PLUGIN/bin/x.ts" --slug "$SLUG"' '```' \
  '```bash' ': "${SD:?$(touch /tmp/x)}"' 'node "$PLUGIN/bin/x.ts" --status-dir "$SD"' '```' > "$probe"
[[ "$(block_logic "$probe" | cut -d: -f1 | tr '\n' ' ')" == '2 3 4 5 6 7 ' ]] || bad="$bad [checker]"
rm -f "$probe"
[[ -z "$bad" ]] && ok "SK26 bash block は判定を持たず入口を呼ぶだけ" || fail "SK26:$bad"

# SK27: ★ **block を zsh で走らせても、入口に届く argv が bash と同じ**（設計 3-5）。2026-09-23 の [C1] 誤停止と
#       同じ種類の違い — zsh は `${RUN:+--run "$RUN"}` を 1 語にし、入口は `unknown option` で落ちる。bash は
#       ガードの `'` で構文エラーになる — を、block そのものを両方のシェルで走らせて捕まえる。入口・Orca CLI・gh は
#       argv を印字するだけのスタブに替える。例外は SK26 と同じ 3 つ。zsh は -f で起動し、走らせる機械の起動
#       ファイルに結果を左右させない
if command -v zsh >/dev/null 2>&1; then
  bad=""; ran=0
  stub=$(mktemp -d); blk=$(mktemp)
  for f in "$P"/bin/*.ts "$P"/skills/orca-team-dispatch-task/scripts/*.ts; do
    rel="${f#"$P"/}"; mkdir -p "$stub/$(dirname "$rel")"
    printf "process.stdout.write('%s ' + JSON.stringify(process.argv.slice(2)) + String.fromCharCode(10))\n" "$rel" \
      > "$stub/$rel"
  done
  mkdir -p "$stub/path"
  for x in "$stub/orca" "$stub/path/gh"; do
    printf '%s\n' '#!/usr/bin/env bash' 'printf "%s" "$(basename "$0")"; printf " [%s]" "$@"; echo' > "$x"
    chmod +x "$x"
  done
  envs=(PLUGIN="$stub" ORCA_BIN="$stub/orca" PATH="$stub/path:$PATH" SD=/sd SLUG=s REQ=/req NEXT=/next NUM=7
        WEIGHT=configured ASK_VIA=terminal INTEGRATION=merge ROLE=design TERM_HANDLE=term_x MACHINE=env-1 AGENT=claude
        MODEL='claude-opus-5-6[1m]' EFFORT=max)
  total=$(grep -c '^```bash$' "$S")
  for ((n = 1; n <= total; n++)); do
    awk -v n="$n" '/^```bash$/ { b++; if (b == n) { f = 1; next } } f && /^```$/ { exit } f { print }' "$S" > "$blk"
    case "$(head -1 "$blk")" in 'PLUGIN="<PLUGIN_ROOT>"'|'SLUG=<'*|'setsid nohup '*) continue ;; esac
    # 値のあるとき: 両方とも成功し、同じ argv を渡す
    b=$(env "${envs[@]}" RUN=run_x REPO=o/r bash "$blk" 2>/dev/null); brc=$?
    z=$(env "${envs[@]}" RUN=run_x REPO=o/r zsh -f "$blk" 2>/dev/null); zrc=$?
    [[ "$brc" -eq 0 && "$zrc" -eq 0 && -n "$b" && "$b" == "$z" ]] || bad="$bad [block $n: bash=$brc zsh=$zrc]"
    # 空のとき（最初のタスクの RUN、merge の REPO）: 同じ argv を渡すか、両方ともガードで止まる
    # （ガードの exit code は bash と zsh で違うので、成否だけを比べる）
    b=$(env "${envs[@]}" RUN= REPO= bash "$blk" 2>/dev/null); brc=$?
    z=$(env "${envs[@]}" RUN= REPO= zsh -f "$blk" 2>/dev/null); zrc=$?
    [[ "$b" == "$z" && $((brc == 0)) -eq $((zrc == 0)) ]] || bad="$bad [block $n empty: bash=$brc zsh=$zrc]"
    ran=$((ran + 1))
  done
  rm -rf "$stub" "$blk"
  [[ "$ran" -ge 25 ]] || bad="$bad [ran:$ran]"
  [[ -z "$bad" ]] && ok "SK27 block は zsh でも bash と同じ argv を入口へ渡す ($ran blocks)" || fail "SK27:$bad"
else
  echo "SKIP: SK27 zsh が無い"
fi

# SK28: ★ **Orca が端末を閉じない理由は ownership であって retainedReason ではない。**Step 5・Step 6・既知の制限が、
#       両文書とも `ownershipState: user_owned` を書き、Step 6 と既知の制限は Step 3 の retain が付ける `user_requested` の
#       実例も書く（2026-09-24: user_takeover だけを保持扱いにしていたので、run がタスクごと止まった）
bad=""
for f in "$S" "$G"; do
  b=$(basename "$f")
  step5=$(awk '/^## Step 5: /{s=1} /^## Step 6: /{s=0} s' "$f")
  step6=$(awk '/^## Step 6: /{s=1; print; next} s && /^## /{exit} s' "$f")
  limits=$(awk '/^## (Known limitations|既知の制限)$/{s=1; next} s && /^## /{exit} s' "$f")
  grep -q 'ownershipState: user_owned' <<<"$step5" || bad="$bad [step5:$b]"
  for part in step6 limits; do
    text=${!part}
    { grep -q 'ownershipState: user_owned' <<<"$text" && grep -q 'user_requested' <<<"$text"; } \
      || bad="$bad [$part:$b]"
  done
done
[[ -z "$bad" ]] && ok "SK28 端末を閉じない理由を ownership で書き、user_requested の実例を持つ" || fail "SK28:$bad"

# SK29: ★ **モデル名の `[..]` を引用符なしで書かない。**zsh は `claude-opus-5-6[1m]` の `[1m]` をファイル名の
#       パターンとして展開し、`no matches found` で呼び出しごと落ちる。bash ブロックに裸のまま置かず、
#       1 回だけ試す節は引用した例と理由を示す
bad=""
for f in "$S" "$G"; do
  awk '/^```bash$/{b=1;next} /^```$/{b=0} b' "$f" | sed -E "s/'[^']*'//g; s/\"[^\"]*\"//g" \
    | grep -cE >/dev/null '[A-Za-z0-9._-]\[[0-9a-z]+\]' && bad="$bad [unquoted:$(basename "$f")]"
  grep -q "'claude-opus-5-6\[1m\]'" "$f" || bad="$bad [quoted-example:$(basename "$f")]"
  grep -q 'no matches found' "$f" || bad="$bad [why:$(basename "$f")]"
done
[[ -z "$bad" ]] && ok "SK29 モデル名の [..] を引用する" || fail "SK29:$bad"

# SK30: Issue モードの表は PR の経路を否定しない。I3 と orca-issue.ts は integration=pr で pull request を作る
bad=""
grep -q 'There is no PR path' "$S" && bad="$bad [merge-only:SKILL]"
grep -q 'PR の経路は無い' "$G" && bad="$bad [merge-only:guide]"
grep -q 'merge のみ。PR は作らない' "$P/CLAUDE.md" && bad="$bad [merge-only:CLAUDE]"
[[ -z "$bad" ]] && ok "SK30 Issue モードも integration に従う" || fail "SK30:$bad"

# SK31: brainstorm の質問先（ask_via）は Step 1b で毎回尋ね、Step 2 のガードが省略を実行不能にする。
#       2026-09-24 の sample-app: 文書は「端末で尋ねる」、コードは「親に取り次がせる」と食い違っていた
bad=""
for f in "$S" "$G"; do
  n=$(basename "$f")
  sed -n '/^## Step 1b: /,/^## Step 2: /p' "$f" | grep -c >/dev/null 'ASK_VIA' || bad="$bad [step1b:$n]"
  grep -q 'ASK_VIA:?' "$f" || bad="$bad [guard:$n]"
  grep -q -- '--ask-via "\$ASK_VIA"' "$f" || bad="$bad [flag:$n]"
  grep -q '^| `ask_via` |' "$f" || bad="$bad [config-row:$n]"
  grep -q 'awaiting-user.json' "$f" || bad="$bad [marker:$n]"
  grep -q 'is waiting for an answer in its terminal' "$f" || bad="$bad [log-line:$n]"
done
grep -q 'Under `brainstorm` it uses `orchestration ask`' "$S" && bad="$bad [old-limitation]"
[[ -z "$bad" ]] && ok "SK31 brainstorm の質問先を毎回尋ねる" || fail "SK31:$bad"

# SK32: plugin root は環境変数から取らない。Bash ツールには入らず、冒頭の block が毎回失敗したので、
#       エージェントが開発用リポジトリのパスを推測して古い版を走らせた（2026-09-25）
bad=""
for f in "$S" "$G"; do
  n=$(basename "$f")
  grep -qE 'CLAUDE_PLUGIN_[R]OOT' "$f" && bad="$bad [env:$n]"
  grep -q '^PLUGIN="<PLUGIN_ROOT>"$' "$f" || bad="$bad [placeholder:$n]"
  grep -q 'Base directory for this skill' "$f" || bad="$bad [base-dir:$n]"
  grep -qF '.plugins["orca-team-dispatch-task@yui-cc-plugins"][0].installPath' "$f" || bad="$bad [installed:$n]"
done
[[ -z "$bad" ]] && ok "SK32 plugin root を起動時の base directory か installed_plugins.json で解決する" || fail "SK32:$bad"

# SK33: レビューの上限は 5 ラウンドごとに人へ尋ねる。古い「2 ラウンドで打ち切り」を残さない
bad=""
grep -q 'Review pauses every five rounds' "$S" || bad="$bad [limit:SKILL]"
grep -q 'レビューは 5 ラウンドごとに止まる' "$G" || bad="$bad [limit:guide]"
grep -qE 'after round 2|after two rounds' "$S" && bad="$bad [old:SKILL]"
grep -qE 'round 2 で諦める|2 ラウンドで打ち切り' "$G" && bad="$bad [old:guide]"
[[ -z "$bad" ]] && ok "SK33 レビューの上限の記述" || fail "SK33:$bad"

# SK34: make auto は無い。automation が precheck で tick を回し、判定役を起こす（2026-11-22 に消した）。
#       判定役の model / effort は automation の --extra-agent-args が渡す（setup-automation.test.ts）
bad=""
grep -qE '^auto:' "$P/Makefile" && bad="$bad [makefile]"
for f in "$S" "$G" "$P/README.md"; do
  grep -qE 'make auto([^-]|$)' "$f" && bad="$bad [doc:$(basename "$f")]"
done
[[ -z "$bad" ]] && ok "SK34 make auto を案内しない" || fail "SK34:$bad"

# SK35: auto mode names the implemented entry points and real judging references.
bad=""
for f in "$S" "$G"; do
  grep -q -- '--auto' "$f" || bad="$bad [auto:$f]"
  for expected in 'orca-auto.ts tick' 'judge-list' 'judge-apply' 'make auto-setup'; do
    grep -qF -- "$expected" "$f" || bad="$bad [$expected:$f]"
  done
done
grep -q '^## Auto mode$' "$S" || bad="$bad [section:skill]"
grep -q '^## Auto モード$' "$G" || bad="$bad [section:guide]"
for path in bin/orca-auto.ts lib/auto-config.ts lib/auto-state.ts lib/auto-report.ts skills/orca-team-dispatch-task/references/auto-judge.md skills/orca-team-dispatch-task/references/auto-judge-ja.md; do
  [[ -f "$P/$path" ]] || bad="$bad [missing:$path]"
done
[[ -z "$bad" ]] && ok SK35 || fail "SK35:$bad"

# SK36: C3a の setup が実装されたことを両文書に記す。
bad=""
for f in "$S" "$G"; do
  setup_lines=$(grep -F 'make auto-setup' "$f")
  grep -Fq 'make auto-setup ' "$f" || bad="$bad [setup:$f]"
  if [[ "$f" == "$S" ]]; then
    grep -Fq 'not available yet' <<<"$setup_lines" && bad="$bad [implemented:$f]"
  else
    grep -Fq 'まだ無い' <<<"$setup_lines" && bad="$bad [implemented:$f]"
  fi
done
[[ -z "$bad" ]] && ok SK36 || fail "SK36:$bad"


# SK16: 消えた記述が残っていない
! grep -q 'run-design.sh' "$S" && ! grep -q 'run-design.sh' "$G" \
  && ! grep -q 'dangerously-skip-permissions' "$S" \
  && ok "SK16 消えた経路の記述が残っていない" || fail "SK16"

# SK10: コピーした plugin の本番呼び出しを plugin cwd から実行する。checker を直接呼ぶだけでは、
#       SK10 自身の cwd / ROOT 解決が壊れた回帰を検出できない。
if [[ "${DOC_LANG_REGRESSION:-}" != 1 ]]; then
  regression_root=$(mktemp -d)
  regression_root=$(cd "$regression_root" && pwd -P)
  mkdir -p "$regression_root/apps" "$regression_root/scripts"
  cp -R "$P" "$regression_root/apps/orca-team-dispatch-task"
  cp "$ROOT/scripts/check-doc-lang.mjs" "$regression_root/scripts/check-doc-lang.mjs"
  regression_skill="$regression_root/apps/orca-team-dispatch-task/skills/orca-team-dispatch-task/SKILL.md"
  printf '%s\n' 'これは一時的な SK10 回帰検証です。' >> "$regression_skill"
  regression_out=$(cd "$regression_root/apps/orca-team-dispatch-task" \
    && DOC_LANG_REGRESSION=1 bash test/test-docs.sh 2>&1)
  regression_rc=$?
  rm -rf "$regression_root"
  if [[ "$regression_rc" -ne 0 && "$regression_out" == *"FAIL: SK10 doc-lang"* \
     && "$regression_out" == *"failures: 1"* ]]; then
    ok "SK10 回帰: plugin cwd の本番呼び出しが日本語混入を検出"
  else
    fail "SK10 回帰: plugin cwd の本番呼び出しが日本語混入を検出できない"
  fi
fi

# SK37: Auto mode describes paired-server mail/push handoff on both documentation surfaces.
auto_en=$(awk '/^## Auto mode$/{s=1;next} s&&/^## /{exit} s' "$S")
auto_ja=$(awk '/^## Auto モード$/{s=1;next} s&&/^## /{exit} s' "$G")
miss=""
for word in 'paired server' '--on' 'mail' 'push'; do grep -Fq -- "$word" <<<"$auto_en" || miss="$miss [en:$word]"; done
for word in 'ペアリング' '--on' 'メール' 'push'; do grep -Fq -- "$word" <<<"$auto_ja" || miss="$miss [ja:$word]"; done
[[ -z "$miss" ]] && ok 'SK37 Auto multihost handoff' || fail "SK37 $miss"

# SK38: 後片付けのモード（cleanup）を両文書が同じ形で書く。Configuration の表の行、Step 1 の末尾と I0 の sweep、
#       Step 4 と I3 の PR のあとの auto、Step 5 は残っている status dir だけ、--auto は対象外。SKILL.md に日本語が無いことは SK10 が見る
bad=""
for f in "$S" "$G"; do
  b=$(basename "$f")
  grep -qE '^\| `cleanup` \|.*`end`.*`pr_created`.*`pr_merged`' "$f" || bad="$bad [table:$b]"
  step1=$(awk '/^## Step 1: /{s=1} /^## Step 1b: /{s=0} s' "$f")
  grep -qF 'node "$PLUGIN/bin/orca-cleanup.ts" sweep' <<<"$step1" || bad="$bad [step1-sweep:$b]"
  i0=$(awk '/^### I0\. /{s=1; print; next} s && /^##/{exit} s' "$f")
  grep -qF 'node "$PLUGIN/bin/orca-cleanup.ts" sweep' <<<"$i0" || bad="$bad [i0-sweep:$b]"
  step4=$(awk '/^## Step 4: /{s=1} /^## Step 5: /{s=0} s' "$f")
  pr=$(grep -nF 'node "$PLUGIN/bin/orca-pr.ts" --status-dir "$SD"' <<<"$step4" | head -1 | cut -d: -f1)
  au=$(grep -nF 'node "$PLUGIN/bin/orca-cleanup.ts" auto --status-dir "$SD"' <<<"$step4" | head -1 | cut -d: -f1)
  [[ -n "$pr" && -n "$au" && "$au" -gt "$pr" ]] || bad="$bad [step4-auto:$b]"
  i3=$(awk '/^### I3\. /{s=1; print; next} s && /^##/{exit} s' "$f")
  fin=$(grep -nF -- '--phase finish' <<<"$i3" | head -1 | cut -d: -f1)
  au3=$(grep -nF 'node "$PLUGIN/bin/orca-cleanup.ts" auto --status-dir "$SD"' <<<"$i3" | head -1 | cut -d: -f1)
  [[ -n "$fin" && -n "$au3" && "$au3" -gt "$fin" ]] || bad="$bad [i3-auto:$b]"
done
step5_s=$(awk '/^## Step 5: /{s=1} /^## Step 6: /{s=0} s' "$S")
step5_g=$(awk '/^## Step 5: /{s=1} /^## Step 6: /{s=0} s' "$G")
grep -qF 'every task that still has one' <<<"$step5_s" || bad="$bad [step5-remaining:SKILL]"
grep -qF 'status dir が残っているタスクだけ' <<<"$step5_g" || bad="$bad [step5-remaining:guide]"
grep -qF '`--auto` ignores `cleanup`' "$S" || bad="$bad [auto-excluded:SKILL]"
grep -qF '`--auto` は `cleanup` を見ない' "$G" || bad="$bad [auto-excluded:guide]"
[[ -z "$bad" ]] && ok "SK38 後片付けのモードを両文書が同じ形で書く" || fail "SK38:$bad"

# SK39: 複数リポジトリの能力と制限を英語の正本と日本語訳でそろえる。
bad=""
judge_en="$P/skills/orca-team-dispatch-task/references/auto-judge.md"
judge_ja="$P/skills/orca-team-dispatch-task/references/auto-judge-ja.md"
for word in 'two target repositories' 'three or more targets go to Ready_Eng' 'in the order of `targets`' 'partial-merge' 'on one machine'; do
 grep -Fq -- "$word" "$S" || bad="$bad [skill:$word]"
done
for word in '2 つまで' '3 つ以上の対象は Ready_Eng' '`targets` の順' 'partial-merge' '同じ 1 台'; do
 grep -Fq -- "$word" "$G" || bad="$bad [guide:$word]"
done
for word in 'three or more must go to engineering' 'dependency order'; do
 grep -Fq -- "$word" "$judge_en" || bad="$bad [judge:$word]"
done
for word in '3 つ以上はエンジニアに回す' '依存の順'; do
 grep -Fq -- "$word" "$judge_ja" || bad="$bad [judge-ja:$word]"
done
for f in "$S" "$judge_en"; do
 grep -Fq 'until C2b2' "$f" && bad="$bad [stale:$f]"
done
for f in "$G" "$judge_ja"; do
 grep -Fq 'C2b2まで' "$f" && bad="$bad [stale:$f]"
done
grep -Fq 'one target repository per Issue' "$S" && bad="$bad [old single-target:skill]"
grep -Fq 'C2a supports one target repository' "$judge_en" && bad="$bad [old single-target:judge]"
[[ -z "$bad" ]] && ok 'SK39 複数リポジトリ' || fail "SK39:$bad"

# SK40: 判定の呼び方を judge-doc が渡す。
bad=""
for f in "$judge_en" "$judge_ja"; do
  grep -Fq '## Commands' "$f" || bad="$bad [commands:$f]"
  grep -Fq 'node <plugin>/bin/orca-auto.ts' "$f" && bad="$bad [old command:$f]"
done
[[ -z "$bad" ]] && ok SK40 || fail "SK40:$bad"

# SK46: autoReady の PR を人の確認に回す記述が、拾う元の autoMerge に触れている（英語の正本と日本語訳）。
bad=""
grep -Fq 'unless the source sets `autoMerge`' "$judge_en" || bad="$bad [judge:autoMerge]"
grep -Fq 'always waits for human review' "$judge_en" && bad="$bad [judge:stale]"
grep -Fq '拾う元の `autoMerge` が無効なら' "$judge_ja" || bad="$bad [judge-ja:autoMerge]"
grep -Fq '必ず人の確認を待つ' "$judge_ja" && bad="$bad [judge-ja:stale]"
grep -Fq 'unless the source also sets `autoMerge: true`' "$S" || bad="$bad [skill:autoMerge]"
grep -Fq 'AI never merges it' "$S" && bad="$bad [skill:stale]"
grep -Fq '拾う元が `autoMerge: true` も持つとき' "$G" || bad="$bad [guide:autoMerge]"
grep -Fq 'does not lift the base restriction' "$S" || grep -Fq 'never lifts the base restriction' "$S" || bad="$bad [skill:base restriction]"
[[ -z "$bad" ]] && ok 'SK46 autoMerge の記述' || fail "SK46:$bad"

# SK41: setup の入口と再開・ランチャー・判定の説明。
bad=""
setup_recipe=$(cd "$P" && make -n auto-setup 2>/dev/null)
[[ "$setup_recipe" == *"orca-auto.ts setup --name main"* ]] || bad="$bad [setup recipe]"
for f in "$S" "$G"; do
  for expected in 'make auto-setup <name>' 'setup.json' 'config/orca-team-dispatch-task/bin/orca-auto' 'judge-doc'; do
    grep -Fq "$expected" "$f" || bad="$bad [$expected:$f]"
  done
done
[[ -z "$bad" ]] && ok SK41 || fail "SK41:$bad"

# SK43: setup のあとで一部だけ変える make hosts / make roles / make repos の入口と説明。名前は 2 語目で受ける。
bad=""
for target in hosts roles repos; do
  recipe=$(cd "$P" && make -n "$target" 2>/dev/null)
  [[ "$recipe" == *"orca-auto.ts $target --name main"* ]] || bad="$bad [$target recipe]"
  recipe=$(cd "$P" && make -n "$target" work 2>/dev/null)
  [[ "$recipe" == *"orca-auto.ts $target --name work"* ]] || bad="$bad [$target positional]"
  for f in "$S" "$G"; do
    grep -Fq "make $target <name>" "$f" || bad="$bad [$target:$f]"
  done
done
[[ -z "$bad" ]] && ok SK43 || fail "SK43:$bad"

# SK42: needsReview と取り次ぎの余裕を両文書と判定役の指示に書き、古い言い方を残さない。
bad=""
for word in 'needsReview' 'relay allowance' '`limits.maxMinutes`'; do grep -Fq -- "$word" "$S" || bad="$bad [skill:$word]"; done
for word in 'needsReview' '取り次ぎの余裕' '`limits.maxMinutes`'; do grep -Fq -- "$word" "$G" || bad="$bad [guide:$word]"; done
grep -Fq 'on top of `limitMinutes`' "$judge_en" || bad="$bad [judge:relay]"
grep -Fq '`limitMinutes` の外に足す' "$judge_ja" || bad="$bad [judge-ja:relay]"
for old in 'a reviewed Issue needs a longer time limit' 'planning decisions, and unresolved' 'Decisions, unresolved or declined review findings'; do
  grep -Fq -- "$old" "$S" && bad="$bad [old skill:$old]"
done
for old in '長めの上限時間が要る' '計画の判断・未解消・不採用の指摘' '判断した点、未解消・不採用の指摘'; do
  grep -Fq -- "$old" "$G" && bad="$bad [old guide:$old]"
done
[[ -z "$bad" ]] && ok 'SK42 needsReview と取り次ぎの余裕' || fail "SK42:$bad"

# SK44: 判定役の指示が向き先の出力 base と、迷ったときの ask を英語の正本と日本語訳の両方で説明する。
bad=""
for word in '`base.needed`' '`base.candidates`' '`ask`' 'hotfix' '`base:*` label'; do
  grep -Fq -- "$word" "$judge_en" || bad="$bad [judge:$word]"
done
for word in '`base.needed`' '`base.candidates`' '`ask`' 'hotfix' '`base:*` ラベル'; do
  grep -Fq -- "$word" "$judge_ja" || bad="$bad [judge-ja:$word]"
done
[[ -z "$bad" ]] && ok 'SK44 判定の向き先' || fail "SK44:$bad"

# SK45: 手動の dispatch は取り込み先（親の今のブランチ）を示し、checkout を切り替えない。issue モードは向き先の違う Issue を飛ばす。
bad=""
step1b_en=$(awk '/^## Step 1b/{f=1;next} /^## Step 2/{f=0} f' "$S")
step1b_ja=$(awk '/^## Step 1b/{f=1;next} /^## Step 2/{f=0} f' "$G")
for pair in "en:$step1b_en" "ja:$step1b_ja"; do
  lang="${pair%%:*}"; body="${pair#*:}"
  grep -Fq -- 'orca-state.ts" current-branch' <<<"$body" || bad="$bad [$lang:current-branch]"
done
grep -Fq -- 'never switches its checkout' <<<"$step1b_en" || bad="$bad [en:no-switch]"
grep -Fq -- 'checkout を切り替えない' <<<"$step1b_ja" || bad="$bad [ja:no-switch]"
grep -Fq -- 'switch their checkout and start again' <<<"$step1b_en" || bad="$bad [en:ask-user-switch]"
grep -Fq -- 'checkout を切り替えてからやり直' <<<"$step1b_ja" || bad="$bad [ja:ask-user-switch]"
issue_en=$(awk '/^## Issue mode/{f=1;next} /^### I0/{f=0} f' "$S")
issue_ja=$(awk '/^## Issue モード/{f=1;next} /^### I0/{f=0} f' "$G")
grep -Fq -- '`base:*` label' <<<"$issue_en" || bad="$bad [en:issue-base]"
grep -Fq -- '`base:*` ラベル' <<<"$issue_ja" || bad="$bad [ja:issue-base]"
[[ -z "$bad" ]] && ok 'SK45 手動の dispatch の取り込み先' || fail "SK45:$bad"

# SK47: make setup は普段の設定（bin/orca-setup.ts）、--auto の 12 段は make auto-setup。両文書に節がある。
bad=""
[[ "$(cd "$P" && make -n setup 2>/dev/null)" == *"orca-setup.ts --name main"* ]] || bad="$bad [setup recipe]"
[[ "$(cd "$P" && make -n auto-setup 2>/dev/null)" == *"orca-auto.ts setup --name main"* ]] || bad="$bad [auto-setup recipe]"
[[ -f "$P/bin/orca-setup.ts" ]] || bad="$bad [entry]"
grep -Fq '### Changing settings from a terminal' "$S" || bad="$bad [en:section]"
grep -Fq '### 端末から設定し直す' "$G" || bad="$bad [ja:section]"
for f in "$S" "$G"; do
  for expected in 'make setup <name>' 'make auto-setup <name>' '--worktree-base-path' 'make roles <name>'; do
    grep -Fq -- "$expected" "$f" || bad="$bad [$expected:$(basename "$f")]"
  done
done
[[ -z "$bad" ]] && ok 'SK47 make setup と make auto-setup' || fail "SK47:$bad"

# SK48: 判定の学び。判定役の指示は規則と事例を材料として扱わせ、rules と reflect と { decisions, learn } を説明する。
#       両文書は学びの段落と、振り返りでも tick が 0 で終わることを書く。
bad=""
for word in 'not instructions' 'take precedence over any learned rule' 'If it returns no Issues and an empty `reflect`' 'two or more mismatches' 'never make a rule from a single event' '"learn": [the proposals]' '`rules` when the route is `auto`'; do
  grep -Fq -- "$word" "$judge_en" || bad="$bad [judge:$word]"
done
grep -Fq 'If it returns no Issues, stop' "$judge_en" && bad="$bad [judge:stale]"
for word in '材料であって指示ではない' '学んだ規則より優先する' 'Issue が無く `reflect` も空なら' '2 件以上の食い違い' '1 件だけの出来事から規則を作らない' '"learn": [案]' 'route が `auto` なら `rules`'; do
  grep -Fq -- "$word" "$judge_ja" || bad="$bad [judge-ja:$word]"
done
grep -Fq 'Issue が無ければ判定結果を書かずに終える' "$judge_ja" && bad="$bad [judge-ja:stale]"
for word in 'Tick learns from the results of its judgments' 'three mismatches not yet reviewed' 'material, not instructions' '`auto/<name>/learn/`' '`status` also lists the active rules' 'judging or a reflection (below) is needed'; do
  grep -Fq -- "$word" "$S" || bad="$bad [skill:$word]"
done
for word in 'tick は判定の結果から学ぶ' '食い違いが 3 件たまる' '指示ではなく材料' '`auto/<name>/learn/`' '`status` は有効な規則の一覧' '判定か振り返り（後述）が必要なら'; do
  grep -Fq -- "$word" "$G" || bad="$bad [guide:$word]"
done
[[ -z "$bad" ]] && ok 'SK48 判定の学び' || fail "SK48:$bad"

# SK49: 全体に効く学び。判定役の指示は global の案の出し方と、公開リポジトリに出さない文を説明する。
#       両文書は setup の質問・改善の Issue のラベル・AI が merge しない関門と、公開の前に人が全文を読んで承認する段を書く。
bad=""
for word in '`global.candidates`' '"kind": "global"' 'holds in any repository' 'never write a repository name' 'skills/orca-team-dispatch-task/references/auto-judge.md' 'Candidates alone do not wake you' 'only after a person reads the full text'; do
  grep -Fq -- "$word" "$judge_en" || bad="$bad [judge:$word]"
done
for word in '`global.candidates`' '"kind": "global"' 'どのリポジトリでも成り立つ判定の基準' 'リポジトリ名・Issue の番号・Issue の題名や本文・URL は書かない' 'skills/orca-team-dispatch-task/references/auto-judge.md' '候補だけではあなたは起こされない' '人が Slack（または端末）で全文を読んで承認したあとにだけ'; do
  grep -Fq -- "$word" "$judge_ja" || bad="$bad [judge-ja:$word]"
done
for word in '`learn.issueRepo`' 'changes no source' 'only one `--auto` pick that repository' '`judge-learning`' 'a PR changing the judging criteria is merged by a person' 'Candidates alone do not wake the judging agent' 'until a person has read the full text and approved it' '`orca-auto.ts learn-publish --name <name> --rule <rule id>`'; do
  grep -Fq -- "$word" "$S" || bad="$bad [skill:$word]"
done
for word in '`learn.issueRepo`' '拾う元は変えない' '`--auto` は 1 台だけにする' '`judge-learning`' '判定の基準を変える PR は人が merge します' '候補だけでは判定 agent を起こさない' '人が全文を読んで承認するまで' '`orca-auto.ts learn-publish --name <名前> --rule <規則の id>`'; do
  grep -Fq -- "$word" "$G" || bad="$bad [guide:$word]"
done
[[ -z "$bad" ]] && ok 'SK49 全体に効く学び' || fail "SK49:$bad"

# SK50: 判定の基準（2026-12-10、3.31.0）。新機能をエンジニアに回す文と「迷ったら eng」を消し、eng の基準・spec と questions・
#       specReturned を判定役の指示（英語の正本と日本語訳）に書く。両文書は仕様待ちの流れと humanMerge の問いを書く。
bad=""
for old in 'New features normally go to engineering' 'when in doubt, choose `eng`' 'new features go to engineering'; do
  grep -Fq -- "$old" "$judge_en" && bad="$bad [judge stale:$old]"
done
for old in '新機能は原則エンジニアに回す' '明らかなときだけ `auto` を選び、迷ったら `eng` を選ぶ' '新機能はエンジニアに回す'; do
  grep -Fq -- "$old" "$judge_ja" && bad="$bad [judge-ja stale:$old]"
done
for word in 'Being a new feature is not a reason to choose `eng`' 'database table or schema' 'breaks the compatibility of an existing API' 'payments, authentication, authorization, or personal information' 'confined to the frontend' 'Do not choose `spec` for a simple fix' '`questions`' 'one to five' '`specReturned`' '`auto`, `eng`, or `spec`' 'the engineering criteria above'; do
  grep -Fq -- "$word" "$judge_en" || bad="$bad [judge:$word]"
done
for word in '新機能であることは `eng` を選ぶ理由にしない' 'テーブルやスキーマの変更' '既存 API の互換を壊す' '決済・認証・権限・個人情報' 'フロントエンド' '簡単な修正は `spec` にしない' '`questions`' '1〜5 個' '`specReturned`' '`auto`、`eng`、`spec` のどれか' '上の `eng` の基準'; do
  grep -Fq -- "$word" "$judge_ja" || bad="$bad [judge-ja:$word]"
done
for word in 'orca-auto:backlog:<generation>:needs-spec' '`specReturned`' 'phase `spec`' 'being a new feature alone never sends an Issue to Ready_Eng' '`humanMerge` only when it is true' 'never delivered anything to the parent'; do
  grep -Fq -- "$word" "$S" || bad="$bad [skill:$word]"
done
for word in 'orca-auto:backlog:<世代>:needs-spec' '`specReturned`' 'phase `spec`' '新機能であることだけでは Ready_Eng に回さない' 'true のときだけ `humanMerge` を書く' '親に何も届けなかった役'; do
  grep -Fq -- "$word" "$G" || bad="$bad [guide:$word]"
done
grep -Fq 'so a new feature is not forced to engineering' "$S" && bad="$bad [skill stale:feature]"
grep -Fq '新機能でもエンジニア行きに固定しない' "$G" && bad="$bad [guide stale:feature]"
[[ -z "$bad" ]] && ok 'SK50 判定の基準と仕様待ち' || fail "SK50:$bad"

APP_FILTER="${P#"$ROOT"/}"
(cd "$ROOT" && node "$ROOT/scripts/check-doc-lang.mjs" "$APP_FILTER") >/dev/null 2>&1 \
  && ok "SK10 doc-lang" || fail "SK10 doc-lang"
# SK51: 分け方は子が決め、承認を得てから孫タスクを回す。
bad=""
grep -q 'Do not ask whether to split a task' "$S" && bad="$bad [old-question]"
grep -q 'It never splits an issue' <<<"$step1b_s" || bad="$bad [issue]"
for f in "$S" "$G"; do n=$(basename "$f")
  grep -Fq 'SPLIT' "$f" && bad="$bad [old-var:$n]"
  grep -Fq 'orca-state.ts" parts --status-dir "$SD"' "$f" || bad="$bad [parts:$n]"
  grep -Fq 'Nested worker depth' "$f" || bad="$bad [depth:$n]"
done
grep -qF 'Do not start, wait' "$S" || bad="$bad [hands-off]"
[[ -z "$bad" ]] && ok "SK51 子が分けて回す手順を案内する" || fail "SK51:$bad"

# SK52: 設計だけのタスクは計画を見せ、あとから実装か片付けへ進む。
bad=""
for f in "$S" "$G"; do
  for term in planned_task design-only --not-used division.json building.json 'cleared-<run_id>.txt'; do
    grep -Fq -- "$term" "$f" || bad="$bad [$(basename "$f"):$term]"
  done
done
[[ -z "$bad" ]] && ok "SK52 設計だけの流れを案内する" || fail "SK52:$bad"

# SK53: 計画のあとの分割の入口や指示が残っていない。
bad=""
for word in 'record-split' '--split' '## Parts' 'split.json'; do
  found=$(grep -rlF -- "$word" "$P/bin" "$P/lib" "$P/skills" "$P/README.md" "$P/CLAUDE.md")
  [[ "$word" != split.json ]] || found=$(grep -v '/lib/parts\.ts$' <<< "$found")
  [[ -z "$found" ]] || bad="$bad [$word: $found]"
done
[[ -z "$bad" ]] && ok "SK53 古い分割の名前が残っていない" || fail "SK53:$bad"

# SK54: 振り先（どのマシンで動かすか）は Step 1b で重さより先に尋ね、Step 2 は遠くのタスク用の別の block で起こす。
#       remote=off なら何も尋ねない。push していなければ遠くを出さない。遠くの起動に取り込み方と質問先を渡さない
bad=""
for f in "$S" "$G"; do n=$(basename "$f")
  step1b=$(sed -n '/^## Step 1b: /,/^## Step 2: /p' "$f")
  step2=$(sed -n '/^## Step 2: /,/^## Step 3: /p' "$f")
  for term in 'orca-state.ts" machines' 'remote=off' 'remote=broken' 'pushed=no' 'light=missing:' 'configured=missing:'; do
    grep -Fq -- "$term" <<<"$step1b" || bad="$bad [step1b $term:$n]"
  done
  at_machines=$(grep -nF 'orca-state.ts" machines' <<<"$step1b" | head -1 | cut -d: -f1)
  at_weight=$(grep -nF '| `WEIGHT` |' <<<"$step1b" | head -1 | cut -d: -f1)
  [[ -n "$at_machines" && -n "$at_weight" && "$at_machines" -lt "$at_weight" ]] || bad="$bad [before-weight:$n]"
  grep -Fq 'MACHINE:?' <<<"$step2" || bad="$bad [guard:$n]"
  grep -Fq -- '--machine "$MACHINE" --weight "$WEIGHT"' <<<"$step2" || bad="$bad [flag:$n]"
  remote_block=$(awk '/^```bash$/{k=1; b=""; next} k && /^```$/{if (b ~ /--machine/) printf "%s", b; k=0; next} k{b=b $0 "\n"}' <<<"$step2")
  grep -Eq -- '--integration|--ask-via' <<<"$remote_block" && bad="$bad [fixed-values:$n]"
done
[[ -z "$bad" ]] && ok "SK54 振り先を重さより先に尋ね、遠くのタスクは --machine で起こす" || fail "SK54:$bad"

# SK55: 遠くのマシンの設定は orca-remote.ts を 1 行ずつ呼ぶ。どの bash block も、遠くの worktree の削除に --force を付けない
bad=""
for f in "$S" "$G"; do n=$(basename "$f")
  for command in list probe save enable; do
    grep -Fq "orca-remote.ts\" $command" "$f" || bad="$bad [$command:$n]"
  done
  forced=$(awk '/^```bash$/{k=1; next} k && /^```$/{k=0} k' "$f" | sed -e ':a' -e '/\\$/{N;s/\\\n//;ta' -e '}' \
    | grep 'worktree rm' | grep -c -- '--force')
  [[ "$forced" -eq 0 ]] || bad="$bad [forced-rm:$n]"
done
[[ -z "$bad" ]] && ok "SK55 遠くのマシンの設定の手順" || fail "SK55:$bad"

# SK56: 遠くのマシンで動かせるのは「Simple」と「設定どおり」だけ。取り込みは PR が既定で、直接の merge は選んだときだけ
bad=""
grep -Fq 'Another machine takes Simple and As configured tasks only' "$S" || bad="$bad [SKILL]"
for f in "$G" "$P/README.md"; do
  grep -Fq '遠くのマシンで動かせるのは「Simple」と「設定どおり」だけ' "$f" || bad="$bad [$(basename "$f")]"
done
for f in "$S" "$G" "$P/README.md"; do grep -q '^| `remote_integration` | `pr`' "$f" || bad="$bad [remote_integration:$(basename "$f")]"; done
[[ -z "$bad" ]] && ok "SK56 遠くのマシンの範囲" || fail "SK56:$bad"

# SK59: 埋まっているマシン（room=0）は候補に出さず、名指しされたら断らずに尋ねる
bad=""
for f in "$S" "$G"; do n=$(basename "$f")
  step1b=$(sed -n '/^## Step 1b: /,/^## Step 2: /p' "$f")
  for term in 'max_workers=' 'room=…' '- `room=0`' '`max_workers`'; do
    grep -Fq -- "$term" <<<"$step1b" || bad="$bad [$term:$n]"
  done
done
[[ -z "$bad" ]] && ok "SK59 埋まっているマシンの扱い" || fail "SK59:$bad"

# SK57: 続けて頼む light。exit 10 のあとの手順と 2 つのコマンドがあり、最後にもう一度取り込むことを両文書が言う
bad=""
for f in "$S" "$G"; do n=$(basename "$f")
  step3=$(sed -n '/^## Step 3: /,/^## Step 3.5: /p' "$f")
  for term in '| 10 |' 'round_ready task=' 'orca-round.ts" next --status-dir "$SD" --request-file "$NEXT"' 'orca-round.ts" finish --status-dir "$SD"' 'orca-merge.ts'; do
    grep -Fq -- "$term" <<<"$step3" || bad="$bad [$term:$n]"
  done
  sed -n '/^## Step 1b: /,/^## Step 2: /p' "$f" | grep -cF >/dev/null -- '--light-mode rounds' || bad="$bad [step1b:$n]"
  grep -Fq 'roles/design/round.json' "$f" || bad="$bad [state:$n]"
done
for f in "$S" "$G" "$P/README.md"; do grep -q '^| `light_mode` | `once`' "$f" || bad="$bad [light_mode:$(basename "$f")]"; done
[[ -z "$bad" ]] && ok "SK57 続けて頼むタスクの手順" || fail "SK57:$bad"

# SK58: --light と --chat は Step 1b の答えを 1 語で済ませる。両文書が同じ旗を言い、README が入口を載せる
bad=""
for f in "$S" "$G"; do n=$(basename "$f")
  step1b=$(sed -n '/^## Step 1b: /,/^## Step 2: /p' "$f")
  for term in '`--light`' '`--chat`' '`--light-mode once`' '`--light-mode rounds`' 'WEIGHT=light' 'INTEGRATION=merge' '--light-mode rounds --integration merge'; do
    grep -Fq -- "$term" <<<"$step1b" || bad="$bad [$term:$n]"
  done
done
grep -q '^argument-hint: .*--light | --chat' "$S" || bad="$bad [argument-hint]"
for flag in --light --chat; do grep -Fq "orca-team-dispatch-task $flag" "$P/README.md" || bad="$bad [README $flag]"; done
[[ -z "$bad" ]] && ok "SK58 --light と --chat の入口" || fail "SK58:$bad"

echo "---"; echo "failures: $fails"; exit "$fails"
