import { renderComment } from '../../lib/auto-comment.ts'
import { readHistory } from '../../lib/auto-learn.ts'
import { beginAutoTick, endAutoTick } from '../../lib/auto-paths.ts'
import { syncIssues } from '../../lib/auto-queue.ts'
import { readState, writeState } from '../../lib/auto-state.ts'
import { type IssueComment, intakeLogins, intakeReturned, intakeReturnedFrom } from '../../lib/intake-spec.ts'
import { fixture } from '../lib/auto-fixture.ts'
import { runtimeFixture } from '../lib/auto-runtime-fixture.ts'

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mock, test } from 'node:test'

import type { EndRecorder } from '../../lib/auto-learn.ts'
import type { AutoState } from '../../lib/auto-state.ts'

const shared = JSON.parse(readFileSync(join(import.meta.dirname, '../fixtures/intake-spec-ready.json'), 'utf8')) as {
  ready: string
  cancel: string
}
const INTAKE = 'intake-bot'
const judged = (generation: number): IssueComment => ({
  body: renderComment({ event: 'judged', generation, reason: '判断が要る' }).body,
  login: 'orca-user',
  association: 'OWNER',
})
const ready = (body = shared.ready, login = INTAKE, association = 'NONE'): IssueComment => ({
  body,
  login,
  association,
})
const cancel = (body = shared.cancel): IssueComment => ({ body, login: INTAKE, association: 'NONE' })
const human = (body: string): IssueComment => ({ body, login: 'someone', association: 'NONE' })

test('IR1 judged のあとの印は true', () => {
  assert.equal(intakeReturnedFrom([judged(1), human('話し合い'), ready()], [INTAKE]), true)
  // 書き手が OWNER / MEMBER / COLLABORATOR なら trustedLogins に無くても信じる
  for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR'])
    assert.equal(intakeReturnedFrom([judged(1), ready(shared.ready, 'other', association)], []), true)
  // login の大文字小文字は区別しない
  assert.equal(intakeReturnedFrom([judged(1), ready(shared.ready, 'Intake-Bot')], [INTAKE]), true)
})

test('IR2 judged より前の印（古い世代）は false', () => {
  assert.equal(intakeReturnedFrom([judged(1), ready(), judged(2)], [INTAKE]), false)
  assert.equal(intakeReturnedFrom([judged(1), ready(), judged(2), ready()], [INTAKE]), true)
})

test('IR3 同じ ts の cancel が後にあれば false', () => {
  assert.equal(intakeReturnedFrom([judged(1), ready(), cancel()], [INTAKE]), false)
  // 別の合意の cancel は打ち消さない
  const otherCancel = shared.cancel.replace('1764460800.000100', '1764460900.000200')
  assert.equal(intakeReturnedFrom([judged(1), ready(), cancel(otherCancel)], [INTAKE]), true)
  // cancel のあとに新しい合意の印があれば true
  const second = shared.ready.replace('1764460800.000100', '1764460900.000200')
  assert.equal(intakeReturnedFrom([judged(1), ready(), cancel(), ready(second)], [INTAKE]), true)
  // 信じられない書き手の cancel は数えない
  assert.equal(
    intakeReturnedFrom([judged(1), ready(), { body: shared.cancel, login: 'x', association: 'NONE' }], [INTAKE]),
    true,
  )
})

test('IR4 信じられない書き手の印は false。judged が無ければ false', () => {
  assert.equal(intakeReturnedFrom([judged(1), human(shared.ready)], [INTAKE]), false)
  assert.equal(intakeReturnedFrom([ready()], [INTAKE]), false)
  // 信じられない書き手の judged は数えない
  assert.equal(intakeReturnedFrom([{ ...judged(1), login: 'x', association: 'NONE' }, ready()], [INTAKE]), false)
  // 最後の行でない印は数えない
  assert.equal(intakeReturnedFrom([judged(1), ready(`${shared.ready}\n\n追記`)], [INTAKE]), false)
  // 別の事象の orca の印は judged ではない
  const started = { ...judged(1), body: renderComment({ event: 'started', generation: 1 }).body }
  assert.equal(intakeReturnedFrom([started, ready()], [INTAKE]), false)
})

