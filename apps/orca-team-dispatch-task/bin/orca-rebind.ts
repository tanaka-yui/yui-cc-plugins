// 親端末が入れ替わった dispatch を、今の端末へ引き継ぐ（Run の coordinator と run.json の parent_handle）。
//
// Usage: node orca-rebind.ts --status-dir <d> [--status-dir <d> ...] [--dry-run]
// Exit:  0 = この端末が Run を coordinate し、渡した status dir がそれを記録している（--dry-run は「そうする」と言うだけ）
//        1 = 引き継がなかった（理由は stderr。何も変えていない）/ 2 = 使用法の誤り
//
// ★ **なぜ要るか。**待機・回復・続きの段はどれも run.json の parent_handle で Orca を呼ぶ。親の会話が再開されて端末の
//   handle が変わると、記録は居ない端末を指したままになり、どれも動かない（2026-12-13、weight-and-split-ask。古い handle への
//   `check` は `stable_pane_required`、`terminal show` は `terminal_handle_stale` を返した）。`--auto` は
//   lib/auto-coordinator.ts が同じ引き継ぎをするが、手で起こした dispatch には入口が無く、`run-use` と run.json の
//   書き換えを手でやるしかなかった
// ★ **生きている親からは奪わない。**記録の端末が閉じたと Orca が言うときだけ引き継ぐ（handle が stale、または
//   connected でない）。生きている端末から `run-use` で奪うと、そこで走っている待機が fence されて止まる
// ★ **この端末が別の Run を coordinate しているなら引き継がない。**`run-use` は名指しした Run だけを残し、その端末の
//   ほかの Run の束縛を外す（Orca の coordinator-loop の手引き）。そちらの待機の受信箱が止まる
// ★ **Orca を先に、記録をあとに。**`run-use` のあとで run.json を書けなくても、もう一度走らせれば Orca は既にこの端末を
//   coordinator と言うので、記録だけを書き直す。Run が同じ status dir をあとから渡したときも同じ
import { die, log, parseFlags } from '../lib/cli.ts'
import { readJson, writeAtomic } from '../lib/fs.ts'
import { asArray, asObject, asString, get, type JsonObject } from '../lib/json.ts'
import { failureDetail, receiptOk, runOrca } from '../lib/orca.ts'
import { partOf } from '../lib/parts.ts'

import { join } from 'node:path'

const NAME = 'orca-rebind'
// run-list の 1 ページの上限（Orca 1.4.306 は 100 を越える --limit を invalid_argument で断る）と、読むページ数の上限
const RUN_PAGE = 100
const RUN_PAGES = 100

// この端末が coordinate する、名指しした Run のほかの Run。読み切れなければ null（読めないことを「無い」と取り違えない）
const otherRuns = (me: string, run: string): string[] | null => {
  const found: string[] = []
  let cursor = ''
  for (let page = 0; page < RUN_PAGES; page++) {
    const listed = runOrca([
      'orchestration',
      'run-list',
      '--limit',
      String(RUN_PAGE),
      ...(cursor === '' ? [] : ['--cursor', cursor]),
      '--json',
    ])
    const runs = receiptOk(listed) ? asArray(get(listed.json, 'result', 'runs')) : null
    if (runs === null) {
      log(NAME, `cannot list the Runs of this terminal (${failureDetail(listed)})`)
      return null
    }
    for (const row of runs) {
      const id = asString(get(row, 'id')) ?? ''
      if (get(row, 'coordinator_handle') === me && id !== run) found.push(id)
    }
    cursor = asString(get(listed.json, 'result', 'nextCursor')) ?? ''
    if (cursor === '') return found
  }
  log(NAME, `the Run list did not end within ${RUN_PAGES} pages`)
  return null
}

type Target = { statusDir: string; record: JsonObject; parent: string }

