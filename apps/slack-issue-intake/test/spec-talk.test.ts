// メンションを spec talk として記録し、ステータスの変化に合わせて閉じる（lib/spec-talk.ts）。SPK-P1〜SPK-P12
// collect が pending の行を work.json の specs に入れる（lib/spec-work.ts）。SPK-C1〜SPK-C12
// apply が spec の決定を検査する（lib/spec-decisions.ts）。SPK-D9・SPK-D10
// apply と poll が spec の決定を投稿し、合意した仕様を本文に足して Ready にする（lib/spec-drive.ts）。SPK-A1〜SPK-A21
// 1 回目の poll で statusSync が issue_status2 に今のラベルを記録し、relayReplies がスレッドの読み取り位置を記録する。
// メンションは 2 回目からの poll で転記され、spec talk になる
import { loadConfig, saveConfig } from '../lib/config.ts'
import { getSpecTalk, openDb, saveSpecTalk } from '../lib/db.ts'
import {
  MAX_ACTION_ATTEMPTS,
  MAX_ITEMS_PER_RUN,
  SPEC_SECTION_END,
  SPEC_SECTION_HEADING,
  SPEC_TEXT,
  STATUS_MAX_ATTEMPTS,
  ZERO_WIDTH_SPACE,
} from '../lib/defaults.ts'
import { issueMarker, neutralizeMentions } from '../lib/issue-body.ts'
import { acquireLease, releaseLease } from '../lib/lease.ts'
import { homePaths, runPaths } from '../lib/paths.ts'
import { confirmPostText } from '../lib/spec-decisions.ts'
import { specCancelMarker, specReadyMarker } from '../lib/spec-markers.ts'
import { readWork } from '../lib/work.ts'
import { BOT_USER, CHANNEL, NOW, NOW_SEC, REPORTER, TEAM_URL, tsAt } from './fixtures/slack-messages.ts'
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
const issue = (n: number, labels: string[], source = 'from-slack', comments: JsonObject[] = [], body = ISSUE_BODY) => ({
  number: n,
  title: ISSUE_TITLE,
  body,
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
  // marked は本文の最後の行に intake の印を置く。groupId は config.mention のメンション先
  o: { labels: string[]; adopted?: boolean; comments?: JsonObject[]; marked?: boolean; groupId?: string },
) => {
  const home = tempHome()
  const gh = fakeGh(tempHome())
  const replies = new Map<string, JsonObject[]>()
  let gone = false
  let postError: string | null = null
  const server = await startSlack((r): SlackReply => {
    if (r.method === 'chat.postMessage') {
      // 本物と同じく、投稿の ts はスレッドの最新の返信より後（返信が無ければ最初の poll の時刻より後）
      const last = Math.max(
        NOW_SEC,
        ...(replies.get(r.params.thread_ts ?? '') ?? []).map((m) => Math.floor(Number(m.ts))),
      )
      return { json: postError ? { ok: false, error: postError } : { ok: true, ts: later(last + 1 - NOW_SEC) } }
    }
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
  if (o.groupId) {
    const config = loadConfig(home) ?? assert.fail('設定がありません')
    saveConfig(home, { ...config, mention: { asked: true, groupId: o.groupId, handle: 'eng' } })
  }
  const body = o.marked ? `${ISSUE_BODY}\n\n${issueMarker(CHANNEL, thread)}` : ISSUE_BODY
  if (o.adopted) {
    // 既存 Issue の取り込みで入れた行（起票者が分からない）
    const db = openDb(homePaths(home).db)
    db.prepare(
      'INSERT INTO adopted(repo,issue_number,channel,ts,labeled,title,url,created_at) VALUES (?,?,?,?,1,?,?,?)',
    ).run('acme/app', 42, CHANNEL, thread, 'title', `${REPO_URL}42`, NOW)
    db.close()
    seedIssues(gh.state, [issue(42, o.labels, 'slack-thread', o.comments, body)])
  } else {
    await seedSubmission(home, { ts: thread, state: 'created', issueNumber: 42, issueUrl: `${REPO_URL}42` })
    seedIssues(gh.state, [issue(42, o.labels, 'from-slack', o.comments, body)])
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
    // chat.postMessage を error で失敗させる（null で戻す）
    failPosts: (error: string | null) => {
      postError = error
    },
    // リースを通さずに最新のメンションを書き換える（collect と apply の間にメンションが記録された形を作る）
    bumpLatest: (ts: string) => {
      const d = db()
      d.prepare('UPDATE spec_talks SET latest_ts=? WHERE repo=? AND issue_number=?').run(ts, 'acme/app', 42)
      d.close()
    },
    poll: (patch: Record<string, string> = {}) => runCliAsync(['poll', '--now', NOW], { ...env, ...patch }),
    collect: async (patch: Record<string, string> = {}) => {
      const r = await runCliAsync(['collect', '--now', NOW], { ...env, ...patch })
      const id = r.stdout.match(/^run=(.+)$/m)?.[1]
      return { r, work: id ? readWork(runPaths(homePaths(home).runsDir, id).workFile) : null }
    },
    apply: (runId: string, decisions: JsonObject, patch: Record<string, string> = {}) => {
      writeFileSync(runPaths(homePaths(home).runsDir, runId).decisionsFile, JSON.stringify(decisions))
      return runCliAsync(['apply', '--run', runId, '--now', NOW], { ...env, ...patch })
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
    // fake-gh の Issue を閉じる
    closeIssue: () => {
      const all = JSON.parse(readFileSync(gh.state, 'utf8')) as Array<{ state: string; updated_at: string }>
      for (const i of all) {
        i.state = 'closed'
        i.updated_at = '2026-11-12T00:59:00Z'
      }
      writeFileSync(gh.state, JSON.stringify(all))
    },
    // fake-gh の今の Issue（本文・ラベル名・コメントの本文）
    issueNow: () => {
      const all = JSON.parse(readFileSync(gh.state, 'utf8')) as Array<{
        body: string
        labels: Array<{ name: string }>
        comments?: Array<{ body: string }>
      }>
      const i = all[0] ?? assert.fail('Issue がありません')
      return { body: i.body, labels: i.labels.map((l) => l.name), comments: (i.comments ?? []).map((c) => c.body) }
    },
    ghCalls: () => ghCalls(gh.log),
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
  f.setTalk({ state: 'confirming', summary: 'まとめ', confirmTs: later(11), rounds: 2 })
  f.relabel(['Backlog'])
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=0/, r.stderr)
  const row = f.talk()
  assert.equal(row?.state, 'waiting')
  // summary は最後の投稿が confirm の間だけ持つ（ready の検査がこれで confirming のあとかを見分ける）
  assert.equal(row?.summary, null)
  assert.equal(row?.confirmTs, null)
  assert.equal(row?.rounds, 2)
})

test('SPK-P12 Backlog から出した confirming は Backlog のままなら confirming を保ち、Ready_Eng から出した confirming は Backlog で waiting になる', async (t) => {
  const f = await fixture(t, { labels: ['Backlog'], comments: [needsSpec(500, '配色が決まっていません')] })
  await f.poll()
  f.reply([{ ts: later(10), user: REPORTER, text: mention('相談です') }])
  await f.poll()
  f.setTalk({ state: 'confirming', summary: 'まとめ', confirmTs: later(11), rounds: 2, fromStatus: 'Backlog' })
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=0/, r.stderr)
  const row = f.talk()
  assert.equal(row?.state, 'confirming')
  assert.equal(row?.summary, 'まとめ')
  assert.equal(row?.confirmTs, later(11))
  // Ready_Eng から出したまとめは、Backlog に動いたら今までどおり waiting
  f.setTalk({ fromStatus: 'Ready_Eng' })
  await f.poll()
  assert.equal(f.talk()?.state, 'waiting')
  assert.equal(f.talk()?.summary, null)
})

test('SPK-P10 confirming から Backlog を経て Ready_Eng に戻ったあとの合意のメンションには ready を使えない', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'], comments: [judged(500, '方針が決まっていません')] })
  await f.poll()
  f.reply([{ ts: later(10), user: REPORTER, text: mention('相談です') }])
  await f.poll()
  f.setTalk({ state: 'confirming', summary: 'まとめ', confirmTs: later(11), rounds: 2 })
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

test('SPK-P11 転記を上限まで失敗して諦めたメンションも、spec talk として記録して答える', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  await f.poll()
  f.reply([{ ts: later(10), user: REPORTER, text: mention('相談です') }])
  for (let i = 1; i < STATUS_MAX_ATTEMPTS; i++) {
    const r = await f.poll({ FAKE_GH_COMMENT: 'fail' })
    assert.match(r.stdout, /agent_work=0/, r.stderr)
    assert.equal(f.talk(), null)
  }
  // 最後の回に転記を諦めて読み取り位置を進める。そのメンションを読み飛ばさない
  const r = await f.poll({ FAKE_GH_COMMENT: 'fail' })
  assert.match(r.stdout, /agent_work=1/, r.stderr)
  assert.match(r.stdout, /relayed=0/)
  assert.equal(f.commentCalls().length, STATUS_MAX_ATTEMPTS)
  assert.equal(f.talk()?.state, 'pending')
  assert.equal(f.talk()?.latestTs, later(10))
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
  f.setTalk({
    state: 'readying',
    summary: 'まとめ',
    confirmTs: later(5),
    agreedTs: later(10),
    agreedName: 'name',
    step: 'body',
    rounds: 3,
  })
  replies.push({ ts: later(20), user: REPORTER, text: mention('もう一点') })
  // 本文を書けない回にして、readying のまま残す（進め終えたときの扱いは SPK-A9）
  const readying = await f.poll({ FAKE_GH_EDIT: 'fail' })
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
  assert.equal(row?.confirmTs, null)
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
  assert.equal(spec?.judgeReason, '画面の配色の方針が決まっていません')
  assert.deepEqual(spec?.thread, [
    { from: 'bot', name: null, text: '前の答えです', attachments: [] },
    { from: 'human', name: `name-${REPORTER}`, text: `@name-${BOT_USER} 赤にしてください xoxb-***`, attachments: [] },
  ])
  assert.deepEqual(spec?.latestMention, { name: `name-${REPORTER}`, text: '赤にしてください xoxb-***' })
  assert.equal(spec?.confirmed, null)
  assert.equal(spec?.approverName, `name-${REPORTER}`)
  assert.equal(spec?.latestFromApprover, true)
  assert.equal(spec?.roundsAnswered, 0)
  assert.equal(spec?.knowledge?.repo, 'acme/app')
  // apply が「collect のあとに新しいメンションが来たか」を見分けられるよう、材料にした ts を残す
  const row = f.talk()
  assert.equal(row?.state, 'pending')
  assert.equal(row?.collectedTs, later(10))
})

test('SPK-C2 判定のコメントが無い Ready_Eng は judgeReason が null', async (t) => {
  const f = await fixture(t, { labels: ['Ready_Eng'] })
  await pendingTalk(f, [{ ts: later(10), user: 'UOTHER001', text: mention('手で Ready_Eng にした Issue です') }])
  const { r, work } = await f.collect()
  assert.equal(r.code, 0, r.stderr)
  assert.equal(work?.specs[0]?.judgeReason, null)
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
  assert.equal(work?.specs[0]?.judgeReason, '信じられる判定')
  const only = await fixture(t, {
    labels: ['Ready_Eng'],
    comments: [judged(501, 'なりすました判定', { association: 'NONE', login: 'stranger' })],
  })
  await pendingTalk(only, [{ ts: later(10), user: REPORTER, text: mention('相談です') }])
  assert.equal((await only.collect()).work?.specs[0]?.judgeReason, null)
})

// orca-team-dispatch-task のマーカー付きのコメント（marker は世代と事象を含む最後の行）
const orcaComment = (
  id: number,
  text: string,
  marker: string,
  author = { association: 'MEMBER', login: 'orca-bot' },
): JsonObject => ({
  id,
  body: `${text}\n\n<!-- orca-auto:${marker} -->`,
  author_association: author.association,
  user: { login: author.login },
  created_at: '2026-11-10T00:00:00Z',
})

test('SPK-C11 判定のあとに orca がより新しい世代の印を書いていれば、その判定は judgeReason に使わない', async (t) => {
  const reason = async (comments: JsonObject[]): Promise<string | null | undefined> => {
    const f = await fixture(t, { labels: ['Ready_Eng'], comments })
    await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('相談です') }])
    return (await f.collect()).work?.specs[0]?.judgeReason
  }
  // gen1 で Ready_Eng → 人が戻して gen2 が走った → そのあとエンジニアが手で Ready_Eng にした。答えるだけにする
  assert.equal(
    await reason([
      judged(500, '方針が決まっていません'),
      orcaComment(501, '実装を始めました', 'in-progress:2:started'),
    ]),
    null,
  )
  // 信じられない書き手の新しい世代の印と、同じ世代の印では消えない
  assert.equal(
    await reason([
      judged(500, '方針が決まっていません'),
      orcaComment(501, '実装を始めました', 'in-progress:1:started'),
      orcaComment(502, 'なりすまし', 'in-progress:2:started', { association: 'NONE', login: 'stranger' }),
    ]),
    '方針が決まっていません',
  )
  // 新しい世代の判定があれば、その理由を使う
  assert.equal(
    await reason([
      judged(500, '古い理由'),
      orcaComment(501, '実装を始めました', 'in-progress:2:started'),
      orcaComment(502, '新しい理由', 'ready-eng:2:judged'),
    ]),
    '新しい理由',
  )
})

