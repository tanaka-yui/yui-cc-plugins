import { subjectMatches } from '../../lib/mail-wait.ts'

import assert from 'node:assert/strict'
import { test } from 'node:test'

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
