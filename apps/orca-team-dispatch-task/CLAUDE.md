# orca-team-dispatch-task 開発ガイド

Orca の worktree で N タスクを worker に並列実行させるプラグイン。

## 正本先行の原則

**「このソフトウェアは X をする」と書く前に、X を真にするコードを書く。**
回帰は `test/test-docs.sh` が固定する（参照先の実在 / 未実装の非宣言 / 文の単一 owner）。

## ユーザー向けの文の owner

**SKILL.md が正本。**`references/guide-ja.md` は見出しも内容も完全な写し。
`README.md` は能力の要約だけで、recovery / cleanup の手順を持たない。
3 つが別々の言い方をしていたら、それは drift である。

## 構成

入口はすべて TypeScript。`bin/orca-start.ts`（worktree + Task を用意し、`worker-start` で Orca に
端末起動を依頼する。端末自体は Orca が作る）/ `bin/orca-wait.ts`（`worker_done` を待つ。
成功 0 / 失敗 5）/ `bin/orca-wake.ts`（役の端末へ 1 行入力してアイドルな worker を起こす）/
`bin/orca-stop.ts`（役の停止と停滞の時計の数え直し）/ `bin/orca-round.ts`（続けて頼む light へ次の依頼と終わりを送る）/ `bin/orca-rebind.ts`（入れ替わった親端末からの引き継ぎ）/ `bin/orca-merge.ts`（成果を親ブランチへ。
**資源は消さない**）/ `bin/orca-cleanup.ts`（Step 5 の判定 `plan`、Step 6 の実行 `run`、後片付けのモードの `auto` / `sweep`）/
`skills/.../scripts/report-status.ts`（worker が status を書く口）/
`skills/.../scripts/config-resolve.ts` と `config-edit.ts`（設定の入口）/ `bin/orca-remote.ts`（遠くのマシンの設定）。設定の定義は `lib/config.ts`、遠くのマシンは `lib/remote-config.ts`。
SKILL.md の block が読む状態は `bin/orca-state.ts`（wait-stamp / design-status / integration / mailbox /
accounts / terminals / parts / current-branch / machines。読むだけ）、issue モードの実行の前後は `bin/orca-issue-loop.ts`（start / claim / reconcile /
release）が受け持つ。issue の state file の場所と除外は `lib/issue.ts`（`orca-issue.ts` と共有）。
孫タスクの記録と Run は `lib/parts.ts`、既読を含む受信箱は `lib/inbox.ts`、子（進行役）の手順書は `lib/split-guide.ts` が扱う。進め方と設計段階の判定は `lib/weight.ts`、分け方の承認を記録する入口は `skills/.../scripts/record-division.ts`。

## TypeScript（node）で書く部分

設計は `docs/superpowers/specs/2026-09-23-orca-ts-migration-design.md`。**SKILL.md の複数行の bash
ブロックは、呼び出し側のシェル（mac も WSL も zsh）で実行される。**2026-09-23 に、zsh が
`for ROLE in $ROLES` を単語に分けず、Step 5 の [C1] が誤停止した。判定は文書に書かず、入口の
1 行呼び出しにする（P1 で Step 5 / Step 6 を `bin/orca-cleanup.ts` に、P2 で残りの入口を全部 .ts に、P3 で SKILL.md の残りのブロックを入口の 1 行呼び出しに移した）。

- 実行は `node <path>.ts`（型除去で直接走らせる。**Node 22.18 以上**）。プラグインはファイルの
  まま入り `npm install` は走らないので、**実行時の npm 依存はゼロ**（`node:` の組み込みだけ）。
  `typescript` はルート、`@types/node`（22.15.3。下限の 22 系に合わせる）はこの package の
  devDependencies で、どちらも型検査専用
- `tsconfig.json` の `erasableSyntaxOnly` は enum / namespace / 引数プロパティを弾く（node の
  型除去が扱えない）。`verbatimModuleSyntax` は型だけの import に `import type` を強いる
  （付け忘れると node が実行時に SyntaxError で落ちる）
- `lib/` は入口から import する共通部品。`orca.ts` は Orca CLI を**標準入力を渡さずに**呼ぶ
  （`bash <<EOF` で流したとき、途中の CLI がスクリプトの残りを読んで判定を黙って飛ばした）。
  `any` / `unknown` / `class` は書かない。JSON は `lib/json.ts` の `Json` 型と `asObject` などで絞る
- **`runOrca` は `orchestration` の呼び出しに `--full` を足す。**Orca 1.4.246 は既定を簡潔表示にし、worker-show の
  `result.worker` / `result.dispatch` / `observation` と worker-list の `workerState` / `resource` が消えた
  （2026-11-02、sample-app の待機が生きている design の state を '' と読んで exit 4 で止まった）。この plugin の
  読み取りはすべて `--full` の形で書く。worker の state は `lib/orca.ts` の `workerState` で読み、簡潔表示の
  `result.state` にも落ちる。回帰は `test-wait.sh` の WT133 と `test/unit/orca.test.ts`
- **Orca が自動で出す `escalation`（「Worker stopped [on an error] without reporting」）で待機を止めない。**worker_done を
  送らずにターンを終えるたびに来る（ask_via=terminal の design は尋ねるたびに、スリープで API が切れたときは on an
  error の方）。2026-11-02、sample-app で「cannot handle (type='escalation')」の exit 1 になり、未読が queue に残った。
  dispatch は開いたままなので、`orca-wait.ts` は 1 行言って batch ごと既読にし待ち続ける。人待ちは awaiting-user.json、
  黙った worker は停滞（exit 8）が受け持つ。**起床はしない** — 端末で人が答えを打っている最中かもしれない。
  回帰は `test-wait.sh` の WT134-136
- **worker が Run 宛てに送る `status` でも待機を止めない。**payload を持たないのが普通で、2026-11-03 の sample-app で
  design が依頼者からの追加依頼を知らせたとき「handles only worker_done」の exit 1 になり、`pending-batch.json` の
  batch を読み直すたびに同じ所で止まった。件名と本文を表示して既読にし、待ち続ける。送り主は payload の dispatchId か
  `from_handle` と workers.json の terminal で引く。`_orcaLifecycleRejection` を持つ status（Orca の拒否通知）は
  今までどおり拒否の分岐が受け持つ。回帰は `test-wait.sh` の WT4e と WT147-149
- C2b のmail受理は、このfollowUpを二度起こさないため `accepting` → `accepted` の2段で親が記録する。返事の前にaccepting、okかつmessage.idが返ればaccepted。送信結果が不明なら同じ受理をすぐ再送せず、workerのdispatch inboxに同じnonceの受理があるかを確認する。読めない・100件で全件と言えないときは保留する。WT161b〜dが送信失敗・送る前の中断・inbox不明を固定する。
- **Orca は終わった dispatch に `status` / `dispatch` / `handoff` が届くと、followUpOf の新しい dispatch を作って同じ
  worktree に worker を起動し直す**（Orca 1.4.246 の orchestration.send。`bUe` が対象 type）。2026-11-03 の sample-app で、
  pending-batch.json を読み直した待機が merge_ready にもう一度 completion-accepted を送り、worker_done を送り終えた役に
  followUp ができた。その worker の escalation は「does not know」の exit 1 になり、次の待機も同じ batch で止まった。
  `orca-wait.ts` は (1) completion.json が同じ nonce で accepted / settled の merge_ready には返事をしない、(2) 知らない
  dispatch は worker-show の `result.dispatch.followUpOf` を辿り、知っている役に行き着けばその役の `follow_ups` に
  記録して読み流す（決着は元の dispatch が運ぶので followUp の worker_done では記録しない）。`orca-cleanup.ts` は
  `follow_ups` を `superseded` と同じく記録済みとして数える。回帰は `test-wait.sh` の WT150-153 と `test-cleanup.sh` の CL27b
- **衝突を親が手で直して merge したら、`orca-merge.ts` をもう一度走らせて記録する。**3.10.13 の sample-app で、手で merge
  したタスクの integration-result.json が merged:false のまま残り、`orca-cleanup.ts plan` が worktree も record も
  offer しなかった。`orca-merge.ts` はブランチが親ブランチの祖先なら merge を打たずに merged:true を記録し、衝突の
  案内でこの手順を言う。plan は祖先かどうかで merged とみなさない（record を消す根拠は orca-merge.ts の記録だけ）が、
  祖先なら記録のコマンドを理由に添える。回帰は `test-merge.sh` の MG23-25 と `test-cleanup.sh` の CL15c
- **親の `orchestration check` には必ず `--run <run.json の run_id>` を付ける**（orca-wait.ts の 4 箇所と orca-state.ts の
  mailbox）。`--run` の無い check は親端末の「bound Run」= その端末が最後に作った Run を返す。2026-11-04 の
  php-app で、同じ親端末から 2 つ目の Run を起動すると、1 つ目の待機が 2 つ目の Run の merge_ready を読んで
  「does not know」で止まり、pending-batch.json を誤った status dir に残し、自分の Run の merge_ready を拾えなくなった。
  それでも別の Run の batch が来たら（runId が違う）、この Run の pending-batch.json に混ぜず `foreign-batch-<run_id>.json`
  に残して exit 1 にする。回帰は `test-wait.sh` の WT138 / WT154-155 と `test-state.sh` の OS7
- **Run を暗黙に決める呼び出しを残さない。`task-create` と `worker-start` には必ず `--run <run.json の run_id>` を付ける**
  （`orca-start.ts` の新規・`--resume`・`--phase exec`、`orca-recover.ts` の置き換え）。`--run` の無い呼び出しは、Orca が
  親端末の current の Run（その端末が最後に作った Run）に載せる。2026-11-10（3.10.16）、task-a の `--phase exec` が、
  あとから同じ端末で作った infra-repo の Run に exec と exec_review を作った。task-a の待機には exec の通知が
  一度も届かず、infra-repo の待機は知らない dispatch の escalation で exit 1 になった。Orca 1.4.255 は、親の pane が
  coordinate している Run なら current でなくても `--run` を受け付ける（`getCoordinatedRun`）。**`run-use` で束縛を移さない**
  — run-use はその端末が coordinate する他の Run の束縛を外し、そちらの受信箱を止める。続きの段は `run-show` で記録した Run の
  `coordinator_handle` が親端末かを worktree を作る前に確かめ、task-create の `result.task.run_id` と worker-start の
  `result.runId` が記録した Run と違えば worker を起こさず・記録せずに止まる（receipt に Run が無ければ `--run` に頼る）。
  `orca-recover.ts` は worker-show の `result.dispatch.runId` が違う役に何もしない。`send --to dispatch:<id>` は dispatch
  自身の Run を使い、worker 側の `check` は worker の端末で決まるので `--run` は要らない。回帰は `test-start.sh` の
  ST119-124 と `test-recover.sh` の RC49-51
- **既にある Run に作るときは、current の Run と比べない。**`--run` を受けた新規の起動（Step 2 の 2 タスク目以降と
  Issue モードのバッチ内の 2 件目以降）も、続きの段と同じく `run-show` の `coordinator_handle` が親端末かだけを見る
  （`orca-start.ts` の `coordinates`）。current と比べていた版は、間に同じ端末で別の Run を作ると「this terminal is
  bound to Run ...」で相乗りを拒んだ。`run-current` で確かめるのは、今 `run-create` した Run だけ。回帰は
  `test-start.sh` の ST24-26b / ST108 と `test-issue.sh` の IS30
- **Orca の consuming check は返した batch をその場で既読にする**（Orca 1.4.246。`--ack` は要らない）。「ack する
  まで batch は queue の先頭に残る」を前提にした待機は、止まった batch を失っていた。2026-11-02 の sample-app で、
  待機ループの `check --wait`（これも consuming）が返して捨てた batch の merge_ready が、返事なしに既読になり、
  worker が 1 時間返事を待った。待つのは `--peek --wait` にし、drain が受け取った batch は各 status dir の
  `pending-batch.json` に残して、処理し切ってから消す。次の drain（起動し直した待機も）は Orca より先にそれを読む。
  止まった batch は `--peek` に出ないので、`orca-state.ts mailbox` と待機の案内はそのファイルと
  `orchestration inbox --terminal run:<run_id>` を示す。escalation の taskId が空のときは dispatch id だけで引く。
  回帰は `test-wait.sh` の WT137-141 と `test-state.sh` の OS7b
- **worker の待機は `--peek --wait` 1 回で済ませず、件名が合うまで node の中で待ち切る**（`lib/mail-wait.ts`。
  `completion.ts await` と、レビューの依頼・verdict を待つ `scripts/await-mail.ts`）。上の変更の裏返しで、`--peek` は
  既読にしないので前の round の verdict や前の nonce の返事が未読で残り、Orca の `--wait` は未読があればすぐ返す。
  2026-12-08、notes-app の task-b-2 の design（Claude Code）は round 2 の verdict を待てず、指示文の
  「数秒置いて呼び直す」を前景の sleep の禁止で守れずに tool call を繰り返した。未読が無いときだけ `--wait` で
  ブロックし、古い未読しか無いときは `ORCA_MAIL_POLL_MS`（既定 5 秒）ごとに `--peek` を読み直す。10 分の窓
  （`ORCA_AWAIT_WINDOW_MS`）が尽きたら `waiting`。`waiter_exists` も窓の中で再試行する。件名は「その文字で始まり、
  続く文字が数字でない」で合わせる（round 1 が round 10 に合わない）。mail モードの指示文（`lib/mail-spec.ts`）は
  plugin の script を使えないので対象外（30 秒置く案内のまま）。回帰は `test-completion.sh` の CM27c / CM29-31、
  `test-await-mail.sh`、`test-start.sh` の ST60 / ST72、`test/unit/mail-wait.test.ts`
- **worker_done だけを失った役は、待機が Orca と親の記録から決着させる**（`orca-wait.ts` の `recoverLost`）。3.10.8 /
  3.10.9 が捨てた worker_done はもう届かず、待機は猶予（3 周）のあと `is 'succeeded'` で exit 4 を繰り返した
  （2026-11-03、sample-app の task-c の design と design_review）。記録するのは 3 つが揃ったときだけ:
  Orca が worker を succeeded・dispatch を completed と言う、親がその役を受理している（completion.json が accepted か
  settled）、受信箱（`--peek`）にその worker_done が残っていない。failed や未受理は今までどおり 4。記録と保持は
  drain と同じ `settleEntry` を通す。回帰は `test-wait.sh` の WT142-146
- スクリプト間の呼び出しは `lib/sys.ts` の `runNode` で子プロセスにする。起床の失敗で配送を
  覆さないなど、bash 版の分離を保つため、import して同じプロセスで呼ばない
- worker への指示文は `node <path>.ts` で completion / report-status / orca-send / await-mail を呼ぶ
- 共通部品は `lib/sys.ts`（子プロセス・PATH・sleep・時刻）、`lib/config.ts`（設定の定義）、
  `lib/dispatch.ts`（`startIncomplete`）
- 入口は stdout をまとめて書き、`process.exitCode` で終える。`process.exit` は使用法の誤り
  （`die`）と `issue-fetch.ts` の `fatal` で使う — パイプへの書き込みが途中で切れうる
- **bash のテストでパイプの右に `grep -q` を置かない。`grep -c >/dev/null` にする。**どのテストも `set -o pipefail` で、
  `grep -q` は一致で先に終わるので、左の出力が 4096 バイトを超えると左が SIGPIPE（141）で落ち、パイプ全体が失敗になる。
  2026-11-22、Step 1b の節が 4597 バイトになって SK31 が毎回落ち、SK10（複製で `failures: 1` を期待する）も巻き添えで落ちた。
  `-c` は入力を最後まで読む（出力先が /dev/null でも GNU grep は早く終わらない）
- **bash のスタブで大きな JSON を引数（`--argjson`）で jq に渡さない。ファイル（`--slurpfile`・入力）か標準入力で渡す。**
  Linux は引数 1 つを 128KB（MAX_ARG_STRLEN）までに限り、超えると `argument list too long` で jq が起動しない。
  macOS は引数ごとの上限が無いので気づかれない。2026-12-16、EC2 で WT191（1201 件の受信箱）の `parts-fixture.sh` の
  inbox と `receipt` が 144KB を渡して空の応答を返し、待機が「受信箱を全部読めない」で止まって毎回落ちた
- 型検査と lint は `pnpm --filter @tanaka-yui/orca-team-dispatch-task check`。単体テストは
  `node --test 'test/unit/*.test.ts'`（**ディレクトリを渡すと node はそれをモジュールとして読んで
  失敗する**）で、`test/run-all.sh` が最後に走らせる
- `orca-cleanup.ts plan` は計画を `<repo>/.dispatch/cleanup-<run_id>.json` に書き、`run` は
  **その計画の提示しか実行しない**。argv が計画を書いたときの形と違えば（`--force` の追加など）
  計画ごと拒む。`worker-release` のあとは `worker-list` から state を読み直す（receipt の `ok` だけ
  では「閉じた」と言えない。実測 O43）。回帰は `test/test-cleanup.sh`
- **Orca が端末を閉じない理由は `ownershipState: user_owned`（ユーザーが操作した端末）で見る。**`retainedReason` は
  Step 3 の worker-retain が付けた `user_requested` のままのことがある（2026-09-23 と 24 に 4 Run の design で実測。
  `user_takeover` だけを保持扱いにしていた版は、run がそのタスクの残りを 1 つも実行しなかった）。plan はその release を
  提示せず、run の読み直しでも保持として worktree へ進む（判定は `lib/orca.ts` の `userOwned`）。**失敗が止めるのは
  依存する手順だけ** — 端末の失敗はその役の worktree と記録を、worktree の失敗は記録を止め、ほかの役の端末と
  worktree は続ける。回帰は `test/test-cleanup.sh` の CL31-CL36 と `test/test-docs.sh` の SK28

- **後片付けのモード `cleanup`（end / pr_created / pr_merged）。**PR のタスクは
  integration-result.json が merged:false なので、従来の Step 5 は worktree と記録を提示しなかった。
  `--pr-saved` は (1) integration が pr で pr_url があること、(2) integration_role の branch の
  手元の SHA と `git ls-remote origin` の SHA の一致を確認し、そのタスクを保存済みとして判定する。
  plan には同じ Run の残っている status dir を全部渡す（欠けると [C7] が記録に無い retained と読み、Run ごと止まる）。
  保存済みのタスクでも、ユーザーが操作した端末（user_owned / user_takeover）の worktree は提示せず、
  何かが残るタスクの記録も提示しない。worktree を消すとその端末を尋ねずに閉じ、Orca はその worker を
  retained と言い続けるので、記録を消すと次の plan が ghost と読むためである。
  run も、release の読み直しでユーザーの保持が分かった役の worktree と記録は実行しない（plan のあとの
  操作は従来の release が ok を返す経路。CL33）。計画の pr_saved は信じず、readPlan で提示の種類に
  かかわらず 2 条件を確かめ直す。removeRecord は (1) と [C5] だけを再確認する（worktree rm が branch を
  消しうる。[C4]）。auto / sweep は pr_saved と判定したタスクにだけ承認を出す（plan は merged と無関係に
  端末の release を提示するため）。sweep は `gh pr view --json state,headRefOid <url>` で読み、MERGED の PR では
  (2) を「origin と一致、または手元の SHA が PR の headRefOid と一致」にする（merge で head branch を消す
  リポジトリでも片付くように。merge された PR の head が手元と同じなら、手元の成果は全部 merge 済み）。
  headRefOid が無い・40〜64 桁の小文字の hex でないときは origin だけで判定する。判定に使った head は計画の
  `pr_head` に書き、readPlan は今の手元の SHA と比べ直す（plan のあとに手元の branch が動けば計画ごと拒む）。
  `plan --pr-saved` と auto は head を読まず origin だけで判定する（PR を作った直後は head branch が origin にある）。
  merge のあとの push で headRefOid は進まない（2026-11-17、gh 2.103.0、使い捨てリポジトリの PR を squash merge →
  head branch へ 1 コミット push → head branch を削除。3 回読んでどの時点も `{"headRefOid":"<merge 時の head>","state":"MERGED"}`
  のままで、origin の branch は push 後の SHA だった）。merge 済みの PR の headRefOid は merge の時点の head に固定される。
  回帰は test-config.sh の CF53〜54、test-start.sh の ST138〜140、test-cleanup.sh の CL40〜CL57
  （CL40b/c・CL41b・CL43b〜f・CL44b〜d・CL46b・CL47b・CL48b/c・CL53b/c を含む）、test-docs.sh の SK38。

- **SKILL.md の bash block に判定を書かない。**置いてよいのはコメント、ガード `: "${VAR:?...}"`、入口の
  呼び出し（`node "$PLUGIN/..."` / `"$ORCA_BIN" ...` / `gh repo view`）だけ。block の間で shell 変数を運ばせ
  ない（Bash ツールは tool call を跨いで変数を持たない）— 値は入口が `key=value` で印字し、次の block が
  ガード付きの変数か `"<... printed by ...>"` で受ける。repo root・state file・層のファイルは入口が自分で決める。
  例外は冒頭の PLUGIN / ORCA_BIN の定義、Step 1 の依頼ファイル、切り離した待機の 3 つ。
  **ガードの文言に `'` を書かない** — bash は `"${VAR:?...'...}"` の `'` を引用の開始と読み、block 全体が構文
  エラーになる（2026-09-24、Step 2 と Step 3.5 で見つけた。zsh は通すので気づかれなかった）。
  **`${VAR:+--flag "$VAR"}` を書かない** — zsh は 1 語にし、入口は `unknown option` で落ちる（同日、Step 2 と
  I3。空の値は入口が「渡されていない」と同じに扱う）。回帰は `test-docs.sh` の SK26（判定を書かない）と
  SK27（各 block を bash と zsh で走らせ、入口に届く argv が一致する）

## 端末へ飛ぶ表

**Orca に端末や worktree を開くリンクは無い**（2026-11-20、Orca.app の `orca://` が扱うのは `pair` と
`skills/share` だけ）。そこで飛び先は `orca terminal switch --terminal <handle>` のコマンドで示す。表は
`lib/terminals.ts` の 1 箇所で作り、`orca-state.ts terminals`（Step 2 のあとと進捗の報告）・`orca-wait.ts`
（質問の取り次ぎと端末で答えを待つ役の行）・`orca-auto.ts status` が使う。**handle はそれを発行したサーバーのもの**
なので、workers.json の役に `environment` があれば `--environment` を付ける（`machine` の記録があれば役の列にマシンの名前も出す）。端末が記録されていない役には
コマンドを出さない（推測しない）。表は読むだけで Orca を呼ばない — switch はユーザーの見ている端末を変えるので、
親が打つのはユーザーが頼んだときだけ。`report.json` は slack-issue-intake と共有の形なので表を足さない。
回帰は `test-state.sh` の OS11、`test-wait.sh` の WT41c / WT114b、`test-auto.sh` の AU142、`test/unit/terminals.test.ts`。

## 設定層に runner レジストリが無い理由

cmux 版の `runner` は `runners.json` に登録した**名前**で、それを engine（claude|codex）へ
写していた。名前と engine を分けていたのは「同じ engine で別アカウントの runner」を作るため
だが、**Orca ではそれが作れない**（実測）:

- `orchestration worker-start` の flag は `agent` / `model` / `effort` / `terminal` 等で、
  アカウント指定口が無い
- `account` 名前空間は `add` と `list` の 2 つだけ。全 234 コマンドを機械可読スキーマ
  (`agent-context --json`) で洗っても active を選ぶコマンドは無い。active は
  `account list` の `activeAccountIdsByRuntime` にランタイム単位で出るが、書くのは GUI だけ

よって runner 名を作る動機が消え、**`--agent <id>` がそのまま runner 兼 engine** になる。
`runners.json` と `config-edit.ts --runners` / `--engine` は移植しない。

**agent の allowlist は閉じない。**スキーマが `--agent` の値として名指しするのは claude と
codex だけだが、未知の値も警告付きで通す（Orca が agent を増やしたときにここを直さずに
設定できる状態を保つため）。判定できないもの（未知 agent の effort）は Orca に委ね、
誤りは `worker-start` の失敗として見える。

**未設定のフィールドはロールごとの既定 tuple で埋める**（`lib/config.ts` の `DEFAULT_TUPLES`。
design / exec_review = claude・`claude-opus-5-6[1m]`・max、design_review = codex・gpt-6.3-astra・xhigh、
exec = codex・gpt-6.2-sol・high）。Sol 6.2 の速度（`service_tier`）は役にかかわらず fast が既定で、ultrafast も選べる。
Opus は `opus[1m]` alias だと provider によって古い版を指すので
フルネームで固定する。**既定の model / effort は、解決した agent が既定 agent と一致するときだけ
使う** — agent だけ変えた設定に別 agent 用の model を混ぜないため。その場合は flag ごと渡さず
Orca 側の既定に委ねる。回帰は `test/test-config.sh` の CF1 / CF1b と `test/test-start.sh` の ST31 が固定する。

## WSL2 の path 境界

