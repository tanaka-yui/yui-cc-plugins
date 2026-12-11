import { parseHosts } from './auto-hosts.ts'
import { AUTO_FILES, autoDir } from './auto-paths.ts'
import { OPUS_MODEL, REVIEW_ROUND_STEP, roleNames } from './config.ts'
import { readJson } from './fs.ts'
import { INTAKE_EXISTING_ACTIVE, INTAKE_EXISTING_THREAD, INTAKE_HOME_DIRNAME } from './intake-homes.ts'
import { asArray, asObject, asString, type Json } from './json.ts'

import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import type { HostConfig } from './auto-hosts.ts'

export type ProjectRef = { owner: string; number: number }

export type AutoConfig = {
  version: 1
  name: string
  everyMinutes: number
  intakeConfigs: string[]
  sources: Array<{
    repo: string
    related: string[]
    pick: string
    project: ProjectRef | null
    autoReady: boolean
    autoMerge: boolean
  }>
  repos: Record<
    string,
    {
      checkout: string
      verify: string[]
      infra: boolean
      // merge の関門だけ（infra と違い、確認コマンドの指示は変えない）。true なら PR は人が merge する
      humanMerge: boolean
      verified: boolean
      ci: boolean
      baseBranch: string | null
      branches: string[]
    }
  >
  hosts: HostConfig[] | null
  automation: { id: string; acceptedFingerprint: string | null } | null
  lanes: number
  roles: { review_mode: 'on' | 'off'; phase_b: 'on' | 'off' }
  limits: { defaultMinutes: number; maxMinutes: number; stallMinutes: number }
  judge: { model: string; effort: string }
  minFreeMemoryMb: number
  minFreeDiskMb: number
  // 判定の学びのうち全体に効くものを改善の Issue として出す先。null なら出さない（知らせだけ）
  learn: { issueRepo: string | null }
  // merge したら Issue を閉じるか。既定は閉じず、Testing のまま人の動作確認を待つ（Done にして閉じるのは人）
  closeOnMerge: boolean
}
const count = (value: Json | undefined, fallback: number, min = 1): number =>
  value === undefined ? fallback : typeof value === 'number' && Number.isInteger(value) && value >= min ? value : NaN
const strings = (value: Json | undefined): string[] | null =>
  Array.isArray(value) && value.every((v) => typeof v === 'string' && v.length > 0) ? (value as string[]) : null
const boolean = (value: Json | undefined, fallback: boolean): boolean | null =>
  value === undefined ? fallback : typeof value === 'boolean' ? value : null
// owner/name の形のリポジトリ名
const REPO_NAME = /^[^/\s]+\/[^/\s]+$/
export const readAutoConfig = (name: string): AutoConfig | null =>
  parseAutoConfig(readJson(join(autoDir(name), AUTO_FILES.config)), name)
