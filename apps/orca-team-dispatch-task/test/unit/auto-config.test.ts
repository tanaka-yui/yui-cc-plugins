import {
  intakeActiveRepos,
  intakeRepoNames,
  parseAutoConfig,
  pickSources,
  readAutoConfig,
  readIntakeRepos,
  relayAllowance,
} from '../../lib/auto-config.ts'
import { configJsonFromDraft, draftFromConfig } from '../../lib/setup-draft.ts'

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'auto-config-'))
process.env.ORCA_DISPATCH_CONFIG_HOME = dir
mkdirSync(join(dir, 'auto/main'), { recursive: true })
after(() => rmSync(dir, { recursive: true, force: true }))
const fixture = {
  version: 1,
  name: 'main',
  intakeConfig: join(dir, 'intake.json'),
  sources: [{ repo: 'acme/app', related: ['acme/app'] }],
  repos: { 'acme/app': { checkout: '/tmp/auto-checkout' } },
}
const save = (value: object) => writeFileSync(join(dir, 'auto/main/config.json'), JSON.stringify(value))
test('CF1 fills conservative defaults', () => {
  save(fixture)
  const c = readAutoConfig('main')
  assert.ok(c)
  assert.equal(c.lanes, 1)
  assert.deepEqual(c.roles, { review_mode: 'off', phase_b: 'off' })
  assert.deepEqual(c.limits, { defaultMinutes: 60, maxMinutes: 240, stallMinutes: 30 })
  assert.equal(c.repos['acme/app']?.ci, true)
  assert.equal(c.judge.effort, 'high')
  assert.equal(c.sources[0]?.pick, 'Ready')
})
test('CF2 rejects related repositories without checkout information', () => {
  save({ ...fixture, sources: [{ repo: 'acme/app', related: ['other/api'] }] })
  assert.equal(readAutoConfig('main'), null)
})
test('CF3 rejects invalid lanes and checkout paths', () => {
  for (const lanes of [0, 1.5, -1]) {
    save({ ...fixture, lanes })
    assert.equal(readAutoConfig('main'), null)
  }
  save({ ...fixture, repos: { 'acme/app': { checkout: 'relative' } } })
  assert.equal(readAutoConfig('main'), null)
})
test('CF4 intake is authoritative and orders sources; CF5 unreadable intake is empty', () => {
  save(fixture)
  const c = readAutoConfig('main')
  assert.ok(c)
  assert.deepEqual(pickSources(c), [])
  writeFileSync(fixture.intakeConfig, JSON.stringify({ repos: [{ name: 'other/api' }, { name: 'acme/app' }] }))
  assert.deepEqual(pickSources(c), ['acme/app'])
})

test('CF6 malformed nested configuration fails closed', () => {
  for (const field of ['roles', 'limits', 'judge']) {
    save({ ...fixture, [field]: 'invalid' })
    assert.equal(readAutoConfig('main'), null)
  }
})

test('AU125 source project is optional and validated', () => {
  save(fixture)
  assert.equal(readAutoConfig('main')?.sources[0]?.project, null)
  const project = { owner: 'acme', number: 3 }
  save({ ...fixture, sources: [{ ...fixture.sources[0], project }] })
  assert.deepEqual(readAutoConfig('main')?.sources[0]?.project, project)
  for (const invalid of [
    { owner: '', number: 3 },
    { owner: 'acme', number: 0 },
    { owner: 'acme', number: 1.5 },
    { owner: 'acme' },
    { owner: 3, number: 3 },
    'acme/3',
    null,
  ]) {
    save({ ...fixture, sources: [{ ...fixture.sources[0], project: invalid }] })
    assert.equal(readAutoConfig('main'), null)
  }
})

test('SU2 automation is optional and validated', () => {
  for (const automation of [undefined, null]) {
    save({ ...fixture, automation })
    assert.equal(readAutoConfig('main')?.automation, null)
  }
  for (const acceptedFingerprint of [undefined, null, 'fingerprint']) {
    save({ ...fixture, automation: { id: 'a1', acceptedFingerprint } })
    assert.deepEqual(readAutoConfig('main')?.automation, { id: 'a1', acceptedFingerprint: acceptedFingerprint ?? null })
  }
  for (const automation of [
    { id: '' },
    { id: 'a1', acceptedFingerprint: '' },
    { id: 'a1', acceptedFingerprint: 1 },
    'bad',
  ]) {
    save({ ...fixture, automation })
    assert.equal(readAutoConfig('main'), null)
  }
})

