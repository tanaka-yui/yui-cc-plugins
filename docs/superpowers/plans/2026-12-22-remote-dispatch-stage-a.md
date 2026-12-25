# 普段の dispatch を遠くのマシンへ振る（段 A） Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Step 1b でタスクごとに遠くのマシンを選べるようにし、重さ light / configured のタスクを遠くで動かして、待機・PR・後片付けまでを手元の親が受け持つ。

**Architecture:** `--auto` の mail transport を広げる。global 設定の `remote` からマシンを引き、`orca-start.ts --machine` が `transport: mail`・`origin: manual` の記録を作る。待機・停止・PR・後片付けは今の入口のまま、この記録のときだけ遠くの証拠を読む。

**Tech Stack:** TypeScript（node 22.18 以上の型除去で直接実行、実行時の npm 依存なし）、`node:test`、bash のテスト、biome、Orca / gh のスタブ。

**Spec:** `docs/superpowers/specs/2026-12-22-remote-dispatch-design.md`（実装前に必ず読む。この計画は 5 章の段 A。段 B・C は別の計画）

パスは断りが無い限り `apps/orca-team-dispatch-task/` から。

## Global Constraints

- 遠くを選ばなかった dispatch の挙動・指示文・記録は変えない。file transport の bash の期待値と、`--auto` の mail の指示文の sha256（MS16）は変えない。`--auto` の挙動・設定・状態も変えない。
- `remote` は global 設定だけに置く。project 層の `remote` は読まない。
- `maxParts` は 1〜4、省略時は 1。段 A では記録するだけで使わない。
- 遠くのタスクは `integration` を `pr`、`ask_via` を `parent` に固定する。違う値が来たら断らず、固定したことを 1 行言う。親は push しない。
- 段 A で遠くに出せる重さは light と configured だけ。ほかは理由を言って断る。
- `spec.md` と `plan.md` は要約させない。封筒の上限は 262144 bytes。
- 遠くの未 push のコミットと人の操作を「守れる」と書かない。
- `any` / `unknown` / `class` を書かない。JSON は `lib/json.ts` で絞る。型だけの import は `import type`。
- SKILL.md は英語で正本、`references/guide-ja.md` は完全な写しで同じ commit。bash block に判定を書かず、ガードの文に `'` を書かず、`${VAR:+--flag "$VAR"}` を書かない。
- bash のテストでパイプの右に `grep -q` を置かない（`grep -c >/dev/null`）。大きな JSON を `--argjson` で渡さない。
- 版は 3.35.2 → **3.36.0**（`.claude-plugin/plugin.json`・`.codex-plugin/plugin.json`・ルートの `.claude-plugin/marketplace.json`）。
- コメントとコミットメッセージは日本語。push しない。

## 計画で決めたこと（設計書が作る人に任せた点と、コードを読んで足した点）

| 点 | 決めたこと | 理由 |
|---|---|---|
| 印 | `workers.json` の `origin: 'manual'` と `machine: <表示名>` | `--auto` の mail の記録には `origin` が無いので、無い記録は今までどおり |
| setup の順 | つながるか → checkout → 確かめる端末。設計書 6.2 の順（確かめる → checkout）と逆 | 端末を作る `probeRemote` は遠くの worktree の指定が要る |
| origin の照合 | 遠くの checkout で `git remote get-url origin` を読む。`canonicalKey` は候補探しだけに使う | SSH の別名（`git@github.com.work:o/r`）では `canonicalKey` が github.com にならない |
| 確かめるスクリプト | `--auto` の `PROBE_SCRIPT` は変えず、別のスクリプトを足す | `--auto` の setup を変えないため |
| worker の数 | `orca agent list --environment <id> --json` の `state !== 'done'` の数 | 2026-12-22 に Mac 2 で読めた。別の親が起こした分も入る |
| 遠くの worktree の削除 | `worktree rm --environment <env> --worktree path:<path> --delete-branch --json`。`--force` は付けない | `--force` なしなら未コミットの変更を Orca が断る（CLI の help）。手動の片付けは `--force` を足さない約束（[C4]）。`--delete-branch` は取り込み済みと Orca が証明した branch だけを消す |
| レビューの記録 | 待機が `review-verdict` を転送できたら、手動の記録に限り、指摘を `review/` に、配送を `sent.json` に書く | 書かないと `review-state.ts` が、レビュー済みの成果を毎回 `unreviewed` と言う |
| 切断 | 手動の遠くの役は、`worker-show` が読めず、マシンにつながらないとき 1 行言って待ち続ける | 今の待機は exit 4 で止まり、ほかのタスクも巻き込む |
| PR の前の fetch | `orca-pr.ts` が自分でする | SKILL.md の block に判定を書けない |
| 振り先の問い | 重さの問いより前に、単独の `AskUserQuestion` で 1 問 | 遠くに出せる重さが振り先で変わり、今の呼び出しは 4 問を使い切っている |

## Review Focus

1. 親のブランチが origin より遅れている・分かれている（未 push だけでなく）: 何も作らずに断り、両方の SHA を言う（Task 4）。
2. 待機中・片付け中に遠くのマシンが切れる: 待機は続き、片付けはそのタスクだけ止まる（Task 5・6）。
3. dispatch のあとでマシンを設定から消した・名前を変えた: 実装段と片付けは記録で最後まで進む（Task 4）。
4. origin が SSH の別名、または `owner/repo` の大文字小文字が違う: 同じリポジトリとして引ける（Task 1・8）。
5. 計画役の `plan.md` が封筒に入らない: 縮めずに失敗として報告する（Task 3）。

## ファイルの対応

