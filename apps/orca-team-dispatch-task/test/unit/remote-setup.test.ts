// 遠くのマシンの設定（lib/remote-setup.ts / bin/orca-remote.ts）。RMS1〜RMS24
import { globalConfigFile } from '../../lib/config.ts'
import { candidates, diskCommand, probeTools, toolsCommand } from '../../lib/remote-setup.ts'
import { repoOfUrl } from '../../lib/setup-host.ts'
import { which } from '../../lib/sys.ts'
import { fixture } from '../lib/auto-fixture.ts'

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import type { Json, JsonObject } from '../../lib/json.ts'

const VERSION: string = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../.claude-plugin/plugin.json'), 'utf8'),
).version
const git = (path: string, ...args: string[]) => {
  const result = spawnSync('git', ['-C', path, ...args], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
}
const repository = (path: string, origin?: string) => {
  mkdirSync(path, { recursive: true })
  git(path, 'init', '-q')
  if (origin) git(path, 'remote', 'add', 'origin', origin)
}
const other = {
  environment: 'env-2',
  name: 'Old Server',
  orcaBin: '/old/orca',
  pluginVersion: '1.0.0',
  agents: ['claude'],
  maxParts: 3,
  repos: { 'acme/app': { selector: 'id:z', checkout: '/old/app', verified: true } },
}
const rows = (...entries: [string, string, string][]) => ({
  ok: true,
  result: {
    repos: entries.map(([id, path, repo]) => ({
      id,
      path,
      gitRemoteIdentity: { canonicalKey: `github.com/${repo}` },
    })),
  },
})
const prepare = () => {
  const f = fixture()
  process.env.ORCA_AUTO_PROBE_INTERVAL_MS = '0'
  const root = join(f.dir, 'app')
  repository(root, 'git@github.com:acme/app.git')
  const respond = (key: string, value: Json) => f.respond(key, value, f.orca)
  respond('host_list', {
    ok: true,
    result: {
      hosts: [
        { id: 'local', name: 'local', machineName: 'Parent', kind: 'local' },
        { id: 'env-1', name: 'Mac 2', kind: 'environment' },
      ],
    },
  })
  respond('status', { ok: true, result: { runtime: { reachable: true } } })
  respond('repo_list', rows(['r1', '/far/app', 'acme/app'], ['r2', '/far/api', 'other/api']))
  respond('terminal_create', { ok: true, result: { terminal: { handle: 'term_r' } } })
  const tools = (over: JsonObject = {}) => {
    const value = {
      node: '22.18.0',
      orcaBin: '/far/orca',
      agents: ['claude', 'codex'],
      pluginVersion: VERSION,
      origin: 'https://github.com/acme/app.git',
      ...over,
    }
    respond('terminal_read', {
      ok: true,
      result: { terminal: { tail: [`@@orca-remote-probe:begin@@${JSON.stringify(value)}@@orca-remote-probe:end@@`] } },
    })
  }
  tools()
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [join(f.plugin, 'bin/orca-remote.ts'), ...args, '--repo-root', root], {
      encoding: 'utf8',
    })
  const save = (checkout = '/far/app', maxParts = '2') =>
    cli('save', '--environment', 'env-1', '--checkout', checkout, '--max-parts', maxParts)
  const write = (value: Json) => {
    mkdirSync(join(f.dir, 'config'), { recursive: true })
    writeFileSync(globalConfigFile(), JSON.stringify(value))
  }
  const bytes = () => readFileSync(globalConfigFile(), 'utf8')
  const config = () => JSON.parse(bytes())
  const cleanup = () => {
    Reflect.deleteProperty(process.env, 'ORCA_AUTO_PROBE_INTERVAL_MS')
    f.cleanup()
  }
  return { f, root, respond, tools, cli, save, write, bytes, config, cleanup }
}

