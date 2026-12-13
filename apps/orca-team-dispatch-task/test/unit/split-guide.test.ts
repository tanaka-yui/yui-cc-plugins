import { coordinate, renderSplitGuide, reviewDivision } from '../../lib/split-guide.ts'

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

const fingerprint = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16)

// 重さ無しの指示を意図して変えたら、基準値を取り直す。
test('手順書の分割条件は設計役への条件と同じで、尋ね方だけを選ぶ', () => {
  for (const askVia of ['terminal', 'parent']) {
    const guide = renderSplitGuide({
      slug: 's',
      branch: 'orca/s',
      dir: '/tmp/s',
      roleDir: '/tmp/s/roles/exec',
      plan: '/tmp/s/plan.md',
      orcaBin: '/bin/orca',
      script: (name) => `/plugin/${name}`,
      askVia,
      askWaitMs: 1800000,
    })
    assert.equal(fingerprint(guide), askVia === 'terminal' ? '486727d050e2eea1' : '3bccef1b9a73f69d')
    assert.doesNotMatch(guide, /undefined|\$\{/)
    assert.equal(guide.match(/^## /gm)?.length, 7)
    assert.equal(guide.includes('orchestration ask --question'), askVia === 'parent')
    assert.equal(guide.includes('awaiting-user.ts'), askVia === 'terminal')
    assert.equal(guide.includes('answered yet: run step 4 once'), askVia === 'terminal')
  }
})

test('進行役とレビュー役の範囲を伝える', () => {
  const guide = coordinate({ guide: '/tmp/guide.md', division: '/tmp/division.md' })
  assert.match(guide, /You coordinate this task\. You do not build it/)
  for (const text of [
    '/tmp/guide.md',
    '/tmp/division.md',
    'Start no part before the user has agreed',
    'Neither line is from the user',
    'SUB-DISPATCH',
    '--parts-of',
  ])
    assert.ok(guide.includes(text), text)
  const reviewer = reviewDivision('/tmp/division.md')
  for (const text of [
    'You review twice',
    '/tmp/division.md',
    'files do not overlap',
    'shared types and formats',
    'dependencies are ordered',
    'verification command',
    'merged whole',
    'full diff',
  ])
    assert.ok(reviewer.includes(text), text)
})