| ファイル | 役目 | Task |
|---|---|---|
| `lib/remote-config.ts`（新） | `remote` の形の検査・読み書き・リポジトリの照合 | 1 |
| `lib/remote-evidence.ts`（新） | 遠くの worker の停止と worktree の保存の証拠（`--auto` と手動の共有） | 2 |
| `lib/mail-spec.ts`・`lib/mail-artifacts.ts` | 手動の指示文と、手動で許す封筒のファイル | 3 |
| `bin/orca-start.ts` | `--machine` | 4 |
| `bin/orca-wait.ts`・`bin/orca-stop.ts`・`bin/orca-send.ts` | 手動の mail の受理・レビューの記録・切断・停止 | 3・5 |
| `bin/orca-pr.ts`・`bin/orca-cleanup.ts` | fetch と遠くの後片付け | 6 |
| `bin/orca-state.ts`・`lib/remote-status.ts`（新）・`lib/terminals.ts` | マシンの状態、表のマシン名 | 7 |
| `lib/remote-setup.ts`（新）・`bin/orca-remote.ts`（新）・`lib/settings-setup.ts` | setup の 2 つの入口 | 8 |
| SKILL.md・guide-ja.md・README.md・CLAUDE.md・版 | 文書 | 9 |

---

### Task 1: `remote` 設定

**Files:**
- Create: `lib/remote-config.ts`、`test/unit/remote-config.test.ts`
- Modify: `lib/setup-host.ts`（`checkoutProblem` の origin の読み取りを関数に出す。文言と結果は変えない）

**Interfaces（Produces）:**

```ts
export type MachineRepo = { selector: string; checkout: string; verified: boolean }
export type Machine = {
  environment: string; name: string; orcaBin: string; pluginVersion: string
  agents: string[]; maxParts: number; repos: Record<string, MachineRepo>
}
export type RemoteConfig = { enabled: boolean; machines: Machine[] }
export const parseRemote: (value: Json | undefined) => RemoteConfig | { error: string }
export const readRemote: () => RemoteConfig | { error: string }
export const writeRemote: (remote: RemoteConfig) => string        // '' = 書けた。それ以外は理由
export const machineRepo: (machine: Machine, repo: string) => MachineRepo | null  // 大文字小文字を無視
// lib/setup-host.ts
export const repoOfUrl: (url: string) => string | null            // 'owner/repo'。読めなければ null
export const originRepo: (checkout: string) => string | null
```

- [ ] **Step 1: 失敗するテストを書く**（`ORCA_DISPATCH_CONFIG_HOME` を一時ディレクトリにする）

```ts
test('RMC1 a missing remote is off, and maxParts defaults to 1', () => {
  assert.deepEqual(parseRemote(undefined), { enabled: false, machines: [] })
  const { maxParts, ...rest } = machine()
  assert.equal(ok(parseRemote({ enabled: true, machines: [rest] })).machines[0]?.maxParts, 1)
})
test('RMC2 rejects a broken shape instead of dropping the machine', () => {
  for (const bad of [
    'x', { enabled: 'yes', machines: [] }, { enabled: true, machines: {} },
    { enabled: true, machines: [machine({ maxParts: 5 })] }, { enabled: true, machines: [machine({ maxParts: 0 })] },
    { enabled: true, machines: [machine(), machine()] },               // environment の重複
    { enabled: true, machines: [machine({ orcaBin: '' })] },
    { enabled: true, machines: [machine({ agents: 'codex' })] },
    { enabled: true, machines: [machine({ repos: { 'o/r': { selector: 'path:/x', checkout: '/x', verified: true } } })] },
  ]) assert.ok('error' in parseRemote(bad), JSON.stringify(bad))
})
test('RMC3 writeRemote keeps every other key and refuses an unreadable file', () => {
  writeFileSync(globalConfigFile(), JSON.stringify({ review_mode: 'on', custom: { a: 1 } }))
  assert.equal(writeRemote({ enabled: true, machines: [] }), '')
  assert.deepEqual(readJson(globalConfigFile()), { review_mode: 'on', custom: { a: 1 }, remote: { enabled: true, machines: [] } })
  writeFileSync(globalConfigFile(), '{broken')
  assert.notEqual(writeRemote({ enabled: true, machines: [] }), '')
  assert.equal(readFileSync(globalConfigFile(), 'utf8'), '{broken')
})
test('RMC4 finds the repository through ssh aliases and case differences', () => {
  for (const url of ['git@github.com:Tanaka-Yui/App.git', 'git@github.com.work:Tanaka-Yui/App.git',
    'https://github.com/Tanaka-Yui/App', 'ssh://git@github.com/Tanaka-Yui/App.git/'])
    assert.equal(repoOfUrl(url), 'Tanaka-Yui/App')
  assert.equal(repoOfUrl(''), null)
  assert.ok(machineRepo(machine({ repos: { 'tanaka-yui/app': repoEntry } }), 'Tanaka-Yui/App'))
})
```

- [ ] **Step 2: 失敗を確かめる** — `node --test 'test/unit/remote-config.test.ts'` → FAIL（module not found）
- [ ] **Step 3: 実装する。**selector は `id:` で始まる値だけを通す。`maxParts` の上限は `lib/parts.ts` の `MAX_RUNNING_PARTS` を読む。`pluginVersion` は空文字を許す（入っていないマシン）。壊れた global ファイルは `readRemote` でも `{ error }`。
- [ ] **Step 4: 通ることを確かめる** — 同じコマンドと `node --test 'test/unit/setup-host.test.ts'` → PASS
- [ ] **Step 5: Commit** — `feat(orca-team-dispatch-task): 遠くのマシンの設定を読み書きする部品を足す`

---

### Task 2: 遠くの証拠を 1 か所に出す

