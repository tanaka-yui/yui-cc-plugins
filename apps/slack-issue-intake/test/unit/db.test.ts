import {
  cachedUserName,
  completeSlice,
  confirmInflightDead,
  countByState,
  deleteSpecTalk,
  forgetRun,
  getIssueStatus,
  getMeta,
  getScan,
  getSpecTalk,
  getSubmission,
  insertSubmission,
  listByStates,
  listSpecTalks,
  migrateToRepos,
  olderRuns,
  openDb,
  registerRun,
  saveIssueStatus,
  saveScan,
  saveSpecTalk,
  saveUserName,
  setInflight,
  setInflightChild,
  setMeta,
  trackedIssues,
  transition,
  transitionWithStatus,
} from '../../lib/db.ts'
import { acquireLease, claimApply, markCollected, readLease, releaseLease, renewLease } from '../../lib/lease.ts'
import { parseSubmission } from '../../lib/parse.ts'
import { agentWorkCount } from '../../lib/sync.ts'
import { CHANNEL, NOW, templateText, textMessage } from '../fixtures/slack-messages.ts'
import { seedLegacyDb, tempHome } from '../helpers.ts'

import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import type { NewSubmission, SpecTalkRow } from '../../lib/db.ts'

const sample = (ts: string): NewSubmission => {
  const p = parseSubmission(templateText(), null, [])
  assert.ok(p.kind === 'ok')
  return {
    repo: 'acme/app',
    channel: CHANNEL,
    ts,
    permalink: 'https://acme.slack.com/x',
    raw: textMessage(ts, templateText()),
    fields: p.fields,
    problems: [],
    reporterId: p.fields.reporterId,
    state: 'new',
  }
}
const setup = () => {
  const db = openDb(join(tempHome(), 'db'))
  const a = acquireLease(db, 'admin', null, new Date(NOW), 300000)
  assert.ok(a.ok)
  const id = insertSubmission(db, sample('1.0'), NOW)
  assert.ok(id)
  return { db, token: a.token, id }
}
test('DB1/DB2 スキーマの再初期化は既存の投稿を壊さず、重複を挿入しない', () => {
  const file = join(tempHome(), 'db')
  const db = openDb(file)
  assert.equal(getMeta(db, 'schema_version'), '1')
  assert.ok(insertSubmission(db, sample('1.0'), NOW))
  assert.equal(insertSubmission(db, sample('1.0'), NOW), null)
  db.close()
  const reopened = openDb(file)
  assert.equal(listByStates(reopened, ['new']).length, 1)
  reopened.close()
})
test('DB3 ts の数値順と上限', () => {
  const { db } = setup()
  for (const ts of ['1000.5', '999.9', '1000.000001']) insertSubmission(db, sample(ts), NOW)
  assert.deepEqual(
    listByStates(db, ['new'], 3).map((s) => s.ts),
    ['1.0', '999.9', '1000.000001'],
  )
  db.close()
})
test('DB4/DB5/DB6 状態とリースで比較更新し、位置と印を保存', () => {
  const { db, token, id } = setup()
  assert.ok(!transition(db, 'wrong', id, 'new', { state: 'creating' }, NOW))
  assert.ok(transition(db, token, id, 'new', { state: 'creating' }, NOW))
  assert.ok(!transition(db, token, id, 'new', {}, NOW))
  setMeta(db, 'cursor_ts', '1000.0')
  const scan = { sliceOldest: '1000.0', sliceLatest: '1100.0', resumeLatest: '1050.0' }
  assert.ok(saveScan(db, token, scan, NOW))
  assert.deepEqual(getScan(db), scan)
  assert.ok(completeSlice(db, token, '1100.0', NOW))
  assert.equal(getScan(db), null)
  assert.ok(!completeSlice(db, token, '1050.0', NOW))
  assert.equal(getMeta(db, 'cursor_ts'), '1100.0')
  assert.ok(
    setInflight(db, token, id, { owner: { pid: 1, start: 's' }, child: null, at: NOW, deadConfirmedAt: null }, NOW),
  )
  assert.ok(!setInflightChild(db, id, 3, { pid: 2, start: 'c' }))
  assert.ok(setInflightChild(db, id, 1, { pid: 2, start: 'c' }))
  assert.equal(confirmInflightDead(db, token, id, NOW), NOW)
  assert.equal(confirmInflightDead(db, token, id, '2026-11-12T00:01:00.000Z'), NOW)
  assert.equal(confirmInflightDead(db, 'wrong', id, NOW), null)
  assert.equal(getSubmission(db, id)?.inflight?.child?.pid, 2)
  db.close()
})
test('DB7 名前キャッシュの期限と全状態の件数', () => {
  const { db } = setup()
  assert.equal(Object.keys(countByState(db)).length, 13)
  saveUserName(db, 'U1', '山田', '2026-11-01T00:00:00.000Z')
  assert.equal(cachedUserName(db, 'U1', '2026-11-07T23:00:00.000Z'), '山田')
  assert.equal(cachedUserName(db, 'U1', '2026-11-08T01:00:00.000Z'), null)
  db.close()
})
test('DB8/LE7 古いリースでは run・状態・位置・印を変更できない', () => {
  const { db, token, id } = setup()
  assert.equal(registerRun(db, token, 'A', NOW), 1)
  const later = '2026-11-12T00:06:00.000Z'
  const b = acquireLease(db, 'run', 'B', new Date(later), 300000)
  assert.ok(b.ok)
  assert.equal(registerRun(db, token, 'stale', later), null)
  assert.equal(registerRun(db, b.token, 'B', later), 2)
  assert.deepEqual(olderRuns(db, 2), ['A'])
  assert.deepEqual(olderRuns(db, 1), [])
  forgetRun(db, 'A')
  assert.deepEqual(olderRuns(db, 2), [])
  assert.ok(!transition(db, token, id, 'new', { state: 'creating' }, later))
  assert.ok(!saveScan(db, token, { sliceOldest: '1', sliceLatest: '2', resumeLatest: null }, later))
  assert.ok(!completeSlice(db, token, '3', later))
  assert.ok(
    !setInflight(db, token, id, { owner: { pid: 1, start: 's' }, child: null, at: NOW, deadConfirmedAt: null }, later),
  )
  assert.ok(!renewLease(db, token, new Date(later), 10000))
  db.close()
})
test('LE1–LE5 リースの取得、回収、延長、引き継ぎは原子的', () => {
  const db = openDb(join(tempHome(), 'db'))
  const a = acquireLease(db, 'poll', null, new Date(NOW), 1000)
  assert.ok(a.ok)
  assert.ok(!acquireLease(db, 'run', 'r', new Date(NOW), 1000).ok)
  assert.ok(!releaseLease(db, 'wrong'))
  assert.ok(renewLease(db, a.token, new Date(NOW), 1000))
  const b = acquireLease(db, 'run', 'r', new Date(Date.parse(NOW) + 1001), 1000)
  assert.ok(b.ok)
  assert.notEqual(a.token, b.token)
  assert.ok(!releaseLease(db, a.token))
  const now = new Date(Date.parse(NOW) + 1100)
  assert.ok(markCollected(db, b.token, now))
  assert.ok(!claimApply(db, 'other', now).ok)
  const c = claimApply(db, 'r', now)
  assert.ok(c.ok)
  assert.notEqual(c.token, b.token)
  assert.ok(!claimApply(db, 'r', now).ok)
  assert.equal(readLease(db)?.phase, 'applying')
  assert.ok(releaseLease(db, c.token))
  assert.equal(readLease(db), null)
  db.close()
})
test('LE6 期限切れの同時回収は20回とも1プロセスだけ成功', async () => {
  const { spawn } = await import('node:child_process')
  const race = (file: string): Promise<string> =>
    new Promise((done, reject) => {
      const p = spawn(process.execPath, [join(import.meta.dirname, '../fixtures/lease-race.ts'), file, NOW], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let text = ''
      let err = ''
      p.stdout.on('data', (b: Buffer) => {
        text += b.toString()
      })
      p.stderr.on('data', (b: Buffer) => {
        err += b.toString()
      })
      p.on('close', (code) => (code === 0 ? done(text.trim()) : reject(new Error(err))))
    })
  for (let i = 0; i < 20; i++) {
    const file = join(tempHome(), 'db')
    const db = openDb(file)
    acquireLease(db, 'poll', null, new Date('2026-11-11T00:00:00.000Z'), 1000)
    db.close()
    const outputs = await Promise.all([race(file), race(file)])
    assert.deepEqual(outputs.sort(), ['busy', 'ok'])
  }
})
const row = (issueNumber: number, status: string | null) => ({
  repo: 'acme/app',
  issueNumber,
  status,
  state: 'open' as const,
  lastCommentId: 0,
  seenUpdatedAt: null,
  attempts: 0,
})
test('DB9 saveIssueStatus はリースが無効なら書かず false、有効なら upsert', () => {
  const { db, token } = setup()
  assert.equal(saveIssueStatus(db, 'wrong', row(7, 'Ready'), NOW), false)
  assert.equal(getIssueStatus(db, 'acme/app', 7), null)
  assert.ok(saveIssueStatus(db, token, row(7, 'Ready'), NOW))
  assert.ok(saveIssueStatus(db, token, { ...row(7, 'Done'), state: 'closed', lastCommentId: 5, attempts: 2 }, NOW))
  assert.deepEqual(getIssueStatus(db, 'acme/app', 7), {
    repo: 'acme/app',
    issueNumber: 7,
    status: 'Done',
    state: 'closed',
    lastCommentId: 5,
    seenUpdatedAt: null,
    attempts: 2,
  })
})
test('DB10 transitionWithStatus は状態が違えば submissions も issue_status も変えない', () => {
  const { db, token, id } = setup()
  const patch = { state: 'notifying' as const, issueUrl: 'https://github.com/acme/app/issues/9', issueNumber: 9 }
  assert.equal(transitionWithStatus(db, token, id, 'creating', patch, row(9, 'Backlog'), NOW), false)
  assert.equal(getIssueStatus(db, 'acme/app', 9), null)
  assert.equal(getSubmission(db, id)?.state, 'new')
  assert.ok(transitionWithStatus(db, token, id, 'new', patch, row(9, 'Backlog'), NOW))
  assert.equal(getIssueStatus(db, 'acme/app', 9)?.status, 'Backlog')
  assert.equal(getSubmission(db, id)?.issueNumber, 9)
  assert.deepEqual(trackedIssues(db, 'acme/app').get('acme/app#9'), {
    number: 9,
    label: 'from-slack',
    repo: 'acme/app',
    channel: CHANNEL,
    ts: '1.0',
    reporterId: getSubmission(db, id)?.reporterId,
  })
  // すでに行があれば上書きしない（最初の記録だけを残す）
  saveIssueStatus(db, token, row(9, 'Ready'), NOW)
  assert.ok(transitionWithStatus(db, token, id, 'notifying', { state: 'created' }, row(9, 'Backlog'), NOW))
  assert.equal(getIssueStatus(db, 'acme/app', 9)?.status, 'Ready')
})

test('DB11/DB13 旧DBの移行は有効なリースの下だけで行い、再実行できる', () => {
  const file = join(tempHome(), 'db')
  seedLegacyDb(file, {
    submissions: [{ ts: '1.0', issueNumber: 42, state: 'created' }],
    statuses: [{ issueNumber: 42, status: 'Ready' }],
    meta: { labels_hash: 'old' },
  })
  const db = openDb(file)
  const unchanged = () => {
    assert.equal(db.prepare('SELECT repo FROM submissions').get()?.repo, null)
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='issue_status'").get())
    assert.equal(getMeta(db, 'labels_hash'), 'old')
  }
  assert.equal(migrateToRepos(db, 'missing', 'acme/app', NOW), false)
  unchanged()
  const lease = acquireLease(db, 'poll', null, new Date(NOW), 1000)
  assert.ok(lease.ok)
  assert.equal(migrateToRepos(db, 'other', 'acme/app', NOW), false)
  unchanged()
  assert.equal(migrateToRepos(db, lease.token, 'acme/app', new Date(Date.parse(NOW) + 1001).toISOString()), false)
  unchanged()
  assert.equal(migrateToRepos(db, lease.token, 'acme/app', NOW), true)
  assert.equal(migrateToRepos(db, lease.token, 'acme/web', NOW), true)
  assert.equal(db.prepare('SELECT repo FROM submissions').get()?.repo, 'acme/app')
  assert.equal(getIssueStatus(db, 'acme/app', 42)?.status, 'Ready')
  assert.equal(getIssueStatus(db, 'acme/web', 42), null)
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='issue_status'").get(), undefined)
  db.close()
  const again = openDb(file)
  assert.equal(again.prepare("SELECT name FROM sqlite_master WHERE name='issue_status'").get(), undefined)
  again.close()
})
test('DB12 同じ番号をリポジトリ別に記録し、投稿のある adopted を通知対象に加える', () => {
  const { db, token } = setup()
  saveIssueStatus(db, token, { ...row(42, 'Ready'), repo: 'acme/app' }, NOW)
  saveIssueStatus(db, token, { ...row(42, 'Done'), repo: 'acme/web' }, NOW)
  assert.equal(getIssueStatus(db, 'acme/app', 42)?.status, 'Ready')
  assert.equal(getIssueStatus(db, 'acme/web', 42)?.status, 'Done')
  for (const [repo, ts] of [
    ['acme/app', '2.0'],
    ['acme/web', '3.0'],
    ['acme/none', null],
  ] as const) {
    db.prepare('INSERT INTO adopted(repo,issue_number,channel,ts,title,url,created_at) VALUES (?,42,?,?,?, ?,?)').run(
      repo,
      CHANNEL,
      ts,
      'title',
      'https://github.com/x',
      NOW,
    )
  }
  assert.deepEqual([...trackedIssues(db, 'acme/app').keys()], ['acme/app#42', 'acme/web#42'])
  assert.equal(trackedIssues(db, 'acme/app').get('acme/web#42')?.label, 'slack-thread')
  const id = insertSubmission(db, { ...sample('4.0'), repo: 'acme/app' }, NOW)
  assert.ok(id)
  transition(db, token, id, 'new', { issueNumber: 42 }, NOW)
  assert.equal(trackedIssues(db, 'acme/app').get('acme/app#42')?.label, 'from-slack')
  assert.equal(trackedIssues(db, 'acme/app').get('acme/app#42')?.ts, '4.0')
  db.close()
})

const specTalk = (over: Partial<SpecTalkRow> = {}): SpecTalkRow => ({
  repo: 'acme/app',
  issueNumber: 42,
  channel: CHANNEL,
  threadTs: '1.0',
  state: 'pending',
  approverId: 'U1',
  latestTs: '2.0',
  latestUser: 'U2',
  collectedTs: null,
  rounds: 0,
  summary: null,
  confirmTs: null,
  fromStatus: null,
  agreedTs: null,
  agreedName: null,
  step: null,
  stepAt: null,
  attempts: 0,
  lastError: null,
  updatedAt: NOW,
  ...over,
})

test('DB-SP1 spec_talks を書いて読み戻せる', () => {
  const { db, token } = setup()
  assert.equal(getSpecTalk(db, 'acme/app', 42), null)
  const full = specTalk({
    state: 'readying',
    collectedTs: '2.0',
    rounds: 2,
    summary: '仕様の要約',
    confirmTs: '2.5',
    fromStatus: 'Backlog',
    agreedTs: '3.0',
    agreedName: 'Yui',
    step: 'comment',
    stepAt: NOW,
    attempts: 1,
    lastError: 'boom',
  })
  assert.equal(saveSpecTalk(db, token, full, NOW, null), true)
  assert.deepEqual(getSpecTalk(db, 'acme/app', 42), full)
  assert.equal(getSpecTalk(db, 'acme/web', 42), null)
  db.close()
})

test('DB-SP2 期待と違う state なら書かない', () => {
  const { db, token } = setup()
  assert.equal(saveSpecTalk(db, token, specTalk({ state: 'waiting' }), NOW, null), true)
  // 行があるのに「無い」を期待した
  assert.equal(saveSpecTalk(db, token, specTalk({ state: 'ended' }), NOW, null), false)
  // 違う state を期待した
  assert.equal(saveSpecTalk(db, token, specTalk({ state: 'ended' }), NOW, 'pending'), false)
  assert.equal(getSpecTalk(db, 'acme/app', 42)?.state, 'waiting')
  // 行が無いのに state を期待した
  assert.equal(saveSpecTalk(db, token, specTalk({ issueNumber: 43 }), NOW, 'pending'), false)
  assert.equal(getSpecTalk(db, 'acme/app', 43), null)
  // 合っていれば書ける
  assert.equal(saveSpecTalk(db, token, specTalk({ state: 'confirming' }), NOW, 'waiting'), true)
  assert.equal(getSpecTalk(db, 'acme/app', 42)?.state, 'confirming')
  // リースが無効なら書かない
  assert.equal(saveSpecTalk(db, 'stale-token', specTalk({ state: 'ended' }), NOW, 'confirming'), false)
  assert.equal(getSpecTalk(db, 'acme/app', 42)?.state, 'confirming')
  db.close()
})

test('DB-SP2b listSpecTalks は state で絞り updatedAt の古い順に返す', () => {
  const { db, token } = setup()
  const rows = [
    specTalk({ issueNumber: 1, state: 'waiting', updatedAt: '2026-01-01T00:00:02.000Z' }),
    specTalk({ issueNumber: 2, state: 'pending', updatedAt: '2026-01-01T00:00:03.000Z' }),
    specTalk({ issueNumber: 3, state: 'pending', updatedAt: '2026-01-01T00:00:01.000Z' }),
    specTalk({ issueNumber: 4, state: 'ended', updatedAt: '2026-01-01T00:00:00.000Z' }),
  ]
  for (const row of rows) assert.equal(saveSpecTalk(db, token, row, NOW, null), true)
  assert.deepEqual(
    listSpecTalks(db, ['pending', 'waiting']).map((r) => r.issueNumber),
    [3, 1, 2],
  )
  assert.deepEqual(listSpecTalks(db, []), [])
  db.close()
})

test('DB-SP3 pending は agent_work に数える', () => {
  const { db, token } = setup()
  const before = agentWorkCount(db)
  assert.equal(saveSpecTalk(db, token, specTalk({ state: 'waiting' }), NOW, null), true)
  assert.equal(agentWorkCount(db), before)
  assert.equal(saveSpecTalk(db, token, specTalk({ issueNumber: 43, state: 'pending' }), NOW, null), true)
  assert.equal(agentWorkCount(db), before + 1)
  db.close()
})

test('DB-SP4 deleteSpecTalk は期待した state の行だけをリース付きで消す', () => {
  const { db, token } = setup()
  assert.equal(saveSpecTalk(db, token, specTalk({ state: 'ended' }), NOW, null), true)
  // 違う state を期待した
  assert.equal(deleteSpecTalk(db, token, 'acme/app', 42, NOW, 'pending'), false)
  // リースが無効
  assert.equal(deleteSpecTalk(db, 'stale-token', 'acme/app', 42, NOW, 'ended'), false)
  assert.equal(getSpecTalk(db, 'acme/app', 42)?.state, 'ended')
  // 行が無い
  assert.equal(deleteSpecTalk(db, token, 'acme/app', 43, NOW, 'ended'), false)
  assert.equal(deleteSpecTalk(db, token, 'acme/app', 42, NOW, 'ended'), true)
  assert.equal(getSpecTalk(db, 'acme/app', 42), null)
  db.close()
})

test('DB-SP5 confirm_ts と from_status の無い前の spec_talks には列を末尾に足し、書いて読み戻せる', () => {
  const file = join(tempHome(), 'db')
  // confirm_ts を足す前の形の表
  const old = new DatabaseSync(file)
  old.exec(`CREATE TABLE spec_talks(repo TEXT NOT NULL,issue_number INTEGER NOT NULL,channel TEXT NOT NULL,thread_ts TEXT NOT NULL,
    state TEXT NOT NULL,approver_id TEXT,latest_ts TEXT NOT NULL,latest_user TEXT NOT NULL,collected_ts TEXT,rounds INTEGER NOT NULL,
    summary TEXT,agreed_ts TEXT,agreed_name TEXT,step TEXT,step_at TEXT,attempts INTEGER NOT NULL,last_error TEXT,updated_at TEXT NOT NULL,
    PRIMARY KEY(repo,issue_number))`)
  old.close()
  const db = openDb(file)
  const a = acquireLease(db, 'admin', null, new Date(NOW), 300000)
  assert.ok(a.ok)
  const row = specTalk({
    state: 'confirming',
    summary: 'まとめ',
    confirmTs: '2.5',
    fromStatus: 'Backlog',
    lastError: 'e',
  })
  assert.equal(saveSpecTalk(db, a.token, row, NOW, null), true)
  assert.deepEqual(getSpecTalk(db, 'acme/app', 42), row)
  db.close()
  // 開き直しても列を二重に足さない
  openDb(file).close()
})

test('DB-SP7 from_status は Backlog・Ready_Eng だけを読み、知らない値は null（Ready_Eng 扱い）にする', () => {
  const { db, token } = setup()
  assert.equal(saveSpecTalk(db, token, specTalk({ fromStatus: 'Backlog' }), NOW, null), true)
  assert.equal(getSpecTalk(db, 'acme/app', 42)?.fromStatus, 'Backlog')
  db.prepare("UPDATE spec_talks SET from_status='Ready' WHERE repo='acme/app' AND issue_number=42").run()
  assert.equal(getSpecTalk(db, 'acme/app', 42)?.fromStatus, null)
  db.close()
})

test('DB-SP6 from_status の無い前の spec_talks を開くと列が足され、既存の行は fromStatus が null になる', () => {
  const file = join(tempHome(), 'db')
  // confirm_ts まである、from_status を足す前の形の表と、既存の 1 行
  const old = new DatabaseSync(file)
  old.exec(`CREATE TABLE spec_talks(repo TEXT NOT NULL,issue_number INTEGER NOT NULL,channel TEXT NOT NULL,thread_ts TEXT NOT NULL,
    state TEXT NOT NULL,approver_id TEXT,latest_ts TEXT NOT NULL,latest_user TEXT NOT NULL,collected_ts TEXT,rounds INTEGER NOT NULL,
    summary TEXT,agreed_ts TEXT,agreed_name TEXT,step TEXT,step_at TEXT,attempts INTEGER NOT NULL,last_error TEXT,updated_at TEXT NOT NULL,
    confirm_ts TEXT,PRIMARY KEY(repo,issue_number))`)
  old
    .prepare('INSERT INTO spec_talks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(
      'acme/app',
      42,
      CHANNEL,
      '1.0',
      'confirming',
      'U1',
      '2.0',
      'U2',
      '2.0',
      1,
      'まとめ',
      null,
      null,
      null,
      null,
      0,
      null,
      NOW,
      '1.5',
    )
  old.close()
  const db = openDb(file)
  const before = getSpecTalk(db, 'acme/app', 42)
  assert.equal(before?.fromStatus, null)
  assert.equal(before?.summary, 'まとめ')
  const a = acquireLease(db, 'admin', null, new Date(NOW), 300000)
  assert.ok(a.ok)
  assert.equal(
    saveSpecTalk(
      db,
      a.token,
      { ...(before ?? assert.fail('行がありません')), fromStatus: 'Backlog' },
      NOW,
      'confirming',
    ),
    true,
  )
  assert.equal(getSpecTalk(db, 'acme/app', 42)?.fromStatus, 'Backlog')
  db.close()
})
