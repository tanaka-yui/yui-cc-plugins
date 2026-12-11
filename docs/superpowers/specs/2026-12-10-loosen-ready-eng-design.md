# Ready_Eng の基準をゆるめ、仕様が足りない Issue は「仕様待ち」で Slack に聞く

2026-12-10。ユーザーとの対話で決めた設計。関わるプラグインは orca-team-dispatch-task（判定・状態・merge の関門・学び）と slack-issue-intake（仕様待ちの知らせと spec talk）。両方を同時に上げる。

## 1. 目的と背景

slack-issue-intake から起票した Issue は、orca-team-dispatch-task の `--auto` の判定役が `auto`（AI が実装）か `eng`（Ready_Eng。エンジニアが対応）に振り分ける。今の基準は厳しすぎ、エンジニアが要らない Issue まで Ready_Eng になる。

piamy（`~/.slack-issue-intake-piamy`、auto の名前 `piamy`）の実データ（2026-12-07〜10）では、起票した 8 件がすべて Ready_Eng になった。原因は 4 つ。

1. **判定の指示が新機能を一律にエンジニアへ回す。**`references/auto-judge.md` に「New features normally go to engineering」、auto-ready の段に「when in doubt, choose `eng`」とある。
2. **`feature` ラベルの Issue は CLI が判定に関係なく eng にする**（`bin/orca-auto.ts:335` の `feature = issue.category === FEATURE_LABEL && !issue.returnedFromEng`）。
3. **仕様の未確定が Ready_Eng の理由になる。**最初の判定で eng になった理由の多くは「仕様が未確定」（#1045〜#1048、#1050）。エンジニアの技術判断ではなく、起票者に聞けば済む話である。
4. **環境の失敗が学びに「攻めすぎ」として入った。**#1046・#1047・#1048 は Slack の spec talk で合意して auto で着手したが、3 件とも計画役（design）は終わり、レビュー役（design_review、codex）が `status.json` の `starting` のまま一度も報告せず、見積もりの 3 倍で止まった（archive の `roles/design_review/status.json` が `{"status":"starting"}`、`review/` には `plan-round-1-request.md` だけ）。これが学びの履歴に `failed`（環境ではない失敗）で入り、規則 r1（direction `eng`、「画面の表示条件や表示仕様を変える機能的な変更」）ができた。2026-12-10 の判定し直しで 3 件とも r1 を根拠に再び Ready_Eng になった。
5. （設定）piamy の拾う元 `artreoss/piamy-flutter-app` の `related` がアプリだけで、API の追加が要る Issue は backend に触れられず eng になる（#1049）。

**成功の形:** エンジニアが要るのは「テーブル変更・大きなロジック変更・既存 API の互換を壊す変更」と危険な領域だけになり、それ以外はフロントエンドの新機能でも AI が実装する。仕様が足りない Issue はエンジニアを通さず、Slack で起票者と仕様を詰めてから AI が実装に入る。

## 2. 目標・目標外・失敗条件

目標

- 判定の基準を書き換える（3 章）。新機能であることはエンジニアに回す理由にしない。
- 判定の行き先に「仕様待ち」（route `spec`）を足す。Issue は Backlog に置き、未確定の点をコメントに書き、slack-issue-intake がスレッドへ知らせる。起票者が spec talk で合意したら Ready にし、AI が実装する。
- 簡単な修正（文言の誤り・画像の差し替え・レイアウト崩れ）は、細部が曖昧でも仕様待ちにせず `auto` にする。
- backend に触れる Issue の PR は人が merge する（ユーザーの決定。merge の関門だけの設定 `humanMerge` を足す。5 章）。
- 環境の失敗（役が一度も報告しなかった）を学びの `failed` に数えない。

目標外

- 新しいステータスラベル（`Needs_Spec` など）を足すこと（ユーザーの決定。ステータスは 9 つのまま）。
- 仕様待ちの Issue に、メンションなしで Claude が自分から話しかけること。知らせの投稿は intake の status 通知（AI を起こさない）で、会話は人がボットにメンションしてから始まる（今の spec talk と同じ）。
- design_review（codex）が piamy の EC2 で起動しなかった原因の調査と修正。別の作業（7 章）。
- 既に Ready_Eng にある Issue を新しい基準で自動的に判定し直すこと。人が Ready に戻せば新しい基準で判定される。

