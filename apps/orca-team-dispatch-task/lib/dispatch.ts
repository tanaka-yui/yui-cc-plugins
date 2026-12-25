// dispatch の記録（status dir）を読む共通部品。orca-start.ts と orca-recover.ts が同じ問いを使う。
import { readJson } from './fs.ts'
import { asArray, asString, get } from './json.ts'

import { join } from 'node:path'

import type { Json } from './json.ts'

// 手で起こした遠くのタスクの記録。--auto の mail の記録には origin が無い
export const manualMail = (workers: Json | null): boolean =>
  get(workers, 'transport') === 'mail' && get(workers, 'origin') === 'manual'

// ★ **起動が終わらなかった役（最新の試行が ready にならなかった役）。**orca-start と orca-recover は、
//   worker-start が ready を返さなかったとき、返ってきた dispatch を記録して `start_incomplete: true` を付け、
//   Orca が返す端末 ID も記録する（最新の試行を片付ける際に必要）。
//   **役の成果の status（done / error）や古い completion とは別に追う** — それらは前の試行が残したもので、
//   最新の試行が起きたかどうかは言わない（round 2 のレビュー: 完了を負う役の置き換えが失敗したあと、
//   status だけで判定すると、次の回復は古い completion を settled にして終わっていた）。
//   `start_incomplete` を書く前の版の記録は、端末が無く status が `starting` のままであることで読む
export const startIncomplete = (statusDir: string, role: string): boolean => {
  const workers = readJson(join(statusDir, 'workers.json'))
  const field = (name: string): string => asString(get(workers, 'roles', role, name)) ?? ''
  if (field('dispatch') === '') return false
  // 現在の試行自身の worker_done は、起動できたことの確証。前の試行の receipt は効かない
  const task = field('task')
  const receipt = `worker_done|${task}|${field('dispatch')}|`
  if (
    task !== '' &&
    (asArray(readJson(join(statusDir, 'received.json'))) ?? []).some(
      (entry) => typeof entry === 'string' && (entry === `${receipt}succeeded` || entry === `${receipt}failed`),
    )
  )
    return false
  if (get(workers, 'roles', role, 'start_incomplete') === true) return true
  const status = asString(get(readJson(join(statusDir, 'roles', role, 'status.json')), 'status')) ?? ''
  return field('terminal') === '' && status === 'starting'
}
