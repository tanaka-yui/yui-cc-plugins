import { globalConfigFile } from '../../lib/config.ts'
import { readJson } from '../../lib/fs.ts'
import {
  type Machine,
  type MachineRepo,
  machineRepo,
  parseRemote,
  type RemoteConfig,
  readRemote,
  writeRemote,
} from '../../lib/remote-config.ts'
import { originRepo, repoOfUrl } from '../../lib/setup-host.ts'

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import type { JsonObject } from '../../lib/json.ts'

const home = mkdtempSync(join(tmpdir(), 'remote-config-'))
process.env.ORCA_DISPATCH_CONFIG_HOME = home
after(() => rmSync(home, { recursive: true, force: true }))

const repoEntry: MachineRepo = { selector: 'id:repo-1', checkout: '/x', verified: true }
const base: Machine = {
  environment: 'env-1',
  name: 'Mac 2',
  orcaBin: '/opt/orca',
  pluginVersion: '',
  agents: ['claude', 'codex'],
  maxParts: 2,
  repos: {},
}
const machine = <T extends JsonObject>(overrides?: T) => ({ ...base, ...overrides })
const ok = (value: RemoteConfig | { error: string }): RemoteConfig => {
  assert.ok(!('error' in value), JSON.stringify(value))
  return value
}

test('RMC1 a missing remote is off, and maxParts defaults to 1', () => {
  assert.deepEqual(parseRemote(undefined), { enabled: false, machines: [] })
  const { maxParts, ...rest } = machine()
  assert.equal(ok(parseRemote({ enabled: true, machines: [rest] })).machines[0]?.maxParts, 1)
})
test('RMC2 rejects a broken shape instead of dropping the machine', () => {
  for (const bad of [
    'x',
    { enabled: 'yes', machines: [] },
    { enabled: true, machines: {} },
    { enabled: true, machines: [machine({ maxParts: 5 })] },
    { enabled: true, machines: [machine({ maxParts: 0 })] },
    { enabled: true, machines: [machine(), machine()] }, // environment の重複
    { enabled: true, machines: [machine({ orcaBin: '' })] },
    { enabled: true, machines: [machine({ agents: 'codex' })] },
    {
      enabled: true,
      machines: [machine({ repos: { 'o/r': { selector: 'path:/x', checkout: '/x', verified: true } } })],
    },
  ])
    assert.ok('error' in parseRemote(bad), JSON.stringify(bad))
})
test('RMC3 writeRemote keeps every other key and refuses an unreadable file', () => {
  writeFileSync(globalConfigFile(), JSON.stringify({ review_mode: 'on', custom: { a: 1 } }))
  assert.equal(writeRemote({ enabled: true, machines: [] }), '')
  assert.deepEqual(readJson(globalConfigFile()), {
    review_mode: 'on',
    custom: { a: 1 },
    remote: { enabled: true, machines: [] },
  })
  for (const broken of ['{broken', '[1]']) {
    writeFileSync(globalConfigFile(), broken)
    assert.notEqual(writeRemote({ enabled: true, machines: [] }), '')
    assert.equal(readFileSync(globalConfigFile(), 'utf8'), broken)
  }
})
test('RMC4 finds the repository through ssh aliases and case differences', () => {
  for (const url of [
    'git@github.com:Tanaka-Yui/App.git',
    'git@github.com.work:Tanaka-Yui/App.git',
    'https://github.com/Tanaka-Yui/App',
    'ssh://git@github.com/Tanaka-Yui/App.git/',
  ])
    assert.equal(repoOfUrl(url), 'Tanaka-Yui/App')
  assert.equal(repoOfUrl(''), null)
  assert.equal(repoOfUrl('https://gitlab.example.com/group/sub/app.git'), null)
  assert.ok(machineRepo(machine({ repos: { 'tanaka-yui/app': repoEntry } }), 'Tanaka-Yui/App'))
  assert.equal(machineRepo(machine(), 'Tanaka-Yui/App'), null)
})
test('RMC5 readRemote is off without a file or key, and reports a broken file', () => {
  rmSync(globalConfigFile(), { force: true })
  assert.deepEqual(readRemote(), { enabled: false, machines: [] })
  writeFileSync(globalConfigFile(), JSON.stringify({ review_mode: 'on' }))
  assert.deepEqual(readRemote(), { enabled: false, machines: [] })
  for (const broken of ['{broken', '[1]', JSON.stringify({ remote: null })]) {
    writeFileSync(globalConfigFile(), broken)
    const read = readRemote()
    assert.ok('error' in read, broken)
    assert.ok(!read.error.includes('\n'))
  }
})
test('RMC6 writeRemote creates the directory, and readRemote returns what was written', () => {
  process.env.ORCA_DISPATCH_CONFIG_HOME = join(home, 'nested', 'config')
  try {
    const remote = { enabled: true, machines: [machine({ repos: { 'o/r': repoEntry } })] }
    assert.equal(writeRemote(remote), '')
    assert.deepEqual(readRemote(), remote)
  } finally {
    process.env.ORCA_DISPATCH_CONFIG_HOME = home
  }
})
test('RMC7 originRepo reads the origin of a checkout', () => {
  const path = mkdtempSync(join(home, 'checkout-'))
  assert.equal(originRepo(path), null)
  for (const args of [
    ['init', '-q'],
    ['remote', 'add', 'origin', 'git@github.com.work:Tanaka-Yui/App.git'],
  ])
    assert.equal(spawnSync('git', ['-C', path, ...args]).status, 0)
  assert.equal(originRepo(path), 'Tanaka-Yui/App')
})