**Files:**
- Create: `lib/remote-evidence.ts`、`test/unit/remote-evidence.test.ts`
- Modify: `lib/auto-cleanup.ts`（`confirmStopped` の `remoteExited`、`autoCleanup` の `saved`）、`lib/dispatch.ts`

**Interfaces（Produces）:**

```ts
export type OrcaCall = (args: string[]) => OrcaResult
// worker-show --dispatch <id> --environment <env> の projection.liveness.verdict を読む。
// 'exited' = 停止 / ほかの文字列 = running / 返事が ok でない・verdict が無い = unreadable
export const remoteWorker: (dispatch: string, environment: string, orca: OrcaCall) => 'exited' | 'running' | 'unreadable'
export const remoteSaved: (w: {
  checkout: string; head: string; branch: string; bases: Array<string | null>
  integration: boolean; merged: boolean; acceptedHead: string
}) => boolean
// lib/dispatch.ts: transport が mail で origin が manual
export const manualMail: (workers: Json | null) => boolean
```

- [ ] **Step 1: 失敗するテストを書く**

```ts
test('REV1 only an explicit exited verdict proves that a remote worker ended', () => {
  const answer = (json: Json, rc = 0) => () => ({ rc, json, stdout: '', stderr: '' })
  const verdict = (v: string) => ({ ok: true, result: { projection: { liveness: { verdict: v } } } })
  assert.equal(remoteWorker('ctx', 'env', answer(verdict('exited'))), 'exited')
  assert.equal(remoteWorker('ctx', 'env', answer(verdict('live'))), 'running')
  assert.equal(remoteWorker('ctx', 'env', answer({ ok: true, result: {} })), 'unreadable')
  assert.equal(remoteWorker('ctx', 'env', answer(verdict('exited'), 1)), 'unreadable')
})
test('REV2 a remote head is saved only by an origin ancestor or the merged accepted head', () => {
  // 一時 bare origin。base = main、work = main + 1 コミット（push 済み）、lost = push していないコミット
  assert.equal(remoteSaved({ ...w, head: work, branch: 'work' }), true)
  assert.equal(remoteSaved({ ...w, head: lost, branch: 'gone' }), false)
  assert.equal(remoteSaved({ ...w, head: lost, branch: 'gone', integration: true, merged: true, acceptedHead: lost }), true)
  assert.equal(remoteSaved({ ...w, head: lost, branch: 'gone', integration: false, merged: true, acceptedHead: lost }), false)
  assert.equal(remoteSaved({ ...w, head: '', branch: 'work', integration: true, acceptedHead: work }), true)
  assert.equal(remoteSaved({ ...w, head: '', branch: 'work', integration: false, acceptedHead: work }), false)
})
test('REV3 only an origin of manual marks a hand-started mail task', () => {
  assert.equal(manualMail({ transport: 'mail', origin: 'manual' }), true)
  for (const other of [{ transport: 'mail' }, { origin: 'manual' }, null]) assert.equal(manualMail(other), false)
})
```

- [ ] **Step 2: 失敗を確かめる** — `node --test 'test/unit/remote-evidence.test.ts'` → FAIL
- [ ] **Step 3: 移す。**`auto-cleanup.ts` は、行に projection があればそれを読む今の順を残し、無いときだけ `remoteWorker(...) === 'exited'` を使う。`bases` には `[base, previous]` を渡す。挙動は変えない。
- [ ] **Step 4: 通ることを確かめる** — 上のテストと `node --test 'test/unit/auto-*.test.ts'` → PASS（AU88〜93・AU124 の期待値を変えていないこと）
- [ ] **Step 5: Commit** — `refactor(orca-team-dispatch-task): 遠くの worker と worktree の証拠を共有の部品へ出す`

---

### Task 3: 手動の指示文と封筒

**Files:**
- Modify: `lib/mail-spec.ts`、`lib/mail-artifacts.ts`、`bin/orca-wait.ts`（`verifyRole` ~538、`mailOffer` ~944 と失敗の封筒 ~1511 の `materialize`）
- Test: `test/unit/mail-spec.test.ts`、`test/unit/mail-artifacts.test.ts`、`test/test-wait.sh`

**Interfaces:**
- Consumes: `manualMail`（Task 2）
- Produces: `MailSpecInput` に `manual?: boolean`（省略 = `--auto`）。`allowedTarget(role, name, integration, planOnly, manual = false)`、`materialize(statusDir, role, envelope, integration, planOnly, manual = false)`

手動の指示文が `--auto` と違うのは次の 5 点だけ:

| 箇所 | 手動 |
|---|---|
| 書き出すファイル | `auto-result.json` と `plan-result.json` を求めない（`NEEDS_REVIEW_RULE` も出さない） |
| 未解消・不採用の指摘の置き場所 | result.md だけ |
| 封筒が大きいとき | 下の文 |
| 人への質問 | `Do not ask a person questions. When something is unclear, choose, and record the choice and its reason in result.md.` |
| 失敗の報告 | 理由は result.md だけ（`envFailure` を言わない） |

封筒の文（手動。`planning` でない役では 2 文目以降を出さない）:

```text
Keep the envelope at most 262144 UTF-8 bytes; shorten result.md if needed. Never shorten or
summarize plan.md: another worker builds from it word for word. If the envelope with the whole
plan.md is over the limit, or the send fails with Argument list too long, do not send
merge_ready. Report the failure as step 7 describes, with the size of plan.md as the reason,
and leave plan.md out of that envelope.
```

- [ ] **Step 1: 失敗するテストを書く**

