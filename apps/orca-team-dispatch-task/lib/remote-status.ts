// orca-state.ts machines の欄の決め方と 1 行の形。Orca も git もここからは呼ばない。
import { asArray, asObject, asString, get } from './json.ts'
import { machineRepo } from './remote-config.ts'

import type { Json, JsonObject } from './json.ts'
import type { Machine } from './remote-config.ts'

// 遠くのマシンの 1 回の読み取りを打ち切る時間。振り先の問いはこの出力を待つ
export const REMOTE_READ_TIMEOUT_MS = 10_000

export type RepoState = 'ready' | 'unverified' | 'missing'
export type TupleColumns = { light: string; configured: string; speed: string }
export type MachineStatus = TupleColumns & {
  environment: string
  reachable: boolean
  repo: RepoState
  workers: number | null
  freeMemoryMb: number | null
  maxWorkers: number | null
  room: number | null
  name: string
}

export const repoState = (machine: Machine, repo: string | null): RepoState => {
  const entry = repo ? machineRepo(machine, repo) : null
  if (!entry) return 'missing'
  return entry.verified ? 'ready' : 'unverified'
}

// `orca agent list --environment <id> --json` の、終わっていない agent の数。
// 途中で切れた一覧は少なく数えるので、切れていないと分かるときだけ数える
export const activeWorkers = (json: Json | null): number | null => {
  const agents = asArray(get(json, 'result', 'agents'))
  if (!agents || get(json, 'result', 'truncated') !== false) return null
  return agents.filter((agent) => get(agent, 'state') !== 'done').length
}

// resolved は config-resolve.ts の出力。解決できなければ null
export const tupleColumns = (resolved: JsonObject | null, agents: string[]): TupleColumns => {
  if (!resolved) return { light: '-', configured: '-', speed: '-' }
  const lacking = (tuples: Json[]): string => {
    const missing = [...new Set(tuples.map((tuple) => asString(get(tuple, 'agent')) ?? ''))].filter(
      (agent) => !agents.includes(agent),
    )
    return missing.length ? `missing:${missing.join(',')}` : 'ok'
  }
  const light = asObject(resolved.light)
  const roles = Object.entries(asObject(resolved.roles) ?? {})
  const named: [string, Json][] = light ? [['light', light], ...roles] : roles
  const speed = named.filter(([, tuple]) => asString(get(tuple, 'service_tier'))).map(([name]) => name)
  return {
    light: light ? lacking([light]) : '-',
    configured: lacking(roles.map(([, tuple]) => tuple)),
    speed: speed.join(',') || '-',
  }
}

// name は空白を含むので最後に置く
export const machineLine = (status: MachineStatus): string =>
  [
    `machine=${status.environment}`,
    `reachable=${status.reachable ? 'yes' : 'no'}`,
    `repo=${status.repo}`,
    `workers=${status.workers ?? '-'}`,
    `free_memory_mb=${status.freeMemoryMb ?? '-'}`,
    `max_workers=${status.maxWorkers ?? '-'}`,
    `room=${status.room ?? '-'}`,
    `light=${status.light}`,
    `configured=${status.configured}`,
    `speed=${status.speed}`,
    `name=${status.name}`,
  ].join(' ')
