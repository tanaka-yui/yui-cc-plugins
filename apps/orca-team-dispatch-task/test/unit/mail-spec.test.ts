import { MAIL_STATUS_THREAD, renderMailSpec } from '../../lib/mail-spec.ts'

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import type { MailSpecInput } from '../../lib/mail-spec.ts'

const input = (overrides: Partial<MailSpecInput> = {}): MailSpecInput => ({
  slug: 'auto-test',
  role: 'design',
  orcaBin: 'orca',
  request: 'Entire request\n- node --test',
  plan: null,
  baseBranch: 'origin/main',
  primaryRepo: '',
  extraRepos: [],
  integration: true,
  planOnly: false,
  reviewer: null,
  reviewOf: null,
  reviewRounds: 5,
  ...overrides,
})
test('MS1-3 mail handoff is portable and carries full inputs and completion protocol', () => {
  const spec = renderMailSpec(input({ role: 'exec', plan: 'Entire plan' }))
  for (const banned of [new URL('../..', import.meta.url).pathname, '.dispatch/', '/Applications/Orca.app'])
    assert.ok(!spec.includes(banned))
  for (const text of [
    'Entire request',
    'Entire plan',
    'merge_ready: ',
    'completion-accepted: ',
    'completion-remediation: ',
    'worker_done --outcome',
  ])
    assert.ok(spec.includes(text), text)
  assert.doesNotMatch(spec, /^\s*node /m)
})
test('MS4 nonintegration roles receive no push step', () =>
  assert.ok(!renderMailSpec(input({ integration: false })).includes('git push')))
test('MS5/6/7 completion uses preamble identity, terminal peeks, and failure envelope', () => {
  const spec = renderMailSpec(input({ reviewer: 'ctx_r' }))
  for (const text of [
    'review-request: plan',
    '--task-id <task id> --dispatch-id <dispatch id> --from <handle>',
    '--outcome failed',
    '--body "$(cat <envelope file>)"',
  ])
    assert.ok(spec.includes(text), text)
  for (const line of spec
    .split('\n')
    .filter((l) => /orchestration send --type (status|merge_ready|worker_done)/.test(l)))
    assert.ok(line.includes('<ids>'), line)
  // worker_done の直前に既読にする 1 行（MS11）だけが --peek を持たない
  const checks = spec.split('\n').filter((l) => l.includes('orchestration check'))
  for (const line of checks) assert.ok(line.includes('--terminal <handle>'), line)
  assert.deepEqual(
    checks.filter((l) => !l.includes('--peek')),
    ["'orca' orchestration check --terminal <handle> --json"],
  )
  const reviewer = renderMailSpec(input({ role: 'exec_review', reviewOf: 'code', integration: false }))
  for (const text of ['review-verdict: code', 'VERDICT: ', 'abort-reviewer:']) assert.ok(reviewer.includes(text), text)
})
test('MS8 request verification commands remain executable', () =>
  assert.ok(renderMailSpec(input()).includes('Run every verification command the request lists.')))
