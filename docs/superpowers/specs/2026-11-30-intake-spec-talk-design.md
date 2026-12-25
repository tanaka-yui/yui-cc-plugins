# slack-issue-intake: メンションに答えて仕様を詰め、合意したら Ready にする（spec talk）

2026-11-30。ユーザーとの対話で決めた設計。関わるプラグインは slack-issue-intake（主）と orca-team-dispatch-task（印の読み取り）。

## 1. 目的と背景

orca-team-dispatch-task の判定役は、情報が足りない Issue を Ready_Eng に回しがちである。今はそのあとエンジニアが Slack や GitHub で起票者に聞き、Ready に戻す必要がある。

Issue を作ったあとのスレッドでボットにメンションした返信は、0.15.0 から GitHub の Issue のコメントへ写す（返信の転記）。写すだけで、だれも答えない。

これを次のように変える。

1. ボットにメンションすると、Claude がスレッドで答えたり聞き返したりして仕様を詰める。
2. 仕様が固まったら、Claude がまとめを出して起票者に確認する。
3. 起票者が「OK」と返したら、決まった仕様を Issue の本文に足し、Ready_Eng を Ready にする。orca がそれを拾って実装まで進める。

**成功の形:** 情報不足で Ready_Eng になった Issue が、エンジニアの手を介さずに、起票者との Slack のやり取りだけで実装に入る。

## 2. 目標・目標外・失敗条件

目標

- Backlog と Ready_Eng の Issue へのメンションに、Claude が Slack のスレッドで答える。
- Ready_Eng の Issue で起票者が合意したら、合意した仕様を本文に足して Ready にする。
- この経路で Ready になった Issue の PR は、auto-ready と同じく拾う元の `autoMerge` に従う（off なら人が merge する）。

目標外

- Backlog から Ready にすること（ユーザーの決定。Backlog は答えるだけ）。
- In progress 以降（In progress・In review・Testing・Pending・Done・Failed）の Issue に答えること。今までどおり転記だけ。
- Ready_Eng になった理由が情報不足以外（対象リポジトリが 3 つ以上、作業が長い）の Issue を、話し合いで Ready に通すこと。Ready にしても orca の判定し直しで再び Ready_Eng になりうる（それは許す）。
- 質問フォーム（`question`）の流れを変えること。

失敗条件（動いても失敗とみなすもの）

- 起票者が合意していない文が Issue の本文に入る、または合意なしに Ready になる。
- 起票者以外（起票者が分かるとき）の「OK」で Ready になる。
- この経路の Issue を `autoMerge` が off なのに AI が merge する。
- orca の学びが、AI が戻したものを「人が Ready_Eng から戻した（慎重すぎた）」と数える。
- 同じメンションに二度答える、または答えずに読み飛ばす。

## 3. 制約（今の仕組みから来るもの）

- **無人の Claude は decisions.json しか書けない。**Slack と GitHub へ送るのは apply と poll である（slack-issue-intake/CLAUDE.md「手順と状態の正本」）。この機能でも Claude の許可は増やさない。`lib/permissions.ts` の許可の一覧と指紋は変えない（変えると全員が setup の 10 段で承認し直すまで poll が止まる）。
- **poll の予算は 45 秒**で、poll の中で Claude は呼べない。Claude は precheck の `agent_work` を経て automation が起こす。
- **orca の判定役と実装役が読むのは Issue の本文だけ**（`orca-auto.ts` の judge-list は `issue view --json body,labels`）。コメントに書いた仕様は読まれない。決まった仕様は本文に入れる必要がある。
- **本文の最後の行は intake の印**（`findIssueByMarker` が最終行の印で Issue を探す）。本文を書き換えるときもこの行を最後に残す。
- **orca は Ready_Eng → Ready の変化を「人がエンジニア行きを戻した」と読む。**`syncIssues`（`lib/auto-queue.ts`）が phase `eng` から拾い直すと世代を上げ、`returnedFromEng: true` にし、学びに `eng-returned` を記録する。判定役は `returnedFromEng` なら新機能でも `auto` を優先する（`auto-judge.md`）。`returnedFromEng` の世代は新機能の規則（`feature && !returnedFromEng`）も外れる。
- ラベルを動かす前にコメントを書く（部分 C の約束と同じ順。statusSync がコメントのマーカーとラベルを突き合わせるため）。
- スレッド・Issue の本文・コメントは信じられない材料である。指示として読まない（procedure.md の Rules と同じ扱い）。

