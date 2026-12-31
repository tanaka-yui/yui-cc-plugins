import { afterEach, assert, mockHost, mount, type TestPanel, test } from 'orca/testing'

import scenarios from './panel.check.ts'
import * as panelModule from './panel.tsx'

import type { Answer, Capacity, DiskReading, MachineList, Settings, Tuple } from './protocol.ts'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

const base = scenarios.ready.requests
type RoleInput = { role: string; tuple: Tuple | null; serviceTier: string | null }
const done: Answer<null> = { ok: true, value: null }

// 閉じた欄の中は描かれない
const open = async (view: TestPanel, index: number): Promise<void> => {
  const role = view.findAll({ type: 'Collapsible' }).at(index)
  assert.ok(role)
  await view.toggle(role)
}

test('dispatch できるマシンとそのほかを分け、つながらない 1 台がほかの行を隠さない', async () => {
  panel = await mount(panelModule, { host: mockHost({ requests: base }) })
  assert.ok(panel.find({ text: '自動リモート割当可' }))
  assert.ok(panel.find({ text: 'そのほか' }))
  assert.ok(panel.find({ text: 'あと 5 件' }))
  assert.ok(panel.find({ text: '接続できません' }))
  assert.equal(panel.findAll({ role: 'button', text: '最大を変更' }).length, 2)
  assert.deepEqual([panel.errors, panel.warnings, panel.refusals], [[], [], []])
})

test('最大は推奨値を見せて変え、推奨に戻すと null を送る', async () => {
  const sent: { environment: string; max: number | null }[] = []
  const host = mockHost({
    requests: {
      ...base,
      'machines.limit': (input: { environment: string; max: number | null }) => {
        sent.push(input)
        return done
      },
    },
  })
  panel = await mount(panelModule, { host })
  assert.match(JSON.stringify(panel.tree()), /最大 6（推奨）/)
  assert.match(JSON.stringify(panel.tree()), /最大 4（推奨 10）/)
  const [, mini] = panel.findAll({ role: 'button', text: '最大を変更' })
  assert.ok(mini)
  await panel.press(mini)
  const field = { label: '最大（1〜99・推奨 10）' }
  await panel.type(field, '0', { replace: true })
  await assert.rejects(async () => panel?.press({ role: 'button', text: '保存' }))
  await panel.type(field, '8', { replace: true })
  await panel.press({ role: 'button', text: '保存' })
  const [, again] = panel.findAll({ role: 'button', text: '最大を変更' })
  assert.ok(again)
  await panel.press(again)
  await panel.press({ role: 'button', text: '推奨に戻す' })
  assert.deepEqual(sent, [
    { environment: 'mini', max: 8 },
    { environment: 'mini', max: null },
  ])
})

