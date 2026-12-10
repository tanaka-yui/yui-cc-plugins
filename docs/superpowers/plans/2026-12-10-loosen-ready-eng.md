# Ready_Eng の基準をゆるめ、仕様待ちを足す 実装計画

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 判定の基準をゆるめ（新機能でもフロントエンドだけ・互換のある API 追加は auto）、仕様が足りない Issue は Backlog のまま「仕様待ち」にして Slack の spec talk で合意を取ってから AI が実装する。

**Architecture:** orca-team-dispatch-task の判定に route `spec` と phase `spec`、コメントの event `needs-spec`（印 `orca-auto:backlog:<g>:needs-spec`）を足す。slack-issue-intake はその event をスレッドへ知らせ、印のある Backlog の Issue でも spec talk の confirm / ready を許す。merge の関門だけの設定 `humanMerge` と、親に何も届けなかった役による環境の失敗の判定を足す。

**Tech Stack:** TypeScript（node の型除去で直接実行、実行時依存なし）、`node:test`、bash のテスト、biome、gh / Orca / Slack のスタブ。

**Spec:** `docs/superpowers/specs/2026-12-10-loosen-ready-eng-design.md`（実装前に必ず読む）

## Global Constraints

- 両プラグインの `CLAUDE.md`（`apps/orca-team-dispatch-task/CLAUDE.md`・`apps/slack-issue-intake/CLAUDE.md`）とルートの `CLAUDE.md` の規則に従う。特に: SKILL.md が正本で `guide-ja.md` は完全な写し、文はコードと同じ commit、`any` / `unknown` / `class` を書かない、JSON は `lib/json.ts` で絞る。
- Claude 向けの指示文（`SKILL.md` 本文・`references/*.md`・`procedure.md`）は英語。`*-ja.md` は日本語の完全な訳。コメント・コミットメッセージは日本語。
- 判定の権限（`judgeRules` と指紋）と intake の `lib/permissions.ts` は変えない。
- ステータスラベルは 9 つのまま。`STATUS_LABELS` を変えない。
- 版: orca-team-dispatch-task 3.30.5 → **3.31.0**、slack-issue-intake 0.21.0 → **0.22.0**。`.claude-plugin/plugin.json`・`.codex-plugin/plugin.json`（あれば）・ルートの `.claude-plugin/marketplace.json` を揃える。README に両方を同時に上げると書く。
- 共有の fixture `test/fixtures/orca-auto-comments.json` は両プラグインでバイト一致（`scripts/check-shared-contracts.mjs`）。
- 検証: `pnpm check`（ルート）、`cd apps/orca-team-dispatch-task && make test`、`cd apps/slack-issue-intake && bash test/run-all.sh`。

## Review Focus

1. **仕様待ちの間に判定し直さない:** phase `spec` の Issue が Backlog のまま何 tick 経っても judge-list に出ず、`needs-spec` のコメントが 1 世代に 1 つ（Task 2・3 のテスト AU201・AU205）。
2. **人が Slack を通さず Ready にした仕様待ち:** 新しい世代で `specReturned: true`・`returnedFromEng: false`・学びに `eng-returned` を書かない（Task 2 の AU202）。
3. **合意後の再判定で spec を選ぶ:** `specReturned` か `returnedFromEng` の世代の `spec` 行は exit 1 で捨てる（Task 3 の AU204）。
4. **Backlog の仕様待ちで confirm したあと Backlog のまま:** intake の `settleSpecTalks` が waiting に落とさず、そのまま ready まで進む（Task 7 の SPK-P12・SPK-A21）。
5. **作業中の役が見積もりで止まった:** heartbeat か review の書き出しがある役は環境の失敗にしない（Task 5 の ES14）。

---

### Task 1: `needs-spec` のコメントと知らせ（両プラグインの共有の約束）

**Files:**
- Modify: `apps/orca-team-dispatch-task/lib/auto-comment.ts`（`AutoEvent`・`CommentInput`・`statusOfEvent`・`renderComment` の switch）
- Modify: `apps/orca-team-dispatch-task/test/fixtures/orca-auto-comments.json` と `apps/slack-issue-intake/test/fixtures/orca-auto-comments.json`（同じ例を末尾に 1 件、バイト一致）
- Modify: `apps/slack-issue-intake/lib/defaults.ts`（`STATUS_EVENTS` に `needs-spec`、`STATUS_EVENTS_WITHOUT_CHANGE` に `'needs-spec'`）
- Test: `apps/orca-team-dispatch-task/test/unit/auto-comment.test.ts`、`apps/slack-issue-intake/test/status-sync.test.ts`

