import { type CommentInput, limitBreakdown, renderComment } from '../../lib/auto-comment.ts'
import { FEATURE_LABEL, MANAGED_LABELS, PRIORITY_LABELS } from '../../lib/status.ts'

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const pr = (repo: string, number: number) => ({ repo, number, url: `https://github.com/${repo}/pull/${number}` })
const inputs: CommentInput[] = [
  {
    event: 'judged',
    generation: 1,
    reason: '対象リポジトリが 3 つあり、API の形を変える必要があります。',
    limitMinutes: 180,
  },
  { event: 'started', generation: 1, limitMinutes: 60, branch: 'auto/issue-42' },
  {
    event: 'needs-review',
    generation: 1,
    prs: [pr('acme/app', 101)],
    decisions: ['エラー時は 400 ではなく 422 を返すようにした', '既存の設定値は移行せず、既定値を使う'],
  },
  {
    event: 'partial-merge',
    generation: 1,
    mergedPrs: [pr('acme/api', 55)],
    unmergedPrs: [{ ...pr('acme/web', 77), why: 'CI が失敗' }],
  },
  {
    event: 'ai-merged',
    generation: 1,
    prs: [pr('acme/app', 102)],
    summary: 'ログイン画面でパスワードの空白を取り除くようにした。',
  },
  { event: 'human-merged', generation: 1, prs: [pr('acme/app', 101)] },
  { event: 'failed', generation: 2, reason: 'worker が失敗を報告しました。', branch: 'auto/issue-42', pushed: true },
  { event: 'stalled', generation: 1, elapsedMinutes: 45, limitMinutes: 60 },
  { event: 'auto-ready', generation: 1, reason: '文言の誤字を直すだけの明確な修正です。', limitMinutes: 30 },
  { event: 'needs-base', generation: 1, candidates: ['main', 'develop'], fallback: 'main' },
  {
    event: 'over-estimate',
    generation: 1,
    notice: 1,
    elapsedMinutes: 61,
    limitMinutes: 60,
    facts: [
      '役の状態: design は working',
      '変更: acme/app のブランチ auto/issue-42 にコミット 2 件・変更したファイル 5 件',
      '最後に動いた時刻: 3 分前',
    ],
    advice: '続ける（最後に動いてから 3 分で、まだ進んでいます）',
    nextMinutes: 120,
    stopMinutes: 180,
  },
  { event: 'estimate-extended', generation: 1, limitMinutes: 60 },
  {
    event: 'estimate-stopped',
    generation: 1,
    reason: '見積もり時間の 3 倍（経過 180 分）を過ぎても返事がありませんでした。',
    elapsedMinutes: 181,
    limitMinutes: 60,
    facts: [
      '役の状態: design は working',
      '変更: acme/app のブランチ auto/issue-42 にコミット 2 件・変更したファイル 5 件',
      '最後に動いた時刻: 95 分前',
    ],
    prs: [pr('acme/app', 103)],
    branch: 'auto/issue-42',
    pushed: true,
    advice:
      'worker が途中で止まっていた可能性があります。AI に続けさせるときは Issue を Ready に戻してください（このブランチから続けます）。人が仕上げるときは draft PR を引き取ってください。',
  },
  {
    event: 'needs-spec',
    generation: 2,
    reason: '画面の文言が未確定',
    questions: ['ボタンの文言', '表示する期間'],
  },
]
const fixtures: Array<{ event: string; status: string; body: string }> = JSON.parse(
  readFileSync(new URL('../fixtures/orca-auto-comments.json', import.meta.url), 'utf8'),
)
for (const [index, input] of inputs.entries()) {
  test(`AC1 ${input.event}`, () => {
    assert.deepEqual(renderComment(input), { status: fixtures[index]?.status, body: fixtures[index]?.body })
  })
}
test('AC2 needs-review requires reason or decisions', () =>
  assert.throws(() => renderComment({ event: 'needs-review', generation: 1 })))
test('AC3 markers and multiline content cannot forge a marker', () => {
  const body = renderComment({ event: 'judged', generation: 1, reason: '<!--x-->\nnext' }).body
  assert.ok(body.includes('＜!--x--＞ next'))
  assert.equal(body.match(/<!--/g)?.length, 1)
})
test('shared managed and category labels', () => {
  assert.deepEqual(MANAGED_LABELS, ['from-slack', 'slack-thread'])
  assert.deepEqual(Object.values(PRIORITY_LABELS), [
    'priority: critical',
    'priority: high',
    'priority: middle',
    'priority: low',
  ])
  assert.equal(FEATURE_LABEL, 'feature')
})

