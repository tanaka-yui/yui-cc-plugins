// make setup（普段の設定。bin/orca-setup.ts / lib/settings-setup.ts）。SE1〜SE8
import { autoDir } from '../../lib/auto-paths.ts'
import { globalConfigFile, OPUS_MODEL, TOGGLE_KEYS } from '../../lib/config.ts'
import { SETUP_DRAFT_FILE } from '../../lib/setup-draft.ts'
import { fixture } from '../lib/auto-fixture.ts'

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import type { Json } from '../../lib/json.ts'

const ENTER_WORKERS = Array(13).fill('') // 4 役の agent / model / effort と Sol の速度
const ENTER_TOGGLES = Array(TOGGLE_KEYS.length).fill('')
const prepare = () => {
  const f = fixture()
  const setups = (base: string | null) => ({
    ok: true,
    result: {
      setups: [
        { id: 's1', hostId: 'local', kind: 'git', path: f.dir, displayName: 'app', worktreeBasePath: base },
        { id: 's2', hostId: 'local', kind: 'folder', path: f.dir, displayName: 'run', worktreeBasePath: null },
        { id: 's3', hostId: 'remote', kind: 'git', path: f.dir, displayName: 'far', worktreeBasePath: null },
      ],
    },
  })
  f.respond('project_setups', setups(null), f.orca)
  // setup-update が受けた path を一覧に写す（Orca が値を変えたことを読み直しで確かめるため）
  const applyOnUpdate = () => {
    const hook = join(f.orca, 'project_setup-update.hook')
    writeFileSync(
      hook,
      `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = --worktree-base-path ] && p="$2"; shift; done\nnode -e 'const [f,p]=process.argv.slice(1);const j=JSON.parse(require("fs").readFileSync(f));j.result.setups[0].worktreeBasePath=p;require("fs").writeFileSync(f,JSON.stringify(j))' '${join(f.orca, 'project_setups')}' "$p"\n`,
    )
    chmodSync(hook, 0o755)
  }
  const invoke = (answers: string[], tty = true) =>
    spawnSync(process.execPath, [join(f.plugin, 'bin/orca-setup.ts'), '--name', 'main'], {
      input: `${answers.join('\n')}\n`,
      env: { ...process.env, ORCA_AUTO_TEST_STDIN: tty ? '1' : '' },
      encoding: 'utf8',
    })
  const autoConfig = () => JSON.parse(readFileSync(join(autoDir('main'), 'config.json'), 'utf8'))
  return { f, setups, applyOnUpdate, invoke, autoConfig }
}

test('SE1 changes only what was answered and keeps unknown keys in the global layer', () => {
  const { f, applyOnUpdate, invoke, autoConfig } = prepare()
  try {
    mkdirSync(join(f.dir, 'config'), { recursive: true })
    writeFileSync(globalConfigFile(), JSON.stringify({ custom: 1 }))
    const before = autoConfig()
    applyOnUpdate()
    const workspace = join(f.dir, 'ebs', 'worktrees')
    const r = invoke([
      '',
      'gpt-6.2-sol', // claude の役に codex の model は断る
      'sonnet',
      'bogus', // claude の effort ではない
      'high',
      ...Array(10).fill(''),
      'maybe', // review_mode の値ではない
      'on',
      ...Array(9).fill(''),
      'y',
      '',
      'medium',
      '1',
      workspace,
      'y',
      'y',
      '',
    ])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /gpt-6\.2-sol は codex の model です/)
    assert.match(r.stdout, /claude の effort ではありません/)
    assert.match(r.stdout, /on \/ off のどれかを入力してください/)
    assert.deepEqual(JSON.parse(readFileSync(globalConfigFile(), 'utf8')), {
      custom: 1,
      review_mode: 'on',
      roles: { design: { model: 'sonnet', effort: 'high' } },
    })
    assert.deepEqual(autoConfig(), { ...before, judge: { model: OPUS_MODEL, effort: 'medium' } })
    assert.equal(existsSync(workspace), true)
    assert.match(
      f.calls(f.orca),
      new RegExp(`project setup-update --setup s1 --worktree-base-path ${workspace} --json`),
    )
    // folder と遠くのマシンの setup は一覧に出さない
    assert.doesNotMatch(r.stdout, /2\. run|far/)
    assert.match(r.stdout, /変えました/)
  } finally {
    f.cleanup()
  }
})

