import { log } from './cli.ts'
import { roleNames } from './config.ts'
import { readJson, writeAtomic } from './fs.ts'
import { asArray, asObject, asString, get } from './json.ts'
import {
  failureDetail,
  orcaBin,
  receiptArray,
  receiptOk,
  runOrca,
  workerEnded,
  workerState,
  workerStateClass,
  workerTerminal,
} from './orca.ts'
import { toHost, toLocal } from './orca-path.ts'
import { nowSeconds, run } from './sys.ts'
import { weightOf } from './weight.ts'

import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import type { OrcaCall } from './inbox.ts'
import type { Json, JsonObject } from './json.ts'

export const PARTS_FILE = 'parts.json'
export const SPLIT_FILE = 'split.json'
export const SEEN_FILE = 'parts-seen.json'
export const MAX_RUNNING_PARTS = 4
export const DIVISION_FILE = 'division.md'
export const APPROVAL_FILE = 'division.json'
export const validSlug = /^[a-z0-9][a-z0-9-]{0,29}$/

export type PartsRecord = { run_id: string; parent_handle: string }
export type PartState = {
  slug: string
  dir: string
  role: string
  branch: string
  state: 'not_started' | 'running' | 'planned' | 'succeeded' | 'failed' | 'stopping' | 'stopped' | 'unreadable'
  merged: boolean
  notUsed: string
  open: string[]
}
export type Creation = { stamp: string; answer: string }
type ListedWorktree = { role: string; stamp: string; id: string; identity: string; path: string; worker: boolean }
type PartWorktrees = { listed: ListedWorktree[]; unknown: { role: string; stamp: string }[] }

const NAME = 'parts'
const string = (value: Json | undefined): string => asString(value) ?? ''
const read = (dir: string, file: string): Json | null => readJson(join(dir, file))
const write = (dir: string, file: string, value: Json): boolean => writeAtomic(join(dir, file), JSON.stringify(value))
const workersOf = (dir: string): Json | null => read(dir, 'workers.json')
const integrationRole = (workers: Json | null): string => string(get(workers, 'integration_role'))
const roleOf = (workers: Json | null, role: string): Json | undefined => get(workers, 'roles', role)
const stopFile = (dir: string, role: string): string => join(dir, 'roles', role, 'stopped.json')

export type Approval = { atOnce: number; slugs: string[] }
export const approval = (taskDir: string): Approval | null => {
  const record = read(taskDir, APPROVAL_FILE)
  const atOnce = get(record, 'at_once')
  const parts = asArray(get(record, 'parts'))
  if (
    typeof get(record, 'approved_at') !== 'number' ||
    typeof atOnce !== 'number' ||
    !Number.isInteger(atOnce) ||
    atOnce < 1 ||
    atOnce > MAX_RUNNING_PARTS ||
    !parts?.length
  )
    return null
  const slugs = [...parts.map(string), ...Object.keys(asObject(get(record, 'added')) ?? {})]
  if (slugs.some((slug) => !validSlug.test(slug))) return null
  return { atOnce, slugs: [...new Set(slugs)] }
}

export const splitOf = (taskDir: string): 'on' | 'off' | '' => {
  if (get(workersOf(taskDir), 'split') === 'on') return 'on'
  if (!weightOf(taskDir)) return ''
  if (existsSync(join(taskDir, PARTS_FILE)) || partDirs(taskDir).length > 0) return 'on'
  const answer = get(read(taskDir, SPLIT_FILE), 'split')
  return answer === 'on' || answer === 'off' ? answer : ''
}

export const isSplit = (taskDir: string): boolean => splitOf(taskDir) === 'on'

export const planDivides = (plan: string): boolean => {
  let fence = ''
  for (const rawLine of plan.split('\n')) {
    const line = rawLine.trimEnd()
    if (!fence && line === '## Parts') return true
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    const marker = match?.[1]
    if (!marker) continue
    const tail = match?.[2] ?? ''
    if (fence) {
      if (marker.startsWith(fence) && tail === '') fence = ''
    } else if (marker[0] === '~' || !tail.includes('`')) {
      fence = marker
    }
  }
  return false
}

export const taskDivides = (taskDir: string): boolean => {
  try {
    return planDivides(readFileSync(join(taskDir, 'plan.md'), 'utf8'))
  } catch {
    return false
  }
}
export const partOf = (statusDir: string): string => string(get(workersOf(statusDir), 'part_of'))

