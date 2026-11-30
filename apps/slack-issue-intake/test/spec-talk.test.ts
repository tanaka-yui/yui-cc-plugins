// メンションを spec talk として記録し、ステータスの変化に合わせて閉じる（lib/spec-talk.ts）。SPK-P1〜SPK-P9
// collect が pending の行を work.json の specs に入れる（lib/spec-work.ts）。SPK-C1〜SPK-C10
// apply が spec の決定を検査する（lib/spec-decisions.ts）。SPK-D9
// 1 回目の poll で statusSync が issue_status2 に今のラベルを記録し、relayReplies がスレッドの読み取り位置を記録する。
// メンションは 2 回目からの poll で転記され、spec talk になる
import { getSpecTalk, openDb, saveSpecTalk } from '../lib/db.ts'
import { MAX_ACTION_ATTEMPTS, MAX_ITEMS_PER_RUN, SPEC_MAX_ROUNDS } from '../lib/defaults.ts'
import { acquireLease, releaseLease } from '../lib/lease.ts'
import { homePaths, runPaths } from '../lib/paths.ts'
import { readWork } from '../lib/work.ts'
import { BOT_USER, CHANNEL, NOW, NOW_SEC, REPORTER, tsAt } from './fixtures/slack-messages.ts'
import { fakeGh, ghCalls, runCliAsync, seedIssues, seedSubmission, setupHome, startSlack, tempHome } from './helpers.ts'

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'

import type { SpecTalkRow } from '../lib/db.ts'
import type { JsonObject } from '../lib/json.ts'
import type { SlackReply } from './helpers.ts'

const REPO_URL = 'https://github.com/acme/app/issues/'
const RELAYED = /Issue に転記しました/
// 最初の poll の時刻より後の返信
const later = (seconds: number): string => `${NOW_SEC + seconds}.000100`
const mention = (text: string): string => `<@${BOT_USER}> ${text}`
const ISSUE_TITLE = 'ボタンの色を変えたい'
const ISSUE_BODY = '## 概要\n保存ボタンを目立たせたい'
const issue = (n: number, labels: string[], source = 'from-slack', comments: JsonObject[] = []) => ({
  number: n,
  title: ISSUE_TITLE,
  body: ISSUE_BODY,
  html_url: `${REPO_URL}${n}`,
  created_at: '2026-11-11T00:00:00Z',
  updated_at: '2026-11-11T00:00:00Z',
  state: 'open',
  user: { login: 'intake-bot' },
  labels: [source, ...labels].map((name) => ({ name })),
  comments,
})
// orca-team-dispatch-task が Ready_Eng にしたときの判定のコメント
const judged = (id: number, reason: string, author = { association: 'MEMBER', login: 'orca-bot' }): JsonObject => ({
  id,
  body: `${reason}\n\n<!-- orca-auto:ready-eng:1:judged -->`,
  author_association: author.association,
  user: { login: author.login },
  created_at: '2026-11-10T00:00:00Z',
})

