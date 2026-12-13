import { coordinateParts, partsSection, renderSplitGuide, reviewParts } from '../../lib/split-guide.ts'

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
    const section = partsSection('/tmp/s/plan.md')
    assert.ok(guide.includes(section.slice(section.indexOf('For each part give:')).trim()))
    assert.equal(guide.includes('orchestration ask --question'), askVia === 'parent')
    assert.equal(guide.includes('awaiting-user.ts'), askVia === 'terminal')
    assert.equal(guide.includes('answered yet: run step 4 once'), askVia === 'terminal')
  }
})

test('重さ無しの分割指示が変わらない', () => {
  const plan = '/tmp/s/plan.md'
  const sections = partsSection(plan) + reviewParts() + coordinateParts('/tmp/s/split-guide.md', plan)
  assert.equal(fingerprint(sections), 'f882eb6a157f1be0')
})
