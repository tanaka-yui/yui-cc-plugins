# spec talk（メンションに答えて仕様を詰め、合意したら Ready にする）実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Issue のスレッドでボットにメンションすると Claude が答えて仕様を詰め、Ready_Eng の Issue で起票者が合意したら、本文に仕様を足して Ready にする。orca はそれを「intake が戻した」と読み、merge を `autoMerge` に従わせる。

**Architecture:**
- intake 側
  - poll がメンションを `spec_talks` 表に `pending` として記録し、`agent_work` に数えて Claude を起こす。
  - collect が work.json の `specs` 配列に材料を入れ、Claude は decisions.json の `specs` 配列に決定を書く。
  - apply（と poll の再試行）が、Slack・Issue 本文・コメント・ラベルを書く。
- orca 側
  - Ready の Issue を拾うときにコメントを読み、intake の spec-ready の印で `intakeReturned` を立てる。
  - 仕上げの関門と学びの記録が、この `intakeReturned` を読む。

**Tech Stack:** TypeScript 6（型検査のみ）。node の型除去で直接実行し、実行時依存はない。`node:sqlite`、`node:test`。intake の結合テストは模擬 Slack（`startSlack`）と模擬 gh（`test/fixtures/fake-gh.ts`）を使う。

**Spec:** `docs/superpowers/specs/2026-11-30-intake-spec-talk-design.md`（以下「設計書」。節番号はこれを指す）

## Global Constraints

- Claude の許可（`apps/slack-issue-intake/lib/permissions.ts` の一覧と `permissionFingerprint`）は変えない。procedure.md の Rules（使えるコマンド・書けるファイル）も変えない。
- `any`・`unknown`・`class` を使わない。JSON は `lib/json.ts` の `Json` / `asObject` / `asArray` / `asString` で絞る。
- 固定値は intake は `lib/defaults.ts`、orca は該当の lib に置く。ハードコードしない。
- Slack / gh の呼び出しにはすべて `deadline` を渡す。DB の書き込みはリース付きのフェンス（`leaseValid`）を通す。外部の文字列は `maskSecrets` を通してから出力・保存する。
- `*-ja.md` 以外の Claude 向け指示文書（SKILL.md、procedure.md、auto-judge.md）に日本語を書かない。SKILL.md を変えたら、同じ commit で guide-ja.md も変える。
- 版: slack-issue-intake は 0.17.0、orca-team-dispatch-task は 3.28.0。`plugin.json`、`.codex-plugin/plugin.json`（あれば）、ルートの `.claude-plugin/marketplace.json` をそろえる。
- ステータスラベル名は `Backlog` / `Ready` / `Ready_Eng`（STATUS_LABELS と同じ綴り）。
- コメントは、ラベルを動かす前に書く。

## Review Focus

1. **合意の直後に起票者がもう一度メンションしてきた。** 新しいメンションが collect のあとに来ていたら、`ready` は断られ、そのメンションを読み直す。→ Task 5 の SPK-D4
2. **apply の途中で落ちて、本文は書けたがコメントが書けていない。** 次の poll は本文に節があることを確かめ、節を二重に足さずにコメントから続ける。→ Task 6 の SPK-A6
3. **GitHub から取り込んだ Issue（起票者が分からない）。** 合意できるのは最初にメンションした人だけで、ほかの人の「OK」は断られる。→ Task 5 の SPK-D3
4. **確認を出したあとで、人が Ready_Eng を Backlog に戻した。** 行は `waiting` に戻り、`ready` は断られる。→ Task 3 の SPK-P5
5. **orca の状態に記録の無い Issue が、印付きで Ready になって拾われた。** `intakeReturned` が立ち、`autoMerge` が off なら In review になる。→ Task 10 の IR5

---

## File Structure

slack-issue-intake（`apps/slack-issue-intake/`）

| ファイル | 役割 |
|---|---|
| `lib/defaults.ts`（変更） | spec talk の定数と文言 |
| `lib/spec-markers.ts`（新規） | spec-ready / cancel の印を作る関数と読む関数（orca と共有する約束） |
| `lib/db.ts`（変更） | `spec_talks` 表、`SpecTalkRow`、その読み書き |
| `lib/spec-talk.ts`（新規） | poll の側の処理: メンションの記録とステータスの追従（`noteSpecMention` / `settleSpecTalks`） |
| `lib/spec-work.ts`（新規） | collect の側の処理: work.json の `specs` を作る（`buildSpecWork`） |
| `lib/spec-decisions.ts`（新規） | decisions.json の `specs` を検査する（`validateSpecDecisions`） |
| `lib/spec-drive.ts`（新規） | apply と poll の側の処理: 投稿と Ready にする手順（`driveSpec` / `driveSpecs`） |
| `lib/reply-relay.ts`・`lib/sync.ts`・`lib/work.ts`・`lib/commands/{poll,collect,apply}.ts`・`lib/status-sync.ts`（変更） | 上の関数を呼ぶ |
| `test/fixtures/intake-spec-ready.json`（新規。orca と同じバイト列） | 印の例 |
| `test/fixtures/fake-gh.ts`（変更） | `issue edit --remove-label` / `--body-file`、`issue view --json body,title`、コメントの一覧 |
| `test/spec-talk.test.ts`（新規）・`test/unit/spec-markers.test.ts`（新規）・`test/unit/spec-decisions.test.ts`（新規） | テスト |
| `skills/slack-issue-intake/references/procedure.md` と `procedure-ja.md`、`SKILL.md`、`references/guide-ja.md`、`README.md`、`CLAUDE.md`（変更） | 文書 |