失敗条件（動いても失敗とみなすもの）

- テーブル変更・既存 API の互換を壊す変更・決済・認証を含む Issue が `auto` になり、AI が merge する。
- backend のリポジトリの PR を AI が merge する。
- 起票者が合意していない仕様で、仕様待ちの Issue が Ready になる。
- 仕様待ちの Issue を、待っている間に orca が判定し直して何度も知らせる。
- 文言の誤りのような簡単な修正が仕様待ちで止まる。
- 環境の失敗から eng 向きの規則がまたできる。

## 3. 判定の基準（`auto-judge.md` の新しい本文の中身）

指示は英語で書く（CLAUDE.md の言語の規則）。ここでは意味を日本語で定める。

**`eng`（Ready_Eng）にするのは、次のどれかに当たるときだけ。**

- DB のテーブル・スキーマの変更、またはデータの移行が要る。
- 大きなロジックの変更（複数の機能にまたがる仕組みの作り直し、既存の処理の流れの組み替え）。
- 既存 API の互換を壊す変更（項目の削除・型や意味の変更・必須項目の追加など、古いクライアントが強制アップデートなしに動かなくなるもの）。
- 決済・認証・権限・個人情報に関わる変更（ユーザーが了承した私の提案）。
- 対象リポジトリが 3 つ以上（今までどおり。CLI も強制する）。
- 作業が長く、レーンを長く占める（今までどおり）。
- 必要な変更が、Issue の `related` に無いリポジトリにある（#1049 の形。今までどおり）。

**次は新機能でも `auto` にしてよい。**

- フロントエンド（アプリ・Web などの画面の側）だけで済む変更。
- テーブル変更を伴わない API の追加。
- 既存 API への項目追加で、下位互換があり、古いクライアントが強制アップデートなしに動くもの。

**`spec`（仕様待ち）にするのは、上の `auto` の範囲に入るが、実装する人が決められない未確定の点があり、それを起票者だけが答えられるとき。**未確定の点を `questions` に日本語で 1〜5 個書く。実装の方法・優先度・本文やスレッドから読めることは聞かない（intake の `ask` と同じ考え方）。`eng` に当たる Issue は、仕様が未確定でも `eng`（エンジニアが仕様ごと決める）。

**簡単な修正は `spec` にしない。**文言の誤り・画像の差し替え・レイアウト崩れのように、影響が画面の見た目に限られ、妥当な形が 1 つに決まるものは、細部が曖昧でも AI が妥当な形で直す（`auto`）。決めた点は worker が `decisions` に残す（今の仕組み）。

**auto-ready（Backlog のまま判定する Issue）も同じ基準。**「迷ったら `eng`」は「仕様に迷ったら `spec`、技術の基準に迷ったら `eng`」に変える。

**「新機能は原則エンジニア」の文と、学びより優先するプラグインの決まりの一覧から「新機能」を消す。**3 リポジトリ以上・向き先の選び方・上の `eng` の基準が学びより優先する、に書き換える。

**`returnedFromEng`（人か intake が戻した）と、仕様待ちから合意して戻った Issue は `spec` を選べない**（CLI が断る。6.1）。合意した仕様は Issue の本文にある。

## 4. 作り方の候補と選んだもの

| 案 | 中身 | 判断 |
|---|---|---|
| 1. Backlog のまま、仕様待ちの印のコメントを付ける | route `spec` で `needs-spec` のコメント（印 `orca-auto:backlog:<g>:needs-spec`）を書き、Ready で拾った Issue は Backlog に戻す。intake の spec talk はこの印のある Backlog の Issue でも confirm / ready を使える | **採用**（ユーザーの決定）。ステータスは 9 つのまま、共有の約束・Project の選択肢・同期に手を入れない。向き先の質問（`needs-base`）と同じ形 |
| 2. 新しいステータス `Needs_Spec` を足す | 10 個目のステータスラベル | 不採用。共有のステータス一覧・Project の選択肢（全利用者が足す）・同期・通知・ラベル作成・「9 つ」と書いた文書に手が入り、作業がおよそ倍。仕様待ちは Slack で話している間の短い状態なので、ボードで見分けられない弱点を受け入れた |
| 3. 今のまま Ready_Eng で仕様を詰める | 変更なし | 不採用。「エンジニア対応」の表示と実態がずれたまま |