const executable = (file: string, body: string) => {
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
}
// 確かめるスクリプトを走らせる環境。PATH は node と git と置いた agent だけにし、この端末の claude / codex を見せない。
// ログインシェルのスタブは呼ばれた command を log に残し、login の agent を足した PATH で走らせる
const machineEnv = (dir: string, inherited: string[], login: string[], hang = false) => {
  const path = join(dir, 'path')
  const profile = join(dir, 'login-path')
  for (const [target, agents] of [
    [path, inherited],
    [profile, login],
  ] as const) {
    mkdirSync(target, { recursive: true })
    for (const agent of agents) executable(join(target, agent), 'exit 0')
  }
  const git = which('git')
  assert.ok(git)
  symlinkSync(process.execPath, join(path, 'node'))
  symlinkSync(git, join(path, 'git'))
  const log = join(dir, 'login.log')
  const shell = join(dir, 'login-shell')
  executable(
    shell,
    `[ "$1" = -l ] && [ "$2" = -c ] || exit 2
printf '%s\\n' "$3" >> '${log}'
${hang ? '/bin/sleep 20' : ''}
PATH="$PATH:${profile}"
eval "$3"`,
  )
  const env = { ...process.env, PATH: path, HOME: join(dir, 'home'), SHELL: shell, ORCA_CLI_COMMAND: '/far/orca' }
  const logins = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])
  return { env, logins }
}
const probeLocally = (checkout: string, env: NodeJS.ProcessEnv, cwd?: string) => {
  const result = spawnSync('/bin/sh', ['-c', toolsCommand(checkout)], { encoding: 'utf8', env, cwd })
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /SECRET/)
  const match = result.stdout.match(/@@orca-remote-probe:begin@@(.+)@@orca-remote-probe:end@@/)
  assert.ok(match?.[1], result.stdout)
  return JSON.parse(match[1])
}

test('RMS1 save records a verified entry and keeps enabled, other machines and other repositories', () => {
  const t = prepare()
  try {
    const api = { selector: 'id:r2', checkout: '/far/api', verified: false }
    const mine = { ...other, environment: 'env-1', name: 'Before', repos: { 'other/api': api } }
    t.write({ custom: 1, remote: { enabled: false, machines: [other, mine] } })
    const r = t.save()
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.deepEqual(t.config(), {
      custom: 1,
      remote: {
        enabled: false,
        machines: [
          other,
          {
            environment: 'env-1',
            name: 'Mac 2',
            orcaBin: '/far/orca',
            pluginVersion: VERSION,
            agents: ['claude', 'codex'],
            maxParts: 2,
            repos: { 'other/api': api, 'acme/app': { selector: 'id:r1', checkout: '/far/app', verified: true } },
          },
        ],
      },
    })
    assert.match(r.stdout, /Mac 2 に acme\/app を保存しました（verified=yes agents=claude,codex max_parts=2）/)
    assert.match(r.stdout, /orca-remote\.ts enable/)
    assert.doesNotMatch(r.stdout, /注意|登録しました/)
    assert.doesNotMatch(t.f.calls(t.f.orca), /repo add/)
    assert.match(t.f.calls(t.f.orca), /terminal create --environment env-1 --worktree path:\/far\/app /)
  } finally {
    t.cleanup()
  }
})

test('RMS2 an origin with an SSH alias is verified', () => {
  const t = prepare()
  try {
    t.tools({ origin: 'git@github.com.work:Acme/App.git' })
    t.write({ remote: { enabled: true, machines: [] } })
    const r = t.save()
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.equal(t.config().remote.machines[0].repos['acme/app'].verified, true)
    assert.doesNotMatch(r.stdout, /orca-remote\.ts enable/)
  } finally {
    t.cleanup()
  }
})

test('RMS3 another origin exits 1 naming both repositories and leaves the file byte for byte', () => {
  const t = prepare()
  try {
    t.write({ remote: { enabled: true, machines: [other] } })
    const before = t.bytes()
    t.tools({ origin: 'https://github.com/other/api.git' })
    const r = t.save()
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stderr, /origin は other\/api で、このリポジトリ acme\/app と違います/)
    assert.doesNotMatch(r.stdout + r.stderr, /https:/)
    assert.equal(t.bytes(), before)
  } finally {
    t.cleanup()
  }
})