const { intakeConfig: _legacy, ...modern } = fixture
const intakeOf = (extra: object): string[] | null => {
  save({ ...modern, ...extra })
  return readAutoConfig('main')?.intakeConfigs ?? null
}
test('MI1 intakeConfigs and the legacy intakeConfig', () => {
  assert.deepEqual(intakeOf({ intakeConfigs: ['/a', '/b'] }), ['/a', '/b'])
  assert.deepEqual(intakeOf({ intakeConfigs: ['/a', '/b', '/a'] }), ['/a', '/b'])
  assert.deepEqual(intakeOf({ intakeConfig: '/a' }), ['/a'])
  assert.deepEqual(intakeOf({}), [join(homedir(), '.slack-issue-intake', 'config.json')])
  for (const extra of [
    { intakeConfig: '/a', intakeConfigs: ['/a'] },
    { intakeConfigs: [] },
    { intakeConfigs: [''] },
    { intakeConfigs: '/a' },
    { intakeConfigs: [1] },
    { intakeConfig: '' },
    { intakeConfig: 1 },
  ])
    assert.equal(intakeOf(extra), null, JSON.stringify(extra))
})
const REPOS = ['acme/x', 'acme/y', 'acme/z']
const multi = (intakeConfigs: string[], order = REPOS) => {
  save({
    version: 1,
    name: 'main',
    intakeConfigs,
    sources: order.map((repo) => ({ repo, related: [repo] })),
    repos: Object.fromEntries(REPOS.map((repo) => [repo, { checkout: '/tmp/auto-checkout' }])),
  })
  const c = readAutoConfig('main')
  assert.ok(c)
  return c
}
const intake = (file: string, value: object): string => {
  const path = join(dir, file)
  writeFileSync(path, JSON.stringify(value))
  return path
}
test('MI2 sources are the union of intake repos in order', () => {
  const a = intake('mi2-a.json', { repos: [{ name: 'acme/x' }, { name: 'acme/y' }] })
  const b = intake('mi2-b.json', { repos: [{ name: 'acme/y' }, { name: 'acme/z' }] })
  const c = multi([a, b], ['acme/z', 'acme/y', 'acme/x'])
  assert.deepEqual(readIntakeRepos(c), { repos: ['acme/x', 'acme/y', 'acme/z'], unreadable: [] })
  assert.deepEqual(pickSources(c), ['acme/x', 'acme/y', 'acme/z'])
})
test('MI3 an unreadable intake drops only its repos', () => {
  const a = intake('mi3-a.json', { repos: [{ name: 'acme/x' }, { name: 'bad name' }] })
  const broken = intake('mi3-broken.json', { repos: {} })
  const missing = join(dir, 'mi3-missing.json')
  const c = multi([a, missing, broken, missing])
  assert.deepEqual(readIntakeRepos(c), { repos: ['acme/x'], unreadable: [missing, broken] })
  assert.deepEqual(pickSources(c), ['acme/x'])
  assert.deepEqual(intakeRepoNames(a), ['acme/x'])
  assert.equal(intakeRepoNames(missing), null)
})

test('AU186 intakeActiveRepos returns only active repositories and skips unreadable configs', () => {
  const a = intake('au186-a.json', {
    repos: [
      { name: 'Acme/App', existing: 'active' },
      { name: 'acme/web', existing: 'thread' },
      { name: 'acme/api' },
      { name: 'bad name', existing: 'active' },
    ],
  })
  const broken = intake('au186-broken.json', { repos: {} })
  const c = multi([a, join(dir, 'au186-missing.json'), broken])
  assert.deepEqual(intakeActiveRepos(c), new Set(['Acme/App']))
})

test('AU191 thread と書いた設定が 1 つでもあるリポジトリは、ほかが active と書いても active にせず 1 行知らせる', () => {
  const a = intake('au191-a.json', {
    repos: [
      { name: 'Acme/App', existing: 'active' },
      { name: 'acme/web', existing: 'active' },
    ],
  })
  const b = intake('au191-b.json', { repos: [{ name: 'acme/app', existing: 'thread' }] })
  const lines: string[] = []
  assert.deepEqual(
    intakeActiveRepos(multi([a, b]), (line) => lines.push(line)),
    new Set(['acme/web']),
  )
  assert.deepEqual(lines, [
    'Acme/App は intake の設定の中で active と thread が混ざっているため、active として扱いません',
  ])
  // 並びを逆にしても同じ
  assert.deepEqual(intakeActiveRepos(multi([b, a])), new Set(['acme/web']))
})

test('AU137 relay allowance covers bounded review exchanges and stage handoffs', () => {
  for (const [review_mode, phase_b, everyMinutes, expected] of [
    ['off', 'off', 5, 0],
    ['on', 'off', 5, 55],
    ['off', 'on', 5, 15],
    ['on', 'on', 5, 125],
    ['on', 'on', 1, 25],
    ['on', 'off', 10, 110],
  ] as const)
    assert.equal(relayAllowance({ review_mode, phase_b }, everyMinutes), expected)
})

