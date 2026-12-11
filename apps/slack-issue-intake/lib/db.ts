import {
  ADOPTED_LABEL,
  labelsHashKey,
  META_LABELS_HASH,
  META_STATUS_CURSOR,
  SOURCE_LABEL,
  SPEC_STATUSES,
  SQLITE_BUSY_TIMEOUT_MS,
  statusCursorKey,
  USER_NAME_TTL_HOURS,
} from './defaults.ts'
import { ensurePrivateDir } from './fs.ts'
import { maskSecrets } from './secrets.ts'
import { compareTs, tsMicro } from './slack-text.ts'

import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { SQLInputValue, SQLOutputValue } from 'node:sqlite'
import type { SpecStatus } from './defaults.ts'
import type { JsonObject } from './json.ts'
import type {
  FileRef,
  HistoryScan,
  InflightRecord,
  ProcessIdentity,
  State,
  StoredDecision,
  SubmissionFields,
  TranscriptEntry,
} from './types.ts'
export type Db = DatabaseSync
export const AGENT_STATES: readonly State[] = ['new', 'answered', 'timed_out']
export const DRIVEN_STATES: readonly State[] = ['asking', 'creating', 'notifying', 'rejecting', 'closing']
export const ALL_STATES: readonly State[] = [
  'new',
  'asking',
  'waiting',
  'answered',
  'timed_out',
  'creating',
  'notifying',
  'created',
  'rejecting',
  'rejected',
  'closing',
  'closed',
  'failed',
]
export type Submission = {
  repo: string | null
  id: number
  channel: string
  ts: string
  permalink: string
  raw: JsonObject
  fields: SubmissionFields | null
  problems: string[]
  reporterId: string | null
  reporterName: string | null
  files: FileRef[]
  state: State
  failedFrom: State | null
  rounds: number
  lastQuestionTs: string | null
  askedAt: string | null
  timedOutAt: string | null
  transcript: TranscriptEntry[]
  decision: StoredDecision | null
  createStartedAt: string | null
  createLogin: string | null
  inflight: InflightRecord | null
  issueUrl: string | null
  issueNumber: number | null
  attempts: number
  lastError: string | null
  createdAt: string
  updatedAt: string
}
export type NewSubmission = Pick<
  Submission,
  'repo' | 'channel' | 'ts' | 'permalink' | 'raw' | 'fields' | 'problems' | 'reporterId'
> & { state: 'new' | 'rejecting' }
export type SubmissionPatch = Partial<Omit<Submission, 'id' | 'channel' | 'ts' | 'createdAt' | 'updatedAt'>>
type Row = Record<string, SQLOutputValue>
export const inTransaction = <T>(db: Db, fn: () => T): T => {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = fn()
    db.exec('COMMIT')
    return value
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
export const migrateToRepos = (db: Db, token: string, defaultRepo: string, now: string): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return false
    db.prepare('UPDATE submissions SET repo=? WHERE repo IS NULL').run(defaultRepo)
    if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='issue_status'").get()) {
      db.prepare(
        'INSERT OR IGNORE INTO issue_status2 SELECT ?,issue_number,status,state,last_comment_id,seen_updated_at,attempts,updated_at FROM issue_status',
      ).run(defaultRepo)
      db.exec('DROP TABLE issue_status')
    }
    const cursor = getMeta(db, META_STATUS_CURSOR)
    if (cursor !== null) {
      const key = statusCursorKey(defaultRepo, SOURCE_LABEL)
      if (getMeta(db, key) === null) setMeta(db, key, cursor)
      deleteMeta(db, META_STATUS_CURSOR)
    }
    const old = getMeta(db, META_LABELS_HASH)
    if (old !== null) {
      if (getMeta(db, labelsHashKey(defaultRepo)) === null) setMeta(db, labelsHashKey(defaultRepo), old)
      deleteMeta(db, META_LABELS_HASH)
    }
    return true
  })
export const advanceCursor = (db: Db, token: string, key: string, at: string, now: string): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return false
    const old = getMeta(db, key)
    if (!old || Date.parse(at) > Date.parse(old)) setMeta(db, key, at)
    return true
  })
