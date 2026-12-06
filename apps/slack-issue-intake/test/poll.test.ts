import {
  ALL_STATES,
  countByState,
  getIssueStatus,
  getMeta,
  getScan,
  getSubmission,
  listByStates,
  openDb,
  setMeta,
} from '../lib/db.ts'
import { labelsHashKey, META_LABELS_HASH } from '../lib/defaults.ts'
import { labelsHash } from '../lib/github.ts'
import { acquireLease } from '../lib/lease.ts'
import { homePaths } from '../lib/paths.ts'
import {
  BOT_ID,
  BOT_USER,
  CHANNEL,
  NOW,
  NOW_SEC,
  REPORTER,
  templateText,
  textMessage,
  tsAt,
} from './fixtures/slack-messages.ts'
import {
  fakeGh,
  fakeOrca,
  ghCalls,
  historyHandler,
  orcaCalls,
  repliesHandler,
  runCliAsync,
  seedIssues,
  seedSubmission,
  setupHome,
  startIdleProcess,
  startSlack,
  tempHome,
} from './helpers.ts'

import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'

import type { SlackReply, SlackRequest } from './helpers.ts'

const fixture = async (
  t: { after: (fn: () => Promise<void>) => void },
  options: {
    messages?: ReturnType<typeof textMessage>[]
    page?: number
    handler?: (r: SlackRequest) => SlackReply
    cursor?: string
  } = {},
) => {
  const home = tempHome()
  const gh = fakeGh(tempHome())
  const history = historyHandler(options.messages ?? [], options.page ?? 100)
  const server = await startSlack(
    (r): SlackReply =>
      options.handler?.(r) ??
      (r.method === 'chat.postMessage'
        ? { json: { ok: true, ts: tsAt(1) } }
        : r.method === 'conversations.replies'
          ? { json: { ok: true, messages: [] } }
          : history(r)),
  )
  t.after(() => server.close())
  const env = {
    ...gh.env,
    ...(await setupHome(home, {
      apiBase: server.url,
      ghPath: gh.ghPath,
      ghState: gh.state,
      ...(options.cursor ? { cursor: options.cursor } : {}),
    })),
  }
  const poll = (at = NOW, extra: string[] = [], patch: Record<string, string> = {}) =>
    runCliAsync(['poll', '--now', at, ...extra], { ...env, ...patch })
  const read = (id: number) => {
    const db = openDb(homePaths(home).db)
    const s = getSubmission(db, id)
    db.close()
    return s
  }
  const status = (issue: number) => {
    const db = openDb(homePaths(home).db)
    const s = getIssueStatus(db, 'acme/app', issue)
    db.close()
    return s
  }
  return { home, gh, server, env, poll, read, status }
}
const content = { action: 'create' as const, summary: '要約', details: '詳細', unresolved: [] }
test('PO1/PO2/PO13/PO19 投稿を受付境界で選別し、cursorを進め、何も無ければ起動しない', async (t) => {
  const f = await fixture(t, {
    messages: [
      textMessage(tsAt(3595), templateText()),
      textMessage(tsAt(3605), templateText()),
      textMessage(tsAt(100), '雑談'),
      textMessage(tsAt(200), templateText(), { subtype: 'message_changed' }),
    ],
  })
  const r = await f.poll()
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /result=work agent_work=1/)
  const db = openDb(homePaths(f.home).db)
  assert.equal(countByState(db).new, 1)
  assert.equal(getMeta(db, 'cursor_ts'), `${NOW_SEC - 60}.000000`)
  assert.equal(getScan(db), null)
  db.close()
  assert.equal(f.server.requests.filter((r) => r.method === 'chat.postMessage').length, 0)
  const idle = await fixture(t)
  assert.equal((await idle.poll()).code, 1)
})
test('PO3 不正なフォームはClaudeなしで不備を返信', async (t) => {
  const f = await fixture(t, { messages: [textMessage(tsAt(100), templateText({ category: 'その他' }))] })
  assert.equal((await f.poll()).code, 1)
  assert.equal(f.read(1)?.state, 'rejected')
  const sent = f.server.requests.find((r) => r.method === 'chat.postMessage')
  assert.ok(sent?.params.text?.startsWith('<@U012AB3CD> フォームの内容を読み取れませんでした（カテゴリが'))
})
test('PO4/PO5/PO12/PO18 読めた返信だけで回答・期限切れ・削除を判定', async (t) => {
  const threads = repliesHandler({
    [tsAt(1000)]: [{ ts: tsAt(1000) }, { ts: tsAt(100), user: 'U1' }],
    [tsAt(1100)]: [{ ts: tsAt(1100) }, { ts: tsAt(100), user: BOT_USER, bot_id: 'B1' }],
  })
  const f = await fixture(t, {
    handler: (r) => (r.method === 'conversations.replies' ? threads(r) : { json: { ok: true, messages: [] } }),
  })
  const a = await seedSubmission(f.home, {
    ts: tsAt(1000),
    state: 'waiting',
    lastQuestionTs: tsAt(500),
    askedAt: '2026-11-08T00:00:00.000Z',
  })
  const b = await seedSubmission(f.home, {
    ts: tsAt(1100),
    state: 'waiting',
    lastQuestionTs: tsAt(500),
    askedAt: '2026-11-08T00:00:00.000Z',
  })
  const c = await seedSubmission(f.home, { ts: tsAt(1200), state: 'waiting', lastQuestionTs: tsAt(500), askedAt: NOW })
  assert.equal((await f.poll()).code, 0)
  assert.equal(f.read(a)?.state, 'answered')
  assert.equal(f.read(b)?.state, 'timed_out')
  assert.equal(f.read(c)?.state, 'failed')
})
test('PO6b 聞き返して答えをもらってから作ったときは、答えを反映したと知らせる', async (t) => {
  const f = await fixture(t)
  await seedSubmission(f.home, {
    ts: tsAt(1000),
    state: 'creating',
    decision: content,
    createStartedAt: NOW,
    createLogin: 'intake-bot',
    rounds: 1,
  })
  await f.poll()
  const text = f.server.requests.find((r) => r.method === 'chat.postMessage')?.params.text ?? ''
  assert.match(text, /いただいた回答を反映して Issue を作成しました: https:/)
})
test('PO6 creatingから同じ回に作成とURL通知', async (t) => {
  const f = await fixture(t)
  const id = await seedSubmission(f.home, {
    ts: tsAt(1000),
    state: 'creating',
    decision: content,
    createStartedAt: NOW,
    createLogin: 'intake-bot',
  })
  const r = await f.poll()
  assert.equal(r.code, 1, r.stderr)
  assert.equal(f.read(id)?.state, 'created')
  assert.equal(f.read(id)?.inflight, null)
  const create = ghCalls(f.gh.log).find((c) => c.argv[0] === 'issue')
  assert.ok(create?.body?.endsWith(`<!-- slack-issue-intake:${CHANNEL}:${tsAt(1000)} -->`))
  assert.match(
    f.server.requests.find((r) => r.method === 'chat.postMessage')?.params.text ?? '',
    /Issue を作成しました: https:/,
  )
  // 作ったときの状態を記録する（ラベルの指紋が無いので Backlog は付けていない）
  assert.deepEqual(f.status(42), {
    repo: 'acme/app',
    issueNumber: 42,
    status: null,
    state: 'open',
    lastCommentId: 0,
    seenUpdatedAt: null,
    attempts: 0,
  })
})
test('PO27 labels_hash が今と違えば Backlog を付けずに起票し、一致すれば付ける', async (t) => {
  const ORIGINAL = 'bug,feature,request,priority: critical,priority: high,priority: middle,priority: low,from-slack'
  const labelsOf = (log: string) =>
    (ghCalls(log).find((c) => c.argv[0] === 'issue')?.argv ?? []).flatMap((a, i, all) =>
      a === '--label' ? [all[i + 1]] : [],
    )
  const seed = {
    ts: tsAt(1000),
    state: 'creating' as const,
    decision: content,
    createStartedAt: NOW,
    createLogin: 'intake-bot',
  }
  const old = await fixture(t)
  const a = await seedSubmission(old.home, seed)
  assert.equal((await old.poll(NOW, [], { FAKE_GH_KNOWN_LABELS: ORIGINAL })).code, 1)
  assert.equal(old.read(a)?.state, 'created')
  assert.ok(!labelsOf(old.gh.log).includes('Backlog'))
  const updated = await fixture(t)
  const db = openDb(homePaths(updated.home).db)
  setMeta(db, META_LABELS_HASH, labelsHash())
  db.close()
  const b = await seedSubmission(updated.home, seed)
  assert.equal((await updated.poll()).code, 1)
  assert.equal(updated.read(b)?.state, 'created')
  assert.ok(labelsOf(updated.gh.log).includes('Backlog'))
  assert.equal(updated.status(42)?.status, 'Backlog')
  const migrated = openDb(homePaths(updated.home).db)
  assert.equal(getMeta(migrated, META_LABELS_HASH), null)
  assert.equal(getMeta(migrated, labelsHashKey('acme/app')), labelsHash())
  migrated.close()
  const current = await fixture(t)
  const currentDb = openDb(homePaths(current.home).db)
  setMeta(currentDb, labelsHashKey('acme/app'), labelsHash())
  currentDb.close()
  const c = await seedSubmission(current.home, seed)
  assert.equal((await current.poll()).code, 1)
  assert.equal(current.read(c)?.state, 'created')
  assert.ok(labelsOf(current.gh.log).includes('Backlog'))
})
test('PO7/PO23 応答喪失は死活確認から90秒待ち、アカウント復帰後に既存Issueを採用', async (t) => {
  const f = await fixture(t)
  const id = await seedSubmission(f.home, {
    ts: tsAt(1000),
    state: 'creating',
    decision: content,
    createStartedAt: NOW,
  })
  await f.poll(NOW, [], { FAKE_GH_CREATE: 'lost' })
  const saved = JSON.parse(readFileSync(f.gh.state, 'utf8')) as Array<{ created_at: string }>
  seedIssues(
    f.gh.state,
    saved.map((issue) => ({ ...issue, created_at: NOW })),
  )
  assert.equal(f.read(id)?.state, 'creating')
  assert.ok(f.read(id)?.inflight)
  await f.poll('2026-11-12T00:00:30.000Z')
  assert.equal(f.read(id)?.lastError, 'create settling')
  assert.equal(f.read(id)?.inflight?.deadConfirmedAt, '2026-11-12T00:00:30.000Z')
  await f.poll('2026-11-12T00:01:40.000Z')
  assert.equal(f.read(id)?.lastError, 'create settling')
  await f.poll('2026-11-12T00:02:10.000Z', [], { FAKE_GH_LOGIN: 'other' })
  assert.equal(f.read(id)?.lastError, 'gh account changed')
  await f.poll('2026-11-12T00:02:20.000Z')
  assert.equal(f.read(id)?.state, 'created')
  assert.equal(ghCalls(f.gh.log).filter((c) => c.argv[0] === 'issue').length, 1)
  // 既存の Issue を採用したときも、状態の記録を作る
  assert.equal(f.status(f.read(id)?.issueNumber ?? 0)?.state, 'open')
})
test('PO8 10回失敗したらfailedにして管理者確認だけを返信', async (t) => {
  const f = await fixture(t)
  const id = await seedSubmission(f.home, {
    ts: tsAt(1000),
    state: 'creating',
    decision: content,
    createStartedAt: NOW,
    attempts: 9,
  })
  await f.poll(NOW, [], { FAKE_GH_CREATE: 'fail' })
  assert.equal(f.read(id)?.state, 'failed')
  assert.equal(f.read(id)?.failedFrom, 'creating')
  assert.match(
    f.server.requests.find((r) => r.method === 'chat.postMessage')?.params.text ?? '',
    /Issue の作成に失敗しました。管理者が確認します。/,
  )
})
test('PO9/PO18 429のあと呼び出さず、返信取得の失敗を期限切れにしない', async (t) => {
  const f = await fixture(t, {
    handler: (r) =>
      r.method === 'conversations.replies'
        ? { status: 429, headers: { 'Retry-After': '30' } }
        : { json: { ok: true, messages: [] } },
  })
  await seedSubmission(f.home, { ts: tsAt(3000), state: 'new' })
  const a = await seedSubmission(f.home, { ts: tsAt(2000), state: 'waiting', askedAt: '2026-11-08T00:00:00.000Z' })
  await seedSubmission(f.home, { ts: tsAt(1000), state: 'waiting', askedAt: '2026-11-08T00:00:00.000Z' })
  const r = await f.poll()
  assert.equal(r.code, 0)
  assert.match(r.stdout, /partial=true/)
  assert.equal(f.server.requests.filter((r) => r.method === 'conversations.replies').length, 1)
  assert.equal(f.read(a)?.state, 'waiting')
})
test('PO10/PO11 履歴を6時間区間とページに分け、失敗したページから再開', async (t) => {
  const all = Array.from({ length: 250 }, (_, i) => textMessage(tsAt(100 + i * 600), templateText()))
  const handler = historyHandler(all, 20)
  let n = 0
  let fail = true
  const f = await fixture(t, {
    cursor: tsAt(172800, 0),
    handler: (r) => {
      if (r.method !== 'conversations.history') return { json: { ok: true, messages: [] } }
      if (++n === 3 && fail) return { status: 500 }
      return handler(r)
    },
  })
  await f.poll()
  const db = openDb(homePaths(f.home).db)
  assert.ok(getScan(db)?.resumeLatest)
  db.close()
  fail = false
  await f.poll()
  const done = openDb(homePaths(f.home).db)
  assert.equal(countByState(done).new, 250)
  assert.equal(getMeta(done, 'cursor_ts'), `${NOW_SEC - 60}.000000`)
  assert.equal(getScan(done), null)
  done.close()
  assert.ok(f.server.requests.some((r) => r.params.inclusive === 'false'))
})
test('PO14/PO15 有効なリースと未設定・致命エラーを区別', async (t) => {
  const f = await fixture(t)
  const db = openDb(homePaths(f.home).db)
  acquireLease(db, 'run', 'r', new Date(NOW), 100000)
  db.close()
  const r = await f.poll()
  assert.equal(r.code, 1)
  assert.match(r.stdout, /result=busy/)
  assert.equal(f.server.requests.length, 0)
  const absent = await runCliAsync(['poll'], { SLACK_ISSUE_INTAKE_HOME: tempHome() })
  assert.equal(absent.code, 2)
  const fatal = await fixture(t, { handler: () => ({ json: { ok: false, error: 'invalid_auth' } }) })
  assert.equal((await fatal.poll()).code, 3)
})
test('PO16 同じ時間予算を繰り返して大量の区間を必ず読み終える', async (t) => {
  const all = Array.from({ length: 15 }, (_, i) => textMessage(tsAt(100 + i * 10), templateText()))
  const handler = historyHandler(all, 3)
  const f = await fixture(t, { handler: (r) => ({ ...handler(r), delayMs: 150 }) })
  let finished = false
  let previousCount = 0
  let previousResume: string | null = null
  for (let i = 0; i < 5; i++) {
    const r = await f.poll(NOW, ['--deadline-ms', '400'])
    assert.ok(r.ms < 2000)
    const db = openDb(homePaths(f.home).db)
    const count = countByState(db).new
    const resume = getScan(db)?.resumeLatest ?? null
    assert.ok(count > previousCount)
    if (resume && previousResume) assert.ok(Number(resume) < Number(previousResume))
    previousCount = count
    previousResume = resume
    db.close()
    if (count === 15) {
      const done = openDb(homePaths(f.home).db)
      assert.equal(getMeta(done, 'cursor_ts'), `${NOW_SEC - 60}.000000`)
      done.close()
      finished = true
      break
    }
    assert.match(r.stdout, /partial=true/)
    assert.ok(count > 0)
  }
  assert.ok(finished)
})
test('PO17 ghの締め切り失敗後はIssueを作らない', async (t) => {
  const f = await fixture(t)
  const id = await seedSubmission(f.home, {
    ts: tsAt(1000),
    state: 'creating',
    decision: content,
    createStartedAt: NOW,
  })
  const r = await f.poll(NOW, ['--deadline-ms', '200'], { FAKE_GH_SLEEP_MS: '5000', FAKE_GH_SLEEP_ON: 'api' })
  assert.ok(r.ms < 2000)
  assert.equal(f.read(id)?.state, 'creating')
  assert.match(f.read(id)?.lastError ?? '', /timeout|deadline/)
  assert.equal(ghCalls(f.gh.log).filter((c) => c.argv[0] === 'issue').length, 0)
})
test('PO20/PO21 生きた持ち主は見送り、古い印でも死んだ確認から待つ', async (t) => {
  const f = await fixture(t)
  const p = await startIdleProcess()
  t.after(() => p.stop())
  const id = await seedSubmission(f.home, {
    ts: tsAt(1000),
    state: 'creating',
    decision: content,
    createStartedAt: NOW,
    inflight: { owner: p.identity, child: null, at: '2026-11-11T23:00:00.000Z', deadConfirmedAt: null },
  })
  await f.poll()
  assert.equal(f.read(id)?.lastError, 'create in flight')
  assert.equal(f.read(id)?.attempts, 0)
  assert.equal(ghCalls(f.gh.log).length, 0)
  await p.stop()
  await f.poll('2026-11-12T00:00:10.000Z')
  assert.equal(f.read(id)?.lastError, 'create settling')
  assert.equal(ghCalls(f.gh.log).length, 0)
  seedIssues(f.gh.state, [
    {
      number: 42,
      html_url: 'https://github.com/acme/app/issues/42',
      body: `x\n<!-- slack-issue-intake:${CHANNEL}:${tsAt(1000)} -->`,
      created_at: NOW,
      user: { login: 'intake-bot' },
      labels: [{ name: 'from-slack' }],
    },
  ])
  await f.poll('2026-11-12T00:01:50.000Z')
  assert.equal(f.read(id)?.state, 'created')
  assert.equal(ghCalls(f.gh.log).filter((c) => c.argv[0] === 'issue').length, 0)
})
test('PO22 アカウント変更では照合も作成もしない', async (t) => {
  const f = await fixture(t)
  const id = await seedSubmission(f.home, {
    ts: tsAt(1000),
    state: 'creating',
    decision: content,
    createStartedAt: NOW,
    createLogin: 'intake-bot',
  })
  await f.poll(NOW, [], { FAKE_GH_LOGIN: 'someone' })
  assert.equal(f.read(id)?.lastError, 'gh account changed')
  assert.equal(ghCalls(f.gh.log).length, 1)
  const status = JSON.parse(readFileSync(homePaths(f.home).pollStatus, 'utf8'))
  assert.equal(status.partial, true)
})
test('PO24 タイトルはメンション無効化後もGitHubの文字数上限内', async (t) => {
  const { parseSubmission } = await import('../lib/parse.ts')
  const parsed = parseSubmission(templateText({ title: '@alice '.repeat(100) }), null, [])
  assert.ok(parsed.kind === 'ok')
  const f = await fixture(t)
  await seedSubmission(f.home, {
    ts: tsAt(1000),
    state: 'creating',
    fields: parsed.fields,
    decision: content,
    createStartedAt: NOW,
  })
  await f.poll()
  const call = ghCalls(f.gh.log).find((c) => c.argv[0] === 'issue')
  assert.ok(call)
  const title = call.argv[call.argv.indexOf('--title') + 1] ?? ''
  assert.ok([...title].length <= 256, `chars=${[...title].length}`)
  assert.ok(!title.includes('@alice'))
})
test('PO25 必須リンクだけで本文上限を超える場合は送信せず失敗を記録', async (t) => {
  const f = await fixture(t)
  const id = await seedSubmission(f.home, {
    ts: tsAt(1000),
    state: 'creating',
    permalink: `https://acme.slack.com/${'x'.repeat(70000)}`,
    decision: content,
    createStartedAt: NOW,
  })
  await f.poll()
  assert.equal(f.read(id)?.state, 'creating')
  assert.match(f.read(id)?.lastError ?? '', /上限/)
  assert.equal(f.read(id)?.inflight, null)
  assert.equal(ghCalls(f.gh.log).filter((c) => c.argv[0] === 'issue').length, 0)
})
test('PO21b 死亡確認から90秒待ち、既存Issueが無ければ新しい印で1回だけ作る', async (t) => {
  const f = await fixture(t)
  const id = await seedSubmission(f.home, {
    ts: tsAt(1000),
    state: 'creating',
    decision: content,
    createStartedAt: NOW,
    inflight: { owner: { pid: 2147483647, start: 'dead' }, child: null, at: NOW, deadConfirmedAt: null },
  })
  await f.poll()
  assert.equal(f.read(id)?.lastError, 'create settling')
  await f.poll('2026-11-12T00:01:40.000Z')
  assert.equal(f.read(id)?.state, 'created')
  assert.equal(ghCalls(f.gh.log).filter((c) => c.argv[0] === 'issue').length, 1)
})
test('PO26 自分のボット（フォームのワークフロー）の投稿はマーカー付きだけ受け付け、起票者はメンションだけから取る', async (t) => {
  const own = { bot_id: BOT_ID, user: BOT_USER }
  const f = await fixture(t, {
    messages: [
      textMessage(tsAt(300), templateText(), own),
      textMessage(tsAt(200), templateText({ reporter: '不明' }), own),
      textMessage(tsAt(100), '自分の雑談', own),
    ],
  })
  const r = await f.poll()
  assert.equal(r.code, 0, r.stderr)
  const db = openDb(homePaths(f.home).db)
  const rows = listByStates(db, ALL_STATES)
  db.close()
  assert.deepEqual(rows.map((s) => [s.ts, s.state, s.reporterId]).sort(), [
    [tsAt(300), 'new', REPORTER],
    [tsAt(200), 'new', null],
  ])
})