**Interfaces:**
- Produces: `AutoEvent` に `'needs-spec'`。`CommentInput.questions?: string[]`。`statusOfEvent('needs-spec') === STATUS.backlog`。本文の最終行 `<!-- orca-auto:backlog:<g>:needs-spec -->`。

- [ ] **Step 1: 失敗するテストを書く** — `auto-comment.test.ts` に `AC13 needs-spec lists the questions and ends with the backlog marker`:
  `renderComment({ event: 'needs-spec', generation: 2, reason: '画面の文言が未確定', questions: ['ボタンの文言', '表示する期間'] })` の `status === 'backlog'`、本文が `**仕様を確認させてください**` で始まり、`判定の理由: 画面の文言が未確定`、`1. ボタンの文言`、`2. 表示する期間`、「Slack のスレッドでボットにメンションして答えてください」、「この Issue のコメントで答えてから Ready に戻しても進められます」を含み、最終行が `<!-- orca-auto:backlog:2:needs-spec -->`。質問の改行・制御文字は他の event と同じ `clean` で潰す。
- [ ] **Step 2:** `cd apps/orca-team-dispatch-task && node --test test/unit/auto-comment.test.ts` → AC13 が FAIL。
- [ ] **Step 3: 実装** — `auto-comment.ts` に event と本文。共有の fixture 2 つに `{ "event": "needs-spec", "status": "backlog", "body": <AC13 と同じ入力で描いた本文> }` を足す（AC1 が fixture と描画の一致を確かめる流儀に合わせる）。intake の `STATUS_EVENTS['needs-spec'] = { mention: true, template: '仕様を確認させてください\n{issue}\n\n{comment}' }` と `STATUS_EVENTS_WITHOUT_CHANGE` に追加（コメントに理由を 1 行足す）。
- [ ] **Step 4: intake のテスト** — `status-sync.test.ts` に `ST16 needs-spec on a Backlog issue is posted with a mention even though the label did not change`（`needs-base` の既存テストを写して event だけ替える）。
- [ ] **Step 5:** orca の `node --test test/unit/auto-comment.test.ts`、intake の `node --test test/status-sync.test.ts`、ルートの `node scripts/check-shared-contracts.mjs` がすべて PASS。
- [ ] **Step 6: Commit** `feat: 仕様待ちのコメント needs-spec と Slack への知らせを足す`

### Task 2: 状態に phase `spec` と `specReturned`、拾い直しと印の読み取り（orca）

**Files:**
- Modify: `apps/orca-team-dispatch-task/lib/auto-state.ts`（`Phase` に `'spec'`、検査の並び、`IssueState.specReturned: boolean`、古い状態は false で補う）
- Modify: `lib/auto-queue.ts`（`makeIssue` の既定、拾い直しの phase の並び `:195` に `'spec'`、墓標の並び `:316` に `'spec'`、墓標の確認での `spec` の扱い）
- Modify: `lib/auto-transition.ts:120`・`lib/setup-draft.ts:190`（終端の並びに `'spec'`）
- Modify: `lib/intake-spec.ts`（`intakeReturnedFrom` の判定の印を広げる）
- Test: `test/unit/auto-intake-spec.test.ts`、`test/unit/auto-queue.test.ts`、`test/unit/auto-state.test.ts`

**Interfaces:**
- Produces: `IssueState.specReturned: boolean`。phase `'spec'`。拾い直した世代は `specReturned = (from === 'spec')`、`returnedFromEng = from === 'eng' || intake.agreed`（今の式のまま）。