export const leaseValid = (db: Db, token: string, now: string): boolean =>
  Boolean(db.prepare('SELECT 1 FROM lease WHERE id=1 AND token=? AND expires_at>?').get(token, now))
export const openDb = (file: string): Db => {
  ensurePrivateDir(dirname(file))
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA busy_timeout=${SQLITE_BUSY_TIMEOUT_MS}; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,name TEXT NOT NULL,fetched_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lease(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,token TEXT NOT NULL,run_id TEXT,phase TEXT NOT NULL,pid INTEGER NOT NULL,expires_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS runs(seq INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT UNIQUE NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS submissions(
      id INTEGER PRIMARY KEY AUTOINCREMENT,channel TEXT NOT NULL,ts TEXT NOT NULL,ts_micro INTEGER NOT NULL,permalink TEXT NOT NULL,
      raw TEXT NOT NULL,fields TEXT,problems TEXT NOT NULL,reporter_id TEXT,reporter_name TEXT,files TEXT NOT NULL,state TEXT NOT NULL,failed_from TEXT,
      rounds INTEGER NOT NULL,last_question_ts TEXT,asked_at TEXT,timed_out_at TEXT,transcript TEXT NOT NULL,decision TEXT,create_started_at TEXT,create_login TEXT,
      inflight TEXT,issue_url TEXT,issue_number INTEGER,attempts INTEGER NOT NULL,last_error TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(channel,ts));
    CREATE INDEX IF NOT EXISTS submissions_state_ts ON submissions(state,ts_micro);
    CREATE TABLE IF NOT EXISTS issue_status2(repo TEXT NOT NULL,issue_number INTEGER NOT NULL,status TEXT,state TEXT NOT NULL,
      last_comment_id INTEGER NOT NULL,seen_updated_at TEXT,attempts INTEGER NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(repo,issue_number));
    CREATE TABLE IF NOT EXISTS adopted(repo TEXT NOT NULL,issue_number INTEGER NOT NULL,channel TEXT NOT NULL,ts TEXT,
      labeled INTEGER NOT NULL DEFAULT 0,title TEXT NOT NULL,url TEXT NOT NULL,created_at TEXT NOT NULL,tried_at TEXT,PRIMARY KEY(repo,issue_number));
    CREATE TABLE IF NOT EXISTS reply_relay(repo TEXT NOT NULL,issue_number INTEGER NOT NULL,after_ts TEXT NOT NULL,pending_ts TEXT,
      pending_at TEXT,attempts INTEGER NOT NULL,checked_at TEXT NOT NULL,gone INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(repo,issue_number));
    CREATE TABLE IF NOT EXISTS spec_talks(repo TEXT NOT NULL,issue_number INTEGER NOT NULL,channel TEXT NOT NULL,thread_ts TEXT NOT NULL,
      state TEXT NOT NULL,approver_id TEXT,latest_ts TEXT NOT NULL,latest_user TEXT NOT NULL,collected_ts TEXT,rounds INTEGER NOT NULL,
      summary TEXT,agreed_ts TEXT,agreed_name TEXT,step TEXT,step_at TEXT,attempts INTEGER NOT NULL,last_error TEXT,updated_at TEXT NOT NULL,
      confirm_ts TEXT,from_status TEXT,PRIMARY KEY(repo,issue_number));
    CREATE INDEX IF NOT EXISTS spec_talks_state_updated ON spec_talks(state,updated_at);`)
  inTransaction(db, () => {
    if (
      !db
        .prepare('PRAGMA table_info(submissions)')
        .all()
        .some((r) => r.name === 'repo')
    )
      db.exec('ALTER TABLE submissions ADD COLUMN repo TEXT')
    // confirm_ts は 0.17.0 の開発中に足した列。前に作った spec_talks には末尾に足す（INSERT は列の順に頼る）
    if (
      !db
        .prepare('PRAGMA table_info(spec_talks)')
        .all()
        .some((r) => r.name === 'confirm_ts')
    )
      db.exec('ALTER TABLE spec_talks ADD COLUMN confirm_ts TEXT')
    // from_status は confirm を出したときの Issue のステータス。前の spec_talks には末尾に足す（null は Ready_Eng 扱い）
    if (
      !db
        .prepare('PRAGMA table_info(spec_talks)')
        .all()
        .some((r) => r.name === 'from_status')
    )
      db.exec('ALTER TABLE spec_talks ADD COLUMN from_status TEXT')
  })
  db.prepare("INSERT OR IGNORE INTO meta VALUES ('schema_version','1')").run()
  return db
}
export const getMeta = (db: Db, key: string): string | null => {
  const r = db.prepare('SELECT value FROM meta WHERE key=?').get(key)
  return r ? String(r.value) : null
}
export const setMeta = (db: Db, key: string, value: string): void => {
  db.prepare('INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value)
}
export const deleteMeta = (db: Db, key: string): void => {
  db.prepare('DELETE FROM meta WHERE key=?').run(key)
}
const nullable = (r: Row, key: string): string | null =>
  r[key] === null || r[key] === undefined ? null : String(r[key])
const decode = (r: Row): Submission => ({
  id: Number(r.id),
  repo: nullable(r, 'repo'),
  channel: String(r.channel),
  ts: String(r.ts),
  permalink: String(r.permalink),
  raw: JSON.parse(String(r.raw)) as JsonObject,
  fields: JSON.parse(String(r.fields ?? 'null')) as SubmissionFields | null,
  problems: JSON.parse(String(r.problems)) as string[],
  reporterId: nullable(r, 'reporter_id'),
  reporterName: nullable(r, 'reporter_name'),
  files: JSON.parse(String(r.files)) as FileRef[],
  state: String(r.state) as State,
  failedFrom: nullable(r, 'failed_from') as State | null,
  rounds: Number(r.rounds),
  lastQuestionTs: nullable(r, 'last_question_ts'),
  askedAt: nullable(r, 'asked_at'),
  timedOutAt: nullable(r, 'timed_out_at'),
  transcript: JSON.parse(String(r.transcript)) as TranscriptEntry[],
  decision: JSON.parse(String(r.decision ?? 'null')) as StoredDecision | null,
  createStartedAt: nullable(r, 'create_started_at'),
  createLogin: nullable(r, 'create_login'),
  inflight: JSON.parse(String(r.inflight ?? 'null')) as InflightRecord | null,
  issueUrl: nullable(r, 'issue_url'),
  issueNumber: r.issue_number === null ? null : Number(r.issue_number),
  attempts: Number(r.attempts),
  lastError: nullable(r, 'last_error'),
  createdAt: String(r.created_at),
  updatedAt: String(r.updated_at),
})
export const insertSubmission = (db: Db, input: NewSubmission, now: string): number | null => {
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO submissions(repo,channel,ts,ts_micro,permalink,raw,fields,problems,reporter_id,files,state,rounds,transcript,attempts,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'[]',?,0,'[]',0,?,?)`,
    )
    .run(
      input.repo,
      input.channel,
      input.ts,
      tsMicro(input.ts),
      input.permalink,
      maskSecrets(JSON.stringify(input.raw)),
      maskSecrets(JSON.stringify(input.fields)),
      JSON.stringify(input.problems),
      input.reporterId,
      input.state,
      now,
      now,
    )
  return r.changes ? Number(r.lastInsertRowid) : null
}
export const getSubmission = (db: Db, id: number): Submission | null => {
  const r = db.prepare('SELECT * FROM submissions WHERE id=?').get(id)
  return r ? decode(r) : null
}
export const listByStates = (db: Db, states: readonly State[], limit = Number.MAX_SAFE_INTEGER): Submission[] =>
  states.length
    ? db
        .prepare(
          `SELECT * FROM submissions WHERE state IN (${states.map(() => '?').join(',')}) ORDER BY ts_micro,id LIMIT ?`,
        )
        .all(...states, limit)
        .map(decode)
    : []
export const countByState = (db: Db): Record<State, number> =>
  Object.fromEntries(
    ALL_STATES.map((s) => [
      s,
      Number(db.prepare('SELECT count(*) AS n FROM submissions WHERE state=?').get(s)?.n ?? 0),
    ]),
  ) as Record<State, number>
const jsonKeys = new Set(['raw', 'fields', 'problems', 'files', 'transcript', 'decision', 'inflight'])
const patchUpdate = (db: Db, id: number, patch: SubmissionPatch, now: string): void => {
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined)
  const columns = entries.map(([key]) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`))
  const values: SQLInputValue[] = entries.map(([key, value]) =>
    jsonKeys.has(key)
      ? maskSecrets(JSON.stringify(value))
      : typeof value === 'string'
        ? maskSecrets(value)
        : (value as number | null),
  )
  db.prepare(`UPDATE submissions SET ${[...columns.map((c) => `${c}=?`), 'updated_at=?'].join(',')} WHERE id=?`).run(
    ...values,
    now,
    id,
  )
}
export const transition = (
  db: Db,
  token: string,
  id: number,
  from: State,
  patch: SubmissionPatch,
  now: string,
): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now) || getSubmission(db, id)?.state !== from) return false
    patchUpdate(db, id, patch, now)
    return true
  })
// Issue のステータスの前回の記録。通知はこれとの差だけを出す（submissions の created は書き換えない決まりなので別の表）
export type IssueStatusRow = {
  repo: string
  issueNumber: number
  status: string | null
  state: 'open' | 'closed'
  lastCommentId: number
  seenUpdatedAt: string | null
  attempts: number
}
export const getIssueStatus = (db: Db, repo: string, issueNumber: number): IssueStatusRow | null => {
  const r = db.prepare('SELECT * FROM issue_status2 WHERE repo=? AND issue_number=?').get(repo, issueNumber)
  return r
    ? {
        repo: String(r.repo),
        issueNumber: Number(r.issue_number),
        status: nullable(r, 'status'),
        state: String(r.state) === 'closed' ? 'closed' : 'open',
        lastCommentId: Number(r.last_comment_id),
        seenUpdatedAt: nullable(r, 'seen_updated_at'),
        attempts: Number(r.attempts),
      }
    : null
}
const writeIssueStatus = (db: Db, row: IssueStatusRow, now: string, replace: boolean): void => {
  db.prepare(
    `INSERT INTO issue_status2 VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(repo,issue_number) DO ${
      replace
        ? 'UPDATE SET status=excluded.status,state=excluded.state,last_comment_id=excluded.last_comment_id,seen_updated_at=excluded.seen_updated_at,attempts=excluded.attempts,updated_at=excluded.updated_at'
        : 'NOTHING'
    }`,
  ).run(row.repo, row.issueNumber, row.status, row.state, row.lastCommentId, row.seenUpdatedAt, row.attempts, now)
}
export const saveIssueStatus = (db: Db, token: string, row: IssueStatusRow, now: string): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return false
    writeIssueStatus(db, row, now, true)
    return true
  })
// 起票（または既存の Issue の採用）と同じトランザクションで、最初の状態を記録する。すでに行があれば残す
export const transitionWithStatus = (
  db: Db,
  token: string,
  id: number,
  from: State,
  patch: SubmissionPatch,
  seed: IssueStatusRow,
  now: string,
): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now) || getSubmission(db, id)?.state !== from) return false
    patchUpdate(db, id, patch, now)
    writeIssueStatus(db, seed, now, false)
    return true
  })
// 返信の転記の読み取り位置。after_ts までの返信は扱い終えた。pending_ts は書き始めた返信（書けたか分からない）
export type ReplyRelayRow = {
  repo: string
  issueNumber: number
  afterTs: string
  pendingTs: string | null
  pendingAt: string | null
  attempts: number
  checkedAt: string
  gone: boolean
}
export const getReplyRelay = (db: Db, repo: string, issueNumber: number): ReplyRelayRow | null => {
  const r = db.prepare('SELECT * FROM reply_relay WHERE repo=? AND issue_number=?').get(repo, issueNumber)
  return r
    ? {
        repo: String(r.repo),
        issueNumber: Number(r.issue_number),
        afterTs: String(r.after_ts),
        pendingTs: nullable(r, 'pending_ts'),
        pendingAt: nullable(r, 'pending_at'),
        attempts: Number(r.attempts),
        checkedAt: String(r.checked_at),
        gone: Number(r.gone) === 1,
      }
    : null
}
export const saveReplyRelay = (db: Db, token: string, row: ReplyRelayRow, now: string): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return false
    db.prepare(
      `INSERT INTO reply_relay VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(repo,issue_number) DO UPDATE SET
        after_ts=excluded.after_ts,pending_ts=excluded.pending_ts,pending_at=excluded.pending_at,
        attempts=excluded.attempts,checked_at=excluded.checked_at,gone=excluded.gone`,
    ).run(
      row.repo,
      row.issueNumber,
      row.afterTs,
      row.pendingTs,
      row.pendingAt,
      row.attempts,
      row.checkedAt,
      row.gone ? 1 : 0,
    )
    return true
  })
// 仕様の相談（spec talk）。Issue ごとに 1 行。state は pending → waiting ⇄ confirming → readying → ready、どこからでも ended
export type SpecState = 'pending' | 'waiting' | 'confirming' | 'readying' | 'ready' | 'ended'
// readying の中の段。body → comment → label → thread の順に進め、段ごとに印で二重実行を防ぐ
export type ReadyStep = 'body' | 'comment' | 'label' | 'thread'
export type SpecTalkRow = {
  repo: string
  issueNumber: number
  channel: string
  threadTs: string
  state: SpecState
  // 合意できる人。起票者か最初にメンションした人
  approverId: string | null
  // 記録した最新のメンションの ts と投稿者
  latestTs: string
  latestUser: string
  // collect が材料にした最新のメンションの ts
  collectedTs: string | null
  rounds: number
  // 最後の confirm で出したまとめと、その投稿の ts。2 つは同時に null でなくなり、最後のボットの動きが confirm の間だけ持つ
  summary: string | null
  confirmTs: string | null
  // confirm を適用したときの Issue のステータス（Ready_Eng か Backlog）。null は前の版の行で、Ready_Eng として扱う
  fromStatus: SpecStatus | null
  agreedTs: string | null
  agreedName: string | null
  step: ReadyStep | null
  stepAt: string | null
  attempts: number
  lastError: string | null
  updatedAt: string
}
// from_status は SPEC_STATUSES のどれかだけを読む。知らない値は前の版の行と同じ null（Ready_Eng 扱い）にする
const specStatusOf = (value: string | null): SpecStatus | null => SPEC_STATUSES.find((s) => s === value) ?? null
const specTalkRow = (r: Row): SpecTalkRow => ({
  repo: String(r.repo),
  issueNumber: Number(r.issue_number),
  channel: String(r.channel),
  threadTs: String(r.thread_ts),
  state: String(r.state) as SpecState,
  approverId: nullable(r, 'approver_id'),
  latestTs: String(r.latest_ts),
  latestUser: String(r.latest_user),
  collectedTs: nullable(r, 'collected_ts'),
  rounds: Number(r.rounds),
  summary: nullable(r, 'summary'),
  confirmTs: nullable(r, 'confirm_ts'),
  fromStatus: specStatusOf(nullable(r, 'from_status')),
  agreedTs: nullable(r, 'agreed_ts'),
  agreedName: nullable(r, 'agreed_name'),
  step: nullable(r, 'step') as ReadyStep | null,
  stepAt: nullable(r, 'step_at'),
  attempts: Number(r.attempts),
  lastError: nullable(r, 'last_error'),
  updatedAt: String(r.updated_at),
})
export const getSpecTalk = (db: Db, repo: string, issueNumber: number): SpecTalkRow | null => {
  const r = db.prepare('SELECT * FROM spec_talks WHERE repo=? AND issue_number=?').get(repo, issueNumber)
  return r ? specTalkRow(r) : null
}
// updatedAt の古い順。同じ時刻なら (repo, issue_number) で決める
export const listSpecTalks = (db: Db, states: readonly SpecState[]): SpecTalkRow[] =>
  states.length === 0
    ? []
    : db
        .prepare(
          `SELECT * FROM spec_talks WHERE state IN (${states.map(() => '?').join(',')}) ORDER BY updated_at,repo,issue_number`,
        )
        .all(...states)
        .map(specTalkRow)
// expect は今の行の state（null は「行が無い」）。違えば書かない
export const saveSpecTalk = (db: Db, token: string, row: SpecTalkRow, now: string, expect: SpecState | null): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now) || (getSpecTalk(db, row.repo, row.issueNumber)?.state ?? null) !== expect)
      return false
    db.prepare(
      `INSERT INTO spec_talks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(repo,issue_number) DO UPDATE SET
        channel=excluded.channel,thread_ts=excluded.thread_ts,state=excluded.state,approver_id=excluded.approver_id,
        latest_ts=excluded.latest_ts,latest_user=excluded.latest_user,collected_ts=excluded.collected_ts,rounds=excluded.rounds,
        summary=excluded.summary,agreed_ts=excluded.agreed_ts,agreed_name=excluded.agreed_name,step=excluded.step,
        step_at=excluded.step_at,attempts=excluded.attempts,last_error=excluded.last_error,updated_at=excluded.updated_at,
        confirm_ts=excluded.confirm_ts,from_status=excluded.from_status`,
    ).run(
      row.repo,
      row.issueNumber,
      row.channel,
      row.threadTs,
      row.state,
      row.approverId,
      row.latestTs,
      row.latestUser,
      row.collectedTs,
      row.rounds,
      row.summary,
      row.agreedTs,
      row.agreedName,
      row.step,
      row.stepAt,
      row.attempts,
      row.lastError,
      row.updatedAt,
      row.confirmTs,
      row.fromStatus,
    )
    return true
  })
// 行を消す。expect は今の行の state。違えば（行が無いときも）消さない
export const deleteSpecTalk = (
  db: Db,
  token: string,
  repo: string,
  issueNumber: number,
  now: string,
  expect: SpecState,
): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now) || getSpecTalk(db, repo, issueNumber)?.state !== expect) return false
    db.prepare('DELETE FROM spec_talks WHERE repo=? AND issue_number=?').run(repo, issueNumber)
    return true
  })
export const issueKey = (repo: string, number: number): string => `${repo}#${number}`
export type TrackedIssue = {
  repo: string
  number: number
  label: string
  channel: string
  ts: string
  reporterId: string | null
}
export const trackedIssues = (db: Db, defaultRepo: string): Map<string, TrackedIssue> => {
  const result = new Map<string, TrackedIssue>()
  for (const r of db
    .prepare('SELECT repo,issue_number,channel,ts,reporter_id FROM submissions WHERE issue_number IS NOT NULL')
    .all()) {
    const repo = nullable(r, 'repo') ?? defaultRepo
    const number = Number(r.issue_number)
    result.set(issueKey(repo, number), {
      repo,
      number,
      label: SOURCE_LABEL,
      channel: String(r.channel),
      ts: String(r.ts),
      reporterId: nullable(r, 'reporter_id'),
    })
  }
  for (const r of db.prepare('SELECT * FROM adopted WHERE ts IS NOT NULL').all()) {
    const repo = String(r.repo)
    const number = Number(r.issue_number)
    if (!result.has(issueKey(repo, number)))
      result.set(issueKey(repo, number), {
        repo,
        number,
        label: ADOPTED_LABEL,
        channel: String(r.channel),
        ts: String(r.ts),
        reporterId: null,
      })
  }
  return result
}
export const getScan = (db: Db): HistoryScan | null =>
  JSON.parse(getMeta(db, 'history_scan') ?? 'null') as HistoryScan | null
export const saveScan = (db: Db, token: string, scan: HistoryScan, now: string): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return false
    setMeta(db, 'history_scan', JSON.stringify(scan))
    return true
  })