test('PO29 submission のリポジトリへ起票し、その指紋で Backlog を付ける', async (t) => {
  const f = await fixture(t)
  const { loadConfig, saveConfig } = await import('../lib/config.ts')
  const config = loadConfig(f.home)
  assert.ok(config)
  saveConfig(f.home, { ...config, repos: [...config.repos, { name: 'acme/web', form: true, existing: 'skip' }] })
  const db = openDb(homePaths(f.home).db)
  setMeta(db, labelsHashKey('acme/web'), labelsHash())
  db.close()
  const id = await seedSubmission(f.home, { ts: tsAt(1000), state: 'creating', repo: 'acme/web', decision: content })
  assert.equal((await f.poll()).code, 1)
  assert.equal(f.read(id)?.repo, 'acme/web')
  const args = ghCalls(f.gh.log).find((c) => c.argv[0] === 'issue' && c.argv[1] === 'create')?.argv ?? []
  assert.equal(args[args.indexOf('--repo') + 1], 'acme/web')
  assert.ok(args.includes('Backlog'))
  const saved = openDb(homePaths(f.home).db)
  assert.equal(getIssueStatus(saved, 'acme/web', 42)?.status, 'Backlog')
  saved.close()
})

test('PO28/PO30 投稿のリポジトリを記録し、未登録は不備として返信する', async (t) => {
  const messages = ['acme/web', '', 'acme/missing'].map((repo, i) =>
    textMessage(tsAt(3500 - i), templateText().replace('優先度: high', `優先度: high\nリポジトリ: ${repo}`)),
  )
  const f = await fixture(t, { messages })
  const { loadConfig, saveConfig } = await import('../lib/config.ts')
  const config = loadConfig(f.home)
  assert.ok(config)
  saveConfig(f.home, { ...config, repos: [...config.repos, { name: 'acme/web', form: true, existing: 'skip' }] })
  const r = await f.poll()
  assert.match(r.stdout, /inserted=2 rejected=1/)
  const db = openDb(homePaths(f.home).db)
  const rows = listByStates(db, ALL_STATES)
  assert.deepEqual(
    rows.map((s) => s.repo),
    ['acme/web', 'acme/app', 'acme/app'],
  )
  assert.equal(rows[2]?.state, 'rejected')
  db.close()
  assert.ok(
    f.server.requests.some(
      (r) => r.method === 'chat.postMessage' && (r.params.text ?? '').includes('リポジトリは次のどれか'),
    ),
  )
})

