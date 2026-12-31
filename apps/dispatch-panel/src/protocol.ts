// パネルと worker の約束。値の形は orca-team-dispatch-task の `orca-state.ts capacity` / `settings` と
// `orca-remote.ts repos` / `disk` の JSON と同じ。

/** registered は設定にあること。リモートへの dispatch がオフの間は、登録済みでも dispatch は false */
export type Machine = { environment: string; name: string; registered: boolean; dispatch: boolean; repos: string[] }
/** Orca がこの端末自身に付ける id */
export const LOCAL = 'local'
/** local はこの端末の名前（読めなければ null）。dispatch の振り先ではないので machines には入らない */
export type MachineList = { enabled: boolean; local: string | null; machines: Machine[] }
export type Capacity = {
  reachable: boolean
  workers: number | null
  limit: number | null
  memoryTotalMb: number | null
  memoryFreeMb: number | null
  cpus: number | null
  load: number | null
  auto: number | null
  max: number | null
  room: number | null
}
/** 相手のホームディレクトリがあるディスク */
export type Disk = { diskFreeMb: number; diskTotalMb: number }
/** ambiguous は、相手のマシンに同じリポジトリの checkout が 2 つ以上あること */
export type RepoChoice = { repo: string; checkout: string; assigned: boolean; ambiguous: boolean }
export type Tuple = { agent: string; model: string; effort: string }
export type RoleSetting = {
  role: string
  agent: string | null
  model: string | null
  effort: string | null
  /** Codex の Sol だけが持つ速度。ほかの model では null */
  serviceTier: string | null
  stored: boolean
}
export type Settings = {
  reviewMode: boolean
  phaseB: boolean
  roles: RoleSetting[]
  choices: { agents: string[]; models: Record<string, string[]>; efforts: Record<string, string[]> }
}
export type ToggleKey = 'review_mode' | 'phase_b'
// 失敗の文をそのまま見せるので、例外ではなく値で返す
export type Answer<T> = { ok: true; value: T } | { ok: false; message: string }
/** 測るたびに相手のマシンで端末が開くので、間隔を空ける */
export const DISK_INTERVAL_MS = 60 * 60_000
/** at は測り始めた時刻（ミリ秒） */
export type DiskReading = { at: number; answer: Answer<Disk> }

declare module 'orca' {
  interface PluginRequests {
    'machines.list': { output: Answer<MachineList> }
    'machines.read': { input: { environment: string }; output: Answer<Capacity> }
    /** 相手のマシンで端末を開いて測る。1 時間以内の結果があればそれを返す。force なら測り直す */
    'machines.disk': { input: { environment: string; force: boolean }; output: DiskReading }
    /** max が null なら「自動」に戻す */
    'machines.limit': { input: { environment: string; max: number | null }; output: Answer<null> }
    /** このマシンと相手の両方にあるリポジトリと、すでに任せているもの */
    'machines.repos': { input: { environment: string }; output: Answer<RepoChoice[]> }
    /** 相手のマシンで端末を開いて確かめてから登録する。答えは注意の文 */
    'machines.assign': { input: { environment: string; repo: string; checkout: string }; output: Answer<string[]> }
    /** repo が null なら、マシンごと外す */
    'machines.remove': { input: { environment: string; repo: string | null }; output: Answer<null> }
    'machines.enable': { output: Answer<null> }
    'settings.read': { output: Answer<Settings> }
    'settings.toggle': { input: { key: ToggleKey; on: boolean }; output: Answer<null> }
    /** tuple が null なら保存した値を消し、既定に戻す。serviceTier が null なら保存した速度を消す */
    'settings.role': {
      input: { role: string; tuple: Tuple | null; serviceTier: string | null }
      output: Answer<null>
    }
  }
}
