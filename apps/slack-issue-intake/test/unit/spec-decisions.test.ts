import { SLACK_TEXT_MAX, SPEC_MENTION_RESERVE_CHARS, SPEC_SUMMARY_MAX_CHARS } from '../../lib/defaults.ts'
import { confirmPostText, validateSpecDecisions } from '../../lib/spec-decisions.ts'

import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { SpecTalkRow } from '../../lib/db.ts'
import type { Json } from '../../lib/json.ts'
import type { SpecWorkItem } from '../../lib/spec-work.ts'
import type { WorkFile } from '../../lib/work.ts'

const KEY = 'o/r#7'
const spec = (patch: Partial<SpecWorkItem> = {}): SpecWorkItem => ({
  key: KEY,
  status: 'Ready_Eng',
  issue: { repo: 'o/r', number: 7, title: 'T', body: 'B' },
  judgeReason: '受け入れ条件がありません',
  thread: [],
  latestMention: { name: '起票者', text: 'OK' },
  confirmed: '前のまとめ',
  approverName: '起票者',
  latestFromApprover: true,
  roundsAnswered: 1,
  knowledge: {
    repo: 'o/r',
    index: null,
    faq: null,
    docs: null,
    commit: 'c'.repeat(40),
    builtAt: null,
    stale: false,
    files: ['docs/a.md'],
    code: null,
    codeFiles: null,
  },
  ...patch,
})
const work = (item: SpecWorkItem | null): WorkFile => ({
  runId: 'r-1',
  createdAt: '2026-11-30T00:00:00.000Z',
  items: [],
  specs: item ? [item] : [],
})
const row = (patch: Partial<SpecTalkRow> = {}): SpecTalkRow => ({
  repo: 'o/r',
  issueNumber: 7,
  channel: 'C1',
  threadTs: '1.0',
  state: 'pending',
  approverId: 'U1',
  latestTs: '3.0',
  latestUser: 'U1',
  collectedTs: '3.0',
  rounds: 1,
  summary: '前のまとめ',
  confirmTs: '2.0',
  fromStatus: 'Ready_Eng',
  agreedTs: null,
  agreedName: null,
  step: null,
  stepAt: null,
  attempts: 0,
  lastError: null,
  updatedAt: '2026-11-30T00:00:00.000Z',
  ...patch,
})
const check = (decision: Json, item: SpecWorkItem = spec(), current: SpecTalkRow | null = row()) =>
  validateSpecDecisions({ runId: 'r-1', decisions: [], specs: [decision] }, work(item), (key) =>
    key === KEY ? current : null,
  )
const errors = (r: ReturnType<typeof check>): string[] => (r.ok ? [] : r.errors)
const confirm = { key: KEY, action: 'confirm', message: '前置き', summary: '## 仕様\n- A' }
const ready = { key: KEY, action: 'ready' }

test('SPK-D1 Backlog の item に confirm は使えない', () => {
  assert.ok(check(confirm).ok)
  assert.ok(errors(check(confirm, spec({ status: 'Backlog', judgeReason: null }))).some((e) => e.includes('confirm')))
  // judgeReason が無い・空白だけの Ready_Eng も同じ
  for (const judgeReason of [null, '', '  \n'])
    assert.ok(errors(check(confirm, spec({ judgeReason }))).some((e) => e.includes(`key=${KEY}`)))
})

test('SPK-D2 confirming でない行に ready は使えない', () => {
  const r = check({ ...ready, message: '無視される' })
  assert.deepEqual(r.ok && r.value, [{ key: KEY, action: 'ready' }])
  assert.ok(!check(ready, spec(), row({ summary: null })).ok)
  assert.ok(!check(ready, spec(), row({ state: 'waiting' })).ok)
  assert.ok(!check(ready, spec(), null).ok)
  // Ready_Eng から出したまとめは、今が Backlog なら使えない
  assert.ok(!check(ready, spec({ status: 'Backlog' })).ok)
  for (const judgeReason of [null, ' '])
    assert.ok(errors(check(ready, spec({ judgeReason }))).some((e) => e.includes('ready')))
})

test('SPK-D3 最新のメンションが合意できる人でなければ ready は使えない', () => {
  assert.ok(errors(check(ready, spec({ latestFromApprover: false }))).some((e) => e.includes('ready')))
})

test('SPK-D4 collect のあとに新しいメンションが来ていれば ready は使えない', () => {
  assert.ok(errors(check(ready, spec(), row({ latestTs: '4.0' }))).some((e) => e.includes('ready')))
  assert.ok(!check(ready, spec(), row({ collectedTs: null })).ok)
})

test('SPK-D10 まとめの投稿より前に書かれたメンションには ready を使えない', () => {
  assert.ok(errors(check(ready, spec(), row({ confirmTs: '3.0' }))).some((e) => e.includes('ready')))
  assert.ok(errors(check(ready, spec(), row({ confirmTs: '3.5' }))).some((e) => e.includes('ready')))
  assert.ok(errors(check(ready, spec(), row({ confirmTs: null }))).some((e) => e.includes('ready')))
  assert.ok(check(ready, spec(), row({ confirmTs: '2.999999' })).ok)
})