// orca-team-dispatch-task が仕様待ちで Backlog にしたときの、聞きたいことのコメント
const needsSpec = (id: number, reason: string, generation = 1, author = { association: 'MEMBER', login: 'orca-bot' }) =>
  orcaComment(id, reason, `backlog:${generation}:needs-spec`, author)

test('SPK-C12 needs-spec のコメントがある Backlog の Issue は、その聞きたいことを judgeReason にする', async (t) => {
  const reason = async (comments: JsonObject[], labels = ['Backlog']): Promise<string | null | undefined> => {
    const f = await fixture(t, { labels, comments })
    await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('相談です') }])
    return (await f.collect()).work?.specs[0]?.judgeReason
  }
  assert.equal(
    await reason([needsSpec(500, '- 配色はどうしますか\n- 対象の画面はどれですか')]),
    '- 配色はどうしますか\n- 対象の画面はどれですか',
  )
  // 印の無い Backlog は答えるだけ
  assert.equal(await reason([]), null)
  assert.equal(await reason([orcaComment(500, '別のコメント', 'backlog:1:created')]), null)
  // 信じられない書き手の印は読まない
  assert.equal(await reason([needsSpec(500, 'なりすまし', 1, { association: 'NONE', login: 'stranger' })]), null)
  // needs-spec より新しい世代の orca の印があれば（orca が拾い直したあと）読まない。同じ世代の印では消えない
  assert.equal(await reason([needsSpec(500, '聞きたいこと'), orcaComment(501, '開始', 'in-progress:2:started')]), null)
  assert.equal(
    await reason([needsSpec(500, '聞きたいこと'), orcaComment(501, '開始', 'in-progress:1:started')]),
    '聞きたいこと',
  )
  // Ready_Eng の Issue は judged だけを読み、Backlog の needs-spec は読まない（逆も同じ）
  assert.equal(await reason([needsSpec(500, '聞きたいこと')], ['Ready_Eng']), null)
  assert.equal(await reason([judged(500, '判定の理由')]), null)
})