test('RMS4 an unreadable origin is saved unverified and says it is not offered', () => {
  const t = prepare()
  try {
    for (const origin of [null, '/srv/git/app.git']) {
      t.tools({ origin })
      const r = t.save()
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.match(r.stdout, /acme\/app の振り先に出ません/)
      assert.match(r.stdout, /verified=no/)
      assert.doesNotMatch(r.stdout, /srv/)
      assert.equal(t.config().remote.machines[0].repos['acme/app'].verified, false)
    }
  } finally {
    t.cleanup()
  }
})

test('RMS5 the probe terminal is closed after success, a failed read and a timeout', () => {
  const t = prepare()
  try {
    const closes = () => t.f.calls(t.f.orca).match(/terminal close --environment env-1 --terminal term_r/g)?.length
    assert.equal(probeTools('env-1', '/far/app')?.orcaBin, '/far/orca')
    assert.equal(closes(), 1)
    writeFileSync(join(t.f.orca, 'terminal_read.rc'), '1')
    assert.equal(probeTools('env-1', '/far/app'), null)
    assert.equal(closes(), 2)
    writeFileSync(join(t.f.orca, 'terminal_read.rc'), '0')
    t.respond('terminal_read', { ok: true, result: { terminal: { tail: ['still running'] } } })
    const r = t.save()
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stderr, /確かめた結果を読めません/)
    assert.equal(closes(), 3)
    assert.equal(existsSync(globalConfigFile()), false)
  } finally {
    t.cleanup()
  }
})

