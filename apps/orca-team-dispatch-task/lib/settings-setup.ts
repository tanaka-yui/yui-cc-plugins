// make setup（普段の設定）。worker のモデル・取りかかり方などの既定・--auto の判定役のモデル・worktree を作る場所・
// 遠くのマシンを対話で設定し直す。--auto の 12 段は make auto-setup（lib/auto-setup.ts）。
//
// ★ global 層は config-edit.ts を 1 回だけ呼んで書く（検証・原子的な書き込み・未知キーの保持をそのまま使う）。
// ★ 判定役は tick と同じロックの中で config.json を読み直し、judge だけを置き換える。auto-setup の途中（setup.json）は触らない
//   （auto-setup の保存の段は始めに読んだ config.json と比べて止まるので、壊れはしないがやり直しになる）。
// ★ 作業場所は Orca の project setup の worktreeBasePath。Orca が worktree を作るので、プラグインは場所を持たない。
import { parseAutoConfig, readAutoConfig } from './auto-config.ts'
import { AUTO_FILES, autoDir } from './auto-paths.ts'
import { AUTO_LOCK_TTL_MS, AUTO_LOCK_WAIT_MS, releaseLock, takeLockWait } from './auto-state.ts'
import {
  ALL_ROLES,
  DEFAULT_SOL_TIER,
  DEFAULT_TUPLES,
  EFFORT_CHOICES,
  globalConfigFile,
  isSol,
  knownAgent,
  MODEL_CHOICES,
  modelAgent,
  normalizeEffort,
  projectConfigFile,
  SOL_TIERS,
  solTier,
  TOGGLE_KEYS,
  TOGGLES,
  type Toggle,
  validAgent,
  validEffort,
  validModel,
  validShellValue,
  validToggle,
} from './config.ts'
import { readJson, writeAtomic } from './fs.ts'
import { asObject, asString, get, type JsonObject } from './json.ts'
import { receiptArray, receiptOk, runOrca } from './orca.ts'
import { MAX_RUNNING_PARTS } from './parts.ts'
import { readRemote } from './remote-config.ts'
import { brokenRemote, candidates, saveMachine, updateRemote, validMaxParts } from './remote-setup.ts'
import { pluginRoot } from './setup-automation.ts'
import { SETUP_DRAFT_FILE } from './setup-draft.ts'
import { type HostChoice, listHostChoices, originRepo } from './setup-host.ts'
import { envCount, runNode } from './sys.ts'