orca-team-dispatch-task（`apps/orca-team-dispatch-task/`）

| ファイル | 役割 |
|---|---|
| `lib/intake-spec.ts`（新規） | intake の印の写しと、Issue のコメントから「intake が戻した」かを決める処理 |
| `lib/auto-state.ts`・`lib/auto-queue.ts`・`lib/auto-tick.ts`（変更） | `intakeReturned` の欄、拾うとき、関門 |
| `test/fixtures/intake-spec-ready.json`（新規。intake と同じバイト列） | 印の例 |
| `test/unit/auto-intake-spec.test.ts`（新規） | テスト |
| `skills/orca-team-dispatch-task/references/auto-judge.md` と `auto-judge-ja.md`、`SKILL.md`、`references/guide-ja.md`、`CLAUDE.md`（変更） | 文書 |

ルート: `scripts/check-shared-contracts.mjs`（変更）。

---

### Task 1: 印の約束と定数（intake）

**Files:**
- Create: `apps/slack-issue-intake/lib/spec-markers.ts`
- Create: `apps/slack-issue-intake/test/fixtures/intake-spec-ready.json`
- Modify: `apps/slack-issue-intake/lib/defaults.ts`
- Test: `apps/slack-issue-intake/test/unit/spec-markers.test.ts`

**Interfaces:**
- Produces
  - 定数（`defaults.ts`）
    - `STATUS_READY = 'Ready'`、`STATUS_READY_ENG = 'Ready_Eng'`
    - `SPEC_STATUSES = [STATUS_BACKLOG, STATUS_READY_ENG] as const`
    - `SPEC_MARKER_PREFIX = 'slack-issue-intake:spec-ready'`、`SPEC_CANCEL_MARKER_PREFIX = 'slack-issue-intake:spec-ready-cancel'`
    - `SPEC_MAX_ROUNDS = 6`
    - `SPEC_MESSAGE_MAX_CHARS = ANSWER_MAX_CHARS`、`SPEC_SUMMARY_MAX_CHARS = DETAILS_MAX_CHARS`
    - `SPEC_SECTION_HEADING = '## 確定した仕様'`
    - 文言の束 `SPEC_TEXT`: `confirmFooter`（OK もメンションで返すよう頼む）、`ended`（エンジニアの確認が要る）、`readyComment`（`{link}` を持つ）、`readyThread`、`sectionMeta`（`{at}` と `{name}` を持つ）
  - 関数（`spec-markers.ts`）
    - `specReadyMarker(channel: string, ts: string): string` は `<!-- slack-issue-intake:spec-ready:<channel>:<ts> -->` を返す
    - `specCancelMarker(channel: string, ts: string): string`
    - `parseSpecMarker(body: string): { kind: 'ready' | 'cancel'; channel: string; ts: string } | null` は、空でない最後の行だけを読む

- [ ] **Step 1: 失敗するテストを書く**（`test/unit/spec-markers.test.ts`）
  - `SM1 印を作って読み戻せる`: `parseSpecMarker('本文\n\n' + specReadyMarker('C123', '1700000000.000100'))` が `{ kind: 'ready', channel: 'C123', ts: '1700000000.000100' }` になる。cancel も同様。
  - `SM2 最後の行でなければ読まない・cancel を ready と取り違えない`: 印のあとに文がある本文は null。`specCancelMarker` の行は kind が `'cancel'` になる。
  - `SM3 fixture の例を読める`: `test/fixtures/intake-spec-ready.json` は `{ "ready": "<本文>", "cancel": "<本文>" }` の形で、それぞれ kind が ready / cancel、channel が `C0123ABCD`、ts が `1764460800.000100` になる。
- [ ] **Step 2: 失敗を確かめる**: `cd apps/slack-issue-intake && node --test test/unit/spec-markers.test.ts` が、モジュールが無いことで FAIL する。
- [ ] **Step 3: 実装する**: 定数と関数を足す。fixture の 2 本の本文は「`**仕様が決まったので Ready にしました**` の 1 行、空行、印」の形にする。
- [ ] **Step 4: 通ることを確かめる**: 同じコマンドで PASS する。
- [ ] **Step 5: Commit**: `feat(slack-issue-intake): spec talk の印と定数を足す`