test('SE1b only Sol asks for speed and keeps reasoning effort independent', () => {
  const { f, invoke } = prepare()
  try {
    const r = invoke([
      ...Array(8).fill(''),
      'xhigh',
      'invalid',
      'UltraFast',
      '',
      '',
      '',
      ...ENTER_TOGGLES,
      'y',
      '',
      '',
      '',
    ])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /exec の速度（fast \/ ultrafast） \[fast\]/)
    assert.doesNotMatch(r.stdout, /review の速度/)
    assert.deepEqual(JSON.parse(readFileSync(globalConfigFile(), 'utf8')), {
      roles: { exec: { effort: 'xhigh', service_tier: 'ultrafast' } },
    })
    const switched = invoke([...Array(7).fill(''), 'gpt-6.3-astra', '', '', '', '', ...ENTER_TOGGLES, 'y', '', '', ''])
    assert.equal(switched.status, 0, switched.stdout + switched.stderr)
    assert.doesNotMatch(switched.stdout, /の速度/)
    assert.deepEqual(JSON.parse(readFileSync(globalConfigFile(), 'utf8')).roles.exec, {
      model: 'gpt-6.3-astra',
      effort: 'xhigh',
    })
  } finally {
    f.cleanup()
  }
})

test('SE1c switching agents clears the speed even when Sol was the implicit exec model', () => {
  const { f, invoke } = prepare()
  try {
    mkdirSync(join(f.dir, 'config'), { recursive: true })
    writeFileSync(globalConfigFile(), JSON.stringify({ roles: { exec: { service_tier: 'ultrafast' } } }))
    const r = invoke([...Array(6).fill(''), 'claude', 'sonnet', 'high', '', '', '', ...ENTER_TOGGLES, 'y', '', '', ''])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /roles.exec.service_tier を解除/)
    assert.deepEqual(JSON.parse(readFileSync(globalConfigFile(), 'utf8')).roles.exec, {
      agent: 'claude',
      model: 'sonnet',
      effort: 'high',
    })
  } finally {
    f.cleanup()
  }
})

test('SE2 Enter everywhere writes nothing and calls no setup-update', () => {
  const { f, invoke, autoConfig } = prepare()
  try {
    const before = autoConfig()
    const r = invoke([...ENTER_WORKERS, ...ENTER_TOGGLES, '', '', ''])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.equal(existsSync(globalConfigFile()), false)
    assert.deepEqual(autoConfig(), before)
    assert.doesNotMatch(f.calls(f.orca), /setup-update/)
    assert.match(r.stdout, /作業場所: Orca の既定/)
  } finally {
    f.cleanup()
  }
})

test('SE3 an unfinished auto-setup skips only the judge stage', () => {
  const { f, invoke, autoConfig } = prepare()
  try {
    writeFileSync(
      join(autoDir('main'), SETUP_DRAFT_FILE),
      JSON.stringify({ version: 1, name: 'main', done: [], values: {} }),
    )
    const before = autoConfig()
    const r = invoke([...ENTER_WORKERS, ...ENTER_TOGGLES, ''])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /make auto-setup main が途中です/)
    assert.doesNotMatch(r.stdout, /判定役の model/)
    assert.deepEqual(autoConfig(), before)
  } finally {
    f.cleanup()
  }
})

test('SE4 not a terminal writes nothing and exits 2; ended input exits 2', () => {
  const { f, invoke } = prepare()
  try {
    const r = invoke(['', 'sonnet'], false)
    assert.equal(r.status, 2)
    assert.match(r.stderr, /ターミナルで make setup を実行してください/)
    const ended = invoke(['', 'sonnet'])
    assert.equal(ended.status, 2)
    assert.equal(existsSync(globalConfigFile()), false)
  } finally {
    f.cleanup()
  }
})

test('SE5 a setup-update Orca did not apply is reported and exits 1', () => {
  const { f, invoke } = prepare()
  try {
    const r = invoke([...ENTER_WORKERS, ...ENTER_TOGGLES, '', '', '1', f.dir, 'y', ''])
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /Orca が作業場所を変えませんでした/)
    assert.match(r.stdout, /checkout と同じディスク/)
  } finally {
    f.cleanup()
  }
})

