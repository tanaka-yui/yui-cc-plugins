import { withWorkerTier, workerTier } from '../../lib/codex-tier.ts'

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const root = mkdtempSync(join(tmpdir(), 'codex-tier-'))
after(() => rmSync(root, { recursive: true, force: true }))
const worktree = (name: string, config?: string) => {
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, '-c', 'user.name=test', '-c', 'user.email=t@e', ...args])
  if (!existsSync(join(root, '.git'))) {
    git('init', '-q')
    git('commit', '-qm', 'seed', '--allow-empty')
  }
  const path = join(root, name)
  git('worktree', 'add', '--detach', '-q', path)
  const dir = join(path, '.codex')
  const file = join(dir, 'config.toml')
  if (config) {
    mkdirSync(dir)
    writeFileSync(file, config)
    git('-C', path, 'add', '-f', '.codex/config.toml')
    git('-C', path, 'commit', '-qm', 'config')
  }
  return { path, dir, file }
}

test('recovery only uses a recorded tier on Codex Sol 6.2', () => {
  const role = { agent: 'codex', model: 'gpt-6.2-sol' }
  assert.equal(workerTier(role), undefined)
  assert.equal(workerTier({ ...role, service_tier: 'ultrafast' }), 'ultrafast')
  assert.equal(workerTier({ ...role, model: 'gpt-6.3-astra', service_tier: 'ultrafast' }), undefined)
  assert.equal(workerTier({ ...role, service_tier: 'other' }), undefined)
})

test('a failed launch restores the tracked project settings byte for byte', () => {
  const original = '# 上限\nproject_doc_max_bytes = 163840\n'
  const { path, file } = worktree('tracked', original)
  assert.throws(
    () =>
      withWorkerTier(path, 'fast', () => {
        assert.ok(readFileSync(file, 'utf8').endsWith(`service_tier = "fast"\n${original}`))
        throw new Error('worker-start failed')
      }),
    /worker-start failed/,
  )
  assert.equal(readFileSync(file, 'utf8'), original)
})

test('explicit project speed and local edits survive launch', () => {
  const original = 'service_tier = "default"\n'
  const { path, file } = worktree('configured', original)
  for (const config of [original, '# local\n']) {
    writeFileSync(file, config)
    assert.equal(
      withWorkerTier(path, 'ultrafast', () => readFileSync(file, 'utf8')),
      config,
    )
    assert.equal(readFileSync(file, 'utf8'), config)
  }
})

test('cleanup leaves concurrent edits intact and never follows a symlinked .codex', () => {
  const { path, file } = worktree('changed')
  withWorkerTier(path, 'fast', () => writeFileSync(file, '# changed'))
  assert.equal(readFileSync(file, 'utf8'), '# changed')
  const linked = worktree('linked')
  symlinkSync(root, linked.dir, 'dir')
  assert.equal(
    withWorkerTier(linked.path, 'ultrafast', () => existsSync(linked.file)),
    false,
  )
})

const interrupt = (path: string, signal: 'SIGTERM' | 'SIGKILL') => {
  const module = new URL('../../lib/codex-tier.ts', import.meta.url).href
  const child = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import { withWorkerTier } from ${JSON.stringify(module)}
     withWorkerTier(process.argv[1], 'ultrafast', () => process.kill(process.pid, process.argv[2]))`,
    path,
    signal,
  ])
  assert.equal(child.signal, signal, child.stderr.toString())
}

test('the next launch recovers a killed owner before applying the new speed', () => {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    const original = signal === 'SIGTERM' ? '# keep me\nproject_doc_max_bytes = 12345\n' : undefined
    const { path, file, dir } = worktree(signal, original)
    interrupt(path, signal)
    assert.match(readFileSync(file, 'utf8'), /service_tier = "ultrafast"/)
    withWorkerTier(path, 'fast', () => {
      assert.ok(readFileSync(file, 'utf8').endsWith(`service_tier = "fast"\n${original ?? ''}`))
    })
    if (original) assert.equal(readFileSync(file, 'utf8'), original)
    else assert.equal(existsSync(dir), false)
  }
})

test('recovery without a tier preserves concurrent edits, existing directories and live owners', () => {
  const { path, file, dir } = worktree('interrupted')
  mkdirSync(dir)
  withWorkerTier(path, 'fast', () => {
    const during = readFileSync(file, 'utf8')
    withWorkerTier(path, undefined, () => assert.equal(readFileSync(file, 'utf8'), during))
  })
  interrupt(path, 'SIGKILL')
  withWorkerTier(path, undefined, () => assert.equal(existsSync(file), false))
  assert.ok(existsSync(dir))
  interrupt(path, 'SIGTERM')
  const changedTier = readFileSync(file, 'utf8').replace('"ultrafast"', '"fast"')
  writeFileSync(file, changedTier)
  withWorkerTier(path, undefined, () => assert.equal(readFileSync(file, 'utf8'), changedTier))
  writeFileSync(file, changedTier.replace('"fast"', '"ultrafast"'))
  appendFileSync(file, '# edited\n')
  const edited = readFileSync(file, 'utf8')
  withWorkerTier(path, 'fast', () => assert.equal(readFileSync(file, 'utf8'), edited))
  assert.equal(readFileSync(file, 'utf8'), edited)
})