### Task 2: `spec_talks` 表（intake）

**Files:**
- Modify: `apps/slack-issue-intake/lib/db.ts`、`apps/slack-issue-intake/lib/sync.ts:43`
- Test: `apps/slack-issue-intake/test/unit/db.test.ts`

**Interfaces:**
- Produces
  - `type SpecState = 'pending' | 'waiting' | 'confirming' | 'readying' | 'ready' | 'ended'`
  - `type ReadyStep = 'body' | 'comment' | 'label' | 'thread'`
  - `type SpecTalkRow`。主キーは `(repo, issueNumber)`。欄は次のとおり。
    - `repo: string; issueNumber: number; channel: string; threadTs: string; state: SpecState`
    - `approverId: string | null`（合意できる人。起票者か最初にメンションした人）
    - `latestTs: string`（記録した最新のメンションの ts）、`latestUser: string`
    - `collectedTs: string | null`（collect が材料にした最新のメンションの ts）
    - `rounds: number`、`summary: string | null`、`agreedTs: string | null`、`agreedName: string | null`
    - `step: ReadyStep | null`、`stepAt: string | null`、`attempts: number`、`lastError: string | null`、`updatedAt: string`
  - `getSpecTalk(db: Db, repo: string, issueNumber: number): SpecTalkRow | null`
  - `listSpecTalks(db: Db, states: readonly SpecState[]): SpecTalkRow[]`。`updatedAt` の古い順に返す。
  - `saveSpecTalk(db: Db, token: string, row: SpecTalkRow, now: string, expect: SpecState | null): boolean`。リースが切れている、または今の行の state が `expect` と違う（`null` は「行が無い」ことを期待する）ときは false を返し、書かない。
  - `agentWorkCount` は submission の数に `listSpecTalks(db, ['pending']).length` を足す。

- [ ] **Step 1: 失敗するテストを書く**（`test/unit/db.test.ts` に足す）
  - `DB-SP1 spec_talks を書いて読み戻せる`: `saveSpecTalk(..., expect: null)` が true を返し、`getSpecTalk` が全部の欄を返す。
  - `DB-SP2 期待と違う state なら書かない`: 行が `waiting` のときに `expect: 'pending'` で書くと false で、行は変わらない。
  - `DB-SP3 pending は agent_work に数える`: `agentWorkCount` が 1 増える。
- [ ] **Step 2: 失敗を確かめる**: `node --test test/unit/db.test.ts` が FAIL する。
- [ ] **Step 3: 実装する**: `openDb` に `CREATE TABLE IF NOT EXISTS spec_talks(...)` を足す。書き込みは `inTransaction` と `leaseValid` を通し、`saveReplyRelay` と同じ形にする。
- [ ] **Step 4: 通ることを確かめる**: PASS する。
- [ ] **Step 5: Commit**: `feat(slack-issue-intake): spec_talks 表を足す`

### Task 3: poll がメンションを記録し、ステータスに追従する（intake）

**Files:**
- Create: `apps/slack-issue-intake/lib/spec-talk.ts`
- Modify: `apps/slack-issue-intake/lib/reply-relay.ts`（`relayOne` と、それを呼ぶループ）、`apps/slack-issue-intake/lib/commands/poll.ts`
- Test: `apps/slack-issue-intake/test/spec-talk.test.ts`（新規。`test/reply-relay.test.ts` の `fixture` と同じ組み立てにする）

**Interfaces:**
- Consumes: Task 2 の関数群、`getIssueStatus`、`TrackedIssue`
- Produces
  - `noteSpecMention(ctx: DriveContext, thread: TrackedIssue, m: JsonObject): 'spec' | 'relay-only' | 'stop'`
    - issue_status2 の status が `SPEC_STATUSES` のどれかで、state が open なら、行を `pending` にして `'spec'` を返す。そのとき `latestTs` / `latestUser` を更新し、行が無ければ `approverId = thread.reporterId ?? m.user` で作る。
    - 行が `ended` で、ステータスがまだ対象の範囲にとどまっているなら `'relay-only'` を返す（設計書 6.5）。
    - `'stop'` はリースを失ったとき。
  - `settleSpecTalks(ctx: DriveContext): { ended: number; errors: string[] }`。`pending` / `waiting` / `confirming` の行について、issue_status2 を見て次のように直す（設計書 6.2）。
    - status が範囲の外に出た、または Issue が閉じた → `ended`
    - `confirming` のまま status が Backlog になった → `waiting`
    - `ended` の行で、ステータスが範囲の外へ一度出たことを記録したもの → 次のメンションで新しい会話にできるよう、行を消す（または印を付ける）。どちらにするかは実装者が選ぶ。
  - `relayReplies` の変更: `relayOne` が転記に成功したら `noteSpecMention` を呼ぶ。`'spec'` のときは、スレッドへの「転記しました」の投稿をしない。
  - poll の変更: `relayReplies` のすぐあとに、同じ条件で `settleSpecTalks` を呼ぶ。失敗は errors に足すだけで、終了コードは変えない。Claude を起こす判定は `agentWorkCount` を通じて行う。

