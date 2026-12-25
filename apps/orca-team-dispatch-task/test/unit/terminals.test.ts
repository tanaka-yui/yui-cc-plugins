import { issueOfSlug, switchCommand, terminalRows, terminalTable } from '../../lib/terminals.ts'

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('switchCommand は遠くの役にだけ --environment を付け、値を引用する', () => {
  process.env.ORCA_BIN = 'orca'
  assert.equal(switchCommand('term_a', ''), "'orca' terminal switch --terminal 'term_a'")
  assert.equal(
    switchCommand('term_a', "m2 'max"),
    "'orca' terminal switch --terminal 'term_a' --environment 'm2 '\\''max'",
  )
})

test('terminalRows は記録された役だけを役の順に並べ、止めた役と答えを待つ役を状態に出す', () => {
  const repo = mkdtempSync(join(tmpdir(), 'terminals-'))
  try {
    const sd = join(repo, '.dispatch', 'issue-7-x')
    mkdirSync(join(sd, 'roles', 'exec'), { recursive: true })
    mkdirSync(join(sd, 'roles', 'design'), { recursive: true })
    mkdirSync(join(repo, '.dispatch-issue'))
    writeFileSync(join(repo, '.dispatch-issue', 'state.json'), '{"issues":{"7":{"slug":"issue-7-x"}}}')
    writeFileSync(
      join(sd, 'workers.json'),
      '{"roles":{"exec":{"agent":"codex","terminal":"term_e"},"design":{"agent":"claude","terminal":"term_d"}}}',
    )
    writeFileSync(join(sd, 'roles', 'exec', 'stopped.json'), '{}')
    writeFileSync(join(sd, 'roles', 'design', 'awaiting-user.json'), '{}')
    assert.equal(issueOfSlug(sd), '#7')
    const rows = terminalRows(sd, '#7')
    assert.deepEqual(
      rows.map((row) => [row.role, row.state, row.terminal]),
      [
        ['design', '回答待ち', 'term_d'],
        ['exec', 'stopped', 'term_e'],
      ],
    )
    assert.equal(issueOfSlug(join(repo, '.dispatch', 'other')), '')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('terminalRows は部分名と停止の途中を表示し、消えた worktree は載せない', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'terminals-parts-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'workers.json'), '{"split":"on","roles":{"design":{"terminal":"term_w"}}}')
  const part = join(root, '.dispatch', 'api')
  mkdirSync(join(part, 'roles', 'exec'), { recursive: true })
  writeFileSync(
    join(part, 'workers.json'),
    JSON.stringify({
      part_of: root,
      roles: {
        exec: { worktree_path: root, terminal: 'term_api' },
        exec_review: { worktree_path: join(root, 'gone'), terminal: 'term_r' },
      },
    }),
  )
  writeFileSync(join(part, 'roles', 'exec', 'stopped.json'), '{}')
  assert.deepEqual(
    terminalRows(root, '#1').map(({ task, role, state, issue }) => [task.split('/').at(-1), role, state, issue]),
    [
      [root.split('/').at(-1), 'design', '-', '#1'],
      ['api', 'exec', 'stopping', '#1'],
    ],
  )
})

test('terminalTable は端末の無い役に handle を推測せず、表を壊す | を逃がす', () => {
  process.env.ORCA_BIN = 'orca'
  const table = terminalTable([
    { task: 'a|b', issue: '', role: 'exec', agent: '', model: '', state: '-', terminal: '', environment: '' },
  ])
  assert.equal(
    table,
    '| タスク | Issue | 役 | agent / model | 状態 | 切り替え |\n|---|---|---|---|---|---|\n| a\\|b | - | exec | - | - | （端末の記録なし） |\n',
  )
})

test('terminalRows は孫タスクの 4 役をタスク名と孫タスク名で並べる', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'terminals-parts-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'parent')
  const part = join(dir, '.dispatch', 'api')
  mkdirSync(part, { recursive: true })
  writeFileSync(join(dir, 'workers.json'), '{"split":"on","roles":{"design":{"terminal":"term_w"}}}')
  const roles = ['design', 'design_review', 'exec', 'exec_review']
  writeFileSync(
    join(part, 'workers.json'),
    JSON.stringify({
      part_of: dir,
      integration_role: 'exec',
      roles: Object.fromEntries(roles.map((role) => [role, { terminal: `term_${role}`, worktree_path: part }])),
    }),
  )
  assert.deepEqual(
    terminalRows(dir, '')
      .slice(1)
      .map((row) => [row.task, row.role, row.terminal]),
    roles.map((role) => ['parent/api', role, `term_${role}`]),
  )
})

test('terminalTable は workers.json に machine があるときだけ役の欄にマシン名を足す', (t) => {
  process.env.ORCA_BIN = 'orca'
  const root = mkdtempSync(join(tmpdir(), 'terminals-machine-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sd = join(root, '.dispatch', 's')
  mkdirSync(join(sd, 'roles', 'design'), { recursive: true })
  writeFileSync(join(sd, 'roles', 'design', 'status.json'), '{"status":"working"}')
  const roles = { design: { agent: 'claude', model: 'opus', terminal: 'term_a', environment: 'env-1' } }
  const table = (workers: object): string => {
    writeFileSync(join(sd, 'workers.json'), JSON.stringify({ ...workers, roles }))
    return terminalTable(terminalRows(sd, ''))
  }
  const before =
    "| タスク | Issue | 役 | agent / model | 状態 | 切り替え |\n|---|---|---|---|---|---|\n| s | - | design | claude / opus | working | `'orca' terminal switch --terminal 'term_a' --environment 'env-1'` |\n"
  assert.equal(table({}), before)
  assert.equal(table({ machine: '' }), before)
  assert.equal(table({ machine: 'Mac 2' }), before.replace('| design |', '| design（Mac 2） |'))
})
