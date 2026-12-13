import { readJson } from '../../lib/fs.ts'
import { allMail } from '../../lib/inbox.ts'
import { get } from '../../lib/json.ts'
import {
  adoptStart,
  approval,
  confirmStop,
  coordinatorHandle,
  coordinatorMail,
  coordinatorTerminal,
  holdParts,
  inProgress,
  isSplit,
  listWorktrees,
  onBranch,
  partConfig,
  partDirs,
  partOf,
  partRoles,
  partState,
  partWorktrees,
  planDivides,
  readParts,
  SPLIT_FILE,
  splitOf,
  stopState,
  taskDivides,
} from '../../lib/parts.ts'
import { run } from '../../lib/sys.ts'

import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'

import type { Json } from '../../lib/json.ts'

const fixture = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-parts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
const write = (dir: string, file: string, data: Json) => writeFileSync(join(dir, file), JSON.stringify(data))
const ok = (result: Json) => ({ rc: 0, stdout: '', json: { ok: true, result } })
const fail = { rc: 1, stdout: '', json: null }
const record = { run_id: 'run_n', parent_handle: 'term_w' }
const exec = { task: 'task_x', dispatch: 'ctx_x', terminal: 'term_w', agent: 'codex', branch: 'orca/x' }
const part = (dir: string, slug = 'api', roles: Json = { exec }, role = 'exec') => {
  const child = join(dir, '.dispatch', slug)
  mkdirSync(join(child, 'roles', 'exec'), { recursive: true })
  write(child, 'workers.json', { part_of: dir, integration_role: role, roles })
  write(child, 'run.json', record)
  return child
}
const split = (dir: string) => write(dir, 'workers.json', { split: 'on', integration_role: 'exec', roles: { exec } })

test('PT1 部分の一覧と部分の Run を読む', (t) => {
  const dir = fixture(t)
  split(dir)
  const b = part(dir, 'b')
  const a = part(dir, 'a')
  mkdirSync(join(dir, '.dispatch', 'skip'))
  write(join(dir, '.dispatch'), 'file', '')
  assert.deepEqual(partDirs(dir), [a, b])
  assert.equal(isSplit(dir), true)
  assert.equal(partOf(a), dir)
  assert.equal(coordinatorTerminal(dir), 'term_w')
  write(dir, 'parts.json', record)
  assert.deepEqual(readParts(dir), record)
  write(dir, 'parts.json', { run_id: 'run_n' })
  assert.equal(readParts(dir), null)
})

test('PT2 receipt、停止、起動途中、壊れた記録から部分の状態を読む', (t) => {
  const dir = fixture(t)
  const roles = { exec, exec_review: { task: 'task_r', dispatch: 'ctx_r' } }
  const child = part(dir, 'api', roles)
  assert.equal(partState(child).state, 'running')
  write(child, 'received.json', ['worker_done|task_x|ctx_x|succeeded'])
  assert.deepEqual(partState(child).open, ['exec_review'])
  assert.equal(partState(child).state, 'succeeded')
  write(child, 'integration-result.json', { merged: true, not_used: 'reason' })
  assert.equal(partState(child).merged, true)
  assert.equal(partState(child).notUsed, 'reason')
  write(child, 'received.json', ['worker_done|task_x|ctx_x|failed'])
  assert.equal(partState(child).state, 'failed')
  write(child, 'received.json', [])
  write(child, 'workers.json', { part_of: dir, integration_role: 'exec', roles: { exec: { task: 'task_x' } } })
  assert.equal(partState(child).state, 'not_started')
  assert.deepEqual(partState(child).open, ['exec'])
  write(child, 'roles/exec/stopped.json', {})
  assert.equal(partState(child).state, 'stopping')
  assert.deepEqual(partState(child).open, ['exec'])
  write(child, 'roles/exec/stopped.json', { confirmed_at: 1 })
  assert.equal(partState(child).state, 'stopped')
  assert.deepEqual(partState(child).open, [])
  write(child, 'received.json', ['bad'])
  assert.equal(partState(child).state, 'unreadable')
  write(child, 'received.json', [])
  write(child, 'run.json', {})
  assert.equal(partState(child).state, 'unreadable')
})