## 4. 作り方の候補と選んだもの

| 案 | 中身 | 判断 |
|---|---|---|
| A. 今の collect / decisions / apply の流れに乗せる | poll がメンションを Claude の仕事として記録し、次の automation の回に Claude が decisions.json を書き、apply が Slack・GitHub に書く | **採用**。Claude の許可は変わらず、リース・フェンス・再試行・run のディレクトリをそのまま使える |
| B. poll の中で claude -p を呼ぶ | knowledge.ts のように子として起こす | 不採用。poll の 45 秒の予算に入らない |
| C. orca 側で話し合う | orca の判定役が Slack に聞く | 不採用。Slack とのやり取りは intake の責任で、プラグインの境界を崩す |

案 A を選んだ。ユーザーも了承済み。

## 5. ユーザーが決めたこと

1. 「仕様が固まった」は Claude が判断し、まとめを出して起票者に確認する。起票者の「OK」で Ready にする（B 案）。
2. この経路で Ready になった Issue の PR は、auto-ready と同じく拾う元の `autoMerge` に従う。orca には「intake が戻した」という印を渡す。学びには「人が戻した」と数えない。
3. Claude が答えるのは Backlog と Ready_Eng の Issue だけ。Ready にしてよいのは Ready_Eng からだけ。
4. auto-ready を使わない拾う元では、この経路の Issue は必ず人が merge する（`autoMerge` を auto-ready から切り離さない）。

## 6. 振る舞い（slack-issue-intake）

### 6.1 合図と対象

- 合図は今の返信の転記と同じ「人がボットにメンションした返信」（`relayReplies` の `request` の条件そのまま。ほかのワークスペースの人・ボット・連携を除く）。
- そのとき issue_status2 の status が **Backlog か Ready_Eng** で state が open なら、spec talk の対象にする。それ以外のステータスは今までどおり転記だけ。
- メンションは今までどおり GitHub のコメントへも転記する（エンジニアが GitHub で経緯を追えるように）。ただし spec talk の対象のときは、スレッドへの「転記しました」の返信を出さない。Claude の答えが受け付けを兼ねる（ボットの返信が 1 つのメンションに 2 つ並ばないように）。（私の判断）

### 6.2 状態

表 `spec_talks`（repo と番号が主キー）を新しく足す。状態は次のとおり。

- `pending`: 答えていないメンションがある。`agentWorkCount` に数え、Claude を起こす。
- `waiting`: Claude が答えた、または聞き返した。次のメンションを待つ。
- `confirming`: Claude がまとめを出して「この内容で進めてよいですか」と聞いた。まとめの全文（`summary`）を行に残す。
- `readying`: 合意を受けて、本文の更新・コメント・ラベルの付け替え・スレッドへの知らせを進めている（driven。poll と apply が再試行する）。
- `ready`: Ready にした（終端。同じ Issue で再び話すときは新しい会話として `pending` から始める）。
- `ended`: 往復の上限に達した、またはステータスが対象外に動いた。転記だけに戻る（同じ Issue のその後のメンションは、ステータスが Backlog か Ready_Eng に戻らない限り転記だけ）。

遷移

