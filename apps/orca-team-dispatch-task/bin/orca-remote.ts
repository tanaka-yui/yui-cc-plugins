// 遠くのマシンの設定の非対話の入口。make setup の 5 段目と同じ部品（lib/remote-setup.ts）を呼ぶ。
// probe は何も書かず、Orca にも登録せず、端末も作らない。
//
// Usage: node orca-remote.ts list                                   # enabled= と、マシンごとの 1 行
//        node orca-remote.ts probe  --environment <id>              # reachable= と、このリポジトリの checkout の候補
//        node orca-remote.ts save   --environment <id> --checkout <絶対パス> --max-parts <1-4>
//        node orca-remote.ts repos  --environment <id>              # 任せられるリポジトリの一覧（JSON。dispatch-panel が読む）
//        node orca-remote.ts assign --environment <id> --repo <owner/name> --checkout <絶対パス>   # save と同じ確かめ方。max-parts は今の値を残す
//        node orca-remote.ts remove --environment <id> [--repo <owner/name>]   # --repo ならそのリポジトリだけ外す
//        node orca-remote.ts limit  --environment <id> --max-workers <1-99|auto>   # 同時に置く worker の最大。auto は計算に戻す
//        node orca-remote.ts disk   --environment <id>              # ディスクの空きと全容量（JSON。dispatch-panel が読む）。端末を一時的に開く。local はこの端末を直接読む
//        node orca-remote.ts enable | disable
//        どれも --repo-root <dir> を受ける（省くと今の git の一番上）
// Exit: 0 = できた / 1 = できなかった（理由は stderr）/ 2 = 使用法の誤り
import { die, log, parseFlags } from '../lib/cli.ts'
import { MAX_WORKERS_LIMIT, machineRepo, readRemote, validWorkerLimit, writeWorkerLimit } from '../lib/remote-config.ts'
import {
  brokenRemote,
  candidates,
  measureDisk,
  pairedMachine,
  repoChoices,
  saveMachine,
  updateRemote,
  validMaxParts,
} from '../lib/remote-setup.ts'
import { hostReachable, listHostChoices, originRepo } from '../lib/setup-host.ts'
import { run } from '../lib/sys.ts'

import { isAbsolute } from 'node:path'

const NAME = 'orca-remote'
const USAGE =
  'usage: orca-remote.ts list | probe --environment <id> | save --environment <id> --checkout <absolute path> --max-parts <1-4> | repos --environment <id> | assign --environment <id> --repo <owner/name> --checkout <absolute path> | remove --environment <id> [--repo <owner/name>] | limit --environment <id> --max-workers <1-99|auto> | disk --environment <id> | enable | disable  [--repo-root <dir>]'
const FLAGS: Record<string, string[]> = {
  list: [],
  probe: ['environment'],
  save: ['environment', 'checkout', 'max-parts'],
  repos: ['environment'],
  assign: ['environment', 'repo', 'checkout'],
  remove: ['environment'],
  limit: ['environment', 'max-workers'],
  disk: ['environment'],
  enable: [],
  disable: [],
}
const OPTIONAL: Record<string, string[]> = { remove: ['repo'] }

const print = (line: string): void => {
  process.stdout.write(`${line}\n`)
}
const fail = (reason: string): number => {
  log(NAME, reason)
  return 1
}

const list = (): number => {
  const remote = readRemote()
  if ('error' in remote) return fail(brokenRemote(remote.error))
  const choices = listHostChoices()
  if (!choices) return fail('Orca からマシンの一覧を読めません')
  print(`enabled=${remote.enabled ? 'yes' : 'no'}`)
  const paired = choices.filter((choice) => choice.kind === 'environment')
  const unlisted = remote.machines.filter((machine) => !paired.some((choice) => choice.id === machine.environment))
  for (const { id, name } of [...paired, ...unlisted.map((m) => ({ id: m.environment, name: m.name }))]) {
    const configured = remote.machines.some((machine) => machine.environment === id)
    print(`environment=${id} configured=${configured ? 'yes' : 'no'} name=${name}`)
  }
  return 0
}

// owner/repo は親の checkout の origin から読む（orca-start.ts の --machine と同じ）
const repoOf = (root: string): string | null =>
  originRepo(root || run('git', ['rev-parse', '--show-toplevel']).stdout.trim())
const NO_REPO = 'このリポジトリの origin から owner/repo を読めません。--repo-root を確かめてください'

const probe = (environment: string, root: string): number => {
  const repo = repoOf(root)
  if (!repo) return fail(NO_REPO)
  const paired = pairedMachine(environment)
  if ('error' in paired) return fail(paired.error)
  if (!hostReachable(environment)) {
    print('reachable=no')
    return 0
  }
  const found = candidates(environment, repo)
  if (!found) return fail(`${environment} のリポジトリの一覧を読めません`)
  print('reachable=yes')
  for (const { checkout, selector } of found) print(`checkout=${checkout} selector=${selector}`)
  return 0
}

const repos = (environment: string): number => {
  const found = repoChoices(environment)
  if ('error' in found) return fail(found.error)
  print(JSON.stringify(found.choices))
  return 0
}