const fixture = async (
  t: { after: (fn: () => Promise<void>) => void },
  o: { labels: string[]; adopted?: boolean; comments?: JsonObject[] },
) => {
  const home = tempHome()
  const gh = fakeGh(tempHome())
  const replies = new Map<string, JsonObject[]>()
  let gone = false
  const server = await startSlack((r): SlackReply => {
    if (r.method === 'chat.postMessage') return { json: { ok: true, ts: later(900) } }
    if (r.method === 'conversations.replies') {
      if (gone) return { json: { ok: false, error: 'thread_not_found' } }
      const thread = r.params.ts ?? ''
      return {
        json: { ok: true, messages: [{ ts: thread, user: BOT_USER, text: '親' }, ...(replies.get(thread) ?? [])] },
      }
    }
    if (r.method === 'users.info')
      return {
        json: { ok: true, user: { id: r.params.user ?? '', profile: { display_name: `name-${r.params.user}` } } },
      }
    return { json: { ok: true, messages: [], has_more: false } }
  })
  t.after(() => server.close())
  const env = { ...gh.env, ...(await setupHome(home, { apiBase: server.url, ghPath: gh.ghPath, ghState: gh.state })) }
  const thread = tsAt(5000)
  if (o.adopted) {
    // 既存 Issue の取り込みで入れた行（起票者が分からない）
    const db = openDb(homePaths(home).db)
    db.prepare(
      'INSERT INTO adopted(repo,issue_number,channel,ts,labeled,title,url,created_at) VALUES (?,?,?,?,1,?,?,?)',
    ).run('acme/app', 42, CHANNEL, thread, 'title', `${REPO_URL}42`, NOW)
    db.close()
    seedIssues(gh.state, [issue(42, o.labels, 'slack-thread', o.comments)])
  } else {
    await seedSubmission(home, { ts: thread, state: 'created', issueNumber: 42, issueUrl: `${REPO_URL}42` })
    seedIssues(gh.state, [issue(42, o.labels, 'from-slack', o.comments)])
  }
  let minute = 0
  const db = () => openDb(homePaths(home).db)
  return {
    thread,
    reply: (list: JsonObject[]) => replies.set(thread, list),
    // スレッドの元の投稿を消す（conversations.replies が thread_not_found を返す）
    removeThread: () => {
      gone = true
    },
    poll: (patch: Record<string, string> = {}) => runCliAsync(['poll', '--now', NOW], { ...env, ...patch }),
    collect: async (patch: Record<string, string> = {}) => {
      const r = await runCliAsync(['collect', '--now', NOW], { ...env, ...patch })
      const id = r.stdout.match(/^run=(.+)$/m)?.[1]
      return { r, work: id ? readWork(runPaths(homePaths(home).runsDir, id).workFile) : null }
    },
    apply: (runId: string, decisions: JsonObject) => {
      writeFileSync(runPaths(homePaths(home).runsDir, runId).decisionsFile, JSON.stringify(decisions))
      return runCliAsync(['apply', '--run', runId, '--now', NOW], env)
    },
    // AI に渡す submission を足す（1 回の上限を spec と分け合うのを確かめる）
    seedNew: async (count: number) => {
      for (let i = 0; i < count; i++) await seedSubmission(home, { ts: tsAt(6000 + i), state: 'new' })
    },
    // fake-gh の状態から Issue を消す（gh issue view を失敗させる）
    dropIssues: () => seedIssues(gh.state, []),
    // ラベルを付け替え、更新日時を進める（転記したコメントは残す）
    relabel: (labels: string[], source = 'from-slack') => {
      const all = JSON.parse(readFileSync(gh.state, 'utf8')) as Array<{ labels: object[]; updated_at: string }>
      minute++
      for (const i of all) {
        i.labels = [source, ...labels].map((name) => ({ name }))
        i.updated_at = `2026-11-12T00:${String(minute).padStart(2, '0')}:00Z`
      }
      writeFileSync(gh.state, JSON.stringify(all))
    },
    talk: (): SpecTalkRow | null => {
      const d = db()
      const row = getSpecTalk(d, 'acme/app', 42)
      d.close()
      return row
    },
    // 後の段（apply）が進める state をテストのために直接書く
    setTalk: (patch: Partial<SpecTalkRow>) => {
      const d = db()
      const lease = acquireLease(d, 'admin', null, new Date(NOW), 300000)
      if (!lease.ok) throw new Error('リースを取得できません')
      const row = getSpecTalk(d, 'acme/app', 42) ?? assert.fail('行がありません')
      assert.ok(saveSpecTalk(d, lease.token, { ...row, ...patch }, NOW, row.state))
      releaseLease(d, lease.token)
      d.close()
    },
    commentCalls: () => ghCalls(gh.log).filter((c) => c.argv.slice(0, 2).join(' ') === 'issue comment'),
    posts: () =>
      server.requests
        .filter((r) => r.method === 'chat.postMessage')
        .map((r) => ({ text: r.params.text ?? '', thread: r.params.thread_ts ?? '' })),
  }
}

test('SPK-P1 Ready_Eng の Issue へのメンションは pending になり、Claude を起こす', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  const first = await f.poll()
  assert.match(first.stdout, /agent_work=0/, first.stderr)
  f.reply([{ ts: later(10), user: REPORTER, text: mention('ボタンの色はどうしますか') }])
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=1/, r.stderr)
  assert.match(r.stdout, /relayed=1/)
  assert.equal(f.commentCalls().length, 1)
  assert.ok(!f.posts().some((p) => RELAYED.test(p.text)), JSON.stringify(f.posts()))
  const row = f.talk()
  assert.equal(row?.state, 'pending')
  assert.equal(row?.approverId, REPORTER)
  assert.equal(row?.latestTs, later(10))
  assert.equal(row?.latestUser, REPORTER)
  assert.equal(row?.threadTs, f.thread)
  assert.equal(row?.rounds, 0)
})