test('SE6 without an --auto config the judge stage is skipped', () => {
  const { f } = prepare()
  try {
    const r = spawnSync(process.execPath, [join(f.plugin, 'bin/orca-setup.ts'), '--name', 'work'], {
      input: `${[...ENTER_WORKERS, ...ENTER_TOGGLES, ''].join('\n')}\n`,
      env: { ...process.env, ORCA_AUTO_TEST_STDIN: '1' },
      encoding: 'utf8',
    })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /make auto-setup work を先に実行してください/)
  } finally {
    f.cleanup()
  }
})

const STAGES_1_TO_4 = [...ENTER_WORKERS, ...ENTER_TOGGLES, '', '', '']
// ペアリングした 2 台と、このマシンと遠くのリポジトリ。repo list は --environment の有無で答えを変える
const pairMachines = (f: ReturnType<typeof prepare>['f']) => {
  const local = join(f.dir, 'local-app')
  mkdirSync(local, { recursive: true })
  for (const args of [
    ['init', '-q'],
    ['remote', 'add', 'origin', 'git@github.com:acme/app.git'],
  ])
    assert.equal(spawnSync('git', ['-C', local, ...args]).status, 0)
  const respond = (key: string, value: Json) => f.respond(key, value, f.orca)
  respond('project_setups', {
    ok: true,
    result: { setups: [{ id: 's1', hostId: 'local', kind: 'git', path: local, displayName: 'app' }] },
  })
  respond('host_list', {
    ok: true,
    result: {
      hosts: [
        { id: 'local', name: 'local', machineName: 'Parent', kind: 'local' },
        { id: 'env-1', name: 'Mac 2', kind: 'environment' },
        { id: 'env-2', name: 'Server', kind: 'environment' },
      ],
    },
  })
  respond('status', { ok: true, result: { runtime: { reachable: true } } })
  respond('repo_list', {
    ok: true,
    result: { repos: [{ id: 'r1', path: '/far/app', gitRemoteIdentity: { canonicalKey: 'github.com/acme/app' } }] },
  })
  respond('terminal_create', { ok: true, result: { terminal: { handle: 'term_r' } } })
  const value = { node: '24.0.0', orcaBin: '/far/orca', agents: ['claude'], pluginVersion: '0.0.1' }
  respond('terminal_read', {
    ok: true,
    result: {
      terminal: {
        tail: [
          `@@orca-remote-probe:begin@@${JSON.stringify({ ...value, origin: 'git@github.com:acme/app.git' })}@@orca-remote-probe:end@@`,
        ],
      },
    },
  })
  const remote = () => JSON.parse(readFileSync(globalConfigFile(), 'utf8')).remote
  return { local, remote }
}

test('SE7 the fifth stage picks a machine and a repository by number and writes what save writes', () => {
  const { f, invoke } = prepare()
  try {
    const { local, remote } = pairMachines(f)
    const r = invoke([...STAGES_1_TO_4, 'y', '3', '1', '1', '', '5', '2', ''])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /\[5\/5\] 遠くのマシン/)
    assert.match(r.stdout, /1\. Mac 2/)
    assert.match(r.stdout, /1\. acme\/app/)
    assert.match(r.stdout, /checkout（絶対パス） \[\/far\/app\]/)
    assert.match(
      r.stdout,
      /孫タスクの上限（1〜4。孫 1 つが最大 4 つの worker を起こします。divide に対応する版から使います） \[1\]/,
    )
    assert.match(r.stdout, /一覧の番号を入力してください/)
    assert.match(r.stdout, /1〜4 の整数を入力してください/)
    assert.match(r.stdout, /数秒〜30 秒かかります/)
    assert.match(r.stdout, /Mac 2 に acme\/app を保存しました/)
    assert.match(r.stdout, /登録済み: acme\/app/)
    assert.doesNotMatch(r.stdout, /orca-remote\.ts enable/)
    const written = remote()
    assert.equal(written.enabled, true)
    assert.equal(written.machines[0].maxParts, 2)

    writeFileSync(globalConfigFile(), '{}')
    const cli = (...args: string[]) =>
      spawnSync(process.execPath, [join(f.plugin, 'bin/orca-remote.ts'), ...args, '--repo-root', local], {
        encoding: 'utf8',
      })
    assert.equal(cli('enable').status, 0)
    const saved = cli('save', '--environment', 'env-1', '--checkout', '/far/app', '--max-parts', '2')
    assert.equal(saved.status, 0, saved.stdout + saved.stderr)
    assert.deepEqual(remote(), written)
  } finally {
    f.cleanup()
  }
})

