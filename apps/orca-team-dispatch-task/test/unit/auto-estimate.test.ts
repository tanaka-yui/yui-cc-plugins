import {
  estimateDue,
  estimateNoticesPosted,
  estimateSchedule,
  latestEstimateAnswer,
  parseEstimateAnswer,
  relayedText,
} from '../../lib/auto-estimate.ts'
import { readState, writeState } from '../../lib/auto-state.ts'
import { runtimeFixture } from '../lib/auto-runtime-fixture.ts'

import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import type { IssueComment } from '../../lib/intake-spec.ts'

const NOTICE = '<!-- orca-auto:in-progress:1:over-estimate -->'
const EXTENDED = '<!-- orca-auto:in-progress:1:estimate-extended -->'
// slack-issue-intake の転記の形（見出し・フェンスで囲んだ本文・印）
const relay = (text: string, ts: string): string =>
  [
    '**Slack のスレッドで 中島 さんが書きました**（[元の投稿](https://example.slack.com/archives/C1/p1)）',
    '',
    '```text',
    text,
    '```',
    '',
    `<!-- slack-issue-intake-reply:C1:${ts} -->`,
  ].join('\n')
const own = (body: string): IssueComment => ({ body, login: 'auto-bot', association: 'MEMBER' })
const human = (text: string, ts: string, association = 'MEMBER', login = 'intake-bot'): IssueComment => ({
  body: relay(text, ts),
  login,
  association,
})
const timing = { estimateFrom: null, startedAt: '2026-11-13T05:00:00Z', limitMinutes: 60, relayMinutes: 0 }

test('ES1 only exact answer words count, so negations are never mistaken for an answer', () => {
  for (const text of ['止めて', '止めて。', ' 止めてください ', 'とめて', '中止', 'やめて', 'STOP', 'ｓｔｏｐ!'])
    assert.equal(parseEstimateAnswer(text), 'stop', text)
  for (const text of ['続けて', '続けてください。', 'つづけて', '継続', '継続して', 'Continue'])
    assert.equal(parseEstimateAnswer(text), 'continue', text)
  for (const text of ['続けないで', '止めないで続けて', 'もう少し様子を見て', '', '止めて続けて'])
    assert.equal(parseEstimateAnswer(text), null, text)
})

test('ES2 the relayed text drops the heading, fences, attachments line and marker', () => {
  assert.equal(relayedText(relay('止めて', '1.1')), '止めて')
  assert.equal(
    relayedText(
      `${relay('続けて', '1.2').replace('\n\n<!--', '\n\n添付が 2 件あります。元の投稿で見てください。\n\n<!--')}`,
    ),
    '続けて',
  )
})

test('ES3 answers are read only after the latest notice of this generation, from trusted writers, once', () => {
  const comments = [
    human('止めて', '0.9'),
    own(`x\n\n${NOTICE}`),
    human('止めて', '1.0', 'NONE', 'stranger'),
    human('様子を見ます', '1.1'),
    human('続けて', '1.2', 'NONE', 'intake-bot'),
  ]
  assert.deepEqual(latestEstimateAnswer(comments, 1, ['Intake-Bot'], null), { id: 'C1:1.2', answer: 'continue' })
  // 使った返信より前は見ない
  assert.equal(latestEstimateAnswer(comments, 1, ['intake-bot'], 'C1:1.2'), null)
  // 信じられない書き手だけなら答えは無い
  assert.equal(latestEstimateAnswer(comments.slice(0, 3), 1, [], null), null)
  // 別の世代の知らせの後の返信は数えない
  assert.equal(latestEstimateAnswer(comments, 2, ['intake-bot'], null), null)
  // 新しい答えが使った返信の後にあれば読む
  assert.deepEqual(latestEstimateAnswer([...comments, human('止めて', '1.3')], 1, ['intake-bot'], 'C1:1.2'), {
    id: 'C1:1.3',
    answer: 'stop',
  })
})