test('PO31 向き先のある投稿を受け付けて残し、起票の前に base ラベルを作って付ける。作れなくても起票する', async (t) => {
  const text = templateText().replace('優先度: high', '優先度: high\n向き先: main')
  const f = await fixture(t, { messages: [textMessage(tsAt(3500), text)] })
  const { loadConfig, saveConfig } = await import('../lib/config.ts')
  const config = loadConfig(f.home)
  assert.ok(config)
  saveConfig(f.home, {
    ...config,
    repos: [{ name: 'acme/app', form: true, existing: 'skip', branches: ['develop', 'main'] }],
  })
  const db = openDb(homePaths(f.home).db)
  setMeta(db, labelsHashKey('acme/app'), labelsHash())
  db.close()
  assert.match((await f.poll()).stdout, /inserted=1/)
  const stored = openDb(homePaths(f.home).db)
  const row = listByStates(stored, ALL_STATES)[0]
  stored.close()
  assert.equal(row?.fields?.base, 'main')
  const fields = row?.fields ?? assert.fail()
  const seed = {
    state: 'creating' as const,
    decision: content,
    fields,
    createStartedAt: NOW,
    createLogin: 'intake-bot',
  }
  const id = await seedSubmission(f.home, { ts: tsAt(1000), ...seed })
  // 1 回目の投稿は Claude を待つので、終了コードは 0（作業あり）
  assert.equal((await f.poll()).code, 0)
  assert.equal(f.read(id)?.state, 'created')
  const calls = ghCalls(f.gh.log)
  const label = calls.findIndex((c) => c.argv.slice(0, 3).join(' ') === 'label create base:main')
  const create = calls.findIndex((c) => c.argv.slice(0, 2).join(' ') === 'issue create')
  assert.ok(label >= 0 && label < create, JSON.stringify(calls.map((c) => c.argv.slice(0, 3))))
  const labelArgv = calls[label]?.argv ?? []
  assert.equal(labelArgv[labelArgv.indexOf('--repo') + 1], 'acme/app')
  assert.ok(labelArgv.includes('--force'))
  assert.ok(calls[create]?.argv.includes('base:main'))
  assert.ok(calls[create]?.argv.includes('Backlog'))
  const after = openDb(homePaths(f.home).db)
  assert.equal(getMeta(after, labelsHashKey('acme/app')), labelsHash())
  after.close()
  // ラベルを作れなければ、付けずに起票して理由を残す
  const failed = await seedSubmission(f.home, { ts: tsAt(900), ...seed })
  const r = await f.poll(NOW, [], { FAKE_GH_LABEL_CREATE: 'fail' })
  assert.equal(f.read(failed)?.state, 'created')
  const last = ghCalls(f.gh.log)
    .filter((c) => c.argv.slice(0, 2).join(' ') === 'issue create')
    .at(-1)
  assert.ok(last && !last.argv.includes('base:main'))
  // ラベルを付けられなくても、選んだ向き先は本文の表に残る
  assert.ok(last?.body?.includes('| 向き先 | main |'), last?.body ?? '')
  assert.ok(r.stderr.includes('base:main'), r.stderr)
})