- [ ] **Step 1: 失敗するテストを書く**
  - `auto-intake-spec.test.ts` の `IR13 a spec-ready marker after a needs-spec marker counts as returned by intake`: `intakeReturnedFrom([needsSpec(1), ready()], [INTAKE]) === true`。`needsSpec(g)` は `renderComment({ event: 'needs-spec', generation: g, reason: 'r', questions: ['q'] })` を OWNER が書いたもの。`[needsSpec(1), ready(), judged(2)]` は false（新しい世代の印で使い終えた）。`[judged(1), needsSpec(2), ready()]` は true（最新の判定の印は needs-spec）。
  - `auto-queue.test.ts` の `AU200 a spec issue moved to Ready by a person starts a new generation with specReturned`: phase `spec`・generation 1 の Issue を Ready の一覧に出す（印なし）→ `syncIssues` 後 generation 2・phase `judging`・`specReturned === true`・`returnedFromEng === false`、`onEnd` は呼ばれない（`eng-returned` を書かない）。
  - `AU202` 同じ形で spec-ready の印あり → `returnedFromEng === true`・`intakeReturned === true`・`specReturned === true`。
  - `AU201 a spec issue left in Backlog is neither re-judged nor dropped`: 墓標の確認の時刻を過ぎても、Backlog の開いた Issue は phase `spec` のまま。閉じた Issue は状態から消え、`onEnd` は呼ばれない。Backlog も pick も外れた（人が Pending にした）Issue は phase `stopped`、`onEnd` は呼ばれない。
  - `auto-state.test.ts`: `specReturned` の無い古い状態を false で読み、文字列なら壊れているとして投げる。
- [ ] **Step 2:** `node --test test/unit/auto-intake-spec.test.ts test/unit/auto-queue.test.ts test/unit/auto-state.test.ts` → 新しいテストが FAIL。
- [ ] **Step 3: 実装** — `intakeReturnedFrom` は判定の印を `JUDGED_MARKER` か、同じ形の `backlog:<g>:needs-spec` の正規表現のどちらかの最後の出現にする（slug は `STATUS_LABELS` と `statusOfEvent('needs-spec')` から作る）。墓標の確認で `spec` は、閉じていれば削除（`eng-kept` は `eng` だけ）、開いていて Backlog も `pick` も無ければ `phase = 'stopped'`（`onEnd` を呼ばない）。
- [ ] **Step 4:** Step 2 のコマンドが PASS。`node --test 'test/unit/*.test.ts'` も PASS。
- [ ] **Step 5: Commit** `feat(orca-team-dispatch-task): 仕様待ちの phase spec と、そこからの拾い直し`

### Task 3: 判定の route `spec` と、新機能の強制をやめる（orca）

**Files:**
- Modify: `apps/orca-team-dispatch-task/bin/orca-auto.ts`（judge-list に `specReturned`、judge-apply の検査と適用、`FORCED_FEATURE` と `feature` の削除。使わなくなった `FEATURE_LABEL` の import も外す）
- Modify: `lib/auto-transition.ts`（`notifyNeedsBase` を Backlog でコメントだけ書く汎用の関数に広げる）
- Test: `test/unit/auto-judge.test.ts`

**Interfaces:**
- Consumes: Task 1 の `'needs-spec'` と `questions`、Task 2 の phase `'spec'` と `specReturned`。
- Produces: `notifyBacklogComment(issue: IssueState, event: 'needs-base' | 'needs-spec', input: Omit<CommentInput, 'event' | 'generation'>, save: () => void): boolean`（今の `notifyNeedsBase` の呼び出しはこれに置き換える）。判定結果の行 `{ key, generation, route: 'spec', reason, questions: string[] }`。

- [ ] **Step 1: 失敗するテストを書く**（`auto-judge.test.ts` の `setup()` を使う）
  - `AU203 spec moves a Ready issue back to Backlog with the questions and waits in phase spec`: `route: 'spec', questions: ['文言', '期間']`（targets・limitMinutes なし）で exit 0。gh の呼び出しの順がコメント（本文が `needs-spec` の印で終わる）→ `--add-label Backlog` と `--remove-label Ready`。状態は phase `spec`、`learn` は null。
  - `AU205 an auto-ready issue is asked in Backlog by comment only and is not listed again`: `autoReady` の Issue は ラベルを変えずにコメントだけ。続く `judge-list` の `issues` にその key が無い。コメントが失敗したら phase は `judging` のまま。
  - `AU204 spec rows are rejected for returned generations and for bad questions`: `specReturned: true` の Issue、`returnedFromEng: true` の Issue、`questions` が `[]`・6 個・`['']`・`['a\nb']`・無い行は、どれも exit 1 で「判定を破棄しました」、状態は変わらない。
  - `AU206 a feature label no longer forces engineering`: `category = 'feature'`・`returnedFromEng: false` の Issue を `route: 'auto'` で判定 → phase `queued`、理由に `新機能` を含まない。既存の `AU29b closed engineering candidates disappear; fresh features are forced to engineering` は「閉じた Issue は消える」部分だけ残し、新機能の強制の検査を消して題を直す。
  - judge-list の出力の各 Issue に `specReturned`（AU23 に足す）。