export const readParts = (taskDir: string): PartsRecord | null => {
  const record = read(taskDir, PARTS_FILE)
  const run_id = string(get(record, 'run_id'))
  const parent_handle = string(get(record, 'parent_handle'))
  return run_id && parent_handle ? { run_id, parent_handle } : null
}

export const partDirs = (taskDir: string): string[] => {
  const root = join(taskDir, '.dispatch')
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, entry.name))
    .filter((dir) => existsSync(join(dir, 'workers.json')))
    .sort()
}

export const stopState = (statusDir: string, role: string): '' | 'stopping' | 'stopped' => {
  const file = stopFile(statusDir, role)
  if (!existsSync(file)) return ''
  return !partOf(statusDir) || typeof get(readJson(file), 'confirmed_at') === 'number' ? 'stopped' : 'stopping'
}

export const partState = (partDir: string): PartState => {
  const workers = workersOf(partDir)
  const integrationName = integrationRole(workers)
  const roles = asObject(get(workers, 'roles'))
  const integration = read(partDir, 'integration-result.json')
  const state: PartState = {
    slug: basename(partDir),
    dir: partDir,
    role: integrationName,
    branch: string(get(roles, integrationName, 'branch')),
    state: 'unreadable',
    merged: get(integration, 'merged') === true,
    notUsed: string(get(integration, 'not_used')),
    open: [],
  }
  const file = join(partDir, 'received.json')
  const receipts = existsSync(file) ? asArray(readJson(file)) : []
  if (
    !roles ||
    !integrationName ||
    !asObject(roles[integrationName]) ||
    !string(get(read(partDir, 'run.json'), 'run_id')) ||
    !receipts
  )
    return state
  const outcomes = new Map<string, 'succeeded' | 'failed'>()
  for (const receipt of receipts) {
    const fields = string(receipt).split('|')
    const [kind, task, dispatch, outcome] = fields
    const key = `${task}|${dispatch}`
    if (
      fields.length !== 4 ||
      kind !== 'worker_done' ||
      !task ||
      !dispatch ||
      (outcome !== 'succeeded' && outcome !== 'failed') ||
      outcomes.has(key)
    )
      return state
    outcomes.set(key, outcome)
  }
  let designState: PartState['state'] = 'not_started'
  for (const [role, data] of Object.entries(roles)) {
    const task = string(get(data, 'task'))
    const dispatch = string(get(data, 'dispatch'))
    const outcome = outcomes.get(`${task}|${dispatch}`)
    const stop = stopState(partDir, role)
    if ((task || dispatch) && !outcome && stop !== 'stopped') state.open.push(role)
    const roleState = outcome || stop || (dispatch ? 'running' : 'not_started')
    if (role === 'design') designState = roleState
    if (role === integrationName) state.state = roleState
  }
  if (integrationName === 'exec' && state.state === 'not_started')
    state.state = designState === 'succeeded' ? 'planned' : designState
  return state
}

export const inProgress = (part: PartState): boolean =>
  part.open.length > 0 || (!part.notUsed && (part.state === 'planned' || part.state === 'not_started'))

export type PartConfig = { review_mode: string; phase_b: string; setup: string; roles: JsonObject }

export const partConfig = (taskDir: string): PartConfig | null => {
  const config = get(workersOf(taskDir), 'part_config')
  const review_mode = string(get(config, 'review_mode'))
  const phase_b = string(get(config, 'phase_b'))
  const setup = string(get(config, 'setup'))
  const roles = asObject(get(config, 'roles'))
  if (!roles || roleNames(review_mode, phase_b).some((role) => !string(get(roles, role, 'agent')))) return null
  return { review_mode, phase_b, setup, roles }
}

const startLock = (taskDir: string): string => join(taskDir, 'parts.lock')

export const holdStart = (taskDir: string): string => {
  const lock = startLock(taskDir)
  const temporary = `${lock}.${randomUUID()}.tmp`
  let wrote = false
  try {
    writeFileSync(temporary, `${process.pid}\n`, { flag: 'wx' })
    wrote = true
    linkSync(temporary, lock)
    return ''
  } catch {
    let owner = ''
    try {
      owner = readFileSync(lock, 'utf8').trim()
    } catch {
      return `cannot take ${lock}; check whether the status directory is writable`
    }
    const pid = Number(owner)
    const occupied = `${lock} (pid ${pid}): another start command is still running; delete the lock only if that process is not orca-start.ts`
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0)
        return occupied
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EPERM') return occupied
      }
    }
    return `${lock} (pid ${owner || 'unknown'}): delete it and run this again`
  } finally {
    if (wrote) rmSync(temporary, { force: true })
  }
}

