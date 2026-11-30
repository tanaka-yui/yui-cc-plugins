import { renderComment } from '../../lib/auto-comment.ts'
import { type IssueComment, intakeLogins, intakeReturned, intakeReturnedFrom } from '../../lib/intake-spec.ts'
import { fixture } from '../lib/auto-fixture.ts'

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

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

test('IR5 intakeReturned はコメントを全ページ読み、読めなければ null', () => {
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
    // 上限のページまで満杯なら全件と言えないので null
    f.put(join(f.dir, 'page2.json'), filler)
    f.hook('api', `rm -f "$GH_STUB_DIR/api.rc"; cp '${f.dir}/page2.json' "$GH_STUB_DIR/api"`)
    assert.equal(intakeReturned('acme/app', 7, [INTAKE]), null)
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