test('ES4 notices every estimate, stops at three times only after at least one notice', () => {
  const at = (minute: number) => new Date(Date.parse('2026-11-13T05:00:00Z') + minute * 60_000).toISOString()
  assert.equal(estimateDue({ ...timing, estimateNotices: 0 }, at(60)), null)
  assert.equal(estimateDue({ ...timing, estimateNotices: 0 }, at(61)), 'notice')
  assert.equal(estimateDue({ ...timing, estimateNotices: 1 }, at(61)), null)
  assert.equal(estimateDue({ ...timing, estimateNotices: 1 }, at(121)), 'notice')
  assert.equal(estimateDue({ ...timing, estimateNotices: 2 }, at(180)), null)
  assert.equal(estimateDue({ ...timing, estimateNotices: 2 }, at(181)), 'stop')
  // 一度も知らせていなければ、3 倍を過ぎていても先に知らせる
  assert.equal(estimateDue({ ...timing, estimateNotices: 0 }, at(500)), 'notice')
  // 「続けて」で起点が動けば、そこから数え直す
  const extended = { ...timing, estimateFrom: at(150), estimateNotices: 0 }
  assert.equal(estimateDue(extended, at(200)), null)
  assert.equal(estimateDue(extended, at(211)), 'notice')
  assert.deepEqual(estimateSchedule(extended, 1), { nextMinutes: 270, stopMinutes: 330 })
  assert.deepEqual(estimateSchedule({ ...timing }, 2), { nextMinutes: 180, stopMinutes: 180 })
})

test('ES5 posted notices are counted after the last extension so a lost reply is not posted twice', () => {
  assert.equal(estimateNoticesPosted([own(NOTICE), own(NOTICE)], 1), 2)
  assert.equal(estimateNoticesPosted([own(NOTICE), own(EXTENDED), own(NOTICE)], 1), 1)
  assert.equal(estimateNoticesPosted([own(NOTICE)], 2), 0)
})

