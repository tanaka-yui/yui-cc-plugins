# orca-team-dispatch-task

Orca の worktree で N タスクを worker に並列実行させ、成果を親ブランチへ取り込む。

## できること

複数タスクを 1 つの Orca Run にまとめて dispatch し（既定上限 4）、起動 → 全件の完了待ち →
merge を行う。worker のセッションは完了後もその場で保持され、片付けは確認してから、
承認されたものだけを行う（設定 `cleanup` で、PR を作ったタスクを PR の作成直後か merge のあとに尋ねずに片付けることもできる）。
起動後と進捗の報告のたびに、タスク・役ごとの端末へ飛ぶ `orca terminal switch` コマンドを表で示す（`--auto` は `status` に出す）。

手動 dispatch では、タスクごとに「Simple」「設定どおり」「相談してから」「設計だけ」「子が分けて回す」を選べる。設計だけのタスクは、同じ端末からあとで実装を起こせる。「子が分けて回す」を選ぶと、子（進行役）が分け方の承認を得て、孫タスクを設定どおりの役で回し、成果を 1 本のブランチにまとめる。

`--auto` は複数リポジトリのReadyを1本のキューにまとめ、判定・dispatch・PRのmergeまたは確認依頼まで進める。
`make auto-setup` が登録する Orca の automation が定期的に回し、report.jsonをSlack側へ渡す。このMacとペアリング済みサーバーへ空き・確認結果で振り分け、メールとoriginへのpushで成果を受け渡す。対象は1件2リポジトリまで（3つ以上はReady_Eng）。
リポジトリごとに `baseBranch`（普段の向き先）と `branches`（候補）を持てる。候補が 2 つ以上あると、`base:<branch>` ラベル→判定→（不明なら）`needs-base` で Backlog に戻して尋ねる、の順で Issue ごとの向き先を決め、普段の向き先以外への merge は必ず人に回し、merge 後は `<向き先> → <baseBranch>` の戻しの PR を作る（merge はしない）。
拾う元ごとに auto-ready（`autoReady`）を有効にすると、Backlog の Issue も判定し、自動で対応できるものを Ready に、難しいものを Ready_Eng にする。auto-ready で Ready にした Issue の PR は、既定では AI が merge せず人の確認に回す。拾う元に `autoMerge` を有効にすると、ほかの条件がそろえば AI が merge する（普段の向き先以外へは merge しない）。
slack-issue-intake（0.17.0 以降）が Slack の話し合い（spec talk）で Ready_Eng から Ready に戻した Issue は、コメントの印を読んで「intake が戻した」と扱う。判定では人が戻した Issue と同じく自動を優先し、PR は auto-ready と同じく拾う元の `autoMerge` に従う（auto-ready を使わない拾う元では必ず人の確認に回す）。学びには人の判断として数えない。印を信じるのは OWNER / MEMBER / COLLABORATOR か intake の `github.login` が書いたコメントだけなので、`--auto` の gh のアカウントもこのどれかにする。**slack-issue-intake 0.17.0 と同時に更新すること**（片方だけでは、spec talk で Ready にした Issue を人が戻したものとして扱う）。
判定は新機能であることだけではエンジニアに回さない。Ready_Eng にするのは、テーブル・スキーマの変更とデータの移行、大きなロジックの変更、既存 API の互換を壊す変更、決済・認証・権限・個人情報に関わる変更、3 リポジトリ以上、長い作業などだけで、フロントエンドだけの変更やテーブル変更の無い API の追加は新機能でも AI が実装する。仕様に起票者しか答えられない未確定の点があれば「仕様待ち」にし、質問を書いたコメント（`needs-spec`）を付けて Backlog に置く。slack-issue-intake がそれを Slack のスレッドに知らせ、起票者が仕様に合意すると Ready に戻り、AI が実装する。文言の誤りのような簡単な修正は仕様待ちにしない。**orca-team-dispatch-task 3.31.0 と slack-issue-intake 0.22.0 は同時に上げること**（古い intake は仕様待ちを知らせず、そこから合意できない）。
リポジトリに `humanMerge: true` を付けると（`make auto-setup` がインフラでないリポジトリに尋ねる。backend など）、そのリポジトリを対象に含む Issue の PR は AI が merge せず人の確認に回る。`infra` と違い、実装役の確認コマンドは絞らない。
slack-issue-intake の `existing` を `active` にしたリポジトリでは、GitHub で手で作った Issue も intake が取り込んでから拾い、Project の同期も Slack の印の無い Issue まで揃え、auto-ready は人が `slack-thread` を付けた古い Backlog の Issue と、ステータスラベルの無い Issue（先に Backlog を付ける）も判定する。`active` では `slack-thread` を人の印と見るので、`thread` から `active` に切り替えると、`thread` のあいだに intake が `slack-thread` を付けた Issue（古い Backlog のものも含む）が判定に回る。AI に判定させたくない Issue は `slack-thread` を外すか、先に `autoReady` を切ること。1 つのリポジトリは 1 つの intake のホームだけで扱い、ホームごとに `thread` と `active` を混ぜないこと（`thread` と書いた設定が 1 つでもあれば、orca はそのリポジトリを `active` として扱わず、リポジトリ名を 1 行出す）。
判定と結果は Issue の世代ごとに履歴へ残り、食い違いが異なる 3 件の Issue でたまったリポジトリは判定の AI が振り返って短い規則にする。規則と似た過去の事例は、次の判定の材料になる（データは `auto/<name>/learn/`、有効な規則は `status` に出る）。新しい規則は Slack（slack-issue-intake の学びの知らせ）のスレッドに「取り消し <番号>」と返信すれば、次の tick で取り下げる。`make auto-setup` で「はい」と答えた端末では、どのリポジトリでも成り立つ学びを yui-cc-plugins の改善の Issue（`judge-learning` のラベル付き）にする。AI が書いた題と本文は公開リポジトリに出るので、まず下書きとして Slack（slack-issue-intake の学びの知らせ。報告先のチャンネルを設定したときだけ全文を出す）と `status` に全文を出し、人が承認してから Issue を作る（Slack のスレッドに「公開 <番号>」、または `orca-auto.ts learn-publish --name <名前> --rule <規則の id>`）。その PR も AI が merge せず、人が merge する。
merge したら（AI でも人でも）Issue は Done ではなく Testing にし、動作確認を頼むコメントを書く。Done にするのは確認した人。merge と同時に Issue を閉じるかは `closeOnMerge`（`make auto-setup` / `make roles` が尋ねる。既定は閉じない）で、`--issue` は設定 `close_on_merge`（既定 off）で選ぶ。`--issue` で PR を作ったときは In review にする。Testing の Issue を Ready に戻すと、merge 済みのブランチではなく向き先から次の世代を始める。Testing より前に Project を登録した拾う元では、Project の Status に Testing の選択肢が無いので、Testing の Issue は Project では前の列（In review など）に残る。`make auto-setup <name>` をやり直して Project の段で足すか、Project の画面で `Testing` という名前の選択肢を足す（`status` が足りない選択肢を Project ごとに出す）。
このモードだけは停止・解放とpushを確認してから資源を片付ける。automation が起動のたびに開く判定役のタブも、終わった回の分は tick が閉じる。使い方はskillのAuto modeを参照。
設定は `make auto-setup <name>` で行い、終えたあとにマシンだけ・`review_mode` と `phase_b` と `closeOnMerge` だけを変えるときは `make hosts <name>` / `make roles <name>` を使う。Issue を実装するリポジトリだけを追加・変更・削除するときは `make repos <name>` を使う（一覧から 1 件ずつ選ぶ。判定の権限の承認もやり直す）。