test('IR5 intakeReturned はコメントを全ページ読み、読めなければ null、読み切れなければ capped', () => {
  const f = fixture()
  try {
    const row = (c: IssueComment) => ({ body: c.body, user: { login: c.login }, author_association: c.association })
    const filler = Array.from({ length: 100 }, () => row(human('雑談')))
    f.put(join(f.dir, 'page1.json'), [row(judged(1)), ...filler.slice(1)])
    f.put(join(f.dir, 'page2.json'), [row(ready())])
    f.hook(
      'api',
      `case "$*" in *"page=2"*) cp '${f.dir}/page2.json' "$GH_STUB_DIR/api" ;; *) cp '${f.dir}/page1.json' "$GH_STUB_DIR/api" ;; esac`,
    )
    assert.equal(intakeReturned('acme/app', 7, [INTAKE]), true)
    // calls.log は %q で escape される
    assert.match(f.calls(), /repos\/acme\/app\/issues\/7\/comments.*page=2/)
    // 2 ページ目だけ読めなければ、印が無いとは読まずに null
    f.hook(
      'api',
      `case "$*" in *"page=2"*) echo 1 > "$GH_STUB_DIR/api.rc" ;; *) rm -f "$GH_STUB_DIR/api.rc"; cp '${f.dir}/page1.json' "$GH_STUB_DIR/api" ;; esac`,
    )
    assert.equal(intakeReturned('acme/app', 7, [INTAKE]), null)
    // 上限のページまで満杯なら全件と言えないので 'capped'（読めないとは分ける）
    f.put(join(f.dir, 'page2.json'), filler)
    f.hook('api', `rm -f "$GH_STUB_DIR/api.rc"; cp '${f.dir}/page2.json' "$GH_STUB_DIR/api"`)
    assert.equal(intakeReturned('acme/app', 7, [INTAKE]), 'capped')
  } finally {
    f.cleanup()
  }
})

test('IR6 fixture の ready と cancel を読める', () => {
  assert.equal(intakeReturnedFrom([judged(1), ready()], [INTAKE]), true)
  assert.equal(intakeReturnedFrom([judged(1), ready(), cancel()], [INTAKE]), false)
  assert.equal(intakeReturnedFrom([judged(1), cancel()], [INTAKE]), false)
})

test('IR7 intakeLogins は intake の設定から login を集める', () => {
  const f = fixture()
  try {
    const paths = ['a.json', 'b.json', 'c.json', 'd.json', 'missing.json'].map((name) => join(f.dir, name))
    f.put(paths[0] ?? '', { github: { login: 'bot-a' } })
    f.put(paths[1] ?? '', { github: { login: 'bot-b' } })
    f.put(paths[2] ?? '', { github: {} })
    f.put(paths[3] ?? '', { github: { login: 'bot-a' } })
    const config = { ...f.config(), intakeConfigs: paths }
    assert.deepEqual(intakeLogins(config), ['bot-a', 'bot-b'])
  } finally {
    f.cleanup()
  }
})

test('IR12 判定より新しい世代の orca の印が後にある spec-ready の印は使い終えたもの', () => {
  const orca = (event: 'started' | 'judged', generation: number): IssueComment => ({
    ...judged(generation),
    body: renderComment({ event, generation, ...(event === 'judged' ? { reason: '判断が要る' } : {}) }).body,
  })
  // 拾い直した世代 2 が始まったあとは、世代 1 の判定のあとの合意を数えない
  assert.equal(intakeReturnedFrom([judged(1), ready(), orca('started', 2)], [INTAKE]), false)
  // 同じ世代の印は使い終えたことにならない
  assert.equal(intakeReturnedFrom([judged(1), ready(), orca('started', 1)], [INTAKE]), true)
  // 印より前の新しい世代の印は関係しない
  assert.equal(intakeReturnedFrom([judged(1), orca('started', 2), ready()], [INTAKE]), true)
  // 信じられない書き手の印は数えない
  assert.equal(
    intakeReturnedFrom([judged(1), ready(), { ...orca('started', 2), login: 'x', association: 'NONE' }], [INTAKE]),
    true,
  )
})

