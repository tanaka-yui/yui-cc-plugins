// パネルの状態と、worker への頼みごと。描画は panel.tsx。
import { atom, plugin, read, set, update } from 'orca'

import { DISK_INTERVAL_MS, LOCAL } from './protocol.ts'

import type {
  Answer,
  Capacity,
  DiskReading,
  Machine,
  RepoChoice,
  RoleSetting,
  Settings,
  ToggleKey,
  Tuple,
} from './protocol.ts'

export const REFRESH_INTERVAL_MS = 5 * 60 * 1000

export type Reading = Answer<Capacity>
export type Draft = Tuple & { custom: boolean }

// パネルは隠れると閉じるので、開き直したときに前の値をすぐ出せるよう残す
export const enabled = atom('enabled', true, { persist: 'plugin' })
export const machines = atom<Machine[] | null>('machines', null, { persist: 'plugin' })
/** パネルを開いている端末自身。値の読み方はリモートと同じ */
export const thisMachine = atom<Machine | null>('thisMachine', null, { persist: 'plugin' })
export const readings = atom<Record<string, Reading>>('readings', {}, { persist: 'plugin' })
export const disks = atom<Record<string, DiskReading>>('disks', {}, { persist: 'plugin' })
export const readAt = atom<number | null>('readAt', null, { persist: 'plugin' })
export const refreshing = atom(false)
export const machinesProblem = atom<string | null>(null)

export const settings = atom<Settings | null>(null)
export const settingsProblem = atom<string | null>(null)
export const saving = atom(false)
export const drafts = atom<Record<string, Draft>>({})
export const limitDraft = atom<{ environment: string; text: string } | null>(null)

/** 任せるリポジトリを選んでいるマシン。choices が null の間は読み込み中 */
export type Assignment = { environment: string; choices: RepoChoice[] | null; selected: string[] }
export const assignment = atom<Assignment | null>(null)
/** 割り当て・外すの途中の文。確認に時間がかかるので、設定の保存（saving）は止めない */
export const assigning = atom<string | null>(null)
export const assignNotes = atom<string[]>([])
// 一覧の読み取りの失敗（machinesProblem）と分ける。5 分ごとの更新で、読む前に消さない
export const assignProblem = atom<string | null>(null)
// 相手の端末を待つ頼みごと。マシンごとに最長 110 秒で、先に走っているものを待つこともある
const TERMINAL_TIMEOUT = { timeoutMs: 120_000 }
/** 「外す」の確認を出しているマシン */
export const removing = atom<string | null>(null)

const message = (error: { message?: string }): string => error.message ?? '読み取りに失敗しました'
// worker が止まった・時間切れのときは request 自体が reject する。画面では同じ失敗として扱う
const settle = <T>(answer: Promise<Answer<T>>): Promise<Answer<T>> =>
  answer.catch((error: { message?: string }) => ({ ok: false, message: message(error) }))

const readDisk = async (environment: string, force: boolean): Promise<void> => {
  const last = read(disks)[environment]
  // worker は使われないと止まって間隔を忘れるので、残してある時刻でも見る。この端末は端末を開かないので毎回読む
  if (!force && environment !== LOCAL && last && Date.now() - last.at < DISK_INTERVAL_MS) return
  const reading = await plugin.request('machines.disk', { environment, force }, TERMINAL_TIMEOUT).catch(
    (error: { message?: string }): DiskReading => ({
      at: Date.now(),
      answer: { ok: false, message: message(error) },
    }),
  )
  // 待つ間に一覧から消えたマシンの値は残さない
  if ([read(thisMachine), ...(read(machines) ?? [])].some((row) => row?.environment === environment))
    update(disks, (rows) => ({ ...rows, [environment]: reading }))
}

const readMachine = async (environment: string, force = false): Promise<void> => {
  const reading = await settle(plugin.request('machines.read', { environment }, { timeoutMs: 60_000 }))
  update(readings, (rows) => ({ ...rows, [environment]: reading }))
  // 端末を開くので遅い。待つと、更新ボタンとほかの行が止まる
  if (reading.ok && reading.value.reachable) void readDisk(environment, force)
}

// 保存より前に始めた読み取りが後から届いても、新しい表示を上書きしない
let latestSettingsRead = 0
export const loadSettings = async (): Promise<void> => {
  latestSettingsRead += 1
  const mine = latestSettingsRead
  const answer = await settle(plugin.request('settings.read'))
  if (mine !== latestSettingsRead) return
  if (answer.ok) set(settings, answer.value)
  set(settingsProblem, answer.ok ? null : answer.message)
}

// 割り当て・外すより前に始めた読み取りが後から届いても、新しい一覧を上書きしない
let latestListRead = 0
const loadList = async (): Promise<Machine[]> => {
  latestListRead += 1
  const mine = latestListRead
  const answer = await settle(plugin.request('machines.list'))
  if (mine !== latestListRead) return []
  set(machinesProblem, answer.ok ? null : answer.message)
  if (!answer.ok) return []
  const { local, machines: remotes } = answer.value
  const self: Machine | null =
    local === null ? null : { environment: LOCAL, name: local, registered: false, dispatch: false, repos: [] }
  set(enabled, answer.value.enabled)
  set(thisMachine, self)
  set(machines, remotes)
  const rows = self ? [self, ...remotes] : remotes
  // 外したマシンの古い値を残さない
  const listed = <T>(old: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(old).filter(([id]) => rows.some((row) => row.environment === id)))
  update(readings, listed)
  update(disks, listed)
  return rows
}

