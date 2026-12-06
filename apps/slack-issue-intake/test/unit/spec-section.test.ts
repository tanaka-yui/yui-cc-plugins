import { SPEC_SECTION_END, SPEC_SECTION_HEADING, SPEC_TEXT } from '../../lib/defaults.ts'
import { issueMarker } from '../../lib/issue-body.ts'
import { withSpecSection } from '../../lib/spec-drive.ts'

import assert from 'node:assert/strict'
import { test } from 'node:test'

const MARKER = issueMarker('C123', '1700000000.000100')
const meta = (at: string): string => SPEC_TEXT.sectionMeta.replace('{at}', at).replace('{name}', 'reporter')
const section = (at: string, summary: string): string =>
  [SPEC_SECTION_HEADING, '', meta(at), '', summary, '', SPEC_SECTION_END].join('\n')
const FIRST = section('2026-11-30T00:00:00.000Z', '## 変えること\n- 赤にする')
const SECOND = section('2026-12-01T00:00:00.000Z', '## 変えること\n- 青にする')

test('SS1 節が無ければ最後の行の印の手前に足し、何度呼んでも同じ本文になる', () => {
  const once = withSpecSection(`本文\n\n${MARKER}`, FIRST, MARKER)
  assert.equal(once, `本文\n\n${FIRST}\n\n${MARKER}`)
  assert.equal(withSpecSection(once, FIRST, MARKER), once)
})

test('SS2 2 回目の合意は節を置き換え、節の後ろに人が書き足した文を残す', () => {
  const body = `本文\n\n${FIRST}\n\n## 人の追記\n- 期限は金曜\n\n${MARKER}`
  const next = withSpecSection(body, SECOND, MARKER)
  assert.equal(next, `本文\n\n${SECOND}\n\n## 人の追記\n- 期限は金曜\n\n${MARKER}`)
  assert.equal(withSpecSection(next, SECOND, MARKER), next)
})

test('SS3 最後の行が印でなくても、印や人が書き足した文を消さない', () => {
  const body = `本文\n\n${FIRST}\n\n${MARKER}\n\n人の追記`
  const next = withSpecSection(body, SECOND, MARKER)
  assert.equal(next, `本文\n\n${SECOND}\n\n${MARKER}\n\n人の追記`)
  assert.equal(withSpecSection(next, SECOND, MARKER), next)
})

test('SS4 終わりの印が無い節は触らず、新しい節を足す', () => {
  const legacy = [SPEC_SECTION_HEADING, '', meta('2026-11-30T00:00:00.000Z'), '', '- 赤にする', '', '人の追記'].join(
    '\n',
  )
  const body = `本文\n\n${legacy}\n\n${MARKER}`
  const next = withSpecSection(body, SECOND, MARKER)
  assert.equal(next, `本文\n\n${legacy}\n\n${SECOND}\n\n${MARKER}`)
  assert.equal(withSpecSection(next, SECOND, MARKER), next)
})

test('SS5 summary に見出しと同じ行があっても、置き換える範囲は終わりの印まで', () => {
  const tricky = section('2026-11-30T00:00:00.000Z', `${SPEC_SECTION_HEADING}\n- 見出しと同じ行`)
  const body = `本文\n\n${tricky}\n\n人の追記\n\n${MARKER}`
  assert.equal(withSpecSection(body, SECOND, MARKER), `本文\n\n${SECOND}\n\n人の追記\n\n${MARKER}`)
})
