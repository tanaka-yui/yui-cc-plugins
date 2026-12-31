# dispatch-panel ディスク容量 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** パネルのマシンごとの欄に、ディスクの空きと全容量を出す。

**Architecture:** `orca-team-dispatch-task` に 1 台のディスクを測るコマンド `orca-remote.ts disk` を足す。パネルの worker がそれを呼び、1 時間の間隔と二重起動の防止を受け持つ。パネルは受け取った値を出すだけにする。

**Tech Stack:** TypeScript（node で直接実行 / Orca plugin API）、`node --test`、`orca plugin test`

**Spec:** `docs/superpowers/specs/2026-12-30-dispatch-panel-disk-design.md`

## Global Constraints

- `any` / `unknown` / `class` を使わない。コメントと文書は日本語。
- 実在のマシン名・IP・絶対パスを書かない。テストは既にある仮の名前（`env-1`、`m5` など）を使う。
- `capacity` の JSON、`--auto` の測り方、「あと何件」の計算は変えない。
- 間隔は 1 時間、端末を諦めるのは 60 秒、パネルの待ちは 120 秒。
- `orca-team-dispatch-task` は 3.41.0、パネルは 0.3.0、`MIN_VERSION` は 3.41.0。

## Review Focus

1. 一覧の先頭のリポジトリが相手のマシンから消えている → 任せている checkout を優先して使う（Task 1 RMS21）。
2. 測っている間にパネルを閉じて開き直す → 端末は 1 つだけ（Task 2「同時の頼み」）。
3. 相手の答えに数でない値が入る → 「NaN GB」ではなく失敗として返す（Task 1 RMS22）。
4. ディスクだけが遅い → 更新ボタンも、ほかの行も待たない（Task 3「遅いディスク」）。
5. worker が止まる・時間切れで頼みごと自体が失敗する → 「不明」と理由を出す（Task 3「測れないとき」）。

---

### Task 1: `orca-remote.ts disk`

**Files:**（`apps/orca-team-dispatch-task/` の下）
- Modify: `lib/remote-setup.ts`, `bin/orca-remote.ts`, `CLAUDE.md`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`
- Modify: `.claude-plugin/marketplace.json`（ルート）
- Test: `test/unit/remote-setup.test.ts`

**Interfaces:**
- Produces: `type Disk = { diskFreeMb: number; diskTotalMb: number }`、`diskCommand(): string`、`measureDisk(environment: string): { disk: Disk } | { error: string }`（`lib/remote-setup.ts`）。CLI は `Disk` を JSON 1 行で印字する。

- [ ] **Step 1: 失敗するテストを書く**（ファイル先頭の「RMS1〜RMS20」も「RMS1〜RMS23」に直す）

```ts
const diskReply = (value: Json) => ({
  ok: true,
  result: { terminal: { tail: [`@@orca-disk-probe:begin@@${JSON.stringify(value)}@@orca-disk-probe:end@@`] } },
})
const GOOD_DISK = { diskFreeMb: 215040, diskTotalMb: 1024000 }