const comments = (dir: string): string[] =>
  existsSync(join(dir, 'comments.jsonl'))
    ? readFileSync(join(dir, 'comments.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : []
// GitHub のコメント一覧（stub の api）に Slack の返信の転記を足す
const reply = (gh: string, text: string, ts: string): void => {
  const file = join(gh, 'api')
  const list = JSON.parse(readFileSync(file, 'utf8'))
  list.push({ body: relay(text, ts), user: { login: 'intake-bot' }, author_association: 'MEMBER' })
  writeFileSync(file, JSON.stringify(list))
}
// 統合する役のブランチに 1 コミット足す（push できる変更がある）
const commit = (f: ReturnType<typeof runtimeFixture>, branch: string): void => {
  f.git('-C', f.checkout, 'checkout', branch)
  writeFileSync(join(f.checkout, 'work'), 'x')
  f.git('-C', f.checkout, 'add', 'work')
  f.git('-C', f.checkout, 'commit', '-m', 'work')
  f.git('-C', f.checkout, 'checkout', 'main')
}

test('ES6 exceeding the estimate notifies with the state and keeps the worker running', () => {
  const f = runtimeFixture()
  try {
    const i = f.track('running')
    f.liveWorker()
    process.env.ORCA_AUTO_NOW = '2026-11-13T06:01:00Z'
    f.cli('tick')
    f.cli('tick')
    const current = readState('main').issues[i.key]
    assert.equal(current?.phase, 'running')
    assert.equal(current?.estimateNotices, 1)
    assert.equal(current?.failReason, null)
    assert.ok(!f.calls(f.orca).includes('worker-stop'))
    const posted = comments(f.dir)
    assert.equal(posted.length, 1)
    assert.ok(posted[0]?.includes('**見積もり時間を超えました**'), posted[0])
    assert.ok(posted[0]?.includes('経過時間: 61 分 / 見積もり時間: 60 分'), posted[0])
    assert.ok(posted[0]?.includes('役の状態: design は'), posted[0])
    assert.ok(posted[0]?.includes('最後に動いた時刻: '), posted[0])
    assert.ok(posted[0]?.includes('おすすめ: '), posted[0])
    assert.ok(posted[0]?.includes('経過 120 分でもう一度知らせ、経過 180 分を過ぎても'), posted[0])
    assert.ok(posted[0]?.endsWith(NOTICE), posted[0])
    // 2 回目の境目で 2 回目を知らせる
    process.env.ORCA_AUTO_NOW = '2026-11-13T07:01:00Z'
    f.cli('tick')
    assert.equal(readState('main').issues[i.key]?.estimateNotices, 2)
    assert.ok(comments(f.dir)[1]?.includes('（2 回目）'))
  } finally {
    f.cleanup()
  }
})

test('ES7 a Slack stop reply stops the run, opens a draft PR and reports the state', () => {
  const f = runtimeFixture()
  try {
    const i = f.track('running')
    f.liveWorker()
    commit(f, i.branch)
    process.env.ORCA_AUTO_NOW = '2026-11-13T06:01:00Z'
    f.cli('tick')
    reply(f.gh, '止めて', '2.0')
    writeFileSync(join(f.gh, 'pr_create'), 'https://github.com/acme/app/pull/103\n')
    process.env.ORCA_AUTO_NOW = '2026-11-13T06:06:00Z'
    f.cli('tick')
    const current = readState('main').issues[i.key]
    assert.equal(current?.phase, 'failed')
    assert.equal(current?.estimateStop, 'slack')
    assert.equal(current?.estimateAnswer, 'C1:2.0')
    assert.deepEqual(current?.prs, [{ repo: 'acme/app', number: 103, url: 'https://github.com/acme/app/pull/103' }])
    assert.ok(f.calls(f.orca).includes('worker-stop --dispatch ctx_design'))
    const create = f
      .calls()
      .split('\n')
      .find((line) => line.startsWith('pr create'))
    assert.ok(create?.includes('--draft'), create)
    assert.ok(create?.includes(`--head ${i.branch}`), create)
    assert.ok(create?.includes('--base main'), create)
    const stopped = comments(f.dir).at(-1) ?? ''
    assert.ok(stopped.includes('**見積もり時間を超えたので止めました**'), stopped)
    assert.ok(stopped.includes('理由: Slack で止めるよう返信がありました。'), stopped)
    assert.ok(stopped.includes('ここまでの変更: draft PR [acme/app#103]'), stopped)
    assert.ok(stopped.includes('（push 済み）'), stopped)
    assert.ok(stopped.includes('これから: '), stopped)
    assert.ok(stopped.endsWith('<!-- orca-auto:failed:1:estimate-stopped -->'), stopped)
    assert.ok(f.calls().includes('--add-label Failed'))
  } finally {
    f.cleanup()
  }
})

test('ES8 a Slack continue reply restarts the estimate from now and is used once', () => {
  const f = runtimeFixture()
  try {
    const i = f.track('running')
    f.liveWorker()
    process.env.ORCA_AUTO_NOW = '2026-11-13T06:01:00Z'
    f.cli('tick')
    reply(f.gh, '続けて', '2.0')
    process.env.ORCA_AUTO_NOW = '2026-11-13T06:10:00Z'
    f.cli('tick')
    f.cli('tick')
    let current = readState('main').issues[i.key]
    assert.equal(current?.phase, 'running')
    assert.equal(current?.estimateFrom, '2026-11-13T06:10:00Z')
    assert.equal(current?.estimateNotices, 0)
    assert.equal(current?.estimateAnswer, 'C1:2.0')
    const extended = comments(f.dir).filter((c) => c.endsWith(EXTENDED))
    assert.equal(extended.length, 1)
    assert.ok(extended[0]?.includes('ここから見積もり時間（60 分）を数え直します'))
    // 起点から見積もりを超えると、もう一度知らせる。止める経過は起点のずれを足した値
    process.env.ORCA_AUTO_NOW = '2026-11-13T07:11:00Z'
    f.cli('tick')
    current = readState('main').issues[i.key]
    assert.equal(current?.estimateNotices, 1)
    assert.equal(current?.phase, 'running')
    const again = comments(f.dir).at(-1) ?? ''
    assert.ok(again.endsWith(NOTICE), again)
    assert.ok(again.includes('経過 190 分でもう一度知らせ、経過 250 分を過ぎても'), again)
  } finally {
    f.cleanup()
  }
})

test('ES9 a person setting Failed after the notice gets a draft PR and a report without a label write', () => {
  const f = runtimeFixture()
  try {
    const i = f.track('running')
    f.liveWorker()
    commit(f, i.branch)
    process.env.ORCA_AUTO_NOW = '2026-11-13T06:01:00Z'
    f.cli('tick')
    writeFileSync(join(f.gh, 'pr_create'), 'https://github.com/acme/app/pull/104\n')
    f.respond('issue_view', { state: 'OPEN', title: '題', body: '本文', labels: [{ name: 'Failed' }] })
    process.env.ORCA_AUTO_NOW = '2026-11-13T06:06:00Z'
    const before = f.calls()
    f.cli('tick')
    const current = readState('main').issues[i.key]
    assert.equal(current?.phase, 'failed')
    assert.equal(current?.estimateStop, 'label')
    assert.equal(current?.failReason, null)
    assert.ok(f.calls(f.orca).includes('worker-stop --dispatch ctx_design'))
    const after = f.calls().slice(before.length)
    assert.ok(after.includes('pr create --draft'), after)
    assert.ok(!after.includes('issue edit'), after)
    const stopped = comments(f.dir).at(-1) ?? ''
    assert.ok(stopped.includes('理由: ステータスが Failed に変えられました。'), stopped)
    assert.ok(stopped.includes('ここまでの変更: draft PR [acme/app#104]'), stopped)
    assert.ok(stopped.endsWith('<!-- orca-auto:failed:1:estimate-stopped -->'), stopped)
    // 後片付けまで進む
    f.cli('tick')
    assert.equal(readState('main').issues[i.key]?.cleanupPending, false)
  } finally {
    f.cleanup()
  }
})

test('ES10 without any answer the run stops at three times the estimate, and no changes means no PR', () => {
  const f = runtimeFixture()
  try {
    const i = f.track('running')
    f.liveWorker()
    for (const at of ['2026-11-13T06:01:00Z', '2026-11-13T07:01:00Z', '2026-11-13T08:01:00Z']) {
      process.env.ORCA_AUTO_NOW = at
      f.cli('tick')
    }
    const current = readState('main').issues[i.key]
    assert.equal(current?.phase, 'failed')
    assert.equal(current?.estimateStop, 'auto')
    assert.deepEqual(current?.prs, [])
    assert.ok(!f.calls().includes('pr create'))
    const posted = comments(f.dir)
    assert.equal(posted.filter((c) => c.endsWith(NOTICE)).length, 2)
    const stopped = posted.at(-1) ?? ''
    assert.ok(stopped.includes('理由: 見積もり時間の 3 倍（経過 180 分）を過ぎても返事がありませんでした。'), stopped)
    assert.ok(stopped.includes('ここまでの変更: ありません'), stopped)
    assert.ok(stopped.includes('変更はありませんでした。'), stopped)
  } finally {
    f.cleanup()
  }
})

test('ES11 a person changing to another status before or after the notice still just stops', () => {
  for (const notified of [false, true]) {
    const f = runtimeFixture()
    try {
      const i = f.track('running')
      f.liveWorker()
      if (notified) {
        process.env.ORCA_AUTO_NOW = '2026-11-13T06:01:00Z'
        f.cli('tick')
      }
      const before = f.calls()
      f.respond('issue_view', { state: 'OPEN', title: '題', labels: [{ name: notified ? 'Pending' : 'Failed' }] })
      f.cli('tick')
      const current = readState('main').issues[i.key]
      assert.equal(current?.phase, 'stopped')
      assert.equal(current?.estimateStop, null)
      const after = f.calls().slice(before.length)
      assert.ok(!after.includes('issue comment'), after)
      assert.ok(!after.includes('pr create'), after)
    } finally {
      f.cleanup()
    }
  }
})

test('ES12 a later generation that picks up the draft PR marks it ready before merging', () => {
  const f = runtimeFixture()
  try {
    const i = f.track('finishing')
    const s = readState('main')
    const current = s.issues[i.key]
    assert.ok(current)
    current.generation = 2
    current.prevPrs = [{ repo: 'acme/app', number: 101, url: 'https://github.com/acme/app/pull/101' }]
    writeState('main', s)
    f.result(i)
    f.cli('tick')
    assert.ok(f.calls().includes('pr ready 101 --repo acme/app'), f.calls())
  } finally {
    f.cleanup()
  }
})

test('ES9b setting Failed after a continue answer, before the next notice, is still an estimate stop', () => {
  const f = runtimeFixture()
  try {
    const i = f.track('running')
    f.liveWorker()
    process.env.ORCA_AUTO_NOW = '2026-11-13T06:01:00Z'
    f.cli('tick')
    reply(f.gh, '続けて', '2.0')
    process.env.ORCA_AUTO_NOW = '2026-11-13T06:10:00Z'
    f.cli('tick')
    assert.equal(readState('main').issues[i.key]?.estimateNotices, 0)
    f.respond('issue_view', { state: 'OPEN', title: '題', body: '本文', labels: [{ name: 'Failed' }] })
    f.cli('tick')
    const current = readState('main').issues[i.key]
    assert.equal(current?.estimateStop, 'label')
    assert.equal(current?.phase, 'failed')
    assert.ok((comments(f.dir).at(-1) ?? '').endsWith('<!-- orca-auto:failed:1:estimate-stopped -->'))
  } finally {
    f.cleanup()
  }
})