test('RMS6 usage errors exit 2 before any Orca call', () => {
  const t = prepare()
  try {
    for (const args of [
      ['save', '--environment', 'env-1', '--checkout', '/far/app', '--max-parts', '5'],
      ['save', '--environment', 'env-1', '--checkout', '/far/app', '--max-parts', '0'],
      ['save', '--environment', 'env-1', '--checkout', '/far/app'],
      ['save', '--environment', 'env-1', '--checkout', 'far/app', '--max-parts', '1'],
      ['save', '--checkout', '/far/app', '--max-parts', '1'],
      ['probe'],
      ['remove'],
      ['remove', '--environment', 'env-1', '--repo', 'app'],
      ['repos'],
      ['assign', '--environment', 'env-1', '--repo', 'acme', '--checkout', '/far/app'],
      ['assign', '--environment', 'env-1', '--repo', 'acme/app', '--checkout', 'far/app'],
      ['assign', '--environment', 'env-1', '--checkout', '/far/app'],
      ['list', '--environment', 'env-1'],
      ['bogus'],
    ]) {
      const r = t.cli(...args)
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`)
    }
    assert.equal(t.f.calls(t.f.orca), '')
  } finally {
    t.cleanup()
  }
})

test('RMS7 a second save of the same machine replaces only the row of that repository', () => {
  const t = prepare()
  try {
    const api = { selector: 'id:r2', checkout: '/far/api', verified: true }
    const old = { selector: 'id:old', checkout: '/far/old', verified: true }
    t.write({
      remote: {
        enabled: true,
        machines: [{ ...other, environment: 'env-1', repos: { 'Acme/App': old, 'other/api': api } }],
      },
    })
    assert.equal(t.save().status, 0)
    assert.equal(t.save('/far/app/', '4').status, 0)
    const { machines } = t.config().remote
    assert.equal(machines.length, 1)
    assert.equal(machines[0].maxParts, 4)
    assert.deepEqual(machines[0].repos, {
      'other/api': api,
      'acme/app': { selector: 'id:r1', checkout: '/far/app', verified: true },
    })
    assert.doesNotMatch(t.f.calls(t.f.orca), /repo add/)
  } finally {
    t.cleanup()
  }
})

test('RMS18 limit keeps a maximum per machine outside remote, and auto or remove drops it', () => {
  const t = prepare()
  try {
    t.write({ review_mode: 'on', remote: { enabled: true, machines: [other] } })
    const before = t.config()
    const limit = (max: string, environment = 'env-2') =>
      t.cli('limit', '--environment', environment, '--max-workers', max)
    for (const bad of ['0', '100', '1.5', 'many']) assert.equal(limit(bad).status, 2, bad)
    assert.equal(limit('3', 'env-9').status, 1)
    assert.deepEqual(t.config(), before)
    assert.equal(limit('3').status, 0)
    assert.deepEqual(t.config(), { ...before, machine_max_workers: { 'env-2': 3 } })
    // 登録し直し（save）は最大を消さない
    assert.equal(t.save().status, 0)
    assert.deepEqual(t.config().machine_max_workers, { 'env-2': 3 })
    assert.equal(limit('auto').status, 0)
    assert.equal(t.config().machine_max_workers, undefined)
    limit('4')
    assert.equal(t.cli('remove', '--environment', 'env-2').status, 0)
    assert.equal(t.config().machine_max_workers, undefined)
  } finally {
    t.cleanup()
  }
})

test('RMS19 repos lists what both machines have plus what is already assigned, and opens no terminal', () => {
  const t = prepare()
  try {
    const near = rows(['l1', '/me/app', 'Acme/App'], ['l2', '/me/only', 'acme/only'], ['l3', '/me/two', 'acme/two'])
    const far = rows(['r1', '/far/app', 'acme/app'], ['r2', '/far/two', 'acme/two'], ['r3', '/far/two-b', 'acme/two'])
    t.f.put(join(t.f.dir, 'near'), near)
    t.f.put(join(t.f.dir, 'far'), far)
    t.f.hook(
      'repo_list',
      `case "$*" in *--environment*) f=far;; *) f=near;; esac; cp '${t.f.dir}'/$f '${t.f.orca}/repo_list'`,
      t.f.orca,
    )
    const gone = { selector: 'id:x', checkout: '/far/gone', verified: true }
    // origin を確かめられなかった登録は、選び直せる
    const two = { selector: 'id:r3', checkout: '/far/two-b', verified: false }
    t.write({
      remote: {
        enabled: true,
        machines: [{ ...other, environment: 'env-1', repos: { 'acme/gone': gone, 'acme/two': two } }],
      },
    })
    const before = t.bytes()
    const r = t.cli('repos', '--environment', 'env-1')
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), [
      { repo: 'acme/gone', checkout: '/far/gone', assigned: true, ambiguous: false },
      { repo: 'acme/two', checkout: '/far/two-b', assigned: false, ambiguous: true },
      { repo: 'Acme/App', checkout: '/far/app', assigned: false, ambiguous: false },
    ])
    assert.doesNotMatch(t.f.calls(t.f.orca), /terminal |repo add/)
    assert.equal(t.bytes(), before)
    t.respond('status', { ok: true, result: {} })
    const away = t.cli('repos', '--environment', 'env-1')
    assert.equal(away.status, 1)
    assert.match(away.stderr, /つながりません/)
  } finally {
    t.cleanup()
  }
})

test('RMS20 assign adds one repository by name and keeps max parts, and remove --repo drops only that one', () => {
  const t = prepare()
  try {
    const assign = (repo: string, checkout: string) =>
      t.cli('assign', '--environment', 'env-1', '--repo', repo, '--checkout', checkout)
    assert.equal(assign('acme/app', '/far/app').status, 0)
    assert.equal(t.config().remote.machines[0].maxParts, 1)
    assert.equal(t.save('/far/app', '3').status, 0)
    // 親の repo-root（acme/app）ではなく、名前で指したリポジトリと origin を照合する
    const wrong = assign('other/api', '/far/api')
    assert.equal(wrong.status, 1)
    assert.match(wrong.stderr, /このリポジトリ other\/api と違います/)
    t.tools({ origin: 'https://github.com/other/api.git' })
    assert.equal(assign('other/api', '/far/api').status, 0)
    const [machine] = t.config().remote.machines
    assert.equal(machine.maxParts, 3)
    // 失敗の理由は、注意より先に出す（パネルは最初の行だけを見せる）
    t.tools({ origin: 'https://github.com/other/api.git', pluginVersion: '1.0.0' })
    const file = globalConfigFile()
    t.f.hook('terminal_read', `printf '{' > '${file}'`, t.f.orca)
    const saved = t.bytes()
    const broken = assign('other/api', '/far/api')
    assert.equal(broken.status, 1)
    assert.match(broken.stderr.split('\n')[0] ?? '', /remote を読めません/)
    assert.match(broken.stderr, /プラグインは 1\.0\.0/)
    writeFileSync(file, saved)
    assert.deepEqual(Object.keys(machine.repos), ['acme/app', 'other/api'])
    const drop = () => t.cli('remove', '--environment', 'env-1', '--repo', 'Other/API')
    assert.equal(t.cli('limit', '--environment', 'env-1', '--max-workers', '2').status, 0)
    assert.equal(drop().status, 0)
    assert.deepEqual(Object.keys(t.config().remote.machines[0].repos), ['acme/app'])
    assert.deepEqual(t.config().machine_max_workers, { 'env-1': 2 })
    assert.equal(drop().status, 1)
  } finally {
    t.cleanup()
  }
})

const diskReply = (value: Json) => ({
  ok: true,
  result: { terminal: { tail: [`@@orca-disk-probe:begin@@${JSON.stringify(value)}@@orca-disk-probe:end@@`] } },
})
const GOOD_DISK = { diskFreeMb: 215040, diskTotalMb: 1024000 }

test('RMS21 disk prints the measured size, prefers an assigned checkout, and always closes the terminal', () => {
  const p = prepare()
  try {
    p.respond('terminal_read', diskReply(GOOD_DISK))
    const first = p.cli('disk', '--environment', 'env-1')
    assert.equal(first.status, 0, first.stderr)
    assert.deepEqual(JSON.parse(first.stdout), GOOD_DISK)
    assert.match(p.f.calls(p.f.orca), /terminal create .*--worktree path:\/far\/app --title orca-remote-disk/)
    assert.match(p.f.calls(p.f.orca), /terminal close --environment env-1 --terminal term_r/)
    assert.ok(!existsSync(globalConfigFile()))
    const repos = { 'other/api': { selector: 'id:r2', checkout: '/far/api', verified: true } }
    p.write({ remote: { enabled: true, machines: [{ ...other, environment: 'env-1', repos }] } })
    const before = p.bytes()
    assert.equal(p.cli('disk', '--environment', 'env-1').status, 0)
    assert.match(p.f.calls(p.f.orca), /--worktree path:\/far\/api --title orca-remote-disk/)
    assert.equal(p.bytes(), before)
  } finally {
    p.cleanup()
  }
})
test('RMS22 disk gives the reason first and opens no terminal it cannot use', () => {
  const p = prepare()
  try {
    const broken: JsonObject[] = [
      { diskFreeMb: null, diskTotalMb: null },
      { diskFreeMb: -1, diskTotalMb: 10 },
      { diskFreeMb: 1 },
    ]
    for (const value of broken) {
      p.respond('terminal_read', diskReply(value))
      const bad = p.cli('disk', '--environment', 'env-1')
      assert.equal(bad.status, 1)
      assert.match(bad.stderr.split('\n')[0] ?? '', /Mac 2 のディスクを読めません/)
    }
    const closed = p.f.calls(p.f.orca).match(/terminal close/g)?.length
    assert.equal(closed, 3)
    p.respond('repo_list', rows())
    assert.match(p.cli('disk', '--environment', 'env-1').stderr, /Mac 2 の Orca にリポジトリがありません/)
    p.respond('status', { ok: true, result: { runtime: { reachable: false } } })
    assert.match(p.cli('disk', '--environment', 'env-1').stderr, /Mac 2 につながりません/)
    assert.equal(p.cli('disk').status, 2)
    assert.equal(p.f.calls(p.f.orca).match(/terminal create/g)?.length, 3)
  } finally {
    p.cleanup()
  }
})
test('RMS23 the disk script reads the disk of the home directory', () => {
  const result = spawnSync('/bin/sh', ['-c', diskCommand()], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const value = JSON.parse(result.stdout.match(/@@orca-disk-probe:begin@@(.+)@@orca-disk-probe:end@@/)?.[1] ?? '')
  assert.ok(Number.isInteger(value.diskFreeMb) && Number.isInteger(value.diskTotalMb))
  assert.ok(value.diskFreeMb >= 0 && value.diskTotalMb >= value.diskFreeMb)
})
test('RMS24 disk of this machine is read directly, without a terminal or Orca', () => {
  const p = prepare()
  try {
    const mine = p.cli('disk', '--environment', 'local')
    assert.equal(mine.status, 0, mine.stderr)
    const { diskFreeMb, diskTotalMb } = JSON.parse(mine.stdout)
    assert.ok(Number.isInteger(diskFreeMb) && diskFreeMb >= 0 && diskTotalMb >= diskFreeMb)
    assert.equal(p.f.calls(p.f.orca), '')
  } finally {
    p.cleanup()
  }
})
test('RMS8 probe prints the candidates and neither writes, registers nor opens a terminal', () => {
  const t = prepare()
  try {
    const r = t.cli('probe', '--environment', 'env-1')
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.equal(r.stdout, 'reachable=yes\ncheckout=/far/app selector=id:r1\n')
    assert.deepEqual(candidates('env-1', 'ACME/App'), [{ selector: 'id:r1', checkout: '/far/app' }])
    assert.doesNotMatch(t.f.calls(t.f.orca), /terminal |repo add/)
    assert.equal(existsSync(globalConfigFile()), false)
    writeFileSync(join(t.f.orca, 'repo_list.rc'), '1')
    assert.equal(candidates('env-1', 'acme/app'), null)
    const unreadable = t.cli('probe', '--environment', 'env-1')
    assert.equal(unreadable.status, 1, unreadable.stdout + unreadable.stderr)
    assert.match(unreadable.stderr, /リポジトリの一覧を読めません/)
    t.respond('status', { ok: true, result: {} })
    const away = t.cli('probe', '--environment', 'env-1')
    assert.equal(away.status, 0, away.stdout + away.stderr)
    assert.equal(away.stdout, 'reachable=no\n')
  } finally {
    t.cleanup()
  }
})

test('RMS8b probe refuses an id that is not a paired machine before asking it anything', () => {
  const t = prepare()
  try {
    const refused = (environment: string, reason: RegExp) => {
      writeFileSync(join(t.f.orca, 'calls.log'), '')
      const r = t.cli('probe', '--environment', environment)
      assert.equal(r.status, 1, `${environment}: ${r.stdout}${r.stderr}`)
      assert.equal(r.stdout, '')
      assert.match(r.stderr, reason)
      assert.doesNotMatch(t.f.calls(t.f.orca), /^(status|repo) /m)
    }
    refused('env-9', /ペアリングしたマシン env-9 はありません/)
    refused('local', /ペアリングしたマシン local はありません/)
    writeFileSync(join(t.f.orca, 'host_list.rc'), '1')
    refused('env-1', /マシンの一覧を読めません/)
  } finally {
    t.cleanup()
  }
})

test('RMS9 the probe script reads the tools with the checkout as data and hides the user info of origin', () => {
  const t = prepare()
  try {
    const home = join(t.f.dir, 'home')
    const profile = join(t.f.dir, 'profile')
    const { env } = machineEnv(t.f.dir, [], ['codex'])
    const installed = (dir: string, version: string) => {
      mkdirSync(join(dir, 'plugins'), { recursive: true })
      writeFileSync(
        join(dir, 'plugins/installed_plugins.json'),
        JSON.stringify({
          plugins: {
            'orca-team-dispatch-task@yui-cc-plugins': [
              { scope: 'project', version: '0.0.1' },
              { scope: 'user', version },
            ],
          },
        }),
      )
    }
    installed(join(home, '.claude'), '1.2.3')
    // checkout がシェルの文に届けば、走らせた場所に pwned ができる。名前の中の / は、入れ子のディレクトリになる
    const checkout = join(t.f.dir, `it's $(/usr/bin/touch pwned) "x"`)
    repository(checkout, 'https://x-access-token:SECRET@github.com/acme/app.git')
    const run = () => probeLocally(checkout, { ...env, CLAUDE_CONFIG_DIR: profile }, t.f.dir)
    const first = run()
    assert.equal(existsSync(join(t.f.dir, 'pwned')), false)
    assert.deepEqual(first, {
      node: process.versions.node,
      orcaBin: '/far/orca',
      agents: ['codex'],
      pluginVersion: '1.2.3',
      origin: 'https://github.com/acme/app.git',
    })
    installed(profile, '4.5.6')
    for (const [origin, shown] of [
      ['git@github.com.work:acme/app.git', 'git@github.com.work:acme/app.git'],
      ['ssh://git:SECRET@github.com/acme/app.git', 'ssh://github.com/acme/app.git'],
    ] as const) {
      git(checkout, 'remote', 'set-url', 'origin', origin)
      const value = run()
      assert.equal(value.pluginVersion, '4.5.6')
      assert.equal(value.origin, shown)
      assert.equal(repoOfUrl(value.origin), 'acme/app')
    }
    git(checkout, 'remote', 'remove', 'origin')
    assert.equal(run().origin, null)
  } finally {
    t.cleanup()
  }
})

