import { ROUTES } from './auto-learn.ts'
import { AUTO_FILES, autoDir } from './auto-paths.ts'
import { readJson, writeAtomic } from './fs.ts'
import { asObject, type Json } from './json.ts'
import { sleepSeconds } from './sys.ts'

import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

import type { Route } from './auto-learn.ts'

export const AUTO_LOCK_WAIT_MS = 120_000
export const AUTO_LOCK_TTL_MS = 160_000

export type Priority = 'critical' | 'high' | 'middle' | 'low'
export type Phase =
  | 'judging'
  | 'queued'
  | 'dispatching'
  | 'running'
  | 'finishing'
  | 'review'
  | 'done'
  | 'failed'
  | 'stopped'
  | 'eng'
  // 仕様待ち。Backlog に戻して人の答えを待っている（拾い直しは Ready にされたとき）
  | 'spec'
export type PrRef = { repo: string; number: number; url: string }
export type EstimateStop = 'slack' | 'auto' | 'label'
export type IssueState = {
  key: string
  repo: string
  number: number
  title: string
  generation: number
  phase: Phase
  priority: Priority
  category: string
  readyAt: string
  targets: string[]
  limitMinutes: number
  relayMinutes: number
  reason: string
  slug: string
  statusDir: string
  branch: string
  branches: Record<string, string>
  prevBranches: Record<string, string>
  prevTargets: string[]
  host: string | null
  hostUnreachableSince: string | null
  coordinator: string | null
  worktrees: number
  startedAt: string | null
  stalledNotified: boolean
  // 見積もり時間を数える起点。null は startedAt。Slack で「続けて」と答えると今の時刻にする
  estimateFrom: string | null
  // 起点から書いた見積もり超えの知らせ（over-estimate）の数
  estimateNotices: number
  // 最後に使った Slack の答え（転記の印の channel:ts）。同じ返信を二度使わない
  estimateAnswer: string | null
  // 見積もりで止めた理由（Slack の「止めて」・返事が無いまま 3 倍・人が Failed にした）。止めていなければ null
  estimateStop: EstimateStop | null
  startFailures: number
  startAttempt: { at: string; pid: number; host: string } | null
  prs: PrRef[]
  decisions: string[]
  reviewPoints: string[]
  finishingSince: string | null
  cleanupPending: boolean
  returnedFromEng: boolean
  // この世代を Backlog から拾った（auto-ready）。人が Ready にしたら false。true の世代は、その拾う元の autoMerge が無効なら AI が merge しない
  autoReady: boolean
  // この世代は slack-issue-intake の spec talk が Ready_Eng から Ready にした（拾うときにコメントの印を読む）。
  // true の世代は、その拾う元の autoMerge が無効なら AI が merge せず、学びに eng-returned を書かない
  intakeReturned: boolean
  // この世代は仕様待ち（spec）から Ready に戻された。古い状態は false
  specReturned: boolean
  // 対象ごとの向き先ブランチ。null は既定のブランチ。判定でキューに入るときに決まる
  bases: Record<string, string | null>
  // この世代で向き先を尋ねた（needs-base）。同じ世代では二度尋ねない
  baseAsked: boolean
  // 前の世代が実際に使った向き先。向き先が変わったリポジトリは前の世代の枝から続けない
  prevBases: Record<string, string | null>
  endedAt: string | null
  checkedAt: string | null
  prevBranch: string | null
  prevPrs: PrRef[]
  pendingLabel: {
    event: string
    from: string
    to: string
    close: boolean
    body: string
    commented: boolean
    labeled: boolean
    then: Phase
  } | null
  failReason: string | null
  // この世代の失敗が環境によるもの（worker の起動の失敗・結果の報告の envFailure・つながらないマシン）。新しい世代で false
  failEnv: boolean
  // この世代の判定（AI の向き・CLI が向きを変えた理由・頼った規則）と、履歴に書いたか。判定の前と新しい世代は null
  learn: { aiRoute: Route; forced: string; ruleIds: string[]; recorded: boolean } | null
  updatedAt: string
}
// added: tick が Project に足した直後の組。次に読んだときは Status を人の変更として読まず、ラベルに揃える
export type ProjectPair = { status: string; label: string; added?: boolean }
export type AutoState = {
  version: 1
  judgingSince: string | null
  issues: Record<string, IssueState>
  projectSync: Record<string, ProjectPair>
  // 拾う元ごとに auto-ready を有効にした時刻。これより前に作られた Backlog の Issue は拾わない
  autoReadySince?: Record<string, string>
  // 遠くのマシンごとの空きディスクの最後の測定。測れなかったときも diskFreeMb: null で時刻を残し、間隔まで測り直さない
  hostDisk?: Record<string, { diskFreeMb: number | null; measuredAt: string }>
  // Project（owner/番号）ごとの、Status に無いステータスの選択肢。同期が読めたときに書き直し、status が出す
  projectMissing?: Record<string, string[]>
}
export const limitOf = (issue: Pick<IssueState, 'limitMinutes' | 'relayMinutes'>): number =>
  issue.limitMinutes + issue.relayMinutes
