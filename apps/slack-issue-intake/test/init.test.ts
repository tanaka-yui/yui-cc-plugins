import { loadConfig, saveConfig } from '../lib/config.ts'
import { getIssueStatus, getMeta, openDb, trackedIssues } from '../lib/db.ts'
import { adoptAfterKey, LABEL_SPECS, labelsHashKey, MSG_GH_SWITCH_BUSY } from '../lib/defaults.ts'
import { labelsHash } from '../lib/github.ts'
import { acquireLease, readLease } from '../lib/lease.ts'
import { homePaths } from '../lib/paths.ts'
import { saveToken } from '../lib/secrets.ts'
import { BOT_ID, BOT_USER, CHANNEL, NOW, NOW_SEC, TEAM_ID, TEAM_URL, tsAt } from './fixtures/slack-messages.ts'
import {
  fakeGh,
  fakeOrca,
  ghCalls,
  orcaCalls,
  runCli,
  runCliAsync,
  seedLegacyDb,
  seedSubmission,
  startSlack,
  tempHome,
} from './helpers.ts'

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { test } from 'node:test'

import type { SlackReply } from './helpers.ts'

const setup = async (t: { after: (fn: () => Promise<void>) => void }) => {
  const home = tempHome()
  const gh = fakeGh(tempHome())
  const orca = fakeOrca(tempHome())
  let team = TEAM_ID
  const slack = await startSlack(
    (r): SlackReply =>
      r.method === 'auth.test'
        ? { json: { ok: true, user_id: BOT_USER, bot_id: BOT_ID, team_id: team, url: TEAM_URL, team: 'acme' } }
        : { json: { ok: true, messages: [] } },
  )
  t.after(() => slack.close())
  saveToken(homePaths(home).secrets, 'xoxb-test-token')
  const env = {
    SLACK_ISSUE_INTAKE_HOME: home,
    SLACK_ISSUE_INTAKE_API_BASE: slack.url,
    ...gh.env,
    ...orca.env,
    PATH: `${dirname(gh.ghPath)}:${process.env.PATH}`,
  }
  const init = (args: string[] = [], extra: Record<string, string> = {}) =>
    runCliAsync(['init', '--channel', CHANNEL, '--repo', 'acme/app', '--now', NOW, ...args], { ...env, ...extra })
  return {
    home,
    gh,
    orca,
    slack,
    env,
    init,
    changeTeam: () => {
      team = 'TOTHER'
    },
  }
}
test('IN1 dry-runは通信も書き込みもせずargvだけを表示', () => {
  const home = tempHome()
  const r = runCli(['init', '--channel', CHANNEL, '--repo', 'acme/app', '--dry-run'], { SLACK_ISSUE_INTAKE_HOME: home })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout.split('\n')[1] ?? '', /orca: automations create .*--disabled.*--precheck/)
  assert.deepEqual(readdirSync(home), [])
})
test('IN2/IN3/IN13 初回は無効登録と受付境界とラベルの指紋を作り、再実行で境界・有効状態を保つ', async (t) => {
  const f = await setup(t)
  const r = await f.init([], { FAKE_GH_LABELS: 'bug' })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /automation=auto-1 \(created\)/)
  const c = loadConfig(f.home)
  assert.equal(c?.github.login, 'intake-bot')
  assert.equal(c?.slack.botUserId, BOT_USER)
  assert.equal(c?.acceptedPermissions, null)
  const paths = homePaths(f.home)
  assert.equal(statSync(paths.launcher).mode & 0o777, 0o755)
  const db = openDb(paths.db)
  assert.equal(getMeta(db, 'accept_after_ts'), `${NOW_SEC}.000000`)
  assert.equal(getMeta(db, 'cursor_ts'), `${NOW_SEC}.000000`)
  assert.equal(readLease(db), null)
  assert.equal(getMeta(db, labelsHashKey('acme/app')), labelsHash())
  db.close()
  assert.equal(
    ghCalls(f.gh.log).filter((c) => c.argv.slice(0, 2).join(' ') === 'label create').length,
    LABEL_SPECS.length - 1,
  )
  assert.ok(orcaCalls(f.orca.log)[1]?.includes('--disabled'))
  const again = await f.init(['--every', '10'])
  assert.equal(again.code, 0, again.stderr)
  assert.match(again.stdout, /updated/)
  const last = orcaCalls(f.orca.log).at(-1) ?? []
  assert.ok(last.includes('edit'))
  assert.ok(!last.includes('--disabled') && !last.includes('--enabled'))
  assert.equal(loadConfig(f.home)?.everyMinutes, 10)
})
test('IN14 init をやり直しても mention が消えない', async (t) => {
  const f = await setup(t)
  assert.equal((await f.init([], { FAKE_GH_LABELS: 'bug' })).code, 0)
  const c = loadConfig(f.home)
  assert.ok(c)
  saveConfig(f.home, { ...c, mention: { asked: true, groupId: 'S0DEV0001', handle: 'dev-member' } })
  const again = await f.init(['--every', '10'])
  assert.equal(again.code, 0, again.stderr)
  assert.deepEqual(loadConfig(f.home)?.mention, { asked: true, groupId: 'S0DEV0001', handle: 'dev-member' })
})
test('IN4/IN5/IN6 公開repo・トークン・フラグの検査を副作用前に行う', async (t) => {
  const f = await setup(t)
  const r = await f.init([], { FAKE_GH_VISIBILITY: 'PUBLIC' })
  assert.equal(r.code, 1)
  assert.ok(!existsSync(homePaths(f.home).config))
  assert.equal(orcaCalls(f.orca.log).length, 0)
  assert.equal(ghCalls(f.gh.log).filter((c) => c.argv[0] === 'label').length, 0)
  assert.equal((await f.init(['--allow-public'], { FAKE_GH_VISIBILITY: 'PUBLIC' })).code, 0)
  for (const args of [
    ['--channel', 'x', '--repo', 'a/b'],
    ['--channel', CHANNEL, '--repo', 'bad'],
    ['--channel', CHANNEL, '--repo', 'a/b', '--every', '7'],
  ])
    assert.equal(runCli(['init', ...args], { SLACK_ISSUE_INTAKE_HOME: tempHome() }).code, 2)
  assert.equal(runCli(['init', '--channel', CHANNEL, '--repo', 'a/b'], { SLACK_ISSUE_INTAKE_HOME: tempHome() }).code, 2)
})
test('IN7 Orca失敗時は設定を保ち、再実行で完了', async (t) => {
  const f = await setup(t)
  assert.equal((await f.init([], { FAKE_ORCA_CREATE: 'fail' })).code, 1)
  assert.ok(loadConfig(f.home))
  assert.equal((await f.init()).code, 0)
})
test('IN8 送り先・ワークスペースを変更しない（gh のアカウントの切り替えは IN22）', async (t) => {
  const f = await setup(t)
  assert.equal((await f.init()).code, 0)
  const before = readFileSync(homePaths(f.home).config, 'utf8')
  for (const args of [['--channel', 'C0999999999']]) assert.equal((await f.init(args)).code, 1)
  assert.equal(readFileSync(homePaths(f.home).config, 'utf8'), before)
  f.changeTeam()
  assert.equal((await f.init()).code, 1)
  assert.equal(readFileSync(homePaths(f.home).config, 'utf8'), before)
})
test('IN9 稼働中のリースがあれば設定を更新しない', async (t) => {
  const f = await setup(t)
  assert.equal((await f.init()).code, 0)
  const c = loadConfig(f.home)
  assert.ok(c)
  saveConfig(f.home, c)
  const db = openDb(homePaths(f.home).db)
  acquireLease(db, 'run', 'r', new Date(NOW), 100000)
  db.close()
  assert.equal((await f.init(['--every', '10'])).code, 1)
  assert.equal(loadConfig(f.home)?.everyMinutes, 5)
})
test('IN5 チャンネルを読めなければ招待を案内して保存しない', async (t) => {
  const f = await setup(t)
  const server = await startSlack(
    (r): SlackReply =>
      r.method === 'auth.test'
        ? { json: { ok: true, user_id: BOT_USER, bot_id: BOT_ID, team_id: TEAM_ID, url: TEAM_URL, team: 'acme' } }
        : { json: { ok: false, error: 'not_in_channel' } },
  )
  t.after(() => server.close())
  const r = await f.init([], { SLACK_ISSUE_INTAKE_API_BASE: server.url })
  assert.equal(r.code, 1)
  assert.match(r.stderr, /\/invite @Issue Intake/)
  assert.ok(!loadConfig(f.home))
  assert.equal(orcaCalls(f.orca.log).length, 0)
})
test('IN10 リース取得待ちの間に設定が更新されたら古い送り先で上書きしない', async (t) => {
  const f = await setup(t)
  assert.equal((await f.init()).code, 0)
  const db = openDb(homePaths(f.home).db)
  const held = acquireLease(db, 'admin', null, new Date(NOW), 300000)
  assert.ok(held.ok)
  db.exec('BEGIN IMMEDIATE')
  const stale = f.init(['--every', '10'])
  await new Promise((done) => setTimeout(done, 500))
  const current = loadConfig(f.home)
  assert.ok(current)
  current.channel = 'C0999999999'
  saveConfig(f.home, current)
  db.prepare('DELETE FROM lease WHERE token=?').run(held.token)
  db.exec('COMMIT')
  db.close()
  const result = await stale
  assert.equal(result.code, 1, result.stderr)
  assert.equal(loadConfig(f.home)?.channel, 'C0999999999')
  assert.equal(loadConfig(f.home)?.everyMinutes, 5)
})
test('IN11 壊れた既存設定は新規設定とみなさず保持する', async (t) => {
  const { writeFileSync } = await import('node:fs')
  const f = await setup(t)
  assert.equal((await f.init()).code, 0)
  const calls = orcaCalls(f.orca.log).length
  writeFileSync(homePaths(f.home).config, '{')
  const result = await f.init()
  assert.equal(result.code, 1)
  assert.equal(readFileSync(homePaths(f.home).config, 'utf8'), '{')
  assert.equal(orcaCalls(f.orca.log).length, calls)
})
test('IN12 ラベルが既存でもpush権限のないアカウントは受付を有効にしない', async (t) => {
  const { LABEL_SPECS } = await import('../lib/defaults.ts')
  const f = await setup(t)
  const r = await f.init([], { FAKE_GH_PERMISSION: 'READ', FAKE_GH_LABELS: LABEL_SPECS.map((l) => l.name).join(',') })
  assert.equal(r.code, 1)
  assert.ok(!loadConfig(f.home))
  assert.equal(orcaCalls(f.orca.log).length, 0)
})