const needsSpec = (generation: number): IssueComment => ({
  body: renderComment({ event: 'needs-spec', generation, reason: 'r', questions: ['q'] }).body,
  login: 'orca-user',
  association: 'OWNER',
})

test('IR13 a spec-ready marker after a needs-spec marker counts as returned by intake', () => {
  assert.equal(intakeReturnedFrom([needsSpec(1), ready()], [INTAKE]), true)
  // 新しい世代の印で使い終えた
  assert.equal(intakeReturnedFrom([needsSpec(1), ready(), judged(2)], [INTAKE]), false)
  // 最新の判定の印は needs-spec
  assert.equal(intakeReturnedFrom([judged(1), needsSpec(2), ready()], [INTAKE]), true)
  // needs-spec より前の合意は数えない
  assert.equal(intakeReturnedFrom([judged(1), ready(), needsSpec(2)], [INTAKE]), false)
  // 信じられない書き手の needs-spec は数えない
  assert.equal(intakeReturnedFrom([{ ...needsSpec(1), login: 'x', association: 'NONE' }, ready()], [INTAKE]), false)
})

const empty = (): AutoState => ({ version: 1, judgingSince: null, issues: {}, projectSync: {} })
const readyRow = (number: number) => ({
  number,
  title: `題${number}`,
  labels: [{ name: 'Ready' }],
  updatedAt: '2026-11-13',
})
// 状態にある Issue を、拾い直せる墓標にする
const tombstone = (s: AutoState, key: string, phase: 'eng' | 'stopped'): void => {
  const issue = s.issues[key]
  assert.ok(issue)
  Object.assign(issue, { phase, endedAt: '2026-11-13T05:00:00Z' })
}

test('IR11 状態に記録の無い Issue が印付きの Ready で拾われると intakeReturned と returnedFromEng が true', () => {
  const f = fixture()
  try {
    f.respond('issue_list', [readyRow(7)])
    const source = f.config().sources[0]
    assert.ok(source)
    const asked: string[] = []
    const s = empty()
    const result = syncIssues(s, [source], new Set(), undefined, undefined, (repo, number) => {
      asked.push(`${repo}#${number}`)
      return true
    })
    assert.deepEqual(result.added, ['acme/app#7'])
    assert.deepEqual(asked, ['acme/app#7'])
    assert.equal(s.issues['acme/app#7']?.intakeReturned, true)
    assert.equal(s.issues['acme/app#7']?.returnedFromEng, true)
    // 印が無ければ今までどおり
    const plain = empty()
    syncIssues(plain, [source], new Set(), undefined, undefined, () => false)
    assert.equal(plain.issues['acme/app#7']?.intakeReturned, false)
    assert.equal(plain.issues['acme/app#7']?.returnedFromEng, false)
    // stopped からの拾い直しでも読み、人が戻した次の拾い直しでは false に戻す
    tombstone(s, 'acme/app#7', 'stopped')
    syncIssues(s, [source], new Set(), undefined, undefined, () => false)
    assert.equal(s.issues['acme/app#7']?.generation, 2)
    assert.equal(s.issues['acme/app#7']?.intakeReturned, false)
    assert.equal(s.issues['acme/app#7']?.returnedFromEng, false)
    // 拾い直さない Issue（判定待ち）は読まない
    asked.length = 0
    syncIssues(s, [source], new Set(), undefined, undefined, (repo, number) => {
      asked.push(`${repo}#${number}`)
      return true
    })
    assert.deepEqual(asked, [])
    // 読み切れなければ（上限のページまで満杯）、merge の関門だけ intake が戻した Issue として扱い、1 行出す。
    // returnedFromEng は制限をゆるめるので、合意を確かめられない capped では立てない（R28）
    const lines: string[] = []
    const capped = empty()
    syncIssues(
      capped,
      [source],
      new Set(),
      (line) => lines.push(line),
      undefined,
      () => 'capped',
    )
    assert.equal(capped.issues['acme/app#7']?.intakeReturned, true)
    assert.equal(capped.issues['acme/app#7']?.returnedFromEng, false)
    assert.equal(lines.filter((line) => line.includes('acme/app#7')).length, 1)
    // eng からの拾い直しで capped なら、returnedFromEng は eng から戻したことだけで立ち、eng-returned は書かない
    const ended: string[] = []
    tombstone(capped, 'acme/app#7', 'eng')
    syncIssues(
      capped,
      [source],
      new Set(),
      () => {},
      (_issue, outcome) => {
        ended.push(outcome)
      },
      () => 'capped',
    )
    assert.equal(capped.issues['acme/app#7']?.generation, 2)
    assert.equal(capped.issues['acme/app#7']?.intakeReturned, true)
    assert.equal(capped.issues['acme/app#7']?.returnedFromEng, true)
    assert.deepEqual(ended, [])
    // stopped からの拾い直しで capped なら returnedFromEng は false
    tombstone(capped, 'acme/app#7', 'stopped')
    syncIssues(
      capped,
      [source],
      new Set(),
      () => {},
      undefined,
      () => 'capped',
    )
    assert.equal(capped.issues['acme/app#7']?.intakeReturned, true)
    assert.equal(capped.issues['acme/app#7']?.returnedFromEng, false)
    // 古い状態（intakeReturned の無いもの）は false として読む
    const old = empty()
    syncIssues(old, [source])
    const issue = old.issues['acme/app#7']
    assert.ok(issue)
    Reflect.deleteProperty(issue, 'intakeReturned')
    writeState('main', old)
    assert.equal(readState('main').issues['acme/app#7']?.intakeReturned, false)
  } finally {
    f.cleanup()
  }
})

