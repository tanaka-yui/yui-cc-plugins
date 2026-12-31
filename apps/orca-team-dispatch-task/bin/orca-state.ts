// SKILL.md の block が jq で読んでいた状態を 1 行（accounts は JSON 1 つ）で返す（設計 6 章の「小さな入口」）。
// **読むだけで何も書かない。**Orca へは読み取り（`orchestration check --peek`・`account list`・machines の `status` /
// `agent list` / `diagnostics memory`）しか打たない。
//
// Usage: node orca-state.ts wait-stamp    --status-dir <d>   # Step 3: 待機の鼓動の年齢
//        node orca-state.ts design-status --status-dir <d>   # Step 3.5: design の status（止めた役は stopped）
//        node orca-state.ts integration   --status-dir <d>   # Step 4: 起動時に記録した取り込み方
//        node orca-state.ts mailbox       --status-dir <d>   # Step 3 の exit 1: 親端末の mailbox を覗く
//        node orca-state.ts accounts                         # S1: Orca が持つアカウント
//        node orca-state.ts terminals     --status-dir <d> [--status-dir <d> ...]  # 役ごとの端末へ飛ぶコマンドの表
//        node orca-state.ts current-branch [--repo-root <p>]  # Step 1b: 親の checkout が今いるブランチ（取り込み先）
//        node orca-state.ts machines [--repo-root <p>]        # Step 1b: 遠くのマシンごとの状態（振り先を選ぶ材料）
//        node orca-state.ts capacity [--environment <id>]     # dispatch-panel: この端末の名前とペアリングした全マシン / 1 台の空き（JSON。この端末は local）
//        node orca-state.ts settings                          # dispatch-panel: global 層の設定と選択肢（JSON）
// Exit: 0 = 答えた / 1 = 読めなかった・記録が壊れていた（理由は stderr）/ 2 = 使用法の誤り
//       machines は読めないものを出力の欄で言うので、使用法の誤りのほかは 0
//
// ★ block は呼び出し側のシェル（mac も WSL も zsh）で走る。判定を block に書かず、ここに置く
import { envArgs } from '../lib/auto-hosts.ts'
import { capacityOf, hostLoad } from '../lib/capacity.ts'
import { die, log, parseFlags } from '../lib/cli.ts'
import {
  AGENT_CHOICES,
  ALL_ROLES,
  configHome,
  EFFORT_CHOICES,
  globalConfigFile,
  LIGHT,
  MODEL_CHOICES,
  validToggle,
} from '../lib/config.ts'
import { readJson } from '../lib/fs.ts'
import { asArray, asObject, asString, get, type JsonObject, parseJson } from '../lib/json.ts'
import { failureDetail, receiptOk, runOrca } from '../lib/orca.ts'
import { isSplit, partDirs, partState } from '../lib/parts.ts'
import { remoteHead } from '../lib/remote-branch.ts'
import { readRemote, readWorkerLimit } from '../lib/remote-config.ts'
import { activeWorkers, machineLine, REMOTE_READ_TIMEOUT_MS, repoState, tupleColumns } from '../lib/remote-status.ts'
import { hostReachable, listHostChoices, originRepo } from '../lib/setup-host.ts'
import { currentBranch, run, runNode } from '../lib/sys.ts'
import { issueOfSlug, terminalRows, terminalTable } from '../lib/terminals.ts'
import { plansOnly } from '../lib/weight.ts'

import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const NAME = 'orca-state'
const RESOLVER = join(
  resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  'skills',
  'orca-team-dispatch-task',
  'scripts',
  'config-resolve.ts',
)
const USAGE =
  'usage: orca-state.ts <wait-stamp|design-status|integration|mailbox|parts> --status-dir <dir> | orca-state.ts accounts | orca-state.ts terminals --status-dir <dir> [--status-dir <dir> ...] | orca-state.ts current-branch [--repo-root <dir>] | orca-state.ts machines [--repo-root <dir>] | orca-state.ts capacity [--environment <id>] | orca-state.ts settings'

const statusDirOf = (args: string[]): string => {
  const { values } = parseFlags(NAME, {
    args,
    options: { 'status-dir': { type: 'string' } },
    strict: true,
    allowPositionals: false,
  })
  const dir = values['status-dir'] ?? ''
  if (dir === '') return die(NAME, `--status-dir is required\n${USAGE}`)
  return dir
}

// Step 3 が `jq -r '"age=\(now - .beat | floor)s window=\(.window_ms / 1000)s"'` で出していた 1 行と同じ形。
// 読めない・数でない鼓動は、jq が失敗したときの echo と同じ文にする
const waitStamp = (statusDir: string): number => {
  const stamp = readJson(join(statusDir, 'wait.json'))
  const beat = get(stamp, 'beat')
  const windowMs = get(stamp, 'window_ms')
  if (typeof beat !== 'number' || typeof windowMs !== 'number') {
    process.stdout.write('no wait has ever stamped this task\n')
    return 0
  }
  process.stdout.write(`age=${Math.floor(Date.now() / 1000 - beat)}s window=${windowMs / 1000}s\n`)
  return 0
}

