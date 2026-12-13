import { partsSection, renderSplitGuide } from '../../lib/split-guide.ts'

import assert from 'node:assert/strict'
import { test } from 'node:test'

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
    assert.doesNotMatch(guide, /undefined|\$\{/)
    assert.equal(guide.match(/^## /gm)?.length, 7)
    const section = partsSection('/tmp/s/plan.md')
    assert.ok(guide.includes(section.slice(section.indexOf('For each part give:')).trim()))
    assert.equal(guide.includes('orchestration ask --question'), askVia === 'parent')
    assert.equal(guide.includes('awaiting-user.ts'), askVia === 'terminal')
    assert.equal(guide.includes('answered yet: run step 4 once'), askVia === 'terminal')
  }
})