test('RMS10 list shows paired machines and configured machines Orca no longer lists', () => {
  const t = prepare()
  try {
    const empty = t.cli('list')
    assert.equal(empty.status, 0, empty.stderr)
    assert.equal(empty.stdout, 'enabled=no\nenvironment=env-1 configured=no name=Mac 2\n')
    t.write({ remote: { enabled: true, machines: [other] } })
    assert.equal(
      t.cli('list').stdout,
      'enabled=yes\nenvironment=env-1 configured=no name=Mac 2\nenvironment=env-2 configured=yes name=Old Server\n',
    )
    writeFileSync(join(t.f.orca, 'host_list.rc'), '1')
    const r = t.cli('list')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /マシンの一覧を読めません/)
    assert.equal(r.stdout, '')
  } finally {
    t.cleanup()
  }
})

test('RMS11 enable, disable and remove change only what they name', () => {
  const t = prepare()
  try {
    const on = t.cli('enable')
    assert.equal(on.status, 0, on.stdout + on.stderr)
    assert.match(on.stdout, /マシンはまだ登録されていません/)
    assert.deepEqual(t.config(), { remote: { enabled: true, machines: [] } })
    const second = { ...other, environment: 'env-3', name: 'Kept' }
    const repos = { ...other.repos, 'other/api': { selector: 'id:y', checkout: '/old/api', verified: false } }
    t.write({ custom: 1, remote: { enabled: true, machines: [{ ...other, repos }, second] } })
    assert.equal(t.cli('disable').status, 0)
    assert.equal(t.config().remote.enabled, false)
    const gone = t.cli('remove', '--environment', 'env-2')
    assert.equal(gone.status, 0, gone.stdout + gone.stderr)
    assert.equal(gone.stdout, 'Old Server を削除しました（acme/app, other/api）\n')
    assert.deepEqual(t.config(), { custom: 1, remote: { enabled: false, machines: [second] } })
    const before = t.bytes()
    const absent = t.cli('remove', '--environment', 'env-2')
    assert.equal(absent.status, 1)
    assert.match(absent.stderr, /env-2 は設定にありません/)
    assert.equal(t.bytes(), before)
  } finally {
    t.cleanup()
  }
})