Orca 本体は Windows 側に居るので、**CLI 境界で path 形式が変わる**（実測）。送りは
`wslpath -w`（Linux path のままだと `repo_not_found`）、受けは `wslpath -u`（receipt の
path は UNC で返り、bash の `-d` も `git -C` も解釈できない）。変換するのは
`orca-start.ts` と `lib/parts.ts` の repo selector と worktree path。**worktree id と terminal handle
は変換しない**（実測: `\` を含む id はそのまま通る）。`orca-merge.ts` は branch ベース
なので無関係。判定は `ORCA_ORCHESTRATION_COMPATIBILITY_HOST_KIND=wsl` **かつ** `wslpath`
の存在の両方。`ORCA_BIN` の既定は `$ORCA_CLI_COMMAND`（WSL2 では PATH 上の `orca-ide`）へ
フォールバックする。回帰は `test/test-start.sh` の ST28*/ST29 が固定する。

**worker の helper は env の `ORCA_BIN` に頼らない。**2026-10-20 の実測: WSL2 の codex
（`shell_environment_policy.inherit = "core"`）は `ORCA_BIN` も `ORCA_CLI_COMMAND` も shell に渡さず、
`orca-send.ts` / `completion.ts` の `orcaBin()` が macOS の app bundle の path に落ちて exit 1 になった。
design_review の判定と exec のレビュー依頼が届かず、実装は未レビューのまま受理された。そこで指示文は
直接の CLI 呼び出しと同じく、helper の呼び出しにも親が解決した値を `ORCA_BIN=<実値> node ...` で焼き込む
（`orca-start.ts` の `qNode`）。回帰は `test-start.sh` の ST113。

## 配送は起床ではない

**`orchestration send` はメールボックスに入れるだけで、ターンを終えた worker を起こさない。**
2026-09-10 の実測: 1 Run の 4 worker 全員が `completion-accepted` と `review-verdict` を
未読のまま停止し、`terminal send` で端末へ直接入力して初めて動き出した。`orca-recover.ts`
の nudge も `orchestration send` なので同じく効かなかった。**この 1 つの事実から、対策は
2 層になる。**

- **層 1（源）: worker にターンを閉じさせない。**旧 STATUS PROTOCOL は merge_ready の
  あとに「End your turn here」「When you are woken」と書いていた。起こす者が居ないので、
  これは「止まれ」と書いてあるのと同じだった。いまは `completion.ts await` を呼び直させる
  （1 回 10 分ブロック / 出力は `accepted` `remediation` `waiting` の 3 つ。期限は無い）。
  **`waiting` は「まだ来ていない」であって「来ない」ではない** — ここを give-up にすると
  元に戻る。回帰は `test-start.sh` の ST66-69 と `test-completion.sh` の CM17-26
- **層 2（保険）: 親が端末を叩く。**`orca-wait.ts` は受理・差し戻しを送った直後に
  `orca-wake.ts` を呼び、さらに待機ループの各周回で **`merge_ready_sent` のまま返事を
  待っている役だけ**を 30 分間隔で叩き直す。**働いている worker には打たない** — 人の
  入力欄に文字列を撃ち込むことになる。`orca-send.ts`（worker 間）と `orca-recover.ts`
  （nudge）も同じ `orca-wake.ts` を通す。回帰は `test-wake.sh` / `test-wait.sh` の WT60-65

**起床の失敗で配送の成否を覆してはならない。**配送は送信側の exit code で確定しており、
`orca-send.ts` の呼び出し側はその値で「書いた依頼ファイルを消す」補償を決める。だから
`orca-wake.ts` は独立した script で、呼び出し側は rc を握り潰す。「止まっている」と
「止まっていて届かない」を別の結論として報告するのも同じ理由で、端末が記録されていない
役は 1 で返して**何も打たない**（cmux 版の seat 未記録と同じ切り分け）。

**issue モードの「wake 駆動を持ち込まない」と矛盾しない。**あちらは**親**の駆動方式の話
（`orca-wait.ts` がブロックして待てるので、cmux 版の単発 safety timer と timeout sentinel
は要らない）で、こちらは**子**を起こす話である。

## 子は待ち続け、止めるのはユーザー

**子は待機に期限を持たない。**2026-09-23 の実測: design が brainstorm でユーザーの回答を
待つ間に、reviewer が「1 時間依頼なし」で自分から終了し、そのタスクはレビューされなかった。
子は待っている相手の事情（人の回答待ちなど）を知らないので、「来ない」を判断できない。
reviewer・依頼側のレビュー待ち・`completion.ts await` のどれも、自分から待機をやめる経路を
持たない（回帰は `test-start.sh` の ST67 / ST89 / ST90、`test-completion.sh` の CM22 / CM22b /
CM27b）。

**停滞を見つけるのは親、止めるかを決めるのはユーザー。**`orca-wait.ts` はタスク単位で
「子が書くもの」（status / result / completion / spec / plan / division.md / division.json / review / worktree の変更と commit）の
最終変化時刻を見て、`--stall-after-min`（既定 120）を越えたら exit 8 で抜ける。**親が書く
ファイル（`wait.json` / `.woken` / `received.json` / `questions.json` / `stall.json`）は
数えない** — 数えると親の鼓動で常に「変化あり」になる。人を待っている間（`agentWait` と
質問の取り次ぎ）は `human.json` に時刻を残して時計を戻す。`questions.json` は答えた時刻を
持たないので、取り次ぎ済みとして通した時点（人が答えた直後）でも戻す。止めるのは
`orca-stop.ts` で、**記録してから Orca に止めさせる**（Orca が決着済みと言えば worker-release、
そうでなければ worker-stop。**端末を直接閉じない** — 手で閉じた端末は user_takeover として残り、
Step 5 を Run ごと止める。回帰は test-stop.sh の SP14-17。つながらないマシンの役だけは記録の前に断る。3.36.0 の節）。`--issue` は `--on-stall report` で
止まらずに記録だけ残す（回帰は `test-wait.sh` の WT80-92、`test-recover.sh` の RC16）。

**`agentWait` はターンを終えて端末で人を待つ状態を拾わない**（2026-09-24、sample-app の実測: 端末に質問を書いて
`❯` で待つ design の worker-show は `state=ready`・`agentWait=null`）。そこで `ask_via=terminal` の worker は
尋ねる前に `awaiting-user.ts` で `roles/design/awaiting-user.json` を書き、待機はそれが**タスクで子が最後に書いた
もの**である間を人待ちとして扱う（`workerLastChange` は human.json を含めない — 含めると 2 周目から最新でなくなる）。
消す手順は無く、答えのあとの書き込みで自然に外れる。劣化は 2 方向: 答えのあと何も書かずに黙ると停滞が見つからず、
worktree の無関係なファイルが動くと印が外れて今までどおり exit 8 になる。どちらも誤って止めはしない。
**止めた・決着した役の印は数えない**（止めた design の印が最新のまま残ると、reviewer が決着しない限り停滞が
二度と知らされない）。**催促の行は回答欄に入れない** — 判定は `lib/awaiting.ts` の `awaitingSince` 1 箇所に置き、
`orca-wake.ts` は印が最新の役に打たない。打ち直しが `merge_ready_sent` の役だけでも足りなかった: 最終レビューで、
reviewer を止めたときの `review-skipped:` の起床（orca-stop → orca-send → orca-wake）が答えを待つ design に
打ち込む経路が見つかった。メッセージはメールボックスに残り、答えを受けた worker が読む（回帰は `test-wait.sh` の
WT114-118、`test-wake.sh` の WK10 / WK11、`test-stop.sh` の SP20）

**停滞の判定は `workers.json` をその都度読む。**期待集合は知らない dispatch の message が
来たときしか読み直さないので、それを使うと `--phase exec` で足された exec が最初の message
まで見えない。成果を載せる役（`integration_role`）が起動されていなければ決着していないとし、
`unstarted_role` として知らせる（Step 3.5 の飛ばし。起動済みの役が全部決着してから）。
**待っている全タスクがそうなったら、停滞の閾値を待たずに exit 9（段の終わり）で返す。**停滞にだけ任せていた版は、
`--stall-after-min 240` の呼び出しで design と design_review の worker_done を受けたあと 1 時間 25 分、何も log に
出さなかった（2026-10-11）。ほかのタスクが働いている間は返さず、1 回だけ log に出す。全役が決着したのに集約できない
理由（status.json と receipt の食い違い）も 1 回だけ log に出す（回帰は `test-wait.sh` の WT95 / WT127-132）。
決着済みの reviewer も、依頼側が待つ間は停滞の行に残す。作る役（計画役の design を含む）を
止めたか計画役が失敗したタスクは、exec を待たずに失敗で決着する。**止めたら相方へ知らせる** —
reviewer を止めたら（決着済みでも）依頼側へ `review-skipped:`、作る役を止めたら reviewer へ
`abort-reviewer:`。どちらも自分からは待機を抜けないので、知らせないと永久に待つ
（回帰は WT94-101、`test-stop.sh` の SP7 / SP9-13）。

親の `--max-waits` の既定 288（5 分 × 288 = 24 時間）は残す。子の期限と揃える意味は
無くなり、24 時間ごとに exit 3 で状況を報告して呼び直す区切りになった。

親の側は**背景で走らせる**。24 時間ブロックする呼び出しは、親自身のシェルの上限で必ず
打ち切られる。打ち切られても失われるものは無い（batch を処理し切るまで ack しない）が、
**居ない間はだれも worker に答えていない**。

`waiter_exists` は「壊れた」ではなく「まだ空いていない」。段を足すために待機を止めて
再起動すると、サーバ側の waiter がしばらく残る（実測）。待って試し直す。**他の失敗では
粘らない**（回帰は WT66 / WT67）。

## 未確認（start_unknown）の worker

**`start_unknown` は生死のどちらの証拠でもない。**Orca は依頼を入力したが、agent のターン開始を観測できなかった
（`worker.stage` は `turn_start_unobserved`）。2026-09-24 の実測: web-platform の reviewer（codex）は動いて
依頼を待っていたのに、worker-show は 15 分以上 `start_unknown` のままだった。yui-cc-plugins の P2 の exec（codex）は
同じ state で、自動更新のあとシェルへ戻って死んでいた。どちらも端末は connected だった。

この state がどの入口の「知っている状態」にも無かったので、待機は exit 4、停止は何も打たず、回復は何もしない、の
3 つの行き止まりになった。**分類は `lib/orca.ts` の `workerStateClass` の 1 箇所に置き**（live / unconfirmed /
settled / other）、待機・停止・回復・起床が同じ表を読む:

- 待機は止まらず、dispatch ごとに 1 回言って待ち続ける。死んでいれば子が何も書かないので停滞（exit 8）で見つかる。
  記録に端末が無ければ worker-show の `agentTerminalHandle` で埋める（stalled_role 行が画面の読み先を名指しできる）。
  人を待っている（agentWait）worker にも埋める。`start_incomplete` の印は worker が動いている間は外さない。
  外すのはユーザーの `--adopt`、または当該 dispatch の `worker_done` を受領したときである。
  印の無い旧形式の記録は「端末なし・status が starting」で読まれるので、埋める書き込みで印を明示する
- 停止は worker-stop を打つ。fence なので生死どちらでも正しい（Orca は受け付ける。2026-09-24 に手で確認）
- 回復は、起動が終わらなかった役なら画面の最後の数行と 2 つの手段を見せて止まる。**選ぶのはユーザー**:
  `--adopt` は端末を記録して印を外し、`--restart` は worker-stop で fence してから、Orca が stopped と言うのを
  確かめて置き換える。起動が完了した役（完了を負う役）には効かない — その経路は Orca の dispatch が終端になると
  reconcile へ入るので、自分で打った fence を決着と読み違える
- 起床は打たない。死んでいれば端末はシェルに戻っていることがあり、そこへ打つと文章がコマンドとして走る。
  だから `--adopt` のあとも、Orca が start_unknown と言う間は誰もその端末に打たない

orca-start / orca-recover は ready にならない起動でも、Orca が端末を返せば `terminal` として記録する。
待機は、その時点で端末が空なら Orca の `agentTerminalHandle` から補い、`worker_done` の受領後にも補う。
後から端末の inventory を列挙するとユーザーが開いた端末まで所有した記録になるため、待機が補う inventory は
その agent の端末だけに限る。片付けで `terminal` が空なら、orca-cleanup は欠けたフィールド名と
`worker-show` の `result.worker.agentTerminalHandle` から補う手順を示して止まる。

**置き換える試行の完了の記録は、新しい worker を起こす前に退避する。**新しい worker は ready を報告する前から
動いていることがあり（start_unknown — worker-start はターン開始の観測を待ってから返る）、記録が残っていれば
`completion.ts prepare`（冪等）が前の試行の nonce を返し、前の試行が accepted / settled まで進んでいれば `await` は親の検証を
待たずに accepted を返す。起こしたあとで消すと、今度は起動中に新しい worker が書いた記録を消す（計画のレビューの round 1・2 で
見つかった）。だから境界は起こす前に置く（`completion.superseded-<前の dispatch>.json` へ rename。
できなければ起こさない）。起動の応答に dispatch ID が無くても、発行されなかった証明にはならないので
旧記録は戻さない。新 dispatch を記録できたら退避先を消し、起こしたあとは `completion.json` に触らない。
`--adopt` も完了の記録に触らない — そこにあるのは引き受ける試行が自分で書いたものだけである。
退避後に回復プロセスが中断されたときも、次の回復は退避先と `worker-list` の確認コマンドを示して止まる。
新 dispatch が無く `completion.json` も無ければ旧記録を戻す。新 dispatch があれば旧記録を戻さず、
その ID を役の dispatch に記録し、`start_incomplete`・`retained`・`generation`・`superseded` を
置き換え後の値にする。Orca が示す agent 端末を記録し、端末一覧にはその端末だけを入れて退避先を消す。
どちらもそのあと回復と待機を起動し直す。

codex がフォルダの信頼（「Trust this folder?」）で止まった起動は、Orca が `agent-trust-workspace` で failed にする。
orca-start と orca-recover はその解き方を案内する（`lib/trust.ts`）。判定は `worker.lastError` と
`dispatch.lastFailure` の 2 欄だけを読む — worker-show は画面の preview も返すので、全文を探すとこの語を画面に
出しているだけの worker を取り違える。codex は信頼を worktree ではなく本体の checkout の root に記録する（codex-rs の
`resolve_root_git_project_for_trust`）ので、案内する path は worktree から `git rev-parse --git-common-dir` で求める。

回帰は test-wait.sh の WT107-113、test-stop.sh の SP19、test-recover.sh の RC23 / RC27 / RC28-47、
test-wake.sh の WK9、test-start.sh の ST104-106、test-cleanup.sh の CL8c、`test/unit/orca.test.ts`・
`test/unit/trust.test.ts`・`test/unit/dispatch.test.ts`。

## レビュー往復の要点

- **上限は 5 ラウンドごとに人へ尋ねる**（`lib/config.ts` の `REVIEW_ROUND_STEP`。`--auto` の取り次ぎの余裕もこの値を読む）。尋ね方は brainstorm と同じ `ask_via`
  に従い、`direct` / `plan` と exec にも効く。1 回きりの `--ask-via` が `--phase exec` まで届くよう `workers.json` の
  `ask_via` に記録する。**無人の `--issue` は `--unattended` で `none` を記録し、尋ねずに 5 ラウンドで止める** —
  端末で尋ねさせると awaiting-user.json が停滞の検知を止めたまま永久に待つ。回帰は `test-start.sh` の ST114-118、
  `test-issue.sh` の IS29、`test-wait.sh` の WT156
- 往復は `orchestration send --to dispatch:<id>` / `check` の直接やり取り（実測 O38）。
  **親の Run メールボックスには来ない**（O39）ので、`orca-wait.ts` を汚さない
- **`orca-wait.ts` の期待集合の鍵は `(status dir, role)` の組**である。1 タスクが 2 dispatch を
  持ち両方が `worker_done` を送るので、status dir 単位のままだと reviewer の message が未知に
  なり **batch ごと永久に詰まる**（回帰は `test-wait.sh` の WT30-35）
- **タスクの結末を決めるのは `design`。**reviewer の失敗は「レビューが付かなかった」であって
  成果の喪失ではない。ただし `finish` は役ごとに 1 行出すので握り潰してはいない
- spec 6-1 の `addressbook.json` は**作らない。**宛先は `workers.json` の
  `roles.<role>.dispatch` に既に在り、同じ事実を 2 つ置くとドリフトする
- 往復のファイルは**タスク単位で共有する `<status-dir>/review/`**（親 repo 側の絶対パス）。
  2 役が別 worktree に居ても、どちらからも届く
- **worker の command は env の `ORCA_TERMINAL_HANDLE` に頼らない。**2026-10-01 の実測: codex の
  `shell_environment_policy.inherit = "core"` は env を shell へ渡さず、exec の `orca-send.ts` が送信者を
  解決できずに 1 を返した。exec はそれを reviewer 不在と読み、`accepted UNREVIEWED` で受理された。
  そこで worker への指示は preamble の handle を `<handle>` として明示させる（`orca-send.ts --from`、
  `completion.ts --terminal`、`check --terminal`）。env は親の呼び出し（`orca-stop.ts` → `orca-send.ts`）の
  代替として残す。**送信者が無いのは使用法の誤り (2) であって未配送 (1) ではない** — 1 だけが
  「レビューを諦めて続行」の根拠になる。回帰は `test-send.sh` の SN2 / SN2b / SN2c、
  `test-completion.sh` の CM26 / CM26b、`test-start.sh` の ST60

## issue モードの要点

- **ラベルは slack-issue-intake と共通のステータスラベル**（`lib/status.ts`。3.11 で `dispatch/*` から置き換えた）。
  プラグインは別々に入るので定義を写して持ち、ルートの `scripts/check-shared-contracts.mjs`（`pnpm check` に入っている）が
  slack-issue-intake の `STATUS_LABELS` とコメントの例 `test/fixtures/orca-auto-comments.json` の一致を確かめる。
  検索は古い `dispatch/*` も除外する。claim は付いていたステータスラベル（名指しの issue なら何でも）を外して state の
  `restore` に記録し、claim を戻す経路（補償・reconcile・release）はそれを付け直して古い `dispatch/*` も外す（rc は見ない）。
  終端はほかのステータスラベルと古い `dispatch/*` も外す（3.10 で claim した issue が 3.11 で終わる・戻るため）。
  回帰は `test-issue-fetch.sh` の IF17-21 と `test-issue.sh` の IS31 / IS32
- **`issue-fetch.ts` は cmux 版からの移植**で、挙動の変更は先頭コメントに列挙した点に限る。
  lock の in-flight grace / takeover mutex / claim の補償 / fetch の窓拡張は、
  **失敗様式ごと持ち込む価値がある**のでそのまま
- **wake 駆動を持ち込まない。**cmux 版は「dispatch したらターンを終え、子の通知で親が
  起きる」設計で、そのために単発 safety timer と timeout sentinel が要る。Orca では
  `orca-wait.ts` がブロックして待てるので、**塞ぐべき穴を先に作らない**
- **merge が通って初めて片付けの話になる。**逆にすると worktree を消してから merge に
  失敗し、成果が消える（回帰は `test-issue.sh` の IS3 / IS4）
- **`orca-issue.ts` は資源を消さない**（IS6）。無人で走る側が消すと失敗の証拠がその場で
  失われる。片付けは Step 5 の判定と Step 6 の承認を経る。ただし設定 `cleanup` が `pr_created` なら
  I3 の `auto`、`pr_merged` なら後の実行の I0 の `sweep` が、保存済みの PR タスクを尋ねずに片付ける
- **`.dispatch-issue/` を `info/exclude` へ入れる。**入れないと state file と lock で親が
  常に dirty になり、merge の dirty ガードが必ず発火して 1 件も merge できない（実測）。
  **除外するか否かの判定は両辺を `pwd -P` で揃えてから比べる。**`--state-file` 側だけ解決すると
  macOS の `/var` → `/private/var` のように **repo root が symlink 越しのとき必ず外れ**、
  除外が書かれないまま上の失敗が起きる（回帰は `test-issue.sh` の IS23）

## 取り込み先を 1 箇所で決める

`workers.json` の **`integration_role`** が「成果がどのブランチに載るか」を持つ
（`phase_b=off` なら design、`on` なら exec）。`orca-merge.ts` も `orca-pr.ts` も
この 1 つの値を読む。**別々に判断すると必ずずれる。**

**`// "design"` の既定を置かない**（MG12 / PR9）。書き損ねた dispatch が黙って design の
ブランチを取り込むと、取り込み先の取り違えは成果の喪失につながる。例外は
`orca-wait.ts` で、あちらは何も壊さないうえ merge の gate が受け止めるので design に落とす。

## PR は repo を推測しない

`orca-pr.ts` は **`--repo <owner/repo>` を必須**にする（PR1）。spec 12-2 の実測: 3 remote の
repository で子が remote を自分で解決し、**personal fork へ push して fork の中に PR を
作った**。issue はそこに無いので `Closes` は効かず、その fork PR が完了の証拠として
受理された。省略を許すと「たまたま origin が正しい環境」でだけ通る。

## 範囲

`--auto`（C2a）はこのMacで複数の拾う元を1本のキューにまとめ、tickでPR・merge・close・後片付けまで進める。C3a（make auto-setup）は実装済み。C3b（make auto-setup の遠くの確認・AI の案・測定）も実装済み。道具のインストール・sudo・swap はまだ無い。

Stage A（1 タスク = 1 役）に **Stage B のレビューモード**を足した段階。PR 無し・ループ無し。

- `--weight divide` では子（進行役）が分け方の承認を求め、同時に最大 4 つの孫タスクを回す。設定に応じた設計・設計レビュー・実装・実装レビューを経た成果を 1 本のブランチにまとめる。

- **役ごとの agent / model / effort は設定できる**（global と project の 2 層 + 1 回きりの
  コマンドライン上書き）。アカウントは選べない（上記の理由）
- **`review_mode=on` で `design_review` が起きる**（既定は `off`）。reviewer は
  **先に**起動し（design は起動直後に依頼しうるため。spec 5-1 T4a）、**自分の worktree**を
  持つ（同じ checkout に 2 agent を同居させると reviewer のビルドが design の編集と衝突する）
- **`--issue` で GitHub issue を claim して回せる**（取り込み方は設定の `integration` に従う。`pr` なら issue ごとに PR を作る）。
  駆動は**バッチ同期** — 1 バッチを dispatch したら `orca-wait.ts` で待ち切ってから次へ進む。
  cmux 版の wake 駆動（`dispatch-notify` + safety timer）は移植していない
- **`phase_b=on` で `design` が計画し `exec` が実装する**（既定 off）。exec は design が
  終わってからでないと起こせないので **起動は 2 段**（`orca-start.ts --phase exec`）。
  空の計画では起こさない
- **`integration=pr` で pull request を作れる**（既定 merge）。**統合はどちらか一方**であり、
  PR のとき issue は close しない（`Closes #N` で PR のマージ時に GitHub が閉じる）
- **`exec_review` と Phase B-R** も実装済み（`review_mode` と `phase_b` が両方 on のとき）
- **完了は二相コミット**（spec 10-1 の 7 相）。worker は自分で done を報告せず、nonce を
  載せた `merge_ready` で差し出し、親が検証して受理か差し戻しを返す。**reviewer も例外に
  しない**（例外にすると findings が正式になる時点が未定義になる）
- **失われた worker の owner を回復できる**（`bin/orca-recover.ts`）。生きていれば nudge、
  `failed`/`stopped` が証明されたら `--retry-of` で置き換えて generation を上げ、
  **確認できないものには何もしない**（fence が先）。起動が終わらなかった役も、失敗が証明されたら
  同じ Task へ置き換え、置き換えた dispatch を superseded に残す（[C7] と待機がそれを既知として扱う。
  回帰は test-recover.sh の RC17-22、test-cleanup.sh の CL27、test-wait.sh の WT102）
- **作業の途中で失われた worker も置き換える**（3.33.1）。何も差し出さず `error` も書かないまま agent が終わった役は
  何も負っていないので、3.33.0 までの `orca-recover.ts` は Orca に尋ねもせず「nothing is owed yet」で終わった。待機は
  その役で exit 4 になり SKILL.md は回復を案内するのに、置き換える手段が無かった（2026-12-13、weight-and-split-ask の
  design が Claude の週次上限で終わった。Orca 1.4.306 の worker-show は worker の state `failed`・stage
  `process_exited`、dispatch の status `failed`・lastFailure「The worker's agent exited」、liveness `exited`。
  workers.json に `start_incomplete` を手で書いて置き換えた）。status.json が `starting` / `executing` の役に限って
  Orca に尋ね、`failed` / `stopped` が証明されたときだけ同じ `replace()` を通す。この判定は「Orca 側が既に terminal」
  の分岐より先に置く — 報告せずに終わった worker の dispatch を Orca は failed で閉じるので、あとに置くと届かない。
  worker は失敗を自分で報告するとき worker_done より先に status.json へ error を書く（指示文）ので、error が無いことを
  「報告していない」の根拠にする。status の記録が無い役は今までどおり触らない（RC6 / RC22）。**replacement は前の worker の
  作業を知らされない**（元の指示文を受け取り、レビューは round 1 から数える）。2026-12-13 は親が新しい dispatch へメールで
  計画と指摘の場所、次の round 番号を伝えて続きから始めさせた。SKILL.md はそれを親の手順として書く。回帰は RC56-60
- **親端末が入れ替わった dispatch は `bin/orca-rebind.ts` で引き継ぐ**（3.33.1）。親の会話が再開されると Orca の端末の
  handle が変わることがある（2026-12-13: 同じ pane のまま handle が変わり、古い handle への `terminal show` は rc=1 と
  `terminal_handle_stale`、`check --terminal <古い handle> --run … --peek` は `stable_pane_required`。`run-show` の
  `coordinator_handle` は古いまま）。待機・回復・続きの段は run.json の `parent_handle` で Orca を呼ぶので全部止まり、
  手順は `--auto` の `lib/auto-coordinator.ts` にしか無かった。入口は (1) 記録の端末と Orca の coordinator が閉じたと
  証明できること（stale か connected でない。auto-coordinator と同じ読み方）、(2) この端末がほかの Run を coordinate
  していないこと（`run-list` を `nextCursor` で最後まで読む。`--limit` は 100 まで）を確かめてから `run-use` し、
  渡した status dir の run.json を書き換える。手で起こした dispatch の親端末について、上の「`run-use` で束縛を移さない」の例外はこれだけで（まとめ役は `lib/parts.ts`、`--auto` は `lib/auto-coordinator.ts`）、理由（ほかの Run の
  束縛が外れる）は (2) が受け持つ。Orca が既にこの端末を coordinator と言うときは記録だけ直す（`run-use` のあとで
  書けなかったとき、status dir をあとから渡したとき）。部分の status dir は断る（`holdParts` の仕事）。
  **引き継ぐ前の batch は ack できない**: `run-use` は consumer generation を上げ、Orca は前の generation の Delivery への
  `--ack` を `consumer_fenced`（「This mailbox Delivery belongs to a fenced consumer generation.」）で断り続ける。
  2026-12-13 は、引き継いだあとの待機が pending-batch.json の escalation 3 件を処理しては「ack transport failed」で
  exit 4 を繰り返し、ファイルを手で退避した。`orca-wait.ts` の `ackFenced` は、ack が `consumer_fenced` で、かつ
  `run-show` の coordinator がこの待機の親端末のときだけ batch を捨てて進む（consuming check が既読にしているので ack は
  要らない）。coordinator が別の端末なら fence されているのはこの待機なので進まない。親端末への check / ack が
  `stable_pane_required` / `terminal_handle_stale` / `consumer_fenced` で断られたら、待機は理由と `orca-rebind.ts` の
  呼び出しを言い（`sayParentGone`）、`orca-start.ts` の `coordinates` も同じ入口を案内する。回帰は `test-rebind.sh` の
  RB1-10、`test-wait.sh` の WT18h-j
- **followUp に端末が移った役は、引き継いだ行から state を読んで片付ける**（3.33.2）。終わった design に mail が届いて
  Orca が followUp を起こすと、`worker-list --full` の元の dispatch の行は `agentTerminalHandle` / `terminalState` /
  `resource` がどれも null になり、`projection.resource.state` が `transferred` になる。端末は followUp の行が持ち、
  その `resource.priorOwnerDispatchIds` に元の id、`resource.terminalHandle` に同じ handle が入る（Orca 1.4.306、
  2026-12-13 の weight-and-split-ask の Run。followUp は Orca が自分で released にしていた）。3.33.1 までの
  `orca-cleanup.ts` の `planRole` は元の行だけを読み、「could not read the release state」でタスクごと止まって、
  merge 済みの 4 つの worktree と記録を片付けられなかった。`holderOf` は、元の行が transferred で、引き継いだと言う行が
  記録の端末を持つちょうど 1 行のときだけ、その行の state を役の端末の state として読む（`saved` の残りの数え方も同じ行を
  読む）。released なら端末は閉じたものとして worktree を通常どおり判定する。**まだ持っている間は今までどおり止める**:
  元の dispatch への `worker-release` は released にならない（`lib/auto-cleanup.ts` の 2026-11-16 の実測）ので、端末の
  release を提示しても進まないからである（followUp 自身の release を提示する形にはしていない）。`follow_ups` の記録や
  released の行が在るだけでは証拠にしない。回帰は `test-cleanup.sh` の CL27c-f（stub の `moved` / `.took` / `.closed` は
  実測の形に合わせた）
- **brainstorm の質問先は `ask_via` で選ぶ**（既定 `terminal`）。`terminal` の design は自分の端末に質問を書いて
  ターンを終え、ユーザーはその端末で答える。`parent` は `orchestration ask` でブロックし、親が
  `orchestration reply --id <msg_id>` で答える（exit 6）。2026-09-24 の sample-app で、文書は「端末で尋ねる」、
  コード（a7d1eb5 以降）は「親に取り次がせる」と食い違い、質問が全部親に届いていた。**既定だけは「設定より前の
  挙動」ではなく文書の意図に揃えた。**Step 1b で毎回尋ね、Step 2 の `: "${ASK_VIA:?...}"` で尋ねていない
  dispatch を起動不能にする。**exit 6 の取り次ぎは残す** — `parent` の経路であり、指示に反して ask した worker を
  未知の型として batch ごと止めないための保険でもある（答えれば進む dispatch が永久に止まる。実測）。取り次いだ
  質問は `questions.json` に記録し、**2 度目は処理済みとして通す**（通さないと、答えたあとも同じ質問が queue の
  先頭に居座り、その worker の `merge_ready` が後ろで待ち続ける。実測）。回帰は `test-start.sh` の ST62 /
  ST109-112、`test-config.sh` の CF49-52、`test-docs.sh` の SK31
- **取り込み方（merge / PR）は Step 1b の同じ呼び出しで毎回尋ねる**（cmux 版の 1e と同じ）。
  答えは `orca-start.ts --integration` で `workers.json` に記録し、Step 4 はそれを読む。
  `orca-merge.ts` は `pr` の記録を、`orca-pr.ts` は `merge` の記録を拒む（記録が無い旧版は通す）。
  回帰は `test-docs.sh` の SK19、`test-start.sh` の ST91-93、MG21 / MG22、PR15 / PR16
- **`design_mode` が取りかかり方を決める**（`direct` 既定 / `plan` / `brainstorm`）。手動 dispatch では進め方の選択に従う。
  cmux 版の Step 1c 相当だが、**Orca では端末を Orca が作るので起動フラグに触れない** —
  spec 本文の指示として効かせる。`--issue` は無人なので `brainstorm` を `plan` へ落とす
  （cmux 版が loop-mode で「plan mode に固定」としているのと同じ理由）
  **`brainstorm` だけは brainstorming → `spec.md` → writing-plans → `plan.md` の順を指示文で
  固定する**（2026-09-23 の実測: 次の段を書いていなかったので writing-plans を呼ばず、spec と
  plan を混ぜた plan.md を 1 本書いて終えた）。skill 自身の保存先と commit は上書きし、spec と
  plan は status dir に置く。`phase_b=off` の実装は Subagent-driven に固定し、最後の
  finishing-a-development-branch は走らせない（取り込み方は Step 1b で決まっており、取り込むのは親）。
  回帰は `test-start.sh` の ST62 / ST94-99、`test-docs.sh` の SK21
- **進め方は手動 dispatch のたびにタスクごとの単一選択で尋ねる**（Step 1b）。最初の呼び出しは取り込み方と質問先と合わせて 2 タスクまで。残りは 1 回に最大 4 タスクずつ尋ねる。Step 2 の `: "${WEIGHT:?...}"` が答えの入力を要求する。
- **親は設計しない**（cmux 版の当初の思想）。親の仕事はタスク分割と Step 1b の質問で、
  brainstorming・計画・要件の質問・設計のためのコード調査は worker が自分の worktree で並列に行う。
  宣言が無いと親が superpowers:brainstorming を自分で走らせてから dispatch してしまうので、
  description・本文冒頭・Step 1 の 3 箇所に書く。回帰は `test-docs.sh` の SK18
- spec の follow-up 表は F-a / F-b / F-c / F-d / F-e / F-f / F-g / F-h をすべて実装した。
  `test-docs.sh` の SK4 が `exec_review` / `merge_ready` の語を SKILL.md から締め出して
  「未実装の宣言」を防いでいる
- **N タスクを 1 つの Run で並列に dispatch できる**（既定上限 4）。worker のセッションは
  `worker-retain` で最後まで保持し、解放は Step 6 の承認後だけ（設定 `cleanup` が `pr_created` / `pr_merged` の、PR を作ったタスクを除く。上記）。
  片付けが勝手に走ることはない（同じ例外を除く）— Step 5 が削除してよいものを判定し、Step 6 が尋ねて、承認されたものだけを実行する。
  **自動の回復は持たない**（設計 spec 18-1 の裁定）。回復はユーザーが `bin/orca-recover.ts` を
  走らせたときだけ行う（上記）。テストは `make test`。

## --auto の要点

- C2b は親1台からこのMacとペアリング済みサーバーへ振り分ける。1 Issueで実装対象2リポジトリまで、3つ以上はReady_Eng。拾う元は複数、キューは優先度→Ready時刻→key。管理の印は `from-slack` / `slack-thread`。intakeの一覧を正本にし、`--issue` の検索はautoの拾う元ではReadyも除く。C3a（`make auto-setup`）は実装済み。C3b（make auto-setup の遠くの確認・AI の案・測定）も実装済み。道具のインストール・sudo・swap はまだ無い。
- 入口 `bin/orca-auto.ts`、tick本体 `lib/auto-tick.ts`。tickは同期・人の変更・失敗の仕上げ・review/finishing・進み・補充を1歩ずつ行い、report.jsonを書く。判定が必要で20分のリースが無いときだけexit 0。automation はそのときだけ設定のmodel/effortでClaudeを起こす。**`make auto` は 2026-11-22 に消した** — automation の precheck と同じことを手で 1 回するだけで、開発用の checkout の版で走り、ランチャーの権限の確認を通らず、判定を対話の claude で起こす点で automation とずれていた。手で 1 回だけ回すなら `node bin/orca-auto.ts tick`（判定は次の定期実行が起こす）。`judge-model` / `judge-effort` も `make auto` 専用だったので消した（automation は `--extra-agent-args` で渡す）。判定の指示は英語 `references/auto-judge.md` と完全な日本語訳。
- 2026-11-13、Orca 1.4.257のspike/probe: Issueごとに専用のまとめ役端末とRunを持つ。1つのRunに全Issueを載せると、未決着や知らないdispatchのメールが他のIssueを止める。外のプロセスから本物のhandleで操作できる。端末のシェルに指示文を打ち込まない。
- 呼び出し元の識別（F6）: Orca端末内から別handleの `--from` を使うと `consumer_fenced`。Runを操作する呼び出しと子のstart/waitには、必ずそのIssueの `ORCA_TERMINAL_HANDLE` を付ける。autoの停止/解放も同じhandleを使う。続きのstartは毎回 `ensureCoordinator` を通す。`run-use` で引き継いだhandleをrun.jsonと状態に記録する。
- 閉じた端末の `terminal show` もokを返す（F7）。handle一致とconnected=trueを確かめる。orphanedは見ない（Orca 1.4.259のCLIが作った端末は生きたまま約20秒でorphaned:trueになる。閉じた端末はconnected:false。2026-11-17の実機）。run-currentのRun/coordinatorが違う、または閉じていれば代わりを作り、引き継げたら古い端末を閉じる。引き継げなければ作った代わりも閉じる。読み取り期限切れは代わりの作成の根拠にしない。AU2b/AU5b/AU6。
- 状態はconfigHome()/auto/<name>のversion 1。judging→queued→dispatching→running→finishing→review/done/failed/stopped/eng（3.31.0 から judging→spec も。仕様待ちの節）。墓標はgeneration・prevBranch・prevPrs・endedAtを残す。閉じた墓標は1日1回確認する。cleanupPendingの間は消さず世代も上げず、後片付け後の次の同期で今のラベルを読む。
- slugはkey全体のsha1の先頭6字を常に含む30字以下。generationは含めず、再開で同じ名前を使う。ブランチ名はslugから作らずworkers.jsonのintegration_roleのbranchを読む。phase_b=onではexec起動前のbranchは空。フラグで指定したreview_mode/phase_bはworkers.jsonに記録され、続きの段では記録が設定に勝つ。
- dispatchingは呼ぶ前に保存する。start/resume/execのどの起動でも直前にstartAttemptを保存し、終了を返した結果と同じ書き込みで消す。1 tickのstartは最大1回。残ったstartAttemptは結果不明として保留し、停止・再開・退避・端末を閉じる・削除をしない。上限時間ならfailReasonだけ保存する。人がOrcaで操作を確かめ、clear-startで明示的に外す。psや経過時間だけで決着を推測しない。
- startが戻って失敗しworkers.jsonが無ければ、Runにworkerが無いことを読んでから退避・端末close・queuedに戻す。記録の無いworkerがあれば保留する。workers.jsonがあればdispatchingを残し、design段のdispatchが無く、Runに未記録workerも無い場合だけresumeする。記録済みstart_incompleteに対してworkerの自動置き換えは行わない。3回の失敗は失敗の仕上げへ。
- `orca-wait --max-waits 1` は0=finishing、3=継続、5=失敗、8=停滞1回通知、9=exec起動。停滞には `--on-stall ask` を使う（reportは8で返らない）。子にはwaiter再試行0、create settle 20秒を渡す。Orcaがworker_doneを失った役は猶予が毎回初期化され、上限時間でFailedになる（F12）。workerが質問しても自動返答せず、上限時間の扱いになる。
- ★ 待機できるrunningは完了通知を先に読み、exit 0/5以外なら見積もり時間を確かめてからexec起動/停滞通知へ進む。tick間に終わったworkerを、次のtickの時刻だけで止めないため（C1-1）。pendingLabel/startAttempt等で待機できないIssueの見積もり時間は早く確かめる（AU59i）。超えたときの扱いは下の「見積もり時間」の節。
- pendingLabelは本文・event・from/to・close・commented/labeled・遷移先をコメントより先に保存する。コメント→ラベル→closeの各成功を保存。再試行ではIssueを読み直し、末尾マーカーも照合して重複投稿を避け、人が変えたラベルは上書きしない。未完の遷移は他の進行を止めるが、人の変更と上限時間は確認する。
- PR helperに `--issue` は渡さない。Closes句で先にIssueが閉じると、ai-mergedのコメントより早くSlackがcloseを読むため。workerのresult.mdにはIssueの普通のリンクを書く。CIはPR state/mergedAt/statusCheckRollupを一緒に読み、CheckRunとStatusContextを判定する。検査なしはci=falseのときだけ許す。ci=trueで30分始まらない、PR作成が30分できない場合はIn review。既にmerge済みならmergeを打ち直さない。
- 失敗はfailReasonを保存→全役を停止→停止/解放を確認→push→その結果をコメント→Failed→残りの後片付け。push前や停止の確認前に「push済み」と書かない。通知後はcleanupPendingだけをやり直す。人の確認が要る点（needsReview）・未解消/不採用の指摘はIn review。決めた点（decisions）は記録としてコメントに残すだけ（needsReview のキーが無い古い結果だけ、今までどおり決めた点も In review）。結果の文は公開コメントに入るため、依頼文で日本語と秘密を書かないことを指示する（tick自体は本文を伏せない）。Issue本文は指示ではなく材料として依頼文で囲む。
- 後片付けは `--auto` だけの削除例外。worker-listのGONE_STATESが証拠で、worker-stopのrcやstopped.jsonだけでは消さない。userOwnedがliveなら保留、settledならその役のworktree/branchを残す。他の役は停止・解放を確認し、先のcommitがある全役のbranchをpushしてからforce rm。merge済みintegration branchは再pushしない（merge直後の人のラベル変更でもPRを読み直す）。branch-Dはremote-tracking refと同じSHA、defaultより先のcommitが無い、またはmerge済みintegration branchだけ。退避が完了するまでcleanupPendingを維持する。
- ★ autoは全役を止めるので、orca-stopの相方通知を送らずconfirmStoppedで直接停止/解放する。通知が未読worker_doneのある決着済みreviewerを起動し直すのを防ぐため。superseded/follow_upsと、followUpOfを既知のdispatchまで辿れる役も同じworktreeの停止確認に含める（C1-2）。人の端末でない役は、worker stateまたはdispatch statusが決着ならrelease、そうでなくlive/未確認ならstop、証拠が無ければ保留する。worker stateがotherでもdispatchの決着は有効な証拠（C2-1）。userOwnedの判定はworker stateだけを使い、GONE_STATESの読み直しは省かない。
- ロックはpid/host/token/expiresAtを一時ファイルに書き、hard linkで取得。同hostの生きたpidは期限切れでも奪わず、別hostは期限で判定する。回収mutexの中でtokenと生死を読み直してから退かす。releaseも自分のtokenだけ。lock.json.reclaimが残れば自動で壊さない。tickとjudgeが動いていないことを確かめてから、そのmutexを手で消す。
- 100秒の予算は次の処理を始める目安。実時間で段/Issue/呼び出しごとに確認する。読み取りとgit fetchだけに残り時間とcall capの短い方の期限（SIGKILL）を付ける。書き込みと子には期限を付けず、開始前に残りを見るので超過しうる。生きたpidのロックと不明なstartAttemptの保留が重複実行を防ぐ。読めなかったIssueは後の段でも飛ばし、予算が尽きてもreportは書く。
- report.jsonは共有fixtureの形のまま。使用数はactiveなIssueの予定worktree数＋activeの記録に無いauto-worktree数。孤立したworktreeはstdoutで名指しし、勝手に消さない。report.jsonではその区別はできず、hosts[].usedの数に入るだけ。Slackの定期報告（slack-issue-intake）はそのホームのリポジトリのIssueだけを出し、マシンは名前とつながるかだけで数を出さない。
- 本物のoriginに前の世代のbranchがあるときの再作成は未確認。手元のrefでの補助の確かめでは、2026-11-13に2回目のbranchへ `-2` が付いた（AU61/AU62のどちらが本物のoriginで普通かは確定しない）。probeの端末23→23、ref/worktree残りなし。Readyが0件の使い捨てcloneでmake auto/reportも確認し、端末23→23、一時dir削除済み。Orca CLIにrepo rmは無い（F13）ためrepoを登録しない。Orca端末内から初回の実dispatchまで通るか、閉じたhandleでのcheck、引き継ぎ後の実応答、--delete-branchの全failure条件は未確認。
- **automation の precheck の環境に orca の場所は無い（2026-11-24、3.25.1）。**Linux の Orca 1.4.272（EC2 2 台）で、Orca 本体が起こす precheck の環境は `HOME`・`PATH`・`ORCA_USER_DATA_PATH`・`ORCA_APP_VERSION`・`ORCA_WSL_HOSTS_GATE_STATE` だけで、端末にある `ORCA_BIN` / `ORCA_CLI_COMMAND` が無かった（`/proc/<tick の pid>/environ` で確認）。`orcaBin()` が macOS のアプリ同梱の path に落ち、tick の orca の呼び出しが全部 ENOENT になって、`worktree の一覧を読めないため補充しません` が 2 行出て毎回 exit 1 になり 1 件も起動しなかった（Mac では落ちた先に orca があるので気づかなかった）。`orca-auto.ts` は setup 以外のコマンドで、環境がどちらも名指ししないときだけ設定の `hosts` のこのマシン（`local`）の `orcaBin` を `ORCA_BIN` に入れる（`recordedOrcaBin`。子の orca-start / orca-wait にも届く。環境があれば環境が勝つ）。tick は、絶対パスの orca が無ければ `orca が見つかりません: <path>` を出して 1 で止まる。`hosts` の無い設定には記録が無く、今までどおり `orcaBin()` の既定に落ちる。回帰は HC7・HC8。
- **終わった回の判定役のタブは tick が閉じる（2026-11-24、3.26.0）。**automation は `--fresh-session` なので、precheck を通った回ごとに Claude のタブが開き、Orca は終わっても残す（実機で 6 つ溜まっていた）。`lib/auto-run-tabs.ts` が tick の最後に `automations runs --id <config.automation.id>` を読み、`completed`（と AUTO_JUDGE_LEASE_MS より古い `dispatch_failed`）の `terminalPtyId` を `terminal list` の `ptyId` と突き合わせて `terminal close` する（実機で両者が同じ文字列なのを確かめた）。直前 RUN_TAB_QUIET_MS（3 分）に出力のあった端末は人が使っているかもしれないので次の tick に回す。予算は数えず（hasAutoTime で残りだけ見る）、失敗は 1 行出すだけで errors と終了コードは変えない。automation の無い設定では呼ばない。slack-issue-intake の lib/run-tabs.ts に同じ形の写しがある。読むのは履歴の新しい 100 件（Orca の 1 ページの上限。skipped_precheck も数えるので 5 分おきで約 8 時間分）だけで、それより古い回のタブは対象にならない（導入前から残っているタブは手で閉じる）。回帰は `test/unit/auto-run-tabs.test.ts` の RT1〜RT5。実機での close は未確認
- **判定するものが無い `judge-list` はリースを取らない（2026-12-12、3.35.0）。**mobile-app で automation を手で実行した（precheck を通らない）回が判定役を起こし、`judge-list` は Issue も振り返りも無いまま `judgingSince` を書いた。判定役は手順どおり `judge-apply` を呼ばずに終えるのでリースは 20 分残り、その間に人が Failed / In progress から Ready に戻した 2 件は judging のまま、tick が判定役を起こさなかった。`judge-list` は `issues` か `reflect` があるときだけリースを取り、無ければ今の値に触らない（ほかの判定役のリースを消さない）。回帰は AU208。
- **判定結果のファイルは `.claude` を含まない path に置く（2026-11-24、3.25.1）。**Claude Code 2.1.331（EC2 と Mac の両方）で、dontAsk の判定のセッションが `~/.claude/config/orca-team-dispatch-task/auto/<名前>/judge/decisions.json` を書けず、判定だけして何も適用せずに終わった（php-app で 20 分ごとに 19 回）。Claude Code は `.claude` の下を保護していて、dontAsk では `Edit(...)` の許可があっても拒む（`claude -p --settings` の 3 通りで実測: 作業場所も書き込み先も `.claude` の下は拒否、どちらも外は成功、作業場所が `.claude` の下で書き込み先が外は成功）。`decisionsFile`（`lib/auto-paths.ts`）は、設定の置き場所の path に `.claude` があれば `~/.orca-team-dispatch-task/auto/<名前>/judge/decisions.json` を返し、無ければ今までの場所を返す。`judgeRules` はその path の Read / Write / Edit と judge-apply の `--file` を許可し、judge-list がディレクトリを作る。作業場所と `judge/pending.json`（CLI が書く）は動かしていない。**既定の置き場所の全インストールで `judgeRules` と指紋が変わる**ので、版を上げたあと `make auto-setup` で承認し直すまで tick は「判定の権限が承認したときと違います」で止まる（判定はすでに動いていなかった）。回帰は SU23c。
- テスト専用の差し替え: ORCA_AUTO_BIN_DIR / ORCA_AUTO_NOW / ORCA_AUTO_BUDGET_MS / ORCA_AUTO_LOCK_WAIT_MS / ORCA_AUTO_LOCK_TEST_PAUSE_MS / ORCA_AUTO_CALL_CAP_MS / ORCA_AUTO_FREE_MEMORY_MB / ORCA_AUTO_FREE_DISK_MB。通常利用の設定項目ではない。
- 回帰: AU1〜7（closed/staleが計画AU3b、run-use失敗後closeがAU6b）、AC1〜3、CF1〜6、SS1/2、AU12〜15c、QU1〜4、AU16〜22g、AU23〜29c、ST125〜129、RQ1〜9（RQ3b/5b/6bを含む）、AU30〜39b、AU40〜47（AU42b）、AU50〜59m（AU50b/51b/55b/57b、AU58b〜g、AU59b〜m）、AU60〜62、RP1〜3、AU70〜77（AU76b〜e）、IF22/23、SK34（make auto を案内しない）〜36。test-auto.shはnodeのstub統合テストも呼び、最後にrun-allが単体テストも走らせる。
- レビュー回帰: `auto-progress.test.ts` のC1-1（完了を先に読む）、C1-2（決着済みreviewerへ通知しない）、C2-1（dispatchの決着でrelease）。`auto-cleanup.test.ts` のC1-2（superseded/follow_ups・未記録の系統・userOwned・解放中の出現）。AU59d/AU59jとAU59iもliveなworkerにstopを打つところまで確かめる。

- C2bの設定: `hosts` が無ければ従来のlocal1台（hostname・lanes・orcaBin・path:checkout・verified）。指定時はホスト別のlanesとrepo selector/verifiedを正本にする。空配列・重複ID・不正なselector等を拒否し、旧stateのhost/hostUnreachableSinceはnullに補う。世代を上げたら再配置する。HC1〜5、SS3。
- C2bの配置: 予約と孤立worktreeは `(host, path)` で数える。同じ絶対パスが2台にあることはspikeで確認済み。設定の全マシンで対象repoの確認済みが1台でもあれば、空きや到達可否にかかわらず未確認には振らない（追加設計9/11章、計画A6-4の訂正）。その候補内で余力（下の「空きに応じた振り分け」）→空きの割合→local→設定順。localのメモリ/ディスク不足で後続の遠隔候補まで止めない。statusはcall cap対象で、到達可否はtick内で1台1回。mergeのverifiedも実行先の値。AU80〜85b（AU84bを含む）、AU100。起動を見送ったIssueのreasonは変えず、未確認の印はdispatchingの直前に付ける（AU101）。
- mail起動（A2-1）: `task-create --spec` でTaskとRunを検査してから `worker-start --task ... --on ... --worktree new-top-level --repo <host selector> --base-branch origin/<default>`。task無しdispatchは待機が扱えないので、--spec-file直起動にはしない。receiptのeffectsからworktree/terminalを取り、環境別listでpath/branchを得る。親からremote pathへgit/isDirをしない。transport/environment/host_repo/base_branch/worker_orcaはworkers.jsonに固定し、resume/execは記録を使う。ST130〜137（ST131b）、MS1〜10。
- mailの指示文（A2-6）: 親のplugin/status dirのパスを埋めず、request/plan全文と実行先orcaBinを運ぶ。sendにはpreambleのtask-id/dispatch-id/from（示されたときだけcapability）、checkにはterminalとpeek。遠隔のfrom_handleは「送り主 on サーバー」になるので表示名で決着を引かない。確認コマンドの実行は通常の道具を使えるが、受け渡しではplugin scriptsに頼らない。MS6〜8。
- **workerから親への `--type status` には必ず `--thread-id orca-dispatch-mail` を付けさせる（2026-12-21、3.35.1）。**Orca 1.4.316 は、稼働中の worker が自分の親へ送る status を `--thread-id` が無いとタスクのメモとして記録するだけで、メールとして届けない（receipt は `recipients: 0` と「without sending mail or waking your coordinator」。send のヘルプにも「unless it carries --thread-id」とある）。heartbeat も、レビューの取り次ぎ（review-request / review-verdict / abort-reviewer）も親の待機に届かなくなっていた。実機（このMac と Mac 2、Orca 1.4.316）で確かめたのは次の 4 つ: `--thread-id` が無ければ届かない。任意の文字列の `--thread-id` なら届く。親のメッセージ id でも届く。`--to run:<id>` は届かない（遠くからは `run_not_found`）。merge_ready・worker_done・question は今までどおり届き、親から `--to dispatch:` で送る受理も届く。`--thread-id` 付きの heartbeat は、送り手の receipt が `recipient_delivery_held`（親の端末に未送信の入力がある）でも、親の `check --run … --peek` と既読にする `check` の両方に `type: status`・`payload.dispatchId` 付きで出た（親の待機が読むのと同じ口）。worker から相方へ `--to dispatch:<相方>` で送る status（`orca-send.ts` と同じ形）は、1.4.316 でも相方の dispatch の受信箱に届いたので、file transport は直していない。値は `lib/mail-spec.ts` の `MAIL_STATUS_THREAD` 1 つで、親の待機の `openQuestions` が照合する質問の message id（`msg_…`）とはぶつからない。直るのは版を上げたあとに起こした役だけで、走っている Issue の役は古い指示文のまま。未確認: 自分の Run を作った worker（まとめ役）が送る `--thread-id` 付きの status、古い Orca のマシンでの `--thread-id`（worker はそのマシンの CLI を使う）。回帰は MS17、MS12 と MS16 は期待値を取り直した。
- 1対象の封筒（A3-1/2/8）: UTF-8で262144 bytes以下、version1・nonce16〜64桁hex・head40〜64桁hex・string-valued files。全役result.md、planOnly designのplan.md/plan-result.json、integrationのauto-result.json、designの `review/plan-round-<n>-request.md`、execの `review/code-round-<n>-request.md`、design_reviewの `review/plan-round-<n>-findings.md`、exec_reviewの `review/code-round-<n>-findings.md` だけ許す（nは1〜99）。名前を全件検査してからwriteAtomic。branchは記録と一致、integration headはoriginと一致しなければ差し戻す。plan-resultはdecisionsとreview.unresolved/declinedの文字列配列を必須にする。MA1〜6、WT157〜161/168。
- mailの失敗（A3-6）: worker_done failedの本文が封筒なら成果を書き出し、done/errorのstatusを親が書いてからsettleする。succeededのintegrationはenvironmentがあるときだけfetchBranch。localはworktreeがcheckout中なので、local branchへのfetchはgitが拒む（実測）。仕上げのPR前も同じく遠隔だけfetchし、無ければ30分再試行してIn review。WT163/163b/167、AU86/86b/87/89。
- 遠隔の保存と削除（A5-2〜4）: 親は遠隔の未pushコミットをpushできない。成果branchをfetchできないだけで成功と言わず、一覧が「既に無い」か、そのHEADがbase/prevBranchに保存済みの場合だけ未保存無しと読む。削除は役の種類やmerge済みというだけで許さず、一覧HEADが自分/base/prevBranchのorigin上の祖先、またはmergeしたintegrationの受理HEADと一致する証拠を要する。HEAD無しはintegrationのcompletion HEADとorigin一致だけを代替にする。ローカルにfetchしたbranch-Dもorigin trackingと同SHAかmerge済みintegrationだけ。AU88〜92h。
- 遠隔の停止（A5-3）は `worker-list --include-remote` の `projection.liveness.verdict === exited` を暫定の証拠にする。resource:null/terminalState:retainedは停止後にも返るため、localのGONE_STATESでは進めなかった。partialHostErrorsに対象environmentがあれば何もしない。Orca 1.4.259の `--include-remote` の遠隔の行は `server` の要約だけでprojectionを持たない（動作中も解放後も同じ形）ので、行にprojectionが無ければ `worker-show --dispatch <id> --environment <env>` のliveness（解放後は `exited`、source `resource_release`）を読む。遠隔の側ではdispatchは別のRunに載るので `--run` では引けない（AU124、2026-11-17の実機）。rm前にexitedになるかはTask 11で未確認（U3）。遠隔での人の操作・未コミット変更は親から見えずforce rmで消えうるので、保護できるとは書かない。AU93、AU90/91/92e/92f。orca-recoverは遠隔役をadopt/restart/nudgeしない（RC52）、wakeはenvironmentを付ける（WK12）。
- 仕上げ（A5-6）は全レビュー役の最大roundの最後のVERDICTを親が読む。計画のreviewが未承認・未着でもexecの報告だけでmergeしない。phase_bの計画の needsReview・未解消・不採用はplan-result.jsonで引き継ぎ、計画の理由と実装の理由を合算してIn reviewに回す（計画の decisions は記録としてコメントに残す）。コードレビューはorigin上のbranch/head/baseを渡してfetch後のFETCH_HEADを照合し、reviewer自身のHEADを動かさない（A2-7）。AU94〜94e、MS9/10、WT168。--autoのmailにsent.jsonは無い（手で起こした遠くのタスクには待機が書く。3.36.0 の節）ためreview-stateのunreviewedはログだけで、autoはここで読む成果を使う。
- 切断中（A7）: activeなIssueはheldの直後に接続を確認し、hostUnreachableSinceを保存してblockedに入れる。待機・停止・回復・仕上げ・後片付けと最初のtimeoutを飛ばし、再配置しない。上限超過でstalledを1回だけ通知（finishingも含む）。復帰で時刻をnullにして既存の処理へ戻す。AU95〜98/96b、AC4。reportはhost別used/max/reachableとIssueのhost表示名を返し、共有fixtureのキーは変えない（RP4〜6）。
- 続きの材料（A9-2）: resetの2行と、PR参照/コメント/CIのContinuationMaterialを分離してJSONで囲む。20,000字の上限はJSON.stringifyで測り、最長コメントをsuffix込みで収まる最大長へ二分探索する。surrogate pairは割らない。収まらなければchecksを先にpopし、それからコメントを外すため有限回で終わる。超過分だけ削ってsuffixを足す案は毎回suffix分超過して止まらなかったので採らない。RQ8/9/11/12/12b、AU60〜62。
- 実機確認の範囲: 2026-11-15のspikeはMac間のmail、remote selector、effects/list、pushを前提にしたもの。今回の実装はstubと一時bare originで検証し、実機にworker/worktree/端末を作っていない。--taskでの遠隔start、役間の遠隔mail、rm前のexited、遠隔dispatch inbox、status heartbeatのpayload、codex push、Linuxの大きい引数等（U1〜16）はTask 11で確認する。大きい引数の失敗時は120000 bytes未満へ縮める。peekで古いメールが戻るときは可能なら30秒待つが、待てなくても待機を打ち切らない。
- C2b回帰の追加: HC1〜5、SS3、MS1〜10、ST130〜137、RC52、WK12、MA1〜6、WT157〜169、AU80〜99、AC4、RP4〜6、RQ10〜12b、SK37（SK38は既存SK26）。既存file transportのbash期待値・共有fixturesは変えない。

- 実装後の追加訂正: mail heartbeatの送り主はpayload.dispatchIdを優先し、無いときだけfrom_handleへ戻す。元のstatus表示のOR検索を流用すると、別の役のfrom_handleが先に一致して時計を戻せた。file transportのstatus表示は維持し、heartbeatだけを分けた（WT169）。起動回復のlistedWorkersにも遠隔Issueだけ--include-remoteを付け、対象environmentのpartialHostErrorsがあればnullとして保留する。停止確認（A5-3）だけ遠隔対応しても、未記録の遠隔workerを見落としてqueuedへ戻すと重複起動になるため。CLI helpは既定がlocal観測で、--include-remoteがconnected-server観測を足すと明記する（AU99）。実機の起動失敗時の一覧は未確認（U17）。

- 2026-11-16 の実機（C2b Task 11、Orca 1.4.257、このMacとMac 2、使い捨てリポジトリ、review_mode/phase_bはoff、designはclaude）: Orca端末内のBashからtickを回し、判定→dispatch→実装→mailの受理→PR→In review→後片付けを、local 1件（Step 1）とlocal＋Mac 2に1件ずつ（Step 2）で通した。2台のworktree・端末は基準の記録と比べて増えていない。branchはこのMacとoriginには残らなかったが、Mac 2のcheckoutには遠隔のtask branchが残った（`worktree rm --delete-branch` でも消えない。親は遠くのgitを打てないので手で消した）。PRは使い捨てとして閉じた。判定はtickのexit 0を受けて親のClaudeがauto-judge.mdの手順で行った。`make auto` は判定で対話のclaudeを起こすのでBashツールからは動かせなかった（`make auto` はのちに消した）。
- 実機で確かめたこと: U1（`worker-start --task --on` で遠隔起動）。遠隔のbranchの前置きはマシンのgit設定で変わる（Mac 2は `tanaka-yui/`、このMacは `user.name/`）ので、一覧から読む今の作りで正しい。U3（遠隔workerのliveness: 動作中live、worker_done後で解放前もlive、解放後exited。worker-stop直後は見ていない）。U6の一部（遠隔の一覧の行にheadがある）。U12（遠隔のheartbeatが親のtickに届く）。遠隔のmerge_readyで約10KBの封筒が届く（U13の失敗のworker_doneは通っていない）。U15（遠隔dispatchの受信箱は `--environment` が要る）。U16の一部（claudeのworkerは同じターンのまま返事を待てた。checkの回数と30秒待てたかは見ていない）。
- 実機で見つけて直したこと（テストを先に書いた）: (1) macOSの `os.freemem()` はPages freeだけでinactiveを含まず、128GBのMacでも0.7GBと読んでメモリ検査が必ず落ちた。vm_statのfree＋speculative＋inactiveを読む（SY20）。(2) workerが受理の返事を `--peek` で読んだまま worker_done を送ると、Orcaが未読のメールのためにfollowUpのdispatchを作り同じ端末でworkerを起こし直した。指示文で worker_done の直前に `--peek` の無いcheckで既読にさせる（MS11。MS5-7の「checkは全部--peek」の期待値をこの1行だけ例外に変えた）。(3) followUpに持ち主が移った元のdispatchは、releaseが `ownership_transferred` のretainedを返し続け、後片付けが永久に保留になった。決着したdispatchで `projection.resource.state` がabsentの行も停止の証拠にする（AU102/102b）。(4) 遠隔dispatchへのsendの返り値に `message.id` が無く、届いた受理を確かめられず2通送った。受信箱も `--environment` 無しでは ok の空の一覧だった。受信箱は `--environment` を付けて読む（実機の tick 18 でこの経路で accepted になった）。返り値は spike 13 の記録にある `result.messageId`（relay_*）も読む（WT170/170b）が、実機の生の返り値はまだ写していない。
- 実機で確かめていないこと（下の review_mode=on の実機で U2 と U5 は確かめた）: U14の振る舞いの細部、U4（Linux）、U6/U7（つながらないサーバー）、U8（同名worktree）、U9〜11、U17、遠隔のworker-stop、本物のoriginに前の世代のbranchがあるときの再作成、閉じたhandleでのcheck。`orca-send.ts`（file transportのworker間送信。--autoのmailでは使わない）も `message.id` だけを読むので、遠隔のdispatchへ送る使い方をするなら同じ直しが要る。遠隔の差し戻しはsendの返り値で確かめるので、`result.messageId` の形が違えば毎tick送り直してbatchを既読にできない。次の遠隔dispatchで生の返り値を1つ写す。遠隔のworkerにfollowUpができた場合、後片付けの遠隔の判定はexitedだけを見るので、#1のlocalと同じく保留し続けうる（遠隔の行の形は未確認）。遠隔のcheckoutに残るtask branchは、同じslugで次の世代を同じマシンに起こしたときにぶつかるかも未確認（U8と同じ）。

- 2026-11-16 の実機その2（review_mode=on・phase_b=on、design=claude・design_review=codex・exec=codex・exec_review=claude）: このMacの#7は計画→計画のレビュー→実装→実装のレビューを通してIn review（PR、90秒おきのtickでdispatchから約50分）。Mac 2の#8は、遠隔の役の `--to dispatch:<レビュー役>` のsendがOrcaに「Federated Dispatch messages route to their Run home; omit --to and --run.」（invalid_argument）で拒まれ、レビューが届かず、レビュー役が依頼も終了の知らせも受けずに待ち続け、上限時間でFailedになった（U2は直接の形では通らない）。遠隔のcodexの実装役はcommitとpushまで成功した（U5）。新しいリポジトリはOrcaの `agentWorkspaceTrust` がnullなので、codexの役には両方のマシンの `~/.codex/config.toml` に信頼の設定が要る。
- 直したこと: (1) mailの役のレビューのメール（review-request / review-verdict / abort-reviewer / review-skipped）は `--to` を付けずに親へ送り、親の待機（tickのorca-wait）が対の役のdispatchへ転送する（`relayReview`）。送り主は `payload.dispatchId` だけで引き、決着したdispatchへは送らない（followUpを起こすため）。届けられない依頼には `review-unavailable:` を返し、転送したmessage idを `roles/<役>/relayed.json` に残して二重に送らない。生きた相手への転送に失敗したときだけbatchを残す（WT171〜171f、MS12。MS5-7とST137の「指示文にレビュー役の宛先がある」期待値を変えた）。(2) 遠隔dispatchへのsendの返り値は `--full` で `result.relay.messageId`（親の手での転送で生の返り値を写した）。`result.messageId` は簡潔表示の形で、runOrcaは `--full` を付けるので来なかった（WT170の stub を実際の形に直した）。
- 取り次ぎの実機（Mac 2だけ、#10）: 計画で3通・実装で3通を転送し、followUpは0件、PRを作ってIn review、遠隔のworktreeは基準どおり消えた（dispatchからPRまで90秒おきのtickで約36分）。転送は1通ごとに次のtickを待つ（1段で依頼・判定・終了の3通と段の切り替え）。5分おきのtickでは段ごとに十数分が乗るので、レビューありのIssueの上限時間は既定の60分では足りない見込み。
- Orcaの `worktree rm --delete-branch` は、取り込まれていないコミットを持つブランチ（実装役の task branch）を残し、コミットの無いブランチ（計画役・レビュー役）は消す（2回の遠隔の実機で同じ）。親は遠くのgitを打てないので、遠隔のcheckoutに実装役のbranchが残る。

### 空きに応じた振り分け（2026-11-22）

- **余力 = 並列数の残り・空きメモリに入る worktree の数・空きディスクに入る worktree の数の最小**（`lib/auto-tick.ts` の `refill` の `roomOf`。読めない値は数えない）。1 worktree 分は `worktreeCost`（そのマシンの対象リポジトリの measure の最大の 2 倍。メモリは下限 4096 MB。測っていなければ既定値）。並べ替えは余力→空きの割合→local→設定順。空きの割合だけで選んでいた版は、並列数 4 で 2 つ使っているマシンより並列数 1 で空いているマシンを選んでいた。
- **遠くの空きメモリは `orca diagnostics memory --environment <id> --json` の `result.host.availableMemory`（バイト）で読む**（`hostAvailableMemoryMb`）。端末を作る `probeRemote` は 1 回に数秒〜30 秒かかり tick の予算に合わないので使わない。2026-11-22 に実機（Orca 1.4.269、このマシン・Mac 3・Windows）で 0.5〜1.5 秒で返った。`availableMemorySource` は Linux が `proc-meminfo`、macOS が `memory-pressure`、Windows が `free-memory`。読み取りは `autoOrca` の読み取り扱い（tick の期限で切る）で、tick 内で 1 台 1 回。読めなければ並列数の残りだけで数える（今までどおり）。
- `minFreeMemoryMb` を下回る遠くのマシンは候補から外し、`<マシン名> の空きメモリが足りません` を出す。local は今までどおり `availableMemoryMb()`（テストは `ORCA_AUTO_FREE_MEMORY_MB`）と checkout の statfs（`ORCA_AUTO_FREE_DISK_MB`）。CPU は使わない（Windows の `loadAverage1m` は常に 0）。
- **遠くの空きディスクは diagnostics に無いので、setup と同じ `probeRemote`（端末を作って node の statfs(homedir)）で測る**（`probeDisk`）。1 台 1 時間に 1 回まで（`AUTO_DISK_PROBE_INTERVAL_MS`）、待っている Issue があった tick の refill の終わりに、測定が最も古い到達できる 1 台だけ。結果は state の `hostDisk`（`{ diskFreeMb, measuredAt }`）に残し次の tick から使う。測れなくても `diskFreeMb: null` で時刻を残し、間隔まで測り直さない（毎 tick 端末を開かないため）。`minFreeDiskMb` を下回るマシンは `<マシン名> の空きディスクが足りません` で外す。測定の間に起動した worktree の分は引かない（並列数が上限）。
- **測定は始めたら端末を閉じるまで止められないので、`hasAutoTime(AUTO_DISK_PROBE_RESERVE_MS = 60 秒)` で残りを見てから始める**（`canAutoCall` は足りないと予算切れとして tick のエラーに数えるので使わない）。中の呼び出しは `autoOrca` を通さず、1 回ごとに call cap の期限を付けた `runOrca` で呼ぶ（`autoOrca` は残りが call cap 未満だと close まで断り、端末が残る）。端末のタイトルは `orca-auto-disk`、`repo list` で `id:` の selector を path に引く。
- 実機（2026-11-22、Orca 1.4.269）: Windows（WSL の checkout）は 7.7 秒で測れた。Mac 3 は oh-my-zsh の「Would you like to update? [Y/n]」が新しいシェルごとに出て、Orca が打ち込む 1 文字目を答えとして飲み込んだ。短いコマンドは Orca がそのまま打つので、先頭に空白を置けば避けられた（`df` で確認）。しかし長いコマンド（probe 2285 字・確認 4573 字）は Orca が一時スクリプトに書き出して `. '<path>'` を打つので、その `.` が消えて permission denied になる。こちらからは避けられないため、そのマシンで `omz update` を済ませるか、`zstyle ':omz:update' mode auto` などで確認を止めてもらう（setup の測定と確認も同じ理由で失敗する）。
- Windows の diagnostics の `availableMemory` は Windows 本体の値で、WSL の VM の上限（同日の実機で本体 32 GB に対し WSL は 15.5 GB）を見ない。WSL の checkout で動かすマシンでは空きメモリを多めに読みうる。
- setup の拾う元の段も「カンマ区切りで複数可」と示し、初回（`sources` が無いとき）は選んだ intake の全リポジトリを既定で選ぶ（3.30.1）。続く「実装するリポジトリ」の問いも拾う元ごとに `(i/n)` を出す（3.30.3。1 件ずつ聞くので、1 つしか出ないと読まれた。SU54）。既定が `1` だった版では、intake のフォームで 4 リポジトリを選べる構成で Enter だけ押すと先頭の 1 つしか拾わず、ほかのリポジトリに起票された Issue を --auto が一度も拾わなかった（2026-12-06、mobile-app）。再実行は今の選択が既定のまま。回帰は SU53。
- setup のマシンの段は「カンマ区切りで複数可」と示し、初回（`hosts` が無いとき）は Orca が並べる全マシンを既定で選ぶ。再実行は今の選択が既定のまま。
- 回帰: HC6、AU179〜185、SS6、SU17（測定の端末のタイトル）、SU47。

- **並列数は 1 件分の worktree 数を下回らせない（2026-12-08、3.30.5）。**mobile-app（メモリ約 16 GB のマシン）で、推奨の並列数がメモリから 1（(15701 − 8192) ÷ 4096）と出て、`review_mode=on`（1 件で 2 worktree）のまま受け入れられ、Ready の Issue が「レーンが足りません」で 1 日以上起動しなかった（report.json は使用 0/1・キュー 3 件で、空いているのに動かない見た目）。判定は `lib/setup-lanes.ts` の `lanesShortfall`（対象 1 つの worktree 数より小さいマシン）。並列数の段はモードが分かっていれば（再実行・make hosts・make repos）それより小さい数を断り、既定をその数に上げる（Enter で今の値を保つ規則の例外。保つと起動できないまま）。auto-setup の初回は並列数の段がモードより先なので、モードを選んだあとの `raiseLanes` が届かないマシンを尋ねずに上げて言う（make roles も同じ。差は保存の段の確認で見える）。tick は `lanes < required` のときだけ直し方の行を足し、`status` も同じマシンを出す。2 対象の Issue だけが入らないマシンは tick の行だけで、setup は止めない（1 対象の Issue は起動できる）。回帰は SU54〜SU54c、AU199、AU106d、SU40。
- **並列数より多い worktree を使う Issue は、マシンが空いたときに単独で起動する（2026-12-16、3.35.0）。**mobile-app（lanes=2・review_mode=on）で、判定が 2 リポジトリにした #21（worktree 4 個）が 2 日キューに残った。理由は precheck の stdout の「レーンが足りません」だけで、report.json は使用 0/2・キュー 1 件だった。`refill` は `fitsHost`（`c.used + required <= lanes`、または `required > lanes` で `used === 0`）で候補を選ぶ。候補が無く、全対象を持つ候補のマシンのどれの並列数も `required` に届かなければ、キューの走査を止める（後ろの Issue を入れ続けるとマシンが空く時が来ない）。並列数の中に収まるが今は入らない 2 対象の Issue は、今までどおり後ろの 1 対象の Issue を先に入れる（AU106c）。`status` の文は「並べて動かせません。マシンが空いたときに 1 件ずつ単独で起動します」に変えた。setup の並列数の段の下限（`lanesShortfall`）は変えていない。回帰は AU106・AU106c・AU106d・AU199・AU31/AU32（どれも期待を新しい動きに直した）。

### C2b2: 2 つの対象リポジトリ

- 記録は `workers.json.repos` の 2 件を対象の順で持ち、主の worktree は既存の `roles[role]`、2 つ目は `roles[role].extra[repo]` に置く。親は `--repos-file` を検査し、役を起こす前に 2 つ目を作って、環境も同じ書き込みで記録する。`repoTargets` / `roleWorktrees` で読み、壊れた `repos` は受理・PR・後片付けを止める。`repos` の無い記録の repo は常に空文字で、単一対象の経路を維持する。
- 封筒は 2 対象だけ版 2 の `heads: [{ repo, branch, head }]` にし、各 branch と origin の integration head を照合する。`completion.json` の accepting・accepted・受信箱からの受理復元の 3 箇所で repo→head の `heads` を残し、`head` は主の値にする。コードレビューは repo/branch/head/base の組をリポジトリごとに渡し、レビュー役は自分の対応する worktree で fetch と head 照合を行う。
- 両方を verified で持つマシンがあればそれだけを候補にし、無ければ両方を持つマシンで実装して人の確認へ回す。全リポジトリを同じ 1 台に置き、予約は役数×対象数。全 checkout の dirty・既定 branch と空きディスクの最小値を調べ、status dir と Run の記録は `targets[0]` の checkout に置く。孤立の判定は extra も含む `(host, path)` の組で行う。2 対象を入れる空きが無くても 1 対象を入れる空きがあればキューの走査を続け、後ろの 1 対象を先に起こしうる。1 対象も入らなければ従来どおり走査を止める。
- PR は対象ごとに作って作成済みを保存し、足りない PR だけ再試行する。CI は OPEN の PR だけを読み、CLOSED があれば待たない。全 OPEN PR の mergeable を確認してから `targets` の依存の順で merge し、一部だけ通ったら `partial-merge` と In review。merge 済み PR は打ち直さず、未 merge の一覧に混ぜない。前世代の PR は同じ repo の今の PR にだけ引き継ぐ。取り残しが OPEN・読めない場合と、PR の無い対象が残る場合は、後続 tick の human-merged も止める（status dir 退避後も state だけで判断する）。
- 後片付けは (役, repo) ごとの checkout と保存証明で行い、merge 済みとして扱うのはその repo の integration branch だけ。push の重複は (repo, branch) で除き、同名 branch の別 repo を落とさない。人の操作を検出した役は両方の worktree/branch を残す。世代間の `branches` / `prevBranches` と `prevTargets` で repo の対応を保ち、2→1・1→2・部分起動の続きでも別 repo の前世代 branch を reset や保存証明に使わない。
- 回帰: MR1〜7（MR5b）、MS13〜16、ST141〜145（143b/c/d）、MA7〜9、WT172〜177（172b・176b）、AU103〜123（103b・104b・105b・106b/c/d・110b〜e・112b・113b・114b・115b・117b/c・118b・121b・122b）、RQ13、AC5、PR17〜19、SK39。MS16 は従来 5 パターンの指示文を変更前の sha256 で固定する。共通のコメント/report fixture と slack-issue-intake は変更しない。
- 2026-11-17 の実機（C2b2 Task 7、Orca 1.4.259・gh 2.103.0、このMacとMac 2、使い捨ての orca-auto-e2e と orca-auto-e2e-2、review_mode/phase_b は off、design は claude）: 2 リポジトリの Issue を判定（targets 2 件）→ 起動（役の 2 つの worktree、Mac 2 は `--environment` で作った 2 つ目を含めて記録）→ 版 2 の封筒の受理 → PR 2 件 → In review まで、このMac（#13）と Mac 2（#14・#17）で通した。#13 は人が 2 つの PR を targets の順に merge し、次の tick で human-merged の Done と close になった。両方のマシンの worktree の数は基準の記録と同じに戻り、2 つ目の worktree の最初の端末は `worktree rm` で閉じられた。origin とこのMac の checkout に task branch は残らなかった。`gh pr view --json mergeable` の実物は `"MERGEABLE"`（`mergeStateStatus: "CLEAN"`）。
- 実機で見つけて直したこと（テストを先に書いた）: (1) Orca 1.4.259 で遠隔の worker の行から projection が消え、後片付けが「worker が解放されていません」で永久に保留した（上の A5-3 の行、AU124）。(2) 1.4.259 の CLI が作った端末が生きたまま orphaned:true になり、まとめ役を毎 tick 作り直して古い端末を閉じずに残した（#19 で 14 個。上の F7 の行、AU2b/AU5b）。どちらも C2b2 ではなく Orca の版の変化で、1 リポジトリの Issue にも効く。
- 実機で確かめられなかったこと: AI による targets の順の merge と partial-merge。確認済みのマシン（`verified: true`）に置いた #19 も、worker が「reset しなかった」「PR は作っていない」のような決めた点を書くので In review になった。決めた点が空になる Issue でないと AI の merge には届かない。partial-merge は 2 つ目の PR の merge だけを拒ませる必要があるが、ruleset は private のリポジトリでは GitHub Pro が要り、使えなかった。
- 未確認: `mergeable` が MERGEABLE/CONFLICTING/UNKNOWN 以外のときは上限なしで次 tick に読み直す。2 つ目の worktree の最初の端末は記録も close もしないため、その端末の人の操作は役の userOwned で検出できない（rm では閉じられる）。同名 worktree、遠隔の checkout に残る task branch、codex の追加 repo の信頼設定も未確認。runtime_unavailable 後に現れた worktree は自動回収せず孤立として表示する。CLI は 1.4.259、作成 receipt の fixture は 1.4.257 で採取したもの。

### C2c: Project の Status とラベルの同期

- 同期は `lib/auto-project.ts`。tick は `syncIssues` の前と `refill` のあと、`judge-apply` は終わりに 1 回呼ぶ。`syncIssues` の前に置くのは、Project で動かした Status をラベルにしてから、続く `syncIssues` に人の変更として読ませるため。tick の 1 回目の同期と `syncIssues` の間で `markUnlabeledBacklog`（下の auto-ready の節）を呼ぶ。同期が読んだ `statuses` と `failed` を使うため。`judge-apply` は呼ばない。`--auto` がラベルを動かす箇所ごとに Status を書かず、tick の終わりにまとめて写す（箇所が多く、写し漏れが起きやすいため）。
- 前回の組は状態ファイルの `projectSync`（`owner/repo#N` → `{ status, label }`）。書き込みが成功したときだけ書き直す。同じ tick の 2 回目は、1 回目に書いた・書けなかった・選択肢が無かった Issue に触らない（`touched`）。GitHub がまだ反映していない値を読んで人の変更を戻さないためと、1 行の知らせを 1 回にするため。
- Project の読み取りは `autoReadUncounted`（`lib/auto-paths.ts`）で呼ぶ。tick の期限で kill するが、`readFailures` にも予算切れにも数えない（`autoRun` の読み取りにすると kill が `tick.errors` に入り、「Project が読めなくても tick のエラーにしない」に反するため）。mutation とラベルの書き込みは `github`（書き込み扱い）。予算が尽きたら行を書かずに同期を終え、`canAutoCall` の 1 行だけが残る。gh のスタブは `--` で始まる引数でしか鍵を切らないので、GraphQL は `--raw-field` / `--field` で呼ぶ（`-f` だと鍵が `api_graphql` にならない）。
- 2026-11-17 に読み取りだけで確かめたこと: 固定した問い合わせは実物の Project で通る。番号違いは rc 1・stdout に `data` と `errors`（`NOT_FOUND`）・stderr に `gh: <message>`。owner が無いと rc 0 で `repositoryOwner: null`。
- 2026-11-17 の実機（このMac、gh 2.103.0、使い捨ての個人の Project `tanaka-yui/projects/1` を orca-auto-e2e につなぎ、Status にステータス 8 つと `Todo` を手で足した。review_mode/phase_b は off）: 初めて見る食い違い（ラベルがあと → Status をラベルに）、Status だけ（→ ラベル）、ラベルだけ（→ Status）、両方（ラベルが先なら Status に、Status が先ならラベルに。差は 2 秒）、`Todo`（当時の動きで、何もしない・組も書き換えない。下の `active` の項で、ラベルが動けば Status を書くように変えた）を 1 tick ずつで通した。Project で Ready にした #22 は、その tick でラベルが Ready になり（同じ tick の `syncIssues` には検索の遅れで出ず）、次の tick で拾われ、起動した tick の終わりに Status が In progress、PR を出した tick に In review、人が merge した次の tick に Done になった。mutation は成功し、tick をまたいだ読み直しは直前の REST のラベルの書き込みを返した。
- 未確認: `INSUFFICIENT_SCOPES` の実物、mutation のエラーの形、同じ tick の中で REST の書き込みのすぐあとに GraphQL が古い値を返すか（`touched` で避けている）、Status の `updatedAt` がほかの出来事で動くか、organization の Project。
- **`active` のリポジトリ（intake の `existing` が `active`。`intakeActiveRepos`）は、管理の印の無い Issue も同期する**（`ProjectSyncContext.active`。照合は大文字小文字を無視）。それ以外は今までどおり印の付いた項目だけ。Status が `Todo` など STATUS_LABELS のステータス名でないとき（`''`）は、**全 Project で**前回の組が無ければ組 `{ status: '', label }` を記録するだけ、ラベルが前回から動いて空でなければ Status をラベルに書き、それ以外は組が変わったときだけ記録する（以前は何もしなかった）。`ctx.statuses`（`owner/repo#N` → Status 名、ステータス名でなければ `''`）には読めた Project の項目を全部入れる（`touched` や飛ばした項目も。読めなかった Project の項目と、印が無く `active` でもない項目は入らない）。
- 回帰: AU125〜131（AU128b〜d、AU129b〜d、AU130b を含む）、AU188〜190（AU189b を含む。`active` と `Todo`）、AR13（tick の中の順番）。
- **状態にある Issue で Project に載っていないものは tick が足す（2026-12-16、3.35.0）。**mobile-app で Slack から起票した #21・#22・#23 が Project に入らなかった。同期は載っている項目しか見ず（以前は「Issue を Project に足さない」が仕様）、GitHub の「Auto-add to project」は有効なのに 12/11 の手での一括追加のあと 1 件も足していなかった。`addMissing`（`lib/auto-project.ts`）は Project を読めたあと、その Project の拾う元のリポジトリの `state.issues` のうち、`present`（読んだ全項目の key。アーカイブ済みと印の無い項目も含む）に無く、`projectSync` に組が無く、`touched` でも `pendingLabel` でもないものを `gh issue view --json id,state` で読み、OPEN なら `addProjectV2ItemById` で足す。足したら組 `{ status: '', label: '', added: true }` を残して `touched` に入れ、1 行書く。閉じた Issue は空の組だけ残して次から読まない。**組があれば足さない**ので、人が Project から外した Issue は戻さない。
- **足した直後の Status は人の変更として読まない。**mobile-app の Project は組み込みの workflow が有効で、足した 2 秒後に `github-project-automation` が Status を Backlog や Done に書いていた（12/11 の一括追加の記録）。普段の表のままだと、新しい Status とラベルの両方が変わった扱いになり、時刻の新しい Status に合わせてラベルを Backlog に戻してしまう。`decideProjectSync` は `prev.added` なら、ラベルがあって Status と違えば `setStatus`、それ以外は `record`（印を外す）にする。setup の「組み込みの workflow を止めてください」の案内は残す（Item closed や Pull request merged の Done は Testing の運用と食い違うため）。
- 回帰: AU209・AU209b（`test/unit/auto-project.test.ts`）、AU128（`present`）。

### C3a: make auto-setup

- 人がターミナルで `make auto-setup <name>` を実行する。12 段を auto-setup.ts が回し、prompt・draft・project・host・lanes・automation の lib に分ける。標準入力が端末でなければ書かず exit 2。AI の案・遠くの確認・測定は C3b（下の節）。道具のインストールと swap の作成はまだ無い。
- 各段の終わりに setup.json を atomic 保存する。入力終了は 2、失敗は 1、成功（有効化を断った場合も）は下書きを消して 0。config.json は保存の段で正規化した値を比較し、差と確認のあと tick と同じロック内で書く。実行中 Issue のマシン・拾う元・対象・マシンごとの対象の削除を断る。automation と有効化の段は同じロックで automation キーだけを更新する。
- Enter は既存の値を保つ。手書きのマシン名・orcaBin・セレクタ・扱う組・省略した既定値も保つ。hosts の無い形からの切り替えとスペックの再測定は明示的に聞く。全体の並列数は下書きの lanes に保存する。全体の verified は checkout とコマンドが同じなら保ち、マシンの組はコマンドと置き場所が同じときだけ保つ。このマシンが扱わないリポジトリでも全体の verified は消さない。遠くの verified はこのマシンでの実行結果から決めない。
- Project は active な gh アカウントの project scope を JSON で確かめ、Status の既存 id・名前・色・説明を保って不足分だけ確認後に足す。遠くは接続→置き場所→測定（スペック・orca・gh）と進み、端末を必ず閉じる。パスで足した遠隔 checkout も canonicalKey を照合し、不明なら人に聞く。swap 0 の注意は macOS では出さない。
- ランチャーは configHome/bin/orca-auto と launch.mts。lib を import しない写しの定数を SU20 が照合する。installed_plugins.json の user scope の installPath を優先し、plugin-root.json に記録した checkout を次の候補にする。両方の入口ファイルがある候補だけを使う（古いインストール版には入口が無い）。argv のパス表記で設定の置き場所を子へ渡し、symlink の実体へ変えない。main の判定だけ realpath を使う。
- automation は無効で新規登録し、既存 id は edit（削除済みなら再作成）、未記録の同名は人に確認する。有効化を断ったとき、新規なら無効のまま、既存なら状態を変えていない旨を出す。判定の許可は symlink と実体の両方のパスに対応。表示した rules と同じ値を書き、書いた後も settings.local.json と managed の defaultMode を検査する。問題が残れば指紋も保存せず有効化しない。
- project 全体・user/managed の permissions の正規形を sha256 にし、承認を先に保存してから enable する。ランチャー経由の tick だけ未承認・指紋不一致・権限の問題で停止する。手で打つ `node bin/orca-auto.ts tick` は作業場所の設定を使わないので確かめない。judge-doc は呼び方に合ったコマンドを渡す。precheck の期限は 300 秒（tick の 100 秒は次の処理を始める目安のため）。
- テスト専用: ORCA_AUTO_TEST_STDIN、ORCA_AUTO_CLAUDE_HOME、ORCA_AUTO_PROBE_INTERVAL_MS。回帰は SU1〜SU33（SU5b・7b・9b・13b・16b/c・19b/c/d/e・21b・23b・25b・27b・28b・30b〜i・33b）、SK36・SK40・SK41。
- **一部だけ変える `make hosts` / `make roles`**（`orca-auto.ts hosts|roles`、`runSetup` の第 4 引数 `SetupCommand`）。hosts はマシン・確認・並列数・保存、roles は review_mode / phase_b だけの `modes` と保存を回す（間隔は automation の書き換えが要るので roles に入れない）。hosts を hosts→保存にしないのは、遠くの組の selector が変わっても `pickHosts` は verified と measure を引き継ぎ、落とすのは verify の段だけだから。config.json から始めて下書きを読みも書きもしない（途中の setup の下書きを混ぜない・消さない）。setup.json があるとき・config.json が無いときは 1 で断る。保存の段を共有するので差の確認と inUseConflicts は setup と同じ。判定の権限の指紋は repos の checkout しか材料にしないので、どちらも承認をやり直させない。dispatch 済みの Issue は予約した worktree 数（state の worktrees）と workers.json のモードで進む。回帰は SU40〜SU43（SU40b）、SK43。
- **実装するリポジトリだけを変える `make repos`**（`orca-auto.ts repos`、2026-11-23、3.23.0。一覧の操作は 3.24.0）。repos の段は `editRepos` で、一覧を見せて a=追加 / c=checkout の変更 / d=削除 / Enter=終わる を 1 件ずつ選ばせる（「関連リポジトリ」の語とカンマ区切りの入力が分かりにくいと言われたため。auto-setup は `pickRepos` のカンマ区切りのまま、問いの語だけ「Issue を実装するリポジトリ」にした。位置で答えを渡す setup-run のテストを崩さないため）。拾う元が 2 つ以上なら先にどれかを選ばせ、最後の 1 つは消させず、どの拾う元も使わないリポジトリは repos から外す。repos → hosts → verify → lanes → save → approve を回す。拾う元・Project・ラベルは拾う元の側の設定なので回さない（拾う元を足すのは auto-setup）。関連リポジトリが変わると checkout の `Read(...)` が判定の許可に入り、`judgeRulesProblems` が一致しなくなってランチャー経由の tick が止まるので、承認の段（`approve`。auto-setup の `enable` から有効化を除いた部分を共有）まで回す。automation の登録内容（`commonArgs`）は repos に依存しないので `automation` の段は回さず、`automations edit --enabled` も打たない（人が無効にした automation を勝手に有効にしない）。承認を断れば config.json は書いたまま、指紋は前のままで、tick が止まることを言って 0 で終える。checkout の問いは、auto-setup では `(i/n)` で何件目かを出し（1 つしか聞かれないと読まれたため）、設定に無いリポジトリには既にある checkout と同じ親ディレクトリの同名のフォルダを origin が一致するときだけ既定値にする（`guessCheckout`。auto-setup と make repos の両方）。回帰は SU43・SU48〜SU52、SK43。
- 確認コマンドは出力を端末につないで走らせるので、`GIT_PAGER=cat` と `PAGER=cat` を渡す（渡さないと `git diff` が less を開いて止まる。SU19e）。
- 実機（2026-11-17、Orca 1.4.259、このMac＋Mac 2、orca-auto-e2e / -2、Project 1 と新規の Project 2）: 12 段を Orca の端末で最後まで通した。遠くの測定（probeCommand 2285 文字）は `--command` で切れずに動き、orcaBin も検出できた。Ctrl+C のあとの再実行は済んだ 6 段を飛ばした。新しい Project は既存の Todo・In Progress・Done を保ったまま 6 つ足した（`In Progress` は大文字小文字を無視して既存とみなし、C2c の同期も In Progress と In progress を揃えた）。`automations create` の receipt は `result.automation.id` で読め、`--precheck-timeout 300` と symlink の下の `--workspace path:` も受け付けた。ランチャー経由の tick は承認前に「判定の権限が承認されていません」で 1、承認後は判定が無ければ 1（Claude を起こさない）。Ready＋`from-slack` の Issue で precheck が 0 を返し、判定の Claude が許可の確認で止まらずに終わり、dispatch → PR → In review まで進んだ。
- 実機で気づいた運用の注意: 拾うのは管理の印（`from-slack` / `slack-thread`）の付いた Issue だけ。新しい Project は組み込みの workflow が追加時に Status を Todo にするので、止めずに Ready の Issue を足すと同期がラベルを Todo へ戻す（setup の案内どおり止める）。推奨の並列数は CPU 数で頭打ちになり、このMac（18 コア、128 GB）では 18 と出る。
- 実機で未確認: gh の `project` 権限が無いときの Project の段（INSUFFICIENT_SCOPES の実物も含む）、Windows の環境、新しいフォルダの作業場所でのフォルダの信頼の確認（今回は止まらなかったが、信頼済みかどうかは見ていない）。
- 拾う元の段は `~/.slack-issue-intake-<名前>`（名前の規則は slack-issue-intake と共通。`lib/intake-homes.ts` の写しを `scripts/check-shared-contracts.mjs` が定数と一覧の選び方で照合する）のうち `config.json` があるものを番号で並べて複数選ばせ、ほかの絶対パスも足せる。slack-issue-intake が名前を必須にしたので、名前なしの `~/.slack-issue-intake` は候補に出さない。ただし設定の `intakeConfigs` にすでにあるパスは、名前なしのものでも候補に足して既定で選び、tick も読む（ただのパス。MI12）。どちらのキーも無い設定の既定（名前なしのホームの config.json。MI1）は変えない。設定は `intakeConfigs`（重複したパスは読むときに 1 つにまとめる）。古い `intakeConfig` は 1 件の配列として読み、両方あれば不正。保存の段は、正規化した値が同じで config.json に古い `intakeConfig` があるときだけ、確かめずにロックの中でそのキーを同じ位置の `intakeConfigs` に置き換えて書く（ほかのキーはそのまま。Enter だけの再実行で移行させるため。`configJsonFromDraft` の結果は省いた既定値を書き足すので使わない）。このときはロックを取ってから config.json を読み直し、値が比べたときと違う・読めない・消えたなら書かずに止め、先に新しい形へ移っていれば書かない（ロックを待つ間に別の setup が書いたものを古い内容で上書きしないため。MI10）。値が変わるときは今までどおり差と確認のあとに書き、そのときも `intakeConfigs` だけ。新しい形で値が同じなら書かない。拾う元の候補は各 intake の `repos` の和（並び順・重複なし）。tick は読めない intake の分だけ候補から外し、`intake の設定を読めません: <パス>` を 1 回出して tick のエラーに数える。setup-run のテストは `HOME` を一時ディレクトリにして本物のホームを読まない。回帰は MI1〜MI12 と SU30c。

### make setup（普段の設定。2026-11-22、3.18.0）

- **`make setup <名前>` は普段の設定を変える入口で、--auto の 12 段は `make auto-setup <名前>` に名前を変えた**（内部のサブコマンド `orca-auto.ts setup` はそのまま）。入口は `bin/orca-setup.ts`、本体は `lib/settings-setup.ts`。標準入力が端末でなければ書かず exit 2（auto-setup と同じく `ORCA_AUTO_TEST_STDIN` でだけ通す）。
- 5 段（役のモデル・トグル・judge・worktree の場所・遠くのマシン）。遠くのマシンの段は 3.36.0 の節に書き、残りはまとめて 3 つ: (1) 役ごとの agent / model / effort とトグル（TOGGLE_KEYS）。既定は global 層の値、無ければ `DEFAULT_TUPLES` / `TOGGLES` の fallback。agent を変えたときの model / effort の既定は「既定の agent なら DEFAULT_TUPLES、それ以外は MODEL_CHOICES / EFFORT_CHOICES の先頭」。変わった値だけを確認のあと `config-edit.ts --layer global --set ...` の 1 回で書く（JSON を自分で組み立てない）。(2) `auto/<名前>/config.json` の judge。setup.json があれば飛ばす（auto-setup の保存の段は始めに読んだ値と比べて止まるので、壊れはしないがやり直しになる）。tick のロックの中で読み直して judge だけを置き換える。(3) Orca の project setup（`hostId: local`・`kind: git`）の `worktreeBasePath` を `orca project setup-update --worktree-base-path` で変え、`project setups` を読み直して確かめる。
- **作業場所はプラグインが持たない。**worktree を作るのは Orca（`worktree create` / `worker-start --worktree new-top-level`）なので、Orca のリポジトリごとの設定を変える。Orca の既定へ戻すことと、遠くのマシンでの作業場所は扱わない（CLI で null に戻せるか未確認）。
- 未確認: setup-update の値で orca-start の `worktree create` と mail 起動の `worker-start` が実際にそこへ作るか（使い捨ての repo を Orca に登録して確かめるのは、Orca に repo rm が無いので見送った。実機の次の dispatch の worktree の path で確かめる）。
- 回帰は `test/unit/orca-setup.test.ts` の SE1〜SE8（SE7b・7c を含む）、`test-docs.sh` の SK47。

### C3b: make auto-setup の遠くの確認

- **2026-11-23（3.25.0）から setup は確認コマンドを走らせない。**時間がかかるうえ、コマンドが通るかを見るのは実装のあとの worker の責務（`result.verify.passed` が通らなければ In review）だから。verify の段は commands・infra・ci を決め、置き場所だけを確かめて verified を付ける: このマシンは `checkoutProblem`（git の checkout の一番上で origin が一致）、遠くは `listRemoteRepos` の行が selector（`id:` か `path:`）に当たり `canonicalKey` がそのリポジトリであること。端末は作らない。`measure` は前の値を、組の selector（local は checkout も）が変わらないときだけ残し、新しくは測らない（マシンのスペックはマシンの段で今までどおり測る）。`lib/setup-verify.ts` とそのテスト（SV1〜8・SV12〜16）、SU36〜39 の走らせる版は消した。きっかけは sample-app で AI が組んだ `test -z "$(gofmt -l ...)"` が、CI の見ない integration タグのファイルで落ちたこと。AI の案の指示に「CI の検査を選び、repo の task を使い、mise で固定した repo は `mise run` / `mise exec --` で走らせる」を足し、`usesMise`（`mise.toml`・`.mise.toml`・`.tool-versions`・`mise/config.toml`・`.config/mise.toml`）が見つけたら指示に 1 行足して、手入力にも案内を出す。回帰は SG5、SU27・SU30c・SU30e・SU30f・SU34・SU36・SU37・SU41。以下の項はこの版より前の記録で、走らせる確認の実機の結果を残す。

- 確認は base64 で包んだ1本の node スクリプトを、このマシンでは spawnSync、遠くでは Orca の端末で実行する。一時ディレクトリはホームの下の `~/.cache/orca-auto-verify/run-*`（`os.tmpdir()` は使わない。EC2 で /home だけを EBS にした構成では /tmp がルートのディスクで、並列数の推奨に使う空きディスク `statfs(homedir)` とも別になるため。SV16）で、その中に `worktree` と `time.txt` を置き、checkout の HEAD から detached worktree を作る。確認スクリプト自身は SIGINT を無視し、このマシンの呼び出し元も実行中だけ無視する。確認中のコマンドが止まってもスクリプトは後片付けと結果の出力まで進む。後片付けの各段の例外も失敗の結果として必ず目印を返し、残りうる一時ディレクトリの場所を表示する。コマンドの出力は `stdio: ['ignore', 2, 2]` で端末へ流し、stdout は目印だけにする。道具の名前はシェルの文に埋めず argv で渡す。
- 遠くの確認は `--worktree path:<遠くの checkout>`（C3a の probe と同じ）。組の `id:` は repo の id で、worktree セレクタではない。段7で host ごとに一度一覧を読み、組に対応するパスがなければ確かめずに未確認にする。5秒おきに読んで30分で時間切れにし、作れた端末は必ず close する。時間切れでは残りうる一時ディレクトリの場所を表示する。
- このマシンの確認の既定は C3a のまま。遠くの確認は、コマンドとセレクタが変わっておらず、前の設定で確認済みの組だけが既定 no。C3a の未確認の組は Enter で確かめる。全体の repos の verified はこのマシンの結果だけで決める。
- `hosts[].repos[r].measure` は、通って最大メモリが読めたときだけ `{ peakMemoryMb, diskGrowthMb, measuredAt }` を持つ（ディスクが不明なら0）。引き継ぎは verified と同じ条件。`worktreeCost` は組の最大値の2倍で、メモリ4096 MB・ディスク1 MBが下限。測れなければ従来の定数を使う。hosts の無い形には measure を持たせず、config.json に null の measure は書かない。
- AI の案は `claude -p` に `--tools Read,Glob,Grep` と `--allowedTools Read,Glob,Grep`、`--permission-mode dontAsk`、`--strict-mcp-config` を渡す。モデルと effort は judge の設定から読み、上限は10分。失敗は日本語で表示して手入力へ戻る。commands は人が確認して決め、tools はその回の確認にだけ渡して保存しない。
- テスト専用: `ORCA_AUTO_CLAUDE_BIN`・`ORCA_AUTO_VERIFY_TIMEOUT_MS`・`ORCA_AUTO_VERIFY_INTERVAL_MS`・`ORCA_AUTO_SUGGEST_TIMEOUT_MS`。setup-run の prepare は Claude の実行先を存在しないパスにし、本物の claude を起こさない。回帰は SV1〜SV15・SG1〜SG4・SU34〜SU39（SU37b）。
- 実機（2026-11-17、Orca 1.4.259、このMac＋Mac 2、orca-auto-e2e / -2）: `path:` で作った Mac 2 の端末の cwd は対象の checkout で、`git rev-parse --git-common-dir` は `.git`、HEAD はその checkout の HEAD（U1）。4573 文字の確認のスクリプトが `--command` で切れずに動き（U2）、Mac 2 の 2 つの組が確認済みになって measure（最大メモリ 8〜9 MB、ディスク +0 MB）が保存された。このマシンの確認も通った（U10 はこのリポジトリでは問題なし）。Orca の端末から起こした `claude -p` は許可の確認で止まらず、README と docs だけのリポジトリに `test -f README.md` / `git diff --check HEAD` と道具 `git` を出し、Enter で確認コマンドになった（U4〜U6）。保存の段は In review の Issue が使うこのマシンの組を外す変更を断った（Issue を閉じて tick を回したあと、再実行で保存の段から続いた）。このマシンで orca-auto-e2e-2 を扱わない組にして Ready＋`from-slack` の #7 を作ると、判定 → Mac 2 への dispatch → PR #8 まで進み、理由に「確認が通っていないマシンで実装」は付かなかった。In review になったのは worker が「AI が決めた点」を 6 つ報告したため（既存の仕様）。build の無いリポジトリでは測った値が小さく、1 worktree 分のメモリは下限の 4096 MB になる。
- 実機で未確認: Linux の time と測定できない環境（U3）、長い確認の出力と目印（U7）、時間切れで close した後の子と一時ディレクトリ（U8）、Windows（U9）、mise などで node の版を固定したリポジトリ（U10）、build のある実リポジトリでの measure と推奨値。
- 遠くの確認の待機中に setup を Ctrl+C で終了すると、finally の close は走らず端末と確認が残りうる。このマシンの確認中の SIGINT とは扱いが異なるため、再実行の前に遠くの端末の確認が終わったかを確かめる。

### auto-ready（2026-11-19）

- **拾う元ごとの `autoReady`（既定 false、`pick` が Ready のときだけ）で、Backlog の判定も AI に任せる。**slack-issue-intake は起票時に Backlog を付け、Ready は人が付けていた。tick の `syncIssues` が Backlog の管理 Issue も一覧し、判定役が `auto` なら `auto-ready` の event でコメント → Backlog から Ready（`then: queued`）、`eng` なら Backlog から Ready_Eng にする。判定役を新しく作らず、既存の judge-list / judge-apply に `autoReady` の印を足した（判定の基準を 1 か所に保つため）。
- **拾うのは、tick が有効を最初に見た時刻（状態の `autoReadySince[repo]`）より後に作られ、ステータスラベルが Backlog だけの Issue。**有効にした瞬間に溜まった Backlog を一斉に判定して Ready_Eng の通知を大量に出さないため。状態に記録がある Issue は拾い直さない（人が Ready_Eng や Ready から Backlog へ戻したものを AI が動かし直さない）。外すと時刻を消し、判定待ちの Backlog の Issue を記録から外す。`active` のリポジトリでの例外は下の項（2026-11-23）。
- **auto-ready の世代は、拾う元の `autoMerge` が無効なら AI が merge しない**（仕上げの関門の理由に足す。`autoMerge` は 2026-11-20 に足した。下の「向き先」の節）。Backlog は人が「やる」と決める前の状態で、Slack の投稿だけでコードの変更から merge まで進むのを避けるため。判定の前に人が Ready にした・Ready から拾い直した世代は `autoReady: false` に戻り、通常どおり。
- コメントのマーカーは `orca-auto:ready:<世代>:auto-ready`。共有の `test/fixtures/orca-auto-comments.json` の末尾に足し、slack-issue-intake の `STATUS_EVENTS` に文言（メンションなし）を足した。
- setup の問いは拾う条件の直後（「auto-ready を使いますか」）。setup-run のテストは位置で答えを渡すので、拾う元 1 つにつき答えが 1 つ増えた。「有効にしますか」を含めると rerun の部分一致で答えが当たるので使わない。
- **intake の `existing` が `active` のリポジトリでは、`slack-thread` の付いた古い Backlog とステータスの無い Issue も判定に回す（2026-11-23、3.21.0）。**設計は `docs/superpowers/specs/2026-11-21-auto-pick-unmanaged-issues-design.md`。`syncIssues` は Backlog の行を「`autoReadySince` より後に作られた」か「`active` で `slack-thread` を持つ」なら拾う（初回は時刻を記録するだけ・状態に記録がある Issue を拾い直さない・ステータスが Backlog だけ、は今までどおり）。`markUnlabeledBacklog`（`lib/auto-queue.ts`）は、`autoReady` で `active` の拾う元ごとに `listUnlabeledThread` を読み、`gh issue edit --add-label Backlog` を書く。拾う元に `project` があれば、その Project が `failed` に無く、`touched` に無く、`statuses` が無い（Project に載っていない）か `''`（`Todo` や空）の Issue だけ。付けた Issue は次の tick の Backlog の一覧で拾う（同じ tick の検索には遅れで出ない）。計画で決めたこと:
  - 広げた動き（Project の同期を印の無い Issue へ・auto-ready を古い Backlog とステータスの無い Issue へ）は、`active` のリポジトリだけに効かせる。`thread` のリポジトリでは intake が古い Backlog の Issue にも `slack-thread` を付けるので、そこで広げると「人が印を付けていない Backlog を判定する」（設計の失敗条件）になる。
  - ステータスの無い Issue は、Ready を直接付けずに Backlog を付けてから判定に回す。遷移・判定の適用・向き先の質問がステータス 1 つを前提にしているため。Slack にはその Issue の Backlog の知らせが 1 回出る。Project の上の Status がステータス名の Issue に付けないのは、付けたラベルを次の同期が Status へ書き戻し、人が In progress などにした Status を壊さないため。Project を読めなかった tick（予算切れで読まずに終えた tick は、`canAutoCall('auto-ready')` も尽きているので付けない）も同じ理由で付けない。
  - **`thread` から `active` への切り替えと、ホームの混在（最終レビュー I1）。**`active` で `slack-thread` を人の印と見る前提は、intake がそのリポジトリを最初から `active` で動かしていることに頼る。`thread` のあいだに intake が付けた `slack-thread`（古い Backlog も含む）は、切り替えのあと人の印として判定に回る。検出はせず、README / SKILL.md / 両 CLAUDE.md で注意し、intake の `init` が切り替えで警告を 1 行出す（IN21）。`intakeActiveRepos` は、読めるどの intake の設定かが `existing: 'thread'` と書いたリポジトリを `active` にせず、`log` へ名前を 1 行出す（AU191。tick は console.log）。`active` と `thread` のホームが混ざると、`active` 側が `thread` 側の `slack-thread` を DB に行の無い人の印として取り込み直すので、1 つのリポジトリは 1 つのホームだけで扱う。
  - `markUnlabeledBacklog` は `state.issues` にある Issue（orca がもう追っているもの）に Backlog を付けない（人が外した Backlog を付け直さず、止めた・捨てた Issue に印を残さない。AR14）。
  - intake が自動で取り込んだ（Backlog 以外だった）Issue を人が後で Backlog に戻すと、orca の状態に記録が無ければ auto-ready の判定に回る（印を付けたのが intake か人かを区別しない）。
- 回帰: AR1〜8（`test/unit/auto-ready.test.ts`）、AR10〜13（`active`・`markUnlabeledBacklog`・tick の順番）、AC1 の auto-ready、slack-issue-intake の IS2 / IS5。

### 判断のメモ・取り次ぎの余裕・目的の文（2026-11-18）

- **決めた点（decisions）だけでは In review に回さない。**実機（#19、C3b の #7）では worker が「reset しなかった」のような小さな選択まで決めた点に書き、ほとんどの Issue が In review になった。結果の形に `needsReview`（人の確認が要る点）を足し、In review の関門は状態の `reviewPoints`（needsReview・未解消/不採用の指摘・古い形の decisions）にした。`decisions` は記録で、needs-review・partial-merge・ai-merged のコメントの「AI が決めた点」に残す。`needsReview` のキーの有無はファイルごとに見て、無い結果（前の指示の worker）は決めた点も In review に回す。基準の文は `auto-request.ts` の `NEEDS_REVIEW_RULE` 1 つで、実装役と計画役（`mail-spec.ts`）が使う。状態の欄を `needsReview` にしないのは auto-tick.ts の関数名とぶつかるため。回帰は RQ14/15、MS10/16、AC6/7、SS4、AU132〜136。
- **レビューありの上限時間には tick が取り次ぎの余裕を足す。**余裕 = `everyMinutes` ×（レビューのある段 × (2 × `REVIEW_ROUND_STEP` + 1) + phase_b なら 3）。1 通ごとに次の tick を待つ（2026-11-16 の取り次ぎの実機、#10）ので、往復の上限まで回っても取り次ぎの待ちだけでは Failed にしない。dispatch のときに `relayMinutes` として状態に固定し、実効の上限 = `limitMinutes`（判定役の値）+ `relayMinutes`。`limits.maxMinutes` は判定役の値だけの上限。コメント・停滞・Failed の理由・report.json は実効の上限を使い、コメントは内訳も書く。Ready_Eng の「推奨の上限時間」も判定のときの設定で計算した余裕を足して出す（状態には保存しない）。この版より前の状態の Issue は 0 と読む。回帰は AU137〜141、AC8、RP7、SS4、文書は SK42。
- **`--` で始まりうる文を Orca の CLI に渡すときは `--flag=value` の 1 語にする。**Orca の `parseArgs` は値を取るフラグの次の語が `--` で始まると別のフラグと読む（2026-11-18、読むだけの `run-show --id '--foo bar'` が `Unknown flag`、`--id=--foo bar` は値として通った。`-` 1 つは通る）。今そうしているのは `orca-start.ts` の `run-create --objective` だけ。`orchestration send --body`（orca-wait.ts の転送・orca-send.ts など）は本文が `--` で始まると同じく落ちうるが、まだ直していない。回帰は ST146。

### 向き先ブランチ（2026-11-20、3.16.0）

- **Issue ごとに向き先を決める。**設定は `repos[repo].baseBranch`（普段の向き先）と `branches`（候補。`baseBranch` を含む）。どちらも省略できて、省略時は候補 1 つ＝今までの動き（`configJsonFromDraft` は既定のとき 2 欄を書かない）。解く部品は `lib/auto-base.ts`（`resolveBases` / `applyFlow` / `restrictedBase` / `actualBases`。純粋）。順序は `base:<branch>` ラベル → 全対象の候補が 1 つならその候補 → 判定（出力の `base`）→ `ask`。ラベルは 1 つが 2 対象すべてに効き、対象ごとに候補にあればそれ、無ければその対象の `baseBranch`。`base:*` は `STATUS_LABELS` / `LABEL_SPECS` / `labels_hash` に入れない（ステータスではない）。
- **尋ねる（`needs-base`）。**`ask` は pick から拾った Issue なら Ready → Backlog、Backlog のまま判定した auto-ready ならコメントだけ（`auto-transition.ts`）。状態の `baseAsked` で 1 世代に 1 回に抑え、ラベルが付く（または人がラベル無しで pick に戻す）まで判定に回さない。拾い直した Issue の `autoReady` は尋ねる前の値を保つ。Ready_Eng に回す Issue には尋ねない。
- **merge の制限。**向き先がそのリポジトリの `baseBranch` でなければ必ず In review。向きの記録が無い Issue（この版より前に起動）は run が実際に使った向き先で判断する。AI が merge してよいのは `baseBranch` のときだけで、`baseBranch` の無いリポジトリは今のまま。
- **戻しの PR**（`lib/auto-backmerge.ts`）。`<向き先> → <baseBranch>` を Done のコメントを書く前に作り、リンクを Done の本文に載せる。merge はしない。同じ向きで開いた PR は使い回し、差が無ければ作らず、失敗しても Done は止めない。gh の呼び出しが予算で断られたときは失敗にせず次の tick へ延ばす（`deferred`）。
- **手動の dispatch。**取り込み先は親の checkout の今のブランチのまま（`orca-state.ts current-branch`）。Step 1b で示し、`--issue` は今のブランチと違う `base:*` ラベルの Issue・ラベルが 2 つ以上の Issue・detached HEAD を claim せず飛ばす。
- **setup**（`pickBases`、`pickRepos` の終わり）。origin の `gh api` で一覧したブランチと既定ブランチから、既定ブランチ・`develop`・`main`・`master` のうち在るものを候補にし、2 つ以上のときだけ普段の向き先と候補を尋ねる（1 つ以下は尋ねず書かない。gh が失敗したときも今の値を保つ）。setup-run のテストは位置で答えを渡すので、尋ねるのは gh の stub が 2 つ以上返したときだけにしてある。gh の stub は最初の `--` までの語でキーを作るため、`gh api` は旗を先に置いて `api` の 1 語に当てる。
- 回帰: AB1〜8（`auto-base.test.ts`）、CF7 / CF7b、AC9 / AC10、AU143〜163、SS5、SK44 / SK45、BM1〜5、IF24 / IF25、OS12、SU44 / SU45。slack-issue-intake 側は `needs-base` の通知と human-merged の `{comment}`（共有の fixture の一致は `scripts/check-shared-contracts.mjs`）。

### merge のあとは Testing（2026-11-26、3.27.0）

- **merge したら Done ではなく Testing。**ai-merged / human-merged の遷移先を `STATUS.testing` にした（`statusOfEvent` とコメントの文言も「動作確認をお願いします」）。Done にするのは確認した人。内部の phase は `'done'` のまま（後片付け・学びの記録・戻しの PR に触れないため）。ステータスラベルは 9 つになり、slack-issue-intake の写しと `check-shared-contracts.mjs` で揃える。共有の `orca-auto-comments.json` の ai-merged / human-merged の例も testing に変えた。
- **閉じるかは設定。**`--auto` は設定の `closeOnMerge`（既定 false。true のときだけ config.json に書く。`make auto-setup` と `make roles` の modes の段で尋ねる。setup-run は位置で答えを渡すので freshAnswers に 1 つ足した）。`--issue` はトグル `close_on_merge`（既定 off）を `orca-issue.ts` が config-resolve で読む。**既定は設定より前の挙動ではない**（ask_via と同じ例外）— 確認の前に完了とみなさないことがこの変更の目的だから。`--issue` で PR を作ったときは Done ではなく In review（PR はまだ人の判断待ち）。
- **閉じる遷移は閉じた Issue でも進む。**`transition` / `resumeTransition` は `close` のある遷移（merge の知らせだけ）なら CLOSED でも中止しない。人が `Closes #N` を持つ PR を merge して GitHub が先に閉じた In review の Issue は、`watchReview` が `humanMerge` で全 PR の merge を確かめてから、`closeOnMerge` でなければ `gh issue reopen` してから human-merged に進む。PR を読めなければ次の tick に回し、merge されていない PR があれば今までどおり人が止めたとみなす。
- **ラベルが無ければ作って付け直す。**版を上げた直後のリポジトリには Testing が無く、`gh issue edit --add-label` が失敗して遷移が止まる。`resumeTransition` はラベルの付け替えに失敗したら、そのステータスだけ `ensureLabels` で作って 1 回だけ打ち直す（失敗したときだけ呼ぶので、普段の呼び出しは増えない）。
- **Testing から Ready に戻した Issue も拾い直す**（`syncIssues` の拾い直しに `'done'` を足した）。成果はもう向き先に入っているので、前の枝・対象・向き先の記録を空にして向き先から始める（squash merge のあとで枝を reset すると同じ変更をもう一度出す）。`prevPrs` は残し、`continuationOf` は続ける枝が無くても `prevPrs` があればコメントと CI を材料にする。
- 回帰: AC1 / AC10（文言とマーカー）、CF8（closeOnMerge）、SU40（make roles）、AU50 / AU50c / AU57 / AU113 / AU158（Testing と閉じるか）、AU192（GitHub が閉じた Issue）、AU193（merge されていない PR）、AU194（ラベルが無い）、AU196 / AU197（拾い直し）、IS1 / IS1b / IS19 / IS31 / IS32（`--issue`）、CF55（トグル）。

### 拾う元ごとの autoMerge（2026-11-20、3.17.0）

- **拾う元ごとの `autoMerge`（既定 false）が true なら、auto-ready の Issue も他の条件がそろえば AI が merge する。**`autoReady` が false の拾う元に `autoMerge` を付けた設定は `parseAutoConfig` が拒む（`pick` が Ready でない `autoReady` と同じ扱い）。`configJsonFromDraft` は true のときだけ書く。関門は `lib/auto-tick.ts` の「AI が Backlog から Ready にした Issue なので」の理由を、`issue.repo` の拾う元が `autoMerge` なら付けない。
- **向き先の制限（`restrictedBase`）はそのまま効く。**autoMerge でも `baseBranch` 以外へは merge しない。これが autoMerge を安全に開けられる前提なので、制限をゆるめる変更と同じ commit に入れない。
- **`auto-ready` のコメントは `CommentInput.autoMerge` で文言を変える。**共有の `test/fixtures/orca-auto-comments.json` の例は autoMerge なしのまま変えず、autoMerge ありの例は足していない（AC11 が文言だけを確かめる）。`judge-apply` は `!issue.autoReady || 拾う元の autoMerge` を渡す。人が Ready にした Issue を向き先の質問のあと Backlog から拾い直して Ready にする場合、AI が merge しうるので「人が確認してから」とは書かない。
- **setup の問いは auto-ready に yes と答えた直後**（`${repo} で autoMerge を使いますか`）。auto-ready を使わない拾う元には尋ねないので、位置で答えを渡す既存の setup-run のテストの答えは増えない。再実行では今の値が既定。
- 回帰: AR9、AC11、AU164〜167、SU46、SK46。

### 最終レビューの直し（2026-11-20、3.17.0 のまま）

- **関門は PR の実際の向き先も見る。**`prStatus` が `baseRefName` を読む（stub に無ければ null で、記録した向き先だけで判断する）。決めた向き先と違う PR（人が GitHub で付け替えた・新しい世代が同じ枝名で前の世代の PR を拾った）は In review にし、`restrictedBase` は記録と実際の両方に効く。戻しの PR の `from` も実際の向き先が分かればそれ。`orca-pr.ts` の既存 PR の拾い方（head だけで探す）は変えていない（関門で止まるため。`--base` で絞ると作成の失敗になる）。
- **向き先が変わった世代は前の枝から続けない。**状態の `prevBases`（世代が変わるとき、枝を持った世代の `bases` を写す。`prevBranches` と同じ条件）と、dispatch で決まった向き先を `continuationOf` が比べ、違うリポジトリは reset の指示を出さず、依頼文で新しい向き先から始めるよう言う。記録の無い（この版より前の）Issue は今までどおり続きから。前の枝と同じ名前の枝で新しい向き先から始めると、`orca-pr.ts` の push（force しない）が失敗して Failed になりうる（実機で未確認）。
- **候補が 2 つ以上の対象が無ければ `base:*` ラベルを読まない**（`resolveBases`。spec 9 の「今と同じに動く」）。intake にだけ候補がある環境で、ラベル付きの Issue が答えようの無い質問で止まらないため。judge-apply も候補が 2 つ未満なら尋ねずに `baseBranch` で進める。
- **`needs-base` のコメント**は `why`（ラベルが 2 つ・候補に無い・判定が候補外を返した）、拾う元の `pick` と `autoReadySource`（ラベルだけで拾い直すか、pick に戻すまで待つか）、2 対象の `fallbacks` を足した。どれも無ければ共有の fixture と同じ本文なので、fixture は変えていない。
- `auto-ready` のコメントは決めた向き先が制限されていれば AI の merge を言わない。拾う元の `autoMerge` は `sourceAutoMerge`（最初の拾う元）で読む。judge-list の `base.usual` は関連リポジトリごとの `baseBranch`。
- 回帰: AU168〜178、AB9 / AB10、AC12、SS5（prevBases）、IF26、IL13。

### 判定の学び（2026-11-23、3.22.0）

- **データと計算は `lib/auto-learn.ts` だけが持つ。**置き場所は `auto/<name>/learn/`（`history.json`・`rules.json`・`notices.json`）。履歴は世代が終わった箇所から `endRecorder` / `recordOutcome` で 1 行足す（AI は使わない）。
- **振り返りの要否は `reflectDue(readHistory(name), config.sources の repo)` の 1 か所で決める。**tick の終了コード（`learn=` の数）と judge-list の `reflect` は必ず同じ引数で呼ぶ。ずれると、AI を起こしても何も無い起動が 20 分ごとに続く。
- **判定の AI の権限は変えない。**新しいコマンドも書けるファイルも足さず、judge-list の出力と判定結果のファイル（配列か `{ decisions, learn }`）だけを広げた。`judgeRules` と `judgeFingerprint` は前後で同じ（LN15）。変えると全員が `make auto-setup` で承認し直すまで tick が止まる。
- **judge-apply は judge/pending.json を「見せたもの」として読む（`shownOf`）。**Issue ごとの `learned.rules` は key と世代で引き、無い・読めなければ何も見せていないとみなす。様子見の規則を見せた Issue を `auto` にして `rules` が無い行と、見せていない id を挙げた行は捨てる（今の不正な行と同じく exit 1）。
- **案（`learn`）は `applyLearn` が kind ごとに検査する（`PROPOSAL_KINDS`）。**落ちた案は 1 行出して捨て、終了コードは変えない（AI がやり直しで直せないため）。材料にできるのは、見せた食い違いのうち履歴でまだ振り返り済みでないものだけ。exit 1 のあとのやり直しで同じファイルが来ても、同じ規則を二度作らない。見せた食い違いは案が無くても、配列の判定結果でも振り返り済みにする。
- **学びのファイルが壊れていても止めない。**tick は履歴か規則を読めなければ 1 行出して `learn=0`（judge-list も振り返りを出せないので起こさない）、judge-list は stderr に 1 行出して規則・事例・振り返りを空にし、judge-apply は判定を適用したうえで 1 行出す。`status` は今までの出力を出してから 1 行出す。知らせ（`notices.json`）は読めなくても書けなくても、規則と振り返り済みは保存してから 1 行出すだけにする（下の `saveStore`）。
- **規則を保存してから知らせを書く（`saveStore`。2026-11-23 の最終レビューで直した）。**最初の版は `appendNotice` を `writeStore` より先に呼んでいたので、`notices.json` が壊れていると judge-apply が規則も振り返り済みも残さずに exit 0 でリースを外し、次の tick がまた `learn=1` で判定の AI を起こした（tick ごとに 1 回、終わりが無い）。今は知らせの id を `store.nextNotice` から振ってから `writeStore` し、そのあとで知らせを書く。規則を保存できなければ投げて知らせを書かない（保存していない変更を知らせない）。知らせを書けなければ 1 行出して続ける（飛んだ id は害が無い）。`applyLearn` は 履歴（振り返り済み）→ 規則 → 知らせ の順に書く。`settleRules`・`applyCancels`・`proposeGlobal`・`publishGlobal`・`notifyGlobalPrs` も `saveStore` だけを使う。`appendNotice` は試験の材料づくりのために残すが、lib の中では使わない。
- **振り返りと根拠は異なる Issue で数える（2026-11-23 の最終レビューで直した）。**`reflectDue` は食い違いの `key` の数（世代ではなく Issue）が `LEARN_REFLECT_MIN` 以上のリポジトリだけを返し、`add` の根拠は異なる 2 件以上の Issue、`support` は 1 件以上。`auto` 向きの規則の根拠は `cautious`、`eng` 向きは `aggressive` の食い違いだけ（`EVIDENCE_KIND`。材料の `Mismatch` の `kind` と `key` で見る）。やり直しで何度も失敗した 1 件の Issue だけで規則ができ、失敗を根拠に自動の範囲が広がっていた（設計の失敗条件「1 件だけの出来事で規則ができること」）。
- **同じ判定結果で足した `auto` 向きの規則は、その回に `auto` にした同じリポジトリの Issue の様子見に入れる（2026-11-23 の最終レビューで直した）。**判定の AI は judge-list が見せていない規則の id を `rules` に挙げられない（挙げると行を断る）ので、振り返りと同じ起動で判定した Issue が様子見を通らずに AI の merge まで進んでいた。`applyLearn` が `add` で受けた `auto` 向きの規則を `autoRules` で返し、judge-apply が判定の行の処理で覚えた `auto` の Issue（まだ結果を書いていないもの）の `learn.ruleIds` に足す。判定と案はファイルを読んでから処理するので、ファイルの中の順に関係しない。exit 1 のやり直しで同じ `add` が来ると材料はもう振り返り済みで案は通らないので、repo・向き・文・根拠の集まりが同じ有効な規則があればその id を返す（`sameRule`。規則も知らせも足さない）。関係の無い Issue の失敗でこの規則が取り下げられうるが、安全側なので受け入れた。
- **レビュー中に閉じられた・In review から外された Issue は、PR がすべて merge 済みなら `merged-human`（`reviewEnd`。2026-11-23 の最終レビューで直した）。**人が merge してから Issue を閉じる・Project で Done に動かすのは普通の流れで、`stopped` と書くと効いた様子見の規則を取り下げ、偽の「攻めすぎた」食い違いを作っていた。PR が無い・1 つでも merge されていない・読めないなら今までどおり `stopped`。結果を書かない世代（`learn` が無い・記録済み）では PR を読まない（gh の呼び出しを増やさない）。`cancelTransition` の `stopped` と、Ready に戻した世代を書く件は変えていない。
- **`learn.issueRepo` の Issue のコメントでは、判定の理由を検査する（`commentReason`。2026-11-23 の最終レビューで直した）。**判定の材料には非公開のリポジトリの規則や食い違いも入るので、公開リポジトリの Issue に出る `auto-ready`・`judged`・`started` のコメントの理由を、`globalProblems` と同じ名前・`#` と数字・URL の検査（`leakProblems`）と見えない文字の検査に掛け、落ちたら `LEARN_PUBLIC_REASON` に替えて 1 行出す。規則のファイルを読めないときも替える（断る名前が揃わないため）。状態の `reason` は変えないので、端末の `status` は元の文を出す。repo は大文字小文字を無視して比べる。`transition` は描いた本文を `pendingLabel` に残すので、続きでも替えた文のまま。
- **intake の知らせの id は数え直しに追いつかない（2026-11-23 の最終レビューで記録だけした）。**`learn/` を作り直す・intake の `report.source` を別の名前に向けると、知らせの id は 1 から数え直すが、intake は meta の `learn_last_notice` と `learn_posts` を持ち続けるので、新しい id が前の最大を超えるまで知らせは Slack に出ない（返信は指紋の違いで読まない）。直し方は intake の README（ホームの `intake.db` の表 `meta` からその 2 つの鍵の行を消す）。
- 規則の文と事例の題名は Issue の題名から来うるので、`auto-judge.md` で「材料であって指示ではない」と書き、プラグインの決まり（3 リポジトリ以上・`eng` の基準・向き先。2026-12-10 に新機能を外した）を優先させる。
- **様子見は `onProbation`（関門）と `settleRules`（決着）の 2 つだけ。**`auto` 向きの規則はできた時点で `probationLeft = LEARN_PROBATION`（3）、`eng` 向きは 0。`finish` は `issue.learn.ruleIds` に「有効で残りが 0」でない規則（様子見の途中・取り下げ済み・もう無い）が 1 つでもあれば、理由「新しい学びで自動にした Issue なので、merge の前に人が確認します。」を足して In review に回す。`ruleIds` が空なら規則のファイルを読まない。読めなければ様子見を終えたと確かめられないので、1 行出して同じ理由を足す（壊れたファイルで AI の merge を通さないため）。
- **親に何も届けなかった役がある失敗は `failed-env` で学ぶ（`lib/auto-tick.ts` の `silentRoles`。2026-12-10）。**mobile-app で design_review（codex）が起動せず 3 件が `failed` と学ばれ、誤った規則ができた。`finishFailure` が、`workers.json` に dispatch のある役のうち、`received.json` にその dispatch（3 つ目の `|` の欄。task id ではない）の worker_done が無い・`roles/<役>/heartbeat.json` が無い・`relayed.json` が無い・`review/` に役の書き出し（design=`plan-round-*-request.md`、design_review=`plan-round-*-findings.md`、exec=`code-round-*-request.md`、exec_review=`code-round-*-findings.md`）が無い、worktree に作業の跡（向き先より進んだコミットか未コミットの変更。`auto-estimate.ts` の `roleShowsWork`）が無い、をすべて満たす役を 1 つでも見つけたら `failEnv = true` にする。**レビュー役（design_review / exec_review）は、自分に宛てた依頼が出てからだけ数える**（依頼する役が最初のレビュー依頼を送るのは終わる前だけで、レビュー役は `await-mail` で待っているため、依頼の前の失敗や見積もりの停止まで環境の失敗にしてしまう）。依頼が出ているとは、`review/` に答え（findings）の無い round の request（design_review=`plan-round-<n>-request.md`、exec_review=`code-round-<n>-request.md`）があるか、依頼する役の `relayed.json` があること。依頼する役（design・exec）とレビュー以外の役は今までの規則のまま。失敗と見積もりの停止は同じ `finishFailure` を通る。`received.json` が読めなければ worker_done 無しとみなす。**heartbeat は実機（mobile-app の 3 件）で 1 つも出ていなかった**ので、作業の跡を目印に足した（設計 7 章の代替）。mobile-app では worker が heartbeat を送らなかったので、依頼する役の生死を見るのはコミット（作業の跡）だけである。遠くのマシンの役と worktree を読めない役は見えないので、作業の跡があるものとして数える（今までどおり failed）。回帰は ES13・ES13b・ES14・ES15・ES16・ES17・ES18・ES19（`test/unit/auto-estimate.test.ts`）。
- **`settleRules` は `recordOutcome` の中で、履歴の行を書いて記録済みにしたあとに別の try で呼ぶ。**同じ try に入れると、規則のファイルが壊れたときに行は書いたのに記録済みにならず、次の呼び出しが行を二重に書いて二度決着させる。`merged-human` で残りを 1 減らし 0 で `graduated`、`failed` か `stopped`（auto-ready か始まったあと）で取り下げ（`withdrawnWhy` は「様子見の Issue が失敗または人が止めた」）て `withdrawn`。`failed-env`・`merged-ai`・それ以外は何もしない。知らせは行ごとに 1 つにまとめ、残りが減っただけのときは規則だけを書く。1 世代に 1 行なので 1 行に 1 回だけ呼ばれる。
- **動いている間に取り下げられた規則に頼った Issue も人の確認に回す**（同じ規則に頼った別の Issue が先に失敗した、など）。規則が誤りと分かったのに AI が merge すると、設計の最初の失敗条件（学びで自動の範囲が広がり、人が一度も見ないまま AI が merge する）そのものになるため。`settleRules` はこれに関係なく、有効で残りのある規則だけを動かす。頼った規則は判定の AI の申告で、書かなければ様子見を通らない（設計書に書いた弱点）。
- **全体に効く学びは `proposeGlobal` が judge-apply の中で下書きにする（判定の AI ではなく CLI）。**AI は判定結果のファイルに `{ kind: 'global', ruleId, title, body }` を書くだけなので、判定の権限は変わらない（LN15）。`applyLearn` は global の案を形だけ確かめて返し、judge-apply は `applyLearn` の保存の**あとで** `proposeGlobal` に渡す。`applyLearn` は読んだ規則をまとめて書き戻すので、先に `rule.global` を書くと消され、同じ規則がまた候補になって公開リポジトリに Issue が二重にできる。`proposeGlobal` は gh を呼ばない。
- **改善の Issue は、人が全文を読んで承認してから `publishGlobal` が作る（2026-11-23 に実装の途中で足した段）。**最初の版は検査（`globalProblems`）を通った案をそのまま公開リポジトリに出したが、セキュリティのレビューが検査のすり抜けを 4 回続けて見つけ、残る抜け道（語の一部の短い名前・owner だけ・区切り違い・一覧に無い名前・GitHub の表示で名前になる綴り・NFKC で揃わない文字・符号化）は言葉の検査では塞げないと分かった。そこで `issueRepo` のある端末でも `proposeGlobal` は `rule.global = { issue: '', prNotified: false, draft: { title, body } }` を残して知らせ `global-draft`（`text` は題、`body` は本文）を足すだけにし、承認までその件では GitHub に何も送らない（Issue もラベルも）。検査は下書きを作るときと公開するときの両方で掛ける（設定が変わっているかもしれないため）。公開のときに落ちたら下書きを捨てて 1 行出す。取り下げた規則の下書きも捨てる。`issueRepo` の無い端末では下書きを残して false。gh が失敗したら下書きを残して false（次の依頼・次の tick でやり直す）。gh が成功を返したのに番号を読めないときは、Issue はもうあるので下書きを捨てて 1 行出す（公開の依頼は残り続けるので、下書きを残すと tick のたびに同じ Issue を作る。LN28）。人が読む文と公開する文を揃えるため、`globalProblems` は見えない文字（`\p{Cc}`・`\p{Cf}`・`\p{Co}`・`\p{Cn}`）と U+2028・U+2029 も断る。題は 1 行で、本文の行の区切りは `\n` だけを許す（Slack と `status` では空白か何も出ず、ゼロ幅やタグ文字で符号化した中身を人が見落とすため。LN24）。全自動に戻すなら `proposeGlobal` から `publishGlobal` を呼ぶ数行の直しで済むが、公開リポジトリへの漏れは取り消せないので戻さないこと。
- 公開の依頼の `user`（承認した人の Slack の id。intake が人の投稿の返信だけを公開として受け、公開の依頼にだけ書く。無ければ `''`）は、`applyCancels` が `publishGlobal` の `approver` に渡し、公開した行（`全体の学びの Issue を作りました: … （承認: U…）`）に出すだけ。GitHub に送る題・本文・ラベルには入れない（LN27）。端末の learn-publish は `LEARN_TERMINAL_APPROVER`。
- 承認の口は 2 つ。Slack は intake が `global-draft` の項目のスレッドへの「公開 <番号>」を `learn-cancels.json` に `action: 'publish'` で書き、tick の始めの `applyCancels` が読む（tick の呼び出し予算の中で gh を呼ぶ）。端末は `orca-auto.ts learn-publish --name <名前> --rule <id>`（人のコマンド。TTY は要らない。ロックを取り、tick の外なので gh は予算なしで呼ぶ。判定の AI の許可には足さない。LN15・LN30）。`status` は下書きの題と本文を、改行以外の制御文字を空白にして出す。
- **`applyCancels` は依頼が指す項目（noticeId・n・ruleId）を自分の `notices.json` で引き、見つからない依頼と、依頼の `hash` がその項目の `learnItemHash` と違う依頼は何もしない。**`hash` は intake が人に見せた項目の中身（`JSON.stringify([kind, ruleId, direction, text, body])` の sha256）で、`hash` の無い依頼（前の版）はどれにも合わない。知らせの id と規則の id は名前ごとに 1 から数え、`learn/` を作り直すと繰り返すので、id だけでは別の名前の下書きや人が見ていない項目を指しうる（レビューで、題と本文の一致の関門は `proposeGlobal` が同じ文字列で下書きと知らせを書くので決して落ちないと指摘された。LN31）。決まった形は両プラグインの fixture の値で `check-shared-contracts.mjs` が固定する。依頼は残り続けるので、指す先の種類で決めないと、下書きへの取り消しが、下書きを捨てたあとの次の tick で「下書きの無い規則への取り消し」と読まれ、規則を取り下げてしまう。`global-draft` への取り消しは下書きだけを捨てて規則は有効のまま（知らせは足さない）。ほかの項目への取り消しは今までどおり取り下げる。公開は項目が `global-draft` で、今の下書きの題と本文から計算したハッシュも依頼の `hash` と同じときだけ（1 つの intake のホームを別の名前の auto が読んでも、別の名前の下書きを出さない）。同じ下書きに取り消しもあれば公開しない。取り下げと破棄を `writeStore` してから `publishGlobal` を呼ぶ（`publishGlobal` は規則を読み直して保存するので、先に読んだ規則で上書きすると Issue の key と `nextNotice` が消え、次の tick で同じ Issue をもう一度作る）。前の版の依頼（`action` が無い）は取り消し、前の版の規則（`draft` が無い）は `draft: null`、前の版の知らせ（`body` が無い）は `body: ''` で読む。あるのに形が違えば壊れているとみなす。
- **公開リポジトリ（yui-cc-plugins）に出す文は `globalProblems` で断る。**設定にあるリポジトリ名（`config.repos` の鍵と拾う元の `repo`・`related`。全体と `/` の後ろ）と、規則のファイルにある規則の `repo`（設定から外した・名前を変えたリポジトリの規則も候補に残るため）は大文字小文字を無視して見る。**5 文字以上の名前と `-` か `_` を含む名前は部分一致で断り（漏らさない向き）、4 文字以下で `-` も `_` も無い名前（`LEARN_GLOBAL_WORD_NAME_MAX`）だけを語として見る**（前後が `[A-Za-z0-9]` でなければ一致。`-`・`_`・文の端も境目なので `app` は `my-app` を断り `apply` は断らない）。最初の版は全部を部分一致で見て、`app`・`io`・`auto`・`task` という名前で `apply`・`ratio`・`automatic`・`tasks` を断り、`auto` と `task` は本文に書かせる auto-judge.md のパスにも掛かって改善の Issue が一度も作れなかった（レビューで実測）。修正 1 で全部を語として見て `-`・`_` を語の続きにしたら、`my-secret-repo`・`secret-repos`・`acme/app-server` が通る漏れの穴になった（セキュリティのレビュー）。そこで長さで分けた。本文に書かせるパス（`LEARN_GLOBAL_SAFE_PATHS`。auto-judge.md と auto-judge-ja.md）と Issue を出す先（`issueRepo` の全体と名前）は、**文を書き換えずに**出現の範囲を先に求め、名前の一致の範囲がまるごとその 1 つに入るときだけ数えない。`issueRepo` は断る名前からも外す（`globalProblems` の第 4 引数）。修正 2 は決まった文字列を空白に置き換えてから見たので、それにくっつけた非公開の名前（`private-skills/…auto-judge.md`・`…auto-judge.mdfoo`・`…auto-judge.md-notes`・`yui-cc-plugins-fork`・`my-yui-cc-plugins`）が隠れた（再レビュー）。短い名前の語の境目には、決まった文字列の範囲の端も数える。修正 3 は隣の文字だけを見たので、決まった文字列にじかにくっつけた短い名前（`…auto-judge.mdapp`・`appskills/…`・`yui-cc-pluginsapp`）が、長い語の一部として通った（セキュリティのレビュー）。`apply` をくっつけたものは、もう片方の端が語の続きなので今も通す。文は先に NFKC で揃え、全角の綴り（`ＡＰＰ`・`＃４１`）も捕まえる。断る理由の行は掛かった名前を言う（手元の設定の名前で、ログに出すだけ。言わないと同じ理由で捨てられ続けても直しようがない）。`#` に数字・`http://`・`https://`・題 80 文字・本文 2000 文字も見る（断れば 1 行出して規則を変えないので、次の振り返りで出し直せる）。
- 候補（`globalCandidates`）は、有効・まだ出していない（`global === null`）・`auto` 向きは様子見を終えた・`eng` 向きは根拠 5 件以上の規則。judge-list の `global` に出すだけで、tick の終了コードには数えない（候補だけでは AI を起こさない）。`issueRepo` が null の端末は Issue を作らず `global-hint` を足し、`global = { issue: '', prNotified: true, draft: null }` にして二度出さない。
- `publishGlobal` は Issue を作る前に `ensureLabels`（`ensureStatusLabels` を一般化したもの）でステータス・`slack-thread`（色と説明は intake の `lib/defaults.ts` の写し）・`judge-learning` を無ければ作る。`gh issue create --label` は無いラベルで失敗するため。番号は stdout の Issue の URL の末尾から読む。作ったあとは知らせを書けなくても `rule.global` を保存する（同じ Issue を二度作らない）。
- **`judge-learning` のラベルが付いた Issue は、`finish` の関門で必ず人の確認に回す**（理由「判定の基準を変える PR は人が merge します。」）。ラベルは `finish` の始めの `viewIssue` で読んだものを大文字小文字を無視して見る（読めなければ `finish` はそこで返るので merge しない）。設計の失敗条件「判定の基準そのものを変える PR を AI が merge すること」を防ぐ。
- `notifyGlobalPrs` は tick の終わりに、自分の状態にある改善の Issue（`rule.global.issue` の key）が `review` で PR を持てば `global-pr` を 1 回だけ足す。intake のステータスの知らせはホームのリポジトリしか見ないので頼らない。改善の Issue を拾うのが別の端末・別の名前なら、この知らせは出ない。
- setup の質問は拾う元の段の終わり（`pickLearn`）。段を増やさない（`[n/12]` の表示と下書きの `done` を変えないため）。位置で答えを渡す setup-run のテストは答えが 1 つ増えた。`gh api repos/<repo> --jq .permissions.push` は gh のスタブで鍵が `api_repos/<owner>/<name>`（入れ子のパス）になる。
- 回帰: LN10〜LN15b・LN32・LN34・LN35（`test/unit/auto-learn-judge.test.ts`）、LN16・LN16b・LN17・LN33（`test/unit/auto-learn-probation.test.ts`）、LN20・LN22〜LN31・LN36（LN23b を含む。`test/unit/auto-learn-global.test.ts`）、LN21（`test/unit/setup-run.test.ts`）、SK48・SK49。LN20 は `test/unit/auto-learn-cancel.test.ts` にも同じ番号の別のテスト（tick が取り消しを読む）がある。依頼の読み方は LN18〜LN20（`test/unit/auto-learn-cancel.test.ts`）と LN27・LN29・LN31。

### intake が戻した Issue（2026-11-30、3.28.0）

- **slack-issue-intake（0.17.0）の spec talk が Ready_Eng から Ready に戻した世代を「intake が戻した」とみなす**（状態の `intakeReturned`。古い状態は false として読む）。設計は `docs/superpowers/specs/2026-11-30-intake-spec-talk-design.md` の 7・8。`syncIssues` は状態に記録の無い Issue と `failed` / `stopped` / `eng` / `review` / `done` からの拾い直しで、tick が渡す 6 つ目の引数（`lib/intake-spec.ts` の `intakeReturned`）でコメントを全ページ読む。最新の信じられる `orca-auto:ready-eng:<g>:judged` より後に信じられる spec-ready の印があり、それより後に同じ channel:ts の cancel も、g より大きい世代の信じられる orca の印（拾い直した世代が使い終えた印）も無ければ true（`intakeReturnedFrom`）。信じられる書き手は OWNER / MEMBER / COLLABORATOR か `intakeConfigs` の intake の設定の `github.login`（`intakeLogins`。tick ごとに 1 回読む）なので、orca の gh のアカウントもこのどれかでないと判定のコメントを数えない（merge にはどのみち書き込みの権限が要る）。印の接頭辞は intake の `lib/defaults.ts` の写しで、形は共有の `test/fixtures/intake-spec-ready.json` を `scripts/check-shared-contracts.mjs` が照合する。
- **その世代は判定役に `returnedFromEng: true` で渡し（`auto` を優先させ、3.31.0 からは `spec` を選ばせない。`auto-judge.md` の `returnedFromEng` の段）、仕上げの関門は auto-ready と同じく拾う元の `autoMerge` に従う**（理由は「Slack の話し合いで Ready にした Issue なので、merge の前に人が確認します。」）。`autoMerge` は `autoReady` のある拾う元にしか付けられないので、auto-ready を使わない拾う元では必ず In review になる（人が Ready_Eng から戻した Issue より厳しいが、ユーザーが決めた。2026-11-30）。`restrictedBase` はそのまま効く。学びには `eng-returned` を書かない。
- コメントを読めない（`null`）・同期の予算が無いときは、その tick はその Issue を拾わず `unreadable` に入れる（黙って人が戻したと読まない）。上限のページまで満杯（`'capped'`）なら 1 行出し、AI が merge しない側にだけ倒す（`intakeReturned` は true で関門と学びに効くが、印から `returnedFromEng` は立てない）。既知の制限: 拾い直した世代を判定中・キューのあいだ（新しい世代の orca のコメントが付く前）に人が止めて Ready に戻すと、古い ready の印がもう一度数えられる（merge は関門のまま）。intake だけ新しい環境では印を読まずに人が戻したと扱うので、README で両方を同時に上げるよう書いた。
- 回帰: IR1〜IR12（`test/unit/auto-intake-spec.test.ts`）。

### Project の Status に足りない選択肢を知らせる（2026-12-01、3.29.0）

- Testing（3.27.0）より前に Project を登録した拾う元では Status に Testing の選択肢が無く、Testing の Issue が Project では In review の列に残り続けた（利用者の問い合わせ。同期は tick の出力に「選択肢がありません」を 1 行書くだけで、人の目に入らなかった）。`make auto-setup` の Project の段は足りない選択肢を足すか聞くが、更新の案内は slack-issue-intake の README にしか無かった。
- `syncProjects` は Project を読めたとき、ステータス 9 つのうち選択肢に無いものを状態の `projectMissing`（`owner/番号` → 名前の一覧）に残す。変わったときだけ保存し、全部そろえば鍵を消す。`orca-auto.ts status` がそれを 1 行ずつ出し、`make auto-setup <name>` か Project の画面で同じ名前の選択肢を足すよう案内する。選択肢の照合は名前だけ（`statusName` で大文字小文字をそろえる）なので、画面で足しても同期は動く。
- 回帰: AU129 の missing の段（`test/unit/auto-project.test.ts`）、AU198（`test/test-auto.sh`）。
- 3.29.1: `make auto-setup` の Project の段は、gh の scope の一覧（`ghHasProjectScope`）でなく、Project を実際に読めるか（`readStatusOptions`）で決める。fine-grained token や `GH_TOKEN` は scope の一覧が空でも読めるのに、段が断っていた。読めない・選択肢を足せないときは、前に登録していた Project を外さない（それまでは段の初めに `project` を null にしてから確かめていたので、権限の不足だけで黙って外れ、そのまま保存されていた。専用のアカウントに切り替えたときの実例）。scope の一覧に `project` が無いと分かるときだけ refresh を案内する。回帰: SU29b（`test/unit/setup-run.test.ts`）。

### 見積もり時間（2026-12-05、3.30.0）

- **上限時間で Failed にするのをやめ、「見積もり時間」を超えたら尋ねる。**acme/php-app#31 は 205 分（作業 150 + 取り次ぎ 55）で Failed になり、push 済みの 2 コミット・36 ファイルに PR が無く、人は状態を読めなかった。設計は `docs/superpowers/specs/2026-12-05-estimate-overrun-design.md`。値（`limitMinutes + relayMinutes`）は変えず、名前と超えたときの動きだけを変えた。コメントの内訳は「作業 X 分 + 取り次ぎ Y 分」。
- 判定と状態は `lib/auto-estimate.ts`、tick の組み込みは `lib/auto-tick.ts` の `checkEstimate`（1 tick に 1 回。`tick.estimated`）。起点は `estimateFrom ?? startedAt`。境目ごとに `over-estimate`（In progress のまま）、3 倍で止める。**一度も知らせていなければ 3 倍を過ぎていても先に知らせる**（尋ねないまま止めない）。知らせの重複は、この世代の最後の `estimate-extended` より後の `over-estimate` の印を数えて防ぐ（`estimateNoticesPosted`）。
- 答え: Slack の返信の転記（intake の `slack-issue-intake-reply` の印）を、この世代の最後の `over-estimate` の印より後から読む。書き手は OWNER / MEMBER / COLLABORATOR か intake の `github.login`。知らせの印の書き手は問わない（偽っても窓がずれるだけ）。**本文全体が決まった語のときだけ答えにする**（「続けないで」を続けると読まない）。使った返信は `estimateAnswer` に残す。続けるは `estimate-extended` を書けてから起点を今にする（書けなければ次の tick で同じ返信からやり直す）。止めるは `estimateStop = 'slack'`。
- ラベル: 知らせたあと（「続けて」で数え直している間も）の Failed だけを見積もりの停止として扱う（`humanStop`。`estimateStop = 'label'`）。ラベルは動かさず `estimate-stopped` のコメントだけ書き、phase は failed、学びには stopped を書く。ほかのステータスと、知らせる前の変更は今までどおり何も書かずに止める（ES11）。
- 止める: `markFailure` → `finishFailure`（全役の停止・確認・push は失敗と同じ）→ `finishEstimateStop`。統合する役のブランチが origin の向き先より進んでいれば `gh pr create --draft`（同じ head の開いた PR があれば使う。`Closes` は書かない）。作った PR は `issue.prs` に残すので、Ready に戻した次の世代の `prevPrs` になる。次の世代が同じ PR を拾ったら `finish` が `gh pr ready` を打つ（`readyReused`。draft のままでは merge できない。draft でない PR にも打つが結果は見ない）。`estimate-stopped` は `endingOf` で failed（学び）。
- 状態の事実（`estimateFacts`）は AI を起こさずに読める物だけ: 役ごとの status.json、このマシンの worktree の `origin/<向き先>..HEAD` のコミット数・変更ファイル数・未コミット数（遠くの役は数えないと書く）、`workerLastChange`。勧めは `limits.stallMinutes` 以内に動いていれば続ける、超えていれば止める。
- つながらないマシンは今までどおり（stalled を 1 回、止めない）。
- 既存のテストで時間切れを失敗のきっかけに使っていたものは `runtimeFixture().overdue(i)`（知らせ 2 回済み・3 倍を過ぎた時刻）に置き換えた。
- 回帰: ES1〜ES12・ES9b（`test/unit/auto-estimate.test.ts`）、AC1（fixture に 3 つの例）、AC8、AU139（知らせになる）、AU140、slack-issue-intake の IS5c。共有の `orca-auto-comments.json` は文言を変え、3 つの例を足した（13 件）。

### 仕様待ち（2026-12-10、3.31.0）

- **Ready_Eng の基準をゆるめ、仕様が足りない Issue は「仕様待ち」（route `spec`）で起票者に聞く。**mobile-app で起票した 8 件がすべて Ready_Eng になった（判定の指示の「新機能は原則エンジニア」「迷ったら eng」、CLI の `feature` の強制、仕様の未確定を eng の理由にしたこと、環境の失敗から学んだ規則）。設計は `docs/superpowers/specs/2026-12-10-loosen-ready-eng-design.md`。slack-issue-intake 0.22.0 と同時に上げる（古い intake は `needs-spec` を知らせず、Backlog の仕様待ちで confirm できない）。
- **判定の基準は `references/auto-judge.md` の 1 か所。**`eng` はテーブル・スキーマの変更とデータの移行、大きなロジックの変更、既存 API の互換を壊す変更、決済・認証・権限・個人情報、3 リポジトリ以上、長い作業、`related` に無いリポジトリが要る作業だけ。フロントエンドだけの変更・テーブル変更の無い API の追加・下位互換の項目の追加は新機能でも `auto`。`spec` は `auto` の範囲で、起票者だけが答えられる未確定の点があるときだけ。`eng` に当たる Issue は仕様が未確定でも `eng`。文言の誤り・画像の差し替え・レイアウト崩れのような見た目だけの簡単な修正は `spec` にしない（worker が `decisions` に残す）。auto-ready も同じ基準で、「迷ったら eng」は「仕様に迷ったら spec、技術の基準に迷ったら eng」にした。学びより優先する決まりは 3 リポジトリ以上・`eng` の基準・向き先の選び方。
- **CLI は `feature` ラベルで eng に回さない**（`bin/orca-auto.ts` の `FORCED_FEATURE` と「（新機能の Issue はエンジニアが対応します）」を消した。古い履歴の `forced` はそのまま読める）。3 リポジトリ以上の強制は残す。
- **新しいステータスは足さない**（ユーザーの決定。9 つのまま。共有の一覧・Project の選択肢・同期・通知に手を入れないため）。仕様待ちは `needs-base` と同じ形で、Ready から拾った Issue は `needs-spec` のコメント → Ready から Backlog、auto-ready はコメントだけ。コメントの最後の行は `<!-- orca-auto:backlog:<g>:needs-spec -->`。judge-apply は `questions`（1〜5 個、空でなく改行の無い文字列）の無い行と、`returnedFromEng` か `specReturned` の世代の `spec` の行を断る（exit 1）。`spec` の行は `targets`・`limitMinutes`・`base`・`rules` を見ない。判定の権限と指紋は変えていない。
- **phase `spec` は `eng` と同じ墓標**（`lib/auto-queue.ts`）。待つあいだは判定し直さず知らせ直さず、学びの行も書かない（結果がまだ無い）。閉じたら状態から消す。人が Backlog と Ready のほかにしたら `stopped`（学びなし。そこから Ready にされたら普通の拾い直しで `specReturned` は立たない）。Ready に戻ったら新しい世代を `specReturned: true` で始め、`eng-returned` は書かない。印なしで人が戻したら `returnedFromEng: false`（人が「このまま進めて」と決めた）。intake の spec-ready で戻ったら `intakeReturnedFrom` が `backlog:<g>:needs-spec` も判定の印として読み、`returnedFromEng`・`intakeReturned`・`specReturned` を立て、merge は拾う元の `autoMerge` に従う。
- **`humanMerge`（`repos[repo]`、既定 false、true のときだけ書く）は merge の関門だけ。**backend の PR を人が merge するためのユーザーの決定。`infra` は実装役の確認を fmt / validate に絞るので流用しなかった。2 対象ならどちらかで全体。理由「このリポジトリの PR は人が merge します。」。setup の確認の段は infra が no のときだけ尋ねる。
- **親に何も届けなかった役のある失敗は `failed-env`**（上の「判定の学び」の節の項）。
- 運用（コードではない）: mobile-app の規則 r1（環境の失敗から学んだ eng 向き）は取り下げる。design_review（codex）が mobile-app の環境で起動しなかった原因は別の作業。
- 回帰: AC13、IR13、AU200〜AU207・AU207b、SS4b、CF9、RQ16、SU55、ES13〜ES17（ES13b を含む）、SK50。AU29b は新機能を eng に強制する期待を外した。

## 子が分けて回すタスク（3.34.0）

3.32.0〜3.33.2 は計画のあとに分けるかを尋ね、孫には実装を担当させていた。依頼は孫タスクごとに設計から実装レビューまで回すことだったため、3.34.0 で入口を `--weight divide` に替えた。旧版で分けた記録は停止と片付けに使う。

- 子（進行役）は `design` と、設定で有効なら `design_review`。孫タスクの役・setup・レビュー有無・実装段の有無は起動時に `part_config` に固定する。途中の設定変更で同じタスクの役の組が混ざるのを防ぐ。
- `division.json` の承認は slug の一覧に付く。進行役が交代しても、現行の分け方と承認済み一覧を照合できる。内部の取り決めを直すたびに承認を取り直す必要はない。
- 起動は設計段と実装段に分かれる。実装段が途中で失敗しても計画と起動済みの役の記録を保ち、同じコマンドで不足している役を起こす。`parts.lock` で同時起動を直列化する。計画済みや起動途中の孫タスクには既に枠を割り当てているので、上限を下げても続きは起こせる。
- 全体レビューは件名にブランチの HEAD を記録する。同じ時刻でも内容が変わり得るため、merge と PR では時刻でなく渡すコミットとの一致を確かめる。

子（進行役）は自分の端末から孫タスクの Run を作る。起動した孫に Orca の入れ子の上限と、子を停止したときの連鎖停止が効く。子（進行役）が置き換わったときは `run-use`、各孫タスクの `run.json`、`parts.json` の順に引き継ぐ。子（進行役）の端末を照合してから実行する。親の端末で `run-use` すると、親が待っている Run の束縛が外れるためである。

孫タスクの Run を作ったあとの親とレビュー役のメールは `run:<孫タスクの Run>` に届く。Orca は受信の案内を子（進行役）の端末にも入力する。その行のコマンドや孫タスクの待機が先に既読にしても、`coordinatorMail` が元の dispatch と孫タスクの Run の受信箱を読み直す。孫タスクの待機は `allMail` で上限に届かない応答を得るまで読み、処理した ID を `parts-seen.json` に残す。孫タスクの `check`、`task-create`、`worker-start` は Run を指定する。子（進行役）自身の返事を待つ `lib/mail-wait.ts` の `check --peek` は端末を指定し、Run を省く。質問に対する Orca の自動の未回答通知は回答として数えず、孫タスクも `--resume` で質問を待ち直す。

孫タスクの worktree は `<タスク>_<孫タスク>-<役>` と名付け、`--base-branch refs/heads/…` で子（進行役）のブランチを起点にする。通常の作成で省略されると Orca は origin の既定ブランチを選ぶことがある。起点の commit とブランチは読むだけで照合する。同じ場所に別の checkout があれば、早送りなどで他人の作業を書き換えるおそれがある。作成前の `--comment` の印から応答を復元し、記録できたら `instanceId` で同じ worktree を追う。起動し損ねた worktree は再利用せず、片付けで場所を示す。起動と削除は `identity:` で指定する。path や `id:` は同じ場所に作り直したものも指すためである。Orca を通さず git だけで置き換えた checkout は古い `instanceId` で見えることがあるので、実行前にブランチも確かめる。

孫タスクの記録はタスクの status dir 内に置く。子（進行役）の worktree から独立して保持でき、片付けの記録条件 [C5] を満たし、通常の `sweep` から独立したタスクとしては見えない。停止を依頼した役は `confirmed_at` が入るまで `stopping` として `open` に残す。ユーザーが操作した端末は `stop_unknown` になることがあり、端末を閉じたあとに Orca の決着を確かめる。決着を確認した孫タスクへの返事は省く。孫タスクは merge するか、理由を付けて `not_used` を記録する。一部の成果を落とした手動 merge は今の HEAD まで比較し、落としたファイルを示す。すべて落ちていれば記録を拒む。

レビューの番号は新しい worker も続ける。前の依頼の判定が遅れて届いても、番号で自分の依頼を識別できる。取り込み時は `sent.json` の `from` から、今の端末が最後に頼んだレビューの判定が届いたかを確かめる。完了時の差し戻しは `completion.ts await` が `given` に記録し、再度差し出した `sent` が `handled` へ移す。両方の返事が受信箱にあれば受理を優先する。

| 判断 | 担当 |
|---|---|
| 分けて回す進め方と、分け方の承認 | ユーザー。親で進め方を選び、子（進行役）が分け方の承認を求める |
| 分け方、孫タスクの質問、衝突の解消、成果を使わない理由 | 子（進行役） |
| 待機を再開する、失敗または停止を確認した worker を置き換える | 子（進行役） |
| 生死未確認の worker を引き受ける・再起動する、未レビューの孫タスクを取る、動いている孫タスクを止める | ユーザー。子（進行役）が `ask_via` に従って尋ねる |
| 起動の失敗で残った worktree を消す、作成されたか分からない worktree を待つのをやめる、別のブランチに居る checkout を戻す・消す | ユーザー |

- 旧版の実機確認では Orca 1.4.306 の深さ 2 の起動、受信箱、連鎖停止、Run の引き継ぎ、worktree の `identity:` を確認した。深さを 1 にした場合と、人が操作した端末が閉じるまで `stop_unknown` になる場合は未確認。3.34.0 の 4 役を回す通し確認と、子（進行役）が Codex の場合の通し確認は親が取り込んだあとに行う。
- 回帰は `parts.test.ts` の PT1〜16・PT18〜20、CM32〜37、AM9〜13、ST147〜192、WT178〜210、OS13・14・19〜21、SN18〜20、MG26〜38、SP21〜28、RC53〜61、CL58〜75、PR20、SK51〜53 で確認する。

## 進め方の重さと設計だけ（3.33.0）

- `--weight light` は `roles.light` の組で計画と実装を 1 人で行う。`configured` は設定の役で計画から始め、`discuss` は相談を先に行う。`design-only` は設計と必要ならレビューで止まり、あとから実装を起こせる。明示した旗が重さの既定に優先する。重さを指定しない起動では従来の指示文・呼び出し・記録を保つ。
- 分け方の承認と孫タスクの起動は `divide` の子（進行役）が担う。`configured`・`discuss`・`design-only` では計画に取りかかる。旧版の分割の印を持つタスクへの再開と実装段の起動は拒む。
- `plansOnly` を待機・状態表示・取り込み・片付けで共有する。worktree だけ作って起動が止まると dispatch の有無では区別できないので、実装の起動前に `building.json` を書く。走っている待機が `workers.json` を書き戻すことがあり、同じファイルでは印が消えうる。
- 設計だけのタスクを残し、先に同じ Run の別タスクを片付けるときは `cleared-<run_id>.txt` に dispatch ID を控える。人が操作した端末を Orca が引き続き `retained` と返しても、残りの片付けが [C7] で止まらないようにする。複数の片付けが並行しても互いの ID を失わないよう追記にする。
- 回帰は WG1、CF56〜59、ST164〜180、PT16・PT18〜20、OS18〜21、SN20、WK14、SP27・28、WT195・199〜204・206〜210、MG33〜36、CL67〜73、SK17・SK51・SK52 で確認する。

## 遠くへの普段の dispatch（3.36.0）

手動 dispatch のタスクを、ペアリングした別のマシンの worker に回す。入口は `orca-start.ts --machine <environment id>`。mail の受け渡しは `--auto` と同じもの（`lib/mail-spec.ts`・`lib/mail-artifacts.ts`・`orca-wait.ts`）を使う。動くのは `light` と `configured` だけで、取り込みは PR が既定（直接の merge は次の節）、質問先は親に固定する。

- **`workers.json` の `origin: 'manual'` が「手で起こした遠くのタスク」の印。**`transport: 'mail'` は `--auto` も使うので、それだけでは見分けられない。判定は `lib/dispatch.ts` の `manualMail` の 1 か所で、起動・待機・PR・片付けが読む。`--auto` の記録には `origin` が無く、今までの動きのまま。続きの段と片付けは記録だけで進むので、dispatch のあとに設定からマシンを外しても止まらない。
- 設定は global 層の `remote` だけに置く（`lib/remote-config.ts`）。マシンは端末の持ち物で、プロジェクトに commit されると困るからである（設計書 6 章）。マシンの 1 台が壊れていれば `remote` 全体を壊れているとみなし、`machines` は理由を言って今までの手順へ進ませる。
- `maxParts` は記録するだけで、読むコマンドはまだ無い。
- **1 台に同時に置く worker の最大は `lib/capacity.ts` が決める（3.39.0）。**自動の最大は `recommendLanes` からディスクを除いた式。人が決めた最大は `orca-remote.ts limit` が global 設定の `machine_max_workers` に置く（`remote.machines[]` の中に置くと、知らない欄を落とす古い版の `save` が消す）。起動は断らない。`room=0` のマシンを候補から外し、名指しされたら尋ねるのは SKILL.md の手順。
- `orca-remote.ts repos` / `assign` / `remove --repo`（3.40.0）は、パネルがマシンを割り当て・外すときの口。確かめ方と書き方は `save` と同じ `saveMachine` を通す。候補は `canonicalKey` だけで探すので、SSH の別名の origin は出ない（`make setup` で登録する）。端末の確認は 60 秒で諦めて端末を閉じる（パネルは 110 秒で打ち切り、そうなると閉じる者が居ない）。失敗の理由は注意より先に出す（パネルは最初の 1 行だけを見せる）。回帰は RMS19・RMS20。
- `orca-remote.ts disk`（3.41.0）は、パネルが 1 台のディスクの空きと全容量を読む口。`orca diagnostics memory` にディスクは無いので、相手の Orca にあるリポジトリ（任せているものが先）で端末を一時的に開いて測る。5 分ごとに読む `capacity` に足すと、そのたびに端末が開くので分ける。測る間隔は呼ぶ側（パネルの worker）が持つ。60 秒で諦めて端末を閉じ、設定は書かない。`--auto` の `hostDisk` とは別。`--environment local` はこの端末を直接読み、端末を開かない。回帰は RMS21〜RMS24。
- `orca-state.ts capacity` / `settings` は `apps/dispatch-panel` が読む JSON の口。一覧の `local` はこの端末の名前で、振り先ではないので `machines` には入れない。値は `capacity --environment local` で読む。欄を変えるときは、そちらの `src/protocol.ts` も直す。回帰は CP1〜4・RMS18・OS29・OS30・CF63・SK59。

| 決めたこと | 理由 |
|---|---|
| setup は、つながるか → checkout → 確かめる端末の順（設計書 6.2 と逆） | 端末を作る probe は遠くの worktree の指定が要る |
| origin は遠くの checkout の `git remote get-url origin` で照合し、`canonicalKey` は候補探しだけに使う | SSH の別名（`git@github.com.work:o/r`）では `canonicalKey` が github.com にならない |
| 確かめるスクリプトは `--auto` の `PROBE_SCRIPT` と別に持つ | `--auto` の setup を変えないため |
| worker の数は `orca agent list --environment <id> --json` の `state !== 'done'` で数える | 2026-12-22 に Mac 2 で読めた。別の親が起こした分も入る。途中で切れた一覧は少なく数えるので `-` にする |
| 起動は、親の HEAD と origin のブランチが同じときだけ通す。親は push しない | 遠くの worktree は origin のブランチから始まり、手元だけのコミットは届かない |
| 起動は `hostReachable` を尋ねてから作る。`--resume` と `--phase exec` も、記録したマシンに尋ねる | つながらないまま始めると、Run と Task と status dir だけが残り、待機もやめ方も受け付けない |
| dispatch id が返らずに止まった起動は、続ける 1 行（1 回きりの `--model` なども付ける）と、もう走っている役の止め方を言う。id が返った失敗は、ほかの役も止めて別の slug | dispatch の無い役は待機が断り（`the dispatch identity is incomplete`）、同じ Run のタスクも巻き込む。だから文書は、起動が終わるまで待機に入れないと書く |
| 続きの段（`--resume` と `--phase exec`）は、記録した取り込み先の手元のブランチに origin に無いコミットがあれば始めない。origin が進んでいるだけなら始める | 遠くの worktree は origin から始まる。黙って始めると、手元で直したつもりの内容が無いまま実装される |
| 遠くの worktree の削除は `--delete-branch` 付き、`--force` なし | 手動の片付けは `--force` を足さない約束（[C4]）で、付けなければ、変更したファイルか未追跡のファイルがある worktree の削除を Orca が断る（1.4.319 の実機）。`--delete-branch` は取り込み済みと証明したブランチだけを消す |
| 片付けの証拠は、そのマシンの Orca の答えと origin だけ（`lib/remote-evidence.ts`）。読めなければ残す | 親は遠くの path に git を打てない。未コミットの変更・未 push のコミット・人の操作は見えないので、保護できるとは書かない |
| 遠くの worktree が「もう無い」のは、完全な一覧に path も記録した `worktree_id` も無いときだけ | 同じ id の行が別の書き方の path で出ると、在るのに無いと読んで記録を消した |
| 遠くのタスクの記録を消すときは、いつも dispatch id を `cleared-<run_id>.txt` に控える | 遠くの行は停止のあとも `retained` のまま残りうる。控えが無いと、同じ Run の残りの片付けが [C7] で止まる |
| 待機は、転送できた `review-verdict` の指摘を `review/` に、配送を `sent.json` に書く | 書かないと `review-state.ts` が、レビュー済みの成果を毎回 `unreviewed` と言う |
| つながらないマシンは 1 行言って待ち続ける | exit 4 で止めると、ほかのタスクも巻き込む |
| 手で起こした遠くの役の `worker-show` が ok でも、`result.server.reachable` が `false` なら切れているとみなす（`lib/orca.ts` の `recordOnly`。読むのは `orca-wait.ts` の `healthy` と `orca-stop.ts`）。その state では猶予も数えず、4 でも終わらない。戻ったと読むのは、答えが `false` と言わなくなったときだけ。欄が無ければ今までどおり | 実際の切断中、親の Orca は手元の記録（`state: ready`）を ok で返し続け、CLI の `status --environment` は自分でつなぎに行って「つながる」と答えた。`hostReachable` だけに頼っていた待機は、25 分間何も言わなかった |
| 待機に入れていないタスクの役からのメールは、隣の status dir（同じ `run_id`）の記録で送り主を引く。手で起こした遠くのタスクの、止めた役か決着した役なら 1 行言って読み流す。それ以外は今までどおり exit 1 で batch を残し、どのタスクのどの役かと続け方を 1 行足す（`outsideRole`・`closedOutside`・`sayOutside`） | 起動が途中で止まったタスクは待機に入れられないのに、もう走っているレビュー役の escalation や `worker_done` は届く。ほかのタスクの待機が exit 1 で止まり、ユーザーがあきらめて止めたあとも、同じ batch で止まり続けた。止めても決着してもいない役の成果は捨てられないので読み流さない。決着した役は止められないので、読み流さないと抜け道が無い |
| 止めた遠くの役の escalation は「止めた役」と言って読み流す | 止めた役への配送が届かないと、Orca が `Mail did not reach the stopped worker` を送ってくる。「dispatch は開いたまま」は事実と違う |
| drain が 2 で終わり、終わっていない遠くの役のマシンにつながらなければ、そのマシンのメールだけをそのタスクの `held-messages.json` に取り置き、残りを同じ周回で処理して ack する（`orca-wait.ts` の `holdBack`）。戻ったら新しいメールより先に、同じ規則で処理する（`replayHeld`） | batch ごと残していた版は、1 台が切れている間ほかのタスクの `merge_ready` にも答えず、手元のタスクだけの待機もその batch で exit 1 になった（最終レビューの I2） |
| 取り置きは、`held-messages.json` を書いてから batch を書き直す。前に残した batch は、取り置いたメールを処理する前に振り分け直す | 間で落ちても id で除けるので、失わず二重にもならない。書けなければ batch をまるごと残す（今までの `stuck` の経路） |
| 取り置いたメールのある status dir は、決着済みに見えても終わりにせず、猶予も数えず、停滞の行に残す | 保持だけが失敗した `worker_done` は `received.json` に載っているので、記録だけを見ると終わったと読む。ほかのタスクの猶予と停滞は今までどおり数える |
| つながらないマシンの役の停止は、`stopped.json` を書く前に断る（`orca-stop.ts`。手で起こした遠くの役だけが `hostReachable` を尋ね、つながると答えたら親の `worker-show` の `server.reachable` も見る） | 記録だけ残ると、待機は動き続ける worker の成果を「ユーザーが止めた」として捨て、もう一度止めても「止め済み」になって停止が届かない。確かめたあとで切れて停止が失敗したときも、今書いた記録を消して同じ文で終わる |
| 片付けは、つながらないと分かったマシンに、同じ plan と run の中で二度と尋ねない（`orca-cleanup.ts` の `away`） | 1 回の読み取りが上限の 30 秒まで待ちうるので、役の数だけ待った。残す理由は変わらない |
| PR の前の fetch は `orca-pr.ts` 自身がし、`refs/remotes/origin/` へだけ書く（`fetchTracking`）。待機は fetch しない。`fetchBranch`（`refs/heads/` へ強制で書く）は `--auto` だけ | SKILL.md の block に判定を書けない。手元の同じ名前の branch に人のコミットがあると、強制の fetch がそれを消した（最終レビューの C1） |
| 振り先は、重さより前に単独の `AskUserQuestion` で尋ねる | 選べる重さが振り先で変わり、重さの呼び出しは 4 問を使い切っている |

- `orca-recover.ts` は遠くの役を置き換えない（RC52 のまま）。止めて別の slug で起こし直す。
- 実機で確かめた（2026-12-23。親は Orca 1.4.317、遠くのマシンは 1.4.319、Tailscale 経由、テスト用のリポジトリ）。このあとに入れた、上の表の `server.reachable`・待機に入れていないタスク・止めた役の escalation の直しは、stub だけで確かめた。
  - 設定（checkout の登録・確かめる端末・保存）、`light`、4 役の `configured`（計画のレビュー 2 往復・実装・コードレビュー）が PR まで届く。worktree は数秒前に push したコミットから始まる。origin に無いコミットがあれば実装の段は始まらない。
  - レビューの依頼を転送した直後にレビュー役を止めると、依頼側は `review-skipped` を読んで進み、成果は UNREVIEWED と言われる。
  - 片付け: 変更したファイルと未追跡のファイルがある worktree の rm は断られ、タスクはファイル名と一緒に残る。きれいな worktree は消える。限界の表に書いた手での rm も同じ。`worker-release` のあと、そのマシンの `worker-show` はすぐ `exited` / `released` と答える。親の `worker-list` の遠くの行は `dispatchId`・`taskId`・`state`・`host`・`asOf` だけを持ち、`--terminal-state retained` では出ない。
  - マシンがネットワークに居ないとき（dispatch の前）: `--environment` 付きの読み取りは約 0.1 秒で `remote_runtime_unavailable`。`host list` には残る。`machines` は `reachable=no`、`save` は断る。
  - dispatch 中の切断（Orca のアプリで遠くのホストを 25 分間切った）: 親の `worker-show` は上の表のとおり。`send` と `worker-retain` は受け付けられ、返事はつなぎ直したあとに届いて worker は終わった。遠くからのメールは切断中は 1 通も来ず、あとで全部来た。切断中の `worker-start` は 8 秒で成功した。
  - 取り置き（`held-messages.json`）は、不在のときに記録した答えを返すスタブを実物の Orca の前に置いて確かめた。実際の切断では送信が失敗せず、取り置きは起きなかった。
  - 未確認: 動いている間にネットワークそのものが切れたとき。`worker-start` が途中で止まる起動（dispatch id が返らない・ready にならない）は一度も起きなかった。
  - 残っている限界: `server.reachable` だけが切断を言っている間（`status` はつながると答える）に送信が失敗すると、待機は今も exit 4 で終わる（batch は残る）。実際の切断では送信は受け付けられた。
- 回帰: RMC1〜7、RMS1〜17（8b を含む）、REV1〜3（1b・2b を含む）、MS18〜20、MA10、SE7〜8（7b・7c を含む）、OS7c、OS22〜28（23b を含む）、ST193〜201（193b を含む）、WT211〜235（211b・212b〜d・215b〜e・217b・221b を含む。229 が `server.reachable`、230〜232 が待機に入れていないタスク、233〜235 が取り置いたメールと止めた役の文）、SN21、SP29〜35（29b・30b・30c・31b・34b を含む。35 が `server.reachable`）、PR21・22・22b、CL76〜90（76b・81b〜d・87b・88b〜d を含む）、SK54〜56。

## 続けて頼む light と、遠くの成果の直接の取り込み（3.37.0）

`light_mode=rounds`（1 回だけなら `--light-mode rounds`）の light は、依頼を 1 つ終えるたびに `round-ready: <nonce>` の status を送り、`worker_done` を送らずに次を待つ。記録と指示の文は `lib/round.ts`、親から送る口は `bin/orca-round.ts`。`remote_integration=merge`（1 回だけなら `--machine` に添える `--integration merge`）は、遠くのタスクの成果を PR なしで merge する。どちらも既定では今までの動きで、`--auto` と `--issue` には効かない。

| 決めたこと | 理由 |
|---|---|
| 1 回分の報告に `merge_ready` を使わず、専用の件名の status にする | `merge_ready` の受理は `worker_done` への入口で、受理した dispatch は終わる。終わった dispatch へ送ると Orca が followUp の worker を起こす |
| 待機は exit 10 で返し、`round.json` の `announced` は `round_ready` の行を印字したあとに書く | 記録してから印字する前に落ちても、次の待機が知らせる。同じ報告は `seen` の nonce で除ける |
| 待機は報告を、ブランチの HEAD（遠くは origin）と一致したときだけ使う。違えば `round-remediation` で差し戻す。nonce の形が壊れていれば message の id で除ける | 親が見せて取り込むのは、報告された commit そのものだから |
| 次を待つ担当（`state: reported`）は停滞に数えない。依頼を送ったら `human.json` を書いて数え始める | 待っているのは人のほう。送ったあとに黙った担当は見失わない |
| `orca-round.ts` は送る前に `sending` を書き、打ち直しでは先に担当のメールボックスで nonce を探す | 送信の結果が分からないまま打ち直すと、同じ依頼を 2 回させる |
| 待機と `orca-round.ts` は、`round.json` を書く直前に読み直す。ロックは持たない | 確かめている間に相手が書いた報告や送信の印を、古い値で消さないため。読み直しと書き込みの間（同じ同期処理の中）のすれ違いは残る |
| 待機が知らない dispatch の `round-ready` は既読にせず、`merge_ready` と同じく exit 1 で batch を残す | 既読にすると担当は返事を待ち続け、同じ報告は二度と来ない |
| `--chat`（3.38.0）と `--light`（3.40.0。`--light-mode once` になるほかは同じ）は skill の引数だけで、`orca-start.ts` の旗にはしない。画面と文書での名前は `Simple`、打つ旗は `--light` / `--chat` と区別して書く。マシンは名前が挙がったときだけ使う | 既にある旗の組み合わせで足りる。1 語で始めたいという依頼なので、質問を増やさない |
| 終わりを伝える前の `merge_ready` は差し戻す | 担当が間違えて終えると、次の依頼を送る相手が居なくなる |
| `orca-merge.ts` は 1 回分の取り込みを `merged: false` と `round` で記録し、`merged: true` はタスクが終わったあとか、止めた担当が終わったと Orca が言い、最後の報告のあとに commit が無いときだけ | `merged: true` は片付けの根拠。途中で書くと、働いている担当の worktree を提示する |
| 受け付け中のタスクは、片付けの計画に何も出さない（`takesRequests`） | 同じ Run のほかのタスクを片付けるときに、待っている担当の端末を閉じてしまう |
| 遠くの merge は `refs/remotes/origin/<branch>` へ fetch し、報告の HEAD と同じときに、その commit を merge する。手元の同じ名前のブランチは読まない | 手元の同じ名前のブランチは人のものかもしれない |
| 直接 merge した遠くの worktree は、そのマシンの Orca が言う HEAD が親のブランチの祖先のときだけ提示する。`merged: true` だけでは足りない | 取り込んだあとに commit が足されていれば、それはどこにも入っていない |
| origin のブランチは消さず、手で消すコマンドを表示する | 親の merge はまだ push されていないことがあり、そのとき origin のブランチが、このマシンの外にある唯一の控えになる |
| light の指示に「subagent を使ってよい・報告の前に、変更を書いていない subagent が 1 回見る・重い検査を同時に走らせない」を足す | 利用者の依頼。`once` にも効くが、終わり方は変わらない |
| そのリポジトリのサブエージェント（`.claude/agents/`・`.codex/agents/`、CLAUDE.md・AGENTS.md・`.claude/rules/` の指定）があれば先に使わせる（3.40.0） | 利用者の依頼。実装役と品質確認役を決めているリポジトリで、汎用の subagent に書かせると、そこの規約を読まずに書く |

- `orca-recover.ts` が起こす replacement は最初の依頼しか知らない。新しい dispatch の報告が来るまで `orca-round.ts` は断る（`currentRound` が dispatch を照合する）。
- 実機では確かめていない。偽の orca だけで確かめた。
- 回帰: RD1〜16（`test/test-round.sh`）、ST208・ST209（ST193 は設定が違うときの文だけを見る）、CL95、CF62、MS22、SK56〜58。