// ★ **`stopped.json` は status より強い。**ユーザーが止めた design は、status が done でも exec を起こさない
//   （orca-wait.ts が止めた役を決着させるのと同じ印を読む）。status が読めなければ missing（Step 3.5 は待つ）
const designStatus = (statusDir: string): number => {
  const roleDir = join(statusDir, 'roles', 'design')
  const status = existsSync(join(roleDir, 'stopped.json'))
    ? 'stopped'
    : asString(get(readJson(join(roleDir, 'status.json')), 'status')) || 'missing'
  process.stdout.write(`${status === 'done' && plansOnly(statusDir) ? 'design-only' : status}\n`)
  return 0
}

// 起動時に記録した取り込み方（Step 1b の答え）。旧版の記録（キーが無い・null）だけが not recorded。
// ★ **読めない・object でない workers.json と、知らない値を「記録が無い」と取り違えない。**取り違えると Step 4 は
//   設定の値で取り込む。orca-merge.ts は pr を、orca-pr.ts は merge を拒むだけなので、知らない値はどちらにも通る。
//   `false` も未記録にしない — orca-start.ts は解決した文字列か null しか書かず、jq の `//` が false を未記録へ
//   落としていたのは偶然である
const integration = (statusDir: string): number => {
  const file = join(statusDir, 'workers.json')
  const workers = asObject(readJson(file))
  if (workers === null) {
    log(NAME, `cannot read ${file}`)
    return 1
  }
  const recorded = workers.integration
  if (recorded === undefined || recorded === null) {
    process.stdout.write('not recorded\n')
    return 0
  }
  if (typeof recorded !== 'string' || !validToggle('integration', recorded)) {
    log(NAME, `${file} records an integration this version does not know: ${JSON.stringify(recorded)}`)
    return 1
  }
  process.stdout.write(`${recorded}\n`)
  return 0
}

// ★ **覗くだけ。**`--peek` で読み、`--ack` は決して渡さない。扱えなかった batch を acknowledge すると、
//   処理していない message を処理したと宣言することになる（Step 3 の exit 1）
// ★ **止まった batch は pending-batch.json にある。**Orca の consuming check は返した batch をその場で既読にするので
//   （Orca 1.4.246）、待機が止まった batch は `--peek`（未読だけ）には出ない（2026-11-03、sample-app で案内が空を返した）。
//   待機が残したその batch と、つながらないマシンのために取り置いたメールと、まだ誰も受け取っていない未読を出す
const mailbox = (statusDir: string): number => {
  const parent = asString(get(readJson(join(statusDir, 'run.json')), 'parent_handle')) ?? ''
  const run = asString(get(readJson(join(statusDir, 'run.json')), 'run_id')) ?? ''
  if (parent === '' || run === '') {
    log(NAME, 'missing parent handle or run id; do not acknowledge anything')
    return 1
  }
  // ★ `--run` を付ける。無いと Orca は親端末の「bound Run」（最後に作った Run）の未読を返す（2026-11-04、php-app）
  const checked = runOrca(['orchestration', 'check', '--terminal', parent, '--run', run, '--peek', '--json'])
  if (!receiptOk(checked)) {
    log(NAME, `orchestration check failed (${failureDetail(checked)})`)
    return 1
  }
  const view = {
    pending_batch: readJson(join(statusDir, 'pending-batch.json')),
    held_messages: readJson(join(statusDir, 'held-messages.json')),
    unread: get(checked.json, 'result') ?? null,
  }
  process.stdout.write(`${JSON.stringify(view, null, 2)}\n`)
  return 0
}

// S1 の jq と同じ射影。receipt には rate limit や既定アカウントの email も載るので、id とアクティブだけを出す
const accounts = (args: string[]): number => {
  parseFlags(NAME, { args, options: {}, strict: true, allowPositionals: false })
  const listed = runOrca(['account', 'list', '--json'])
  if (!receiptOk(listed)) {
    log(NAME, `cannot read the Orca accounts (${failureDetail(listed)})`)
    return 1
  }
  const runtime = (name: string): JsonObject => ({
    accounts: (asArray(get(listed.json, 'result', name, 'accounts')) ?? []).map((entry) => get(entry, 'id') ?? null),
    active: get(listed.json, 'result', name, 'activeAccountIdsByRuntime') ?? null,
  })
  process.stdout.write(`${JSON.stringify({ claude: runtime('claude'), codex: runtime('codex') }, null, 2)}\n`)
  return 0
}