test('RMS12 a broken remote refuses every write and nothing is registered', () => {
  const t = prepare()
  try {
    t.write({ remote: { enabled: 'yes', machines: [] } })
    const before = t.bytes()
    for (const args of [
      ['save', '--environment', 'env-1', '--checkout', '/far/new', '--max-parts', '1'],
      ['remove', '--environment', 'env-1'],
      ['enable'],
      ['disable'],
      ['list'],
    ]) {
      const r = t.cli(...args)
      assert.equal(r.status, 1, `${args[0]}: ${r.stdout}${r.stderr}`)
      assert.match(r.stderr, /remote\.enabled は true か false にしてください/)
    }
    assert.equal(t.bytes(), before)
    assert.doesNotMatch(t.f.calls(t.f.orca), /repo add|terminal create/)
  } finally {
    t.cleanup()
  }
})

test('RMS13 save refuses machines it cannot use and warns about the ones it can', () => {
  const t = prepare()
  try {
    const unlisted = t.cli('save', '--environment', 'env-9', '--checkout', '/far/app', '--max-parts', '1')
    assert.equal(unlisted.status, 1)
    assert.match(unlisted.stderr, /env-9 はありません/)
    t.respond('status', { ok: true, result: {} })
    const away = t.save()
    assert.equal(away.status, 1)
    assert.match(away.stderr, /つながりません/)
    t.respond('status', { ok: true, result: { runtime: { reachable: true } } })
    t.tools({ orcaBin: null })
    const bare = t.save()
    assert.equal(bare.status, 1)
    assert.match(bare.stderr, /orca の実行ファイルがありません/)
    assert.equal(existsSync(globalConfigFile()), false)

    // 登録してから失敗しても、登録した事実は言う
    t.respond('repo_add', { ok: true, result: { repo: { id: 'new' } } })
    const registered = t.save('/far/new')
    assert.equal(registered.status, 1)
    assert.match(registered.stderr, /\/far\/new を登録しました/)
    assert.match(t.f.calls(t.f.orca), /repo add --environment env-1 --path \/far\/new --json/)

    t.tools({ node: '22.17.0', pluginVersion: '', agents: [] })
    const warned = t.save('/far/new')
    assert.equal(warned.status, 0, warned.stdout + warned.stderr)
    assert.match(warned.stdout, /登録しました/)
    assert.match(warned.stdout, /Node は 22\.17\.0 です/)
    assert.match(warned.stdout, /プラグインがありません/)
    assert.match(warned.stdout, /どのタスクも出ません/)
    assert.equal(t.config().remote.machines[0].repos['acme/app'].selector, 'id:new')
    t.tools({ node: '24.0.0', pluginVersion: '0.0.1' })
    const stale = t.save()
    assert.equal(stale.stdout.match(/注意/g)?.length, 1, stale.stdout)
    assert.match(stale.stdout, new RegExp(`0\\.0\\.1 で、このマシン（${VERSION.replaceAll('.', '\\.')}）と違います`))
  } finally {
    t.cleanup()
  }
})