merge の扱いも 3 案から選んだ（ユーザーの決定は B。実現は既存の `infra` の流用ではなく新しい設定 `humanMerge`。`infra` は実装役のテストまで止めるため）。A: 今の `autoMerge` に任せる、B: backend に触れるものだけ人のレビュー、C: 新機能はすべて人のレビュー。

## 5. backend に触れる PR は人が merge する

既存の `repos[repo].infra: true` は merge の関門（`lib/auto-tick.ts:1278`）だけでなく、実装役への指示（`lib/auto-request.ts:92`「fmt / validate 以外の確認をしない」）にも効く。backend のテストを止めないよう、**merge の関門だけの設定を新しく分ける**（ユーザーの決定、案 A）。

- 設定 `repos[repo].humanMerge`（既定 false。true のときだけ config.json に書く）。そのリポジトリを対象に含む Issue の PR は必ず In review。2 対象ならどちらかが true なら全体。理由の文は「このリポジトリの PR は人が merge します。」。キー名は作る人に任せる。
- `infra: true` は今までどおり（関門と実装役への指示の両方）。`infra` は `humanMerge` を含む扱い。
- `make auto-setup` の verify の段（`infra` を聞く所）に `humanMerge` の問いを足す（「`<repo>` の PR は人が merge しますか（backend など）」）。`infra` が yes なら聞かない。`make repos` も同じ段を回すので同じ問いが出る。
- SKILL.md・guide-ja.md・README に、backend のリポジトリは `humanMerge` を付けると AI が merge しないと書く。
- 既存 API の互換に関わる選択は、worker が `needsReview` に書く（`NEEDS_REVIEW_RULE` に既にある）ので、どちらの設定も無いリポジトリでも In review になる。

**piamy では**、piamy-backend は Terraform などを含むので `infra: true` のまま（ユーザーの確認）。そのため backend を対象に含む Issue は、merge は人になる（目標どおり）が、実装役は backend の `go test` を走らせない（今と同じ）。backend の API 追加を `auto` にしても、テストを走らせない PR がレビューに来る。これは今回の変更の外の既知の制限で、`infra` の指示を「plan / apply とクラウドの操作をしない。設定した確認コマンドは走らせる」にゆるめるかは別に決める。

## 6. 仕様待ちの流れ

### 6.1 orca-team-dispatch-task

**判定の出力。**`route` に `spec` を足す。`spec` の行は `questions`（日本語の文字列の配列、1〜5 個、各 1 行）を必須にし、`targets`・`limitMinutes`・`base` は要らない（あれば無視）。`reason` は必須のまま。judge-apply が次を断る（行の不正として exit 1、今の不正な行と同じ）:

- `questions` が無い・空・6 個以上・空文字や改行を含む。
- `returnedFromEng` の世代、または仕様待ちから戻った世代（下の `specReturned`）で `spec` を選んだ。

**judge-list の材料。**各 Issue に `specReturned`（bool）を足す。`returnedFromEng` は今の意味（人が Ready_Eng から戻した、または intake が合意して戻した）のまま。

**適用（judge-apply）。**`needs-base` と同じ形で、`auto-transition.ts` の遷移を使う。

- 拾う元の `pick`（Ready）から拾った Issue: コメント `needs-spec` → Ready から Backlog。
- auto-ready で Backlog のまま判定した Issue: コメントだけ（ラベルは Backlog のまま）。
- phase は新しい `spec`（終端。`eng` と同じく待つだけ）。学びの履歴には書かない（結果がまだ無い。人が戻したときに決まる）。

**`needs-spec` のコメント**（`lib/auto-comment.ts` の新しい event。status は Backlog）:

```
**仕様を確認させてください**
判定の理由: <reason>
確認したいこと:
1. <questions[0]>
2. ...
Slack のスレッドでボットにメンションして答えてください。仕様がまとまったら、確認のうえ自動で実装に入ります。
<!-- orca-auto:backlog:<g>:needs-spec -->
```

文言の細部は作る人に任せる。共有の `test/fixtures/orca-auto-comments.json` に例を足し、`scripts/check-shared-contracts.mjs` が intake の `STATUS_EVENTS` と照合する。

**待っている間。**phase `spec` の Issue は judge-list に出さない。auto-ready の「状態に記録がある Issue は拾い直さない」により、Backlog のままなら判定し直さない。

