// Orca が読み込み時に変換する worker のエントリ。ビルド工程はない。
import { CONFIG_EDIT, REMOTE, readDispatch, runDispatch, STATE, writeDispatch } from './dispatch-cli.ts'

import type { OrcaWorkerApi } from 'orca/worker'
import type { Answer, Capacity, MachineList, RepoChoice, Settings } from './protocol.ts'

const saveSettings = (args: string[]) => writeDispatch(CONFIG_EDIT, ['--layer', 'global', ...args])

// 割り当て・外すは 1 つずつ順に走らせる。確認の間にパネルを閉じて開き直すと画面のボタンは押せるようになるので、
// ここで並べないと、外したマシンを遅れて終わった割り当てが書き戻す
let machineQueue: Promise<void> = Promise.resolve()
const inTurn = <T>(work: () => Promise<Answer<T>>): Promise<Answer<T>> => {
  const result = machineQueue.then(work)
  machineQueue = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('machines.list', () => readDispatch<MachineList>(STATE, ['capacity']))
  orca.panels.handle('machines.read', ({ environment }) =>
    readDispatch<Capacity>(STATE, ['capacity', '--environment', environment]),
  )
  orca.panels.handle('machines.limit', ({ environment, max }) =>
    writeDispatch(REMOTE, ['limit', '--environment', environment, '--max-workers', String(max ?? 'auto')]),
  )
  orca.panels.handle('machines.repos', ({ environment }) =>
    readDispatch<RepoChoice[]>(REMOTE, ['repos', '--environment', environment]),
  )
  orca.panels.handle('machines.assign', async ({ environment, repo, checkout }): Promise<Answer<string[]>> => {
    const args = ['assign', '--environment', environment, '--repo', repo, '--checkout', checkout]
    const result = await inTurn(() => runDispatch(REMOTE, args))
    if (!result.ok) return result
    return { ok: true, value: result.value.split('\n').filter((line) => line.startsWith('注意:')) }
  })
  orca.panels.handle('machines.remove', ({ environment, repo }) =>
    inTurn(() =>
      writeDispatch(REMOTE, ['remove', '--environment', environment, ...(repo === null ? [] : ['--repo', repo])]),
    ),
  )
  orca.panels.handle('machines.enable', () => inTurn(() => writeDispatch(REMOTE, ['enable'])))
  orca.panels.handle('settings.read', () => readDispatch<Settings>(STATE, ['settings']))
  orca.panels.handle('settings.toggle', ({ key, on }) => saveSettings(['--set', `${key}=${on ? 'on' : 'off'}`]))
  orca.panels.handle('settings.role', ({ role, tuple, serviceTier }) => {
    if (tuple === null) return saveSettings(['--unset', `roles.${role}`])
    const speed = `roles.${role}.service_tier`
    return saveSettings([
      ...Object.entries(tuple).flatMap(([field, value]) => ['--set', `roles.${role}.${field}=${value}`]),
      ...(serviceTier === null ? ['--unset', speed] : ['--set', `${speed}=${serviceTier}`]),
    ])
  })
}