- [ ] **Step 1: 失敗するテストを書く**（`test/spec-talk.test.ts`）
  - `SPK-P1 Ready_Eng の Issue へのメンションは pending になり、Claude を起こす`: poll の結果の行が `agent_work=1` になる。「転記しました」は投稿されず、コメントへの転記は 1 件ある。
  - `SPK-P2 In progress の Issue へのメンションは転記だけ`: `agent_work=0` で、「転記しました」が投稿される。
  - `SPK-P3 Backlog の Issue でも pending になる`
  - `SPK-P4 話の途中で In progress になれば ended になり、投稿しない`
  - `SPK-P5 confirming のまま Backlog に戻れば waiting になる`
  - `SPK-P6 起票者が分からない Issue（adopted）では、最初にメンションした人が approverId になる`
- [ ] **Step 2: 失敗を確かめる**: `node --test test/spec-talk.test.ts` が FAIL する。
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる**: 新しいテストに加えて `node --test test/reply-relay.test.ts test/poll.test.ts` も PASS する。RR の期待値は、spec talk の対象でない Issue（status が In progress などの行）を使うように直す。
- [ ] **Step 5: Commit**: `feat(slack-issue-intake): メンションを spec talk として記録し、ステータスに合わせて閉じる`

### Task 4: collect が `specs` を出す（intake）

**Files:**
- Create: `apps/slack-issue-intake/lib/spec-work.ts`
- Modify: `apps/slack-issue-intake/lib/work.ts`（`WorkFile` と `readWork`）、`apps/slack-issue-intake/lib/commands/collect.ts`、`apps/slack-issue-intake/test/fixtures/fake-gh.ts`
- Test: `apps/slack-issue-intake/test/spec-talk.test.ts`

**Interfaces:**
- Consumes: Task 2、`fetchReplies`、`workKnowledge(home, repo, now)`、`parseMarker` / `isTrusted`（`lib/issue-status.ts`）
- Produces
  - `type SpecWorkItem`。欄は次のとおり。
    - `key: string`（`owner/repo#番号`）、`status: 'Backlog' | 'Ready_Eng'`
    - `issue: { repo: string; number: number; title: string; body: string }`
    - `engReason: string | null`
    - `thread: WorkThreadEntry[]`
    - `confirmed: string | null`
    - `approverName: string | null`、`latestFromApprover: boolean`
    - `roundsAnswered: number`、`maxRounds: number`、`mustEnd: boolean`
    - `knowledge: WorkKnowledge | null`
  - `WorkFile` に `specs: SpecWorkItem[]` を足す。`readWork` は `specs` が無いファイルを `[]` として読み、形の違う要素があれば null を返す。
  - `buildSpecWork(ctx: DriveContext, run: RunPaths): Promise<{ specs: SpecWorkItem[]; stop: string | null }>`
    - `pending` の行ごとに、`gh issue view <n> --repo <r> --json title,body` で題と本文を読む。
    - `gh api repos/<r>/issues/<n>/comments?per_page=100&page=k` を全ページ読み、信じられる書き手の、最後の行が `ready-eng` / `judged` のマーカーである最新のコメントを、マーカーの行を除いて `engReason` にする。
    - スレッドを読み、行の `collectedTs` を `latestTs` にしてフェンス付きで保存する。
    - 失敗した行は飛ばし、`attempts` を数える。`MAX_ACTION_ATTEMPTS` に達したら `ended` にして `lastError` を残す。
  - collect の出力は `items=<items の数 + specs の数>`（procedure の「`items=0` なら止まる」をそのまま使える）。

- [ ] **Step 1: 失敗するテストを書く**
  - `SPK-C1 work.json に specs が入る`: 本文、判定のコメントの理由（マーカーの行を除いたもの）、スレッド、`latestFromApprover: true` を確かめる。
  - `SPK-C2 判定のコメントが無い Ready_Eng は engReason が null`
  - `SPK-C3 信じられない書き手の判定のマーカーは理由に使わない`
  - `SPK-C4 rounds が SPEC_MAX_ROUNDS に達した行は mustEnd が true`
  - fake-gh に `issue view --json title,body`（Issue の `body` と `title` を返す）を足す。コメントの一覧は既存の `api repos/...` の経路で返るかを確かめ、返らなければ足す。