test('SE7b the first question turns remote dispatch on or off and Enter keeps it', () => {
  const { f, invoke } = prepare()
  try {
    const { remote } = pairMachines(f)
    const untouched = invoke([...STAGES_1_TO_4, ''])
    assert.equal(untouched.status, 0, untouched.stdout + untouched.stderr)
    assert.match(untouched.stdout, /遠くのマシンを使いますか（y \/ n） \[n\]/)
    assert.equal(existsSync(globalConfigFile()), false)

    const on = invoke([...STAGES_1_TO_4, 'y', ''])
    assert.equal(on.status, 0, on.stdout + on.stderr)
    assert.deepEqual(remote(), { enabled: true, machines: [] })
    const kept = invoke([...STAGES_1_TO_4, '', ''])
    assert.equal(kept.status, 0, kept.stdout + kept.stderr)
    assert.match(kept.stdout, /遠くのマシンを使いますか（y \/ n） \[y\]/)
    assert.equal(remote().enabled, true)

    const off = invoke([...STAGES_1_TO_4, 'maybe', 'n'])
    assert.equal(off.status, 0, off.stdout + off.stderr)
    assert.match(off.stdout, /y か n を入力してください/)
    assert.doesNotMatch(off.stdout, /設定するマシンの番号/)
    assert.equal(remote().enabled, false)
  } finally {
    f.cleanup()
  }
})

test('SE7c a failed save marks the run as failed and goes on to the next machine', () => {
  const { f, invoke } = prepare()
  try {
    const { remote } = pairMachines(f)
    writeFileSync(
      join(f.orca, 'status.hook'),
      `#!/bin/sh\ncase "$*" in *env-1*) r=false ;; *) r=true ;; esac\nprintf '{"ok":true,"result":{"runtime":{"reachable":%s}}}' "$r" > '${join(f.orca, 'status')}'\n`,
    )
    chmodSync(join(f.orca, 'status.hook'), 0o755)
    const r = invoke([...STAGES_1_TO_4, 'y', '1', '1', '', '', '2', '1', '', '', ''])
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /Mac 2 につながりません/)
    assert.match(r.stdout, /Server に acme\/app を保存しました/)
    assert.deepEqual(
      remote().machines.map((m: { environment: string }) => m.environment),
      ['env-2'],
    )
  } finally {
    f.cleanup()
  }
})

// SSH の別名の origin は候補に出ない。checkout を知らない人が、この問いから抜けられること
test('SE7d without a candidate Enter at the checkout question goes back to the machine list', () => {
  const { f, invoke } = prepare()
  try {
    const { remote } = pairMachines(f)
    f.respond('repo_list', { ok: true, result: { repos: [] } }, f.orca)
    const r = invoke([...STAGES_1_TO_4, 'y', '1', '1', 'far/app', '', ''])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /Mac 2 の acme\/app の checkout（絶対パス。マシンの一覧に戻るなら Enter）/)
    assert.match(r.stdout, /絶対パスを入力してください/)
    assert.equal(r.stdout.match(/設定するマシンの番号/g)?.length, 2)
    assert.deepEqual(remote(), { enabled: true, machines: [] })
  } finally {
    f.cleanup()
  }
})

test('SE8 without a machine to choose the fifth stage says one line and asks nothing', () => {
  const { f, invoke } = prepare()
  try {
    f.respond(
      'host_list',
      { ok: true, result: { hosts: [{ id: 'local', name: 'local', machineName: 'Parent', kind: 'local' }] } },
      f.orca,
    )
    for (const want of [/ペアリングしたマシンがありません/, /マシンの一覧を読めない/]) {
      const r = invoke(STAGES_1_TO_4)
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.match(r.stdout, want)
      assert.doesNotMatch(r.stdout, /遠くのマシンを使いますか/)
      assert.equal(existsSync(globalConfigFile()), false)
      writeFileSync(join(f.orca, 'host_list.rc'), '1')
    }
  } finally {
    f.cleanup()
  }
})