export const completeSlice = (db: Db, token: string, sliceLatest: string, now: string): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now) || compareTs(sliceLatest, getMeta(db, 'cursor_ts') ?? '0') < 0) return false
    setMeta(db, 'cursor_ts', sliceLatest)
    db.prepare("DELETE FROM meta WHERE key='history_scan'").run()
    return true
  })
export const setInflight = (db: Db, token: string, id: number, record: InflightRecord, now: string): boolean =>
  transition(db, token, id, 'creating', { inflight: record }, now)
export const confirmInflightDead = (db: Db, token: string, id: number, now: string): string | null =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return null
    const s = getSubmission(db, id)
    if (s?.state !== 'creating' || !s.inflight) return null
    const at = s.inflight.deadConfirmedAt ?? now
    patchUpdate(db, id, { inflight: { ...s.inflight, deadConfirmedAt: at } }, now)
    return at
  })
export const setInflightChild = (db: Db, id: number, ownerPid: number, child: ProcessIdentity): boolean =>
  inTransaction(db, () => {
    const s = getSubmission(db, id)
    if (s?.state !== 'creating' || s.inflight?.owner.pid !== ownerPid) return false
    patchUpdate(db, id, { inflight: { ...s.inflight, child } }, s.updatedAt)
    return true
  })