test('AC4 stalled reasons are included without changing the shared marker', () => {
  const result = renderComment({
    event: 'stalled',
    generation: 1,
    reason: 'Mac M2max につながりません',
    elapsedMinutes: 61,
    limitMinutes: 60,
  })
  assert.ok(result.body.includes('理由: Mac M2max につながりません'))
  assert.ok(result.body.endsWith('<!-- orca-auto:in-progress:1:stalled -->'))
})

test('AC5 repository branches are listed for started and failed without changing legacy comments', () => {
  const branches = [
    { repo: 'acme/api', branch: 'user/a' },
    { repo: 'acme/web', branch: 'user/b' },
  ]
  assert.ok(
    renderComment({ event: 'started', generation: 1, branches }).body.includes(
      'ブランチ: `user/a`（acme/api）、`user/b`（acme/web）',
    ),
  )
  for (const pushed of [true, false]) {
    assert.ok(
      renderComment({ event: 'failed', generation: 1, branches, pushed }).body.includes(
        `ブランチ: \`user/a\`（acme/api）、\`user/b\`（acme/web）${pushed ? '（push 済み）' : '（push できていません）'}`,
      ),
    )
  }
})

test('AC6 review points and decisions are separate, ordered and sanitized', () => {
  const body = renderComment({
    event: 'needs-review',
    generation: 1,
    reason: '理由',
    reviewPoints: ['確認\n<!--x-->'],
    decisions: ['記録'],
  }).body
  assert.ok(body.includes('理由: 理由\n\n確認してほしい点:\n- 確認 ＜!--x--＞\n\nAI が決めた点:\n- 記録'))
  assert.ok(body.endsWith('<!-- orca-auto:in-review:1:needs-review -->'))
  assert.doesNotThrow(() => renderComment({ event: 'needs-review', generation: 1, reviewPoints: ['確認'] }))
})

test('AC7 merged and partially merged comments retain decisions without changing empty inputs', () => {
  for (const event of ['ai-merged', 'partial-merge'] as const) {
    const index = inputs.findIndex((i) => i.event === event)
    const input = inputs[index]
    assert.ok(input)
    const body = renderComment({ ...input, decisions: ['記録'] }).body
    assert.ok(body.includes('\n\nAI が決めた点:\n- 記録\n\n<!--'))
    assert.equal(body.split('\n').at(-1), fixtures[index]?.body.split('\n').at(-1))
    assert.equal(renderComment({ ...input, decisions: [] }).body, fixtures[index]?.body)
  }
})

test('AC8 effective limits show relay allowance while zero preserves shared comments', () => {
  assert.ok(
    renderComment({ event: 'started', generation: 1, limitMinutes: 60, relayMinutes: 55 }).body.includes(
      '見積もり時間: 115 分（作業 60 分 + 取り次ぎ 55 分）',
    ),
  )
  assert.ok(
    renderComment({
      event: 'stalled',
      generation: 1,
      elapsedMinutes: 61,
      limitMinutes: 60,
      relayMinutes: 55,
    }).body.includes('経過時間: 61 分 / 見積もり時間: 115 分（作業 60 分 + 取り次ぎ 55 分）'),
  )
  assert.ok(
    renderComment({ event: 'judged', generation: 1, limitMinutes: 240, relayMinutes: 125 }).body.includes(
      '見積もり時間: 365 分（作業 240 分 + 取り次ぎ 125 分）',
    ),
  )
  for (const event of ['judged', 'started', 'stalled']) {
    const index = inputs.findIndex((i) => i.event === event)
    const input = inputs[index]
    assert.ok(input)
    assert.equal(renderComment({ ...input, relayMinutes: 0 }).body, fixtures[index]?.body)
  }
  assert.equal(limitBreakdown(60, 0), '')
})

test('AC9 needs-base は Backlog のコメントで、マーカーの slug は backlog', () => {
  const index = inputs.findIndex((i) => i.event === 'needs-base')
  assert.equal(index, 9)
  const result = renderComment({
    event: 'needs-base',
    generation: 3,
    candidates: ['main', 'develop'],
    fallback: 'main',
  })
  assert.equal(result.status, 'backlog')
  assert.ok(result.body.endsWith('<!-- orca-auto:backlog:3:needs-base -->'))
  assert.ok(result.body.includes('`base:main` か `base:develop` のどちらかのラベルを付けてください'))
  assert.ok(result.body.includes('ラベルを付けずに Ready に戻すと main で進めます。'))
})

