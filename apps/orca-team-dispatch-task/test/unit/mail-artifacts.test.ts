import { allowedTarget, materialize, parseEnvelope } from '../../lib/mail-artifacts.ts'

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const good = {
  version: 1,
  nonce: '0123456789abcdef',
  branch: 'user/task',
  head: 'a'.repeat(40),
  files: { 'result.md': 'done' },
}
test('MA1/MA9 legacy envelopes normalize to a single unnamed head', () => {
  assert.deepEqual(parseEnvelope(JSON.stringify(good)), {
    nonce: good.nonce,
    version: 1,
    heads: [{ repo: '', branch: 'user/task', head: 'a'.repeat(40) }],
    files: { 'result.md': 'done' },
  })
})
test('MA2 planning artifacts materialize at their designated parent paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mail-artifacts-'))
  try {
    mkdirSync(join(dir, 'roles/design'), { recursive: true })
    const e = parseEnvelope(
      JSON.stringify({ ...good, files: { 'plan.md': 'plan', 'result.md': 'done', 'plan-result.json': '{}' } }),
    )
    assert.ok(!('error' in e))
    assert.equal(materialize(dir, 'design', e, false, true), '')
    assert.equal(readFileSync(join(dir, 'plan.md'), 'utf8'), 'plan')
    assert.equal(readFileSync(join(dir, 'roles/design/result.md'), 'utf8'), 'done')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('MA3/MA4 unsafe names, cross-role reviews, and invalid rounds reject the whole envelope', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mail-artifacts-'))
  try {
    for (const [role, name] of [
      ['design', '../x'],
      ['design', '/etc/x'],
      ['design', 'workers.json'],
      ['design', 'roles/exec/result.md'],
      ['exec_review', 'review/plan-round-1-request.md'],
      ['design', 'review/code-round-1-request.md'],
      ['design', 'review/plan-round-0-request.md'],
      ['design', 'review/plan-round-01-request.md'],
      ['design', 'review/plan-round-100-request.md'],
    ]) {
      assert.equal(allowedTarget(role ?? '', name ?? '', true, false), null)
      const e = parseEnvelope(
        JSON.stringify({ ...good, files: { 'result.md': 'must not write', [name ?? '']: 'bad' } }),
      )
      assert.ok(!('error' in e))
      assert.notEqual(materialize(dir, role ?? '', e, true, false), '')
      assert.equal(existsSync(join(dir, 'roles', role ?? '', 'result.md')), false)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('MA5/MA6 malformed or oversized envelopes fail closed', () => {
  for (const body of [
    'x'.repeat(262145),
    '{',
    'null',
    JSON.stringify({ ...good, version: 2 }),
    JSON.stringify({ ...good, nonce: 'abc' }),
    JSON.stringify({ ...good, head: 'bad' }),
    JSON.stringify({ ...good, branch: '' }),
    JSON.stringify({ ...good, files: [] }),
    JSON.stringify({ ...good, files: { 'result.md': 2 } }),
  ])
    assert.ok('error' in parseEnvelope(body))
  const over = parseEnvelope('x'.repeat(262145))
  assert.ok('error' in over && over.error.includes('262144'))
})

const heads = [
  { repo: 'acme/api', branch: 'user/api', head: 'a'.repeat(40) },
  { repo: 'acme/web', branch: 'user/web', head: 'b'.repeat(40) },
]

test('MA7 version 2 preserves both repository heads', () => {
  assert.deepEqual(parseEnvelope(JSON.stringify({ ...good, version: 2, heads })), {
    nonce: good.nonce,
    version: 2,
    heads,
    files: { 'result.md': 'done' },
  })
})

test('MA8 version 2 rejects missing, duplicate and malformed repository heads', () => {
  for (const invalid of [
    [],
    [heads[0], heads[0]],
    [{ ...heads[0], repo: '' }],
    [{ ...heads[0], branch: '' }],
    [{ ...heads[0], head: 'bad' }],
    [null],
  ]) {
    const result = parseEnvelope(JSON.stringify({ ...good, version: 2, heads: invalid }))
    assert.deepEqual(result, { error: 'envelope heads must name each repository once with its branch and head' })
  }
})

test('MA10 a manual task takes plan.md but not the files that only --auto reads', () => {
  assert.equal(allowedTarget('design', 'plan.md', false, true, true), 'plan.md')
  assert.equal(allowedTarget('design', 'plan-result.json', false, true, true), null)
  assert.equal(allowedTarget('design', 'auto-result.json', true, false, true), null)
  assert.equal(allowedTarget('design', 'auto-result.json', true, false), 'auto-result.json')
})