export const registerRun = (db: Db, token: string, runId: string, now: string): number | null =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return null
    return Number(db.prepare('INSERT INTO runs(run_id,created_at) VALUES (?,?)').run(runId, now).lastInsertRowid)
  })
export const olderRuns = (db: Db, seq: number): string[] =>
  db
    .prepare('SELECT run_id FROM runs WHERE seq<? ORDER BY seq')
    .all(seq)
    .map((r) => String(r.run_id))
export const forgetRun = (db: Db, runId: string): void => {
  db.prepare('DELETE FROM runs WHERE run_id=?').run(runId)
}
export const cachedUserName = (db: Db, userId: string, now: string): string | null => {
  const r = db.prepare('SELECT * FROM users WHERE id=?').get(userId)
  return r && Date.parse(now) - Date.parse(String(r.fetched_at)) < USER_NAME_TTL_HOURS * 3600000 ? String(r.name) : null
}
export const saveUserName = (db: Db, userId: string, name: string, now: string): void => {
  db.prepare(
    'INSERT INTO users VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,fetched_at=excluded.fetched_at',
  ).run(userId, maskSecrets(name), now)
}

export const writeMetaFenced = (
  db: Db,
  token: string,
  now: string,
  set: Record<string, string>,
  remove: readonly string[] = [],
): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return false
    for (const [key, value] of Object.entries(set)) setMeta(db, key, value)
    for (const key of remove) deleteMeta(db, key)
    return true
  })