test('SPK-C4 何度答えた行も打ち切らず、答えた回数だけを渡す', async (t) => {
  const f = await fixture(t, { labels: ['Backlog'] })
  await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('まだ相談です') }])
  f.setTalk({ rounds: 50, summary: '前に出したまとめ', confirmTs: later(5) })
  const { work } = await f.collect()
  const spec = work?.specs[0]
  assert.equal(spec?.status, 'Backlog')
  assert.equal(spec?.judgeReason, null)
  assert.equal(spec?.roundsAnswered, 50)
  assert.equal(spec?.confirmed, '前に出したまとめ')
  assert.equal(f.talk()?.state, 'pending')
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
      { key: 'xoxb-123-secret', action: 'reply', message: '答え', sources: [] },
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

test('SPK-D10 needs-spec のある Backlog の item は confirm と ready を使え、理由が無い Backlog では断る', async (t) => {
  const f = await fixture(t, {
    labels: ['Backlog'],
    comments: [needsSpec(500, '配色が決まっていません')],
    marked: true,
  })
  await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('赤でお願いします') }])
  const { work } = await f.collect()
  const runId = work?.runId ?? assert.fail('work.json がありません')
  assert.equal(work?.specs[0]?.status, 'Backlog')
  // まとめを出す前の ready は、Backlog でも断る（まとめが先）
  const early = await f.apply(runId, { runId, decisions: [], specs: [{ key: 'acme/app#42', action: 'ready' }] })
  assert.equal(early.code, 3)
  assert.match(early.stderr, /key=acme\/app#42 ready はまとめを出したあと/)
  const confirmed = await f.apply(runId, {
    runId,
    decisions: [],
    specs: [{ key: 'acme/app#42', action: 'confirm', message: 'まとめました', summary: '- 赤にする' }],
  })
  assert.equal(confirmed.code, 0, confirmed.stderr)
  assert.equal(f.talk()?.state, 'confirming')
  // confirm を適用したときのステータスを残す（ready と最後のラベルの付け替えが使う）
  assert.equal(f.talk()?.fromStatus, 'Backlog')
  const plain = await fixture(t, { labels: ['Backlog'] })
  await pendingTalk(plain, [{ ts: later(10), user: REPORTER, text: mention('赤でお願いします') }])
  const w = (await plain.collect()).work
  const id = w?.runId ?? assert.fail('work.json がありません')
  const refused = await plain.apply(id, {
    runId: id,
    decisions: [],
    specs: [{ key: 'acme/app#42', action: 'confirm', message: 'まとめました', summary: '- 赤にする' }],
  })
  assert.equal(refused.code, 3)
  assert.match(refused.stderr, /key=acme\/app#42 confirm は判定の理由がある/)
  assert.equal(plain.talk()?.state, 'pending')
})

const KEY = 'acme/app#42'
const SUMMARY =
  '## 変えること\n- 保存ボタンを赤にする（@octocat が確かめる）\n\n## 確定した仕様\n- 見出しと同じ行が summary にあっても壊れない'
// 判定の理由がある Ready_Eng の Issue（本文の最後の行は intake の印）
const specFixture = (t: Parameters<typeof fixture>[0], o: { groupId?: string } = {}) =>
  fixture(t, { labels: ['Ready_Eng'], comments: [judged(500, '配色の方針が決まっていません')], marked: true, ...o })
type Fixture = Awaited<ReturnType<typeof fixture>>
// 起票者のメンションを足して poll で pending にし、collect した run の id を返す
const mentionAndCollect = async (f: Fixture, replies: JsonObject[], ts: string, text: string): Promise<string> => {
  replies.push({ ts, user: REPORTER, text: mention(text) })
  f.reply(replies)
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=1/, r.stderr)
  const { r: collected, work } = await f.collect()
  assert.equal(collected.code, 0, collected.stderr)
  return work?.runId ?? assert.fail('work.json がありません')
}
const decide = (f: Fixture, runId: string, spec: JsonObject, patch: Record<string, string> = {}) =>
  f.apply(runId, { runId, decisions: [], specs: [{ key: KEY, ...spec }] }, patch)