test('SPK-D5 伏せ字になる summary・長すぎる summary は断る', () => {
  const masked = errors(check({ ...confirm, summary: 'token xoxb-123-abc' }))
  assert.ok(masked.some((e) => e.includes('summary')))
  // SPEC_SUMMARY_MAX_CHARS を超える
  const long = errors(check({ ...confirm, summary: 'x'.repeat(SPEC_SUMMARY_MAX_CHARS + 1) }))
  assert.ok(long.some((e) => e.includes(String(SPEC_SUMMARY_MAX_CHARS))))
  // 上限の内でも、Slack の投稿（前置き + summary + 締めの行）が SLACK_TEXT_MAX を超えれば断る
  const room = SLACK_TEXT_MAX - SPEC_MENTION_RESERVE_CHARS - confirmPostText(confirm.message, '').length
  assert.ok(room > 0 && room < SPEC_SUMMARY_MAX_CHARS)
  assert.ok(check({ ...confirm, summary: 'x'.repeat(room) }).ok)
  const slack = errors(check({ ...confirm, summary: 'x'.repeat(room + 1) }))
  assert.ok(slack.some((e) => e.includes('Slack')))
  assert.ok(!slack.some((e) => e.includes(String(SPEC_SUMMARY_MAX_CHARS))))
  // 伏せ字のエスケープで伸びる分も数える
  const escaped = errors(check({ ...confirm, summary: '<'.repeat(Math.ceil(room / 4) + 1) }))
  assert.ok(escaped.some((e) => e.includes('Slack')))
  assert.ok(confirmPostText('a<b', '- c&d').includes('a&lt;b'))
  assert.ok(confirmPostText('a<b', '- c&d').includes('- c&amp;d'))
})

test('SPK-D6 答えた回数に上限は無く、何度答えたあとでも reply・confirm・ready を受け、end は無い', () => {
  const item = spec({ roundsAnswered: 50 })
  assert.ok(check({ key: KEY, action: 'reply', message: '答え', sources: [] }, item).ok)
  assert.ok(check(confirm, item).ok)
  assert.ok(check(ready, item).ok)
  assert.ok(!check({ key: KEY, action: 'end', message: '締め' }, item).ok)
})

test('SPK-D7 specs が空の work では、specs の鍵が無い決定ファイルでも通る', () => {
  const r = validateSpecDecisions({ runId: 'r-1', decisions: [] }, work(null), () => null)
  assert.deepEqual(r, { ok: true, value: [] })
  // specs がある work では鍵が要る
  assert.ok(!validateSpecDecisions({ runId: 'r-1', decisions: [] }, work(spec()), () => row()).ok)
})

test('SPK-D8 reply の sources・決定の欠け・重複・知らない key', () => {
  const reply = { key: KEY, action: 'reply', message: '答え', sources: ['docs/a.md'] }
  const r = check(reply)
  assert.ok(r.ok)
  assert.deepEqual(r.value[0], {
    key: KEY,
    action: 'reply',
    message: '答え',
    sources: ['docs/a.md'],
    links: [`https://github.com/o/r/blob/${'c'.repeat(40)}/docs/a.md`],
  })
  assert.ok(errors(check({ ...reply, sources: ['docs/x.md'] })).some((e) => e.includes('docs/x.md')))
  assert.ok(!check({ ...reply, message: ' ' }).ok)
  assert.ok(!check({ key: KEY, action: 'other' }).ok)
  const all = validateSpecDecisions(
    { specs: [reply, reply, { ...reply, key: 'o/r#8' }] },
    work(spec({ key: 'o/r#9' })),
    () => row(),
  )
  const messages = errors(all)
  assert.ok(messages.some((e) => e.includes('重複')))
  assert.ok(messages.some((e) => e.includes('o/r#8')))
  assert.ok(messages.some((e) => e.includes('key=o/r#9') && e.includes('決定がありません')))
  assert.ok(!validateSpecDecisions({ specs: 'x' }, work(null), () => null).ok)
})

test('SPK-D11 judgeReason のある Backlog の item は confirm でき、ready は confirm を出したときのステータスのままのときだけ', () => {
  const backlog = spec({ status: 'Backlog' })
  // 理由のある Backlog は confirm できる。理由が無い・空白だけなら断る
  assert.ok(check(confirm, backlog).ok)
  for (const judgeReason of [null, '', ' \n'])
    assert.ok(errors(check(confirm, spec({ status: 'Backlog', judgeReason }))).some((e) => e.includes('confirm')))
  // ready は confirm を出したときのステータス（fromStatus）と今が同じときだけ
  assert.ok(check(ready, backlog, row({ fromStatus: 'Backlog' })).ok)
  assert.ok(errors(check(ready, backlog, row({ fromStatus: 'Ready_Eng' }))).some((e) => e.includes('ready')))
  assert.ok(errors(check(ready, spec(), row({ fromStatus: 'Backlog' }))).some((e) => e.includes('ready')))
  // fromStatus が無い前の行は Ready_Eng として扱う
  assert.ok(check(ready, spec(), row({ fromStatus: null })).ok)
  assert.ok(!check(ready, backlog, row({ fromStatus: null })).ok)
  // 理由が無い Backlog は fromStatus が合っていても ready できない
  assert.ok(!check(ready, spec({ status: 'Backlog', judgeReason: null }), row({ fromStatus: 'Backlog' })).ok)
})