- [ ] **Step 2: 失敗を確かめる**: FAIL する。
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる**: 新しいテストと `node --test test/collect-apply.test.ts` が PASS する。
- [ ] **Step 5: Commit**: `feat(slack-issue-intake): collect が spec talk の材料を work.json に入れる`

### Task 5: decisions の検査（intake）

**Files:**
- Create: `apps/slack-issue-intake/lib/spec-decisions.ts`
- Modify: `apps/slack-issue-intake/lib/commands/apply.ts`（submission の検査と並べて呼ぶ）
- Test: `apps/slack-issue-intake/test/unit/spec-decisions.test.ts`

**Interfaces:**
- Consumes: Task 4 の `SpecWorkItem`、`getSpecTalk`、`maskSecrets`、`sourceLink`
- Produces
  - `type SpecDecision`。次のどれか。
    - `{ key: string; action: 'reply'; message: string; sources: string[]; links: string[] }`
    - `{ key: string; action: 'confirm'; message: string; summary: string }`
    - `{ key: string; action: 'ready' }`
    - `{ key: string; action: 'end'; message: string }`
  - `validateSpecDecisions(raw: Json | null, work: WorkFile, current: (key: string) => SpecTalkRow | null): { ok: true; value: SpecDecision[] } | { ok: false; errors: string[] }`
    - 読むのは `raw.specs`。`work.specs` が空なら、`specs` の鍵が無くてもよい。
    - 決定が無い item、重複、知らない key はエラーにする。
    - `confirm` は `status === 'Ready_Eng' && engReason !== null` のときだけ許す。
    - `ready` は次のすべてを満たすときだけ許す。
      - `current(key)` の state が `pending` で、行の `summary` が null でない
      - 行の `collectedTs` が `latestTs` と同じ（collect のあとに新しいメンションが来ていない）
      - item の `latestFromApprover` が true で、`status` が Ready_Eng、`engReason` がある
    - `mustEnd` の item で許すのは `end` と、上の条件を満たす `ready` だけ。
    - `summary` が次のどれかなら断る: `maskSecrets(summary) !== summary`、長さが `SPEC_SUMMARY_MAX_CHARS` を超える、Slack の投稿（前置き + `summary` + 締めの行）が `SLACK_TEXT_MAX`（既存の上限の定数を使う。無ければ defaults.ts に足す）を超える。
    - `sources` は質問フォームと同じく、`knowledge.files` にあるものだけ許す。
  - apply は、両方の検査のエラーをまとめて exit 3 にする。

- [ ] **Step 1: 失敗するテストを書く**
  - `SPK-D1 Backlog の item に confirm は使えない`
  - `SPK-D2 confirming でない行に ready は使えない`
  - `SPK-D3 最新のメンションが合意できる人でなければ ready は使えない`
  - `SPK-D4 collect のあとに新しいメンションが来ていれば ready は使えない`
  - `SPK-D5 伏せ字になる summary・長すぎる summary は断る`
  - `SPK-D6 mustEnd の item は end か、条件を満たす ready だけ`
  - `SPK-D7 specs が空の work では、specs の鍵が無い決定ファイルでも通る`（今の submission だけの run を壊さない）
- [ ] **Step 2: 失敗を確かめる**: FAIL する。
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる**: `node --test test/unit/spec-decisions.test.ts test/unit/decisions.test.ts` が PASS する。
- [ ] **Step 5: Commit**: `feat(slack-issue-intake): spec talk の決定を検査する`

### Task 6: 投稿と Ready にする手順（intake）

**Files:**
- Create: `apps/slack-issue-intake/lib/spec-drive.ts`
- Modify: `apps/slack-issue-intake/lib/commands/apply.ts`、`apps/slack-issue-intake/lib/commands/poll.ts`、`apps/slack-issue-intake/test/fixtures/fake-gh.ts`
- Test: `apps/slack-issue-intake/test/spec-talk.test.ts`