export type AdoptedRow = {
  repo: string
  issueNumber: number
  channel: string
  ts: string | null
  labeled: boolean
  title: string
  url: string
  createdAt: string
  triedAt: string | null
}
const decodeAdopted = (r: Row): AdoptedRow => ({
  repo: String(r.repo),
  issueNumber: Number(r.issue_number),
  channel: String(r.channel),
  ts: nullable(r, 'ts'),
  labeled: Boolean(r.labeled),
  title: String(r.title),
  url: String(r.url),
  createdAt: String(r.created_at),
  triedAt: nullable(r, 'tried_at'),
})
export const getAdopted = (db: Db, repo: string, issueNumber: number): AdoptedRow | null => {
  const r = db.prepare('SELECT * FROM adopted WHERE repo=? AND issue_number=?').get(repo, issueNumber)
  return r ? decodeAdopted(r) : null
}
const ADOPTED_ORDER = 'ORDER BY COALESCE(tried_at,created_at),created_at,repo,issue_number'
export const pendingAdopted = (db: Db): AdoptedRow[] =>
  db.prepare(`SELECT * FROM adopted WHERE ts IS NULL ${ADOPTED_ORDER}`).all().map(decodeAdopted)
export const unlabeledAdopted = (db: Db): AdoptedRow[] =>
  db.prepare(`SELECT * FROM adopted WHERE ts IS NOT NULL AND labeled=0 ${ADOPTED_ORDER}`).all().map(decodeAdopted)
