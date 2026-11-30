// メンションを spec talk として記録し、ステータスの変化に合わせて閉じる（lib/spec-talk.ts）。SPK-P1〜SPK-P9
// 1 回目の poll で statusSync が issue_status2 に今のラベルを記録し、relayReplies がスレッドの読み取り位置を記録する。
// メンションは 2 回目からの poll で転記され、spec talk になる
import { getSpecTalk, openDb, saveSpecTalk } from '../lib/db.ts'
import { acquireLease, releaseLease } from '../lib/lease.ts'
import { homePaths } from '../lib/paths.ts'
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
const issue = (n: number, labels: string[], source = 'from-slack') => ({
  number: n,
  html_url: `${REPO_URL}${n}`,
  created_at: '2026-11-11T00:00:00Z',
  updated_at: '2026-11-11T00:00:00Z',
  state: 'open',
  user: { login: 'intake-bot' },
  labels: [source, ...labels].map((name) => ({ name })),
  comments: [],
})

const fixture = async (t: { after: (fn: () => Promise<void>) => void }, o: { labels: string[]; adopted?: boolean }) => {
  const home = tempHome()
  const gh = fakeGh(tempHome())
  const replies = new Map<string, JsonObject[]>()
  const server = await startSlack((r): SlackReply => {
    if (r.method === 'chat.postMessage') return { json: { ok: true, ts: later(900) } }
    if (r.method === 'conversations.replies') {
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
    seedIssues(gh.state, [issue(42, o.labels, 'slack-thread')])
  } else {
    await seedSubmission(home, { ts: thread, state: 'created', issueNumber: 42, issueUrl: `${REPO_URL}42` })
    seedIssues(gh.state, [issue(42, o.labels)])
  }
  let minute = 0
  const db = () => openDb(homePaths(home).db)
  return {
    thread,
    reply: (list: JsonObject[]) => replies.set(thread, list),
    poll: (patch: Record<string, string> = {}) => runCliAsync(['poll', '--now', NOW], { ...env, ...patch }),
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

test('SPK-P5 confirming のまま Backlog に戻れば waiting になる', async (t) => {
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
  assert.equal(row?.summary, 'まとめ')
  assert.equal(row?.rounds, 2)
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
