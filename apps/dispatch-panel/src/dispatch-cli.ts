// インストール済みの orca-team-dispatch-task を探し、そのコマンドを Orca 同梱の Node で走らせる。
// 計算と検証はすべて向こうに置き、ここには持たない。
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { Answer } from './protocol.ts'

const PLUGIN_ID = 'orca-team-dispatch-task@yui-cc-plugins'
// orca-remote.ts の disk が入った版
const MIN_VERSION = '3.41.0'
const UPDATE = `claude plugin marketplace update yui-cc-plugins && claude plugin update ${PLUGIN_ID}`
// 割り当ての確認は、相手の端末を約 30 秒まで待つ。途中で切ると、その端末が開いたまま残る
const TIMEOUT_MS = 110_000

export const STATE = 'bin/orca-state.ts'
export const REMOTE = 'bin/orca-remote.ts'
export const CONFIG_EDIT = 'skills/orca-team-dispatch-task/scripts/config-edit.ts'

type Installed = { plugins?: Record<string, { scope?: string; installPath?: string; version?: string }[]> }

const older = (version: string, floor: string): boolean => {
  const parts = version.split('.').map(Number)
  for (const [index, want] of floor.split('.').map(Number).entries()) {
    const have = parts[index] ?? 0
    if (have !== want) return !(have > want)
  }
  return false
}

// ~/.claude/plugins の user スコープの版を使う（Orca のアカウントごとの home からも同じ場所を指す）
const findPlugin = async (): Promise<Answer<string>> => {
  const file = join(homedir(), '.claude/plugins/installed_plugins.json')
  let installed: Installed = {}
  try {
    installed = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    // 無い・壊れているときは、入っていないのと同じ案内をする
  }
  const entry = installed.plugins?.[PLUGIN_ID]?.find(({ scope }) => scope === 'user')
  if (!entry?.installPath) return { ok: false, message: 'orca-team-dispatch-task プラグインが入っていません' }
  const version = entry.version ?? '0'
  if (older(version, MIN_VERSION))
    return {
      ok: false,
      message: `orca-team-dispatch-task が ${version} です。${MIN_VERSION} 以上に更新してください: ${UPDATE}`,
    }
  return { ok: true, value: entry.installPath }
}

// worker を動かすのは Orca の版によって Electron か、同梱の Bun（orca-runtime）。Bun の方はスクリプトを渡しても
// Orca CLI のコマンド名と読むので、どちらでも同じアプリの Electron を使う。アプリの外（テスト）では今の Node を使う
const nodePath = (): string => {
  const app = /^.+?\.app(?=\/)/.exec(process.execPath)?.[0]
  return app ? join(app, 'Contents/MacOS/Orca') : process.execPath
}

// コマンドは理由を stderr の最初の行に書く。使用法と [warn] は見せない
const reason = (stderr: string, fallback: string): string =>
  stderr
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '' && !line.startsWith('[warn]')) ?? fallback

export const runDispatch = async (script: string, args: string[]): Promise<Answer<string>> => {
  const plugin = await findPlugin()
  if (!plugin.ok) return plugin
  return new Promise((resolve) => {
    execFile(
      nodePath(),
      [join(plugin.value, script), ...args],
      // この変数が無いと、Electron は Node ではなくアプリとして起動する
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, cwd: homedir(), timeout: TIMEOUT_MS },
      (error, stdout, stderr) =>
        resolve(error ? { ok: false, message: reason(stderr, error.message) } : { ok: true, value: stdout }),
    )
  })
}

export const readDispatch = async <T>(script: string, args: string[]): Promise<Answer<T>> => {
  const result = await runDispatch(script, args)
  if (!result.ok) return result
  try {
    const value: T = JSON.parse(result.value)
    return { ok: true, value }
  } catch {
    return { ok: false, message: `orca-team-dispatch-task の答えを読めません（${args[0]}）` }
  }
}

export const writeDispatch = async (script: string, args: string[]): Promise<Answer<null>> => {
  const result = await runDispatch(script, args)
  return result.ok ? { ok: true, value: null } : result
}