**Interfaces:**
- Consumes: Task 1 の印と文言、Task 2、Task 5 の `SpecDecision`、`postThread`、`config.mention`（`mentionPrefix`）
- Produces
  - `applySpecDecision(ctx: DriveContext, d: SpecDecision): Promise<'done' | 'pending' | 'stop'>`
    - 投稿の前に `pending` から次の状態へ遷移する（`confirm` は `summary` も保存する。`reply` と `end` は `summary` を null にする。確認のあとに答え直したら、合意の前にまとめを出し直させるため。`ready` は `readying` にして、`step: 'body'` と、合意した `agreedTs` / `agreedName` を保存する）。
    - そのあと `driveSpec` を呼ぶ。apply は 1 行ごとに `spec key=<key> state=<state>` を出す。
  - `driveSpec(ctx: DriveContext, row: SpecTalkRow): Promise<'done' | 'pending' | 'stop'>`
    - `readying` の手順を `step` の順に進め、各段の成功ごとに次の `step` をフェンス付きで保存する（設計書 6.7）。
    - `body`
      - `gh issue view --json body` で今の本文を読む。
      - すでに `SPEC_SECTION_HEADING` の節があれば置き換え、無ければ最後の行の印の手前に足す（印が無い本文なら末尾に足す）。
      - 一時ファイル（run の台帳に登録したディレクトリ。drive.ts の本文の一時ファイルと同じ作法）に書き、`gh issue edit --body-file` で書く。
      - 書く前に、読んだ本文の節がもう `summary` と同じなら書かずに次へ進む（応答が届かなかったときのやり直し）。
    - `comment`
      - `stepAt` 以降の自分のコメントに `specReadyMarker(channel, agreedTs)` があれば書かずに次へ進む。
      - 無ければ `SPEC_TEXT.readyComment` と印を書く。
    - `label`
      - `gh issue view --json labels` で今のステータスを読む。
      - Ready_Eng なら `gh issue edit --remove-label Ready_Eng --add-label Ready` にする。
      - すでに Ready なら次へ進む。
      - それ以外のステータスなら、`specCancelMarker` のコメントを書いて `ended` にする。
    - `thread`: `SPEC_TEXT.readyThread` を投稿して `ready` にする。投稿に失敗しても `ready` にする（返信の転記と同じく、知らせはやり直さない）。
    - 失敗は `STATUS_MAX_ATTEMPTS` 回まで数え、達したら `ended` にして `lastError` を残す。
  - `driveSpecs(ctx: DriveContext): Promise<{ driven: number; errors: string[] }>`。poll が `settleSpecTalks` のあとで呼び、`readying` の行を進める。
  - fake-gh の変更
    - `issue edit` が `--remove-label` と `--body-file`（Issue の `body` を置き換える）を受け付ける。
    - `issue view --json labels,body`。
    - 障害を注入する環境変数 `FAKE_GH_EDIT=lost`（書いてから失敗を返す）。

- [ ] **Step 1: 失敗するテストを書く**
  - `SPK-A1 reply を投稿し waiting になり、rounds が 1 増える。confirming のあとの reply は summary を消し、次の ready は断られる`
  - `SPK-A2 confirm で summary とメンションの案内を投稿し、confirming になる`
  - `SPK-A3 ready で本文の節（見出し・合意した人・summary）、印付きのコメント、ラベルの Ready_Eng→Ready、スレッドの知らせが、この順にそろう`: 本文の最後の行が intake の印のままであることも確かめる。
  - `SPK-A4 ready の本文に入るのは行の summary だけ`: 決定ファイルに余計な欄を書いても無視される。
  - `SPK-A5 ラベルの前に人が In progress にしていたら、cancel の印を書いて ended`
  - `SPK-A6 本文を書いた直後に落ちても、次の poll で節を二重に足さずにコメントから続ける`（`FAKE_GH_EDIT=lost`）
  - `SPK-A7 end は config.mention にメンションして投稿し、ended になる`
  - `SPK-A8 2 回目の合意は節を置き換える`
- [ ] **Step 2: 失敗を確かめる**: FAIL する。
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる**: `bash test/run-all.sh` が全部 PASS する。
- [ ] **Step 5: Commit**: `feat(slack-issue-intake): 合意した仕様を本文に足して Ready にする`

### Task 7: ステータスの通知を重ねない（intake）

**Files:**
- Modify: `apps/slack-issue-intake/lib/status-sync.ts`
- Test: `apps/slack-issue-intake/test/status-sync.test.ts`

**Interfaces:**
- Consumes: `parseSpecMarker`
- Produces
  - statusSync の挙動を変える。Ready_Eng→Ready の変化で、新しいコメントのうち `config.github.login` が書いた最新のものが `kind: 'ready'` の spec 印なら、投稿せずに行だけ保存する（Task 6 の `thread` の知らせが代わりを務める）。
  - そのほかの変化は今までどおり。

- [ ] **Step 1: 失敗するテストを書く**
  - `ST-SP1 spec-ready の印の直後の Ready は通知しない`
  - `ST-SP2 印の無い Ready_Eng→Ready は今までどおり通知する`
- [ ] **Step 2: 失敗を確かめる**: FAIL する。
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる**: `node --test test/status-sync.test.ts` が PASS する。
- [ ] **Step 5: Commit**: `feat(slack-issue-intake): spec talk で Ready にしたときはステータスの通知を重ねない`

### Task 8: 手順書と文書、版（intake）