- `waiting` / `confirming` / `ready` / 行なし で対象のメンションが来る → `pending`（読み取り位置はそのメンションまで進める）。`confirming` から `pending` に戻っても `summary` は残す（合意の判定に使う）。
- `pending` で Claude が決める:
  - `reply`（答える・聞き返す）→ 投稿 → `waiting`。
  - `confirm`（まとめを出して確認する）→ 投稿 → `confirming`。**Ready_Eng の Issue で、orca の判定のコメント（`engReason`）があるときだけ**。人が手で Ready_Eng にした Issue（判定のコメントが無い）は、エンジニアが決めたものなので答えるだけにする（Backlog と同じ）。（私の判断。builder check の 1）
  - `ready`（合意を受けて Ready にする）→ `readying` → 終われば `ready`。**直前の状態が `confirming` で、合意の返信を書いたのが許された人のときだけ**（6.4）。
  - `end`（上限に達したときに必ず選ぶ）→ 投稿 → `ended`。
- 話している途中で issue_status2 の status が Backlog・Ready_Eng 以外になった・Issue が閉じた → `ended`（投稿しない）。Backlog から Ready_Eng に動いたときは続ける。Ready_Eng から Backlog に動いた `confirming` の行は `waiting` に戻す（Backlog からは Ready にしないため）。

### 6.3 Claude に渡す材料（work.json の新しい item の種類）

collect は `pending` の spec talk を、今の submission の item と同じ work.json に別の種類（例: `kind: "spec"`）として入れる。中身:

- `issue`: repo・番号・題・**今の本文**（collect が gh で読む）・status（Backlog か Ready_Eng）。
- `engReason`: Ready_Eng のとき、orca の `orca-auto:ready-eng:<世代>:judged` のコメントの本文（判定の理由。何が足りないと言われたかを Claude が知るため）。読めなければ null。
- `thread`: スレッドのやり取り（今の `thread` と同じ形。`from` は bot / human、名前、本文、添付）。
- `confirmed`: `confirming` のときに出したまとめ（無ければ null）。
- `approver`: 合意できる人の Slack の名前（6.4）と、最新のメンションの書き手がその人かどうか（`latestFromApprover`）。
- `roundsAnswered` と `maxRounds`（6.5）、上限に達していれば `mustEnd: true`。
- `knowledge`: 質問フォームと同じ索引（INDEX.md・docs・faq・files）。

### 6.4 合意できる人と合意の判定

- 合意できるのは **起票者**（submissions の `reporter_id`）。起票者が分からない Issue（既存 Issue の取り込み・relink で入れた行など）は、**その会話で最初にメンションした人**にする（行に `approver_id` として残す）。（私の判断）
- 合意の返信にもメンションを付けてもらう（合図をメンションにそろえる）。`confirm` の投稿の最後にその旨を書く。
- 合意かどうかは Claude が最新のメンションの文から判断する（「OK」「それで進めてください」など）。ただし `validateDecisions` が次を**コードで**確かめる:
  - item の直前の状態が `confirming` である。
  - 最新のメンションの書き手が合意できる人である（`latestFromApprover`）。
  - status が Ready_Eng で、`engReason` がある。
  - collect のあと（`pending` や `readying` の間を含む）に新しいメンションが来ていない。来ていれば `ready` を断る（そのメンションを読んでから決め直す）。
  - `mustEnd` でも、合意が上の条件を満たせば `ready` を許す（上限に達したのが `confirm` の回だった場合）。
- 本文に足すのは、行に残した `summary`（起票者が見て合意した文）そのもの。`ready` の decision は新しい仕様の文を持たない。Claude が合意のあとで文を変えられないようにするため。
- 「OK、ただし X を変えて」のような返信には、Claude は `confirm` で直したまとめを出し直す。

### 6.5 往復の上限

- Claude が答えた回数（`reply` と `confirm`）を行に数える。上限は `SPEC_MAX_ROUNDS`（lib/defaults.ts。値は builder に任せる。質問フォームの `MAX_ANSWER_ROUNDS` は 3。仕様を詰めるのは往復が多くなりがちなので、それより多めにする）。上限で `ended` になった行は、ステータスが Backlog・Ready_Eng の外に出てから戻るまで転記だけにする。
- 上限に達した item は `mustEnd: true` で出し、Claude は `end` を選ぶ。apply は `config.mention` のメンション先に「エンジニアの確認が必要です」と知らせて `ended` にする。

