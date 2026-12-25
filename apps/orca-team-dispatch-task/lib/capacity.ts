// 遠くのマシンに同時に置ける worker の数。`machines`（振り先選び）と `capacity`（dispatch-panel の画面）が同じ式を読む。
import { get } from './json.ts'
import { SETUP_RESERVE_MEMORY_MB, SETUP_WORKTREE_MEMORY_MB } from './setup-lanes.ts'

import type { Json } from './json.ts'

export type HostLoad = {
  memoryTotalMb: number | null
  memoryFreeMb: number | null
  cpus: number | null
  load: number | null
}
export type Capacity = { auto: number | null; max: number | null; room: number | null }

const MIB = 1024 * 1024
const measured = (json: Json | null, key: string): number | null => {
  const value = get(json, 'result', 'host', key)
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}
const mb = (bytes: number | null): number | null => (bytes === null ? null : Math.floor(bytes / MIB))

// `orca diagnostics memory --environment <id> --json` の host の欄。読めない欄は null
export const hostLoad = (json: Json | null): HostLoad => ({
  memoryTotalMb: mb(measured(json, 'totalMemory')),
  memoryFreeMb: mb(measured(json, 'availableMemory')),
  cpus: measured(json, 'cpuCoreCount'),
  load: measured(json, 'loadAverage1m'),
})

// setup の推奨の並列数（recommendLanes）からディスクを除いたもの。遠くのディスクは端末を作らないと読めない
export const autoMax = (host: HostLoad): number | null =>
  host.memoryTotalMb === null || host.cpus === null
    ? null
    : Math.max(
        1,
        Math.min(Math.floor((host.memoryTotalMb - SETUP_RESERVE_MEMORY_MB) / SETUP_WORKTREE_MEMORY_MB), host.cpus),
      )

// limit は人が決めた最大。無ければ自動の最大。空きメモリが読めなければ数だけで答える
export const capacityOf = (host: HostLoad, workers: number | null, limit: number | null): Capacity => {
  const auto = autoMax(host)
  const max = limit ?? auto
  if (max === null || workers === null) return { auto, max, room: null }
  const byMemory =
    host.memoryFreeMb === null ? Number.POSITIVE_INFINITY : Math.floor(host.memoryFreeMb / SETUP_WORKTREE_MEMORY_MB)
  return { auto, max, room: Math.max(0, Math.min(max - workers, byMemory)) }
}