// at 秒のメンションに confirm でまとめを出し、at + 10 秒の起票者の「OK」を collect したところまで進める
const agree = async (f: Fixture, replies: JsonObject[], at: number, summary: string): Promise<string> => {
  const runId = await mentionAndCollect(f, replies, later(at), '配色を相談したいです')
  const confirmed = await decide(f, runId, { action: 'confirm', message: 'まとめました', summary })
  assert.equal(confirmed.code, 0, confirmed.stderr)
  return mentionAndCollect(f, replies, later(at + 10), 'OK')
}
// 本文に足す節（合意した時刻は合意のメンションの ts）
const section = (agreedSec: number, summary: string): string =>
  [
    SPEC_SECTION_HEADING,
    '',
    SPEC_TEXT.sectionMeta
      .replace('{at}', new Date((NOW_SEC + agreedSec) * 1000).toISOString())
      .replace('{name}', `name-${REPORTER}`),
    '',
    neutralizeMentions(summary),
    '',
    SPEC_SECTION_END,
  ].join('\n')
const lastLine = (text: string): string | undefined =>
  text
    .split('\n')
    .filter((l) => l.trim())
    .at(-1)
const editCalls = (f: Fixture) => f.ghCalls().filter((c) => c.argv.slice(0, 2).join(' ') === 'issue edit')

test('SPK-A1 reply を投稿し waiting になり、rounds が 1 増える。confirming のあとの reply は summary を消し、次の ready は断られる', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  const replies: JsonObject[] = []
  const runId = await mentionAndCollect(f, replies, later(10), 'ボタンは何色にできますか')
  const before = f.posts().length
  const r = await decide(f, runId, { action: 'reply', message: '赤か青にできます <!channel>', sources: [] })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^spec key=acme\/app#42 state=waiting$/m)
  // Claude の文はエスケープし、メンションは apply が足す
  assert.deepEqual(f.posts().slice(before), [
    { text: `<@${REPORTER}> 赤か青にできます &lt;!channel&gt;`, thread: f.thread },
  ])
  assert.equal(f.talk()?.state, 'waiting')
  assert.equal(f.talk()?.rounds, 1)
  // confirm のあとに答え直したら、合意の前にまとめを出し直させる
  const confirmRun = await mentionAndCollect(f, replies, later(20), 'まとめてください')
  assert.equal((await decide(f, confirmRun, { action: 'confirm', message: 'まとめ', summary: SUMMARY })).code, 0)
  assert.equal(f.talk()?.summary, SUMMARY)
  const replyRun = await mentionAndCollect(f, replies, later(30), 'もう一点だけ')
  assert.equal(f.talk()?.summary, SUMMARY)
  const answered = await decide(f, replyRun, { action: 'reply', message: '答えます', sources: [] })
  assert.equal(answered.code, 0, answered.stderr)
  assert.equal(f.talk()?.state, 'waiting')
  assert.equal(f.talk()?.summary, null)
  assert.equal(f.talk()?.confirmTs, null)
  assert.equal(f.talk()?.rounds, 3)
  const readyRun = await mentionAndCollect(f, replies, later(40), 'OK')
  const refused = await decide(f, readyRun, { action: 'ready' })
  assert.equal(refused.code, 3)
  assert.match(refused.stderr, /key=acme\/app#42 ready/)
  assert.equal(editCalls(f).length, 0)
})

test('SPK-A2 confirm で summary とメンションの案内を投稿し、confirming になる', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  const runId = await mentionAndCollect(f, [], later(10), 'まとめてください')
  const before = f.posts().length
  const r = await decide(f, runId, { action: 'confirm', message: 'この内容でまとめました', summary: SUMMARY })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^spec key=acme\/app#42 state=confirming$/m)
  // 検査した文と投稿する文が同じになるよう、confirmPostText にメンションを付けて出す
  assert.deepEqual(f.posts().slice(before), [
    { text: `<@${REPORTER}> ${confirmPostText('この内容でまとめました', SUMMARY)}`, thread: f.thread },
  ])
  assert.ok(f.posts().at(-1)?.text.endsWith(SPEC_TEXT.confirmFooter))
  const row = f.talk()
  assert.equal(row?.state, 'confirming')
  assert.equal(row?.summary, SUMMARY)
  // 合意は、この投稿の ts（fake は最新の返信の +1 秒）より後のメンションだけ
  assert.equal(row?.confirmTs, later(11))
  assert.equal(row?.rounds, 1)
})

test('SPK-A3 ready で本文の節（見出し・合意した人・summary）、印付きのコメント、ラベルの Ready_Eng→Ready、スレッドの知らせが、この順にそろう', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  const runId = await agree(f, [], 10, SUMMARY)
  const gh = f.ghCalls().length
  const before = f.posts().length
  const r = await decide(f, runId, { action: 'ready' })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^spec key=acme\/app#42 state=ready$/m)
  const now = f.issueNow()
  // 節は最後の行の印の手前に入り、印は最後の行のまま
  assert.equal(now.body, `${ISSUE_BODY}\n\n${section(20, SUMMARY)}\n\n${issueMarker(CHANNEL, f.thread)}`)
  // summary の GitHub のメンションは通知しない形にする
  assert.ok(now.body.includes(`@${ZERO_WIDTH_SPACE}octocat`))
  assert.doesNotMatch(now.body, /@octocat/)
  const comment = now.comments.at(-1) ?? assert.fail('コメントがありません')
  assert.equal(
    comment,
    `${SPEC_TEXT.readyComment.replace('{link}', `${TEAM_URL}archives/${CHANNEL}/p${f.thread.replace('.', '')}`)}\n\n${specReadyMarker(CHANNEL, later(20))}`,
  )
  assert.deepEqual(now.labels, ['from-slack', 'Ready'])
  // 本文 → コメント → ラベルの順に書く
  const writes = f
    .ghCalls()
    .slice(gh)
    .filter((c) => ['issue edit', 'issue comment'].includes(c.argv.slice(0, 2).join(' ')))
    .map((c) => c.argv.find((a) => a.startsWith('--') && a !== '--repo'))
  // ラベルは Ready を足してから Ready_Eng を外す（途中で止まっても Ready_Eng が残る）
  assert.deepEqual(writes, ['--body-file', '--body', '--add-label', '--remove-label'])
  assert.deepEqual(f.posts().slice(before), [{ text: `<@${REPORTER}> ${SPEC_TEXT.readyThread}`, thread: f.thread }])
  const row = f.talk()
  assert.equal(row?.state, 'ready')
  assert.equal(row?.agreedTs, later(20))
  assert.equal(row?.agreedName, `name-${REPORTER}`)
  assert.equal(row?.step, null)
})

