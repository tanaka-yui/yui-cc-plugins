import { envArgs, LOCAL_HOST, parseHosts } from './auto-hosts.ts'
import { asArray, asObject, asString, get, parseJson } from './json.ts'
import { type OrcaResult, receiptArray, receiptOk, runOrca } from './orca.ts'
import { availableMemoryMb, envCount, run, sleepSeconds } from './sys.ts'

import { existsSync, readdirSync, readFileSync, realpathSync, statfsSync } from 'node:fs'
import { availableParallelism, homedir, hostname, totalmem } from 'node:os'
import { isAbsolute, join } from 'node:path'

import type { HostSpec } from './auto-hosts.ts'
import type { JsonObject } from './json.ts'

const MIB = 1024 * 1024
const realPath = (path: string): string => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}
export type HostChoice = { id: string; name: string; kind: 'local' | 'environment' }
export const listHostChoices = (): HostChoice[] | null => {
  const rows = receiptArray(runOrca(['host', 'list', '--json']), 'hosts')
  return (
    rows?.flatMap((row): HostChoice[] => {
      const id = asString(get(row, 'id')),
        kind = get(row, 'kind')
      const name = kind === 'local' ? asString(get(row, 'machineName')) || hostname() : asString(get(row, 'name'))
      return id && name && (kind === 'local' || kind === 'environment') ? [{ id, name, kind }] : []
    }) ?? null
  )
}
export const hostReachable = (id: string, timeoutMs?: number): boolean => {
  const result = runOrca(['status', ...envArgs(id), '--json'], undefined, timeoutMs)
  return receiptOk(result) && get(result.json, 'result', 'runtime', 'reachable') === true
}
export const measureLocal = (now: string): HostSpec => {
  const fs = statfsSync(homedir())
  let swapTotalMb = 0
  if (process.platform === 'darwin')
    swapTotalMb = Math.floor(
      Number(/total\s*=\s*([\d.]+)M/.exec(run('sysctl', ['-n', 'vm.swapusage']).stdout)?.[1] ?? 0),
    )
  else if (process.platform === 'linux') {
    try {
      swapTotalMb = Math.floor(
        Number(/SwapTotal:\s+(\d+)/.exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? 0) / 1024,
      )
    } catch {
      /* 読めなければ 0。 */
    }
  }
  return {
    cpus: availableParallelism(),
    memoryTotalMb: Math.floor(totalmem() / MIB),
    memoryFreeMb: Math.floor(availableMemoryMb()),
    swapTotalMb,
    diskFreeMb: Math.floor((fs.bavail * fs.bsize) / MIB),
    measuredAt: now,
  }
}
export const swapWarning = (spec: HostSpec, platform: string): boolean =>
  platform !== 'darwin' && spec.swapTotalMb === 0
export type RemoteProbe = {
  spec: HostSpec | null
  orcaBin: string | null
  ghAuthOk: boolean | null
  platform: string | null
}
const PROBE_BEGIN = '@@orca-auto-probe:begin@@'
const PROBE_END = '@@orca-auto-probe:end@@'
const PROBE_SCRIPT = String.raw`
const os=require('node:os'),fs=require('node:fs'),cp=require('node:child_process');
const run=(c,a)=>{try{return cp.spawnSync(c,a,{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:15000,killSignal:'SIGKILL'})}catch{return {status:null,stdout:''}}};
const platform=os.platform(),m=1024*1024;let memoryFreeMb=Math.floor(os.freemem()/m),swapTotalMb=0;
if(platform==='darwin'){const t=run('vm_stat',[]).stdout||'',p=Number((t.match(/page size of (\d+) bytes/)||[])[1]);const n=k=>Number((t.match(new RegExp('Pages '+k+':\\s+(\\d+)\\.'))||[])[1]);const f=(n('free')+n('speculative')+n('inactive'))*p/m;if(Number.isFinite(f))memoryFreeMb=Math.floor(f);swapTotalMb=Math.floor(Number(((run('sysctl',['-n','vm.swapusage']).stdout||'').match(/total\s*=\s*([\d.]+)M/)||[])[1]||0))}
if(platform==='linux'){try{const t=fs.readFileSync('/proc/meminfo','utf8');memoryFreeMb=Math.floor(Number((t.match(/MemAvailable:\s+(\d+)/)||[])[1])/1024);swapTotalMb=Math.floor(Number((t.match(/SwapTotal:\s+(\d+)/)||[])[1]||0)/1024)}catch{}}
let diskFreeMb=null;try{const s=fs.statfsSync(os.homedir());diskFreeMb=Math.floor(s.bavail*s.bsize/m)}catch{}
const fallback='/Applications/Orca.app/Contents/Resources/bin/orca';const orcaBin=process.env.ORCA_CLI_COMMAND||(run('/bin/sh',['-c','command -v orca']).stdout||'').trim()||(fs.existsSync(fallback)?fallback:null);const gh=run('gh',['auth','status','--active','--hostname','github.com']);
console.log('@@orca-auto-probe:begin@@'+JSON.stringify({platform,cpus:os.availableParallelism(),memoryTotalMb:Math.floor(os.totalmem()/m),memoryFreeMb,swapTotalMb,diskFreeMb,orcaBin,ghAuthOk:gh.status===null?null:gh.status===0})+'@@orca-auto-probe:end@@');
`.replaceAll('\n', '')
export const probeCommand = (): string =>
  `node -e "eval(Buffer.from('${Buffer.from(PROBE_SCRIPT).toString('base64')}','base64').toString('utf8'))"`