test('SPK-P2 In progress の Issue へのメンションは転記だけ', async (t) => {
  const f = await fixture(t, { labels: ['In progress'] })
  await f.poll()
  f.reply([{ ts: later(10), user: REPORTER, text: mention('進んでいますか') }])
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=0/, r.stderr)
  assert.match(r.stdout, /relayed=1/)
  assert.ok(f.posts().some((p) => RELAYED.test(p.text) && p.thread === f.thread))
  assert.equal(f.talk(), null)
})

test('SPK-P3 Backlog の Issue でも pending になる', async (t) => {
  const f = await fixture(t, { labels: ['Backlog'] })
  await f.poll()
  f.reply([{ ts: later(10), user: REPORTER, text: mention('仕様の相談です') }])
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=1/, r.stderr)
  assert.equal(f.talk()?.state, 'pending')
  assert.ok(!f.posts().some((p) => RELAYED.test(p.text)))
})

test('SPK-P4 話の途中で In progress になれば ended になり、投稿しない', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  await f.poll()
  const replies = [{ ts: later(10), user: REPORTER, text: mention('相談です') }]
  f.reply(replies)
  await f.poll()
  assert.equal(f.talk()?.state, 'pending')
  f.relabel(['In progress'])
  const before = f.posts().length
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=0/, r.stderr)
  // ステータスで ended にした行は、範囲の外にあるので同じ回に消える
  assert.equal(f.talk(), null)
  // 投稿はステータスの通知だけ（spec talk からは何も書かない）
  assert.deepEqual(
    f
      .posts()
      .slice(before)
      .filter((p) => !/ステータスが Ready_Eng から In progress に変わりました/.test(p.text)),
    [],
  )
  // 範囲の外の間のメンションは転記だけ
  replies.push({ ts: later(20), user: REPORTER, text: mention('実装中の質問') })
  const outside = await f.poll()
  assert.match(outside.stdout, /agent_work=0/, outside.stderr)
  assert.equal(f.talk(), null)
  assert.ok(f.posts().some((p) => RELAYED.test(p.text)))
  // Backlog に戻ったあとのメンションで新しい会話になる
  f.relabel(['Backlog'])
  await f.poll()
  replies.push({ ts: later(30), user: REPORTER, text: mention('戻ったので続きを') })
  const again = await f.poll()
  assert.match(again.stdout, /agent_work=1/, again.stderr)
  assert.equal(f.talk()?.state, 'pending')
  assert.equal(f.talk()?.latestTs, later(30))
})

test('SPK-P9 ステータスで ended にした行は、次の回までに範囲へ戻されても、次のメンションで pending になる', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  await f.poll()
  const replies = [{ ts: later(10), user: REPORTER, text: mention('相談です') }]
  f.reply(replies)
  await f.poll()
  f.relabel(['In progress'])
  await f.poll()
  // エンジニアが Ready_Eng に戻し、そのあとメンションが来る（間に poll は無い）
  f.relabel(['Ready_Eng'])
  replies.push({ ts: later(20), user: REPORTER, text: mention('戻ったので続きを') })
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=1/, r.stderr)
  assert.equal(f.talk()?.state, 'pending')
  assert.equal(f.talk()?.latestTs, later(20))
  assert.ok(!f.posts().some((p) => RELAYED.test(p.text)))
})

test('SPK-P5 confirming のまま Backlog に戻れば waiting になり、まとめを消す', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  await f.poll()
  f.reply([{ ts: later(10), user: REPORTER, text: mention('相談です') }])
  await f.poll()
  f.setTalk({ state: 'confirming', summary: 'まとめ', rounds: 2 })
  f.relabel(['Backlog'])
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=0/, r.stderr)
  const row = f.talk()
  assert.equal(row?.state, 'waiting')
  // summary は最後の投稿が confirm の間だけ持つ（ready の検査がこれで confirming のあとかを見分ける）
  assert.equal(row?.summary, null)
  assert.equal(row?.rounds, 2)
})