test('PT18 成果の役が起きていなければ、設計の役から状態を決める', (t) => {
  const dir = fixture(t)
  const tuple = { agent: 'codex' }
  const started = (role: string) => ({
    ...tuple,
    task: `task_${role}`,
    dispatch: `ctx_${role}`,
    branch: `orca/${role}`,
  })
  const done = (role: string, outcome = 'succeeded') => `worker_done|task_${role}|ctx_${role}|${outcome}`
  const check = (roles: Json, received: string[], state: string, open: string[], role = 'exec') => {
    const child = part(dir, 'api', roles, role)
    write(child, 'received.json', received)
    const got = partState(child)
    assert.deepEqual([got.state, got.open, got.role], [state, open, role])
    return got
  }
  const design = started('design')
  assert.equal(inProgress(check({ design: tuple, exec: tuple }, [], 'not_started', [])), true)
  check({ design: tuple, design_review: started('design_review'), exec: tuple }, [], 'not_started', ['design_review'])
  check({ design, exec: tuple }, [], 'running', ['design'])
  check({ design, exec: tuple }, [done('design', 'failed')], 'failed', [])
  const planned = check({ design, exec: tuple }, [done('design')], 'planned', [])
  assert.equal(inProgress(planned), true)
  assert.equal(inProgress({ ...planned, notUsed: 'why' }), false)
  check({ design, exec: { ...tuple, task: 'task_exec' } }, [done('design')], 'planned', ['exec'])
  check({ design, exec: started('exec') }, [done('design')], 'running', ['exec'])
  const built = check({ design, exec: started('exec') }, [done('design'), done('exec')], 'succeeded', [])
  assert.deepEqual([built.branch, inProgress(built)], ['orca/exec', false])
  assert.equal(check({ design }, [done('design')], 'succeeded', [], 'design').branch, 'orca/design')
  const child = part(dir, 'api', { design, exec: tuple })
  write(child, 'received.json', [])
  mkdirSync(join(child, 'roles', 'design'))
  write(child, 'roles/design/stopped.json', {})
  check({ design, exec: tuple }, [], 'stopping', ['design'])
  write(child, 'roles/design/stopped.json', { confirmed_at: 1 })
  check({ design, exec: tuple }, [], 'stopped', [])
  write(child, 'workers.json', { part_of: dir, roles: { design, exec: tuple } })
  const unreadable = partState(child)
  assert.deepEqual([unreadable.state, unreadable.role], ['unreadable', ''])
})

test('PT19 孫タスクの設定は全部の役に agent があるときだけ読める', (t) => {
  const dir = fixture(t)
  const tuple = { agent: 'codex' }
  const roles = { design: tuple, design_review: tuple, exec: tuple, exec_review: tuple }
  const config = { review_mode: 'on', phase_b: 'on', setup: 'skip', roles }
  assert.equal(partConfig(dir), null)
  write(dir, 'workers.json', { part_config: config })
  assert.deepEqual(partConfig(dir), config)
  write(dir, 'workers.json', { part_config: { ...config, roles: { ...roles, exec: {} } } })
  assert.equal(partConfig(dir), null)
})

test('PT20 承認済みの一覧と追加分を読む', (t) => {
  const dir = fixture(t)
  const accepted = { approved_at: 1, at_once: 3, parts: ['api'], added: { 'api-2': 'why' } }
  assert.equal(approval(dir), null)
  write(dir, 'division.json', accepted)
  assert.deepEqual(approval(dir), { atOnce: 3, slugs: ['api', 'api-2'] })
  for (const invalid of [
    { ...accepted, at_once: 5 },
    { ...accepted, at_once: '2' },
    { at_once: 3, parts: ['api'], added: {} },
    { ...accepted, parts: [] },
  ]) {
    write(dir, 'division.json', invalid)
    assert.equal(approval(dir), null)
  }
})

test('PT3 新規 Run は一度だけ作る', (t) => {
  const dir = fixture(t)
  const calls: string[][] = []
  const orca = (args: string[]) => {
    calls.push(args)
    return ok({ run: args[1] === 'run-current' ? null : { id: 'run_n' } })
  }
  assert.deepEqual(holdParts(dir, 'term_w', orca), record)
  assert.deepEqual(holdParts(dir, 'term_w', orca), record)
  assert.deepEqual(calls, [
    ['orchestration', 'run-current', '--from', 'term_w', '--json'],
    ['orchestration', 'run-create', `--objective=parts of ${dir.split('/').at(-1)}`, '--from', 'term_w', '--json'],
  ])
})