worker の役ごとのモデル、進め方の推奨に使う設定、判定役のモデル、worktree を作る場所は `make setup <name>` で変更できる。手動 dispatch の設定にも適用される。「Simple」で使う組は、Dispatch Panel か `config-edit.ts` で変更できる。

手動 dispatch のタスクは、Orca とペアリングした遠くのマシンにも振れる。マシンが使えるときだけ、割り当て案を見せて尋ねる。`--setup` か `make setup <name>` でマシンごとに checkout を保存し、機能を on にして使う（既定は off）。

「Simple」のタスクは、1 回で終えずに**続けて頼む**形でも起こせる（`light_mode=rounds`、1 回だけなら `--light-mode rounds`）。「Simple」の worker は、リポジトリに専用のサブエージェント（`.claude/agents/` など）があれば、それを実装とレビューに使う。worker は依頼ごとに commit と報告をして、同じ worktree と会話のまま次の依頼を待つ。1 回分ごとに取り込むこともできる。遠くのマシンの成果は、選べば pull request を作らずに直接 merge できる（`remote_integration=merge`、1 回だけなら `--integration merge`）。

## 範囲と制限

計画役と実装役を分けたり（`phase_b`）、レビュー役を付けたり（`review_mode`）、成果を pull request で届けたり（`integration`）、PR を作ったタスクを PR の作成直後か merge のあとに尋ねずに片付けたり（`cleanup`）できる。`--issue` で GitHub issue を claim して回せる。`review_mode=on` にすると、成果を作る役とは別に**レビュー役**が
起きて、作る前に計画を 1 往復レビューする（既定は `off`）。役ごとの agent / model / effort は
`config.json`（global と project の 2 層）で設定でき、`--setup` で対話的に書ける。
**agent がどのアカウントでサインインするかは選べない** — Orca の CLI にアクティブな
アカウントを選ぶ口が無いため、切り替えは Orca アプリ側で行う。
**通常のdispatchと `--issue` では、片付けが勝手に走ることはない**（設定 `cleanup` を `pr_created` か `pr_merged` にしたときの、PR を作ったタスクを除く）。確認してから、承認されたものだけを片付ける。
どの手順も `node` で TypeScript を直接走らせるので、**Node 22.18 以上**が要る（`jq` は要らない）。
通常のdispatchと `--issue` のworkerは待機に期限を持たず、進んでいないタスクは待ち続けるか止めるかをユーザーに尋ねる。
通常のdispatchでは取り込み方（merge / PR）をdispatchの前に毎回尋ねる。
遠くのマシンで動かせるのは「Simple」と「設定どおり」だけで、成果は既定では pull request で届く。直接 merge したとき、origin に残るブランチは自分で消す。親のブランチが origin に push 済みであることが要り、失われた worker の回復は無い。`--issue` と `--auto` はこの設定を使わない。
**制限の一覧と片付け手順の正本は skill 側にある** —
`skills/orca-team-dispatch-task/SKILL.md` の "Known limitations" と Step 5 / Step 6
（日本語は `references/guide-ja.md`）。ここでは繰り返さない。