const main = (argv: string[]): number => {
  const { values } = parseFlags(NAME, {
    args: argv,
    options: { 'status-dir': { type: 'string', multiple: true }, 'dry-run': { type: 'boolean' } },
    strict: true,
    allowPositionals: false,
  })
  const statusDirs = values['status-dir'] ?? []
  const dryRun = values['dry-run'] === true
  if (statusDirs.length === 0) return die(NAME, '--status-dir is required')

  const me = process.env.ORCA_TERMINAL_HANDLE ?? ''
  if (me === '') {
    log(NAME, 'ORCA_TERMINAL_HANDLE is not set; run this in the Orca terminal that should own the dispatch')
    return 1
  }

  let run = ''
  const targets: Target[] = []
  for (const statusDir of statusDirs) {
    const record = asObject(readJson(join(statusDir, 'run.json')))
    const parent = asString(record?.parent_handle) ?? ''
    const recordedRun = asString(record?.run_id) ?? ''
    if (record === null || parent === '' || recordedRun === '') {
      return die(NAME, `cannot read the dispatch identity in ${join(statusDir, 'run.json')}`)
    }
    if (run !== '' && run !== recordedRun) return die(NAME, 'the status dirs do not share one Run')
    // ★ 部分の Run はまとめ役の端末のもの。まとめ役が置き換わったときは lib/parts.ts の holdParts が自分で引き継ぐ
    if (partOf(statusDir) !== '') {
      log(
        NAME,
        `${statusDir} is a part of a split task; its coordinator takes its Run over by itself. Nothing was changed`,
      )
      return 1
    }
    run = recordedRun
    targets.push({ statusDir, record, parent })
  }

  const shown = runOrca(['orchestration', 'run-show', '--id', run, '--json'])
  if (!receiptOk(shown)) {
    log(NAME, `cannot read Run ${run} (${failureDetail(shown)}); nothing was changed`)
    return 1
  }
  const coordinator = asString(get(shown.json, 'result', 'run', 'coordinator_handle')) ?? ''
  const stale = targets.filter((target) => target.parent !== me)
  if (coordinator === me && stale.length === 0) {
    process.stdout.write(`this terminal ${me} already coordinates Run ${run}; nothing to do\n`)
    return 0
  }

  if (coordinator !== me) {
    // 記録の端末と Orca の coordinator のどちらも、閉じたと証明できなければ奪わない
    const owners = [...new Set([coordinator, ...stale.map((target) => target.parent)])].filter(
      (handle) => handle !== '',
    )
    for (const owner of owners) {
      const terminal = runOrca(['terminal', 'show', '--terminal', owner, '--json'])
      const code = asString(get(terminal.json, 'error', 'code')) ?? ''
      const closed =
        code === 'terminal_handle_stale' ||
        (receiptOk(terminal) && get(terminal.json, 'result', 'terminal', 'connected') !== true)
      if (closed) continue
      if (receiptOk(terminal)) {
        log(
          NAME,
          `terminal ${owner} still coordinates Run ${run} and is open; run the wait there, or close that terminal and run this again. Nothing was changed`,
        )
      } else {
        log(NAME, `cannot confirm that terminal ${owner} is closed (${failureDetail(terminal)}); nothing was changed`)
      }
      return 1
    }
    const others = otherRuns(me, run)
    if (others === null) {
      log(NAME, 'nothing was changed')
      return 1
    }
    if (others.length > 0) {
      log(
        NAME,
        `this terminal ${me} already coordinates ${others.join(', ')}; taking Run ${run} over would unbind them. Open another Orca terminal and run this there. Nothing was changed`,
      )
      return 1
    }
  }

  if (dryRun) {
    if (coordinator !== me) process.stdout.write(`take Run ${run} over from ${coordinator || 'no terminal'} to ${me}\n`)
    for (const target of stale)
      process.stdout.write(`record ${me} in place of ${target.parent} in ${join(target.statusDir, 'run.json')}\n`)
    return 0
  }

  if (coordinator !== me) {
    const used = runOrca(['orchestration', 'run-use', '--id', run, '--from', me, '--json'], {
      ORCA_TERMINAL_HANDLE: me,
    })
    if (!receiptOk(used) || get(used.json, 'result', 'run', 'coordinator_handle') !== me) {
      log(NAME, `Orca did not hand Run ${run} to this terminal (${failureDetail(used)}); nothing was recorded`)
      return 1
    }
    log(NAME, `this terminal ${me} now coordinates Run ${run} (it was ${coordinator || 'no terminal'})`)
  }
  let rc = 0
  for (const target of stale) {
    const file = join(target.statusDir, 'run.json')
    if (writeAtomic(file, JSON.stringify({ ...target.record, parent_handle: me }))) {
      log(NAME, `recorded ${me} in place of ${target.parent} in ${file}`)
    } else {
      log(NAME, `could not write ${file}; run this again to record the new parent terminal`)
      rc = 1
    }
  }
  if (rc === 0) process.stdout.write(`parent_handle=${me}\nrun_id=${run}\n`)
  return rc
}

process.exitCode = main(process.argv.slice(2))