test('IN15 複数リポジトリのラベルと指紋を作り、既定の指定を検査する', async (t) => {
  const f = await setup(t)
  const missing = await f.init(['--repo', 'acme/web'])
  assert.equal(missing.code, 2, missing.stderr)
  const r = await f.init(['--repo', 'acme/web', '--default-repo', 'ACME/APP'])
  assert.equal(r.code, 0, r.stderr)
  const db = openDb(homePaths(f.home).db)
  for (const repo of ['acme/app', 'acme/web']) {
    assert.equal(getMeta(db, `labels_hash:${repo}`), labelsHash())
    assert.ok(ghCalls(f.gh.log).some((c) => c.argv[0] === 'label' && c.argv[1] === 'create' && c.argv.includes(repo)))
  }
  db.close()
  assert.equal(loadConfig(f.home)?.defaultRepo, 'acme/app')
  assert.match(r.stdout, /repo=acme\/app,acme\/web\ndefault_repo=acme\/app/)
})
test('IN16 リポジトリは追加できるが削除とチャンネル変更はできない', async (t) => {
  const f = await setup(t)
  assert.equal((await f.init()).code, 0)
  assert.equal((await f.init(['--repo', 'acme/web'])).code, 0)
  const before = loadConfig(f.home)
  const removed = await runCliAsync(['init', '--channel', CHANNEL, '--repo', 'acme/web', '--now', NOW], f.env)
  assert.equal(removed.code, 1, removed.stderr)
  assert.ok(removed.stderr.includes(`送り先は変更できません。${f.home} を退避してから設定し直してください`))
  assert.deepEqual(loadConfig(f.home), before)
  assert.equal((await f.init(['--channel', 'C0OTHER001'])).code, 1)
})
test('IN22 gh のアカウントは切り替えられる。作成中の起票があるあいだは断る', async (t) => {
  const f = await setup(t)
  assert.equal((await f.init()).code, 0)
  const id = await seedSubmission(f.home, { ts: tsAt(100), state: 'creating' })
  const busy = await f.init([], { FAKE_GH_LOGIN: 'intake-bot-2' })
  assert.equal(busy.code, 1, busy.stderr)
  assert.ok(busy.stderr.includes(MSG_GH_SWITCH_BUSY))
  assert.equal(loadConfig(f.home)?.github.login, 'intake-bot')
  // 作成が終われば切り替えられる。チャンネルとリポジトリはそのまま
  const db = openDb(homePaths(f.home).db)
  db.prepare("UPDATE submissions SET state = 'created' WHERE id = ?").run(id)
  db.close()
  const switched = await f.init([], { FAKE_GH_LOGIN: 'intake-bot-2' })
  assert.equal(switched.code, 0, switched.stderr)
  assert.match(switched.stdout, /github=intake-bot -> intake-bot-2/)
  const config = loadConfig(f.home)
  assert.equal(config?.github.login, 'intake-bot-2')
  assert.equal(config?.channel, CHANNEL)
  assert.deepEqual(
    config?.repos.map((r) => r.name),
    ['acme/app'],
  )
})
test('IN23 gh-account は automation を止め、init で切り替え、有効だったら戻す', async (t) => {
  const f = await setup(t)
  assert.equal((await f.init()).code, 0)
  const before = orcaCalls(f.orca.log).length
  const r = await runCliAsync(['gh-account'], { ...f.env, FAKE_GH_LOGIN: 'intake-bot-2', FAKE_ORCA_ENABLED: '1' })
  assert.equal(r.code, 0, r.stderr)
  assert.match(
    r.stdout,
    /automation を止めました[\s\S]*github=intake-bot -> intake-bot-2[\s\S]*automation を有効に戻しました/,
  )
  assert.match(r.stdout, /^github=intake-bot-2$/m)
  assert.equal(loadConfig(f.home)?.github.login, 'intake-bot-2')
  const calls = orcaCalls(f.orca.log).slice(before)
  const disabled = calls.findIndex((c) => c[1] === 'edit' && c.includes('--disabled'))
  const enabled = calls.findIndex((c) => c[1] === 'edit' && c.includes('--enabled'))
  assert.ok(disabled >= 0 && enabled > disabled, JSON.stringify(calls))
  // 無効だった automation は無効のまま（有効にする呼び出しが増えない）
  const enables = () => orcaCalls(f.orca.log).filter((c) => c[1] === 'edit' && c.includes('--enabled')).length
  const enablesBefore = enables()
  const off = await runCliAsync(['gh-account'], { ...f.env, FAKE_GH_LOGIN: 'intake-bot-3' })
  assert.equal(off.code, 0, off.stderr)
  assert.equal(enables(), enablesBefore)
  assert.equal(loadConfig(f.home)?.github.login, 'intake-bot-3')
})
test('IN24 gh-account は作成中の起票があれば切り替えず、automation を止めたままにする', async (t) => {
  const f = await setup(t)
  assert.equal((await f.init()).code, 0)
  await seedSubmission(f.home, { ts: tsAt(100), state: 'creating' })
  const before = orcaCalls(f.orca.log).length
  const r = await runCliAsync(['gh-account'], { ...f.env, FAKE_GH_LOGIN: 'intake-bot-2', FAKE_ORCA_ENABLED: '1' })
  assert.notEqual(r.code, 0)
  assert.ok(r.stderr.includes(MSG_GH_SWITCH_BUSY))
  assert.ok(r.stderr.includes('automation は止めたままです'))
  assert.equal(loadConfig(f.home)?.github.login, 'intake-bot')
  const calls = orcaCalls(f.orca.log).slice(before)
  assert.ok(calls.some((c) => c[1] === 'edit' && c.includes('--disabled')))
  assert.ok(!calls.some((c) => c[1] === 'edit' && c.includes('--enabled')))
})
test('IN25 gh-account は動いている poll のリースが空くまで待ってから切り替える', async (t) => {
  const f = await setup(t)
  assert.equal((await f.init()).code, 0)
  const db = openDb(homePaths(f.home).db)
  assert.ok(acquireLease(db, 'run', 'r', new Date(), 2000).ok)
  db.close()
  const r = await runCliAsync(['gh-account'], { ...f.env, FAKE_GH_LOGIN: 'intake-bot-2' })
  assert.equal(r.code, 0, r.stderr)
  assert.match(r.stdout, /確認（poll）が終わるのを待っています/)
  assert.equal(loadConfig(f.home)?.github.login, 'intake-bot-2')
})
test('IN17 thread の開始時刻は初回だけ記録し、引数を検査する', async (t) => {
  const f = await setup(t)
  const args = [
    '--repo',
    'acme/web',
    '--default-repo',
    'acme/app',
    '--existing',
    'acme/web=thread',
    '--hide-form',
    'acme/app',
  ]
  assert.equal((await f.init(args)).code, 0)
  assert.equal((await f.init([...args, '--now', '2026-11-12T03:00:00Z'])).code, 0)
  const db = openDb(homePaths(f.home).db)
  assert.equal(getMeta(db, 'adopt_after:acme/web'), new Date(NOW).toISOString())
  assert.equal(getMeta(db, 'adopt_after:acme/app'), null)
  db.close()
  for (const bad of [
    ['--existing', 'acme/missing=thread'],
    ['--existing', 'acme/app=bad'],
    ['--hide-form', 'acme/missing'],
    ['--repo', 'ACME/APP'],
  ]) {
    assert.equal((await f.init(['--repo', 'acme/web', ...bad])).code, 2)
  }
})