test('SPK-A4 ready の本文に入るのは行の summary だけ', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  const runId = await agree(f, [], 10, SUMMARY)
  // 決定ファイルに余計な欄を書いても無視される
  const r = await decide(f, runId, { action: 'ready', summary: '合意していない仕様', message: '余計な文' })
  assert.equal(r.code, 0, r.stderr)
  const body = f.issueNow().body
  assert.ok(body.includes(neutralizeMentions(SUMMARY)))
  assert.doesNotMatch(body, /合意していない仕様|余計な文/)
  assert.doesNotMatch(f.issueNow().comments.join('\n'), /合意していない仕様|余計な文/)
  assert.ok(!f.posts().some((p) => /合意していない仕様|余計な文/.test(p.text)))
})

test('SPK-A5 ラベルの前に人が In progress にしていたら、cancel の印を書いて ended', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  const runId = await agree(f, [], 10, SUMMARY)
  f.relabel(['In progress'])
  const before = f.posts().length
  const r = await decide(f, runId, { action: 'ready' })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^spec key=acme\/app#42 state=ended$/m)
  const now = f.issueNow()
  // 人の付けたステータスは上書きしない。本文の節は合意した仕様なので残す
  assert.deepEqual(now.labels, ['from-slack', 'In progress'])
  assert.ok(now.body.includes(section(20, SUMMARY)))
  assert.equal(lastLine(now.comments.at(-2) ?? ''), specReadyMarker(CHANNEL, later(20)))
  assert.equal(lastLine(now.comments.at(-1) ?? ''), specCancelMarker(CHANNEL, later(20)))
  assert.equal(editCalls(f).filter((c) => c.argv.includes('--add-label')).length, 0)
  assert.deepEqual(f.posts().slice(before), [])
  assert.equal(f.talk()?.state, 'ended')
})

test('SPK-A6 本文を書いた直後に落ちても、次の poll で節を二重に足さずにコメントから続ける', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  const runId = await agree(f, [], 10, SUMMARY)
  const lost = await decide(f, runId, { action: 'ready' }, { FAKE_GH_EDIT: 'lost' })
  assert.equal(lost.code, 1)
  assert.match(lost.stdout, /^pending key=acme\/app#42 state=readying error=/m)
  assert.doesNotMatch(lost.stdout + lost.stderr, /xoxb-123-secret/)
  assert.equal(f.talk()?.step, 'body')
  assert.equal(f.talk()?.attempts, 1)
  assert.equal(f.issueNow().comments.filter((c) => c.includes('spec-ready')).length, 0)
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=0/, r.stderr)
  const now = f.issueNow()
  assert.equal(now.body, `${ISSUE_BODY}\n\n${section(20, SUMMARY)}\n\n${issueMarker(CHANNEL, f.thread)}`)
  assert.equal(editCalls(f).filter((c) => c.argv.includes('--body-file')).length, 1)
  assert.equal(now.comments.filter((c) => lastLine(c) === specReadyMarker(CHANNEL, later(20))).length, 1)
  assert.deepEqual(now.labels, ['from-slack', 'Ready'])
  assert.equal(f.talk()?.state, 'ready')
})

test('SPK-A7 答えた回数に上限は無く、何度答えたあとでも reply を投稿し、end は断る', async (t) => {
  const f = await specFixture(t, { groupId: 'S0ENG0001' })
  await f.poll()
  f.reply([{ ts: later(10), user: REPORTER, text: mention('まだ決まりません') }])
  assert.match((await f.poll()).stdout, /agent_work=1/)
  // collect はリースを持つので、その前に何度も答えた会話にしておく
  f.setTalk({ rounds: 50 })
  const { work } = await f.collect()
  const runId = work?.runId ?? assert.fail('work.json がありません')
  const before = f.posts().length
  const refused = await decide(f, runId, { action: 'end', message: 'ここまでにします' })
  assert.equal(refused.code, 3)
  assert.equal(f.posts().length, before)
  const r = await decide(f, runId, { action: 'reply', message: 'もう少し聞かせてください', sources: [] })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^spec key=acme\/app#42 state=waiting$/m)
  assert.equal(f.posts().length, before + 1)
  assert.equal(f.talk()?.state, 'waiting')
  assert.equal(f.talk()?.rounds, 51)
})

test('SPK-A8 2 回目の合意は節を置き換える', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  const replies: JsonObject[] = []
  const first = await agree(f, replies, 10, SUMMARY)
  assert.equal((await decide(f, first, { action: 'ready' })).code, 0)
  // エンジニアが Ready_Eng に戻し、もう一度話す
  f.relabel(['Ready_Eng'])
  await f.poll()
  const second = '## 変えること\n- 保存ボタンを青にする'
  const runId = await agree(f, replies, 100, second)
  const r = await decide(f, runId, { action: 'ready' })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^spec key=acme\/app#42 state=ready$/m)
  const now = f.issueNow()
  assert.equal(now.body, `${ISSUE_BODY}\n\n${section(110, second)}\n\n${issueMarker(CHANNEL, f.thread)}`)
  assert.equal(lastLine(now.comments.at(-1) ?? ''), specReadyMarker(CHANNEL, later(110)))
  assert.deepEqual(now.labels, ['from-slack', 'Ready'])
})

test('SPK-A9 readying の間に来たメンションは、Ready にし終えたあとで pending にして答える', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  const replies: JsonObject[] = []
  const runId = await agree(f, replies, 10, SUMMARY)
  const failed = await decide(f, runId, { action: 'ready' }, { FAKE_GH_EDIT: 'fail' })
  assert.equal(failed.code, 1)
  assert.equal(f.talk()?.state, 'readying')
  replies.push({ ts: later(40), user: REPORTER, text: mention('やっぱり一点だけ') })
  const before = f.posts().length
  const r = await f.poll()
  // 段は最後まで進め、そのあとで新しいメンションに答えるよう Claude を起こす
  assert.match(r.stdout, /agent_work=1/, r.stderr)
  const now = f.issueNow()
  assert.ok(now.body.includes(section(20, SUMMARY)))
  assert.deepEqual(now.labels, ['from-slack', 'Ready'])
  assert.ok(
    f
      .posts()
      .slice(before)
      .some((p) => p.text === `<@${REPORTER}> ${SPEC_TEXT.readyThread}`),
  )
  const row = f.talk()
  assert.equal(row?.state, 'pending')
  assert.equal(row?.latestTs, later(40))
  assert.equal(row?.rounds, 0)
  assert.equal(row?.summary, null)
  assert.equal(row?.confirmTs, null)
  assert.equal(row?.agreedTs, null)
  assert.equal(row?.step, null)
  assert.equal(row?.collectedTs, null)
})