- [ ] **Step 2:** `node --test test/unit/auto-judge.test.ts` → 新しいテストが FAIL。
- [ ] **Step 3: 実装** — route の検査を `auto` / `eng` / `spec` に分け、`spec` は `targets`・`limitMinutes`・`base` を見ない。`questions` は 1〜5 個、各要素は空でない 1 行の文字列（`LINE_BREAK` で判定）。`issue.returnedFromEng || issue.specReturned` なら捨てる。適用は `needs-base` の経路を写す: `fromBacklog` ならコメントだけ（成功で phase `spec`）、そうでなければ `transition(issue, 'needs-spec', { reason, questions }, STATUS.ready, STATUS.backlog, false, 'spec', save, onEnd)`。`issue.learn` は設定しない。`reason` は `commentReason` を通す。
- [ ] **Step 4:** `node --test test/unit/auto-judge.test.ts test/unit/auto-learn*.test.ts` が PASS（学びの既存テストの `forced: '新機能'` の行は古い履歴として読めるまま）。
- [ ] **Step 5: Commit** `feat(orca-team-dispatch-task): 判定の行き先に仕様待ちを足し、新機能の強制をやめる`

### Task 4: merge の関門だけの設定 `humanMerge`（orca）

**Files:**
- Modify: `apps/orca-team-dispatch-task/lib/auto-config.ts`（`repos[repo].humanMerge`、既定 false、真偽値でなければ不正）
- Modify: `lib/auto-setup.ts`（verify の段の `infra` の問いの直後。`configJsonFromDraft` は true のときだけ書く）
- Modify: `lib/auto-tick.ts:1278` 付近（関門の理由）
- Test: `test/unit/auto-config.test.ts`、`test/unit/auto-finish.test.ts`、`test/unit/setup-run.test.ts`

**Interfaces:**
- Produces: `AutoConfig['repos'][string].humanMerge: boolean`。関門の理由の文 `'このリポジトリの PR は人が merge します。'`。

- [ ] **Step 1: 失敗するテストを書く**
  - `auto-config.test.ts` の `CF9 humanMerge defaults to false and must be a boolean`。
  - `auto-finish.test.ts` の `AU207 a humanMerge repository sends the PR to In review without the infrastructure instruction`: `humanMerge: true`・`infra: false` の単一対象で他の条件がそろった仕上げ → In review、理由に `このリポジトリの PR は人が merge します。`、`インフラの変更は確認が必要です。` は含まない。2 対象でどちらかが true でも In review。`auto-request` の依頼文に `This is infrastructure` が入らない（`auto-request.test.ts` に 1 件）。
  - `setup-run.test.ts` の `SU55 humanMerge is asked after infra only when infra is no and is kept on rerun`。setup-run のテストは位置で答えを渡すので、問いが増えた分を既存の答えの並び（`freshAnswers` など）に足す（前例: SU46・SU30c の作法）。
- [ ] **Step 2:** `node --test test/unit/auto-config.test.ts test/unit/auto-finish.test.ts test/unit/auto-request.test.ts test/unit/setup-run.test.ts` → 新しいテストが FAIL。
- [ ] **Step 3: 実装** — 問いの文「`${repo}` の PR は人が merge しますか（backend など）」、既定は前の値か false。`infra` が yes なら聞かず false のまま（`infra` が関門を含む）。関門は `humanMerge` と `infra` を別の理由で足す。
- [ ] **Step 4:** Step 2 のコマンドと `make test` の `test-auto.sh` が PASS。
- [ ] **Step 5: Commit** `feat(orca-team-dispatch-task): merge だけを人に回す設定 humanMerge を足す`

### Task 5: 親に何も届けなかった役を環境の失敗にする（orca）

**Files:**
- Modify: `apps/orca-team-dispatch-task/lib/auto-tick.ts`（失敗の仕上げで `failEnv` を決める所、`:927` 付近）
- Create: なし（判定は `lib/auto-tick.ts` の中の関数でよいが、テストのため export する）
- Test: `test/unit/auto-estimate.test.ts`

**Interfaces:**
- Produces: `silentRoles(statusDir: string): string[]`（`workers.json` の dispatch を持つ役のうち、設計書 7 章の 4 条件をすべて満たす役の名前）。失敗・見積もりの停止で 1 つ以上なら `issue.failEnv = true`。