export const readState = (name: string): AutoState => {
  const file = join(autoDir(name), AUTO_FILES.state)
  if (!existsSync(file)) return { version: 1, judgingSince: null, issues: {}, projectSync: {} }
  const value = asObject(readJson(file))
  const issues = asObject(value?.issues)
  if (
    !value ||
    value.version !== 1 ||
    !issues ||
    (value.judgingSince !== null && typeof value.judgingSince !== 'string')
  )
    throw new Error('状態ファイルが壊れています')
  for (const [key, entry] of Object.entries(issues)) {
    const issue = asObject(entry)
    if (
      !issue ||
      issue.key !== key ||
      ![
        'judging',
        'queued',
        'dispatching',
        'running',
        'finishing',
        'review',
        'done',
        'failed',
        'stopped',
        'eng',
        'spec',
      ].includes(String(issue.phase)) ||
      typeof issue.generation !== 'number' ||
      !Array.isArray(issue.targets) ||
      !Array.isArray(issue.prs)
    )
      throw new Error(`状態ファイルが壊れています: ${key}`)
    for (const field of ['branches', 'prevBranches']) {
      if (issue[field] === undefined) issue[field] = {}
      else {
        const branches = asObject(issue[field])
        if (!branches || Object.values(branches).some((v) => typeof v !== 'string'))
          throw new Error(`状態ファイルが壊れています: ${key}`)
      }
    }
    if (issue.relayMinutes === undefined) issue.relayMinutes = 0
    else if (typeof issue.relayMinutes !== 'number' || !Number.isInteger(issue.relayMinutes) || issue.relayMinutes < 0)
      throw new Error(`状態ファイルが壊れています: ${key}`)
    if (issue.reviewPoints === undefined) issue.reviewPoints = []
    else if (!Array.isArray(issue.reviewPoints) || issue.reviewPoints.some((v) => typeof v !== 'string'))
      throw new Error(`状態ファイルが壊れています: ${key}`)
    if (issue.prevTargets === undefined) issue.prevTargets = []
    else if (!Array.isArray(issue.prevTargets) || issue.prevTargets.some((v) => typeof v !== 'string'))
      throw new Error(`状態ファイルが壊れています: ${key}`)
    if (issue.autoReady === undefined) issue.autoReady = false
    else if (typeof issue.autoReady !== 'boolean') throw new Error(`状態ファイルが壊れています: ${key}`)
    if (issue.intakeReturned === undefined) issue.intakeReturned = false
    else if (typeof issue.intakeReturned !== 'boolean') throw new Error(`状態ファイルが壊れています: ${key}`)
    if (issue.specReturned === undefined) issue.specReturned = false
    else if (typeof issue.specReturned !== 'boolean') throw new Error(`状態ファイルが壊れています: ${key}`)
    for (const field of ['bases', 'prevBases']) {
      if (issue[field] === undefined) issue[field] = {}
      else {
        const bases = asObject(issue[field])
        if (!bases || Object.values(bases).some((v) => v !== null && typeof v !== 'string'))
          throw new Error(`状態ファイルが壊れています: ${key}`)
      }
    }
    if (issue.baseAsked === undefined) issue.baseAsked = false
    else if (typeof issue.baseAsked !== 'boolean') throw new Error(`状態ファイルが壊れています: ${key}`)
    for (const field of ['estimateFrom', 'estimateAnswer']) {
      if (issue[field] === undefined) issue[field] = null
      else if (issue[field] !== null && typeof issue[field] !== 'string')
        throw new Error(`状態ファイルが壊れています: ${key}`)
    }
    if (issue.estimateNotices === undefined) issue.estimateNotices = 0
    else if (
      typeof issue.estimateNotices !== 'number' ||
      !Number.isInteger(issue.estimateNotices) ||
      issue.estimateNotices < 0
    )
      throw new Error(`状態ファイルが壊れています: ${key}`)
    if (issue.estimateStop === undefined) issue.estimateStop = null
    else if (issue.estimateStop !== null && !['slack', 'auto', 'label'].includes(String(issue.estimateStop)))
      throw new Error(`状態ファイルが壊れています: ${key}`)
    if (issue.failEnv === undefined) issue.failEnv = false
    else if (typeof issue.failEnv !== 'boolean') throw new Error(`状態ファイルが壊れています: ${key}`)
    if (issue.learn === undefined) issue.learn = null
    else if (issue.learn !== null) {
      const learn = asObject(issue.learn)
      if (
        !learn ||
        !ROUTES.some((route) => route === learn.aiRoute) ||
        typeof learn.forced !== 'string' ||
        !Array.isArray(learn.ruleIds) ||
        learn.ruleIds.some((v) => typeof v !== 'string') ||
        typeof learn.recorded !== 'boolean'
      )
        throw new Error(`状態ファイルが壊れています: ${key}`)
    }
    for (const field of ['host', 'hostUnreachableSince']) {
      if (issue[field] === undefined) issue[field] = null
      else if (issue[field] !== null && typeof issue[field] !== 'string')
        throw new Error(`状態ファイルが壊れています: ${key}`)
    }
  }
  if (value.autoReadySince !== undefined) {
    const since = asObject(value.autoReadySince)
    if (!since || Object.values(since).some((v) => typeof v !== 'string')) throw new Error('状態ファイルが壊れています')
  }
  if (value.hostDisk !== undefined) {
    const disks = asObject(value.hostDisk)
    if (
      !disks ||
      Object.values(disks).some((entry) => {
        const disk = asObject(entry)
        const free = disk?.diskFreeMb
        return (
          !disk ||
          (free !== null && (typeof free !== 'number' || !Number.isInteger(free) || free < 0)) ||
          typeof disk.measuredAt !== 'string' ||
          Number.isNaN(Date.parse(disk.measuredAt))
        )
      })
    )
      throw new Error('状態ファイルが壊れています')
  }
  if (value.projectSync === undefined) value.projectSync = {}
  const projectSync = asObject(value.projectSync)
  if (
    !projectSync ||
    Object.values(projectSync).some((entry) => {
      const pair = asObject(entry)
      return (
        !pair ||
        typeof pair.status !== 'string' ||
        typeof pair.label !== 'string' ||
        (pair.added !== undefined && pair.added !== true)
      )
    })
  )
    throw new Error('状態ファイルが壊れています')
  return value as AutoState
}
export const writeState = (name: string, state: AutoState): void => {
  mkdirSync(autoDir(name), { recursive: true })
  if (!writeAtomic(join(autoDir(name), AUTO_FILES.state), JSON.stringify(state)))
    throw new Error('状態ファイルを書けません')
}
const owners = new Map<string, string>()
const stale = (lock: Json): boolean => {
  const data = asObject(lock)
  if (
    !data ||
    typeof data.host !== 'string' ||
    typeof data.pid !== 'number' ||
    !Number.isInteger(data.pid) ||
    data.pid < 1 ||
    typeof data.token !== 'string' ||
    typeof data.expiresAt !== 'string'
  )
    return false
  if (data.host !== hostname()) return Date.parse(data.expiresAt) < Date.now()
  try {
    process.kill(data.pid, 0)
    return false
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH'
  }
}
export const takeLock = (name: string, ttlMs: number): boolean => {
  const dir = autoDir(name)
  mkdirSync(dir, { recursive: true })
  const lock = join(dir, AUTO_FILES.lock)
  const mutex = `${lock}.reclaim`
  const warn = () =>
    console.log(
      `lock.json.reclaim が残っています。tick と judge が動いていないことを確かめてから消してください: ${mutex}`,
    )
  if (existsSync(mutex)) {
    warn()
    return false
  }
  const token = randomUUID()
  const temporary = `${lock}.${token}.tmp`
  writeFileSync(
    temporary,
    JSON.stringify({
      pid: process.pid,
      host: hostname(),
      token,
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    }),
    { flag: 'wx' },
  )
  const acquire = (): boolean => {
    try {
      linkSync(temporary, lock)
      owners.set(name, token)
      return true
    } catch {
      return false
    }
  }
  try {
    if (acquire()) return true
    const old = readJson(lock)
    if (!stale(old)) return false
    const pause = Number(process.env.ORCA_AUTO_LOCK_TEST_PAUSE_MS || 0)
    if (pause > 0) sleepSeconds(pause / 1000)
    try {
      mkdirSync(mutex)
    } catch {
      if (existsSync(mutex)) warn()
      return false
    }
    try {
      const current = readJson(lock)
      if (asObject(current)?.token !== asObject(old)?.token || !stale(current)) return false
      const retired = `${lock}.stale-${randomUUID()}`
      renameSync(lock, retired)
      const taken = acquire()
      rmSync(retired, { force: true })
      return taken
    } finally {
      rmdirSync(mutex)
    }
  } finally {
    rmSync(temporary, { force: true })
  }
}
export const releaseLock = (name: string): void => {
  const file = join(autoDir(name), AUTO_FILES.lock)
  if (owners.has(name) && asObject(readJson(file))?.token === owners.get(name)) rmSync(file, { force: true })
  owners.delete(name)
}
export const takeLockWait = (name: string, ttlMs: number, waitMs: number): boolean => {
  const end = Date.now() + waitMs
  for (;;) {
    if (takeLock(name, ttlMs)) return true
    if (Date.now() >= end) return false
    sleepSeconds(Math.min(1000, end - Date.now()) / 1000)
  }
}