test('SPK-A10 投稿の失敗は collect をまたいで数え、STATUS_MAX_ATTEMPTS で ended にする', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  let runId = await mentionAndCollect(f, [], later(10), '相談です')
  f.failPosts('msg_too_long')
  for (let i = 1; i <= STATUS_MAX_ATTEMPTS; i++) {
    if (i > 1) {
      const { r, work } = await f.collect()
      assert.equal(r.code, 0, r.stderr)
      runId = work?.runId ?? assert.fail('work.json がありません')
    }
    const r = await decide(f, runId, { action: 'reply', message: '答えます', sources: [] })
    assert.equal(r.code, 1, r.stderr)
    const state = i < STATUS_MAX_ATTEMPTS ? 'pending' : 'ended'
    assert.match(r.stdout, new RegExp(`^pending key=acme/app#42 state=${state} error=msg_too_long$`, 'm'))
    assert.equal(f.talk()?.attempts, i)
  }
  assert.equal(f.talk()?.state, 'ended')
  assert.equal(f.talk()?.lastError, 'msg_too_long')
  // ended の行では Claude を起こさない
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=0/, r.stderr)
})

// label の段まで進んだ readying の行（ready のコメントは書いたあと）
const readyingAtLabel = async (t: Parameters<typeof fixture>[0], attempts: number): Promise<Fixture> => {
  const f = await specFixture(t)
  await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('OK') }])
  f.setTalk({
    state: 'readying',
    step: 'label',
    stepAt: NOW,
    summary: SUMMARY,
    confirmTs: later(5),
    agreedTs: later(10),
    agreedName: 'name',
    attempts,
  })
  return f
}

test('SPK-A11 ラベルの段で上限に達したら、打ち消しの印を書いてから ended にする', async (t) => {
  const labelStep = () => readyingAtLabel(t, STATUS_MAX_ATTEMPTS - 1)
  const f = await labelStep()
  const r = await f.poll({ FAKE_GH_EDIT: 'fail' })
  assert.match(r.stderr, /spec key=acme\/app#42/)
  const now = f.issueNow()
  assert.deepEqual(now.labels, ['from-slack', 'Ready_Eng'])
  assert.equal(lastLine(now.comments.at(-1) ?? ''), specCancelMarker(CHANNEL, later(10)))
  assert.equal(f.talk()?.state, 'ended')
  assert.equal(f.talk()?.attempts, STATUS_MAX_ATTEMPTS)
  // 打ち消しも書けなければ、印が残りうることを lastError に残す
  const g = await labelStep()
  await g.poll({ FAKE_GH_EDIT: 'fail', FAKE_GH_COMMENT: 'fail' })
  assert.ok(!g.issueNow().comments.some((c) => lastLine(c) === specCancelMarker(CHANNEL, later(10))))
  assert.equal(g.talk()?.state, 'ended')
  assert.match(g.talk()?.lastError ?? '', /Ready の印のコメントが残っているかもしれません/)
  assert.doesNotMatch(g.talk()?.lastError ?? '', /xoxb-123-secret/)
})

test('SPK-A12 コメントの応答が届かなくても、次の poll で印を見つけて二重に書かない', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  const runId = await agree(f, [], 10, SUMMARY)
  const lost = await decide(f, runId, { action: 'ready' }, { FAKE_GH_COMMENT: 'lost' })
  assert.equal(lost.code, 1)
  assert.match(lost.stdout, /^pending key=acme\/app#42 state=readying error=/m)
  assert.equal(f.talk()?.step, 'comment')
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=0/, r.stderr)
  const now = f.issueNow()
  assert.equal(now.comments.filter((c) => lastLine(c) === specReadyMarker(CHANNEL, later(20))).length, 1)
  assert.deepEqual(now.labels, ['from-slack', 'Ready'])
  assert.equal(f.talk()?.state, 'ready')
})

test('SPK-A13 collect のあとに新しいメンションが記録されていたら、投稿せずに pending のまま残す', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  const runId = await mentionAndCollect(f, [], later(10), '相談です')
  // リースが切れて、その間に poll が記録した形（ふだんはリースで poll が止まる。その通り道は SPK-A19）
  f.bumpLatest(later(20))
  const before = f.posts().length
  const r = await decide(f, runId, { action: 'reply', message: '答えます', sources: [] })
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stdout, /^pending key=acme\/app#42 state=pending error=collect のあとに新しいメンションが来た/m)
  assert.equal(f.posts().length, before)
  const row = f.talk()
  assert.equal(row?.state, 'pending')
  assert.equal(row?.rounds, 0)
  assert.equal(row?.attempts, 0)
})

test('SPK-A14 届いたのに失敗が返った confirm のあとは、前のまとめで ready を通さない', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  const replies: JsonObject[] = []
  const first = await mentionAndCollect(f, replies, later(10), 'まとめてください')
  assert.equal((await decide(f, first, { action: 'confirm', message: 'まとめ', summary: 'まとめ A' })).code, 0)
  const second = await mentionAndCollect(f, replies, later(20), '直してください')
  assert.equal(f.talk()?.summary, 'まとめ A')
  // Slack には届いたが、応答は失敗だった
  f.failPosts('msg_too_long')
  const lost = await decide(f, second, { action: 'confirm', message: '直しました', summary: 'まとめ B' })
  assert.equal(lost.code, 1, lost.stderr)
  assert.match(f.posts().at(-1)?.text ?? '', /まとめ B/)
  assert.equal(f.talk()?.state, 'pending')
  assert.equal(f.talk()?.summary, null)
  assert.equal(f.talk()?.confirmTs, null)
  f.failPosts(null)
  // 起票者は見えた B に「OK」と言う。行に B は無いので ready は断られ、まとめを出し直させる
  const agreed = await mentionAndCollect(f, replies, later(30), 'OK')
  const r = await decide(f, agreed, { action: 'ready' })
  assert.equal(r.code, 3)
  assert.match(r.stderr, /key=acme\/app#42 ready/)
  assert.equal(editCalls(f).length, 0)
})