test('PT4・PT5 引き継ぎを再試行し、部分の親を先に書く', (t) => {
  const dir = fixture(t)
  write(dir, 'parts.json', record)
  const a = part(dir, 'a')
  const b = part(dir, 'b')
  const calls: string[][] = []
  const orca = (args: string[]) => {
    calls.push(args)
    return ok({})
  }
  chmodSync(b, 0o500)
  try {
    assert.equal(holdParts(dir, 'term_new', orca), null)
    assert.deepEqual(readParts(dir), record)
  } finally {
    chmodSync(b, 0o700)
  }
  const expected = { ...record, parent_handle: 'term_new' }
  assert.deepEqual(holdParts(dir, 'term_new', orca), expected)
  for (const child of [a, b]) assert.deepEqual(readJson(join(child, 'run.json')), expected)
  assert.deepEqual(
    calls,
    Array.from({ length: 2 }, () => ['orchestration', 'run-use', '--id', 'run_n', '--from', 'term_new', '--json']),
  )
})

test('PT6 読めない記録や失敗した run-use で新しい Run を作らない', (t) => {
  const dir = fixture(t)
  const child = part(dir)
  write(dir, 'parts.json', record)
  assert.equal(
    holdParts(dir, 'term_new', (args) => {
      assert.equal(args[1], 'run-use')
      return fail
    }),
    null,
  )
  assert.deepEqual(readParts(dir), record)
  assert.deepEqual(readJson(join(child, 'run.json')), record)
  write(dir, 'parts.json', {})
  assert.equal(
    holdParts(dir, 'term_new', () => assert.fail()),
    null,
  )
})

test('PT7 まとめ役の端末だけが入口を使える', (t) => {
  const dir = fixture(t)
  split(dir)
  const saved = process.env.ORCA_TERMINAL_HANDLE
  t.after(() => {
    if (saved === undefined) delete process.env.ORCA_TERMINAL_HANDLE
    else process.env.ORCA_TERMINAL_HANDLE = saved
  })
  delete process.env.ORCA_TERMINAL_HANDLE
  assert.match(JSON.stringify(coordinatorHandle(dir)), /not set/)
  process.env.ORCA_TERMINAL_HANDLE = 'term_other'
  assert.match(JSON.stringify(coordinatorHandle(dir)), /term_w/)
  assert.deepEqual(coordinatorHandle(join(dir, 'missing')), { handle: 'term_other' })
})

test('PT8 部分の役には設定だけ写す', () => {
  const review = { agent: 'claude', model: 'm', effort: 'high', dispatch: 'ctx_r', worktree_id: 'wt' }
  for (const role of ['design', 'exec'])
    assert.deepEqual(partRoles({ integration_role: role, roles: { [role]: exec, [`${role}_review`]: review } }), {
      exec: { agent: 'codex' },
      exec_review: { agent: 'claude', model: 'm', effort: 'high' },
    })
  assert.deepEqual(partRoles({ integration_role: 'exec', roles: { exec, exec_review: { ...review, dispatch: '' } } }), {
    exec: { agent: 'codex' },
  })
  assert.equal(partRoles(null), null)
})

test('PT9 受信箱を上限未満まで読み直し古い順で返す', () => {
  const selector = ['--run', 'run_n']
  const rows = (size: number) => Array.from({ length: size }, (_, i) => ({ sequence: size - i }))
  assert.deepEqual(
    allMail(selector, (args) => {
      assert.deepEqual(args, ['orchestration', 'inbox', ...selector, '--limit', '1000', '--json'])
      return ok({ messages: rows(3) })
    }),
    rows(3).reverse(),
  )
  const orca = (args: string[]) => ok({ messages: rows(args.includes('1000') ? 1000 : 1500) })
  assert.deepEqual(allMail(selector, orca), rows(1500).reverse())
  assert.equal(
    allMail(selector, (args) => (args.includes('1000') ? orca(args) : fail)),
    null,
  )
})