export const markAdoptedTried = (db: Db, token: string, repo: string, issueNumber: number, now: string): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return false
    return (
      db.prepare('UPDATE adopted SET tried_at=? WHERE repo=? AND issue_number=?').run(now, repo, issueNumber).changes >
      0
    )
  })
export const insertAdopted = (
  db: Db,
  token: string,
  row: { repo: string; issueNumber: number; channel: string; title: string; url: string },
  now: string,
): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return false
    db.prepare(
      'INSERT OR IGNORE INTO adopted(repo,issue_number,channel,title,url,created_at) VALUES (?,?,?,?,?,?)',
    ).run(row.repo, row.issueNumber, row.channel, maskSecrets(row.title), row.url, now)
    return true
  })
export const recordAdopted = (
  db: Db,
  token: string,
  repo: string,
  issueNumber: number,
  ts: string,
  seed: IssueStatusRow,
  now: string,
): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return false
    if (
      db.prepare('UPDATE adopted SET ts=? WHERE repo=? AND issue_number=? AND ts IS NULL').run(ts, repo, issueNumber)
        .changes
    )
      writeIssueStatus(db, seed, now, false)
    return true
  })
export const markAdoptedLabeled = (db: Db, token: string, repo: string, issueNumber: number, now: string): boolean =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return false
    return (
      db
        .prepare('UPDATE adopted SET labeled=1 WHERE repo=? AND issue_number=? AND ts IS NOT NULL')
        .run(repo, issueNumber).changes > 0
    )
  })