```ts
test('MS18 manual instructions carry nothing that only --auto reads', () => {
  for (const overrides of ROLE_CASES) {   // MS16 と同じ 5 通り
    const text = renderMailSpec(input({ ...overrides, manual: true }))
    for (const word of ['auto-result.json', 'plan-result.json', 'needsReview', 'envFailure'])
      assert.equal(text.includes(word), false, `${overrides.role} ${word}`)
    assert.ok(text.includes('record the choice and its reason in result.md'))
    assert.ok(text.includes(`--thread-id ${MAIL_STATUS_THREAD}`))
  }
})
test('MS19 a manual planner never shortens plan.md', () => {
  const plan = renderMailSpec(input({ planOnly: true, integration: false, manual: true }))
  assert.ok(plan.includes('Never shorten or\nsummarize plan.md'))
  assert.equal(plan.includes('summarize long'), false)
  assert.equal(renderMailSpec(input({ manual: true })).includes('summarize plan.md'), false)
})
test('MA10 a manual task takes plan.md but not the files that only --auto reads', () => {
  assert.equal(allowedTarget('design', 'plan.md', false, true, true), 'plan.md')
  assert.equal(allowedTarget('design', 'plan-result.json', false, true, true), null)
  assert.equal(allowedTarget('design', 'auto-result.json', true, false, true), null)
  assert.equal(allowedTarget('design', 'auto-result.json', true, false), 'auto-result.json')
})
```

`test/test-wait.sh` に WT211: `mail_setup` の記録を `integration_role="exec"`・計画役 design にし、封筒は `result.md` と `plan.md` だけ。`origin="manual"` なら `completion.json` の phase が `accepted`。`origin` を消した同じ封筒は `completion-remediation:` で返り、理由に `plan-result.json is missing or invalid` がある。

- [ ] **Step 2: 失敗を確かめる** — `node --test 'test/unit/mail-*.test.ts'; bash test/test-wait.sh` → MS18・MS19・MA10・WT211 が FAIL
- [ ] **Step 3: 実装する。**`orca-wait.ts` の 3 か所は `manualMail(workers)` を渡す。
- [ ] **Step 4: 通ることを確かめる** — 同じコマンド → PASS。MS16 の hash を書き換えていないこと
- [ ] **Step 5: Commit** — `feat(orca-team-dispatch-task): 手で振った遠くのタスクの指示文と封筒を足す`

---

### Task 4: `orca-start.ts --machine`

**Files:**
- Modify: `bin/orca-start.ts`（旗の読み取りと検査 ~1880–1970、親のブランチの確認のあと、設定を解いたあと、最初の workers.json ~2255–2300、`launchMailRole` の `renderMailSpec` ~813）
- Test: `test/test-start.sh`

**Interfaces:**
- Consumes: `readRemote`・`machineRepo`・`originRepo`（Task 1）、`remoteHead(repoRoot, branch)`、`manualMail`、`MailSpecInput.manual`
- Produces: `orca-start.ts --machine <environment id>`。`workers.json` に `transport: "mail"`・`origin: "manual"`・`machine: <name>`・`environment`・`host_repo: <selector>`・`base_branch: "origin/<親のブランチ>"`・`worker_orca`・`machine_checkout: <遠くの checkout>`・`integration: "pr"`・`ask_via: "parent"`・`cleanup: <設定の値>`・重さの 4 欄

使用法の誤り（exit 2。何も作らない）:

- `--machine` が `--transport` とその旗・`--unattended`・`--part-of`・`--phase exec`・`--resume` と一緒
- `--weight` が無い、または discuss / design-only / divide: `--weight <w> cannot run on another machine yet; use light or configured, or start it on this machine`
- `--design-mode brainstorm` を明示

実行できない（exit 1。Run も status dir も作る前）:

- `remote` が壊れている・`enabled` が false・マシンが無い・このリポジトリが無いか `verified` でない（最後の 2 つは `orca-remote.ts` の呼び方を言う）
- 起こす役の agent が `agents` に無い（役と agent とマシン名を言う）
- `git rev-parse HEAD` と `remoteHead(repoRoot, 親のブランチ)` が違う（両方の SHA と「push してから」を言う。push しない）

設定の `design_mode` が brainstorm なら `plan` に落として 1 行言う（重さ configured の既定は今も `plan`）。

- [ ] **Step 1: 失敗するテストを `test/test-start.sh` に書く。**`remote_fixture` は、一時 bare origin へ push 済みの `$R` と、`env-1`（name `Mac 2`・agents claude と codex・このリポジトリ verified）を持つ global 設定、`mail_fixture` を用意する。親のリポジトリの origin は `git config url.<bare>.insteadOf` で `git@github.com:o/r.git` に見せる。

| id | 入力 | 期待 |
|---|---|---|
| ST193 | `--machine env-1 --weight configured --integration merge --ask-via terminal` | rc 0。記録が Produces の形。stderr に `pr` と `parent` に固定した行。`worker-start … --on env-1 --worktree new-top-level --repo id:R … --base-branch origin/main`。`worktree create` は 0 回 |
| ST194 | `--weight light`（`roles.light` = codex / gpt-6.2-sol / high） | 起きる役は design 1 つで codex。指示文に `auto-result.json` が無い |
| ST195 | 重さ discuss / design-only / divide、重さなし、`--design-mode brainstorm`、`--transport mail` 併用 | rc 2、`.dispatch/s` が無い、`run-create` が 0 回 |
| ST196 | 手元が origin より 1 つ先 / 1 つ遅れ / 分かれている / origin に無い | rc 1、両方の SHA（無ければ `not on origin`）、`run-create` 0 回、`git push` をしていない（origin の SHA が不変） |
| ST197 | agents が claude だけで実装役が codex | rc 1、`exec`・`codex`・`Mac 2` を含む行、`run-create` 0 回 |
| ST198 | `review_mode=on`・`phase_b=on` で起動 → 設定から `env-1` を消す → 計画役を done にし plan.md を置く → `--phase exec` | rc 0。`exec_review` と `exec` が `--on env-1`。指示文に plan.md の全文 |
| ST199 | `remote` が壊れている / off / 未登録 / verified false | rc 1 と理由。`--machine` なしの同じ起動は rc 0 |
| ST200 | 設定 `cleanup=pr_merged` で `--machine` / `--auto` の形の `mail_start` | 前者は `pr_merged`、後者は `end` で `origin` の欄なし |

