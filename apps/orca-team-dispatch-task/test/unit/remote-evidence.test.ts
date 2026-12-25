import { manualMail } from '../../lib/dispatch.ts'
import { remoteSaved, remoteWorker } from '../../lib/remote-evidence.ts'

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import type { Json } from '../../lib/json.ts'

const dir = mkdtempSync(join(tmpdir(), 'remote-evidence-unit-'))
after(() => rmSync(dir, { recursive: true, force: true }))

const git = (...args: string[]): string => {
  const r = spawnSync('git', args, { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(r.stderr)
  return r.stdout.trim()
}
const origin = join(dir, 'origin.git')
const checkout = join(dir, 'checkout')
git('init', '--bare', '--initial-branch=main', origin)
git('clone', origin, checkout)
git('-C', checkout, 'config', 'user.email', 'test@example.invalid')
git('-C', checkout, 'config', 'user.name', 'remote-evidence-test')
const commit = (message: string): string => {
  git('-C', checkout, 'commit', '--allow-empty', '-m', message)
  return git('-C', checkout, 'rev-parse', 'HEAD')
}
const main = commit('seed')
git('-C', checkout, 'push', 'origin', 'main')
git('-C', checkout, 'checkout', '-b', 'work')
const work = commit('work')
git('-C', checkout, 'push', 'origin', 'work')
const lost = commit('lost')

const w = { checkout, head: '', branch: '', bases: ['main', null], integration: false, merged: false, acceptedHead: '' }

test('REV1 only an explicit exited verdict proves that a remote worker ended', () => {
  const answer =
    (json: Json, rc = 0) =>
    () => ({ rc, json, stdout: '', stderr: '' })
  const verdict = (v: string) => ({ ok: true, result: { projection: { liveness: { verdict: v } } } })
  assert.equal(remoteWorker('ctx', 'env', answer(verdict('exited'))), 'exited')
  assert.equal(remoteWorker('ctx', 'env', answer(verdict('live'))), 'running')
  assert.equal(remoteWorker('ctx', 'env', answer({ ok: true, result: {} })), 'unreadable')
  assert.equal(remoteWorker('ctx', 'env', answer(verdict('exited'), 1)), 'unreadable')
})

test('REV2 a remote head is saved only by an origin ancestor or the merged accepted head', () => {
  assert.equal(remoteSaved({ ...w, head: work, branch: 'work' }), true)
  // 自分の branch が origin に無くても、bases の先祖なら保存されている
  assert.equal(remoteSaved({ ...w, head: main, branch: 'gone' }), true)
  assert.equal(remoteSaved({ ...w, head: lost, branch: 'gone' }), false)
  assert.equal(
    remoteSaved({ ...w, head: lost, branch: 'gone', integration: true, merged: true, acceptedHead: lost }),
    true,
  )
  assert.equal(
    remoteSaved({ ...w, head: lost, branch: 'gone', integration: false, merged: true, acceptedHead: lost }),
    false,
  )
  assert.equal(remoteSaved({ ...w, head: '', branch: 'work', integration: true, acceptedHead: work }), true)
  assert.equal(remoteSaved({ ...w, head: '', branch: 'work', integration: false, acceptedHead: work }), false)
})

test('REV1b remoteWorker asks that machine for that dispatch, and a refused receipt proves nothing', () => {
  const calls: string[][] = []
  const verdict = remoteWorker('ctx_a', 'env-1', (args) => {
    calls.push(args)
    const json = { ok: false, result: { projection: { liveness: { verdict: 'exited' } } } }
    return { rc: 0, json, stdout: '', stderr: '' }
  })
  assert.equal(verdict, 'unreadable')
  assert.deepEqual(calls, [['orchestration', 'worker-show', '--dispatch', 'ctx_a', '--environment', 'env-1', '--json']])
})

test('REV2b the accepted head is no proof without the merge, for another head, or when origin does not hold it', () => {
  const integration = { ...w, branch: 'gone', integration: true }
  assert.equal(remoteSaved({ ...integration, head: lost, merged: false, acceptedHead: lost }), false)
  assert.equal(remoteSaved({ ...integration, head: lost, merged: true, acceptedHead: work }), false)
  // HEAD が読めないときは、origin の自分の branch が受理した head を指していることだけが代わりになる
  assert.equal(remoteSaved({ ...integration, head: '', acceptedHead: work }), false)
  assert.equal(remoteSaved({ ...integration, head: '', merged: true, acceptedHead: work }), false)
  assert.equal(remoteSaved({ ...integration, head: '', branch: 'work', acceptedHead: lost }), false)
})

test('REV3 only an origin of manual marks a hand-started mail task', () => {
  assert.equal(manualMail({ transport: 'mail', origin: 'manual' }), true)
  const others: Json[] = [{ transport: 'mail' }, { origin: 'manual' }, null]
  for (const other of others) assert.equal(manualMail(other), false)
})
