import { get } from '../../lib/json.ts'
import { findMatch, subjectMatches } from '../../lib/mail-wait.ts'

import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { Json } from '../../lib/json.ts'

test('subjectMatches は件名の先頭が合えば合う', () => {
  assert.equal(subjectMatches('review-verdict: round 2', 'review-verdict: round 2'), true)
  assert.equal(subjectMatches('abort-reviewer: done', 'abort-reviewer:'), true)
  assert.equal(subjectMatches('completion-accepted: abc-1 ok', 'completion-accepted: abc-1'), true)
})

test('subjectMatches は round 1 を round 10 に合わせない', () => {
  assert.equal(subjectMatches('review-verdict: round 10', 'review-verdict: round 1'), false)
  assert.equal(subjectMatches('review-plan: round 12', 'review-plan: round 1'), false)
})

test('subjectMatches は別の round や別の件名に合わない', () => {
  assert.equal(subjectMatches('review-verdict: round 1', 'review-verdict: round 2'), false)
  assert.equal(subjectMatches('heartbeat: tick', 'review-verdict: round 1'), false)
})

const message = (id: string, subject: string): Json => ({ id, subject, body: '' })
const box = [message('m1', 'completion-remediation: n'), message('m2', 'completion-accepted: n')]
const wanted = ['completion-accepted: n', 'completion-remediation: n']

test('findMatch は届いた順で返し、prefer を先に返し、skip を飛ばす', () => {
  assert.equal(get(findMatch(box, wanted), 'id'), 'm1')
  assert.equal(get(findMatch(box, wanted, { prefer: 'completion-accepted: n' }), 'id'), 'm2')
  assert.equal(get(findMatch(box, wanted, { skip: ['m1'] }), 'id'), 'm2')
  assert.equal(
    findMatch(box, ['completion-remediation: n'], { skip: ['m1'], prefer: 'completion-remediation: n' }),
    undefined,
  )
})

test('findMatch の orLater は wanted 以上で一番大きい番号を返す', () => {
  const asked = ['r1', 'r2', 'r10'].map((id) => message(id, `review-plan: round ${id.slice(1)}`))
  assert.equal(get(findMatch(asked, ['review-plan: round 2'], { orLater: true }), 'id'), 'r10')
  assert.equal(get(findMatch(asked, ['review-plan: round 2']), 'id'), 'r2')
  assert.equal(findMatch(asked.slice(0, 1), ['review-plan: round 2'], { orLater: true }), undefined)
  assert.equal(
    get(
      findMatch([message('abort', 'abort-reviewer: done'), ...asked], ['review-plan: round 2', 'abort-reviewer:'], {
        orLater: true,
      }),
      'id',
    ),
    'abort',
  )
})