test('PO32 締め切りで向き先のラベル作成が切れたら、失敗とみなしてラベル無しで起票へ進まない', async (t) => {
  const f = await fixture(t)
  const { parseSubmission } = await import('../lib/parse.ts')
  const parsed = parseSubmission(templateText(), null, [])
  assert.ok(parsed.kind === 'ok')
  const db = openDb(homePaths(f.home).db)
  setMeta(db, labelsHashKey('acme/app'), labelsHash())
  db.close()
  const id = await seedSubmission(f.home, {
    ts: tsAt(1000),
    state: 'creating',
    decision: content,
    fields: { ...parsed.fields, base: 'main' },
    createStartedAt: NOW,
    createLogin: 'intake-bot',
  })
  const r = await f.poll(NOW, ['--deadline-ms', '2500'], {
    FAKE_GH_SLEEP_MS: '8000',
    FAKE_GH_SLEEP_ON: 'label create',
  })
  const row = f.read(id)
  assert.equal(row?.state, 'creating')
  assert.equal(row?.inflight, null)
  assert.ok(ghCalls(f.gh.log).some((c) => c.argv.slice(0, 2).join(' ') === 'label create'))
  assert.ok(!ghCalls(f.gh.log).some((c) => c.argv.slice(0, 2).join(' ') === 'issue create'))
  assert.ok(!r.stderr.includes('付けずに起票します'), r.stderr)
  assert.equal(row?.fields?.base, 'main')
})

