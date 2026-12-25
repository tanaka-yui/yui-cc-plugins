import { parseFlags, parseNow } from '../cli.ts'
import { AGENT_STATES, getSubmission, listByStates } from '../db.ts'
import { COMMAND_DEADLINE_MS, ERROR_LEASE_LOST, MAX_ITEMS_PER_RUN, RUN_LEASE_MS } from '../defaults.ts'
import { writeJson } from '../fs.ts'
import { acquireLease, markCollected, releaseLease } from '../lease.ts'
import { rememberOrcaBin } from '../orca.ts'
import { intakeHome } from '../paths.ts'
import { prepareRun, removeRun } from '../runs.ts'
import { openRuntime } from '../runtime.ts'
import { maskSecrets } from '../secrets.ts'
import { isFatalSlackError } from '../slack-api.ts'
import { buildSpecWork } from '../spec-work.ts'
import { sync } from '../sync.ts'
import { buildWork } from '../work.ts'

import { randomUUID } from 'node:crypto'
export const run = async (argv: string[]): Promise<void> => {
  const { values } = parseFlags('collect', { args: argv, options: { now: { type: 'string' } } })
  const at = parseNow('collect', values.now)
  const now = () => (values.now ? new Date(at) : new Date())
  const opened = openRuntime(intakeHome())
  if (!opened.ok) {
    console.error(opened.reason)
    process.exitCode = 2
    return
  }
  const rt = opened.runtime
  rememberOrcaBin(rt.db)
  const runId = randomUUID()
  const lease = acquireLease(rt.db, 'run', runId, now(), RUN_LEASE_MS)
  if (!lease.ok) {
    console.log('busy')
    rt.db.close()
    process.exitCode = 4
    return
  }
  let collected = false
  let prepared = false
  try {
    const run = prepareRun(rt.db, lease.token, rt.paths.runsDir, runId, now().toISOString())
    if (!run) {
      console.error('lease lost')
      process.exitCode = 2
      return
    }
    prepared = true
    const ctx = { rt, token: lease.token, ttlMs: RUN_LEASE_MS, now, deadline: Date.now() + COMMAND_DEADLINE_MS }
    const report = await sync(ctx)
    if (report.fatal || report.leaseLost) {
      console.error(report.fatal ?? 'lease lost')
      process.exitCode = report.fatal ? 3 : 2
      return
    }
    const result = await buildWork(ctx, listByStates(rt.db, AGENT_STATES), runId, run.paths)
    for (const skipped of result.skipped) console.log(`skipped id=${skipped.id} reason=${maskSecrets(skipped.reason)}`)
    for (const id of result.failed)
      console.log(maskSecrets(`failed id=${id} reason=${getSubmission(rt.db, id)?.lastError ?? 'thread_not_found'}`))
    // 致命エラーとリースの喪失なら書かずに止める。true は続けてよい
    const proceed = (stop: string | null): boolean => {
      if (stop && isFatalSlackError(stop)) {
        console.error(stop)
        process.exitCode = 3
        return false
      }
      if (stop === ERROR_LEASE_LOST) {
        console.error(stop)
        process.exitCode = 2
        return false
      }
      return true
    }
    if (!proceed(result.stop)) return
    // spec talk の item も submission の item と同じ 1 回の上限（MAX_ITEMS_PER_RUN）に数える。
    // buildWork が締め切りなどで止まった回は読まない
    const spec = result.stop
      ? { specs: [], stop: null }
      : await buildSpecWork(ctx, run.paths, MAX_ITEMS_PER_RUN - result.work.items.length)
    if (!proceed(spec.stop)) return
    const work = { ...result.work, specs: spec.specs }
    const items = work.items.length + work.specs.length
    if (items === 0) {
      console.log('items=0')
      return
    }
    writeJson(run.paths.workFile, work)
    if (!markCollected(rt.db, lease.token, now())) {
      console.error('lease lost')
      process.exitCode = 2
      return
    }
    collected = true
    console.log(`items=${items}\nrun=${runId}\nwork=${run.paths.workFile}`)
  } finally {
    if (!collected) {
      releaseLease(rt.db, lease.token)
      if (prepared) removeRun(rt.db, rt.paths.runsDir, runId)
    }
    rt.db.close()
  }
}