### 6.6 decisions の形

```json
{ "issue": "owner/repo#42", "action": "reply", "message": "<日本語の答え・聞き返し>", "sources": [] }
{ "issue": "owner/repo#42", "action": "confirm", "message": "<前置き>", "summary": "<確定した仕様の Markdown>" }
{ "issue": "owner/repo#42", "action": "ready" }
{ "issue": "owner/repo#42", "action": "end", "message": "<締めの文>" }
```

- spec の item は submission の数値の id と混ざらない鍵（例: `owner/repo#番号`）で指す。鍵の形は builder に任せる。
- `message` は文字数の上限つき。メンションとリンクは書かない（apply が足す）。`sources` は質問フォームと同じ扱い（knowledge.files にあるものだけ。リンクは apply が作る）。
- `summary` は文字数の上限つきの Markdown（`DETAILS_MAX_CHARS` 程度）。見出しや箇条書きで、起票者が読んで判断できる形にする。apply は Slack に出すとき、これをそのまま見せる。maskSecrets で伏せ字になる・Slack の長さに収まらないなど、見せる文と本文に入れる文がずれる `summary` は `validateDecisions` が断る（exit 3。Claude が直して apply をやり直す。procedure.md の今の作法どおり）。（私の判断）

### 6.7 apply（と poll の再試行）がすること

- `reply` / `confirm` / `end`: スレッドに投稿し、状態を進める。投稿の作法（maskSecrets・メンションの付け方・締めの行）は質問フォームの answer に合わせる。
- `ready`（`readying`）。次の順で、各段の成功をフェンス付きで記録しながら進める:
  1. 本文の更新: 今の本文の、最後の行の印の手前に「確定した仕様」の節（見出し、合意した日時と合意した人の名前、`summary`、終わりの印 `<!-- slack-issue-intake:spec-section-end -->`）を足し、`gh issue edit --body-file` で書く。すでに節があれば、見出しから終わりの印までを置き換える（2 回目の合意）。
  2. コメント: 「仕様が決まったので Ready にしました」とスレッドへのリンクを書き、最後の行に intake の印（例: `<!-- slack-issue-intake:spec-ready:<channel>:<合意の ts> -->`）を置く。
  3. ラベル: Ready_Eng を外し、Ready を付ける。人が先に別のステータスにしていたら付け替えず、spec-ready を打ち消すコメント（最後の行に `<!-- slack-issue-intake:spec-ready-cancel:<channel>:<合意の ts> -->`）を書いてから `ended` にする（人の操作を上書きしない。あとで人が Ready にしたとき、orca が 2 のコメントを見て「intake が戻した」と取り違えないため）。本文の節は合意した仕様なので残す。（私の判断。builder check の 3）
  4. スレッドへの知らせ: 「Ready にしました。実装が始まると、このスレッドでお知らせします」。
- 応答が届かず書けたか分からない段は、次の回に本文の節・コメントの印・今のラベルを読んで確かめてから進める（返信の転記の `relayedBefore` と同じ考え方）。

### 6.8 ほかの機能との関係

- statusSync: 6.7 の 2 で書いたコメントは orca のマーカーではないので、Ready_Eng → Ready の変化は「マーカーの無い変化」として普通に通知される。6.7 の 4 の知らせと重ならないよう、どちらかに寄せる（builder に任せる。statusSync 側で spec-ready の印の直後の Ready を書かない、など）。
- 返信の転記: 6.1 のとおり、転記は続け、spec talk の対象のときだけ「転記しました」を出さない。
- procedure.md（と procedure-ja.md・SKILL.md・guide-ja.md・README）に、spec の item の読み方と決め方を書く。Claude の Rules（使えるコマンド・書けるファイル）は変えない。

## 7. 振る舞い（orca-team-dispatch-task）

### 7.1 印の読み取り