test('PT10 task だけの記録から起動結果を復元する', (t) => {
  const dir = fixture(t)
  const child = part(dir, 'api', { exec: { task: 'task_x' } })
  const field = (key: string) => get(readJson(join(child, 'workers.json')), 'roles', 'exec', key)
  assert.equal(
    adoptStart(child, 'exec', () => fail),
    'unreadable',
  )
  assert.equal(
    adoptStart(child, 'exec', () => ok({ dispatch: null })),
    'none',
  )
  assert.equal(field('task'), '')
  for (const state of ['active', 'start_unknown']) {
    write(child, 'workers.json', { part_of: dir, integration_role: 'exec', roles: { exec: { task: 'task_x' } } })
    assert.equal(
      adoptStart(child, 'exec', (args) =>
        args[1] === 'dispatch-show'
          ? ok({ dispatch: { id: 'ctx_x', run_id: 'run_n' } })
          : ok({ worker: { state, agentTerminalHandle: 'term_x' } }),
      ),
      'adopted',
    )
    assert.equal(field('dispatch'), 'ctx_x')
    assert.equal(field('terminal'), 'term_x')
    assert.deepEqual(field('worktree_terminals'), ['term_x'])
    assert.equal(field('start_incomplete') === true, state === 'start_unknown')
  }
})

test('PT11 作成済みで未記録の Run を引き継ぐ', (t) => {
  const dir = fixture(t)
  let created = false
  const orca = (args: string[]) => {
    if (args[1] === 'run-current')
      return ok({
        run: { id: created ? 'run_n' : 'run_z', objective: created ? `parts of ${dir.split('/').at(-1)}` : 'other' },
      })
    assert.equal(created, false)
    created = true
    return ok({ run: { id: 'run_n' } })
  }
  chmodSync(dir, 0o500)
  try {
    assert.equal(holdParts(dir, 'term_w', orca), null)
  } finally {
    chmodSync(dir, 0o700)
  }
  assert.deepEqual(holdParts(dir, 'term_w', orca), record)
})

test('PT12 まとめ役の新旧の受信箱を読む', (t) => {
  const dir = fixture(t)
  assert.deepEqual(coordinatorMail(dir), [])
  split(dir)
  assert.deepEqual(coordinatorMail(dir), ['dispatch:ctx_x'])
  write(dir, 'parts.json', { ...record, parent_handle: 'term_old' })
  assert.deepEqual(coordinatorMail(dir), ['dispatch:ctx_x', 'run:run_n'])
})

test('PT13 停止を Orca の決着で確かめる', (t) => {
  const dir = fixture(t)
  const stop = 'roles/exec/stopped.json'
  for (const [state, status] of [
    ['stopped', 'dispatched'],
    ['active', 'failed'],
  ] as const) {
    const child = part(dir, state)
    write(child, stop, {})
    assert.equal(
      confirmStop(child, 'exec', () => fail),
      'unreadable',
    )
    assert.equal(
      confirmStop(child, 'exec', () => ok({ worker: { state: 'stop_unknown' } })),
      'open',
    )
    assert.equal(stopState(child, 'exec'), 'stopping')
    assert.equal(
      confirmStop(child, 'exec', () => ok({ worker: { state }, dispatch: { status } })),
      'confirmed',
    )
    assert.equal(typeof get(readJson(join(child, stop)), 'confirmed_at'), 'number')
    assert.equal(
      confirmStop(child, 'exec', () => assert.fail()),
      'confirmed',
    )
    write(child, 'workers.json', { roles: { exec } })
    write(child, stop, {})
    assert.equal(stopState(child, 'exec'), 'stopped')
  }
})