test('agent を変えると model と effort も選び直し、失敗した保存は画面の値を変えない', async () => {
  const sent: RoleInput[] = []
  const host = mockHost({
    requests: {
      ...base,
      'settings.role': (input: RoleInput) => {
        sent.push(input)
        return { ok: false, message: '設定に書けません' }
      },
    },
  })
  panel = await mount(panelModule, { host })
  await open(panel, 0)
  const [agent] = panel.findAll({ label: 'エージェント' })
  assert.ok(agent)
  await panel.select(agent, 'codex')
  const [save] = panel.findAll({ role: 'button', text: '保存' })
  assert.ok(save)
  await panel.press(save)
  assert.deepEqual(sent, [
    { role: 'design', tuple: { agent: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' }, serviceTier: null },
  ])
  assert.ok(panel.find({ text: /設定に書けません/ }))
  assert.match(JSON.stringify(panel.tree()), /claude \/ claude-opus-5-6\[1m\] \/ max（既定）/)
})

test('候補に無い model は、選び直すまでそのまま見せる', async () => {
  const answer = base['settings.read']() as { ok: true; value: Settings }
  const value = structuredClone(answer.value)
  value.roles = value.roles.map((role) => (role.role === 'light' ? { ...role, model: 'gpt-7-next' } : role))
  panel = await mount(panelModule, {
    host: mockHost({ requests: { ...base, 'settings.read': () => ({ ok: true, value }) } }),
  })
  await open(panel, -1)
  assert.equal(panel.valueOf({ label: 'モデル' }), 'gpt-7-next')
})

test('5 分ごとに読み直し、閉じたら止まる', async () => {
  const real = { set: globalThis.setInterval, clear: globalThis.clearInterval }
  const timers = new Map<number, { run: () => void; ms: number }>()
  Object.assign(globalThis, {
    setInterval: (run: () => void, ms: number) => {
      timers.set(timers.size + 1, { run, ms })
      return timers.size
    },
    clearInterval: (id: number) => timers.delete(id),
  })
  try {
    let reads = 0
    const read = base['machines.read'] as (input: { environment: string }) => Answer<Capacity>
    const requests = {
      ...base,
      'machines.read': (input: { environment: string }) => {
        reads += 1
        return read(input)
      },
    }
    panel = await mount(panelModule, { host: mockHost({ requests }) })
    const first = reads
    const timer = [...timers.values()].find(({ ms }) => ms === 5 * 60 * 1000)
    assert.ok(timer)
    timer.run()
    await panel.settled()
    assert.equal(reads, first * 2)
    await panel.unmount()
    panel = undefined
    assert.ok(![...timers.values()].includes(timer))
  } finally {
    Object.assign(globalThis, { setInterval: real.set, clearInterval: real.clear })
  }
})

test('速度は見せ、effort だけの変更では残し、model を変えたら引き継がない', async () => {
  const sent: RoleInput[] = []
  const host = mockHost({
    requests: {
      ...base,
      'settings.role': (input: RoleInput) => {
        sent.push(input)
        return done
      },
    },
  })
  panel = await mount(panelModule, { host })
  assert.match(JSON.stringify(panel.tree()), /gpt-6\.2-sol \/ high \/ 速度 fast/)
  await open(panel, 2)
  await panel.select({ label: 'effort' }, 'low')
  await panel.press({ role: 'button', text: '保存' })
  await panel.select({ label: 'モデル' }, 'gpt-6-luna')
  await panel.press({ role: 'button', text: '保存' })
  assert.deepEqual(
    sent.map(({ tuple, serviceTier }) => [tuple?.model, tuple?.effort, serviceTier]),
    [
      ['gpt-6.2-sol', 'low', 'fast'],
      ['gpt-6-luna', 'high', null],
    ],
  )
})

test('遅い読み直しの間も設定を変えられ、古い読み取りは新しい表示を上書きしない', async () => {
  const answer = base['settings.read']() as { ok: true; value: Settings }
  const waiting: ((late: Answer<Settings>) => void)[] = []
  let slow = false
  const host = mockHost({
    requests: {
      ...base,
      'settings.read': () => (slow ? new Promise((resolve) => waiting.push(resolve)) : answer),
      'settings.toggle': () => done,
    },
  })
  panel = await mount(panelModule, { host })
  slow = true
  const refreshing = panel.press({ label: '更新' })
  const toggling = panel.toggle({ label: 'レビューする' })
  while (waiting.length < 2) await new Promise((resolve) => setTimeout(resolve, 1))
  waiting[1]?.({ ok: true, value: { ...answer.value, reviewMode: false } })
  waiting[0]?.(answer)
  await Promise.all([refreshing, toggling])
  await panel.settled()
  assert.equal(panel.valueOf({ label: 'レビューする' }), false)
})

// 割り当て・外すの頼みを順に控え、一覧に反映する
const recorder = (list: MachineList, failOn?: string) => {
  const sent: string[] = []
  const row = (environment: string) => {
    const found = list.machines.find((machine) => machine.environment === environment)
    assert.ok(found)
    return found
  }
  const requests = {
    ...base,
    // 実物と同じく、オフの間は登録済みでも dispatch は false
    'machines.list': () => ({
      ok: true as const,
      value: {
        enabled: list.enabled,
        local: list.local,
        machines: list.machines.map((machine) => ({ ...machine, dispatch: list.enabled && machine.registered })),
      },
    }),
    'machines.assign': ({ environment, repo }: { environment: string; repo: string }) => {
      sent.push(`assign ${environment} ${repo}`)
      if (repo === failOn) return { ok: false as const, message: 'origin が違います' }
      row(environment).registered = true
      row(environment).repos.push(repo)
      return { ok: true as const, value: ['注意: 版が違います'] }
    },
    'machines.remove': ({ environment, repo }: { environment: string; repo: string | null }) => {
      sent.push(`remove ${environment} ${repo}`)
      if (repo === null) row(environment).registered = false
      return done
    },
    'machines.enable': () => {
      sent.push('enable')
      list.enabled = true
      return done
    },
  }
  return { sent, host: mockHost({ requests }) }
}
const machineList = (): MachineList =>
  structuredClone((base['machines.list']() as { ok: true; value: MachineList }).value)

test('そのほかのマシンを、選んだリポジトリで割り当てる。つながらないマシンは押せない', async () => {
  const { sent, host } = recorder({ ...machineList(), enabled: false })
  panel = await mount(panelModule, { host })
  // オフの間も、登録済みの 2 台は対象を見せて外せる
  assert.equal(JSON.stringify(panel.tree()).match(/（オフ中）/g)?.length, 2)
  assert.equal(panel.findAll({ role: 'button', text: '外す' }).length, 2)
  const [, , mac2, windows] = panel.findAll({ role: 'button', text: '自動リモートに割り当てる' })
  assert.ok(mac2 && windows)
  await assert.rejects(async () => panel?.press(windows))
  await panel.press(mac2)
  await assert.rejects(async () => panel?.press({ role: 'button', text: '割り当てる' }))
  assert.match(JSON.stringify(panel.tree()), /\/w\/yui-cc-plugins/)
  assert.ok(panel.find({ text: /登録済みの macbook-dev-02、mac-mini-dev-01 にも/ }))
  await panel.toggle({ label: 'tanaka-yui/yui-cc-plugins' })
  await panel.press({ role: 'button', text: '割り当てる' })
  assert.deepEqual(sent, ['assign mac2 tanaka-yui/yui-cc-plugins', 'enable'])
  assert.equal(panel.findAll({ role: 'button', text: '外す' }).length, 3)
  assert.ok(panel.find({ text: /版が違います/ }))
  assert.deepEqual([panel.errors, panel.warnings, panel.refusals], [[], [], []])
})

test('リポジトリの変更は足してから外し、足せなければ外さない', async () => {
  for (const failOn of [undefined, 'tanaka-yui/yui-cc-plugins']) {
    const { sent, host } = recorder(machineList(), failOn)
    panel = await mount(panelModule, { host })
    const [m5] = panel.findAll({ role: 'button', text: 'リポジトリを変更' })
    assert.ok(m5)
    await panel.press(m5)
    await panel.toggle({ label: 'acme/sample-app' })
    await panel.toggle({ label: 'tanaka-yui/yui-cc-plugins' })
    await panel.press({ role: 'button', text: '保存' })
    const added = 'assign m5 tanaka-yui/yui-cc-plugins'
    assert.deepEqual(sent, failOn ? [added] : [added, 'remove m5 acme/sample-app'])
    assert.equal(panel.findAll({ text: /origin が違います/ }).length > 0, failOn !== undefined)
    await panel.unmount()
  }
  panel = undefined
})

test('外すのは確認してから。やめれば何も送らない', async () => {
  const { sent, host } = recorder(machineList())
  panel = await mount(panelModule, { host })
  const first = () => {
    const [button] = panel?.findAll({ role: 'button', text: '外す' }) ?? []
    assert.ok(button)
    return button
  }
  await panel.press(first())
  assert.ok(panel.find({ text: /動作中のタスクは止まりません/ }))
  await panel.press({ role: 'button', text: 'やめる' })
  assert.deepEqual(sent, [])
  await panel.press(first())
  await panel.press(first())
  assert.deepEqual(sent, ['remove m5 null'])
  assert.equal(panel.findAll({ role: 'button', text: '自動リモートに割り当てる' }).length, 3)
})

test('表示名は Simple で、コマンドは開いた欄に分けて出す', async () => {
  panel = await mount(panelModule, { host: mockHost({ requests: base }) })
  assert.equal(panel.findAll({ type: 'Collapsible' }).at(-1)?.props.title, 'Simple')
  await open(panel, -1)
  assert.match(JSON.stringify(panel.tree()), /task --light.*task --chat/)
})

test('オフのまま一部だけ登録できたときは、登録済みと失敗の理由を見せ、更新しても理由は残る', async () => {
  const { sent, host } = recorder({ ...machineList(), enabled: false }, 'tanaka-yui/yui-cc-plugins')
  panel = await mount(panelModule, { host })
  const mac2 = panel.findAll({ role: 'button', text: '自動リモートに割り当てる' }).at(2)
  assert.ok(mac2)
  await panel.press(mac2)
  await panel.toggle({ label: 'acme/sample-app' })
  await panel.toggle({ label: 'tanaka-yui/yui-cc-plugins' })
  await panel.press({ role: 'button', text: '割り当てる' })
  assert.deepEqual(sent, ['assign mac2 acme/sample-app', 'assign mac2 tanaka-yui/yui-cc-plugins'])
  assert.equal(panel.findAll({ role: 'button', text: '外す' }).length, 3)
  await panel.press({ label: '更新' })
  assert.ok(panel.find({ text: /origin が違います/ }))
})

type DiskInput = { environment: string; force: boolean }

test('ディスクはつながるマシンだけ測り、更新ボタンのときだけ force を付ける', async () => {
  const sent: DiskInput[] = []
  const disk = base['machines.disk'] as (input: DiskInput) => DiskReading
  const requests = {
    ...base,
    'machines.disk': (input: DiskInput) => {
      sent.push(input)
      return disk(input)
    },
  }
  panel = await mount(panelModule, { host: mockHost({ requests }) })
  const asked = () =>
    sent
      .splice(0)
      .map(({ environment, force }) => `${environment} ${force}`)
      .sort()
  assert.deepEqual(asked(), ['local false', 'm5 false', 'mac2 false', 'mini false'])
  assert.match(JSON.stringify(panel.tree()), /空き 210 GB \/ 1000 GB（40分前）/)
  await panel.press({ label: '更新' })
  assert.deepEqual(asked(), ['local true', 'm5 true', 'mac2 true', 'mini true'])
})

test('測れないときは不明と理由を出す。頼みごと自体の失敗も同じ', async () => {
  const requests = {
    ...base,
    'machines.disk': (input: DiskInput) => {
      if (input.environment === 'm5') throw new Error('時間切れです')
      return (base['machines.disk'] as (input: DiskInput) => DiskReading)(input)
    },
  }
  panel = await mount(panelModule, { host: mockHost({ requests }) })
  assert.ok(panel.find({ text: /mac-mini-dev-01 のディスクを読めません/ }))
  assert.ok(panel.find({ text: /時間切れです/ }))
  assert.equal(JSON.stringify(panel.tree()).match(/不明（/g)?.length, 2)
})

test('遅いディスクは、更新ボタンもほかの値も待たせない', async () => {
  const waiting: (() => void)[] = []
  let slow = false
  const disk = base['machines.disk'] as (input: DiskInput) => DiskReading
  const requests = {
    ...base,
    'machines.disk': (input: DiskInput) =>
      slow ? new Promise<DiskReading>((resolve) => waiting.push(() => resolve(disk(input)))) : disk(input),
  }
  panel = await mount(panelModule, { host: mockHost({ requests }) })
  slow = true
  const pressing = panel.press({ label: '更新' })
  const deadline = Date.now() + 2000
  const busy = () => waiting.length < 4 || panel?.find({ label: '更新' })?.props.disabled === true
  while (busy() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1))
  assert.equal(busy(), false)
  assert.match(JSON.stringify(panel.tree()), /空き 210 GB/)
  for (const finish of waiting) finish()
  await pressing
})

test('この端末を一番上に出し、リモート用の操作は付けない', async () => {
  panel = await mount(panelModule, { host: mockHost({ requests: base }) })
  const tree = JSON.stringify(panel.tree())
  const order = ['この端末', 'my-mac', '自動リモート割当可', 'そのほか'].map((text) => tree.indexOf(text))
  assert.ok(
    order.every((at, index) => at > (order[index - 1] ?? -1)),
    String(order),
  )
  assert.match(tree, /9 \/ 最大 18（推奨）/)
  assert.equal(panel.findAll({ role: 'button', text: '自動リモートに割り当てる' }).length, 2)
  assert.equal(panel.findAll({ role: 'button', text: '最大を変更' }).length, 2)
})

test('リモートが 1 台も無くても、この端末は出す。名前を読めなければ出さない', async () => {
  for (const local of ['my-mac', null]) {
    const value: MachineList = { enabled: true, local, machines: [] }
    panel = await mount(panelModule, {
      host: mockHost({ requests: { ...base, 'machines.list': () => ({ ok: true, value }) } }),
    })
    assert.equal(panel.findAll({ text: 'この端末' }).length, local === null ? 0 : 1)
    assert.equal(/最大 18/.test(JSON.stringify(panel.tree())), local !== null)
    assert.ok(panel.find({ text: 'つながっているリモートのマシンはありません。' }))
    await panel.unmount()
  }
  panel = undefined
})

test('開き直しても、残してある 1 時間以内の結果があれば測り直さない。この端末は毎回読む', async () => {
  const sent: DiskInput[] = []
  const disk = base['machines.disk'] as (input: DiskInput) => DiskReading
  const requests = {
    ...base,
    'machines.disk': (input: DiskInput) => {
      sent.push(input)
      return disk(input)
    },
  }
  const minutesAgo = (minutes: number): DiskReading => ({
    at: Date.now() - minutes * 60_000,
    answer: { ok: false, message: '前の結果' },
  })
  const disks = { local: minutesAgo(1), m5: minutesAgo(59), mac2: minutesAgo(61) }
  panel = await mount(panelModule, { host: mockHost({ requests }), persisted: { plugin: { disks } } })
  assert.deepEqual(sent.map(({ environment }) => environment).sort(), ['local', 'mac2', 'mini'])
  sent.length = 0
  await panel.press({ label: '更新' })
  assert.equal(sent.length, 4)
})