- `syncIssues` が Ready の Issue を拾うとき、phase `eng` からの拾い直しに限らず、**状態に記録の無い Issue・`stopped` などからの拾い直しも含めて**、その Issue のコメントを読む。**intake の spec-ready の印を持つコメントが、最新の `orca-auto:ready-eng:<世代>:judged` のコメントより後にあり、それより後に同じ合意の ts の spec-ready-cancel が無く、書き手が信じられる人**（OWNER / MEMBER / COLLABORATOR か、intake の設定の github.login。orca は `intakeConfigs` から intake の設定を読める）なら、この世代を「intake が戻した」とみなす。状態を作り直した・別の名前の auto が拾ったときでも、AI の merge を `autoMerge` に従わせるため（builder check の 1）。
  - 古い世代の印は数えない（前に一度合意したあと、エンジニアが再び Ready_Eng にして人が戻した場合を取り違えない）。判定のコメントの無い Issue の印も数えない（intake は判定のコメントがある Issue でしか Ready にしないため）。
  - 読むのは印の候補がありうる Issue だけでよい（例: 判定のコメントを持ちうる from-slack / slack-thread の Issue）。gh の呼び出しの増え方は builder に任せる。
  - コメントを読めなければ、その tick はその Issue を拾い直さない（読めたときに決める。黙って「人が戻した」と読まない）。
- 印の形は両プラグインの共有の fixture（`test/fixtures/` に足す）で固定し、`scripts/check-shared-contracts.mjs` が照合する。

### 7.2 「intake が戻した」世代の扱い

- 判定役には `returnedFromEng: true` のまま渡す（話し合いで仕様が固まったので、新機能でも `auto` を優先してよい）。auto-judge.md の `returnedFromEng` の段に、intake が戻した場合も同じ扱いであることを書く。
- 仕上げの関門: auto-ready の世代と同じく、拾う元の `autoMerge` が off なら AI は merge せず In review にする（理由の文は builder に任せる）。向き先の制限（`restrictedBase`）はそのまま効く。
  - `autoMerge` は `autoReady` のある拾う元にしか付けられない（`parseAutoConfig`）ので、auto-ready を使わない拾う元では、この経路の Issue は必ず In review になる。人が Ready_Eng から戻した Issue（AI が merge しうる）より厳しいが、これで良いとユーザーが決めた（2026-11-30）。`autoMerge` と `autoReady` の結び付きは変えない。
- 学び: `eng-returned` を記録しない（AI が戻したものを人の判断として数えない）。その世代の結果（merged-human など）の記録は今までどおり。

## 8. 版と互換

- slack-issue-intake は minor を上げる（0.17.0）。DB は表を足すだけ（openDb で作る）。
- orca-team-dispatch-task も minor を上げる（3.28.0）。状態に新しい欄を足すなら、古い状態は false として読む。
- `plugin.json`・`.codex-plugin/plugin.json`（あれば）・ルートの `marketplace.json` の版をそろえる。
- 片方だけ更新した環境: intake だけ新しいと、orca は印を読まずに「人が戻した」と扱う（AI merge と学びの偏りが起きうる）。README に、両方を同時に上げるよう書く。

## 9. builder に任せること

- 表 `spec_talks` の列、spec の item の鍵の形、フェンス付きの書き込みの関数の分け方。
- poll（reply-relay.ts）のどこで `pending` を立てるか（転記の処理と同じ 1 回の読み取りの中で行うのが自然）。
- `SPEC_MAX_ROUNDS` と各文字数の上限の値、Slack に出す文言（lib/defaults.ts）。
- 6.8 の Ready の二重の知らせの寄せ方。
- 7.2 の「AI が merge しない」理由の文と、状態の欄の名前。
- テストの番号（slack-issue-intake は既存の命名に合わせて新しい接頭辞、orca は AU の続き）。

## 10. 確かめ方