| ST201 | codex の役の `worker-start` が ready にならず、`worker-show` が `agent-trust-workspace` | rc 1。`Mac 2` の `~/.codex/config.toml` に `[projects."<machine_checkout>"]` と `trust_level = "trusted"` を足すよう言う |

mail の起動には今、フォルダの信頼の案内が無い（`lib/trust.ts` の `trustHint` は手元の worktree から path を引く）。手動の記録のときだけ `trustBlocked` を読み、path は `machine_checkout` から出す。

- [ ] **Step 2: 失敗を確かめる** — `bash test/test-start.sh` → ST193〜201 が FAIL
- [ ] **Step 3: 実装する。**`--machine` を検査のあとで今の `mailFlags` と同じ値に置き換え、起動の経路は `launchMailRole` をそのまま使う。
- [ ] **Step 4: 通ることを確かめる** — 同じコマンド → PASS（ST130〜146 の期待値を変えていないこと）
- [ ] **Step 5: Commit** — `feat(orca-team-dispatch-task): --machine で遠くのマシンに light と configured を起こす`

---

### Task 5: 待機・停止・送信

**Files:**
- Modify: `bin/orca-wait.ts`（`relayReview` ~1003、`healthy` ~1857、停滞の行）、`bin/orca-stop.ts`（`stopWorker`）、`bin/orca-send.ts:90`
- Test: `test/test-wait.sh`、`test/test-stop.sh`、`test/test-send.sh`

**Interfaces:**
- Consumes: `manualMail`、`remoteWorker`（Task 2）、`hostReachable(id)`（`lib/setup-host.ts`）
- Produces: 手動の記録で `sent.json` に `{ to, subject, message_id, at, from }`、`review/<plan|code>-round-<n>-findings.md`

- [ ] **Step 1: 失敗するテストを書く**

| id | 状況 | 期待 |
|---|---|---|
| WT212 | 手動の記録で `review-verdict: plan round 1`（本文に `VERDICT: approved`）を生きた design へ転送 | `sent.json` に 1 件、findings に本文。`review-state.ts --role design` が `reviewed`。同じ batch の読み直しで増えない |
| WT213 | 同じ転送で `origin` なし（`--auto`） | `sent.json` も findings も作らない |
| WT214 | 転送の send が失敗 | どちらも書かず batch を残す |
| WT215 | 手動の遠くの役の `worker-show` が rc 1、`status --environment` が届かない | exit 4 にならず待ち続け（`--max-waits 2` で 3）、`Mac 2 is not reachable` は 1 回だけ。つながり直した次の切断ではもう 1 回言う |
| WT216 | 同じ `worker-show` の失敗で、マシンにはつながる / 手元の役 | 今までどおり exit 4 |
| WT217 | 切れたまま停滞の時間を超える | exit 8。`stalled_role` の行にマシン名と「つながらない」 |
| SP29 | 遠くの役を止める。`worker-list` の行に `releaseState` が無く、`worker-show --environment` が `exited` | rc 0、`stopped design` |
| SP30 | 同じで verdict が `live` / 読めない | rc 1、止まったと言わない |
| SN21 | send の返事が `result.relay.messageId` だけ | rc 0、`sent.json` に記録。どちらの id も無ければ今までどおり 1 |

- [ ] **Step 2: 失敗を確かめる** — `bash test/test-wait.sh; bash test/test-stop.sh; bash test/test-send.sh` → 上の id が FAIL
- [ ] **Step 3: 実装する。**`relayReview` の書き出しは転送が成功したあと、`relayed.json` の前。件名は `^review-verdict: (plan|code) round ([1-9][0-9]?)$` に合うときだけ。切断の判定は `worker-show` が読めないときだけ `hostReachable` を呼ぶ（普段の周回で呼び出しを増やさない）。
- [ ] **Step 4: 通ることを確かめる** — 同じコマンド → PASS
- [ ] **Step 5: Commit** — `feat(orca-team-dispatch-task): 遠くのタスクのレビューの記録・切断・停止を扱う`

---

### Task 6: PR と後片付け

**Files:**
- Modify: `bin/orca-pr.ts`（branch の存在を確かめる前）、`bin/orca-cleanup.ts`（`WorktreeOffer`・`worktreeArgv`・`planRole`・`planTask`・`readOffers`・`readPlan`・`release`・`removeWorktree`・`autoCommand`・`sweepCommand`）
- Test: `test/test-pr.sh`、`test/test-cleanup.sh`

**Interfaces:**
- Consumes: `manualMail`・`remoteWorker`・`remoteSaved`（Task 2）、`fetchBranch(repoRoot, branch)`
- Produces: `WorktreeOffer` に `environment?: string`・`path?: string`。argv は遠くなら `['worktree','rm','--environment',env,'--worktree','path:'+path,'--delete-branch','--json']`

遠くの役（役の記録に `environment`）の判定。手元の役の経路は 1 行も通り道を変えない:

