// global 設定の `remote`（遠くのマシンの定義）の読み書き。project 層の `remote` は読まない。
import { globalConfigFile } from './config.ts'
import { readJson, writeAtomic } from './fs.ts'
import { asArray, asObject, asString } from './json.ts'
import { MAX_RUNNING_PARTS } from './parts.ts'

import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

import type { Json, JsonObject } from './json.ts'

export type MachineRepo = { selector: string; checkout: string; verified: boolean }
export type Machine = {
  environment: string
  name: string
  orcaBin: string
  pluginVersion: string
  agents: string[]
  maxParts: number
  repos: Record<string, MachineRepo>
}
export type RemoteConfig = { enabled: boolean; machines: Machine[] }

const isName = (value: Json): value is string => typeof value === 'string' && value !== ''

const parseMachine = (value: Json, at: string): Machine | { error: string } => {
  const row = asObject(value)
  if (!row) return { error: `${at} はオブジェクトにしてください` }
  const environment = asString(row.environment)
  if (!environment) return { error: `${at}.environment は空でない文字列にしてください` }
  const name = asString(row.name)
  if (!name) return { error: `${at}.name は空でない文字列にしてください` }
  const orcaBin = asString(row.orcaBin)
  if (!orcaBin) return { error: `${at}.orcaBin は空でない文字列にしてください` }
  const pluginVersion = asString(row.pluginVersion)
  if (pluginVersion === null) return { error: `${at}.pluginVersion は文字列にしてください` }
  const agents = asArray(row.agents)
  if (!agents?.every(isName)) return { error: `${at}.agents は空でない文字列の配列にしてください` }
  const maxParts = row.maxParts === undefined ? 1 : row.maxParts
  if (typeof maxParts !== 'number' || !Number.isInteger(maxParts) || maxParts < 1 || maxParts > MAX_RUNNING_PARTS)
    return { error: `${at}.maxParts は 1〜${MAX_RUNNING_PARTS} の整数にしてください` }
  const entries = asObject(row.repos)
  if (!entries) return { error: `${at}.repos はオブジェクトにしてください` }
  const repos: [string, MachineRepo][] = []
  for (const [repo, entry] of Object.entries(entries)) {
    const label = `${at}.repos[${JSON.stringify(repo)}]`
    const record = asObject(entry)
    if (!record) return { error: `${label} はオブジェクトにしてください` }
    const selector = asString(record.selector)
    if (!selector?.startsWith('id:')) return { error: `${label}.selector は id: で始まる値にしてください` }
    const checkout = asString(record.checkout)
    if (!checkout) return { error: `${label}.checkout は空でない文字列にしてください` }
    const verified = record.verified
    if (typeof verified !== 'boolean') return { error: `${label}.verified は true か false にしてください` }
    repos.push([repo, { selector, checkout, verified }])
  }
  return { environment, name, orcaBin, pluginVersion, agents, maxParts, repos: Object.fromEntries(repos) }
}

// 1 台でも壊れていれば全体を断る。壊れた行だけ落とすと、振り先が黙って減る
export const parseRemote = (value: Json | undefined): RemoteConfig | { error: string } => {
  if (value === undefined) return { enabled: false, machines: [] }
  const remote = asObject(value)
  if (!remote) return { error: 'remote はオブジェクトにしてください' }
  const enabled = remote.enabled
  if (typeof enabled !== 'boolean') return { error: 'remote.enabled は true か false にしてください' }
  const rows = asArray(remote.machines)
  if (!rows) return { error: 'remote.machines は配列にしてください' }
  const machines: Machine[] = []
  for (const [index, row] of rows.entries()) {
    const machine = parseMachine(row, `remote.machines[${index}]`)
    if ('error' in machine) return machine
    if (machines.some((other) => other.environment === machine.environment))
      return { error: `remote.machines の environment が重複しています: ${JSON.stringify(machine.environment)}` }
    machines.push(machine)
  }
  return { enabled, machines }
}

// 無いファイルは空の設定。在るのに読めないファイルは、空と扱うと上書きで中身が消えるので分ける。
// config で包むのは、利用者の設定にある `error` キーと失敗を取り違えないため
const readGlobal = (): { config: JsonObject } | { error: string } => {
  const file = globalConfigFile()
  if (!existsSync(file)) return { config: {} }
  const config = asObject(readJson(file))
  return config ? { config } : { error: `${file} を JSON のオブジェクトとして読めません` }
}

export const readRemote = (): RemoteConfig | { error: string } => {
  const global = readGlobal()
  return 'error' in global ? global : parseRemote(global.config.remote)
}

export const writeRemote = (remote: RemoteConfig): string => {
  const global = readGlobal()
  if ('error' in global) return global.error
  const file = globalConfigFile()
  const failed = `${file} に書けません`
  try {
    mkdirSync(dirname(file), { recursive: true })
  } catch {
    return failed
  }
  return writeAtomic(file, `${JSON.stringify({ ...global.config, remote }, null, 2)}\n`) ? '' : failed
}

// 人が決めた、マシンごとの worker の最大。無い・読めない値は「自動」。
// ★ `remote.machines[]` の中に置かない。知らない欄を落とす古い版の save が、黙って消す
const LIMITS_KEY = 'machine_max_workers'
export const MAX_WORKERS_LIMIT = 99
export const validWorkerLimit = (value: Json | undefined): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_WORKERS_LIMIT

export const readWorkerLimit = (environment: string): number | null => {
  const global = readGlobal()
  if ('error' in global) return null
  const value = asObject(global.config[LIMITS_KEY])?.[environment]
  return validWorkerLimit(value) ? value : null
}

// null は「自動」に戻す。空になったらキーごと消す
export const writeWorkerLimit = (environment: string, limit: number | null): string => {
  const global = readGlobal()
  if ('error' in global) return global.error
  const { [LIMITS_KEY]: stored, ...rest } = global.config
  const limits = Object.fromEntries(Object.entries(asObject(stored) ?? {}).filter(([key]) => key !== environment))
  if (limit !== null) limits[environment] = limit
  const next = Object.keys(limits).length ? { ...rest, [LIMITS_KEY]: limits } : rest
  const file = globalConfigFile()
  return writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`) ? '' : `${file} に書けません`
}

export const machineRepo = (machine: Machine, repo: string): MachineRepo | null =>
  Object.entries(machine.repos).find(([key]) => key.toLowerCase() === repo.toLowerCase())?.[1] ?? null