test('RMS21 disk prints the measured size, prefers an assigned checkout, and always closes the terminal', () => {
  const p = prepare()
  try {
    p.respond('terminal_read', diskReply(GOOD_DISK))
    const first = p.cli('disk', '--environment', 'env-1')
    assert.equal(first.status, 0, first.stderr)
    assert.deepEqual(JSON.parse(first.stdout), GOOD_DISK)
    assert.match(p.f.calls(p.f.orca), /terminal create .*--worktree path:\/far\/app --title orca-remote-disk/)
    assert.match(p.f.calls(p.f.orca), /terminal close --environment env-1 --terminal term_r/)
    assert.ok(!existsSync(globalConfigFile()))
    const repos = { 'other/api': { selector: 'id:r2', checkout: '/far/api', verified: true } }
    p.write({ remote: { enabled: true, machines: [{ ...other, environment: 'env-1', repos }] } })
    const before = p.bytes()
    assert.equal(p.cli('disk', '--environment', 'env-1').status, 0)
    assert.match(p.f.calls(p.f.orca), /--worktree path:\/far\/api --title orca-remote-disk/)
    assert.equal(p.bytes(), before)
  } finally {
    p.cleanup()
  }
})
test('RMS22 disk gives the reason first and opens no terminal it cannot use', () => {
  const p = prepare()
  try {
    for (const value of [{ diskFreeMb: null, diskTotalMb: null }, { diskFreeMb: -1, diskTotalMb: 10 }, { diskFreeMb: 1 }]) {
      p.respond('terminal_read', diskReply(value))
      const bad = p.cli('disk', '--environment', 'env-1')
      assert.equal(bad.status, 1)
      assert.match(bad.stderr.split('\n')[0] ?? '', /Mac 2 のディスクを読めません/)
    }
    const closed = p.f.calls(p.f.orca).match(/terminal close/g)?.length
    assert.equal(closed, 3)
    p.respond('repo_list', rows())
    assert.match(p.cli('disk', '--environment', 'env-1').stderr, /Mac 2 の Orca にリポジトリがありません/)
    p.respond('status', { ok: true, result: { runtime: { reachable: false } } })
    assert.match(p.cli('disk', '--environment', 'env-1').stderr, /Mac 2 につながりません/)
    assert.equal(p.cli('disk', '--environment', 'local').status, 1)
    assert.equal(p.cli('disk').status, 2)
    assert.equal(p.f.calls(p.f.orca).match(/terminal create/g)?.length, 3)
  } finally {
    p.cleanup()
  }
})
test('RMS23 the disk script reads the disk of the home directory', () => {
  const result = spawnSync('/bin/sh', ['-c', diskCommand()], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const value = JSON.parse(result.stdout.match(/@@orca-disk-probe:begin@@(.+)@@orca-disk-probe:end@@/)?.[1] ?? '')
  assert.ok(Number.isInteger(value.diskFreeMb) && Number.isInteger(value.diskTotalMb))
  assert.ok(value.diskFreeMb >= 0 && value.diskTotalMb >= value.diskFreeMb)
})
```

- [ ] **Step 2: 失敗を確かめる** — `cd apps/orca-team-dispatch-task && node --test test/unit/remote-setup.test.ts`。Expected: `diskCommand` が export されていないので FAIL

- [ ] **Step 3: `lib/remote-setup.ts` に `diskCommand` と `measureDisk` を実装する**
  - スクリプトは `fs.statfsSync(os.homedir())` の `bavail * bsize` と `blocks * bsize` を MB に切り捨てて印字する。`toolsCommand` と同じ base64 の `node -e "…"` にし、目印は `@@orca-disk-probe:begin@@` / `@@orca-disk-probe:end@@`。
  - `measureDisk` は `pairedMachine` → `hostReachable` → `listRemoteRepos` の順に確かめ、`runProbe` を title `orca-remote-disk`、上限 `PROBE_LIMIT_MS` で呼ぶ。
  - 端末を開く場所は、一覧にある checkout のうち設定で verified のもの、無ければ一覧の先頭。`remote` の設定が壊れていれば一覧の先頭を使う。
  - 2 つの値が 0 以上の整数でなければ失敗にする。
  - 理由の文: `${name} につながりません` / `${name} のリポジトリの一覧を読めません` / `${name} の Orca にリポジトリがありません。端末を開く場所が無いので、ディスクを測れません` / `${name} のディスクを読めません。そのマシンに Node があるか確かめてください`

- [ ] **Step 4: `bin/orca-remote.ts` に `disk` を足す** — `FLAGS` に `disk: ['environment']`、先頭の Usage と `USAGE` に 1 項目、`repos` と同じ形の関数。

- [ ] **Step 5: 通ることを確かめる** — Step 2 と同じコマンド。Expected: fail 0

- [ ] **Step 6: 版と文書** — 3 つの JSON を 3.41.0 にする。`CLAUDE.md` の `orca-remote.ts repos` の項の次に、`disk`（3.41.0）がパネルの口であること、`capacity` に足さない理由、60 秒で諦めて端末を閉じること、回帰は RMS21〜23 であることを 1 項で書く。

- [ ] **Step 7: 全体を確かめる** — `make check` と `make test`。Expected: `ALL GREEN`

- [ ] **Step 8: Commit** — `feat(orca-team-dispatch-task): リモートのディスク容量を測るコマンドを足す`

### Task 2: パネルの worker

**Files:**（`apps/dispatch-panel/` の下）
- Modify: `src/protocol.ts`, `src/worker.ts`, `src/dispatch-cli.ts`
- Test: `src/worker.test.ts`

**Interfaces:**
- Consumes: `orca-remote.ts disk --environment <id>` の JSON
- Produces（`src/protocol.ts`）:

```ts
export type Disk = { diskFreeMb: number; diskTotalMb: number }
/** at は測り始めた時刻（ミリ秒） */
export type DiskReading = { at: number; answer: Answer<Disk> }
// PluginRequests
/** 相手のマシンで端末を開いて測る。1 時間以内の結果があればそれを返す。force なら測り直す */
'machines.disk': { input: { environment: string; force: boolean }; output: DiskReading }
```

- [ ] **Step 1: 失敗するテストを書く**（`install('3.40.0')` を `'3.41.0'` に、版のテストを `['3.40.0', /3\.40\.0 です。3\.41\.0 以上に更新/]` に変える）

```ts
test('ディスクは 1 時間に 1 回だけ測り、force なら測り直す。同時の頼みは 1 回にまとめる', async () => {
  const realNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  script('bin/orca-remote.ts', `console.log('{"diskFreeMb":1,"diskTotalMb":2}')`)
  const worker = await mountWorker(main)
  const ask = (environment: string, force = false) => worker.request('machines.disk', { environment, force })
  try {
    const [first, same] = await Promise.all([ask('env-1'), ask('env-1', true)])
    assert.deepEqual(first, { at: 1_000_000, answer: { ok: true, value: { diskFreeMb: 1, diskTotalMb: 2 } } })
    assert.deepEqual(same, first)
    now += 60 * 60_000 - 1
    assert.deepEqual(await ask('env-1'), first)
    assert.equal(calls().length, 1)
    await ask('env-2')
    assert.equal((await ask('env-1', true)).at, now)
    now += 60 * 60_000
    await ask('env-1')
    assert.deepEqual(calls(), [1, 2, 1, 1].map((n) => `["disk","--environment","env-${n}"]`))
  } finally {
    Date.now = realNow
    await worker.deactivate()
  }
})

test('測れなかった結果も 1 時間は使い、自動では測り直さない', async () => {
  script('bin/orca-remote.ts', `console.error('Mac 2 のディスクを読めません'); process.exitCode = 1`)
  const worker = await mountWorker(main)
  for (let count = 0; count < 2; count += 1) {
    const { answer } = await worker.request('machines.disk', { environment: 'env-1', force: false })
    assert.deepEqual(answer, { ok: false, message: 'Mac 2 のディスクを読めません' })
  }
  assert.equal(calls().length, 1)
  await worker.deactivate()
})
```

- [ ] **Step 2: 失敗を確かめる** — `cd apps/dispatch-panel && make test`。Expected: `machines.disk` の handler が無いので FAIL

- [ ] **Step 3: 実装する** — `worker.ts` の `activate` の中に、マシンごとの `{ at, running, result }` の `Map` を持つ（`result` は `Promise<DiskReading>`）。`running` の間か、`!force` かつ `Date.now() - at < DISK_INTERVAL_MS`（60 * 60_000）なら、覚えている `result` を返す。それ以外は `readDispatch<Disk>(REMOTE, ['disk', '--environment', environment])` を始める。`inTurn` は通さない。`MIN_VERSION` を `'3.41.0'` にし、上のコメントを `disk` が入った版に直す。

- [ ] **Step 4: 通ることを確かめる** — `make test`。Expected: fail 0

- [ ] **Step 5: Commit** — `feat(dispatch-panel): worker からリモートのディスクを測る`

### Task 3: パネルの表示

**Files:**
- Modify: `apps/dispatch-panel/src/state.ts`, `src/panel.tsx`, `src/panel.check.ts`, `orca-plugin.json`, `CLAUDE.md`
- Modify: `README.md`（ルート）, `docs/superpowers/specs/2026-12-25-dispatch-panel-design.md`
- Test: `apps/dispatch-panel/src/panel.test.tsx`

**Interfaces:**
- Consumes: Task 2 の `Disk` / `DiskReading` / `machines.disk`
- Produces: `disks = atom<Record<string, DiskReading>>('disks', {}, { persist: 'plugin' })`、`refresh(force = false): Promise<void>`

- [ ] **Step 1: 場面に答えを足す**（`panel.check.ts` の `ready.requests`。`mini` は失敗、ほかは `{ diskFreeMb: 215040, diskTotalMb: 1024000 }`）

```ts
'machines.disk': ({ environment }) => ({
  at: Date.now() - 40 * 60_000,
  answer:
    environment === 'mini'
      ? { ok: false, message: 'mac-mini-dev-01 のディスクを読めません' }
      : { ok: true, value: { diskFreeMb: 215040, diskTotalMb: 1024000 } },
}),
```

- [ ] **Step 2: 失敗するテストを書く**

```ts
type DiskInput = { environment: string; force: boolean }

test('ディスクはつながるマシンだけ測り、更新ボタンのときだけ force を付ける', async () => {
  const sent: DiskInput[] = []
  const disk = base['machines.disk'] as (input: DiskInput) => DiskReading
  const requests = {
    ...base,
    'machines.disk': (input: DiskInput) => {
      sent.push(input)
      return disk(input)
    },
  }
  panel = await mount(panelModule, { host: mockHost({ requests }) })
  const asked = () => sent.splice(0).map(({ environment, force }) => `${environment} ${force}`).sort()
  assert.deepEqual(asked(), ['m5 false', 'mac2 false', 'mini false'])
  assert.match(JSON.stringify(panel.tree()), /空き 210 GB \/ 1000 GB（40分前）/)
  await panel.press({ label: '更新' })
  assert.deepEqual(asked(), ['m5 true', 'mac2 true', 'mini true'])
})

test('測れないときは不明と理由を出す。頼みごと自体の失敗も同じ', async () => {
  const requests = {
    ...base,
    'machines.disk': (input: DiskInput) => {
      if (input.environment === 'm5') throw new Error('時間切れです')
      return (base['machines.disk'] as (input: DiskInput) => DiskReading)(input)
    },
  }
  panel = await mount(panelModule, { host: mockHost({ requests }) })
  assert.ok(panel.find({ text: /mac-mini-dev-01 のディスクを読めません/ }))
  assert.ok(panel.find({ text: /時間切れです/ }))
  assert.equal(JSON.stringify(panel.tree()).match(/不明（/g)?.length, 2)
})

test('遅いディスクは、更新ボタンもほかの値も待たせない', async () => {
  const waiting: (() => void)[] = []
  let slow = false
  const disk = base['machines.disk'] as (input: DiskInput) => DiskReading
  const requests = {
    ...base,
    'machines.disk': (input: DiskInput) =>
      slow ? new Promise<DiskReading>((resolve) => waiting.push(() => resolve(disk(input)))) : disk(input),
  }
  panel = await mount(panelModule, { host: mockHost({ requests }) })
  slow = true
  const pressing = panel.press({ label: '更新' })
  const deadline = Date.now() + 2000
  const busy = () => waiting.length < 3 || panel?.find({ label: '更新' })?.props.disabled === true
  while (busy() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1))
  assert.equal(busy(), false)
  assert.match(JSON.stringify(panel.tree()), /空き 210 GB/)
  for (const finish of waiting) finish()
  await pressing
})
```

- [ ] **Step 3: 失敗を確かめる** — `make test`。Expected: 新しい 3 件が FAIL

- [ ] **Step 4: `state.ts` を実装する** — `readMachine` の答えがつながるマシンなら `machines.disk` を `ASSIGN_TIMEOUT` で頼み、**待たずに**進む。reject は `{ at: Date.now(), answer: { ok: false, message } }` として入れる。`loadList` で `readings` と同じく、外したマシンの `disks` を消す。遅れて届いた結果も、一覧に無いマシンなら入れない。`setup` とタイマーは `refresh()`、更新ボタンは `refresh(true)`。最大の保存や外したあとの `readMachine` は force なし。

- [ ] **Step 5: `panel.tsx` を実装する** — `MachineCard` の `CPU` の次に `ディスク` の行を足す。値は `空き ${gb(free)} / ${gb(total)}（${ago(at)}）`、失敗は `不明（${ago(at)}）`、まだ無ければ `測っています`。失敗の理由は `KeyValue` の下に `size="xs"` の `Text` で出す。`ago(at: number): string` は 1 分未満が `たった今`、60 分未満が `N分前`、それ以上が `N時間前`（切り捨て）。画面の下の説明に「ディスクは 1 時間ごとに、相手のマシンで端末を一時的に開いて測ります。」を足す。

- [ ] **Step 6: 通ることを確かめる** — `make test && make check && make validate`。Expected: fail 0、エラーなし

- [ ] **Step 7: 版と文書** — `orca-plugin.json` を 0.3.0、ルート `README.md` の「3.40.0 以上」を「3.41.0 以上」にし、空きにディスクが含まれることを書く。パネルの `CLAUDE.md` の規則に、間隔と二重起動の防止は worker が持つこと、ディスクは `refreshing` を待たせないことを足す。古い設計書の「空きディスクは出さない」の行に、新しい設計書で置き換えたことを書く。

- [ ] **Step 8: 実機で確かめる** — つながる macOS 1 台に `node apps/orca-team-dispatch-task/bin/orca-remote.ts disk --environment <id>` を実行し、JSON が出ること、`orca terminal list --environment <id> --json` に `orca-remote-disk` が残らないことを見る。ルートで `pnpm check` も通す。

- [ ] **Step 9: Commit** — `feat(dispatch-panel): マシンごとにディスク容量を出す`