- [C1] 親の `worker-list` の行が `HELD_STATES` なら今までどおり止まる。**行が無い・`releaseState` を持たないことでは止めず、`remoteWorker` に進む**（`--include-remote` の無い一覧は手元の行だけで、遠くの役は載らないことがある。手元の役の「行が無ければ UNREADABLE で止まる」を写さない）。[C7] は今のまま（載ったときも、自分の遠くの行は記録に在る）。
- 端末: `remoteWorker` が `exited` → 閉じ済み。`running` → `worker-release` を提示。`unreadable` → そのタスクだけ止まり、マシン名を言う。
- worktree を提示する条件（全部）: 今の「保存済み」（`prSavedReasons`）、`worktree_created_by_this_run`、`terminal list --environment <env> --worktree path:<path>` の全端末が記録のもの、`worktree list --environment <env> --limit 1000` に path があり（`truncated` なら読めないと同じ）、`remoteSaved` が真。`bases` は `integration_branch`、`acceptedHead` は役の `completion.json` の `head`、`merged` は sweep が渡した PR の head が受理した head と同じとき。
- 一覧に worktree が無い → `already gone` として残りに数えず、記録の片付けを妨げない。
- 「端末が残っているか」の数え方（`planTask` の `saved` の段）は、遠くの役では上の判定を使う。`releaseState` を読まない。
- `run`: `release` のあとは `remoteWorker` で読み直す。`removeWorktree` は消す直前に一覧と `remoteSaved` をもう一度確かめる。
- `readPlan`: `environment` と `path` が役の記録と違う計画、`--force` を足した argv は計画ごと拒む。
- `auto` と `sweep` は mail を一律に外すのをやめ、`transport` が mail で `manualMail` が偽のものだけ外す。
- 実装役の worktree を消したあと、`the branch <b> may remain in the checkout on <machine>; Orca keeps a branch it cannot prove merged` を 1 行出す。

- [ ] **Step 1: 失敗するテストを書く。**`test-cleanup.sh` に `remotetask <slug> [cleanup]`（`prtask` に `transport`・`origin`・`machine`・`environment: env-1` を足し、worktree の path を手元に無いパスにする）と、`worker-show`・`worktree list`・`terminal list` の `--environment` 付きの応答を足す。

| id | 状況 | 期待 |
|---|---|---|
| PR21 | 手動の遠くのタスク。branch は origin だけにある | fetch してから PR を作る。base は `integration_branch` |
| PR22 | origin にも無い | rc 1、`could not fetch`、`gh pr create` 0 回 |
| CL76 | `auto`、`cleanup=pr_created`、停止と保存の証拠あり。親の `worker-list` に遠くの行が**無い**場合と、`releaseState` の無い行がある場合の 2 通り。global 設定に `remote` は置かない | release → 上の argv の rm → 記録の削除。argv に `--force` が無い。`git -C <遠くの path>` を打たない |
| CL77 | 一覧の HEAD が origin のどこにも無い | worktree も記録も残し、理由を言う |
| CL78 | `worker-show --environment` が読めない | そのタスクだけ止まる。同じ Run の手元のタスクは片付く |
| CL79 | 記録に無い端末が遠くの worktree にある / 一覧が読めない | worktree を提示しない |
| CL80 | `sweep`、PR は squash merge 済みで head branch は origin から消えた | 受理した head と PR の head と一覧の HEAD が同じなら片付ける。1 つでも違えば残す |
| CL81 | plan のあとに HEAD が未保存のものへ動く | `run` が rm を打たず、失敗として記録を残す |
| CL82 | 計画の argv に `--force` を足す / `environment` を書き換える | 計画ごと拒む |
| CL83 | `origin` の無い mail の記録に `auto` と `sweep` | 今までどおり何もしない |
| CL84 | rm を Orca が断る（未コミットの変更） | rc 1、worktree と記録が残る |

- [ ] **Step 2: 失敗を確かめる** — `bash test/test-pr.sh; bash test/test-cleanup.sh` → 上の id が FAIL
- [ ] **Step 3: 実装する。**`planRole` の分岐は先頭で `planRemoteRole(role, record, listed, sink, rules)` に渡す形にし、手元の本文に条件を混ぜない。
- [ ] **Step 4: 通ることを確かめる** — 同じコマンド → PASS（CL1〜75 の期待値を変えていないこと）
- [ ] **Step 5: Commit** — `feat(orca-team-dispatch-task): 遠くのタスクの PR と後片付けを扱う`

---

### Task 7: マシンの状態と表

**Files:**
- Create: `lib/remote-status.ts`、`test/unit/remote-status.test.ts`
- Modify: `bin/orca-state.ts`（`machines`）、`lib/terminals.ts`
- Test: `test/test-state.sh`、`test/unit/terminals.test.ts`

**Interfaces:**
- Consumes: Task 1 の全部、`hostReachable`、`hostAvailableMemoryMb`（`lib/auto-hosts.ts`）、`remoteHead`、`config-resolve.ts` の出力（`roles` は起こす役だけ、`light` は未設定なら null）
- Produces: `orca-state.ts machines [--repo-root <dir>]`。読むだけで、常に exit 0（使用法の誤りだけ 2）

```text
remote=on
repo=tanaka-yui/yui-cc-plugins
pushed=no local=<sha> origin=<sha|none>
machine=<environment> reachable=yes repo=ready workers=2 free_memory_mb=19005 light=ok configured=missing:codex speed=light,exec name=Mac 2
```

`remote=off` と `remote=broken reason=<文>` のときはその 1 行だけで、Orca も git も呼ばない。`repo` は `ready` / `unverified` / `missing`。`light` は `unset` もある。`speed` は `service_tier` を持つ組の名前で、無ければ `-`。読めない数は `-`。`name` は空白を含むので最後に置く。つながらないマシンでは数を読みに行かない。

表は、`workers.json` に `machine` があるときだけ役の欄を `design（Mac 2）` にする。無ければ今の出力のまま。