// intake の設定に login を書き、Issue のコメント（gh api の一覧）を差し替える
const intakeComments = (f: ReturnType<typeof runtimeFixture>, comments: IssueComment[]): void => {
  f.put(f.raw.intakeConfig, { repos: [{ name: 'acme/app' }, { name: 'other/api' }], github: { login: INTAKE } })
  f.respond(
    'api',
    comments.map((c) => ({ body: c.body, user: { login: c.login }, author_association: c.association })),
  )
}
const outcomes = (): string[] => readHistory('main').map((row) => `${row.key}@${row.generation}:${row.outcome}`)

test('IR8 eng からの拾い直しで印があれば eng-returned を記録しない。印が無ければ記録する', () => {
  for (const [comments, returned] of [
    [[judged(1), ready()], true],
    [[judged(1), human('戻します')], false],
  ] as const) {
    const f = runtimeFixture()
    try {
      const issue = f.track()
      const s = readState('main')
      const current = s.issues[issue.key]
      assert.ok(current)
      Object.assign(current, {
        phase: 'eng',
        endedAt: '2026-11-13T05:00:00Z',
        learn: { aiRoute: 'eng', forced: '', ruleIds: [], recorded: false },
      })
      writeState('main', s)
      intakeComments(f, [...comments])
      f.respond('issue_list', [{ number: 7, title: '題', labels: [{ name: 'bug' }], updatedAt: '2026-11-13' }])
      f.cli('tick')
      const state = readState('main').issues[issue.key]
      assert.equal(state?.generation, 2)
      assert.equal(state?.intakeReturned, returned)
      assert.equal(state?.returnedFromEng, true)
      assert.match(f.calls(), /repos\/acme\/app\/issues\/7\/comments/)
      assert.deepEqual(outcomes(), returned ? [] : ['acme/app#7@1:eng-returned'])
    } finally {
      f.cleanup()
    }
  }
})