import { existsSync, mkdirSync, statfsSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import type { Prompter } from './setup-prompt.ts'

const CONFIG_EDIT_SCRIPT = 'skills/orca-team-dispatch-task/scripts/config-edit.ts'
const MIB = 1024 * 1024
const TOGGLE_HELP: { [key in Toggle]: string } = {
  review_mode: 'レビュー役を付けるか',
  phase_b: '計画役と実装役に分けるか',
  integration: '成果の取り込み方（merge か PR）',
  setup: 'worktree を作ったあとリポジトリの setup hook を走らせるか',
  design_mode: '取りかかり方（direct / plan / brainstorm）',
  ask_via: 'brainstorm の質問をどこで尋ねるか（worker の端末か親か）',
  cleanup: 'PR のタスクの後片付けの時機',
  close_on_merge: '--issue で merge した issue を閉じるか（off なら Testing のまま人の動作確認を待つ）',
  light_mode: '重さ light を 1 回で終えるか（once）、続けて頼むか（rounds）',
  remote_integration: '--machine のタスクの取り込み方（PR か、push したブランチを直接 merge か）',
}

const noInput = Symbol('noInput')
export const runSettings = (name: string, prompter: Prompter, out: (text: string) => void): number => {
  const say = (text: string): void => out(`${text}\n`)
  const ask = (question: string, fallback: string | undefined, valid: (value: string) => string | null): string => {
    for (;;) {
      const answer = prompter.ask(question, fallback)
      if (answer === null) throw noInput
      const problem = answer === '' ? '値を入力してください' : valid(answer)
      if (problem === null) return answer
      say(problem)
    }
  }
  const confirm = (question: string): boolean => {
    const answer = prompter.confirm(question)
    if (answer === null) throw noInput
    return answer
  }
  let failed = false

  const workerAndToggles = (): void => {
    const current = asObject(readJson(globalConfigFile())) ?? {}
    const sets: string[] = []
    const unsets: string[] = []
    say('[1/5] worker のモデル（Enter で今の値のまま）')
    for (const role of ALL_ROLES) {
      const stored = asObject(get(current, 'roles', role)) ?? {}
      const def = DEFAULT_TUPLES[role]
      const storedAgent = asString(stored.agent)
      const effectiveAgent = storedAgent ?? def.agent
      const agent = ask(`${role} の agent（claude / codex）`, effectiveAgent, (v) =>
        validAgent(v) ? null : '空白や記号（\' " ` $ \\ !）を含まない値を入力してください',
      )
      if (!knownAgent(agent)) say(`  ${agent} は知らない agent です。Orca が受け付けるかは起動のときに分かります`)
      // 既定の model / effort は、agent が既定の agent と同じときだけ使う（lib/config.ts の DEFAULT_TUPLES）
      const effective = (field: 'model' | 'effort'): string | undefined =>
        asString(stored[field]) ?? (agent === def.agent ? def[field] : undefined)
      const fallback = (field: 'model' | 'effort'): string | undefined =>
        agent === effectiveAgent
          ? effective(field)
          : agent === def.agent
            ? def[field]
            : field === 'model'
              ? MODEL_CHOICES[agent]?.[0]
              : EFFORT_CHOICES[agent]?.[0]
      const models = MODEL_CHOICES[agent]
      const model = ask(`${role} の model${models ? `（例: ${models.join(' / ')}）` : ''}`, fallback('model'), (v) => {
        if (!validModel(v)) return '空白や記号を含まない値を入力してください'
        const owner = modelAgent(v)
        return owner && knownAgent(agent) && owner !== agent ? `${v} は ${owner} の model です` : null
      })
      const efforts = EFFORT_CHOICES[agent]
      const effort = normalizeEffort(
        ask(`${role} の effort${efforts ? `（${efforts.join(' / ')}）` : ''}`, fallback('effort'), (v) =>
          knownAgent(agent)
            ? validEffort(normalizeEffort(v), agent)
              ? null
              : `${agent} の effort ではありません`
            : validShellValue(v)
              ? null
              : '空白や記号を含まない値を入力してください',
        ),
      )
      if (agent !== effectiveAgent) sets.push(`roles.${role}.agent=${agent}`)
      if (model !== effective('model')) sets.push(`roles.${role}.model=${model}`)
      if (effort !== effective('effort')) sets.push(`roles.${role}.effort=${effort}`)
      if (isSol(agent, model)) {
        const previous = solTier(asString(stored.service_tier) ?? '') ?? DEFAULT_SOL_TIER
        const tier = ask(`${role} の速度（${SOL_TIERS.join(' / ')}）`, previous, (v) =>
          solTier(v) ? null : `${SOL_TIERS.join(' / ')} のどちらかを入力してください`,
        ).toLowerCase()
        if (tier !== previous) sets.push(`roles.${role}.service_tier=${tier}`)
      } else if (stored.service_tier !== undefined && (agent !== effectiveAgent || model !== effective('model'))) {
        unsets.push(`roles.${role}.service_tier`)
      }
    }
    say('[2/5] 取りかかり方などの既定（手動の dispatch の既定。--auto の review_mode / phase_b は make roles の値）')
    for (const key of TOGGLE_KEYS) {
      const spec = TOGGLES[key]
      const now = asString(current[key]) ?? spec.fallback
      const value = ask(`${key}: ${TOGGLE_HELP[key]}（${spec.values.join(' / ')}）`, now, (v) =>
        validToggle(key, v) ? null : `${spec.values.join(' / ')} のどれかを入力してください`,
      )
      if (value !== now) sets.push(`${key}=${value}`)
    }
    if (!sets.length && !unsets.length) {
      say('worker のモデルと既定は変わる所がありません')
      return
    }
    for (const set of sets) say(`  ${set}`)
    for (const key of unsets) say(`  ${key} を解除`)
    if (!confirm(`${globalConfigFile()} に書きますか`)) {
      say('書きませんでした')
      return
    }
    const result = runNode(join(pluginRoot(), CONFIG_EDIT_SCRIPT), [
      '--layer',
      'global',
      ...sets.flatMap((set) => ['--set', set]),
      ...unsets.flatMap((key) => ['--unset', key]),
    ])
    if (result.rc !== 0) {
      say(`書けませんでした: ${(result.stderr || result.stdout).trim()}`)
      failed = true
      return
    }
    say('書きました')
    for (const repo of Object.values(readAutoConfig(name)?.repos ?? {}))
      if (existsSync(projectConfigFile(repo.checkout)))
        say(`  ${projectConfigFile(repo.checkout)} があり、そのリポジトリではこちらの値が global より勝ちます`)
  }

  const judge = (): void => {
    say(`[3/5] --auto の判定役のモデル（${name}）`)
    const file = join(autoDir(name), AUTO_FILES.config)
    const config = readAutoConfig(name)
    if (!config) {
      say(`  ${file} がありません。--auto を使うなら make auto-setup ${name} を先に実行してください`)
      return
    }
    if (existsSync(join(autoDir(name), SETUP_DRAFT_FILE))) {
      say(`  make auto-setup ${name} が途中です。この段は飛ばします（先に auto-setup を最後まで実行してください）`)
      return
    }
    const model = ask('判定役の model（claude で起こします）', config.judge.model, (v) => {
      if (!validModel(v)) return '空白や記号を含まない値を入力してください'
      const owner = modelAgent(v)
      return owner && owner !== 'claude' ? `${v} は ${owner} の model です` : null
    })
    const effort = normalizeEffort(
      ask(`判定役の effort（${EFFORT_CHOICES.claude?.join(' / ')}）`, config.judge.effort, (v) =>
        validEffort(normalizeEffort(v), 'claude') ? null : 'claude の effort ではありません',
      ),
    )
    if (model === config.judge.model && effort === config.judge.effort) {
      say('  変わる所はありません')
      return
    }
    while (!takeLockWait(name, AUTO_LOCK_TTL_MS, envCount('ORCA_AUTO_LOCK_WAIT_MS', AUTO_LOCK_WAIT_MS))) {
      if (!confirm('tick が動いています。もう一度待ちますか')) {
        say('  書きませんでした')
        failed = true
        return
      }
    }
    try {
      const raw = asObject(readJson(file))
      const next: JsonObject | null = raw ? { ...raw, judge: { ...(asObject(raw.judge) ?? {}), model, effort } } : null
      if (!next || !parseAutoConfig(next, name) || !writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`)) {
        say(`  ${file} を書けませんでした`)
        failed = true
        return
      }
      say('  書きました')
    } finally {
      releaseLock(name)
    }
  }

  type Setup = { id: string; name: string; path: string; base: string | null }
  const readSetups = (): Setup[] | null => {
    const rows = receiptArray(runOrca(['project', 'setups', '--json']), 'setups')
    if (!rows) return null
    const setups: Setup[] = []
    for (const row of rows) {
      const o = asObject(row)
      const id = asString(o?.id)
      const path = asString(o?.path)
      if (!o || !id || !path || o.hostId !== 'local' || o.kind !== 'git') continue
      setups.push({ id, path, name: asString(o.displayName) ?? path, base: asString(o.worktreeBasePath) })
    }
    return setups
  }
  const workspace = (): void => {
    say('[4/5] worker の worktree を作る場所（Orca のリポジトリごとの設定）')
    let setups = readSetups()
    if (!setups) {
      say('  Orca からリポジトリの一覧を読めません。Orca が動いているか確かめてください')
      failed = true
      return
    }
    if (!setups.length) {
      say('  Orca に登録されたこのマシンのリポジトリがありません')
      return
    }
    for (;;) {
      for (const [index, s] of setups.entries())
        say(`  ${index + 1}. ${s.name}  ${s.path}  作業場所: ${s.base ?? 'Orca の既定'}`)
      const answer = prompter.ask('変えるリポジトリの番号（終わるなら Enter）', '')
      if (answer === null) throw noInput
      if (answer === '') return
      const target = setups[Number(answer) - 1]
      if (!/^[1-9]\d*$/.test(answer) || !target) {
        say('一覧の番号を入力してください')
        continue
      }
      const path = ask('worktree を作るディレクトリ（絶対パス）', target.base ?? undefined, (v) =>
        isAbsolute(v) && validShellValue(v) ? null : '空白や記号を含まない絶対パスを入力してください',
      )
      if (!existsSync(path)) {
        if (!confirm(`${path} はありません。作りますか`)) continue
        mkdirSync(path, { recursive: true })
      }
      if (!statSync(path).isDirectory()) {
        say(`${path} はディレクトリではありません`)
        continue
      }
      const fs = statfsSync(path)
      const same = existsSync(target.path) ? statSync(path).dev === statSync(target.path).dev : null
      say(
        `  空き ${Math.floor((fs.bavail * fs.bsize) / MIB)} MB${same === null ? '' : same ? '（checkout と同じディスク）' : '（checkout とは別のディスク）'}`,
      )
      if (!confirm(`${target.name} の worktree を ${path} に作るようにしますか`)) continue
      const updated = runOrca(['project', 'setup-update', '--setup', target.id, '--worktree-base-path', path, '--json'])
      setups = readSetups() ?? setups
      if (!receiptOk(updated) || setups.find((s) => s.id === target.id)?.base !== path) {
        say(`  Orca が作業場所を変えませんでした: ${(updated.stderr || updated.stdout).trim()}`)
        failed = true
        continue
      }
      say('  変えました。次に作る worktree から効きます（今ある worktree は動きません）')
    }
  }

  const pick = <T>(question: string, rows: T[]): T | null => {
    for (;;) {
      const answer = prompter.ask(question, '')
      if (answer === null) throw noInput
      if (answer === '') return null
      const row = /^[1-9]\d*$/.test(answer) ? rows[Number(answer) - 1] : undefined
      if (row !== undefined) return row
      say('一覧の番号を入力してください')
    }
  }

  // このマシンの Orca に登録されたリポジトリのうち、origin が owner/repo のもの。鍵は --machine の起動と同じく origin
  const localRepos = (): { repo: string; path: string }[] | null => {
    const setups = readSetups()
    if (!setups) return null
    const repos = new Map<string, { repo: string; path: string }>()
    for (const { path } of setups) {
      const repo = originRepo(path)
      if (repo && !repos.has(repo.toLowerCase())) repos.set(repo.toLowerCase(), { repo, path })
    }
    return [...repos.values()]
  }

  const saveRepo = (machine: HostChoice): void => {
    const repos = localRepos()
    if (!repos) {
      say('  このマシンの Orca からリポジトリの一覧を読めません')
      failed = true
      return
    }
    if (!repos.length) {
      say('  このマシンの Orca に、origin が owner/repo のリポジトリがありません')
      return
    }
    for (const [index, r] of repos.entries()) say(`  ${index + 1}. ${r.repo}  ${r.path}`)
    const target = pick('保存するリポジトリの番号（やめるなら Enter）', repos)
    if (!target) return
    const found = candidates(machine.id, target.repo)
    if (!found) {
      say(`  ${machine.name} のリポジトリの一覧を読めません`)
      failed = true
      return
    }
    if (found.length > 1) for (const c of found) say(`  候補: ${c.checkout}`)
    const question = `${machine.name} の ${target.repo} の checkout`
    const absolute = (v: string) => (isAbsolute(v) ? null : '絶対パスを入力してください')
    // 候補が無ければ path を知らないかもしれないので、Enter で抜けられるようにする
    const typed = (): string => {
      for (;;) {
        const answer = prompter.ask(`${question}（絶対パス。マシンの一覧に戻るなら Enter）`, '')
        if (answer === null) throw noInput
        const problem = answer === '' ? null : absolute(answer)
        if (problem === null) return answer
        say(problem)
      }
    }
    const checkout = found.length
      ? ask(`${question}（絶対パス）`, found.length === 1 ? found[0]?.checkout : undefined, absolute)
      : typed()
    if (checkout === '') return
    const current = readRemote()
    const stored = 'error' in current ? undefined : current.machines.find((m) => m.environment === machine.id)
    const maxParts = ask(
      `孫タスクの上限（1〜${MAX_RUNNING_PARTS}。孫 1 つが最大 4 つの worker を起こします。divide に対応する版から使います）`,
      String(stored?.maxParts ?? 1),
      (v) => (validMaxParts(v) ? null : `1〜${MAX_RUNNING_PARTS} の整数を入力してください`),
    )
    say('  確かめます。数秒〜30 秒かかります')
    const saved = saveMachine({ environment: machine.id, repo: target.repo, checkout, maxParts: Number(maxParts) })
    for (const line of saved.lines) say(`  ${line}`)
    if (!saved.ok) failed = true
  }

  const remoteMachines = (): void => {
    say('[5/5] 遠くのマシン')
    // ★ 一覧を先に読み、選べるマシンが無ければ何も尋ねない
    const choices = listHostChoices()
    if (!choices) {
      say('  Orca からマシンの一覧を読めないので、遠くのマシンは設定しません')
      return
    }
    const machines = choices.filter((choice) => choice.kind === 'environment')
    if (!machines.length) {
      say('  ペアリングしたマシンがありません')
      return
    }
    const remote = readRemote()
    if ('error' in remote) {
      say(`  ${brokenRemote(remote.error)}`)
      failed = true
      return
    }
    // confirm は Enter を「いいえ」にするので、今の値を既定にした ask で尋ねる
    const use = ask('遠くのマシンを使いますか（y / n）', remote.enabled ? 'y' : 'n', (v) =>
      /^(y|yes|n|no)$/i.test(v) ? null : 'y か n を入力してください',
    )
    const enabled = use.toLowerCase().startsWith('y')
    if (enabled !== remote.enabled) {
      const problem = updateRemote((current) => ({ ...current, enabled }))
      if (problem) {
        say(`  ${problem}`)
        failed = true
        return
      }
    }
    if (!enabled) return
    for (;;) {
      const current = readRemote()
      for (const [index, machine] of machines.entries()) {
        const saved = 'error' in current ? undefined : current.machines.find((m) => m.environment === machine.id)
        const repos = Object.keys(saved?.repos ?? {}).join(', ')
        say(`  ${index + 1}. ${machine.name}${repos ? `  登録済み: ${repos}` : ''}`)
      }
      const machine = pick('設定するマシンの番号（終わるなら Enter）', machines)
      if (!machine) return
      saveRepo(machine)
    }
  }

  try {
    workerAndToggles()
    judge()
    workspace()
    remoteMachines()
    return failed ? 1 : 0
  } catch (error) {
    if (error === noInput) return 2
    say(error instanceof Error ? error.message : String(error))
    return 1
  }
}
