import { roleNames } from '../../lib/config.ts'
import { coordinate, renderSplitGuide, reviewDivision } from '../../lib/split-guide.ts'

import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { PartConfig } from '../../lib/parts.ts'

const partsOf = (phase_b: string): PartConfig => ({
  review_mode: 'on',
  phase_b,
  setup: 'skip',
  roles: Object.fromEntries(roleNames('on', phase_b).map((role) => [role, { agent: 'codex' }])),
})
const input = {
  slug: 's',
  branch: 'orca/s',
  dir: '/tmp/s',
  roleDir: '/tmp/s/roles/design',
  division: '/tmp/s/division.md',
  orcaBin: '/bin/orca',
  script: (name: string) => `/plugin/${name}`,
  askWaitMs: 1800000,
}
const HEADINGS = [
  '## 1. See what exists',
  '## 2. Write the division',
  "## 3. Get the user's OK",
  '## 4. Start a part',
  '## 5. Wait',
  '## 6. Merge a finished part',
  '## 7. Corrections and failures',
  '## 8. Finish',
  '## Asking the user',
]

test('手順書は尋ね方・レビュー・実装の段の有無に合わせる', () => {
  for (const askVia of ['terminal', 'parent']) {
    for (const reviewed of [true, false]) {
      for (const phaseB of ['on', 'off']) {
        const guide = renderSplitGuide({ ...input, askVia, reviewed, parts: partsOf(phaseB) })
        assert.doesNotMatch(guide, /undefined|\$\{/)
        assert.deepEqual(guide.match(/^## .*/gm), HEADINGS)
        assert.equal(guide.includes('--phase exec'), phaseB === 'on')
        assert.equal(guide.includes('review-plan: round'), reviewed)
        assert.equal(guide.includes('merged whole <commit>'), reviewed)
        assert.equal(guide.includes('review-state.ts'), reviewed)
        assert.equal(guide.includes('orchestration ask --question'), askVia === 'parent')
        assert.equal(guide.includes('awaiting-user.ts'), askVia === 'terminal')
        assert.equal(
          guide.includes('Your other instructions may name the only places where you end a turn to wait'),
          askVia === 'terminal',
        )
        assert.equal(guide.includes('The answer is the next message typed into this terminal'), askVia === 'terminal')
        for (const words of [
          'No file may belong to two parts',
          'Run one start command at a time',
          'Nested worker depth',
          'Do not build it yourself',
          '--at-once',
          '--add',
          'record every slug with a section in /tmp/s/division.md',
          'Never send a message to a part that has finished',
          'Leave any worktree from a failed start in place',
          'finish any stop still marked',
        ]) {
          assert.ok(guide.includes(words), words)
        }
      }
    }
  }
})

test('OK の記録と分け方が同じなら尋ね直さず、違えば聞き直す', () => {
  const [, first = ''] = renderSplitGuide({ ...input, askVia: 'terminal', reviewed: true, parts: partsOf('on') }).split(
    /^## /m,
  )
  for (const words of [
    'division.json',
    'the user has already agreed',
    "a change is waiting for the user's answer",
    'the user dropped it',
  ]) {
    assert.ok(first.includes(words), words)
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