test('SPK-P10 confirming から Backlog を経て Ready_Eng に戻ったあとの合意のメンションには ready を使えない', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'], comments: [judged(500, '方針が決まっていません')] })
  await f.poll()
  f.reply([{ ts: later(10), user: REPORTER, text: mention('相談です') }])
  await f.poll()
  f.setTalk({ state: 'confirming', summary: 'まとめ', rounds: 2 })
  f.relabel(['Backlog'])
  await f.poll()
  f.relabel(['Ready_Eng'])
  f.reply([
    { ts: later(10), user: REPORTER, text: mention('相談です') },
    { ts: later(20), user: REPORTER, text: mention('OK') },
  ])
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=1/, r.stderr)
  assert.equal(f.talk()?.state, 'pending')
  assert.equal(f.talk()?.summary, null)
  const { work } = await f.collect()
  assert.equal(work?.specs[0]?.latestFromApprover, true)
  const runId = work?.runId ?? assert.fail('work.json がありません')
  const applied = await f.apply(runId, { runId, decisions: [], specs: [{ key: 'acme/app#42', action: 'ready' }] })
  assert.equal(applied.code, 3)
  assert.match(applied.stderr, /key=acme\/app#42 ready/)
})

test('SPK-P6 起票者が分からない Issue（adopted）では、最初にメンションした人が approverId になる', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'], adopted: true })
  await f.poll()
  f.reply([
    { ts: later(10), user: 'UFIRST001', text: mention('最初の相談') },
    { ts: later(20), user: 'USECOND01', text: mention('次の人') },
  ])
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=1/, r.stderr)
  const row = f.talk()
  assert.equal(row?.approverId, 'UFIRST001')
  assert.equal(row?.latestUser, 'USECOND01')
  assert.equal(row?.latestTs, later(20))
})

test('SPK-P7 転記の応答が届かなかったメンションも、次の回に印を見つけて spec talk にする', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  await f.poll()
  f.reply([{ ts: later(10), user: REPORTER, text: mention('一度だけ') }])
  const lost = await f.poll({ FAKE_GH_COMMENT: 'lost' })
  assert.match(lost.stdout, /agent_work=0/, lost.stderr)
  const again = await f.poll()
  assert.match(again.stdout, /agent_work=1/, again.stderr)
  assert.equal(f.commentCalls().length, 1)
  assert.equal(f.talk()?.latestTs, later(10))
  assert.ok(!f.posts().some((p) => RELAYED.test(p.text)))
})

test('SPK-P8 readying の間は state を変えず、ready のあとは新しい会話、範囲内の ended は転記だけ', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  await f.poll()
  const replies = [{ ts: later(10), user: REPORTER, text: mention('相談です') }]
  f.reply(replies)
  await f.poll()
  f.setTalk({ state: 'readying', summary: 'まとめ', agreedTs: later(10), agreedName: 'name', step: 'body', rounds: 3 })
  replies.push({ ts: later(20), user: REPORTER, text: mention('もう一点') })
  const readying = await f.poll()
  assert.match(readying.stdout, /agent_work=0/, readying.stderr)
  assert.equal(f.talk()?.state, 'readying')
  assert.equal(f.talk()?.latestTs, later(20))
  assert.equal(f.talk()?.step, 'body')
  assert.ok(!f.posts().some((p) => RELAYED.test(p.text)))
  f.setTalk({ state: 'ready', approverId: 'UAPPROVE1' })
  replies.push({ ts: later(30), user: 'UOTHER001', text: mention('別の話') })
  const ready = await f.poll()
  assert.match(ready.stdout, /agent_work=1/, ready.stderr)
  const row = f.talk()
  assert.equal(row?.state, 'pending')
  assert.equal(row?.approverId, 'UAPPROVE1')
  assert.equal(row?.summary, null)
  assert.equal(row?.step, null)
  assert.equal(row?.rounds, 0)
  f.setTalk({ state: 'ended' })
  replies.push({ ts: later(40), user: REPORTER, text: mention('上限のあと') })
  const ended = await f.poll()
  assert.match(ended.stdout, /agent_work=0/, ended.stderr)
  assert.equal(f.talk()?.state, 'ended')
  assert.equal(f.talk()?.latestTs, later(30))
  assert.ok(f.posts().some((p) => RELAYED.test(p.text)))
})

// 2 回の poll で pending の行を作る
const pendingTalk = async (f: Awaited<ReturnType<typeof fixture>>, replies: JsonObject[]) => {
  await f.poll()
  f.reply(replies)
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=1/, r.stderr)
}