const disk = (environment: string): number => {
  const measured = measureDisk(environment)
  if ('error' in measured) return fail(measured.error)
  print(JSON.stringify(measured.disk))
  return 0
}

const store = (environment: string, repo: string, checkout: string, maxParts: number | null): number => {
  const { ok, lines } = saveMachine({ environment, repo, checkout, maxParts })
  for (const line of lines) {
    if (ok) print(line)
    else log(NAME, line)
  }
  return ok ? 0 : 1
}

const save = (environment: string, checkout: string, maxParts: number, root: string): number => {
  const repo = repoOf(root)
  return repo ? store(environment, repo, checkout, maxParts) : fail(NO_REPO)
}

const removeRepo = (environment: string, repo: string): number => {
  const remote = readRemote()
  if ('error' in remote) return fail(brokenRemote(remote.error))
  const machine = remote.machines.find((entry) => entry.environment === environment)
  if (!machine || !machineRepo(machine, repo)) return fail(`${environment} の設定に ${repo} はありません`)
  const kept = (repos: typeof machine.repos) =>
    Object.fromEntries(Object.entries(repos).filter(([key]) => key.toLowerCase() !== repo.toLowerCase()))
  const problem = updateRemote((current) => ({
    ...current,
    machines: current.machines.map((entry) =>
      entry.environment === environment ? { ...entry, repos: kept(entry.repos) } : entry,
    ),
  }))
  if (problem) return fail(problem)
  print(`${machine.name} から ${repo} を外しました`)
  return 0
}

const remove = (environment: string): number => {
  const remote = readRemote()
  if ('error' in remote) return fail(brokenRemote(remote.error))
  const machine = remote.machines.find((entry) => entry.environment === environment)
  if (!machine) return fail(`${environment} は設定にありません`)
  const problem = updateRemote((current) => ({
    ...current,
    machines: current.machines.filter((entry) => entry.environment !== environment),
  }))
  if (problem) return fail(problem)
  // 登録し直したときに、忘れていた古い最大が効かないようにする
  const stale = writeWorkerLimit(environment, null)
  if (stale) return fail(stale)
  print(`${machine.name} を削除しました（${Object.keys(machine.repos).join(', ') || 'リポジトリなし'}）`)
  return 0
}

const limit = (environment: string, max: number | null): number => {
  const remote = readRemote()
  if ('error' in remote) return fail(brokenRemote(remote.error))
  const machine = remote.machines.find((entry) => entry.environment === environment)
  if (!machine) return fail(`${environment} は設定にありません`)
  const problem = writeWorkerLimit(environment, max)
  if (problem) return fail(problem)
  print(`${machine.name} の最大を ${max ?? '自動'} にしました`)
  return 0
}

const turn = (enabled: boolean): number => {
  let machines = 0
  const problem = updateRemote((current) => {
    machines = current.machines.length
    return { ...current, enabled }
  })
  if (problem) return fail(problem)
  const none = enabled && machines === 0 ? '。マシンはまだ登録されていません' : ''
  print(`遠くの dispatch を ${enabled ? 'on' : 'off'} にしました${none}`)
  return 0
}

const main = (argv: string[]): number => {
  const [command = '', ...rest] = argv
  const flags = Object.hasOwn(FLAGS, command) ? FLAGS[command] : undefined
  if (!flags) return die(NAME, USAGE)
  const { values } = parseFlags(NAME, {
    args: rest,
    options: Object.fromEntries(
      [...flags, ...(OPTIONAL[command] ?? []), 'repo-root'].map((flag) => [flag, { type: 'string' as const }]),
    ),
    strict: true,
    allowPositionals: false,
  })
  const value = (flag: string): string => {
    const given = values[flag]
    return typeof given === 'string' ? given : ''
  }
  const missing = flags.find((flag) => !value(flag))
  if (missing) return die(NAME, `--${missing} is required\n${USAGE}`)
  const environment = value('environment')
  if (command === 'list') return list()
  if (command === 'probe') return probe(environment, value('repo-root'))
  if (command === 'repos') return repos(environment)
  if (command === 'disk') return disk(environment)
  const repo = value('repo')
  if (values.repo !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(repo))
    return die(NAME, `--repo must be owner/name\n${USAGE}`)
  if (command === 'remove') return repo ? removeRepo(environment, repo) : remove(environment)
  if (command === 'limit') {
    const max = value('max-workers')
    if (max === 'auto') return limit(environment, null)
    if (!/^\d+$/.test(max) || !validWorkerLimit(Number(max)))
      return die(NAME, `--max-workers must be 1-${MAX_WORKERS_LIMIT} or auto\n${USAGE}`)
    return limit(environment, Number(max))
  }
  if (command === 'enable' || command === 'disable') return turn(command === 'enable')
  if (!isAbsolute(value('checkout'))) return die(NAME, `--checkout must be an absolute path\n${USAGE}`)
  if (command === 'assign') return store(environment, repo, value('checkout'), null)
  if (!validMaxParts(value('max-parts'))) return die(NAME, `--max-parts must be 1-4\n${USAGE}`)
  return save(environment, value('checkout'), Number(value('max-parts')), value('repo-root'))
}

// ★ process.exit で終えない。パイプへの stdout 書き込みが途中で切れうる
process.exitCode = main(process.argv.slice(2))