**Files:**
- Modify
  - `apps/slack-issue-intake/skills/slack-issue-intake/references/procedure.md`、`procedure-ja.md`
  - `SKILL.md`、`references/guide-ja.md`
  - `README.md`、`CLAUDE.md`
  - `.claude-plugin/plugin.json`
  - ルートの `.claude-plugin/marketplace.json`
- Test: `apps/slack-issue-intake/test/collect-apply.test.ts`（CA9）、`test/unit/docs.test.ts`

- [ ] **Step 1: procedure.md を書き換える**
  - 「2. Read the work」に `specs` の各欄の説明を足す。
  - 「3. Decide」に `### Spec talk items` の節を足す。中身は次のとおり。
    - Backlog の item には `reply` だけを使う。
    - Ready_Eng で `engReason` があり、足りない点が埋まったら `confirm` を使う。
    - `latestFromApprover` が true で、最新のメンションが合意を示すときだけ `ready` を使う。合意に条件が付いていれば `confirm` を出し直す。
    - `mustEnd` なら `end` を使う。
    - `engReason` が情報不足以外の理由（3 つ以上のリポジトリ、長い作業）なら、答えはしても `confirm` は出さない。
  - 「4. Write the decisions」に `specs` の例と上限を足す。Rules は変えない。
  - procedure-ja.md も同じ形で訳す。
- [ ] **Step 2: ほかの文書を書き換える**
  - SKILL.md と guide-ja.md に spec talk の説明を足す（英語と、それに 1:1 で対応する日本語）。
  - README に、Slack での使い方、両プラグインを同時に上げることを書く。
  - CLAUDE.md に「spec talk」の節を足し、表・状態・印・試験番号を書く。
- [ ] **Step 3: 版をそろえる**: 0.17.0 にする（plugin.json と marketplace.json。`.codex-plugin` は無ければ不要）。
- [ ] **Step 4: 確かめる**: `bash test/run-all.sh` と、ルートの `pnpm check:doc-lang`、`pnpm --filter @tanaka-yui/slack-issue-intake check` が通る。CA9 が procedure の出力を固定していれば、期待値を新しい手順に合わせる。
- [ ] **Step 5: Commit**: `docs(slack-issue-intake): spec talk の手順と使い方を書き、0.17.0 に上げる`

### Task 9: orca が intake の印を読む

**Files:**
- Create: `apps/orca-team-dispatch-task/lib/intake-spec.ts`
- Create: `apps/orca-team-dispatch-task/test/fixtures/intake-spec-ready.json`（Task 1 と同じバイト列をコピーする）
- Modify: ルートの `scripts/check-shared-contracts.mjs`
- Test: `apps/orca-team-dispatch-task/test/unit/auto-intake-spec.test.ts`

**Interfaces:**
- Produces
  - 定数: `INTAKE_SPEC_MARKER_PREFIX` と `INTAKE_SPEC_CANCEL_MARKER_PREFIX`（intake と同じ値の写し）
  - `type IssueComment = { body: string; login: string; association: string }`。並びは GitHub の一覧の順（古い順）。
  - `intakeReturnedFrom(comments: IssueComment[], trustedLogins: readonly string[]): boolean`。次のすべてを満たすときだけ true を返す。
    - 信じられる書き手（OWNER / MEMBER / COLLABORATOR か `trustedLogins`）の、最後の行が `orca-auto:ready-eng:<n>:judged` である最新のコメントがある。
    - それより後に、信じられる書き手の spec-ready の印のコメントがある。
    - その印と同じ channel と ts の cancel の印が、それより後に無い。
  - `intakeReturned(repo: string, number: number, trustedLogins: readonly string[]): boolean | null`。コメントを全ページ読む（`readGithub`、`AUTO_GITHUB_PAGE_SIZE`、`AUTO_TIMELINE_MAX_PAGES` を使う）。読めなければ null を返す。
  - `intakeLogins(config: AutoConfig): string[]`。`config.intakeConfigs` の各 `config.json` の `github.login` を集める。読めない設定は飛ばす。
  - `check-shared-contracts.mjs`: 2 つの fixture のバイト列が一致すること、intake の `SPEC_MARKER_PREFIX` / `SPEC_CANCEL_MARKER_PREFIX` と orca の写しが一致することを確かめる。

- [ ] **Step 1: 失敗するテストを書く**
  - `IR1 judged のあとの印は true`
  - `IR2 judged より前の印（古い世代）は false`
  - `IR3 同じ ts の cancel が後にあれば false`
  - `IR4 信じられない書き手の印は false。judged が無ければ false`
  - `IR6 fixture の ready と cancel を読める`
  - `IR7 intakeLogins は intake の設定から login を集める`