test('MS9 code reviews name and verify the pushed head without moving reviewer HEAD', () => {
  const spec = renderMailSpec(input({ role: 'exec', reviewer: 'ctx_r' }))
  for (const text of ['branch: ', 'head: ', 'base: ']) assert.ok(spec.includes(text))
  for (const reviewOf of ['plan', 'code'] as const) {
    const review = renderMailSpec(
      input({ role: reviewOf === 'plan' ? 'design_review' : 'exec_review', reviewOf, integration: false }),
    )
    assert.ok(review.includes("Do not move your worktree's HEAD"))
    if (reviewOf === 'code')
      for (const text of ['git fetch origin +refs/heads/', 'FETCH_HEAD', 'git diff']) assert.ok(review.includes(text))
  }
})
test('MS10 only planning-only design produces structured planning decisions', () => {
  const spec = renderMailSpec(input({ planOnly: true, integration: false }))
  assert.ok(spec.includes('plan-result.json'))
  assert.ok(spec.includes('needsReview lists only'))
  assert.ok(spec.includes('{"decisions":[],"needsReview":[],"review":{"unresolved":[],"declined":[]}}'))
  assert.ok(!renderMailSpec(input()).includes('plan-result.json'))
  assert.ok(!renderMailSpec(input({ role: 'exec' })).includes('plan-result.json'))
})
// 2026-11-16 の実機: --peek で読んだ受理の返事を未読のまま worker_done を送ると、Orca が followUp の dispatch を作り
// 同じ端末で worker を起こし直した。worker_done の前に --peek の無い check で既読にさせる
test('MS11 every role reads its mail without --peek before worker_done', () => {
  for (const spec of [
    renderMailSpec(input()),
    renderMailSpec(input({ role: 'exec_review', reviewOf: 'code', integration: false })),
  ]) {
    const consume = spec.indexOf('orchestration check --terminal <handle> --json')
    assert.ok(consume > 0)
    assert.ok(consume < spec.indexOf('--type worker_done --outcome succeeded'))
    assert.ok(consume < spec.indexOf('--type worker_done --outcome failed'))
    assert.ok(spec.includes('Never send worker_done while mail is unread'))
    assert.ok(spec.includes('If that check returns mail you have not acted on'))
  }
})
// 2026-11-16 の実機: 遠くの worker（federated dispatch）は --to を付けた send を「Federated Dispatch messages route to
// their Run home」で拒まれ、レビュー役へ直接送れなかった。レビューのメールは --to 無しで親へ送り、親が相手へ転送する
test('MS12 review mail goes through the coordinator without --to, and review-unavailable ends the wait', () => {
  const requester = renderMailSpec(input({ role: 'design', planOnly: true, integration: false, reviewer: 'ctx_r' }))
  const reviewer = renderMailSpec(input({ role: 'exec_review', reviewOf: 'code', integration: false }))
  for (const spec of [requester, reviewer]) {
    assert.ok(!spec.includes('--to dispatch:'), 'no direct worker-to-worker address')
    assert.ok(!spec.includes('reply-to'))
    assert.ok(spec.includes('omit --to'))
  }
  for (const text of [
    'orchestration send --type status <ids> --thread-id orca-dispatch-mail --subject "review-request: plan round <n>"',
    'orchestration send --type status <ids> --thread-id orca-dispatch-mail --subject "abort-reviewer: done"',
    'review-unavailable: plan round <n>',
  ])
    assert.ok(requester.includes(text), text)
  assert.ok(
    reviewer.includes(
      'orchestration send --type status <ids> --thread-id orca-dispatch-mail --subject "review-verdict: code round <n>"',
    ),
    'verdict via coordinator',
  )
})

// Orca 1.4.316 は、稼働中の worker が自分の親へ送る --type status を --thread-id が無いと
// タスクのメモとして記録するだけで、メールとして届けない（2026-12-21 の実機。手元と Mac 2 の両方）
test('MS17 every status a worker sends to its coordinator carries --thread-id', () => {
  const specs = [
    renderMailSpec(input({ role: 'design', planOnly: true, integration: false, reviewer: 'ctx_r' })),
    renderMailSpec(input({ role: 'exec', plan: 'Entire plan', reviewer: 'ctx_r' })),
    renderMailSpec(input({ role: 'design_review', reviewOf: 'plan', integration: false })),
    renderMailSpec(input({ role: 'exec_review', reviewOf: 'code', integration: false })),
  ]
  for (const spec of specs) {
    const sends = spec.split('\n').filter((line) => line.includes('orchestration send --type status'))
    assert.ok(sends.length > 0)
    for (const line of sends) assert.ok(line.includes('<ids> --thread-id orca-dispatch-mail '), line)
  }
})

const multi = {
  primaryRepo: 'acme/api',
  extraRepos: [{ repo: 'acme/web', worktreePath: '/work/web', branch: 'user/web', baseBranch: 'origin/develop' }],
}