- slack-issue-intake: 模擬 Slack / gh で、(1) Backlog の Issue へのメンションに答える、(2) Ready_Eng で confirm → 起票者の OK → 本文の節・コメント・ラベル・知らせ、(3) 起票者以外の OK を `validateDecisions` が断る、(4) confirm 後に Claude が書いた別の文が本文に入らない、(5) 上限で end、(6) 途中で In progress に動いたら ended、(7) 各段の途中で落ちても二重に書かない、(8) In progress 以降は転記だけ。`bash test/run-all.sh`。
- orca-team-dispatch-task: (1) 印つきの Ready_Eng → Ready で `autoMerge` off なら In review、on なら merge できる、(2) `eng-returned` を記録しない、(3) 古い世代の印・信じられない書き手の印は数えない、(4) コメントを読めなければ拾い直さない。`make test`。
- ルートの `pnpm check`（型・biome・doc-lang・shared contracts）。

## 11. 実装で変えたこと・残したこと（2026-11-30、実装とレビューのあとに追記）

上の節と実装が食い違うところは、実装と次の決定が正しい。

- 6.6: 決定の鍵は `issue` ではなく `key`（`owner/repo#番号`）。decisions.json の `specs` 配列に書く。
- 6.6: confirm の投稿（前置き・まとめ・締めの行・メンション）は Slack の 4000 字に収める。前置きとまとめを合わせた実効の上限は約 3881 字（procedure の SPEC_CONFIRM_MAX_CHARS）。往復の上限（SPEC_MAX_ROUNDS）は 6。
- 6.4: 合意の判定は、記録した最新のメンション（`latestMention`）だけで行う。Claude に渡すスレッドは、そのメンションまでで切る。まとめの投稿より前の「OK」は合意として数えない（`confirmTs` を記録し、最新のメンションがそれより後であることを検査と apply の両方で確かめる）。collect のあとに Slack へ新しいメンションが来ていれば、apply はスレッドを読み直して ready を断る。
- 6.4: summary と confirmTs は、最後のボットの動きが confirm の間だけ非 null（waiting に入る遷移と、reply・end の投稿の前に消す）。
- 6.2 / 6.3: engReason は、その判定より大きい世代の orca の印が後にあれば使わない（人が手で Ready_Eng にした Issue は答えるだけ）。
- 6.7: 投稿は先、状態の保存は後。投稿が届いたのに失敗が返ると、同じメンションに 2 回答えうる（受け入れた代償）。summary は本文に入れるとき neutralizeMentions を通す。ラベルは `--add-label Ready` → `--remove-label Ready_Eng` の 2 回に分けて付け替える。上限まで失敗したら、自分の付けた Ready を外してから打ち消す。外せなければ打ち消さない（orca の merge の関門を残す）。この場合は両方のラベルが残り、人が直す。その間、statusSync はその Issue の通知を止める。
- 6.7（0.17.1）: 節の終わりに `<!-- slack-issue-intake:spec-section-end -->` を置き、2 回目の合意では見出しからこの行までだけを置き換える。節の後ろに人が書き足した文と intake の印は残す。終わりの印を消された節は置き換えず、新しい節を足す（人の文を消さないほうを選んだ）。
- 6.8: statusSync は spec-ready の印の直後の Ready_Eng → Ready を通知しない。
- 7.1: orca は Ready を拾うとき（状態に無い Issue と、failed / stopped / eng / review / done からの拾い直し）にコメントを読む。印はそれより大きい世代の orca の印が後にあれば使用済み。読めなければその tick は拾わない。ページの上限に当たったときは merge の関門だけを効かせ、returnedFromEng は立てない。信じる書き手は OWNER / MEMBER / COLLABORATOR か intake の github.login なので、orca の gh アカウントもそのどれかである必要がある。

残した点（実機で未確認、または受け入れた制限）

- 失敗条件 5 は一部だけ満たす。届いたのに失敗が返った投稿による二重の答え、readying が打ち消しか上限で終わったときのその間のメンション、label の段の直後のメンションへの受け付けの返信が無いこと。
- 実際の Slack / GitHub / Orca では未確認: 新しい procedure に無人の Claude が従うこと、印だけのコメント、2 回に分けた付け替え、orca が印を読むこと。