const loadMachines = async (force: boolean): Promise<void> => {
  const rows = await loadList()
  if (rows.length === 0) return
  await Promise.all(rows.map((row) => readMachine(row.environment, force)))
  set(readAt, Date.now())
}

/** force は人が更新を押したとき。ディスクも、間隔を待たずに測り直す */
export const refresh = async (force = false): Promise<void> => {
  if (read(refreshing)) return
  set(refreshing, true)
  try {
    await Promise.all([loadMachines(force), loadSettings()])
  } finally {
    set(refreshing, false)
  }
}

export const saveLimit = async (environment: string, max: number | null): Promise<void> => {
  set(saving, true)
  const answer = await settle(plugin.request('machines.limit', { environment, max }))
  set(machinesProblem, answer.ok ? null : answer.message)
  // 読み直しは遠くのマシンを待つので、その間ほかの保存を止めない
  set(saving, false)
  if (!answer.ok) return
  set(limitDraft, null)
  await readMachine(environment)
}

let latestOpen = 0
export const openAssignment = async (environment: string): Promise<void> => {
  latestOpen += 1
  const mine = latestOpen
  set(removing, null)
  set(assignNotes, [])
  set(assignProblem, null)
  set(assignment, { environment, choices: null, selected: [] })
  const answer = await settle(plugin.request('machines.repos', { environment }, { timeoutMs: 60_000 }))
  // 待つ間に閉じたか、開き直した
  if (mine !== latestOpen || read(assignment) === null) return
  if (!answer.ok) {
    set(assignment, null)
    set(assignProblem, answer.message)
    return
  }
  const selected = answer.value.filter(({ assigned }) => assigned).map(({ repo }) => repo)
  set(assignment, { environment, choices: answer.value, selected })
}

export const pickRepo = (repo: string, on: boolean): void =>
  update(
    assignment,
    (open) =>
      open && { ...open, selected: on ? [...open.selected, repo] : open.selected.filter((other) => other !== repo) },
  )

// 先に足し、全部できてから外す。途中で失敗しても、任せているリポジトリが減らない
const applyAssignment = async ({ environment, choices, selected }: Assignment): Promise<string | null> => {
  const added = (choices ?? []).filter(({ repo, assigned }) => !assigned && selected.includes(repo))
  const dropped = (choices ?? []).filter(({ repo, assigned }) => assigned && !selected.includes(repo))
  for (const [index, { repo, checkout }] of added.entries()) {
    set(assigning, `${repo} を確かめています（${index + 1} / ${added.length}）`)
    const answer = await settle(plugin.request('machines.assign', { environment, repo, checkout }, TERMINAL_TIMEOUT))
    if (!answer.ok) return answer.message
    update(assignNotes, (notes) => [...new Set([...notes, ...answer.value])])
  }
  for (const { repo } of dropped) {
    const answer = await settle(plugin.request('machines.remove', { environment, repo }, TERMINAL_TIMEOUT))
    if (!answer.ok) return answer.message
  }
  if (read(enabled)) return null
  const answer = await settle(plugin.request('machines.enable', undefined, TERMINAL_TIMEOUT))
  return answer.ok ? null : answer.message
}

// 失敗しても、そこまでの登録は残っているので一覧は読み直す
const change = async (label: string, work: () => Promise<string | null>): Promise<void> => {
  if (read(assigning) !== null) return
  set(assigning, label)
  set(assignNotes, [])
  set(assignProblem, null)
  try {
    set(assignProblem, await work())
    await loadList()
  } finally {
    set(assigning, null)
  }
}

export const saveAssignment = (open: Assignment): Promise<void> =>
  change('割り当てています', async () => {
    const problem = await applyAssignment(open)
    set(assignment, null)
    return problem
  })

export const removeMachine = (environment: string): Promise<void> =>
  change('外しています', async () => {
    const answer = await settle(plugin.request('machines.remove', { environment, repo: null }, TERMINAL_TIMEOUT))
    set(removing, null)
    if (!answer.ok) return answer.message
    // 人が決めた最大も消えるので、数え直す
    void readMachine(environment)
    return null
  })

// 成功したら保存後の値を読み直す。失敗したら画面の値は変えず、理由を出す
const save = async (request: Promise<Answer<null>>): Promise<boolean> => {
  set(saving, true)
  const answer = await settle(request)
  if (answer.ok) await loadSettings()
  else set(settingsProblem, answer.message)
  set(saving, false)
  return answer.ok
}

export const saveToggle = (key: ToggleKey, on: boolean): Promise<boolean> =>
  save(plugin.request('settings.toggle', { key, on }))

// 速度は agent と model に付くものなので、どちらかを変えたら引き継がない
export const saveRole = async (setting: RoleSetting, tuple: Tuple | null): Promise<void> => {
  const { role } = setting
  const same = tuple?.agent === setting.agent && tuple?.model === setting.model
  const serviceTier = same ? setting.serviceTier : null
  if (await save(plugin.request('settings.role', { role, tuple, serviceTier })))
    update(drafts, ({ [role]: _saved, ...rest }) => rest)
}

export const draftOf = (setting: RoleSetting, all: Record<string, Draft>): Draft =>
  all[setting.role] ?? {
    agent: setting.agent ?? '',
    model: setting.model ?? '',
    effort: setting.effort ?? '',
    custom: false,
  }

export const editRole = (setting: RoleSetting, change: Partial<Draft>): void =>
  update(drafts, (all) => ({ ...all, [setting.role]: { ...draftOf(setting, all), ...change } }))
