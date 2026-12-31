// 偽の HOME に偽の orca-team-dispatch-task を置き、worker が呼ぶコマンドと失敗の伝え方を確かめる。

import { afterEach, assert, beforeEach, mockHost, mountWorker, test } from 'orca/testing'

import * as main from './worker.ts'

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const realHome = process.env.HOME
const realExecPath = process.execPath
let home = ''
const put = (path: string, body: string): void => {
  const file = join(home, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body)
}
const install = (version: string): void =>
  put(
    '.claude/plugins/installed_plugins.json',
    JSON.stringify({
      plugins: {
        'orca-team-dispatch-task@yui-cc-plugins': [
          { scope: 'local', installPath: join(home, 'old'), version: '3.10.7' },
          { scope: 'user', installPath: join(home, 'plugin'), version },
        ],
      },
    }),
  )
const script = (path: string, body: string): void =>
  put(
    `plugin/${path}`,
    `import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(join(home, 'calls'))}, JSON.stringify(process.argv.slice(2)) + '\\n')
${body}`,
  )
const calls = (): string[] => readFileSync(join(home, 'calls'), 'utf8').trim().split('\n')
const CONFIG_EDIT = 'skills/orca-team-dispatch-task/scripts/config-edit.ts'

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dispatch-panel-'))
  process.env.HOME = home
  put('plugin/package.json', '{"type":"module"}')
  install('3.41.0')
})
afterEach(() => {
  process.env.HOME = realHome
  process.execPath = realExecPath
  rmSync(home, { recursive: true, force: true })
})

test('読み取りは JSON を返し、保存はコマンドの引数に直す', async () => {
  script('bin/orca-state.ts', `console.log('{"enabled":true,"local":"my-mac","machines":[]}')`)
  script('bin/orca-remote.ts', '')
  script(CONFIG_EDIT, '')
  const worker = await mountWorker(main)
  assert.deepEqual(await worker.request('machines.list'), {
    ok: true,
    value: { enabled: true, local: 'my-mac', machines: [] },
  })
  await worker.request('machines.read', { environment: 'env-1' })
  await worker.request('machines.limit', { environment: 'env-1', max: 3 })
  await worker.request('machines.limit', { environment: 'env-1', max: null })
  await worker.request('settings.toggle', { key: 'review_mode', on: false })
  await worker.request('settings.role', {
    role: 'light',
    tuple: { agent: 'claude', model: 'sonnet', effort: 'low' },
    serviceTier: null,
  })
  await worker.request('settings.role', {
    role: 'exec',
    tuple: { agent: 'codex', model: 'm', effort: 'low' },
    serviceTier: 'ultrafast',
  })
  await worker.request('settings.role', { role: 'light', tuple: null, serviceTier: null })
  assert.deepEqual(calls(), [
    '["capacity"]',
    '["capacity","--environment","env-1"]',
    '["limit","--environment","env-1","--max-workers","3"]',
    '["limit","--environment","env-1","--max-workers","auto"]',
    '["--layer","global","--set","review_mode=off"]',
    '["--layer","global","--set","roles.light.agent=claude","--set","roles.light.model=sonnet","--set","roles.light.effort=low","--unset","roles.light.service_tier"]',
    '["--layer","global","--set","roles.exec.agent=codex","--set","roles.exec.model=m","--set","roles.exec.effort=low","--set","roles.exec.service_tier=ultrafast"]',
    '["--layer","global","--unset","roles.light"]',
  ])
  await worker.deactivate()
})

test('割り当ては注意の行だけを返し、外すのはマシンごとかリポジトリごと', async () => {
  script('bin/orca-remote.ts', `console.log(process.argv[2] === 'repos' ? '[]' : '注意: 版が違います\\n保存しました')`)
  const worker = await mountWorker(main)
  const environment = 'env-1'
  assert.deepEqual(await worker.request('machines.repos', { environment }), { ok: true, value: [] })
  assert.deepEqual(await worker.request('machines.assign', { environment, repo: 'o/r', checkout: '/w/r' }), {
    ok: true,
    value: ['注意: 版が違います'],
  })
  await worker.request('machines.remove', { environment, repo: 'o/r' })
  await worker.request('machines.remove', { environment, repo: null })
  await worker.request('machines.enable')
  assert.deepEqual(calls(), [
    '["repos","--environment","env-1"]',
    '["assign","--environment","env-1","--repo","o/r","--checkout","/w/r"]',
    '["remove","--environment","env-1","--repo","o/r"]',
    '["remove","--environment","env-1"]',
    '["enable"]',
  ])
  await worker.deactivate()
})