test('MS13 every worktree is checked, pushed and included in a version 2 envelope', () => {
  const spec = renderMailSpec(input({ ...multi, role: 'exec' }))
  for (const part of [
    'This task spans 2 repositories',
    'acme/api',
    '/work/web',
    'user/web',
    'origin/develop',
    'git -C',
    '"version":2',
    'heads',
  ]) {
    assert.ok(spec.includes(part), part)
  }
  assert.ok(spec.includes("git -C '/work/web' push origin HEAD:refs/heads/user/web"))
})

test('MS14 code review requests identify each repository, head and base', () => {
  const spec = renderMailSpec(input({ ...multi, role: 'exec', reviewer: 'ctx_r' }))
  assert.ok(spec.includes('repo: acme/api\nbranch:'))
  assert.ok(spec.includes('repo: acme/web\nbranch:'))
  assert.ok(spec.includes('base: origin/develop'))
})

test('MS15 reviewer fetches each repository in its own worktree', () => {
  const spec = renderMailSpec(input({ ...multi, role: 'exec_review', reviewOf: 'code', integration: false }))
  for (const part of [
    "git -C '/work/web' fetch origin +refs/heads/<branch>",
    "git -C '/work/web' rev-parse FETCH_HEAD",
    "git -C '/work/web' diff <base>...FETCH_HEAD",
    "git -C '/work/web' worktree add --detach",
  ]) {
    assert.ok(spec.includes(part), part)
  }
})

// 3.35.1 で --thread-id（MS17）と、それを外させない 2 行を足したので値を取り直した（それ以外の差分が無いことは確認済み）
test('MS16 legacy instructions remain byte-for-byte identical for every role', () => {
  const cases: Array<[Partial<MailSpecInput>, string]> = [
    [{}, 'e41347187ba74db6784a231176b95c2dd152425002b1e5256bec4d5a3e576bd3'],
    [
      { planOnly: true, integration: false, reviewer: 'ctx_r' },
      '8e9b34d7e07447630085dc5145f483f9eec0bd5ce4f207799f37ee3afef05739',
    ],
    [
      { role: 'exec', plan: 'Entire plan', reviewer: 'ctx_r' },
      '84b881962600b800b5fdb299823f3fb6bb83a3f284093b37957fe9d810db9661',
    ],
    [
      { role: 'design_review', reviewOf: 'plan', integration: false },
      'ffbab33b097e9409a1373cfd06dc6aa1e56e569169484d047086ae28222361ad',
    ],
    [
      { role: 'exec_review', reviewOf: 'code', integration: false },
      'f090a154b4a61e8e6b6cc5eb49592143bcba1f6b4262ee5f729f6cfb1bdc47af',
    ],
  ]
  for (const [overrides, hash] of cases) {
    assert.equal(
      createHash('sha256')
        .update(renderMailSpec(input(overrides)))
        .digest('hex'),
      hash,
    )
  }
})

// MS16 と同じ 5 通り
const ROLE_CASES: Array<Partial<MailSpecInput>> = [
  {},
  { planOnly: true, integration: false, reviewer: 'ctx_r' },
  { role: 'exec', plan: 'Entire plan', reviewer: 'ctx_r' },
  { role: 'design_review', reviewOf: 'plan', integration: false },
  { role: 'exec_review', reviewOf: 'code', integration: false },
]