test('CF7 baseBranch and branches are parsed and validated', () => {
  const repo = (extra: object) => ({ ...fixture, repos: { 'acme/app': { checkout: '/tmp/auto-checkout', ...extra } } })
  save(fixture)
  assert.deepEqual(
    {
      b: readAutoConfig('main')?.repos['acme/app']?.baseBranch,
      c: readAutoConfig('main')?.repos['acme/app']?.branches,
    },
    { b: null, c: [] },
  )
  save(repo({ baseBranch: 'develop', branches: ['develop', 'main'] }))
  const ok = readAutoConfig('main')?.repos['acme/app']
  assert.equal(ok?.baseBranch, 'develop')
  assert.deepEqual(ok?.branches, ['develop', 'main'])
  save(repo({ baseBranch: 'develop' }))
  assert.deepEqual(readAutoConfig('main')?.repos['acme/app']?.branches, [])
  for (const extra of [
    { baseBranch: 'develop', branches: ['main'] },
    { baseBranch: 'develop', branches: ['develop', ''] },
    { baseBranch: 5 },
    { baseBranch: '' },
    { baseBranch: 'develop', branches: 'develop' },
    { branches: ['main'] },
  ]) {
    save(repo(extra))
    assert.equal(readAutoConfig('main'), null, JSON.stringify(extra))
  }
})

test('CF7b the two fields survive the setup draft round trip and defaults stay unwritten', () => {
  const withBranches = parseAutoConfig(
    {
      ...fixture,
      repos: { 'acme/app': { checkout: '/tmp/auto-checkout', baseBranch: 'develop', branches: ['develop', 'main'] } },
    },
    'main',
  )
  assert.ok(withBranches)
  const json = configJsonFromDraft(draftFromConfig(withBranches), null)
  assert.ok(json)
  assert.deepEqual(parseAutoConfig(json, 'main'), withBranches)
  const defaults = parseAutoConfig(fixture, 'main')
  assert.ok(defaults)
  const plain = configJsonFromDraft(draftFromConfig(defaults), null)
  assert.ok(plain)
  assert.deepEqual(parseAutoConfig(plain, 'main'), defaults)
  assert.equal(JSON.stringify(plain).includes('baseBranch'), false)
  assert.equal(JSON.stringify(plain).includes('branches'), false)
})
test('CF9 humanMerge defaults to false and must be a boolean', () => {
  const repo = (extra: object) => ({ ...fixture, repos: { 'acme/app': { checkout: '/tmp/auto-checkout', ...extra } } })
  assert.equal(parseAutoConfig(fixture, 'main')?.repos['acme/app']?.humanMerge, false)
  assert.equal(parseAutoConfig(repo({ humanMerge: true }), 'main')?.repos['acme/app']?.humanMerge, true)
  assert.equal(parseAutoConfig(repo({ humanMerge: false }), 'main')?.repos['acme/app']?.humanMerge, false)
  for (const bad of ['yes', 1, null]) assert.equal(parseAutoConfig(repo({ humanMerge: bad }), 'main'), null)
  // true のときだけ書き、false にしたら消す
  const on = parseAutoConfig(repo({ humanMerge: true }), 'main')
  assert.ok(on)
  const json = configJsonFromDraft(draftFromConfig(on), null)
  assert.ok(json)
  assert.equal((json.repos as Record<string, Record<string, unknown>>)['acme/app']?.humanMerge, true)
  assert.deepEqual(parseAutoConfig(json, 'main'), on)
  const off = parseAutoConfig(fixture, 'main')
  assert.ok(off)
  const plain = configJsonFromDraft(draftFromConfig(off), json)
  assert.ok(plain)
  assert.equal(Object.hasOwn((plain.repos as Record<string, object>)['acme/app'] ?? {}, 'humanMerge'), false)
})
test('CF8 closeOnMerge defaults to keeping the issue open, rejects non-booleans and is written only when true', () => {
  assert.equal(parseAutoConfig(fixture, 'main')?.closeOnMerge, false)
  assert.equal(parseAutoConfig({ ...fixture, closeOnMerge: true }, 'main')?.closeOnMerge, true)
  assert.equal(parseAutoConfig({ ...fixture, closeOnMerge: 'yes' }, 'main'), null)
  const closing = parseAutoConfig({ ...fixture, closeOnMerge: true }, 'main')
  assert.ok(closing)
  const json = configJsonFromDraft(draftFromConfig(closing), null)
  assert.ok(json)
  assert.equal(json.closeOnMerge, true)
  assert.deepEqual(parseAutoConfig(json, 'main'), closing)
  const reopened = configJsonFromDraft(
    { ...draftFromConfig(closing), values: { ...draftFromConfig(closing).values, closeOnMerge: false } },
    json,
  )
  assert.ok(reopened)
  assert.equal(Object.hasOwn(reopened, 'closeOnMerge'), false)
})