**仕様待ちの終わり方**（私の判断）。`spec` は `eng` と同じ墓標の phase に入れる（`lib/auto-queue.ts` の墓標の並び）。

- 閉じた: 今の墓標と同じく、1 日 1 回の確認で状態から消す。学びには書かない。
- 人が Ready 以外（Ready_Eng・Pending など）にした: phase を `stopped` にする。学びには書かない（判定の結果がまだ無い）。その後 Ready にされたら `stopped` からの通常の拾い直し。Ready_Eng を経て戻っても、phase は `stopped` なので `returnedFromEng` は立てない（人が Ready_Eng にした件は orca の判定ではない）。
- 状態に記録が残る限り auto-ready は拾い直さないので、「何度も知らせる」ことは無い。

**Slack のスレッドが無い Issue**（私の判断）。`--auto` が拾うのは `from-slack` か `slack-thread` の付いた Issue だけなので、ほぼすべてにスレッドがある。無い場合に備え、`needs-spec` のコメントに「Issue の本文に追記してから Ready に戻しても進められます」を足す（orca が読むのは本文だけなので、答えは本文に書いてもらう。人が Ready にした場合の経路はすでにある）。judge-list に材料は足さない。

**戻ったとき。**`syncIssues` の拾い直しの phase に `spec` を足す（`['failed','stopped','eng','review','done']` の並び）。

- intake の合意の印（spec-ready）で戻った: `intakeReturnedFrom` を広げ、「最新の信じられる判定の印」を `ready-eng:<g>:judged` **または** `backlog:<g>:needs-spec` とする。それより後に spec-ready があれば今までどおり `intakeReturned: true`・`returnedFromEng: true`。
- 人が Ready にした（印なし）: 人が「このまま進めて」と決めたとみなす。`returnedFromEng` は立てない。
- どちらも新しい世代の `specReturned: true`。判定役はその世代で `spec` を選べない（`auto` か `eng`）。
- 学び: phase `spec` からの拾い直しは `eng-returned` を書かない（慎重すぎた、ではない）。
- merge の関門: intake の合意で戻った世代は今の `intakeReturned` と同じく拾う元の `autoMerge` に従う。

**CLI の新機能の強制をやめる。**`bin/orca-auto.ts` の `feature` による `toEng` と、`（新機能の Issue はエンジニアが対応します）` の付け足しを消す。学びの履歴の `forced` に `FORCED_FEATURE` は新しく書かなくなる（古い行は読めるまま）。3 リポジトリ以上の強制は残す。

### 6.2 slack-issue-intake

**知らせ。**`STATUS_EVENTS` に `needs-spec` を足す（`mention: true`、文言の例「仕様を確認させてください\n{issue}\n\n{comment}」）。ステータスが Backlog のまま変わらない回でも届くよう、`needs-base` と同じ一覧（`lib/defaults.ts:309` 付近）に入れる。

**spec talk の範囲。**今の `SPEC_STATUSES`（Backlog・Ready_Eng）はそのまま。変えるのは confirm / ready を使える条件:

- 今: `Ready_Eng` で、最新の `ready-eng:<g>:judged` の理由（`engReason`）がある。
- 新: 上に加えて、`Backlog` で、最新の信じられる `backlog:<g>:needs-spec` の理由がある（それより新しい世代の orca の印が無い。今の `engReason` の読み方と同じ規則）。
- 理由の文はどちらも work.json の同じ欄で Claude に渡す。欄の名前を `engReason` から `judgeReason` に変える（私の判断。Backlog の理由を「eng の理由」と呼ぶと Claude が読み違えるため）。procedure.md・procedure-ja.md・SKILL.md・guide-ja.md の説明も揃える。`needs-spec` の理由は「確認したいこと」が並ぶので、confirm はそれが埋まったときに使う。
- 印の無い Backlog の Issue は今までどおり `reply` だけ（目標外を守る）。

**Ready にする段（`spec-drive.ts` の label の段）。**今は「Ready_Eng なら Ready を足して Ready_Eng を外す、ほかのステータスなら cancel」。合意した時点の元のステータス（Ready_Eng か Backlog）を spec_talks の行に残し（新しい列。DB の移行が要る）、そのステータスのときだけ Ready を足して元のステータスを外す。それ以外は今までどおり cancel の印。