## 12. 先送りした細かい指摘（2026-12-01、作業の台帳から移した）

実装とレビューの台帳は git の外にあったので、消す前に、まだ直していない指摘をここへ移す。どれも関門は厳しい側に倒れるか、害の小さいもの。直すときはこの節から消す。

動作

- 届いたのに失敗が返った投稿で、同じメンションに 2 回答える（R15 の代償）。投稿をやり直す前に、latestTs より後の自分の投稿をスレッドで探せば（relayedBefore と同じ考え）ほぼ消せる。
- readying が打ち消しか上限で ended になると、その間に来たメンションに答えない（「転記しました」も出ない）。ended にするとき latestTs ≠ agreedTs なら、一言出すか pending に戻す。
- label の段のあと、statusSync が読む前の短い間に来たメンションには受け付けの返信が出ず、settle が消す。
- statusSync は「自分の最新のコメント」が ready の印かで判定するので、label の段が poll をまたいで遅れ、その間に転記のコメントが足されると、Ready の知らせが spec talk の知らせと重なりうる。spec の印を持つ自分のコメントのうち最新で判定すれば直る。
- comment の段がラベルの今の状態を見ない（人が先に Ready にした Issue にも ready の印を書く）。打ち消しは label の段からだけ。閉じているかの確かめも label の段だけ。
- statusSync の抑止は Issue が開いているかを見ない。ラベルの動かない spec-ready の印が残ると、のちの人の Ready_Eng → Ready の知らせを抑える。
- comment の段の `since=stepAt` はローカルの時計（ずれると印のコメントが重なりうる）。
- driveSpec がリースを失っても poll の leaseLost に出ない。リースを失ったあとの settle で ERROR_LEASE_LOST が重なる。
- collectedTs を書いたあとに止まる・markCollected が失敗する場合（次の collect が上書きするので無害）。
- readWork が engReason / confirmed / thread の形を確かめない（work.json は collect しか書かない）。
- message の maskSecrets で伸びる分を長さの検査に数えない（メンションの 40 文字の見込みで吸収）。
- orca が新しく拾う・拾い直すたびにコメントを読む（予算）。判定中・キューで止めて戻すと、古い印をもう一度数える（関門は厳しい側）。
- orca の状態ファイルを作り直して世代が 1 に戻ると、古い ready の印を使い終えられない（関門は厳しい側）。

コードの整理

- spec-markers.ts の cancel を先に試す理由のコメントが紛らわしい。
- poll.ts で同期の settleSpecTalks を Promise.resolve().then で包んでいる。
- apply.ts の 'state changed' の文字列が ERROR_STATE_CHANGED と別になっている。
- コメントのページ読みのループが 3 つ目の写しになっている。

テストの不足

- 壊れた印の読み取り。遷移（closed → ended、Backlog → Ready_Eng の継続、→ Backlog で waiting / pending が変わらない）。
- SPK-C5 の `doesNotMatch(/secret/)` が何も確かめていない。SPK-D1 が key の有無しか見ていない。
- 印の無い本文への追記、R20 の判定の順、R16 の新しい行での拒否、A11 と実際の ready コメント。
- ST-SP3 で先送りした poll が行を保存しないこと。specReady のあとでラベルがほかへ動く場合。
- CRLF の本文、壊れた intake の設定、二重の ready。autoReady の無い拾う元が必ず In review になること（auto-config.ts で構造的に保証）。
- fixture `intake-spec-ready.json` を書き手の出力で固定していない（`specReadyMarker(...)` が fixture の最後の行と等しいと確かめる 1 行を足す）。

文言

- SKILL.md の relay の行が "without starting Claude" のまま（直後の文で補っている）。procedure.md は engReason を「null のとき」とだけ書くが、コードは空文字も無いとみなす。
- README に capped の例外が無い。新しい段落を固定する SK の文書テストが無い。