export const PROBE_READ_ATTEMPTS = 30
// 遠くの端末でコマンドを 1 つ走らせ、目印で挟んで印字した JSON を読む。作れた端末は必ず閉じる
export const runProbe = (
  id: string,
  worktreeSelector: string,
  title: string,
  command: string,
  marks: { begin: string; end: string },
  orca: (args: string[]) => OrcaResult = runOrca,
  // 1 回の読み取りに時間のかかる回線で、読むのをやめて端末を閉じるまでの長さ
  limitMs = Number.POSITIVE_INFINITY,
): JsonObject | null => {
  const startedAt = Date.now()
  const created = orca([
    'terminal',
    'create',
    '--environment',
    id,
    '--worktree',
    worktreeSelector,
    '--title',
    title,
    '--command',
    command,
    '--json',
  ])
  const handle = receiptOk(created) ? asString(get(created.json, 'result', 'terminal', 'handle')) : null
  if (!handle) return null
  try {
    for (let attempt = 0; attempt < PROBE_READ_ATTEMPTS && Date.now() - startedAt < limitMs; attempt++) {
      const result = orca(['terminal', 'read', '--environment', id, '--terminal', handle, '--limit', '400', '--json'])
      const tail = receiptOk(result) ? asArray(get(result.json, 'result', 'terminal', 'tail')) : null
      const text = tail?.filter((line): line is string => typeof line === 'string').join('') ?? ''
      const start = text.indexOf(marks.begin),
        end = text.indexOf(marks.end, start + marks.begin.length)
      const value = start >= 0 && end >= 0 ? asObject(parseJson(text.slice(start + marks.begin.length, end))) : null
      if (value) return value
      if (attempt + 1 < PROBE_READ_ATTEMPTS) sleepSeconds(envCount('ORCA_AUTO_PROBE_INTERVAL_MS', 1000) / 1000)
    }
    return null
  } finally {
    orca(['terminal', 'close', '--environment', id, '--terminal', handle, '--json'])
  }
}
export const probeRemote = (
  id: string,
  worktreeSelector: string,
  now: string,
  title = 'orca-auto-setup',
  orca: (args: string[]) => OrcaResult = runOrca,
): RemoteProbe => {
  const empty: RemoteProbe = { spec: null, orcaBin: null, ghAuthOk: null, platform: null }
  const value = runProbe(id, worktreeSelector, title, probeCommand(), { begin: PROBE_BEGIN, end: PROBE_END }, orca)
  if (!value) return empty
  const spec = {
    cpus: value.cpus ?? null,
    memoryTotalMb: value.memoryTotalMb ?? null,
    memoryFreeMb: value.memoryFreeMb ?? null,
    swapTotalMb: value.swapTotalMb ?? null,
    diskFreeMb: value.diskFreeMb ?? null,
    measuredAt: now,
  }
  const parsed = parseHosts([{ id, name: id, lanes: 1, orcaBin: 'orca', repos: {}, spec }], {})
  return {
    spec: parsed.ok ? (parsed.hosts?.[0]?.spec ?? null) : null,
    orcaBin: asString(value.orcaBin) || null,
    ghAuthOk: typeof value.ghAuthOk === 'boolean' ? value.ghAuthOk : null,
    platform: asString(value.platform) || null,
  }
}
export const listRemoteRepos = (
  id: string,
  orca: (args: string[]) => OrcaResult = runOrca,
): Array<{ id: string; path: string; repo: string | null }> | null => {
  const rows = receiptArray(orca(['repo', 'list', ...envArgs(id), '--json']), 'repos')
  return (
    rows?.flatMap((row) => {
      const id = asString(get(row, 'id')),
        path = asString(get(row, 'path'))
      const key = asString(get(row, 'gitRemoteIdentity', 'canonicalKey'))
      return id && path ? [{ id, path, repo: key?.match(/^github\.com\/([^/\s]+\/[^/\s]+)$/)?.[1] ?? null }] : []
    }) ?? null
  )
}
export const addRepo = (id: string, path: string): string | null => {
  if (id === LOCAL_HOST && listRemoteRepos(id)?.some((r) => realPath(r.path) === realPath(path))) return `path:${path}`
  const result = runOrca(['repo', 'add', ...envArgs(id), '--path', path, '--json'])
  if (receiptOk(result)) {
    if (id === LOCAL_HOST) return `path:${path}`
    const added = asString(get(result.json, 'result', 'repo', 'id'))
    if (added) return `id:${added}`
  }
  const found = listRemoteRepos(id)?.find((r) =>
    id === LOCAL_HOST ? realPath(r.path) === realPath(path) : r.path === path,
  )
  return found ? (id === LOCAL_HOST ? `path:${path}` : `id:${found.id}`) : null
}
export const checkRemoteRepo = (id: string, selector: string, repo: string): 'match' | 'mismatch' | 'unknown' => {
  const entry = listRemoteRepos(id)?.find((r) => `id:${r.id}` === selector)
  return !entry?.repo ? 'unknown' : entry.repo.toLowerCase() === repo.toLowerCase() ? 'match' : 'mismatch'
}
const originUrl = (checkout: string): string =>
  run('git', ['-C', checkout, 'remote', 'get-url', 'origin']).stdout.trim()