test('SPK-A15 Ready_Eng と Ready が両方付いた（付け替えが途中で止まった）ときは、Ready_Eng を外して続ける', async (t) => {
  const f = await readyingAtLabel(t, 1)
  f.relabel(['Ready_Eng', 'Ready'])
  const gh = editCalls(f).length
  const r = await f.poll()
  assert.match(r.stdout, /agent_work=0/, r.stderr)
  assert.deepEqual(f.issueNow().labels, ['from-slack', 'Ready'])
  const edits = editCalls(f).slice(gh)
  assert.equal(edits.length, 1)
  // Ready はもう付いているので足さず、Ready_Eng を外すだけ
  assert.ok(edits[0]?.argv.includes('--remove-label'))
  assert.ok(!edits[0]?.argv.includes('--add-label'))
  assert.ok(!f.issueNow().comments.some((c) => lastLine(c) === specCancelMarker(CHANNEL, later(10))))
  assert.equal(f.talk()?.state, 'ready')
})

test('SPK-A16 最後の回の付け替えが効いたのに失敗が返ったら、読み直して Ready として続ける', async (t) => {
  const f = await readyingAtLabel(t, STATUS_MAX_ATTEMPTS - 1)
  f.relabel(['Ready_Eng', 'Ready'])
  const before = f.posts().length
  // Ready_Eng を外す呼び出しは書けたが、応答は失敗だった
  await f.poll({ FAKE_GH_EDIT: 'lost' })
  const now = f.issueNow()
  assert.deepEqual(now.labels, ['from-slack', 'Ready'])
  // Ready は intake が付けたので、打ち消しの印は書かない
  assert.ok(!now.comments.some((c) => lastLine(c) === specCancelMarker(CHANNEL, later(10))))
  assert.ok(
    f
      .posts()
      .slice(before)
      .some((p) => p.text === `<@${REPORTER}> ${SPEC_TEXT.readyThread}`),
  )
  assert.equal(f.talk()?.state, 'ready')
})

test('SPK-A17 ラベルの前に Issue が閉じられていたら、ラベルを変えずに打ち消しの印を書いて ended', async (t) => {
  const f = await readyingAtLabel(t, 0)
  f.closeIssue()
  const gh = editCalls(f).length
  await f.poll()
  const now = f.issueNow()
  assert.deepEqual(now.labels, ['from-slack', 'Ready_Eng'])
  assert.equal(editCalls(f).length, gh)
  assert.equal(lastLine(now.comments.at(-1) ?? ''), specCancelMarker(CHANNEL, later(10)))
  assert.equal(f.talk()?.state, 'ended')
})

test('SPK-A18 まとめの投稿より前に書かれた「OK」では ready を通さず、confirmed を null にして渡す', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  const replies: JsonObject[] = []
  // 起票者が +10 にメンションし、collect が走る（リースは apply まで持ち続ける）
  const runId = await mentionAndCollect(f, replies, later(10), 'Xでお願いします')
  // Claude の作業中に、起票者がまとめの投稿より前の +15 に「OK」と書く（自分の前の発言への OK）
  replies.push({ ts: later(15), user: REPORTER, text: mention('OK、それで進めてください') })
  f.reply(replies)
  // apply が confirm を投稿し（fake の ts は最新の返信の +1 秒 = +16）、summary と投稿の ts を保存する
  const c = await decide(f, runId, { action: 'confirm', message: 'まとめました', summary: SUMMARY })
  assert.equal(c.code, 0, c.stderr)
  assert.equal(f.talk()?.confirmTs, later(16))
  // 次の poll が +15 を記録する: confirming → pending、summary と confirmTs は残る
  const p = await f.poll()
  assert.match(p.stdout, /agent_work=1/, p.stderr)
  assert.equal(f.talk()?.summary, SUMMARY)
  const { work } = await f.collect()
  // 起票者はまとめを見る前に書いたので、Claude には確認済みのまとめとして見せない
  assert.equal(work?.specs[0]?.confirmed, null)
  const staleRun = work?.runId ?? assert.fail('work.json がありません')
  const r = await decide(f, staleRun, { action: 'ready' })
  assert.equal(r.code, 3)
  assert.match(r.stderr, /key=acme\/app#42 ready/)
  assert.equal(editCalls(f).length, 0)
  assert.doesNotMatch(f.issueNow().body, /確定した仕様/)
  // Claude はまとめを出し直す。その投稿より後の「OK」なら通る
  assert.equal(
    (await decide(f, staleRun, { action: 'confirm', message: 'まとめ直しました', summary: SUMMARY })).code,
    0,
  )
  const agreed = await mentionAndCollect(f, replies, later(30), 'OK')
  const ok = await decide(f, agreed, { action: 'ready' })
  assert.equal(ok.code, 0, ok.stderr)
  assert.equal(f.talk()?.state, 'ready')
})

test('SPK-A19 collect のあとに Slack へ来たメンションがあれば ready を断って pending のまま残し、次の poll で記録する', async (t) => {
  const f = await specFixture(t)
  await f.poll()
  const replies: JsonObject[] = []
  const runId = await agree(f, replies, 10, SUMMARY)
  // Claude の作業中に起票者がもう一点書く。リースは collect から apply まで続くので、poll はまだ記録できない
  replies.push({ ts: later(30), user: REPORTER, text: mention('やっぱり Z も') })
  const busy = await f.poll()
  assert.match(busy.stdout, /result=busy/, busy.stderr)
  assert.equal(f.talk()?.latestTs, later(20))
  const r = await decide(f, runId, { action: 'ready' })
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stdout, /^pending key=acme\/app#42 state=pending error=collect のあとに新しいメンションが来た/m)
  assert.equal(editCalls(f).length, 0)
  assert.ok(!f.issueNow().comments.some((c) => c.includes('spec-ready')))
  const row = f.talk()
  assert.equal(row?.state, 'pending')
  assert.equal(row?.summary, SUMMARY)
  assert.equal(row?.attempts, 0)
  // 次の poll がメンションを記録し、Claude を起こす（「Z も」を読んでから決め直す）
  const p = await f.poll()
  assert.match(p.stdout, /agent_work=1/, p.stderr)
  assert.equal(f.talk()?.latestTs, later(30))
  assert.equal(f.talk()?.state, 'pending')
})