test('PT14 worktree は最初に印で見つけ、以後は instanceId を照合する', (t) => {
  const dir = fixture(t)
  const child = part(dir, 'api', {
    exec: {
      ...exec,
      worktree_id: 'wt',
      creates: [
        { stamp: 'stamp', answer: '' },
        { stamp: 'late', answer: 'refused' },
        { stamp: 'waiting', answer: '' },
        { stamp: 'refusal', answer: 'refused' },
      ],
    },
  })
  const row = { id: 'wt', path: '/tmp/wt', comment: 'stamp', instanceId: 'first', identity: { key: 'first-key' } }
  assert.equal(partWorktrees(child, [row]).listed[0]?.worker, true)
  assert.deepEqual(partWorktrees(child, []).unknown, [{ role: 'exec', stamp: 'waiting' }])
  assert.equal(partWorktrees(child, [{ ...row, comment: 'moved' }]).listed.length, 1)
  assert.equal(partWorktrees(child, [{ ...row, instanceId: 'second' }]).listed.length, 0)
  assert.equal(
    partWorktrees(child, [{ ...row, id: 'late', comment: 'late', instanceId: 'late-inst' }]).listed[0]?.worker,
    false,
  )
  assert.equal(
    listWorktrees(child, () => ok({ truncated: true, worktrees: [row] })),
    null,
  )
  write(child, 'run.json', { ...record, repo_root: dir })
  assert.deepEqual(
    listWorktrees(child, () => ok({ worktrees: [row, { ...row, identity: {} }] })),
    [row],
  )
})

test('PT15 実際の checkout が記録のブランチを指すかを読む', (t) => {
  const dir = fixture(t)
  assert.equal(onBranch(dir, 'main'), false)
  assert.equal(onBranch(join(dir, 'missing'), 'main'), false)
  assert.equal(run('git', ['init', '-q', '-b', 'main'], dir).rc, 0)
  assert.equal(
    run('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '--allow-empty', '-m', 'seed'], dir).rc,
    0,
  )
  assert.equal(onBranch(dir, 'main'), true)
  assert.equal(onBranch(dir, 'other'), false)
  assert.equal(run('git', ['checkout', '--detach', '-q'], dir).rc, 0)
  assert.equal(onBranch(dir, 'main'), false)
})

test('PT16: 重さのあるタスクは答えと開始済みの部分を読む', (t) => {
  const dir = fixture(t)
  write(dir, 'workers.json', { split: 'on' })
  write(dir, SPLIT_FILE, { split: 'off' })
  assert.equal(splitOf(dir), 'on')
  write(dir, 'workers.json', { weight: 'configured' })
  for (const value of ['on', 'off']) {
    write(dir, SPLIT_FILE, { split: value })
    assert.equal(splitOf(dir), value)
    assert.equal(isSplit(dir), value === 'on')
  }
  for (const contents of [null, '{"split":"maybe"}', '{broken', '{"split":"off"}']) {
    if (contents === null) rmSync(join(dir, SPLIT_FILE))
    else writeFileSync(join(dir, SPLIT_FILE), contents)
    assert.equal(splitOf(dir), contents === '{"split":"off"}' ? 'off' : '')
    write(dir, 'parts.json', record)
    assert.equal(splitOf(dir), 'on')
    rmSync(join(dir, 'parts.json'))
    part(dir)
    assert.equal(splitOf(dir), 'on')
    rmSync(join(dir, '.dispatch'), { recursive: true })
  }
  part(dir)
  write(dir, 'parts.json', record)
  write(dir, SPLIT_FILE, { split: 'on' })
  write(dir, 'workers.json', {})
  assert.equal(splitOf(dir), '')
})

test('PT17: Parts はコードブロックの外で正確に一致する見出しだけ', (t) => {
  const yes = [
    '# P\n\n## Parts\n',
    '## Parts  \r\n',
    '```\nx\n```\n## Parts\n',
    '~~~\n```\n~~~\n## Parts\n',
    '```a``` b\n## Parts\n',
  ]
  const no = [
    '### Parts',
    '## Parts list',
    '> ## Parts',
    ' ## Parts',
    '```\n## Parts\n```',
    '~~~\n```\n## Parts\n~~~',
    '````\n```\n## Parts\n```\n````',
    '```\n```js\n## Parts\n```',
    '```\n## Parts',
  ]
  for (const plan of yes) assert.equal(planDivides(plan), true, plan)
  for (const plan of no) assert.equal(planDivides(plan), false, plan)
  const dir = fixture(t)
  assert.equal(taskDivides(dir), false)
  writeFileSync(join(dir, 'plan.md'), '# Plan\n\n## Parts\n')
  assert.equal(taskDivides(dir), true)
})
