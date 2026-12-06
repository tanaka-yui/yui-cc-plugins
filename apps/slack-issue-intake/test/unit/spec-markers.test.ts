import { parseSpecMarker, specCancelMarker, specReadyMarker } from '../../lib/spec-markers.ts'

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

test('SM1 印を作って読み戻せる', () => {
  assert.deepEqual(parseSpecMarker(`本文\n\n${specReadyMarker('C123', '1700000000.000100')}`), {
    kind: 'ready',
    channel: 'C123',
    ts: '1700000000.000100',
  })
  assert.deepEqual(parseSpecMarker(`本文\n\n${specCancelMarker('C123', '1700000000.000100')}`), {
    kind: 'cancel',
    channel: 'C123',
    ts: '1700000000.000100',
  })
})

test('SM2 最後の行でなければ読まない・cancel を ready と取り違えない', () => {
  assert.equal(parseSpecMarker(`${specReadyMarker('C123', '1700000000.000100')}\n\nあとの文`), null)
  assert.equal(parseSpecMarker('本文だけ'), null)
  assert.equal(parseSpecMarker(`本文\n${specCancelMarker('C123', '1700000000.000100')}\n\n`)?.kind, 'cancel')
})

test('SM3 fixture の例を読める', () => {
  const fixture: { ready: string; cancel: string } = JSON.parse(
    readFileSync(join(import.meta.dirname, '../fixtures/intake-spec-ready.json'), 'utf8'),
  )
  assert.deepEqual(parseSpecMarker(fixture.ready), { kind: 'ready', channel: 'C0123ABCD', ts: '1764460800.000100' })
  assert.deepEqual(parseSpecMarker(fixture.cancel), { kind: 'cancel', channel: 'C0123ABCD', ts: '1764460800.000100' })
})
