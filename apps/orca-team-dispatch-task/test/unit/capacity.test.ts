import { capacityOf, hostLoad } from '../../lib/capacity.ts'

import assert from 'node:assert/strict'
import { test } from 'node:test'

const GIB = 1024 ** 3
const host = (total: number, free: number, cpus: number) =>
  hostLoad({ result: { host: { totalMemory: total * GIB, availableMemory: free * GIB, cpuCoreCount: cpus } } })

test('CP1 自動の最大は (全メモリ - 8GB) / 4GB とコア数の小さいほうで、1 を下回らない', () => {
  assert.equal(capacityOf(host(32, 24, 10), 0, null).max, 6)
  assert.equal(capacityOf(host(128, 100, 8), 0, null).max, 8)
  assert.equal(capacityOf(host(8, 6, 8), 0, null).max, 1)
})
test('CP2 あと何件は、残りの数と空きメモリに入る数の小さいほうで、0 を下回らない', () => {
  assert.equal(capacityOf(host(32, 24, 10), 1, null).room, 5)
  assert.equal(capacityOf(host(32, 9, 10), 1, null).room, 2)
  assert.equal(capacityOf(host(32, 24, 10), 9, null).room, 0)
})
test('CP3 人が決めた最大は自動に勝つが、空きメモリは超えない', () => {
  assert.deepEqual(capacityOf(host(32, 24, 10), 1, 2), { auto: 6, max: 2, room: 1 })
  assert.deepEqual(capacityOf(host(32, 24, 10), 1, 20), { auto: 6, max: 20, room: 6 })
})
test('CP4 読めない値は null にし、決めた最大があれば数だけで答える', () => {
  assert.deepEqual(hostLoad(null), { memoryTotalMb: null, memoryFreeMb: null, cpus: null, load: null })
  assert.deepEqual(capacityOf(hostLoad(null), 1, null), { auto: null, max: null, room: null })
  assert.deepEqual(capacityOf(hostLoad(null), 1, 3), { auto: null, max: 3, room: 2 })
  assert.equal(capacityOf(host(32, 24, 10), null, 3).room, null)
})