- [ ] **Step 2: 失敗を確かめる**: `cd apps/orca-team-dispatch-task && node --test test/unit/auto-intake-spec.test.ts` が FAIL する。
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる**: テストが PASS し、ルートで `node scripts/check-shared-contracts.mjs` が通る。
- [ ] **Step 5: Commit**: `feat(orca-team-dispatch-task): intake の spec-ready の印を読む`

### Task 10: 拾うときに `intakeReturned` を立て、関門と学びに効かせる（orca）

**Files:**
- Modify
  - `apps/orca-team-dispatch-task/lib/auto-state.ts`（`intakeReturned: boolean`。古い状態は false として読む）
  - `apps/orca-team-dispatch-task/lib/auto-queue.ts`（`makeIssue`、`syncIssues`）
  - `apps/orca-team-dispatch-task/lib/auto-tick.ts:1082` 付近と `:1376`
- Test: `apps/orca-team-dispatch-task/test/unit/auto-intake-spec.test.ts`

**Interfaces:**
- Consumes: Task 9 の `intakeReturned` と `intakeLogins`
- Produces
  - `syncIssues` に 6 つ目の引数 `returnedByIntake?: (repo: string, number: number) => boolean | null` を足す（既定は「常に false」）。
    - Ready で拾う行のうち、新しく状態に入れる Issue と、`failed` / `stopped` / `eng` / `review` / `done` から拾い直す Issue について呼ぶ。
    - null が返ったら、その Issue をこの tick では追加も拾い直しもせず、`unreadable` に入れる。
    - true が返ったら `intakeReturned: true` と `returnedFromEng: true` にし、`onEnd(issue, 'eng-returned', ...)` を呼ばない。
    - false なら今までどおりで、`intakeReturned: false` にする。
  - tick は `syncIssues(state, sources, active, console.log, tick.onEnd, (r, n) => intakeReturned(r, n, logins))` と呼ぶ。`logins` は tick の始めに `intakeLogins(config)` で 1 回だけ作る。
  - 関門: `if ((issue.autoReady || issue.intakeReturned) && !sourceAutoMerge(tick.config, issue.repo))` のとき、理由を足す。理由は、`intakeReturned` なら「Slack の話し合いで Ready にした Issue なので、merge の前に人が確認します。」、そうでなければ今の文。

- [ ] **Step 1: 失敗するテストを書く**
  - `IR5 状態に記録の無い Issue が印付きの Ready で拾われると intakeReturned と returnedFromEng が true`
  - `IR8 eng からの拾い直しで印があれば eng-returned を記録しない。印が無ければ記録する`
  - `IR9 コメントを読めなければ拾わず unreadable に入れる`
  - `IR10 intakeReturned の世代は autoMerge が off なら In review、on なら merge できる`。既存の auto-ready の関門のテスト（AR 系）の組み立てに倣う。
- [ ] **Step 2: 失敗を確かめる**: FAIL する。
- [ ] **Step 3: 実装する**
- [ ] **Step 4: 通ることを確かめる**: `make test` が全部 PASS する。gh の呼び出し回数を固定している既存のテストがあれば、コメントの読み取りが増える分だけ期待値を直す。
- [ ] **Step 5: Commit**: `feat(orca-team-dispatch-task): intake が Ready にした Issue は autoMerge に従い、学びに数えない`

### Task 11: 判定の指示・文書・版（orca）と全体の確認

**Files:**
- Modify
  - `apps/orca-team-dispatch-task/skills/orca-team-dispatch-task/references/auto-judge.md`、`auto-judge-ja.md`
  - `SKILL.md`、`references/guide-ja.md`
  - `CLAUDE.md`、`README.md`
  - `.claude-plugin/plugin.json`、`.codex-plugin/plugin.json`（あれば）
  - ルートの `.claude-plugin/marketplace.json`

- [ ] **Step 1: auto-judge.md の `returnedFromEng` の段に 1 文を足す**: 「It is also true when the reporter agreed to the specification in Slack and slack-issue-intake moved the Issue back; the agreed specification is in the Issue body.」。auto-judge-ja.md にも同じ内容を訳して足す。
- [ ] **Step 2: ほかの文書を書き換える**
  - SKILL.md と guide-ja.md の auto-ready の段落の近くに、intakeReturned の世代は `autoMerge` に従い、auto-ready を使わない拾う元では必ず In review になることを書く。
  - CLAUDE.md の `--auto` の要点に 1 項を足す（試験番号 IR1〜IR10）。
- [ ] **Step 3: 版を 3.28.0 にそろえる**
- [ ] **Step 4: 全体を確かめる**: 次がすべて通る。
  - ルートの `pnpm check`
  - `cd apps/slack-issue-intake && bash test/run-all.sh`
  - `cd apps/orca-team-dispatch-task && make test`
- [ ] **Step 5: Commit**: `docs(orca-team-dispatch-task): intake が戻した Issue の扱いを書き、3.28.0 に上げる`