test('IN18 旧設定の既定を変える前に、旧DBのリポジトリを固定する', async (t) => {
  const f = await setup(t)
  assert.equal((await f.init()).code, 0)
  const config = loadConfig(f.home)
  assert.ok(config)
  const { repos: _repos, defaultRepo: _default, report: _report, ...legacy } = config
  writeFileSync(homePaths(f.home).config, JSON.stringify({ ...legacy, repo: 'acme/app' }))
  const { rmSync } = await import('node:fs')
  rmSync(homePaths(f.home).db)
  seedLegacyDb(homePaths(f.home).db, {
    submissions: [{ ts: '1.0', issueNumber: 42, state: 'created' }],
    statuses: [{ issueNumber: 42, status: 'Ready' }],
  })
  const result = await f.init(['--repo', 'acme/web', '--default-repo', 'acme/web'])
  assert.equal(result.code, 0, result.stderr)
  const db = openDb(homePaths(f.home).db)
  assert.equal(db.prepare('SELECT repo FROM submissions').get()?.repo, 'acme/app')
  assert.equal(getIssueStatus(db, 'acme/app', 42)?.status, 'Ready')
  assert.deepEqual([...trackedIssues(db, 'acme/web').keys()], ['acme/app#42'])
  db.close()
})

test('IN19 --branches で向き先の候補を設定し、再実行で消えず、ラベルの指紋は変えない', async (t) => {
  const f = await setup(t)
  const r = await f.init(['--repo', 'acme/web', '--default-repo', 'acme/app', '--branches', 'ACME/app=develop,main'])
  assert.equal(r.code, 0, r.stderr)
  assert.deepEqual(loadConfig(f.home)?.repos, [
    { name: 'acme/app', form: true, existing: 'skip', branches: ['develop', 'main'] },
    { name: 'acme/web', form: true, existing: 'skip' },
  ])
  const again = await f.init(['--repo', 'acme/web', '--every', '10'])
  assert.equal(again.code, 0, again.stderr)
  assert.deepEqual(loadConfig(f.home)?.repos[0]?.branches, ['develop', 'main'])
  const db = openDb(homePaths(f.home).db)
  assert.equal(getMeta(db, labelsHashKey('acme/app')), labelsHash())
  db.close()
  assert.ok(!ghCalls(f.gh.log).some((c) => c.argv.some((a) => a.startsWith('base:'))))
  for (const bad of ['acme/missing=main', 'acme/app', 'acme/app=', 'acme/app=main,,develop', 'acme/app=main,main']) {
    assert.equal((await f.init(['--repo', 'acme/web', '--branches', bad])).code, 2, bad)
  }
  assert.deepEqual(loadConfig(f.home)?.repos[0]?.branches, ['develop', 'main'])
})
test('IN20 --existing <repo>=active を受け付け、開始時刻は記録しない', async (t) => {
  const f = await setup(t)
  const r = await f.init(['--existing', 'acme/app=active'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(loadConfig(f.home)?.repos[0]?.existing, 'active')
  const db = openDb(homePaths(f.home).db)
  assert.equal(getMeta(db, adoptAfterKey('acme/app')), null)
  db.close()
  const bad = await f.init(['--existing', 'acme/app=all'])
  assert.equal(bad.code, 2)
  assert.ok(bad.stderr.includes('--existing <repo>=<thread|active|skip>'), bad.stderr)
  assert.equal(loadConfig(f.home)?.repos[0]?.existing, 'active')
})
test('IN21 thread から active に変えたときだけ、slack-thread を人の印と見る旨を 1 行警告する', async (t) => {
  const f = await setup(t)
  const warning = '注意: acme/app の既存 Issue の扱いが thread から active に変わりました'
  const first = await f.init(['--existing', 'acme/app=active'])
  assert.equal(first.code, 0, first.stderr)
  assert.ok(!first.stdout.includes(warning), first.stdout)
  const thread = await f.init(['--existing', 'acme/app=thread'])
  assert.equal(thread.code, 0, thread.stderr)
  assert.ok(!thread.stdout.includes(warning), thread.stdout)
  const switched = await f.init(['--existing', 'acme/app=active'])
  assert.equal(switched.code, 0, switched.stderr)
  assert.equal(switched.stdout.split(warning).length - 1, 1, switched.stdout)
  assert.ok(switched.stdout.includes('orca-team-dispatch-task の auto-ready が判定します'), switched.stdout)
  assert.equal(loadConfig(f.home)?.repos[0]?.existing, 'active')
  const again = await f.init([])
  assert.equal(again.code, 0, again.stderr)
  assert.ok(!again.stdout.includes(warning), again.stdout)
})