- [ ] **Step 1: 失敗するテストを書く** — OS22（off なら 1 行だけで `calls.log` が空）、OS23（上の形。agent 5 つのうち `done` が 3 つなら `workers=2`）、OS24（broken でも rc 0）、OS25（つながらないマシンは `reachable=no workers=- free_memory_mb=-` で、ほかのマシンの行は出る）、OS26（手元が 1 つ遅れなら `pushed=no` と両方の SHA）、`terminals.test.ts` に `machine` ありの行と、無い記録の表が前と同じ文字列であること。
- [ ] **Step 2: 失敗を確かめる** — `bash test/test-state.sh; node --test 'test/unit/terminals.test.ts' 'test/unit/remote-status.test.ts'` → FAIL
- [ ] **Step 3: 実装する。**行を作る純粋な関数 `machineLine(input): string` を `lib/remote-status.ts` に置き、単体テストで欄の順を固定する。
- [ ] **Step 4: 通ることを確かめる** — 同じコマンド → PASS
- [ ] **Step 5: Commit** — `feat(orca-team-dispatch-task): 遠くのマシンの状態を印字する`

---

### Task 8: setup の 2 つの入口

**Files:**
- Create: `lib/remote-setup.ts`、`bin/orca-remote.ts`、`test/unit/remote-setup.test.ts`
- Modify: `lib/setup-host.ts`（`probeRemote` の端末の作成・読み取り・close を、スクリプトを受ける `runProbe` に出す）、`lib/settings-setup.ts`（`[n/4]` を `[n/5]` にし、最後に `[5/5] 遠くのマシン` を足す）、`Makefile` の `setup` の説明
- Test: `test/unit/orca-setup.test.ts`

**Interfaces:**
- Consumes: Task 1、`listHostChoices`・`hostReachable`・`listRemoteRepos`・`addRepo`
- Produces:

```ts
export type RemoteTools = { orcaBin: string | null; node: string | null; agents: string[]; pluginVersion: string; origin: string | null }
export const probeTools: (environment: string, checkout: string) => RemoteTools | null
export const candidates: (environment: string, repo: string) => Array<{ selector: string; checkout: string }> | null
export const saveMachine: (input: { environment: string; repo: string; checkout: string; maxParts: number })
  => { ok: boolean; lines: string[] }
```

```text
orca-remote.ts list                                  enabled=yes|no と、マシンごとに environment= configured=yes|no name=
orca-remote.ts probe --environment <id>              reachable= と、候補ごとに checkout= selector=。書かない・端末も作らない
orca-remote.ts save --environment <id> --checkout <絶対パス> --max-parts <1-4>
orca-remote.ts remove --environment <id>
orca-remote.ts enable | disable
```

どれも `--repo-root <dir>` を受け、省くと今の git の一番上。使用法の誤りは 2、できなければ 1。

`saveMachine` の順: つながるか → `listRemoteRepos` に checkout が無ければ `addRepo` → `probeTools` → 検査 → `writeRemote`。登録は Orca に消すコマンドが無いので、登録した事実を必ず 1 行言う。

| 確かめた結果 | 扱い |
|---|---|
| 端末から読めない・orca が無い | 書かずに 1 |
| `repoOfUrl(origin)` がこのリポジトリと違う | 書かずに 1、両方の名前を言う |
| origin を読めない | `verified: false` で書き、振り先に出ないと言う |
| node が 22.18 未満・プラグインが無い・親と版が違う | 書いて、注意を 1 行ずつ |
| claude も codex も無い | 書いて、このマシンにはどのタスクも出ないと言う |

確かめるスクリプトはプラグインの版を、`$CLAUDE_CONFIG_DIR/plugins/installed_plugins.json`、無ければ `~/.claude/plugins/installed_plugins.json` の user scope の `orca-team-dispatch-task@yui-cc-plugins` から読む。agent は `command -v` をログインシェルで引く。目印は `--auto` の probe と別の文字列にする。

- [ ] **Step 1: 失敗するテストを書く** — RMS1（save が `verified: true`・`agents`・`maxParts` を書き、`enabled` と他のマシンと他のリポジトリを変えない）、RMS2（SSH の別名の origin で verified）、RMS3（origin 違いは 1 で、ファイルの bytes が不変）、RMS4（origin が読めなければ `verified: false`）、RMS5（端末は成功・失敗・時間切れのどれでも close する）、RMS6（`--max-parts 5` と相対パスの checkout は 2）、RMS7（同じマシンの 2 回目の save はそのリポジトリの行だけを置き換える）、RMS8（`probe` は `terminal create`・`repo add` を呼ばない）、SE7（`make setup` の 5 段目でマシンとリポジトリを番号で選び、書いた内容が save と同じ）、SE8（ペアリングしたマシンが無い・一覧が読めないときは 1 行言い、問いを足さずに終わる）。
- [ ] **Step 2: 失敗を確かめる** — `node --test 'test/unit/remote-setup.test.ts' 'test/unit/orca-setup.test.ts'` → FAIL
- [ ] **Step 3: 実装する。**5 段目は先にマシンの一覧を読み、選べるマシンが無ければ 1 行言って何も尋ねずに終わる（先に尋ねると、答えが 4 段目で尽きる SE1〜6 が exit 2 になる）。問いの順: 使うか → マシンの番号（Enter で終わる）→ このマシンの Orca に登録されたリポジトリの番号 → checkout（候補が 1 つなら既定）→ `孫タスクの上限（1〜4。孫 1 つが最大 4 つの worker を起こします。divide に対応する版から使います）` → 「数秒〜30 秒かかります」と言って save。`PROBE_SCRIPT` は変えない。
- [ ] **Step 4: 通ることを確かめる** — 同じコマンドと `node --test 'test/unit/setup-*.test.ts'` → PASS（SE1〜6 の答えの並びを変えていないこと）
- [ ] **Step 5: Commit** — `feat(orca-team-dispatch-task): 遠くのマシンを make setup と orca-remote.ts で設定する`