export const releaseStart = (taskDir: string): void => {
  const lock = startLock(taskDir)
  try {
    if (readFileSync(lock, 'utf8').trim() === String(process.pid)) rmSync(lock, { force: true })
  } catch {
    log(NAME, `cannot release ${lock}`)
  }
}

export const coordinatorTerminal = (taskDir: string): string => {
  const workers = workersOf(taskDir)
  return string(get(roleOf(workers, integrationRole(workers)), 'terminal'))
}

export const coordinatorHandle = (taskDir: string): { handle: string } | { error: string } => {
  const handle = process.env.ORCA_TERMINAL_HANDLE
  if (!handle)
    return {
      error: 'ORCA_TERMINAL_HANDLE is not set; put your own terminal handle in the command, as split-guide.md says',
    }
  const current = coordinatorTerminal(taskDir)
  if (current && current !== handle)
    return { error: `this terminal is ${handle}, not ${current}, which coordinates the parts of ${basename(taskDir)}` }
  return { handle }
}

export const coordinatorMail = (taskDir: string): string[] => {
  if (!isSplit(taskDir)) return []
  const workers = workersOf(taskDir)
  const dispatch = string(get(roleOf(workers, integrationRole(workers)), 'dispatch'))
  const parts = readParts(taskDir)
  return [...(dispatch ? [`dispatch:${dispatch}`] : []), ...(parts ? [`run:${parts.run_id}`] : [])]
}

export const holdParts = (taskDir: string, handle: string, orca: OrcaCall = runOrca): PartsRecord | null => {
  const fail = (reason: string): null => {
    log(NAME, reason)
    return null
  }
  let parts = readParts(taskDir)
  if (parts?.parent_handle === handle) return parts
  if (parts) {
    const adopted = orca(['orchestration', 'run-use', '--id', parts.run_id, '--from', handle, '--json'])
    if (!receiptOk(adopted)) return fail(`could not take over ${parts.run_id} (${failureDetail(adopted)})`)
    for (const dir of partDirs(taskDir)) {
      const record = asObject(read(dir, 'run.json'))
      if (!record || !string(record.run_id)) continue
      if (!write(dir, 'run.json', { ...record, parent_handle: handle }))
        return fail(`could not update ${join(dir, 'run.json')}`)
    }
  } else {
    if (existsSync(join(taskDir, PARTS_FILE))) return fail(`could not read ${join(taskDir, PARTS_FILE)}`)
    const objective = `parts of ${basename(taskDir)}`
    const current = orca(['orchestration', 'run-current', '--from', handle, '--json'])
    if (!receiptOk(current)) return fail(`could not read the current Run (${failureDetail(current)})`)
    let run_id = ''
    if (get(current.json, 'result', 'run', 'objective') === objective)
      run_id = string(get(current.json, 'result', 'run', 'id'))
    else {
      const created = orca(['orchestration', 'run-create', `--objective=${objective}`, '--from', handle, '--json'])
      if (!receiptOk(created)) return fail(`could not create the parts Run (${failureDetail(created)})`)
      run_id = string(get(created.json, 'result', 'run', 'id'))
    }
    if (!run_id) return fail('could not determine the parts Run id')
    parts = { run_id, parent_handle: handle }
  }
  const record = { ...parts, parent_handle: handle }
  return write(taskDir, PARTS_FILE, record) ? record : fail(`could not write ${join(taskDir, PARTS_FILE)}`)
}

export const adoptStart = (
  partDir: string,
  role: string,
  orca: OrcaCall = runOrca,
): 'adopted' | 'none' | 'unreadable' => {
  const workers = asObject(workersOf(partDir))
  const roles = asObject(get(workers, 'roles'))
  const data = asObject(get(roles, role))
  const task = string(data?.task)
  if (!workers || !roles || !data || !task) return 'unreadable'
  if (string(data.dispatch)) return 'adopted'

  const shown = orca(['orchestration', 'dispatch-show', '--task', task, '--json'])
  if (!receiptOk(shown)) return 'unreadable'
  const record = get(shown.json, 'result', 'dispatch')
  const update = (fields: JsonObject): boolean =>
    write(partDir, 'workers.json', {
      ...workers,
      roles: { ...roles, [role]: { ...data, ...fields } },
    })
  if (record === null) return update({ task: '' }) ? 'none' : 'unreadable'
  const dispatch = string(get(record, 'id'))
  if (!dispatch) return 'unreadable'
  const runId = string(get(read(partDir, 'run.json'), 'run_id'))
  const dispatchRun = string(get(record, 'run_id')) || string(get(record, 'runId'))
  if (!runId || dispatchRun !== runId) {
    log(
      NAME,
      `dispatch ${dispatch} is not in Run ${runId}; stop it with: ${orcaBin()} orchestration worker-stop --dispatch ${dispatch} --json`,
    )
    return 'unreadable'
  }
  const worker = orca(['orchestration', 'worker-show', '--dispatch', dispatch, '--json'])
  if (!receiptOk(worker)) return 'unreadable'
  const terminal = workerTerminal(worker.json)
  const state = workerStateClass(workerState(worker.json))
  return update({
    dispatch,
    terminal,
    worktree_terminals: terminal ? [terminal] : null,
    ...(state === 'live' || state === 'settled' ? {} : { start_incomplete: true }),
  })
    ? 'adopted'
    : 'unreadable'
}