// 役ごとの端末へ飛ぶ `terminal switch` の表。workers.json が読めないタスクは行を出さず、そのことを stderr に言う
const terminals = (args: string[]): number => {
  const { values } = parseFlags(NAME, {
    args,
    options: { 'status-dir': { type: 'string', multiple: true } },
    strict: true,
    allowPositionals: false,
  })
  const dirs = (values['status-dir'] ?? []).filter((dir) => dir !== '')
  if (dirs.length === 0) return die(NAME, `--status-dir is required\n${USAGE}`)
  const rows = dirs.flatMap((dir) => {
    const found = terminalRows(dir, issueOfSlug(dir))
    if (found.length === 0) log(NAME, `no role is recorded in ${join(dir, 'workers.json')}`)
    return found
  })
  process.stdout.write(terminalTable(rows))
  return 0
}

// 手動の dispatch の取り込み先は親の checkout が今いるブランチ。親は checkout を切り替えないので、Step 1b がそれを示す。
// ★ **detached HEAD や git の外を、ブランチ名として答えない。**取り込み先が決まらないので exit 1 で理由を言う。何も書かない
const currentBranchOf = (args: string[]): number => {
  const { values } = parseFlags(NAME, {
    args,
    options: { 'repo-root': { type: 'string' } },
    strict: true,
    allowPositionals: false,
  })
  const root = values['repo-root'] || run('git', ['rev-parse', '--show-toplevel']).stdout.trim()
  if (root === '') {
    log(NAME, 'not inside a git repository; pass --repo-root')
    return 1
  }
  const branch = currentBranch(root)
  if (branch === null) {
    log(NAME, `${root} has no current branch (detached HEAD or not a git repository)`)
    return 1
  }
  process.stdout.write(`branch=${branch}\n`)
  return 0
}

// orca-start.ts と同じ呼び方と同じ失敗の判定。解決できなければ null（理由は stderr）
const resolvedConfig = (repoRoot: string, flags: string[] = []): JsonObject | null => {
  const resolved = runNode(RESOLVER, ['--project-root', repoRoot, ...flags])
  if (resolved.stderr !== '') process.stderr.write(resolved.stderr)
  const config = asObject(parseJson(resolved.stdout))
  if (resolved.rc !== 0 || config === null || typeof get(config, 'roles', 'design', 'agent') !== 'string') {
    log(NAME, `cannot resolve the dispatch configuration (rc=${resolved.rc})`)
    return null
  }
  return config
}

// 1 台の空き。local はこの端末。つながらなければ数を読みに行かない
const readCapacity = (environment: string) => {
  const reachable = hostReachable(environment, REMOTE_READ_TIMEOUT_MS)
  const read = (command: string[]) => {
    if (!reachable) return null
    const result = runOrca([...command, ...envArgs(environment), '--json'], undefined, REMOTE_READ_TIMEOUT_MS)
    return receiptOk(result) ? result.json : null
  }
  const workers = activeWorkers(read(['agent', 'list']))
  const host = hostLoad(read(['diagnostics', 'memory']))
  const limit = readWorkerLimit(environment)
  return { reachable, workers, limit, ...host, ...capacityOf(host, workers, limit) }
}

// 画面は、まず一覧（ここでは遠くを読まない）を出し、1 台ずつ --environment で並行に尋ねる。遅い 1 台がほかを待たせない
const capacity = (args: string[]): number => {
  const { values } = parseFlags(NAME, {
    args,
    options: { environment: { type: 'string' } },
    strict: true,
    allowPositionals: false,
  })
  if (values.environment !== undefined) {
    if (!values.environment) return die(NAME, `--environment requires an id\n${USAGE}`)
    process.stdout.write(`${JSON.stringify(readCapacity(values.environment))}\n`)
    return 0
  }
  const remote = readRemote()
  if ('error' in remote) {
    log(NAME, remote.error)
    return 1
  }
  const choices = listHostChoices()
  if (!choices) {
    log(NAME, 'Orca からマシンの一覧を読めません')
    return 1
  }
  const machines = choices
    .filter((choice) => choice.kind === 'environment')
    .map(({ id, name }) => {
      const machine = remote.machines.find((entry) => entry.environment === id)
      return {
        environment: id,
        name,
        registered: machine !== undefined,
        dispatch: remote.enabled && machine !== undefined,
        repos: Object.entries(machine?.repos ?? {}).flatMap(([repo, { verified }]) => (verified ? [repo] : [])),
      }
    })
  // この端末は振り先ではないので、machines に混ぜない
  const local = choices.find((choice) => choice.kind === 'local')?.name ?? null
  process.stdout.write(`${JSON.stringify({ enabled: remote.enabled, local, machines })}\n`)
  return 0
}

