import {
  SETUP_WORKTREE_DISK_MB as DISK,
  lanesShortfall,
  SETUP_WORKTREE_MEMORY_MB as MEMORY,
  SETUP_RESERVE_MEMORY_MB as RESERVE,
  recommendLanes,
  worktreeCost,
  worktreesPerIssue,
} from '../../lib/setup-lanes.ts'

import assert from 'node:assert/strict'
import { test } from 'node:test'

test('SU3 recommendLanes obeys memory, disk, CPU and the minimum', () => {
  const spec = {
    cpus: 64,
    memoryTotalMb: RESERVE + 3 * MEMORY,
    memoryFreeMb: 0,
    swapTotalMb: 0,
    diskFreeMb: 100 * DISK,
    measuredAt: '2026-11-17T00:00:00Z',
  }
  assert.equal(recommendLanes(spec), 3)
  assert.equal(recommendLanes({ ...spec, memoryTotalMb: RESERVE + 100 * MEMORY, diskFreeMb: 2 * DISK }), 2)
  assert.equal(recommendLanes({ ...spec, cpus: 1 }), 1)
  assert.equal(recommendLanes({ ...spec, memoryTotalMb: 1 }), 1)
})
test('SU4 worktreesPerIssue counts all role combinations', () => {
  for (const [review_mode, phase_b, count] of [
    ['off', 'off', 1],
    ['on', 'off', 2],
    ['off', 'on', 2],
    ['on', 'on', 4],
  ] as const) {
    assert.equal(worktreesPerIssue({ review_mode, phase_b }, 1), count)
    assert.equal(worktreesPerIssue({ review_mode, phase_b }, 2), count * 2)
  }
})

test('SV10 worktree cost uses the measured maximum with margin and a memory floor', () => {
  const measuredAt = '2026-11-17T00:00:00Z'
  assert.deepEqual(worktreeCost([null]), { memoryMb: 4096, diskMb: 5120, source: 'default' })
  const cost = worktreeCost([
    { peakMemoryMb: 3000, diskGrowthMb: 700, measuredAt },
    { peakMemoryMb: 1000, diskGrowthMb: 900, measuredAt },
    null,
  ])
  assert.deepEqual(cost, { memoryMb: 6000, diskMb: 1800, source: 'measured' })
  assert.deepEqual(worktreeCost([{ peakMemoryMb: 100, diskGrowthMb: 0, measuredAt }]), {
    memoryMb: 4096,
    diskMb: 1,
    source: 'measured',
  })
  assert.equal(
    recommendLanes(
      { cpus: 12, memoryTotalMb: 32768, memoryFreeMb: 0, swapTotalMb: 0, diskFreeMb: 40518, measuredAt },
      cost,
    ),
    4,
  )
})

test('SU54c lanesShortfall names machines whose lanes cannot hold one single-repository Issue', () => {
  const hosts = [
    { name: 'a', lanes: 1 },
    { name: 'b', lanes: 2 },
    { name: 'c', lanes: 4 },
  ]
  assert.deepEqual(lanesShortfall({ review_mode: 'off', phase_b: 'off' }, hosts), [])
  assert.deepEqual(lanesShortfall({ review_mode: 'on', phase_b: 'off' }, hosts), [{ name: 'a', lanes: 1, need: 2 }])
  assert.deepEqual(
    lanesShortfall({ review_mode: 'on', phase_b: 'on' }, hosts).map((h) => h.name),
    ['a', 'b'],
  )
})
