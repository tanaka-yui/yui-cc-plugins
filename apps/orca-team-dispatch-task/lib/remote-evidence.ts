// 遠くの役を片付けてよいかの根拠。親から見えない作業の削除を守るので、読めないときは停止とも保存済みとも言わない。
import { asString, get } from './json.ts'
import { receiptOk } from './orca.ts'
import { remoteHead, savedOnOrigin } from './remote-branch.ts'

import type { OrcaCall } from './inbox.ts'

export type { OrcaCall }

export const remoteWorker = (
  dispatch: string,
  environment: string,
  orca: OrcaCall,
): 'exited' | 'running' | 'unreadable' => {
  const shown = orca(['orchestration', 'worker-show', '--dispatch', dispatch, '--environment', environment, '--json'])
  const verdict = receiptOk(shown) ? asString(get(shown.json, 'result', 'projection', 'liveness', 'verdict')) : null
  if (verdict === null) return 'unreadable'
  return verdict === 'exited' ? 'exited' : 'running'
}

export const remoteSaved = (w: {
  checkout: string
  head: string
  branch: string
  bases: Array<string | null>
  integration: boolean
  merged: boolean
  acceptedHead: string
}): boolean =>
  w.head
    ? savedOnOrigin(w.checkout, w.head, [w.branch, ...w.bases]) ||
      (w.integration && w.merged && w.head === w.acceptedHead)
    : w.integration && !!w.acceptedHead && !!w.branch && remoteHead(w.checkout, w.branch) === w.acceptedHead
