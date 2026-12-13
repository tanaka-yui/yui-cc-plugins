import { asksSplit, BUILDING_FILE, plansOnly, weightOf } from '../../lib/weight.ts'

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('WG1: 重さを読み、実装の開始前だけ設計だけとして扱う', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'weight-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const workers = join(dir, 'workers.json')
  const building = join(dir, BUILDING_FILE)

  for (const weight of ['configured', 'discuss', 'design-only'] as const) assert.equal(asksSplit(weight), true)
  for (const weight of ['', 'light'] as const) assert.equal(asksSplit(weight), false)
  assert.equal(weightOf(dir), '')
  for (const value of ['{"weight":"heavy"}', '{broken']) {
    writeFileSync(workers, value)
    assert.equal(weightOf(dir), '')
  }
  writeFileSync(workers, '{"weight":"design-only","roles":{"exec":{"agent":"codex"}}}')
  assert.equal(weightOf(dir), 'design-only')
  assert.equal(plansOnly(dir), true)
  writeFileSync(building, '{broken')
  assert.equal(plansOnly(dir), false)
  rmSync(building)
  for (const role of ['exec', 'exec_review']) {
    writeFileSync(workers, JSON.stringify({ weight: 'design-only', roles: { [role]: { dispatch: 'ctx_x' } } }))
    assert.equal(plansOnly(dir), false)
  }
  writeFileSync(workers, '{"weight":"configured"}')
  assert.equal(plansOnly(dir), false)
})