test('SPK-C1 work.json に specs が入る', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'], comments: [judged(500, '画面の配色の方針が決まっていません')] })
  await pendingTalk(f, [
    { ts: later(5), user: BOT_USER, text: '前の答えです' },
    { ts: later(6), bot_id: 'BOTHER01', text: '連携の投稿' },
    { ts: later(10), user: REPORTER, text: mention('赤にしてください xoxb-123-secret') },
  ])
  const { r, work } = await f.collect()
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^items=1$/m)
  assert.deepEqual(work?.items, [])
  const spec = work?.specs[0]
  assert.equal(work?.specs.length, 1)
  assert.equal(spec?.key, 'acme/app#42')
  assert.equal(spec?.status, 'Ready_Eng')
  assert.deepEqual(spec?.issue, { repo: 'acme/app', number: 42, title: ISSUE_TITLE, body: ISSUE_BODY })
  assert.equal(spec?.engReason, '画面の配色の方針が決まっていません')
  assert.deepEqual(spec?.thread, [
    { from: 'bot', name: null, text: '前の答えです', attachments: [] },
    { from: 'human', name: `name-${REPORTER}`, text: `@name-${BOT_USER} 赤にしてください xoxb-***`, attachments: [] },
  ])
  assert.deepEqual(spec?.latestMention, { name: `name-${REPORTER}`, text: '赤にしてください xoxb-***' })
  assert.equal(spec?.confirmed, null)
  assert.equal(spec?.approverName, `name-${REPORTER}`)
  assert.equal(spec?.latestFromApprover, true)
  assert.equal(spec?.roundsAnswered, 0)
  assert.equal(spec?.maxRounds, SPEC_MAX_ROUNDS)
  assert.equal(spec?.mustEnd, false)
  assert.equal(spec?.knowledge?.repo, 'acme/app')
  // apply が「collect のあとに新しいメンションが来たか」を見分けられるよう、材料にした ts を残す
  const row = f.talk()
  assert.equal(row?.state, 'pending')
  assert.equal(row?.collectedTs, later(10))
})

test('SPK-C2 判定のコメントが無い Ready_Eng は engReason が null', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  await pendingTalk(f, [{ ts: later(10), user: 'UOTHER001', text: mention('手で Ready_Eng にした Issue です') }])
  const { r, work } = await f.collect()
  assert.equal(r.code, 0, r.stderr)
  assert.equal(work?.specs[0]?.engReason, null)
  // 起票者ではない人のメンション
  assert.equal(work?.specs[0]?.latestFromApprover, false)
})

test('SPK-C3 信じられない書き手の判定のマーカーは理由に使わない', async (t) => {
  const f = await fixture(t, {
    labels: ['Ready_Eng'],
    comments: [
      judged(500, '信じられる判定'),
      judged(501, 'なりすました判定', { association: 'NONE', login: 'stranger' }),
    ],
  })
  await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('相談です') }])
  const { work } = await f.collect()
  assert.equal(work?.specs[0]?.engReason, '信じられる判定')
  const only = await fixture(t, {
    labels: ['Ready_Eng'],
    comments: [judged(501, 'なりすました判定', { association: 'NONE', login: 'stranger' })],
  })
  await pendingTalk(only, [{ ts: later(10), user: REPORTER, text: mention('相談です') }])
  assert.equal((await only.collect()).work?.specs[0]?.engReason, null)
})

test('SPK-C4 rounds が SPEC_MAX_ROUNDS に達した行は mustEnd が true', async (t) => {
  const f = await fixture(t, { labels: ['Backlog'] })
  await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('まだ相談です') }])
  f.setTalk({ rounds: SPEC_MAX_ROUNDS, summary: '前に出したまとめ' })
  const { work } = await f.collect()
  const spec = work?.specs[0]
  assert.equal(spec?.status, 'Backlog')
  assert.equal(spec?.engReason, null)
  assert.equal(spec?.roundsAnswered, SPEC_MAX_ROUNDS)
  assert.equal(spec?.mustEnd, true)
  assert.equal(spec?.confirmed, '前に出したまとめ')
})

test('SPK-C5 読めない行は飛ばして attempts を数え、上限で ended にする', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('相談です') }])
  const failed = await f.collect({ FAKE_GH_API_FAIL_PATH: '/comments' })
  assert.equal(failed.r.code, 0, failed.r.stderr)
  assert.match(failed.r.stdout, /^items=0$/m)
  assert.equal(f.talk()?.state, 'pending')
  assert.equal(f.talk()?.attempts, 1)
  assert.equal(f.talk()?.collectedTs, null)
  assert.doesNotMatch(f.talk()?.lastError ?? '', /secret/)
  f.setTalk({ attempts: MAX_ACTION_ATTEMPTS - 1 })
  f.dropIssues()
  const ended = await f.collect()
  assert.match(ended.r.stdout, /^items=0$/m)
  assert.equal(f.talk()?.state, 'ended')
  assert.equal(f.talk()?.attempts, MAX_ACTION_ATTEMPTS)
  assert.ok(f.talk()?.lastError)
})