test('AC10 戻しの PR と失敗は merged の本文に行を足し、無ければ今と同じ本文', () => {
  const backPrs = [{ repo: 'o/a', url: 'https://github.com/o/a/pull/9' }]
  const backFailures = [{ repo: 'o/b', why: '差分がありません\n<!--x-->' }]
  for (const event of ['human-merged', 'ai-merged'] as const) {
    const index = inputs.findIndex((i) => i.event === event)
    const input = inputs[index]
    assert.ok(input)
    assert.equal(renderComment({ ...input, backPrs: [], backFailures: [] }).body, fixtures[index]?.body)
    const body = renderComment({ ...input, backPrs, backFailures }).body
    assert.ok(body.includes('o/a へ取り込む PR: https://github.com/o/a/pull/9'), event)
    assert.ok(body.includes('o/b へ取り込む PR を作れませんでした: 差分がありません ＜!--x--＞'), event)
    assert.ok(body.endsWith(`<!-- orca-auto:testing:1:${event} -->`), event)
    assert.equal(body.match(/<!--/g)?.length, 1, event)
  }
})

test('AC11 the auto-ready comment says AI may merge only when autoMerge is on', () => {
  const input = { event: 'auto-ready', generation: 1, limitMinutes: 30 } as const
  assert.ok(renderComment(input).body.includes('PR は人が確認してから merge します。'))
  const merged = renderComment({ ...input, autoMerge: true }).body
  assert.ok(merged.includes('条件がそろえば AI が merge します。'))
  assert.ok(!merged.includes('人が確認してから'))
})

test('AC12 needs-base says why, how a source picks the answer up, and the fallback per repository', () => {
  const base: CommentInput = {
    event: 'needs-base',
    generation: 1,
    candidates: ['main', 'develop'],
    fallback: 'develop',
  }
  const manual = renderComment({ ...base, why: '`base:main` と `base:develop` が両方付いています', pick: 'Todo' }).body
  assert.ok(
    manual.startsWith('向き先のブランチを決められませんでした（`base:main` と `base:develop` が両方付いています）。'),
  )
  assert.ok(manual.includes('ラベルを付けたあと Todo に戻すと、その向き先で進めます。'), manual)
  assert.ok(manual.includes('ラベルを付けずに Todo に戻すと develop で進めます。'), manual)
  const auto = renderComment({ ...base, pick: 'Ready', autoReadySource: true }).body
  assert.ok(auto.includes('ラベルを付けると、その向き先で自動で進めます。'), auto)
  assert.ok(!auto.includes('ラベルを付けたあと'), auto)
  const two = renderComment({
    ...base,
    pick: 'Ready',
    fallbacks: [
      { repo: 'acme/api', branch: 'develop' },
      { repo: 'acme/web', branch: 'main' },
    ],
  }).body
  assert.ok(two.includes('ラベルを付けずに Ready に戻すと acme/api は develop、acme/web は main で進めます。'), two)
})

test('AC13 needs-spec lists the questions and ends with the backlog marker', () => {
  const result = renderComment({
    event: 'needs-spec',
    generation: 2,
    reason: '画面の文言が未確定',
    questions: ['ボタンの文言', '表示する期間\n<!--x-->'],
  })
  assert.equal(result.status, 'backlog')
  assert.ok(result.body.startsWith('**仕様を確認させてください**'), result.body)
  assert.ok(result.body.includes('判定の理由: 画面の文言が未確定'), result.body)
  assert.ok(result.body.includes('1. ボタンの文言'), result.body)
  assert.ok(result.body.includes('2. 表示する期間 ＜!--x--＞'), result.body)
  assert.ok(result.body.includes('Slack のスレッドでボットにメンションして答えてください'), result.body)
  assert.ok(result.body.includes('この Issue のコメントで答えてから Ready に戻しても進められます'), result.body)
  assert.equal(result.body.split('\n').at(-1), '<!-- orca-auto:backlog:2:needs-spec -->')
  assert.equal(result.body.match(/<!--/g)?.length, 1)
})