## 前提

- **Orca アプリとその CLI。**CLI は `$ORCA_BIN` → `$ORCA_CLI_COMMAND` → macOS のアプリ同梱パスの順に探す。
  WSL2 では Orca が export する `orca-ide`（PATH 上）を使い、path の Windows / Linux 形式の変換はスクリプトが行う
- **Node 22.18 以上**（実行時の npm 依存は無い）
- `--issue` を使うときは **`gh`**（認証済み）
- worker に codex を使う repository は、初回に codex のフォルダ信頼が要る（起動時に案内が出る）

## 使い方

Claude Code で「orca でこのタスクを実行して」のように話しかけるか、skill を直接呼ぶ。

| 呼び方 | 動作 |
|--------|------|
| `/orca-team-dispatch-task <タスクの説明>` | タスクに分割して dispatch する。設定が 1 つも無ければ最初に 1 度だけ尋ねる |
| `/orca-team-dispatch-task --light <タスクの説明>` | 「Simple」・**1 回で終わる**・PR なしで直接取り込む、をまとめて選び、進め方と取り込み方を尋ねずに起こす。「orca light で〜して」でも同じ。遠くのマシンで動かすときは、依頼に名前を書く |
| `/orca-team-dispatch-task --chat <タスクの説明>` | `--light` と同じで、終わらずに**続けて頼める**。「orca chat で〜して」でも同じ |
| `/orca-team-dispatch-task --setup` | 役ごとの agent / model / effort と各設定を対話的に書く（dispatch しない） |
| `/orca-team-dispatch-task --reset` | 選んだ層の役ごとの tuple（`roles`）だけを消す（dispatch しない） |
| `/orca-team-dispatch-task --issue` | 条件（label / assignee / 同時数 / バッチ数）を 1 度尋ね、GitHub issue をバッチで claim して回す |
| `/orca-team-dispatch-task --issue <N>` | 指定した issue 1 件だけを回す（何も尋ねない） |

**親は設計しない。**親はタスク分割と、各タスクの進め方、取り込み方、worker の質問先を尋ねてから dispatch する。相談、計画、コード調査は各 worker が自分の worktree で行う。

## 設定

| ファイル | 層 |
|---------|----|
| `~/.claude/config/orca-team-dispatch-task/config.json` | global |
| `<repo>/.dispatch/config.json` | project（global を上書き） |

値は「1 回きりの上書き → project → global → 既定」の順にフィールド単位で決まる。遠くのマシンの設定 `remote` だけは global にしか置けない。主な設定:

| 設定 | 既定 | 概要 |
|------|------|------|
| `review_mode` | `off` | `on` でレビュー役を付ける |
| `phase_b` | `off` | `on` で計画役（`design`）と実装役（`exec`）を分ける |
| `integration` | `merge` | `pr` で merge の代わりに pull request を作る |
| `setup` | `skip` | `run` で worktree の setup hook を走らせる |
| `design_mode` | `direct` | `plan` は着手前に方針を記録、`brainstorm` は人と対話して `spec.md` → `plan.md` を書いてから作る |
| `roles.light` | `claude` / `claude-opus-5-6[1m]` / `high` | 「Simple」で使う agent / model / effort の組 |
| `ask_via` | `terminal` | worker の質問先。`terminal` は worker 自身の端末で尋ね、`parent` は親セッションに取り次がせる |
| `light_mode` | `once` | `rounds` で「Simple」のタスクが、報告のあと次の依頼を待つ |
| `remote_integration` | `pr` | 遠くのマシンの成果の取り込み方。`merge` で、push されたブランチを直接 merge する |

`design_mode` と取り込み方の設定値は、手動 dispatch で進め方と取り込み方を尋ねるときの推奨に使う
（`--issue` は無人なので設定値を使い、`brainstorm` は `plan` に落とす）。
役ごとの既定 tuple と各設定の詳細は SKILL.md の "Configuration" が正本。

## 状態の置き場所

タスクごとの状態は `<repo>/.dispatch/<slug>/`、`--issue` の state と lock は `<repo>/.dispatch-issue/` に
置かれる。どちらも repository の `info/exclude` に入るので `git status` には出ない。
中身の一覧は SKILL.md の "State on disk" を参照。

## 開発

開発ガイドは [CLAUDE.md](CLAUDE.md)。テストと型検査は `make` で走らせる（この directory で実行。
repository root からは `make -C apps/orca-team-dispatch-task <target>`）:

```bash
make            # target の一覧を表示
make test       # 全テスト (bash のテスト群 + node --test の単体テスト)
make test-unit  # lib/ の単体テストだけ
make check      # 型チェックと biome
```