test('RMS14 a change made while the probe runs survives the save', () => {
  const t = prepare()
  try {
    t.write({ remote: { enabled: false, machines: [] } })
    const meanwhile = JSON.stringify({ remote: { enabled: true, machines: [other] } })
    t.f.hook('terminal_read', `printf '%s' '${meanwhile}' > '${globalConfigFile()}'`, t.f.orca)
    const r = t.save()
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const { remote } = t.config()
    assert.equal(remote.enabled, true)
    assert.deepEqual(
      remote.machines.map((m: { environment: string }) => m.environment),
      ['env-2', 'env-1'],
    )
  } finally {
    t.cleanup()
  }
})

test('RMS15 agents in the inherited PATH are found without calling the login shell', () => {
  const t = prepare()
  try {
    const { env, logins } = machineEnv(t.f.dir, ['codex', 'claude'], [])
    assert.deepEqual(probeLocally(t.root, env).agents, ['claude', 'codex'])
    assert.deepEqual(logins(), [])
  } finally {
    t.cleanup()
  }
})

test('RMS16 the login shell is asked once for the missing agents only', () => {
  const t = prepare()
  try {
    const both = machineEnv(join(t.f.dir, 'both'), [], ['claude', 'codex'])
    assert.deepEqual(probeLocally(t.root, both.env).agents, ['claude', 'codex'])
    assert.equal(both.logins().length, 1)
    const one = machineEnv(join(t.f.dir, 'one'), ['codex'], ['claude'])
    assert.deepEqual(probeLocally(t.root, one.env).agents, ['claude', 'codex'])
    assert.equal(one.logins().length, 1)
    assert.doesNotMatch(one.logins().join(), /codex/)
  } finally {
    t.cleanup()
  }
})

test('RMS17 a hanging login shell is given up and the agents of PATH are still printed', () => {
  const t = prepare()
  try {
    const { env, logins } = machineEnv(t.f.dir, ['claude'], ['codex'], true)
    const started = Date.now()
    assert.deepEqual(probeLocally(t.root, env).agents, ['claude'])
    const elapsed = Date.now() - started
    assert.ok(elapsed < 10_000, `${elapsed}ms`)
    assert.equal(logins().length, 1)
  } finally {
    t.cleanup()
  }
})