test('MS18 manual instructions carry nothing that only --auto reads', () => {
  for (const overrides of ROLE_CASES) {
    const text = renderMailSpec(input({ ...overrides, manual: true }))
    for (const word of ['auto-result.json', 'plan-result.json', 'needsReview', 'envFailure'])
      assert.equal(text.includes(word), false, `${overrides.role} ${word}`)
    assert.ok(text.includes('record the choice and its reason in result.md'))
    assert.ok(text.includes(`--thread-id ${MAIL_STATUS_THREAD}`))
  }
})
test('MS19 a manual planner never shortens plan.md', () => {
  const plan = renderMailSpec(input({ planOnly: true, integration: false, manual: true }))
  assert.ok(plan.includes('Never shorten or\nsummarize plan.md'))
  assert.equal(plan.includes('summarize long'), false)
  assert.equal(renderMailSpec(input({ manual: true })).includes('summarize plan.md'), false)
})
// 依頼ファイルは plan の全文の写しで、読むのは --auto の tick だけ。手動では大きさで諦める前に外させる
test('MS20 a manual planner drops its review request files before it gives up on the size', () => {
  const planner = { planOnly: true, integration: false, manual: true }
  const reviewed = renderMailSpec(input({ ...planner, reviewer: 'ctx_r' }))
  const drop = reviewed.indexOf('first leave every review/plan-round-<n>-request.md out of the envelope')
  assert.ok(drop > 0)
  assert.ok(drop < reviewed.indexOf('If result.md and the whole plan.md alone still do not fit'))
  assert.ok(reviewed.includes('as an exception to adding every required artifact'))
  assert.ok(reviewed.includes('Never shorten or\nsummarize plan.md'))
  assert.equal(renderMailSpec(input(planner)).includes('-request.md'), false)
})
// orca-stop.ts がレビュー役を止めたとき、相方に届くのは round の無い `review-skipped:`。これで待機を抜けないと永久に待つ
test('MS21 a manual requester stops waiting for a verdict on review-skipped too', () => {
  for (const requester of [
    { role: 'design' as const, planOnly: true, integration: false, prefix: 'plan' },
    { role: 'design' as const, prefix: 'plan' },
    { role: 'exec' as const, plan: 'the plan', prefix: 'code' },
  ]) {
    const { prefix, ...overrides } = requester
    const text = renderMailSpec(input({ ...overrides, reviewer: 'ctx_r', manual: true }))
    assert.ok(
      text.includes(
        `Wait using step 6 for review-verdict: ${prefix} round <n>, review-unavailable: ${prefix} round <n>, or review-skipped: with any text\nafter it.`,
      ),
      prefix,
    )
    assert.ok(
      text.includes('If sending fails, or review-unavailable or review-skipped arrives, review was not delivered'),
    )
    assert.ok(text.includes('or the verdict, review-unavailable or review-skipped of step 8'))
    assert.equal(renderMailSpec(input({ ...overrides, reviewer: 'ctx_r' })).includes('review-skipped'), false)
  }
})

test('MS22 light instructions add the working rules, and only rounds asks for reports between requests', () => {
  const plain = renderMailSpec(input({ manual: true }))
  const once = renderMailSpec(input({ manual: true, light: 'once' }))
  const rounds = renderMailSpec(input({ manual: true, light: 'rounds' }))
  for (const text of [
    'You may use subagents',
    '.claude/agents/',
    "the repository's review subagent",
    'one subagent that did not write the change',
    'several heavy checks',
  ]) {
    assert.equal(plain.includes(text), false, text)
    assert.ok(once.includes(text), text)
    assert.ok(rounds.includes(text), text)
  }
  assert.equal(once.includes('round-ready'), false)
  for (const text of [
    '--subject "round-ready: <nonce>"',
    'next-request: <nonce>',
    'round-remediation: <nonce>',
    'finish-request: <nonce>',
    '5. Only after a finish-request.',
  ])
    assert.ok(rounds.includes(text), text)
  const send = rounds.split('\n').find((line) => line.includes('round-ready: <nonce>'))
  assert.ok(send?.includes(`--thread-id ${MAIL_STATUS_THREAD}`))
  // 前の nonce の next-request は依頼として残り、失敗の終わり方は 1 つの依頼には使わない
  for (const text of ['except a next-request that R4 tells you', 'report the round as R2 says instead']) {
    assert.ok(rounds.includes(text), text)
    assert.equal(once.includes(text), false, text)
  }
  // 遠くの担当は、親のマシンのスクリプトも path も使えない
  assert.doesNotMatch(rounds, /^\s*node /m)
  assert.equal(rounds.includes('.dispatch/'), false)
})