const urlPath = (url: string): string => {
  let identity = url.match(/^[^@]+@[^:]+:(.+)$/)?.[1] ?? ''
  if (url.includes('://')) {
    try {
      identity = new URL(url).pathname.replace(/^\//, '')
    } catch {
      identity = ''
    }
  }
  return identity.replace(/\/$/, '').replace(/\.git$/, '')
}
export const repoOfUrl = (url: string): string | null => {
  const identity = urlPath(url)
  return /^[^/\s]+\/[^/\s]+$/.test(identity) ? identity : null
}
export const originRepo = (checkout: string): string | null => repoOfUrl(originUrl(checkout))
export const checkoutProblem = (repo: string, path: string): string | null => {
  if (!isAbsolute(path)) return 'checkout は絶対パスで入力してください'
  const git = (...args: string[]) => run('git', ['-C', path, ...args])
  const top = git('rev-parse', '--show-toplevel')
  if (top.rc !== 0) return 'git の checkout ではありません'
  if (realPath(top.stdout.trim()) !== realPath(path)) return 'checkout の一番上を入力してください'
  const origin = originUrl(path)
  if (urlPath(origin).toLowerCase() !== repo.toLowerCase()) return `origin が ${repo} ではありません: ${origin}`
  const status = git('status', '--porcelain')
  if (status.rc !== 0 || status.stdout.trim()) return '未コミットの変更があります'
  return null
}
export const repoDefaults = (checkout: string): { infra: boolean; ci: boolean } => {
  const infra = run('git', ['-C', checkout, 'ls-files', '--', '*.tf']).stdout.trim().length > 0
  const workflows = join(checkout, '.github/workflows')
  return { infra, ci: existsSync(workflows) && readdirSync(workflows).some((name) => /\.ya?ml$/.test(name)) }
}