// global 層だけの値。project 層の無い設定ホームを root として解決し、既定の埋め方を config-resolve.ts と同じにする。
// ★ 役は review_mode と phase_b を on にして解決する。off の間も、動かない役の設定を見て変えられるようにする
const settings = (args: string[]): number => {
  parseFlags(NAME, { args, options: {}, strict: true, allowPositionals: false })
  const current = resolvedConfig(configHome())
  const all = resolvedConfig(configHome(), ['--review-mode', 'on', '--phase-b', 'on'])
  if (!current || !all) return 1
  const stored = asObject(get(readJson(globalConfigFile()), 'roles'))
  const roles = [...ALL_ROLES, LIGHT].map((role) => {
    const tuple = role === LIGHT ? all.light : get(all, 'roles', role)
    return {
      role,
      agent: asString(get(tuple, 'agent')),
      model: asString(get(tuple, 'model')),
      effort: asString(get(tuple, 'effort')),
      serviceTier: asString(get(tuple, 'service_tier')),
      stored: Object.keys(asObject(stored?.[role]) ?? {}).length > 0,
    }
  })
  process.stdout.write(
    `${JSON.stringify({
      reviewMode: current.review_mode === 'on',
      phaseB: current.phase_b === 'on',
      roles,
      choices: { agents: AGENT_CHOICES, models: MODEL_CHOICES, efforts: EFFORT_CHOICES },
    })}\n`,
  )
  return 0
}

// ★ **off と broken は 1 行だけで、Orca も git も呼ばない。**repo と pushed の読み方は orca-start.ts の
//   --machine と同じにする（ここで ready でも、起動が断れば選び直しになる）
const machines = (args: string[]): number => {
  const { values } = parseFlags(NAME, {
    args,
    options: { 'repo-root': { type: 'string' } },
    strict: true,
    allowPositionals: false,
  })
  const remote = readRemote()
  if ('error' in remote) {
    process.stdout.write(`remote=broken reason=${remote.error}\n`)
    return 0
  }
  if (!remote.enabled) {
    process.stdout.write('remote=off\n')
    return 0
  }
  const root = values['repo-root'] || run('git', ['rev-parse', '--show-toplevel']).stdout.trim()
  const repo = originRepo(root)
  // コミットが無いと、git は失敗しながら stdout に "HEAD" を返す
  const head = run('git', ['-C', root, 'rev-parse', 'HEAD'])
  const local = head.rc === 0 ? head.stdout.trim() : ''
  const branch = currentBranch(root)
  const origin = branch === null ? null : remoteHead(root, branch)
  process.stdout.write(
    `remote=on\nrepo=${repo ?? '-'}\npushed=${origin !== null && origin === local ? 'yes' : 'no'} local=${local || '-'} origin=${origin ?? 'none'}\n`,
  )
  const config = resolvedConfig(root)
  for (const machine of remote.machines) {
    const { environment, name } = machine
    const { reachable, workers, memoryFreeMb, max, room } = readCapacity(environment)
    process.stdout.write(
      `${machineLine({
        environment,
        reachable,
        repo: repoState(machine, repo),
        workers,
        freeMemoryMb: memoryFreeMb,
        maxWorkers: max,
        room,
        ...tupleColumns(config, machine.agents),
        name,
      })}\n`,
    )
  }
  return 0
}

const parts = (statusDir: string): number => {
  if (!isSplit(statusDir)) {
    log(NAME, `${statusDir} is not being built in parts`)
    return 1
  }
  const rows = partDirs(statusDir)
    .map(partState)
    .map(
      (part) =>
        `part=${part.slug} state=${part.state} merged=${part.merged ? 'yes' : part.notUsed ? 'not-used' : 'no'} open=${part.open.join(',') || '-'} branch=${part.branch || '-'} status_dir=${part.dir}`,
    )
  process.stdout.write(rows.length ? `${rows.join('\n')}\n` : 'no parts\n')
  return 0
}

const main = (argv: string[]): number => {
  const [command, ...rest] = argv
  if (command === 'wait-stamp') return waitStamp(statusDirOf(rest))
  if (command === 'design-status') return designStatus(statusDirOf(rest))
  if (command === 'integration') return integration(statusDirOf(rest))
  if (command === 'mailbox') return mailbox(statusDirOf(rest))
  if (command === 'accounts') return accounts(rest)
  if (command === 'parts') return parts(statusDirOf(rest))
  if (command === 'terminals') return terminals(rest)
  if (command === 'current-branch') return currentBranchOf(rest)
  if (command === 'machines') return machines(rest)
  if (command === 'capacity') return capacity(rest)
  if (command === 'settings') return settings(rest)
  return die(NAME, USAGE)
}

// ★ process.exit で終えない。パイプへの stdout 書き込みが途中で切れうる
process.exitCode = main(process.argv.slice(2))