- [ ] **Step 1: 失敗するテストを書く** — `auto-estimate.test.ts`（`runtimeFixture().overdue(i)` を使う）:
  - `ES13 a stop whose reviewer never reported is recorded as failed-env`: design は `received.json` に worker_done、design_review は `roles/design_review/status.json` だけ（#1046 の archive と同じ形）で見積もりの停止 → 学びの履歴の outcome が `failed-env`。
  - `ES14 a working role with a heartbeat or review output is not silent`: design_review に `heartbeat.json` がある、または `review/plan-round-1-findings.md` がある、または `relayed.json` がある → `failed`。
  - `silentRoles` の単体: dispatch の無い役は数えない、`received.json` が読めなければ worker_done 無しとみなす。
- [ ] **Step 2:** `node --test test/unit/auto-estimate.test.ts` → FAIL。
- [ ] **Step 3: 実装** — 4 条件: `received.json` の配列に `worker_done|<task>|<その役の dispatch>|` で始まる要素が無い、`roles/<role>/heartbeat.json` が無い、`roles/<role>/relayed.json` が無い、`review/` にその役が書く名前（design_review → `plan-round-*-findings.md`、exec_review → `code-round-*-findings.md`、design → `plan-round-*-request.md`、exec → `code-round-*-request.md`）が無い。
- [ ] **Step 4:** `node --test 'test/unit/*.test.ts'` が PASS。
- [ ] **Step 5: Commit** `fix(orca-team-dispatch-task): 一度も報告しなかった役のある失敗を環境の失敗として学ぶ`

### Task 6: 判定の指示文と orca の文書、版（orca）

**Files:**
- Modify: `apps/orca-team-dispatch-task/skills/orca-team-dispatch-task/references/auto-judge.md` と `auto-judge-ja.md`（完全な訳）
- Modify: `skills/orca-team-dispatch-task/SKILL.md` と `references/guide-ja.md`（`--auto` の節: route `spec` と phase `spec`、`humanMerge`、新機能の強制が無いこと、spec からの拾い直し、環境の失敗）
- Modify: `README.md`、`CLAUDE.md`（「仕様待ち（2026-12-10、3.31.0）」の節を足す）、`.claude-plugin/plugin.json`・`.codex-plugin/plugin.json`（あれば）、ルートの `.claude-plugin/marketplace.json`
- Test: `test/test-docs.sh`

- [ ] **Step 1: 指示文を書き換える** — 設計書 3 章をそのまま英語にする。消す文: `New features normally go to engineering.`、auto-ready の段の `when in doubt, choose \`eng\``。学びより優先する決まりの一覧から新機能を外す。足す: `eng` の基準の箇条書き、auto の範囲、`spec` の条件と `questions`（1〜5、日本語、1 行ずつ）、簡単な修正は spec にしない、`specReturned` と `returnedFromEng` では spec を選べない、判定結果の行の形に `route: "spec"` と `questions`。`auto-judge-ja.md` は同じ commit で完全な訳。
- [ ] **Step 2: SKILL.md と guide-ja.md** を更新（`:274` の「three or more targets go to Ready_Eng」の段、`:323` の auto-ready の段、`:325` の intake の段に needs-spec の印、`:333` 付近の関門に `humanMerge`）。README は能力の要約だけ。
- [ ] **Step 3:** `bash test/test-docs.sh` と `node ../../scripts/check-doc-lang.mjs apps/orca-team-dispatch-task`（ルートから）が PASS。落ちた SK の期待値は、指示の意味を変えた箇所だけ直す。
- [ ] **Step 4:** 版を 3.31.0 に上げ、`make test` が PASS。
- [ ] **Step 5: Commit** `docs(orca-team-dispatch-task): 判定の基準をゆるめ、仕様待ちを指示する（3.31.0）`

### Task 7: spec talk を仕様待ちの Backlog に広げる（intake）