test('SPK-A20 ラベルの段で上限に達したとき Ready が残っていれば、先に Ready を外してから打ち消す。外せなければ打ち消さない', async (t) => {
  // Ready は付いたが Ready_Eng を外せない。最後の回に自分の付けた Ready を外し、打ち消しの印を書いて ended
  const f = await readyingAtLabel(t, STATUS_MAX_ATTEMPTS - 1)
  f.relabel(['Ready_Eng', 'Ready'])
  await f.poll({ FAKE_GH_EDIT_FAIL_REMOVE: 'Ready_Eng' })
  const now = f.issueNow()
  assert.deepEqual(now.labels, ['from-slack', 'Ready_Eng'])
  assert.equal(lastLine(now.comments.at(-1) ?? ''), specCancelMarker(CHANNEL, later(10)))
  assert.equal(f.talk()?.state, 'ended')
  assert.equal(f.talk()?.attempts, STATUS_MAX_ATTEMPTS)
  // Ready も外せなければ、打ち消しの印は書かない（Ready の印が orca の merge の関門を保つ）。両方残りうることを残す
  const g = await readyingAtLabel(t, STATUS_MAX_ATTEMPTS - 1)
  g.relabel(['Ready_Eng', 'Ready'])
  await g.poll({ FAKE_GH_EDIT: 'fail' })
  assert.deepEqual(g.issueNow().labels, ['from-slack', 'Ready_Eng', 'Ready'])
  assert.ok(!g.issueNow().comments.some((c) => lastLine(c) === specCancelMarker(CHANNEL, later(10))))
  assert.equal(g.talk()?.state, 'ended')
  assert.match(g.talk()?.lastError ?? '', /Ready と Ready_Eng が両方残っているかもしれません/)
})

// 仕様待ちで Backlog にされた Issue（本文の最後の行は intake の印）
const backlogFixture = (t: Parameters<typeof fixture>[0]) =>
  fixture(t, { labels: ['Backlog'], comments: [needsSpec(500, '配色の方針が決まっていません')], marked: true })

test('SPK-A21 needs-spec の Backlog の Issue で合意すると、本文に仕様を足し、印付きのコメントを書き、Ready を足して Backlog を外す', async (t) => {
  const f = await backlogFixture(t)
  await f.poll()
  const runId = await agree(f, [], 10, SUMMARY)
  assert.equal(f.talk()?.fromStatus, 'Backlog')
  const gh = f.ghCalls().length
  const before = f.posts().length
  const r = await decide(f, runId, { action: 'ready' })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /^spec key=acme\/app#42 state=ready$/m)
  const now = f.issueNow()
  assert.equal(now.body, `${ISSUE_BODY}\n\n${section(20, SUMMARY)}\n\n${issueMarker(CHANNEL, f.thread)}`)
  assert.equal(lastLine(now.comments.at(-1) ?? ''), specReadyMarker(CHANNEL, later(20)))
  assert.deepEqual(now.labels, ['from-slack', 'Ready'])
  // 順は Ready_Eng の例と同じ。Ready を足してから Backlog を外す
  const writes = f
    .ghCalls()
    .slice(gh)
    .filter((c) => ['issue edit', 'issue comment'].includes(c.argv.slice(0, 2).join(' ')))
    .map((c) => c.argv.find((a) => a.startsWith('--') && a !== '--repo'))
  assert.deepEqual(writes, ['--body-file', '--body', '--add-label', '--remove-label'])
  const removed = editCalls(f).find((c) => c.argv.includes('--remove-label'))
  assert.ok(removed?.argv.includes('Backlog'))
  assert.deepEqual(f.posts().slice(before), [{ text: `<@${REPORTER}> ${SPEC_TEXT.readyThread}`, thread: f.thread }])
  assert.equal(f.talk()?.state, 'ready')
  // 次の poll は Backlog → Ready の変化を知らせない（spec talk が自分で知らせた）
  await f.poll()
  assert.deepEqual(f.posts().slice(before), [{ text: `<@${REPORTER}> ${SPEC_TEXT.readyThread}`, thread: f.thread }])

  // 人が先に Ready_Eng にしていたら、付け替えず cancel の印を書いて ended
  const g = await backlogFixture(t)
  await g.poll()
  const id = await agree(g, [], 10, SUMMARY)
  g.relabel(['Ready_Eng'])
  const cancelled = await decide(g, id, { action: 'ready' })
  assert.equal(cancelled.code, 0, cancelled.stderr)
  assert.match(cancelled.stdout, /^spec key=acme\/app#42 state=ended$/m)
  assert.deepEqual(g.issueNow().labels, ['from-slack', 'Ready_Eng'])
  assert.equal(editCalls(g).filter((c) => c.argv.includes('--add-label')).length, 0)
  assert.equal(lastLine(g.issueNow().comments.at(-1) ?? ''), specCancelMarker(CHANNEL, later(20)))
  assert.equal(g.talk()?.state, 'ended')
})

test('SPK-A22 Backlog の付け替えが途中で止まって Ready と Backlog が両方付いていても、Backlog を外して続ける', async (t) => {
  const f = await backlogFixture(t)
  await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('OK') }])
  f.setTalk({
    state: 'readying',
    step: 'label',
    stepAt: NOW,
    summary: SUMMARY,
    confirmTs: later(5),
    agreedTs: later(10),
    agreedName: 'name',
    fromStatus: 'Backlog',
  })
  f.relabel(['Backlog', 'Ready'])
  const gh = editCalls(f).length
  await f.poll()
  assert.deepEqual(f.issueNow().labels, ['from-slack', 'Ready'])
  const edits = editCalls(f).slice(gh)
  assert.equal(edits.length, 1)
  assert.ok(edits[0]?.argv.includes('--remove-label'))
  assert.equal(f.talk()?.state, 'ready')
})

test('SPK-A23 Backlog の会話で Ready も外せなかったときの lastError は、残りうるラベルを Ready と Backlog と書く', async (t) => {
  const f = await backlogFixture(t)
  await pendingTalk(f, [{ ts: later(10), user: REPORTER, text: mention('OK') }])
  f.setTalk({
    state: 'readying',
    step: 'label',
    stepAt: NOW,
    summary: SUMMARY,
    confirmTs: later(5),
    agreedTs: later(10),
    agreedName: 'name',
    fromStatus: 'Backlog',
    attempts: STATUS_MAX_ATTEMPTS - 1,
  })
  f.relabel(['Backlog', 'Ready'])
  await f.poll({ FAKE_GH_EDIT: 'fail' })
  assert.deepEqual(f.issueNow().labels, ['from-slack', 'Backlog', 'Ready'])
  assert.equal(f.talk()?.state, 'ended')
  assert.match(f.talk()?.lastError ?? '', /Ready と Backlog が両方残っているかもしれません/)
  assert.doesNotMatch(f.talk()?.lastError ?? '', /Ready_Eng/)
})
