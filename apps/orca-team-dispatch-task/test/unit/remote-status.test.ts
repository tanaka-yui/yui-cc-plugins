import { activeWorkers, machineLine, repoState, tupleColumns } from '../../lib/remote-status.ts'

import assert from 'node:assert/strict'
import { test } from 'node:test'

test('machineLine は欄の順が決まっていて、空白を含む name を最後に置く', () => {
  const input = {
    environment: 'env-1',
    reachable: true,
    repo: 'ready' as const,
    workers: 0,
    freeMemoryMb: 19005,
    maxWorkers: 6,
    room: 4,
    light: 'ok',
    configured: 'missing:codex',
    speed: 'light,exec',
    name: 'Mac 2',
  }
  assert.equal(
    machineLine(input),
    'machine=env-1 reachable=yes repo=ready workers=0 free_memory_mb=19005 max_workers=6 room=4 light=ok configured=missing:codex speed=light,exec name=Mac 2',
  )
  assert.equal(
    machineLine({ ...input, reachable: false, workers: null, freeMemoryMb: null, maxWorkers: null, room: null }),
    'machine=env-1 reachable=no repo=ready workers=- free_memory_mb=- max_workers=- room=- light=ok configured=missing:codex speed=light,exec name=Mac 2',
  )
})

test('activeWorkers は done でない agent を数え、切れた一覧や読めない一覧は数えない', () => {
  const agents = ['working', 'blocked', 'waiting', 'done'].map((state) => ({ state }))
  assert.equal(activeWorkers({ ok: true, result: { agents, truncated: false } }), 3)
  assert.equal(activeWorkers({ ok: true, result: { agents: [], truncated: false } }), 0)
  assert.equal(activeWorkers({ ok: true, result: { agents, truncated: true } }), null)
  assert.equal(activeWorkers({ ok: true, result: { agents } }), null)
  assert.equal(activeWorkers({ ok: true, result: { truncated: false } }), null)
  assert.equal(activeWorkers(null), null)
})

test('repoState は owner/repo の大文字小文字を問わず、読めない origin は missing', () => {
  const machine = {
    environment: 'env-1',
    name: 'm',
    orcaBin: 'orca',
    pluginVersion: '',
    agents: [],
    maxParts: 1,
    repos: {
      'O/R': { selector: 'id:R', checkout: '/c', verified: true },
      'o/x': { selector: 'id:X', checkout: '/x', verified: false },
    },
  }
  assert.equal(repoState(machine, 'o/r'), 'ready')
  assert.equal(repoState(machine, 'o/x'), 'unverified')
  assert.equal(repoState(machine, 'o/none'), 'missing')
  assert.equal(repoState(machine, null), 'missing')
})

test('tupleColumns は light と roles を別々に見て、速度の指定がある組を light から順に並べる', () => {
  const sol = { agent: 'codex', service_tier: 'fast' }
  const roles = { design: { agent: 'claude' }, design_review: { agent: 'codex' }, exec: sol }
  assert.deepEqual(tupleColumns({ roles, light: sol }, ['claude']), {
    light: 'missing:codex',
    configured: 'missing:codex',
    speed: 'light,exec',
  })
  assert.deepEqual(tupleColumns({ roles }, []), {
    light: '-',
    configured: 'missing:claude,codex',
    speed: 'exec',
  })
  assert.deepEqual(tupleColumns({ roles: { design: { agent: 'claude' } }, light: null }, ['claude']), {
    light: '-',
    configured: 'ok',
    speed: '-',
  })
  assert.deepEqual(tupleColumns(null, ['claude']), { light: '-', configured: '-', speed: '-' })
})
