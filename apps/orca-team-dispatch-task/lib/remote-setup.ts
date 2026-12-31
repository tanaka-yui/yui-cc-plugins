// 遠くのマシンの設定（global 設定の `remote`）を確かめて書く。入口は bin/orca-remote.ts（非対話）と
// make setup の 5 段目（lib/settings-setup.ts）の 2 つで、確かめ方と書き方はここにしか置かない。

import { LOCAL_HOST } from './auto-hosts.ts'
import { readJson } from './fs.ts'
import { asArray, asString, get } from './json.ts'
import { MAX_RUNNING_PARTS } from './parts.ts'
import { machineRepo, parseRemote, readRemote, writeRemote } from './remote-config.ts'
import { addRepo, hostReachable, listHostChoices, listRemoteRepos, repoOfUrl, runProbe } from './setup-host.ts'

import { statfsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { Json } from './json.ts'
import type { Machine, RemoteConfig } from './remote-config.ts'

export type RemoteTools = {
  orcaBin: string | null
  node: string | null
  agents: string[]
  pluginVersion: string
  origin: string | null
}

// dispatch-panel は 110 秒で打ち切る。その前に自分で諦めて、相手の端末を閉じる
const PROBE_LIMIT_MS = 60_000
const MIN_NODE = { major: 22, minor: 18 }
// --auto の probe の目印とは別にする
const MARKS = { begin: '@@orca-remote-probe:begin@@', end: '@@orca-remote-probe:end@@' }
// 遠くの端末で走る。改行を消して 1 行にするので、各文は ; で終え、// の comment を書かない。
// origin の user 情報は印字の前に落とす（HTTPS の origin は token を持てる）。`user@host:path` の形は
// repoOfUrl がその形を読むので残す。
// agent は、端末のシェルが .zshrc を読んで足したかもしれない今の PATH を先に見て、無いものだけをログインシェル 1 回で引く
// （-i は入力を待ちうる）。子の上限は、全部が上限まで掛かっても親が読むのをやめる前（約 30 秒）に印字できる長さ
const TOOLS_SCRIPT = String.raw`
const os=require('node:os'),fs=require('node:fs'),cp=require('node:child_process'),path=require('node:path');
const childLimit=5000;
const run=(c,a)=>{try{return cp.spawnSync(c,a,{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:childLimit,killSignal:'SIGKILL'})}catch{return {status:null,stdout:''}}};
const fallback='/Applications/Orca.app/Contents/Resources/bin/orca';const orcaBin=process.env.ORCA_CLI_COMMAND||(run('/bin/sh',['-c','command -v orca']).stdout||'').trim()||(fs.existsSync(fallback)?fallback:null);
const names=['claude','codex'];
const look=(shell,flags,wanted)=>{const out=run(shell,[...flags,wanted.map(a=>'command -v '+a+' >/dev/null && echo orca-agent:'+a).join('; ')]).stdout||'';return wanted.filter(a=>out.includes('orca-agent:'+a))};
const inPath=look('/bin/sh',['-c'],names);const missing=names.filter(a=>!inPath.includes(a));
const inLogin=missing.length?look(process.env.SHELL||'/bin/sh',['-l','-c'],missing):[];
const agents=names.filter(a=>inPath.includes(a)||inLogin.includes(a));
const file=[process.env.CLAUDE_CONFIG_DIR,path.join(os.homedir(),'.claude')].filter(Boolean).map(d=>path.join(d,'plugins','installed_plugins.json')).find(f=>fs.existsSync(f));
let pluginVersion='';try{const e=JSON.parse(fs.readFileSync(file,'utf8')).plugins['orca-team-dispatch-task@yui-cc-plugins'].find(x=>x.scope==='user');pluginVersion=String(e.version||'')}catch{}
const url=(run('git',['-C',input.checkout,'remote','get-url','origin']).stdout||'').trim();
const origin=url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^\/]*@/i,'$1')||null;
console.log('@@orca-remote-probe:begin@@'+JSON.stringify({node:process.versions.node,orcaBin,agents,pluginVersion,origin})+'@@orca-remote-probe:end@@');
`.replaceAll('\n', '')

const nodeCommand = (script: string): string =>
  `node -e "eval(Buffer.from('${Buffer.from(script).toString('base64')}','base64').toString('utf8'))"`

// checkout はシェルの文に埋めず、base64 の中の JSON として渡す
export const toolsCommand = (checkout: string): string =>
  nodeCommand(`const input=${JSON.stringify({ checkout })};${TOOLS_SCRIPT}`)

export const probeTools = (environment: string, checkout: string): RemoteTools | null => {
  const value = runProbe(
    environment,
    `path:${checkout}`,
    'orca-remote-setup',
    toolsCommand(checkout),
    MARKS,
    undefined,
    PROBE_LIMIT_MS,
  )
  return (
    value && {
      orcaBin: asString(value.orcaBin) || null,
      node: asString(value.node) || null,
      agents: asArray(value.agents)?.flatMap((agent) => asString(agent) || []) ?? [],
      pluginVersion: asString(value.pluginVersion) ?? '',
      origin: asString(value.origin) || null,
    }
  )
}

// そのマシンの Orca に登録された checkout のうち、このリポジトリのもの。一覧を読めなければ null
export const candidates = (environment: string, repo: string): Array<{ selector: string; checkout: string }> | null =>
  listRemoteRepos(environment)?.flatMap((row) =>
    row.repo?.toLowerCase() === repo.toLowerCase() ? [{ selector: `id:${row.id}`, checkout: row.path }] : [],
  ) ?? null

export const validMaxParts = (value: string): boolean =>
  /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= MAX_RUNNING_PARTS

export const brokenRemote = (reason: string): string => `global 設定の remote を読めません: ${reason}`

// 読み直して変え、parseRemote を通してから書く。失敗の理由を返す（成功は ''）
export const updateRemote = (change: (current: RemoteConfig) => RemoteConfig): string => {
  const current = readRemote()
  if ('error' in current) return brokenRemote(current.error)
  const next = parseRemote(change(current))
  return 'error' in next ? next.error : writeRemote(next)
}

const pluginVersion = (): string =>
  asString(get(readJson(join(import.meta.dirname, '../.claude-plugin/plugin.json')), 'version')) ?? ''

const oldNode = (version: string): boolean => {
  const [major = 0, minor = 0] = version.split('.').map(Number)
  return major < MIN_NODE.major || (major === MIN_NODE.major && minor < MIN_NODE.minor)
}

const toolWarnings = (name: string, tools: RemoteTools): string[] => {
  const mine = pluginVersion()
  const warnings: string[] = []
  if (tools.node === null || oldNode(tools.node))
    warnings.push(
      `${name} の Node は ${tools.node ?? '版が読めません'} です。${MIN_NODE.major}.${MIN_NODE.minor} 以上にしてください`,
    )
  if (!tools.pluginVersion) warnings.push(`${name} に orca-team-dispatch-task プラグインがありません`)
  else if (tools.pluginVersion !== mine)
    warnings.push(`${name} のプラグインは ${tools.pluginVersion} で、このマシン（${mine}）と違います`)
  if (!tools.agents.length) warnings.push(`${name} に claude も codex も無いので、このマシンにはどのタスクも出ません`)
  return warnings.map((warning) => `注意: ${warning}`)
}

// ペアリングしたマシンの名前を Orca の一覧から引く。引けなければ理由。
// ★ そのマシンへ問い合わせる前にここを通す。`local` は --environment の旗が落ちて、このマシンの Orca が答える
export const pairedMachine = (environment: string): { name: string } | { error: string } => {
  const choices = listHostChoices()
  if (!choices) return { error: 'Orca からマシンの一覧を読めません' }
  const name = choices.find((choice) => choice.kind === 'environment' && choice.id === environment)?.name
  return name ? { name } : { error: `Orca の一覧にペアリングしたマシン ${environment} はありません` }
}

// そのマシンに任せられるリポジトリ: このマシンと相手の両方の Orca にあるものと、すでに任せているもの。
// 相手に checkout が 2 つ以上あれば、任せているもの、無ければ先頭を選び、ambiguous で知らせる
// assigned は origin を確かめて任せているもの。確かめられなかった登録は振り先に出ないので、選び直せるように false にする
export type RepoChoice = { repo: string; checkout: string; assigned: boolean; ambiguous: boolean }
export const repoChoices = (environment: string): { choices: RepoChoice[] } | { error: string } => {
  const remote = readRemote()
  if ('error' in remote) return { error: brokenRemote(remote.error) }
  const paired = pairedMachine(environment)
  if ('error' in paired) return paired
  if (!hostReachable(environment)) return { error: `${paired.name} につながりません` }
  const mine = listRemoteRepos(LOCAL_HOST)
  if (!mine) return { error: 'このマシンのリポジトリの一覧を読めません' }
  const theirs = listRemoteRepos(environment)
  if (!theirs) return { error: `${paired.name} のリポジトリの一覧を読めません` }
  const machine = remote.machines.find((entry) => entry.environment === environment)
  const names = new Map<string, string>()
  for (const repo of [...Object.keys(machine?.repos ?? {}), ...mine.flatMap((row) => row.repo ?? [])])
    if (!names.has(repo.toLowerCase())) names.set(repo.toLowerCase(), repo)
  const choices = [...names].flatMap(([key, repo]) => {
    const found = theirs.filter((row) => row.repo?.toLowerCase() === key)
    const stored = machine ? machineRepo(machine, repo) : null
    const checkout = stored?.checkout ?? found[0]?.path
    return checkout ? [{ repo, checkout, assigned: stored?.verified === true, ambiguous: found.length > 1 }] : []
  })
  return { choices }
}

// ホームディレクトリがあるディスク。空きは利用者が使える分（bavail）
export type Disk = { diskFreeMb: number; diskTotalMb: number }
const DISK_MARKS = { begin: '@@orca-disk-probe:begin@@', end: '@@orca-disk-probe:end@@' }
const DISK_SCRIPT = `
const s=require('node:fs').statfsSync(require('node:os').homedir()),mb=n=>Math.floor(n*s.bsize/1024/1024);
console.log('@@orca-disk-probe:begin@@'+JSON.stringify({diskFreeMb:mb(s.bavail),diskTotalMb:mb(s.blocks)})+'@@orca-disk-probe:end@@');
`.replaceAll('\n', '')
export const diskCommand = (): string => nodeCommand(DISK_SCRIPT)
const localDisk = (): Disk => {
  const { bavail, blocks, bsize } = statfsSync(homedir())
  const mb = (count: number): number => Math.floor((count * bsize) / 1024 / 1024)
  return { diskFreeMb: mb(bavail), diskTotalMb: mb(blocks) }
}

const sizeMb = (value: Json | undefined): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null

// `orca diagnostics memory` にディスクは無いので、相手の Orca にあるリポジトリで端末を一時的に開いて測る。何も書かない。
// 一覧の先頭の checkout は相手から消えていることがあるので、確かめて任せているものを先に使う。
// この端末は、端末も Orca も使わずに直接読む
export const measureDisk = (environment: string): { disk: Disk } | { error: string } => {
  if (environment === LOCAL_HOST) return { disk: localDisk() }
  const paired = pairedMachine(environment)
  if ('error' in paired) return paired
  const { name } = paired
  if (!hostReachable(environment)) return { error: `${name} につながりません` }
  const listed = listRemoteRepos(environment)
  if (!listed) return { error: `${name} のリポジトリの一覧を読めません` }
  const remote = readRemote()
  const machine = 'error' in remote ? undefined : remote.machines.find((entry) => entry.environment === environment)
  const trusted = Object.values(machine?.repos ?? {}).flatMap((repo) => (repo.verified ? [repo.checkout] : []))
  const checkout = (listed.find((row) => trusted.includes(row.path)) ?? listed[0])?.path
  if (!checkout)
    return { error: `${name} の Orca にリポジトリがありません。端末を開く場所が無いので、ディスクを測れません` }
  const value = runProbe(
    environment,
    `path:${checkout}`,
    'orca-remote-disk',
    diskCommand(),
    DISK_MARKS,
    undefined,
    PROBE_LIMIT_MS,
  )
  const diskFreeMb = sizeMb(value?.diskFreeMb)
  const diskTotalMb = sizeMb(value?.diskTotalMb)
  if (diskFreeMb === null || diskTotalMb === null)
    return { error: `${name} のディスクを読めません。そのマシンに Node があるか確かめてください` }
  return { disk: { diskFreeMb, diskTotalMb } }
}

export const saveMachine = (input: {
  environment: string
  repo: string
  checkout: string
  // null なら、書くときの値を残す（新しいマシンは 1）
  maxParts: number | null
}): { ok: boolean; lines: string[] } => {
  const { environment, repo } = input
  const checkout = input.checkout.replace(/(?<=.)\/+$/, '')
  const lines: string[] = []
  const failed = (reason: string) => ({ ok: false, lines: [reason, ...lines] })

  // ★ Orca への登録は取り消せないので、書けない設定は登録の前に断る
  const before = readRemote()
  if ('error' in before) return failed(brokenRemote(before.error))
  const paired = pairedMachine(environment)
  if ('error' in paired) return failed(paired.error)
  const { name } = paired
  if (!hostReachable(environment)) return failed(`${name} につながりません`)
  const listed = listRemoteRepos(environment)
  if (!listed) return failed(`${name} のリポジトリの一覧を読めません`)
  const found = listed.find((row) => row.path === checkout)
  let selector = found ? `id:${found.id}` : null
  if (!selector) {
    selector = addRepo(environment, checkout)
    if (!selector) return failed(`${name} の Orca に ${checkout} を登録できません`)
    lines.push(`${name} の Orca に ${checkout} を登録しました（Orca には登録を消すコマンドがありません）`)
  }

  const tools = probeTools(environment, checkout)
  if (!tools) return failed(`${name} の端末から確かめた結果を読めません。そのマシンに Node があるか確かめてください`)
  const { orcaBin } = tools
  if (!orcaBin) return failed(`${name} に orca の実行ファイルがありません`)
  const origin = tools.origin === null ? null : repoOfUrl(tools.origin)
  if (origin !== null && origin.toLowerCase() !== repo.toLowerCase())
    return failed(`${name} の ${checkout} の origin は ${origin} で、このリポジトリ ${repo} と違います`)
  const verified = origin !== null
  if (!verified)
    lines.push(
      `注意: ${name} の ${checkout} の origin を owner/repo として読めないので、このマシンは ${repo} の振り先に出ません`,
    )
  lines.push(...toolWarnings(name, tools))

  let enabled = false
  let maxParts = input.maxParts ?? 1
  // 確かめる端末は 30 秒かかりうるので、その間の変更を消さないように読み直して書く
  const problem = updateRemote((current) => {
    enabled = current.enabled
    const old = current.machines.find((machine) => machine.environment === environment)
    maxParts = input.maxParts ?? old?.maxParts ?? 1
    const others = Object.entries(old?.repos ?? {}).filter(([key]) => key.toLowerCase() !== repo.toLowerCase())
    const machine: Machine = {
      environment,
      name,
      orcaBin,
      pluginVersion: tools.pluginVersion,
      agents: tools.agents,
      maxParts,
      repos: Object.fromEntries([...others, [repo, { selector, checkout, verified }]]),
    }
    return {
      enabled,
      machines: old ? current.machines.map((m) => (m === old ? machine : m)) : [...current.machines, machine],
    }
  })
  if (problem) return failed(problem)
  lines.push(
    `${name} に ${repo} を保存しました（verified=${verified ? 'yes' : 'no'} agents=${tools.agents.join(',') || '-'} max_parts=${maxParts}）`,
  )
  if (!enabled) lines.push('遠くの dispatch は off です。使うには orca-remote.ts enable を実行してください')
  return { ok: true, lines }
}