test('外すのは、先に始まった割り当てが終わってから', async () => {
  const log = join(home, 'order')
  script(
    'bin/orca-remote.ts',
    `const name = process.argv[2]
if (name === 'assign') await new Promise((resolve) => setTimeout(resolve, 300))
appendFileSync(${JSON.stringify('ORDER')}, name + '\\n')`.replace('"ORDER"', JSON.stringify(log)),
  )
  const worker = await mountWorker(main)
  await Promise.all([
    worker.request('machines.assign', { environment: 'e', repo: 'o/r', checkout: '/w/r' }),
    worker.request('machines.remove', { environment: 'e', repo: null }),
  ])
  assert.equal(readFileSync(log, 'utf8'), 'assign\nremove\n')
  await worker.deactivate()
})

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
    assert.deepEqual(
      calls(),
      [1, 2, 1, 1].map((n) => `["disk","--environment","env-${n}"]`),
    )
  } finally {
    Date.now = realNow
    await worker.deactivate()
  }
})

test('この端末のディスクは端末を開かないので、間隔を待たずに読む', async () => {
  script('bin/orca-remote.ts', `console.log('{"diskFreeMb":1,"diskTotalMb":2}')`)
  const worker = await mountWorker(main)
  await worker.request('machines.disk', { environment: 'local', force: false })
  await worker.request('machines.disk', { environment: 'local', force: false })
  assert.deepEqual(calls(), Array(2).fill('["disk","--environment","local"]'))
  await worker.deactivate()
})

test('測定中にパネルが閉じ、worker が止まっても、次の worker が残した結果を返す', async () => {
  script('bin/orca-remote.ts', `console.log('{"diskFreeMb":1,"diskTotalMb":2}')`)
  const host = mockHost()
  const ask = { environment: 'env-1', force: false }
  const before = await mountWorker(main, { host })
  // 閉じたパネルは答えを受け取らない。結果が残るのは worker が自分で書くから
  const first = await before.request('machines.disk', ask)
  await before.deactivate()
  const after = await mountWorker(main, { host })
  assert.deepEqual(await after.request('machines.disk', ask), first)
  assert.equal(calls().length, 1)
  assert.ok((await after.request('machines.disk', { ...ask, force: true })).answer.ok)
  assert.equal(calls().length, 2)
  await after.deactivate()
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

test('worker が Orca の Bun で動いていても、コマンドは同じアプリの Electron で走らせる', async () => {
  script('bin/orca-state.ts', `console.log('{"enabled":true,"local":"my-mac","machines":[]}')`)
  const runtime = 'Orca.app/Contents/Resources/runtime/bun-aot/orca-runtime'
  put(runtime, '#!/bin/sh\necho "Unknown command: $*" >&2\nexit 1\n')
  chmodSync(join(home, runtime), 0o755)
  mkdirSync(join(home, 'Orca.app/Contents/MacOS'))
  symlinkSync(realExecPath, join(home, 'Orca.app/Contents/MacOS/Orca'))
  process.execPath = join(home, runtime)
  const worker = await mountWorker(main)
  assert.deepEqual(await worker.request('machines.list'), {
    ok: true,
    value: { enabled: true, local: 'my-mac', machines: [] },
  })
})

test('コマンドの失敗は、[warn] と使用法を除いた理由で返す', async () => {
  script(CONFIG_EDIT, `console.error('[warn] x\\nconfig-edit: invalid value\\nUsage: y'); process.exitCode = 2`)
  script('bin/orca-state.ts', `console.log('not json')`)
  const worker = await mountWorker(main)
  assert.deepEqual(await worker.request('settings.toggle', { key: 'phase_b', on: true }), {
    ok: false,
    message: 'config-edit: invalid value',
  })
  assert.equal((await worker.request('settings.read')).ok, false)
  await worker.deactivate()
})

test('プラグインが無い・古いときは、走らせずに直し方を言う', async () => {
  const worker = await mountWorker(main)
  for (const [version, expected] of [
    ['3.40.0', /3\.40\.0 です。3\.41\.0 以上に更新/],
    ['', /入っていません/],
  ] as const) {
    if (version) install(version)
    else rmSync(join(home, '.claude'), { recursive: true })
    const answer = await worker.request('settings.read')
    assert.ok(!answer.ok)
    assert.match(answer.message, expected)
  }
  await worker.deactivate()
})