export const confirmStop = (
  partDir: string,
  role: string,
  orca: OrcaCall = runOrca,
): 'confirmed' | 'open' | 'unreadable' => {
  if (stopState(partDir, role) === 'stopped') return 'confirmed'
  const dispatch = string(get(roleOf(workersOf(partDir), role), 'dispatch'))
  if (!dispatch) return 'unreadable'
  const shown = orca(['orchestration', 'worker-show', '--dispatch', dispatch, '--json'])
  if (!receiptOk(shown)) return 'unreadable'
  if (!workerEnded(shown.json)) return 'open'
  const file = stopFile(partDir, role)
  const record = asObject(readJson(file))
  return record && writeAtomic(file, JSON.stringify({ ...record, confirmed_at: nowSeconds() }))
    ? 'confirmed'
    : 'unreadable'
}

export const listWorktrees = (taskDir: string, orca: OrcaCall = runOrca): Json[] | null => {
  const repo = string(get(read(taskDir, 'run.json'), 'repo_root'))
  const host = repo ? toHost(repo) : null
  if (!host) return null
  const result = orca(['worktree', 'list', '--repo', `path:${host}`, '--limit', '1000', '--json'])
  if (get(result.json, 'result', 'truncated') === true) return null
  return (
    receiptArray(result, 'worktrees')?.filter(
      (row) => string(get(row, 'instanceId')) && string(get(row, 'identity', 'key')),
    ) ?? null
  )
}

export const partWorktrees = (partDir: string, rows: Json[]): PartWorktrees => {
  const workers = asObject(workersOf(partDir))
  const roles = asObject(get(workers, 'roles'))
  const result: PartWorktrees = { listed: [], unknown: [] }
  if (!workers || !roles) return result
  let changed = false
  for (const [role, value] of Object.entries(roles)) {
    const data = asObject(value)
    const creates = asArray(data?.creates)
    if (!data || !creates) continue
    for (const entry of creates) {
      const creation = asObject(entry)
      const stamp = string(creation?.stamp)
      if (!creation || !stamp) continue
      const answer = string(creation.answer)
      const row = rows.find((candidate) =>
        answer && answer !== 'refused' ? get(candidate, 'instanceId') === answer : get(candidate, 'comment') === stamp,
      )
      if (!row) {
        if (!answer) result.unknown.push({ role, stamp })
        continue
      }
      const instance = string(get(row, 'instanceId'))
      const identity = string(get(row, 'identity', 'key'))
      const reportedPath = string(get(row, 'path'))
      const path = reportedPath ? (toLocal(reportedPath) ?? reportedPath) : ''
      const id = string(get(row, 'id'))
      if (!instance || !identity || !path || !id) {
        if (!answer) result.unknown.push({ role, stamp })
        continue
      }
      if (instance !== answer) {
        changed = true
        creation.answer = instance
      }
      result.listed.push({
        role,
        stamp,
        id,
        identity,
        path,
        worker: Boolean(string(data.dispatch) && get(data, 'worktree_id') === id),
      })
    }
  }
  if (changed && !write(partDir, 'workers.json', workers)) {
    log(NAME, `could not record worktree identities in ${partDir}`)
    // 印だけで見つけた worktree には、記録できるまで手を付けない。
    for (const item of result.listed) result.unknown.push({ role: item.role, stamp: item.stamp })
    result.listed = []
  }
  return result
}

export const onBranch = (worktreePath: string, branch: string): boolean => {
  const result = run('git', ['-C', worktreePath, 'symbolic-ref', 'HEAD'])
  return result.rc === 0 && result.stdout.trim() === `refs/heads/${branch}`
}