**Files:**
- Modify: `apps/slack-issue-intake/lib/db.ts`（`spec_talks` に `from_status TEXT`。`confirm_ts` と同じ作法で既存の表の末尾に `ALTER TABLE`。`SpecTalkRow.fromStatus: string | null`）
- Modify: `lib/defaults.ts`（`SPEC_REASON_EVENTS`: Ready_Eng → `judged`、Backlog → `needs-spec`。`SPEC_ENG_REASON_EVENT` は置き換える）
- Modify: `lib/spec-work.ts`（`engReason` → `judgeReason`。Backlog でも needs-spec の理由を読む。世代の規則は今と同じ）
- Modify: `lib/spec-decisions.ts`（`judged()` を「Ready_Eng か Backlog で `judgeReason` がある」に。ready は `item.status === row.fromStatus` も要る）
- Modify: `lib/spec-drive.ts`（confirm を適用するとき `fromStatus = item.status` を保存。label の段は `fromStatus ?? STATUS_READY_ENG` のステータスのときだけ Ready を足して元を外す）
- Modify: `lib/spec-talk.ts`（`settleSpecTalks` の confirming → waiting は `fromStatus !== STATUS_BACKLOG` の行だけ）
- Modify: `skills/slack-issue-intake/references/procedure.md` と `procedure-ja.md`、`SKILL.md` と `references/guide-ja.md`、`README.md`、`CLAUDE.md`、版（0.22.0）
- Test: `test/spec-talk.test.ts`

**Interfaces:**
- Consumes: Task 1 の印 `orca-auto:backlog:<g>:needs-spec`。
- Produces: work.json の `specs[].judgeReason: string | null`（`engReason` を置き換え）。`SpecTalkRow.fromStatus`。

- [ ] **Step 1: 失敗するテストを書く**（`spec-talk.test.ts`）
  - `SPK-C12 a Backlog issue with a needs-spec comment gets its questions as judgeReason`、印の無い Backlog は null、needs-spec より新しい世代の orca の印があれば null、信じられない書き手の印は読まない。
  - `SPK-D10 confirm and ready are allowed for a Backlog item with a judgeReason and refused without one`。
  - `SPK-A21 agreeing on a needs-spec Backlog issue appends the spec, writes the spec-ready marker, adds Ready and removes Backlog`（gh の呼び出しの順は既存の SPK-A の Ready_Eng の例と同じ）。人が先に Ready_Eng にしていたら cancel の印。
  - `SPK-P12 a confirming Backlog spec talk stays confirming while the issue is still Backlog`、Ready_Eng から Backlog に動いた confirming は今までどおり waiting。
  - 既存の DB（`from_status` 列の無い spec_talks）を開くと列が足され、既存の行は `fromStatus === null` で Ready_Eng 扱い。
- [ ] **Step 2:** `node --test test/spec-talk.test.ts` → FAIL。
- [ ] **Step 3: 実装** — 上の Files の通り。procedure.md の Spec talk items の段は、`engReason` を `judgeReason` に、confirm / ready の条件を「`Ready_Eng` か `Backlog` で `judgeReason` がある」に、`Backlog` の理由は orca が聞いた「確認したいこと」で、それが埋まったら confirm する、と書く。`procedure-ja.md` を同じく。印の無い Backlog は `reply` だけのまま。
- [ ] **Step 4:** `bash test/run-all.sh`、ルートの `pnpm check:doc-lang` と `node scripts/check-shared-contracts.mjs` が PASS。
- [ ] **Step 5: Commit** `feat(slack-issue-intake): 仕様待ちの Backlog の Issue でも合意して Ready にする（0.22.0）`

### Task 8: 全体の確認

- [ ] **Step 1:** ルートで `pnpm check`（型・biome・doc-lang・shared-contracts）が PASS。
- [ ] **Step 2:** `cd apps/orca-team-dispatch-task && make test`、`cd apps/slack-issue-intake && bash test/run-all.sh` が PASS。
- [ ] **Step 3:** `marketplace.json` の 2 つの版が 3.31.0・0.22.0。
- [ ] **Step 4: Commit**（直しがあれば） `chore: 版と確認の後始末`

## 実装のあとの運用の作業（コードではない。ユーザーと行う）

1. 両プラグインを同時に更新し、`make auto-setup piamy` で新しい問い（humanMerge）に答える（piamy-backend は `infra: true` のまま）。
2. `make repos piamy` で `artreoss/piamy-flutter-app` の関連リポジトリに `artreoss/piamy-backend` を足す（admin・www はユーザーが判断）。
3. 学びの規則 r1 を取り下げる（Slack の学びの知らせへの取り消しの返信、または `learn/rules.json` を手で `withdrawn`。どちらかを実機で確かめて行う）。
4. design_review（codex）が piamy の EC2 で起動しない原因を別に調べる。
5. Ready_Eng の #1046・#1047・#1048 を Ready に戻すと、新しい基準で判定し直される（r1 を取り下げてから）。