**`settleSpecTalks` の「confirming のまま Backlog に戻ったら waiting」**は、元のステータスが Ready_Eng の会話だけに効かせる（Backlog の仕様待ちの会話は Backlog のまま confirm するのが普通なので、waiting に落とさない）。

**本文への追記・spec-ready の印・cancel の印・スレッドへの知らせ**は今のまま（印の形は変えない。orca は判定の印の種類を広げて読むだけ）。

## 7. 学びの直し

**環境の失敗の判定を足す。**失敗（`failed`）と見積もりの停止（`estimate-stopped`）で、dispatch を記録した役のうち、**親に何も届けていない役**があれば `failEnv = true` にする（`lib/auto-tick.ts` の失敗の仕上げ。`hostUnreachableSince` や `envFailure` と並べる）。ほかの役が動いていても、相方が起きていなければレビューの往復は進まないので、環境の失敗とみなす（私の判断）。

「何も届けていない」は次のすべてが成り立つこと（私の判断。レビューで指摘されたとおり、mail transport の `status.json` は起動時の `starting` のまま worker_done まで書き換わらないので、`starting` だけでは作業中の役と見分けられない）:

- `received.json` にその役の dispatch の `worker_done` が無い。
- `roles/<role>/heartbeat.json` が無い。
- `roles/<role>/relayed.json` が無い（レビューのメールを一度も送っていない）。
- その役が書き出す `review/` のファイル（レビュー役なら findings、依頼側なら request）が無い。

#1046 の archive は、design_review がこれに当たり（`roles/design_review/` は `status.json` だけ、`received.json` は design の worker_done だけ）、design は当たらない。作業中の exec が見積もりで止まった場合は heartbeat か review の書き出しがあるので当たらない想定だが、heartbeat を送る頻度は実機で確かめる（送らないなら、作業ブランチのコミットの有無を目印に足す）。

**piamy の規則 r1 を取り下げる。**運用の作業（コードではない）。Slack の学びの知らせへの取り消しの返信か、端末で `learn/rules.json` の r1 を `withdrawn` にする。どちらで行うかは作る人が確かめて手順を書く。履歴の 3 行（#1046・#1047・#1048）は振り返り済みなので直さない。

**design_review が起動しなかった原因は別の作業。**piamy は `review_mode: on` で、design_review は codex である。直すまでは、基準をゆるめて `auto` になった Issue も同じ形で止まりうる。疑わしいのは codex のフォルダの信頼（`~/.codex/config.toml`）と、ルートの CLAUDE.md にある security-guidance の hook。この設計の実装の前か並行で調べる（ユーザーに知らせる）。

## 8. 設定（piamy、運用の作業）

- `artreoss/piamy-flutter-app` の拾う元の `related` に `artreoss/piamy-backend` を足す（`make repos piamy`）。admin・www も backend の API を使うなら同じく足す（ユーザーが確かめる）。
- piamy-backend の `infra: true` はそのまま（Terraform などを含むため。ユーザーの確認）。

## 9. 版と共有の約束

- orca-team-dispatch-task は minor を上げる（3.31.0）、slack-issue-intake も minor を上げる（0.22.0）。`.codex-plugin/plugin.json` とルートの `marketplace.json` も揃える。README に「両方を同時に上げる」と書く（古い intake は `needs-spec` を知らせず、仕様待ちで confirm できない）。
- 共有の fixture（`orca-auto-comments.json`）に `needs-spec` の例、`check-shared-contracts.mjs` は今の照合で足りるか確かめる。
- 判定の権限（`judgeRules`）と指紋は変えない（判定の AI が書くのは今と同じ decisions ファイルだけ）。intake の `lib/permissions.ts` も変えない。

## 10. 作る人に任せること

- 指示文（auto-judge.md）の英語の言い回しと、`auto-judge-ja.md` の訳（完全な写し）。
- `needs-spec` のコメントと Slack の知らせの細かい文言。
- spec_talks の新しい列の名前と DB の移行の書き方（既存の行は元のステータスを Ready_Eng とみなす）。
- テストの番号と置き場所（既存の AU・IR・LN・IS の流儀に合わせる）。正本先行の原則（orca の CLAUDE.md）に従い、SKILL.md / guide-ja.md の文はコードと同じ commit に入れ、`test-docs.sh` を通す。