---

### Task 9: 文書と版

**Files:**
- Modify: `skills/orca-team-dispatch-task/SKILL.md`、`skills/orca-team-dispatch-task/references/guide-ja.md`、`README.md`、`CLAUDE.md`、版の 3 ファイル、`test/test-docs.sh`

SKILL.md に書くこと（英語。guide-ja.md は同じ見出しと内容）:

- **Configuration**: `remote` は global だけ。S1 で `orca-remote.ts list` を見せる。S2 のあとに「遠くのマシンも設定するか」を尋ね、list → probe → 尋ねる → save の順で 1 行ずつ呼ぶ節。
- **Step 1b**: 重さの前に `orca-state.ts machines`。`remote=off` なら何も尋ねず今の手順。`broken` は理由を 1 行言って今の手順。`ready` のマシンがあれば、割り当て案を 1 問で出す（選択肢は案どおり / 全部このマシン、変更は自由入力）。`missing` と `unverified` は 1 行と設定の呼び方。`pushed=no` なら遠くを出さず「push してから」と両方の SHA。`light=missing:…` / `configured=missing:…` のマシンはその重さのタスクに出さず理由を言う。`speed` に当たる組は「速度はそのマシンの Codex の設定に従う」と言う。遠くのタスクの重さは Light と As configured だけ。取り込み方と質問先は手元のタスクだけに効き、全部が遠くなら尋ねない。
- **Step 2**: 遠くのタスク用の別の block。`: "${MACHINE:?…}"` のガードと `--machine "$MACHINE" --weight "$WEIGHT"`。`--integration` と `--ask-via` は渡さない。
- **Step 3 / 3.5 / 4**: 切断は知らせるだけで待機は続くこと。遠くの役は `orca-recover.ts` が触らないので、止めて別の slug で起こし直すこと。Step 3.5 は同じコマンドで同じマシンに起きること。Step 4 は `orca-pr.ts` が fetch すること。進捗の報告にマシン名を出すこと。
- **Step 5 / 6**: 遠くの証拠、`--force` を付けないこと、遠くの未 push のコミットと人の操作は親から見えないこと、残る branch はそのマシンで消すこと。
- **Known limitations / State on disk**: 遠くは light と configured だけ・PR だけ・回復なし、`origin` と `machine` の欄。

CLAUDE.md には「遠くへの普段の dispatch（3.36.0）」の節を足し、`origin: manual` の意味、「計画で決めたこと」の表の理由、回帰の id を書く。README は能力と制限と setup の要約だけ。

- [ ] **Step 1: 失敗するテストを書く** — SK54（両文書の Step 1b に `orca-state.ts" machines`・`remote=off`・`pushed=no`、Step 2 に `MACHINE:?` と `--machine "$MACHINE"`）、SK55（両文書に `orca-remote.ts" list|probe|save` があり、どの bash block にも `--force` の付いた遠くの rm が無い）、SK56（README と両文書が、遠くは light / configured と PR だけと言う）。SK26・SK27 の例外は増やさない。
- [ ] **Step 2: 失敗を確かめる** — `bash test/test-docs.sh` → SK54〜56 が FAIL
- [ ] **Step 3: 文書を書き、版を 3.36.0 にする**
- [ ] **Step 4: 全部を通す** — `make test`、`pnpm --filter @tanaka-yui/orca-team-dispatch-task check`、`node ../../scripts/check-doc-lang.mjs`、`node ../../scripts/check-shared-contracts.mjs` → すべて PASS、FAIL 行 0
- [ ] **Step 5: Commit** — `docs(orca-team-dispatch-task): 遠くのマシンへの dispatch を案内し 3.36.0 にする`

---

### Task 10: 実機の確認（このMac = 親、Mac 2 = 遠く）

始める前にユーザーに了承を取る（Mac 2 に worktree を作り、使い捨てのリポジトリに PR を作る）。使い捨ての `orca-auto-e2e` を使い、始めに両方のマシンの worktree と端末の数を控える。

- [ ] **Step 1:** `orca-remote.ts save` を Mac 2 に走らせる。期待: `verified: true`、版と agent が実際と一致、端末が増えていない
- [ ] **Step 2:** light を 1 件。期待: 待機が 0、PR ができ、`auto` か Step 6 のあと Mac 2 の worktree が始めの数に戻る
- [ ] **Step 3:** `review_mode=on`・`phase_b=on` の configured を 1 件。期待: Step 3.5 で実装役が Mac 2 に起き、最後の行に `review=unreviewed` が出ない
- [ ] **Step 4:** 遠くの worktree に未コミットのファイルを置いて片付ける。期待: `--force` なしの rm を Orca が断る。断らずに消えたら、[C3] に「未コミットの変更も守れない」と書き直す
- [ ] **Step 5:** 遠くの役が動いている間と止まったあとに、`worker-list --run <run>`（`--include-remote` あり・なし）と `worker-show --environment` の実物を写す。期待: Task 6 の規則がどちらの形でも進む
- [ ] **Step 6:** 待機中に Mac 2 の Orca を止める（止めるのはユーザーに頼む）。親の `worker-show` の返り値と待機の出力を写し、つなぎ直して最後まで進むことを見る。期待: `Mac 2 is not reachable` が 1 回出て待機は続く。切れても `worker-show` が古い状態を ok で返すなら、この行は出ない。そのときは `bin/orca-wait.ts` の `healthy` で、手動の遠くの役は周回ごとに `hostReachable` も読むように直し、WT215 をその形に変える
- [ ] **Step 7:** 結果と、読めなかった形の実物を CLAUDE.md に書いて commit する — `docs(orca-team-dispatch-task): 遠くへの dispatch の実機の結果を残す`