test('IR9 コメントを読めなければ拾わず unreadable に入れる', () => {
  const f = fixture()
  try {
    const source = f.config().sources[0]
    assert.ok(source)
    // 状態に記録の無い Issue
    f.respond('issue_list', [readyRow(7)])
    const s = empty()
    const fresh = syncIssues(s, [source], new Set(), undefined, undefined, () => null)
    assert.deepEqual(fresh.added, [])
    assert.ok(fresh.unreadable.includes('acme/app#7'))
    assert.equal(Object.hasOwn(s.issues, 'acme/app#7'), false)
    // eng からの拾い直し。世代を進めず、eng-returned も書かない
    syncIssues(s, [source])
    tombstone(s, 'acme/app#7', 'eng')
    const ended: string[] = []
    const onEnd: EndRecorder = (_issue, outcome) => {
      ended.push(outcome)
    }
    const repick = syncIssues(s, [source], new Set(), undefined, onEnd, () => null)
    assert.ok(repick.unreadable.includes('acme/app#7'))
    assert.equal(s.issues['acme/app#7']?.phase, 'eng')
    assert.equal(s.issues['acme/app#7']?.generation, 1)
    assert.deepEqual(ended, [])
    // 予算が尽きたら読まずに、読めないときと同じく扱う
    f.respond('issue_list', [readyRow(8), readyRow(9)])
    const log = mock.method(console, 'log', () => {})
    const budget = empty()
    const asked: number[] = []
    try {
      beginAutoTick(60_000)
      const result = syncIssues(budget, [source], new Set(), undefined, undefined, (_repo, number) => {
        asked.push(number)
        // 1 件目を読んだところで予算を使い切る
        beginAutoTick(0)
        return false
      })
      assert.deepEqual(asked, [8])
      assert.deepEqual(result.added, ['acme/app#8'])
      assert.ok(result.unreadable.includes('acme/app#9'))
      assert.equal(Object.hasOwn(budget.issues, 'acme/app#9'), false)
    } finally {
      endAutoTick()
      log.mock.restore()
    }
  } finally {
    f.cleanup()
  }
})

const INTAKE_REASON = 'Slack の話し合いで Ready にした Issue なので、merge の前に人が確認します。'
const AUTO_READY_REASON = 'AI が Backlog から Ready にした Issue なので、merge の前に人が確認します。'
// intake が Ready にした世代（autoReady ではない）を、拾う元の autoMerge を変えて仕上げる
const intakeFinish = (autoMerge: boolean) => {
  const f = runtimeFixture()
  const i = f.track('finishing')
  f.result(i)
  f.put(f.configFile, {
    ...f.raw,
    sources: f.raw.sources.map((source, index) =>
      index === 0 ? { ...source, autoReady: true, ...(autoMerge ? { autoMerge } : {}) } : source,
    ),
    repos: { ...f.raw.repos, 'acme/app': { ...f.raw.repos['acme/app'], baseBranch: 'develop' } },
  })
  const s = readState('main')
  const current = s.issues[i.key]
  assert.ok(current)
  Object.assign(current, {
    intakeReturned: true,
    returnedFromEng: true,
    autoReady: false,
    bases: { 'acme/app': 'develop' },
  })
  writeState('main', s)
  f.cli('tick')
  const file = join(f.dir, 'comments.jsonl')
  const comments = existsSync(file)
    ? readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string)
        .join('\n')
    : ''
  return { f, i, comments }
}

test('IR10 intakeReturned の世代は autoMerge が off なら In review、on なら merge できる', () => {
  {
    const { f, i, comments } = intakeFinish(false)
    try {
      assert.equal(readState('main').issues[i.key]?.phase, 'review')
      assert.ok(comments.includes(INTAKE_REASON))
      assert.ok(!comments.includes(AUTO_READY_REASON))
      assert.ok(!f.calls().includes('pr merge'))
    } finally {
      f.cleanup()
    }
  }
  {
    const { f, i, comments } = intakeFinish(true)
    try {
      assert.equal(readState('main').issues[i.key]?.phase, 'done')
      assert.ok(f.calls().includes('pr merge 101 --repo acme/app --squash'))
      assert.ok(!comments.includes(INTAKE_REASON))
    } finally {
      f.cleanup()
    }
  }
})