test('SPK-C7 spec の item も submission と同じ 1 回の上限に数え、入れなかった行は collectedTs を書かない', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('相談です') }])
  await f.seedNew(MAX_ITEMS_PER_RUN)
  const { r, work } = await f.collect()
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, new RegExp(`^items=${MAX_ITEMS_PER_RUN}$`, 'm'))
  assert.equal(work?.items.length, MAX_ITEMS_PER_RUN)
  assert.deepEqual(work?.specs, [])
  assert.equal(f.talk()?.collectedTs, null)
  assert.equal(f.talk()?.state, 'pending')
})

test('SPK-C6 readWork は specs の無い work.json を [] として読み、形の違う spec は断る', () => {
  const file = `${tempHome()}/work.json`
  const base = { runId: 'r-1', createdAt: NOW, items: [] }
  writeFileSync(file, JSON.stringify(base))
  assert.deepEqual(readWork(file)?.specs, [])
  writeFileSync(file, JSON.stringify({ ...base, specs: {} }))
  assert.equal(readWork(file), null)
  writeFileSync(file, JSON.stringify({ ...base, specs: [{ key: 'acme/app#42', status: 'Ready' }] }))
  assert.equal(readWork(file), null)
})

test('SPK-C8 記録したメンションより新しい返信は渡さず、latestMention は記録したメンション', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  const replies = [{ ts: later(10), user: REPORTER, text: mention('この内容で進めてください') }]
  await pendingTalk(f, replies)
  // poll が記録する前に、合意できない人の「OK」が来る
  replies.push({ ts: later(20), user: 'UOTHER001', text: mention('OK') })
  f.reply(replies)
  const { r, work } = await f.collect()
  assert.equal(r.code, 0, r.stderr)
  const spec = work?.specs[0]
  assert.deepEqual(
    spec?.thread.map((e) => e.text),
    [`@name-${BOT_USER} この内容で進めてください`],
  )
  assert.deepEqual(spec?.latestMention, { name: `name-${REPORTER}`, text: 'この内容で進めてください' })
  assert.equal(spec?.latestFromApprover, true)
  assert.equal(f.talk()?.collectedTs, later(10))
})

test('SPK-C9 スレッドが消えた行はすぐ ended にする', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('相談です') }])
  f.removeThread()
  const { r } = await f.collect()
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^items=0$/m)
  assert.equal(f.talk()?.state, 'ended')
  assert.equal(f.talk()?.lastError, 'thread_not_found')
  assert.equal(f.talk()?.attempts, 0)
})

test('SPK-C10 記録したメンションがスレッドに無い行は飛ばして attempts を数える', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('相談です') }])
  // 記録したメンションが消された
  f.reply([])
  const { r } = await f.collect()
  assert.match(r.stdout, /^items=0$/m)
  assert.equal(f.talk()?.state, 'pending')
  assert.equal(f.talk()?.attempts, 1)
  assert.equal(f.talk()?.collectedTs, null)
})

test('SPK-D9 apply は spec の決定の誤りを submission の誤りと合わせて出し、exit 3 で止まる', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'], comments: [judged(500, '方針が決まっていません')] })
  await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('OK') }])
  const { r, work } = await f.collect()
  assert.equal(r.code, 0, r.stderr)
  const runId = work?.runId ?? assert.fail('work.json がありません')
  const posted = f.posts().length
  // まとめを出していない行への ready と、runId の誤り。Claude が書いた文字列（key）は伏せ字にして出す
  const bad = await f.apply(runId, {
    runId: 'other',
    decisions: [],
    specs: [
      { key: 'acme/app#42', action: 'ready' },
      { key: 'xoxb-123-secret', action: 'end', message: '締め' },
    ],
  })
  assert.equal(bad.code, 3)
  assert.match(bad.stderr, /runId が一致しません/)
  assert.match(bad.stderr, /key=acme\/app#42 ready/)
  assert.match(bad.stderr, /key=xoxb-\*\*\* は今回の対象にありません/)
  assert.doesNotMatch(bad.stderr, /xoxb-123-secret/)
  assert.equal(f.posts().length, posted)
  assert.equal(f.talk()?.state, 'pending')
})