// relink: 前のホームや消えたボットが作ったスレッドとの結び付きを入れ直す。すでに追っている Issue
// （submissions か ts のある adopted に行がある）と、同じ投稿の行があれば何もしない。issue_status2 は入れず、
// 次の poll が最初に見たときに今の状態を記録する（通知しない）
export type LinkResult = 'linked' | 'exists' | 'lease lost'
export const isLinked = (db: Db, defaultRepo: string, repo: string, issueNumber: number): boolean =>
  trackedIssues(db, defaultRepo).has(issueKey(repo, issueNumber)) ||
  Boolean(db.prepare('SELECT 1 FROM adopted WHERE repo=? AND issue_number=?').get(repo, issueNumber))
export const linkSubmission = (
  db: Db,
  token: string,
  defaultRepo: string,
  row: {
    repo: string
    channel: string
    ts: string
    permalink: string
    raw: JsonObject
    reporterId: string | null
    issueUrl: string
    issueNumber: number
  },
  now: string,
): LinkResult =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return 'lease lost'
    if (isLinked(db, defaultRepo, row.repo, row.issueNumber)) return 'exists'
    const r = db
      .prepare(
        `INSERT OR IGNORE INTO submissions(repo,channel,ts,ts_micro,permalink,raw,fields,problems,reporter_id,files,state,rounds,transcript,attempts,issue_url,issue_number,created_at,updated_at) VALUES (?,?,?,?,?,?,NULL,'[]',?,'[]','created',0,'[]',0,?,?,?,?)`,
      )
      .run(
        row.repo,
        row.channel,
        row.ts,
        tsMicro(row.ts),
        row.permalink,
        maskSecrets(JSON.stringify(row.raw)),
        row.reporterId,
        row.issueUrl,
        row.issueNumber,
        now,
        now,
      )
    return r.changes ? 'linked' : 'exists'
  })
export const linkAdopted = (
  db: Db,
  token: string,
  defaultRepo: string,
  row: { repo: string; issueNumber: number; channel: string; ts: string; title: string; url: string },
  now: string,
): LinkResult =>
  inTransaction(db, () => {
    if (!leaseValid(db, token, now)) return 'lease lost'
    if (isLinked(db, defaultRepo, row.repo, row.issueNumber)) return 'exists'
    db.prepare(
      'INSERT INTO adopted(repo,issue_number,channel,ts,labeled,title,url,created_at) VALUES (?,?,?,?,1,?,?,?)',
    ).run(row.repo, row.issueNumber, row.channel, row.ts, maskSecrets(row.title), row.url, now)
    return 'linked'
  })
