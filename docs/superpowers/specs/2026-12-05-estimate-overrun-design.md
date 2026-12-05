# 見積もり時間を超えたら止めずに尋ねる（--auto）

2026-12-05。orca-team-dispatch-task 3.30.0 / slack-issue-intake 0.21.0。

## きっかけ

freelance-jp/freelance-jp-app#1124 は、見積もり 150 分 + 取り次ぎ 55 分の「上限時間」205 分を過ぎた時点で
Failed になった。ブランチには 2 コミット・36 ファイルの成果が push されていたが、PR は無く、
人は「どこまで進んだか」「どうすればよいか」を Issue から読めなかった。

利用者の指示:

- 上限時間を超えても失敗にしない。今の状態を知らせ、続けるか失敗にするかをメンションで尋ねる。
- 「上限時間」は終わりを思わせるので「見積もり時間」と呼ぶ。
- 止めたときは、変更があれば draft PR を作り、今の状態とどうした方がよいかをメンションで知らせる。

尋ねて決めたこと（2026-12-05）:

- 答え方は **ラベルと Slack の返信の両方**。
- 返事が無ければ **見積もり時間ごとに知らせ直し、起点から見積もりの 3 倍で止めて draft PR にする**
  （レーンを永久には占有しない）。
- 状態と勧めは **tick が事実から組み立てる**（AI を起こさない）。

## 用語

- 見積もり時間 = 判定の `limitMinutes` + 取り次ぎの余裕 `relayMinutes`（今までの「実効の上限」。値は変えない）。
  コメントの内訳は「作業 X 分 + 取り次ぎ Y 分」と書く（「見積もり」は全体の名前にしたので内訳の語を変えた）。
- 起点 = `estimateFrom`（無ければ `startedAt`）。Slack で「続けて」と答えると今の時刻にする。

## 動き

`running` / `dispatching` の Issue で、起点からの経過を見積もり時間 E で割る。

| 経過 | すること |
|---|---|
| E を超え、まだ 1 回目を書いていない | 見積もり超えの知らせ（`over-estimate`）を書く。ステータスは In progress のまま |
| 2E を超え、まだ 2 回目を書いていない | 2 回目の知らせ |
| 3E を超えた | 止める（`estimate-stopped`）。変更があれば draft PR、Failed |

知らせの数は状態の `estimateNotices`。worker の完了（orca-wait の 0 / 5）は今までどおり先に読み、
見積もりを超えていても完了した Issue は仕上げへ進む（C1-1 の順序を保つ）。exec の起動と停滞の知らせも
止めるとき以外は今までどおり進める。

### 知らせの中身（tick が事実から組み立てる）

- 経過時間 / 見積もり時間（内訳）
- 役ごとの status（workers.json の役と `roles/<役>/status.json`）
- 変更: 対象ごとのコミット数と変更ファイル数（このマシンの worktree の `origin/<向き先>..HEAD`）。
  遠くのマシンの役は数えずにそう書く
- 最後に動いた時刻（`workerLastChange`。停滞の時計と同じもの）
- おすすめ: 最後に動いてから `limits.stallMinutes` 以内なら「続ける」、それを超えたら「止める」
- 答え方: 続けるなら何もしなくてよい（次の知らせと止める時刻を書く）/ 止めるなら Slack で「止めて」か
  ステータスを Failed に / 見積もりを延ばすなら Slack で「続けて」

### 答えの受け取り

- **Slack**: intake がボットへのメンションの返信を Issue のコメントに転記する（`slack-issue-intake-reply` の印）。
  tick は `estimateNotices > 0` の Issue だけコメントを読み、この世代の最後の `over-estimate` の印より後の、
  信じられる書き手（OWNER / MEMBER / COLLABORATOR か intake の `github.login`）の転記を見る。
  本文（見出し・フェンス・印の行を除いたもの）を NFKC で揃え、句読点と空白を除いて、決まった語と
  **完全一致**したものだけを答えにする（「続けないで」のような否定を取り違えないため）。
  - 止める: 止めて / 止める / 止めてください / とめて / 中止 / 中止して / やめて / stop
  - 続ける: 続けて / 続ける / 続けてください / つづけて / 継続 / 継続して / continue
  - 使った返信の印は `estimateAnswer` に残し、二度使わない。続けるなら起点を今にし、知らせの数を 0 に戻し、
    `estimate-extended` のコメント（メンションなし）を書く。
- **ラベル**: 知らせたあとで人がステータスを **Failed** にしたら、止めて draft PR を作り、
  `estimate-stopped` のコメントだけを書く（ラベルは人が付けた Failed のまま）。Failed 以外への変更と、
  知らせる前の変更は今までどおり（何も書かずに止める）。

### 止めたとき

失敗の仕上げ（`finishFailure`）と同じ順で、全役を止める → 停止を確かめる → push する。そのあと

1. 対象ごとに、統合する役のブランチが向き先より進んでいれば draft PR を作る（同じ head の開いた PR があれば
   それを使う）。題は `[WIP] <Issue の題>`、本文は状態の事実と Issue へのリンク（`Closes` は書かない）。
   作った PR は `issue.prs` に残すので、Ready に戻した次の世代へ `prevPrs` として引き継がれる。
2. `estimate-stopped`（ステータス Failed）のコメントに、止めた理由・事実・draft PR か「変更はありません」・
   これからどうするとよいか を書く。
   - draft PR がある: AI に続けさせるなら Ready に戻す（このブランチから続ける）。人が仕上げるなら draft PR を引き取る。
   - 動きが止まっていた: 途中で止まっていた可能性がある。範囲を狭めるか見積もりを見直してから Ready に戻す。
   - 変更が無い: Issue の書き方か範囲を見直してから Ready に戻す。

次の世代が同じブランチで同じ PR を拾ったら（`orca-pr.ts` は head で既存の PR を探す）、仕上げで
`gh pr ready` を打って draft を外す（draft のままでは merge できない）。

### 変えないもの

- 停滞の知らせ（`stalled`）は今までどおり 1 回。文言だけ「見積もり時間」にする。
- つながらないマシンの Issue は今までどおり、見積もりを超えたら `stalled` を 1 回だけ書き、止めない。
- `limits.maxMinutes` と判定の手順。

## slack-issue-intake

- `STATUS_EVENTS` に `over-estimate`（メンションあり）、`estimate-extended`（なし）、`estimate-stopped`（あり）を足す。
  3 つとも `STATUS_EVENTS_WITHOUT_CHANGE` に入れる（前の 2 つはラベルが変わらず、`estimate-stopped` は人が先に
  Failed にしたときラベルの変化と別の回に届く）。
- 共有の `test/fixtures/orca-auto-comments.json` の文言を「見積もり時間」に揃え、3 つの例を足す。

## 回帰

- orca: ES1〜ES12（`test/unit/auto-estimate.test.ts`）、AC（コメントの文言と fixture）、AU139 / AU140 の書き換え。
- intake: `STATUS_EVENTS` の 3 つの文言と、変化なしでも書くこと。