export const parseAutoConfig = (value: Json | null, name: string): AutoConfig | null => {
  const input = asObject(value)
  if (!input || input.version !== 1 || input.name !== name) return null
  if (['roles', 'limits', 'judge', 'learn'].some((key) => input[key] !== undefined && !asObject(input[key])))
    return null
  const rawRepos = asObject(input.repos)
  const rawSources = asArray(input.sources)
  if (!rawRepos || !rawSources) return null
  const repos: AutoConfig['repos'] = {}
  for (const [repo, value] of Object.entries(rawRepos)) {
    const r = asObject(value)
    const checkout = asString(r?.checkout)
    const verify = r?.verify === undefined ? [] : strings(r.verify)
    const infra = boolean(r?.infra, false)
    const humanMerge = boolean(r?.humanMerge, false)
    const verified = boolean(r?.verified, false)
    const ci = boolean(r?.ci, true)
    // null は未設定と同じ（下書きがそのまま書き戻せるように）。
    const baseBranch = r?.baseBranch == null ? null : asString(r.baseBranch)
    const branches = r?.branches === undefined ? [] : strings(r.branches)
    if (
      !/^[^/\s]+\/[^/\s]+$/.test(repo) ||
      !checkout ||
      !isAbsolute(checkout) ||
      !verify ||
      infra === null ||
      humanMerge === null ||
      verified === null ||
      ci === null ||
      (r?.baseBranch != null && !baseBranch) ||
      !branches ||
      (branches.length > 0 && (!baseBranch || !branches.includes(baseBranch)))
    )
      return null
    repos[repo] = { checkout, verify, infra, humanMerge, verified, ci, baseBranch, branches }
  }
  const sources: AutoConfig['sources'] = []
  for (const value of rawSources) {
    const s = asObject(value)
    const repo = asString(s?.repo)
    const related = strings(s?.related)
    const pick = s?.pick === undefined ? 'Ready' : asString(s.pick)
    const project = s?.project === undefined ? null : asObject(s.project)
    const autoReady = boolean(s?.autoReady, false)
    const autoMerge = boolean(s?.autoMerge, false)
    if (
      autoReady === null ||
      autoMerge === null ||
      (autoReady && pick !== 'Ready') ||
      // autoMerge は auto-ready の Issue を AI が merge してよいという設定なので、autoReady なしでは意味がない
      (autoMerge && !autoReady) ||
      !repo ||
      !/^[^/\s]+\/[^/\s]+$/.test(repo) ||
      !related?.length ||
      related.some((r) => !repos[r]) ||
      !pick ||
      (s?.project !== undefined &&
        (!project ||
          !asString(project.owner) ||
          typeof project.number !== 'number' ||
          !Number.isInteger(project.number) ||
          project.number < 1))
    )
      return null
    sources.push({
      repo,
      related,
      pick,
      project: project ? { owner: project.owner as string, number: project.number as number } : null,
      autoReady,
      autoMerge,
    })
  }
  const hosts = parseHosts(input.hosts, repos)
  if (!hosts.ok) return null
  const automation = input.automation == null ? null : asObject(input.automation)
  if (
    input.automation != null &&
    (!automation ||
      !asString(automation.id) ||
      (automation.acceptedFingerprint != null && !asString(automation.acceptedFingerprint)))
  )
    return null
  if (input.intakeConfigs !== undefined && input.intakeConfig !== undefined) return null
  const intakeConfigs =
    input.intakeConfigs !== undefined
      ? strings(input.intakeConfigs)
      : input.intakeConfig !== undefined
        ? strings([input.intakeConfig])
        : [join(homedir(), INTAKE_HOME_DIRNAME, 'config.json')]
  if (!intakeConfigs?.length) return null
  const rawRoles = asObject(input.roles)
  const review_mode = rawRoles?.review_mode ?? 'off'
  const phase_b = rawRoles?.phase_b ?? 'off'
  if ((review_mode !== 'off' && review_mode !== 'on') || (phase_b !== 'off' && phase_b !== 'on')) return null
  const limits = asObject(input.limits)
  const judge = asObject(input.judge)
  const learn = asObject(input.learn)
  // null は未設定と同じ（下書きがそのまま書き戻せるように）
  const issueRepo = learn?.issueRepo == null ? null : asString(learn.issueRepo)
  if (learn?.issueRepo != null && (!issueRepo || !REPO_NAME.test(issueRepo))) return null
  const closeOnMerge = boolean(input.closeOnMerge, false)
  if (closeOnMerge === null) return null
  const result: AutoConfig = {
    version: 1,
    name,
    sources,
    repos,
    hosts: hosts.hosts,
    automation: automation
      ? { id: automation.id as string, acceptedFingerprint: asString(automation.acceptedFingerprint) }
      : null,
    intakeConfigs: [...new Set(intakeConfigs)],
    everyMinutes: count(input.everyMinutes, 5),
    lanes: count(input.lanes, 1),
    roles: { review_mode, phase_b },
    limits: {
      defaultMinutes: count(limits?.defaultMinutes, 60),
      maxMinutes: count(limits?.maxMinutes, 240),
      stallMinutes: count(limits?.stallMinutes, 30),
    },
    judge: {
      model: judge?.model === undefined ? OPUS_MODEL : (asString(judge.model) ?? ''),
      effort: judge?.effort === undefined ? 'high' : (asString(judge.effort) ?? ''),
    },
    minFreeMemoryMb: count(input.minFreeMemoryMb, 4096, 0),
    minFreeDiskMb: count(input.minFreeDiskMb, 10240, 0),
    learn: { issueRepo },
    closeOnMerge,
  }
  if (
    !result.judge.model ||
    !result.judge.effort ||
    [
      result.everyMinutes,
      result.lanes,
      result.minFreeMemoryMb,
      result.minFreeDiskMb,
      ...Object.values(result.limits),
    ].some(Number.isNaN) ||
    result.limits.defaultMinutes > result.limits.maxMinutes
  )
    return null
  return result
}
export const intakeRepoNames = (path: string): string[] | null => {
  const repos = asArray(asObject(readJson(path))?.repos)
  if (!repos) return null
  return repos.flatMap((row) => {
    const name = asString(asObject(row)?.name)
    return name && /^[^/\s]+\/[^/\s]+$/.test(name) ? [name] : []
  })
}
// intake の設定で existing が active のリポジトリ。読めない設定は飛ばす。名前は設定に書かれたまま。
// どれかの設定が同じリポジトリを thread にしていれば active にしない（thread の home が付けた slack-thread を
// 人の印と取り違えるため）。そのときは log へリポジトリ名を 1 行出す
export const intakeActiveRepos = (config: AutoConfig, log?: (line: string) => void): Set<string> => {
  const active = new Map<string, string>()
  const thread = new Set<string>()
  for (const path of config.intakeConfigs)
    for (const row of asArray(asObject(readJson(path))?.repos) ?? []) {
      const entry = asObject(row)
      const name = asString(entry?.name)
      if (!name || !/^[^/\s]+\/[^/\s]+$/.test(name)) continue
      if (entry?.existing === INTAKE_EXISTING_ACTIVE) active.set(name.toLowerCase(), name)
      else if (entry?.existing === INTAKE_EXISTING_THREAD) thread.add(name.toLowerCase())
    }
  const repos = new Set<string>()
  for (const [key, name] of active) {
    if (thread.has(key))
      log?.(`${name} は intake の設定の中で active と thread が混ざっているため、active として扱いません`)
    else repos.add(name)
  }
  return repos
}
export const readIntakeRepos = (config: AutoConfig): { repos: string[]; unreadable: string[] } => {
  const repos = new Set<string>()
  const unreadable: string[] = []
  for (const path of config.intakeConfigs) {
    const names = intakeRepoNames(path)
    if (names === null) unreadable.push(path)
    else for (const name of names) repos.add(name)
  }
  return { repos: [...repos], unreadable }
}
// 拾う元の autoMerge。同じリポジトリの拾う元が複数あれば、ほかの設定と同じく最初のものを読む
export const sourceAutoMerge = (config: Pick<AutoConfig, 'sources'>, repo: string): boolean =>
  config.sources.find((s) => s.repo === repo)?.autoMerge === true
export const pickSources = (config: AutoConfig): string[] =>
  readIntakeRepos(config).repos.filter((repo) => config.sources.some((source) => source.repo === repo))

// レビューのメールは 1 通ごとに次の tick を待つ。1 ラウンドは依頼と判定の 2 回
export const AUTO_RELAY_HOPS_PER_ROUND = 2
// 終了の転送・受理・worker_done は、依頼側の受理・worker_done より 1 回多い
export const AUTO_RELAY_REVIEW_END_HOPS = 1
// 計画の段の受理・worker_done と、1 tick に 1 つだけ起こせる exec の待ち
export const AUTO_RELAY_STAGE_HOPS = 3
export const relayAllowance = (roles: AutoConfig['roles'], everyMinutes: number): number => {
  const names = roleNames(roles.review_mode, roles.phase_b)
  const reviewed = names.filter((r) => r === 'design_review' || r === 'exec_review').length
  const hops =
    reviewed * (AUTO_RELAY_HOPS_PER_ROUND * REVIEW_ROUND_STEP + AUTO_RELAY_REVIEW_END_HOPS) +
    (names.includes('exec') ? AUTO_RELAY_STAGE_HOPS : 0)
  return hops * everyMinutes
}