const withAutomation = (home: string): void => {
  const path = homePaths(home).config
  const config = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...config, orca: { ...config.orca, automationId: 'auto-1' } }))
}
const RUNS = [
  { status: 'completed', terminalPtyId: 'pty-done', startedAt: 1 },
  { status: 'dispatching', terminalPtyId: null, startedAt: 1 },
  { status: 'completed', terminalPtyId: 'pty-gone', startedAt: 1 },
]
const TERMINALS = [
  { handle: 'term_done', ptyId: 'pty-done', lastOutputAt: 1 },
  { handle: 'term_human', ptyId: 'pty-human', lastOutputAt: 1 },
]
test('PO33 終わった回の Claude のタブだけを閉じ、結果と終了コードは変えない', async (t) => {
  const f = await fixture(t)
  const orca = fakeOrca(tempHome())
  withAutomation(f.home)
  const r = await f.poll(NOW, [], {
    ...orca.env,
    FAKE_ORCA_RUNS: JSON.stringify(RUNS),
    FAKE_ORCA_TERMINALS: JSON.stringify(TERMINALS),
  })
  assert.equal(r.code, 1, r.stderr)
  assert.match(r.stdout, /result=idle .*errors=0 partial=false/)
  const calls = orcaCalls(orca.log)
  assert.deepEqual(calls[0]?.slice(0, 4), ['automations', 'runs', '--id', 'auto-1'])
  assert.deepEqual(
    calls.filter((c) => c[1] === 'close').map((c) => c.slice(0, 4)),
    [['terminal', 'close', '--terminal', 'term_done']],
  )
})
test('PO34 automation の無い設定と、終わった回の無い履歴では端末を読まない', async (t) => {
  const f = await fixture(t)
  const orca = fakeOrca(tempHome())
  await f.poll(NOW, [], orca.env)
  assert.deepEqual(orcaCalls(orca.log), [])
  withAutomation(f.home)
  await f.poll(NOW, [], { ...orca.env, FAKE_ORCA_RUNS: JSON.stringify([RUNS[1]]) })
  assert.deepEqual(
    orcaCalls(orca.log).map((c) => c.slice(0, 2).join(' ')),
    ['automations runs'],
  )
})
test('PO35 履歴を読めない・閉じられないときは errors に出すだけで、終了コードは変えない', async (t) => {
  const f = await fixture(t)
  const orca = fakeOrca(tempHome())
  withAutomation(f.home)
  const lost = await f.poll(NOW, [], { ...orca.env, FAKE_ORCA_RUNS: 'fail' })
  assert.equal(lost.code, 1, lost.stderr)
  assert.match(lost.stdout, /result=idle .*errors=1 partial=true/)
  assert.match(lost.stderr, /automation の実行履歴を読めません/)
  const stuck = await f.poll(NOW, [], {
    ...orca.env,
    FAKE_ORCA_RUNS: JSON.stringify(RUNS),
    FAKE_ORCA_TERMINALS: JSON.stringify(TERMINALS),
    FAKE_ORCA_CLOSE: 'fail',
  })
  assert.equal(stuck.code, 1, stuck.stderr)
  assert.match(stuck.stderr, /終わった回のタブを閉じられません: term_done/)
})
test('PO36 環境に orca の場所が無い poll は、collect が残した場所を使い、記録も無ければ呼ばない', async (t) => {
  const f = await fixture(t)
  const orca = fakeOrca(tempHome())
  withAutomation(f.home)
  const bare = { FAKE_ORCA_LOG: orca.log, ORCA_BIN: '', ORCA_CLI_COMMAND: '', FAKE_ORCA_RUNS: JSON.stringify(RUNS) }
  const unknown = await f.poll(NOW, [], bare)
  assert.match(unknown.stdout, /errors=0 partial=false/)
  assert.deepEqual(orcaCalls(orca.log), [])
  await runCliAsync(['collect', '--now', NOW], { ...f.env, ...orca.env })
  const db = openDb(homePaths(f.home).db)
  assert.equal(getMeta(db, 'orca_bin'), orca.path)
  db.close()
  const known = await f.poll(NOW, [], { ...bare, FAKE_ORCA_TERMINALS: JSON.stringify(TERMINALS) })
  assert.match(known.stdout, /errors=0 partial=false/)
  assert.deepEqual(
    orcaCalls(orca.log).map((c) => c.slice(0, 2).join(' ')),
    ['automations runs', 'terminal list', 'terminal close'],
  )
})
