// ユーザーが止めると決めた役を止める / 停滞の判定を数え直す（旧版 orca-stop の移植）。
//
// Usage: node orca-stop.ts --status-dir <d> --role <role>
//        node orca-stop.ts --status-dir <d> --snooze
// Exit:  0 = 止めた（決着済み・止め済みで何もしなかった場合を含む）/ 1 = 止め切れなかった / 2 = 使用法エラー
//
// ★ **止めるかどうかを決めるのはユーザーである。**子は待機に期限を持たず、親（orca-wait.ts）は停滞を
//   見つけて exit 8 で知らせるだけで、自分では何も止めない。これはユーザーが選んだあとに親が呼ぶ口である。
//
// ★ **止まっている子が協力してくれる前提を置かない。**message で「終われ」と頼むのではなく、Orca に止めさせる。
//
// ★ **記録してから止める。**`stopped.json` の無いまま止めると、orca-wait.ts からは worker が消えたように
//   見え、exit 4 と orca-recover.ts の置き換えに回ってしまう。
import { die, log } from '../lib/cli.ts'
import { manualMail } from '../lib/dispatch.ts'
import { readJson, writeAtomic } from '../lib/fs.ts'
import { asArray, asObject, asString, get, type JsonObject } from '../lib/json.ts'
import {
  dispatchSettled,
  failureDetail,
  GONE_STATES,
  listWorkers,
  receiptOk,
  recordOnly,
  releaseState,
  runOrca,
  workerState,
  workerStateClass,
} from '../lib/orca.ts'
import { adoptStart, confirmStop, isSplit, partDirs, partOf, partState, stopState } from '../lib/parts.ts'
import { remoteWorker } from '../lib/remote-evidence.ts'
import { hostReachable } from '../lib/setup-host.ts'
import { nowSeconds, runNode } from '../lib/sys.ts'
import { switchCommand } from '../lib/terminals.ts'

import { accessSync, constants, existsSync, mkdirSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const NAME = 'orca-stop'
const SEND = join(dirname(fileURLToPath(import.meta.url)), 'orca-send.ts')

// 相方への知らせ。reviewer を止めたら依頼側へ review-skipped、作る役を止めたら reviewer へ abort-reviewer
const PEERS: { [role: string]: { peer: string; subject: string; body: (role: string) => string } } = {
  design_review: {
    peer: 'design',
    subject: 'review-skipped: stopped by the user',
    body: (role) => `the ${role} reviewer was stopped by the user; continue without review`,
  },
  exec_review: {
    peer: 'exec',
    subject: 'review-skipped: stopped by the user',
    body: (role) => `the ${role} reviewer was stopped by the user; continue without review`,
  },
  design: {
    peer: 'design_review',
    subject: 'abort-reviewer: stopped by the user',
    body: (role) => `the ${role} worker was stopped by the user; there is nothing more to review`,
  },
  exec: {
    peer: 'exec_review',
    subject: 'abort-reviewer: stopped by the user',
    body: (role) => `the ${role} worker was stopped by the user; there is nothing more to review`,
  },
}

// ★ **停滞の時計を今から数え直す。**止めた直後もタスクの最終変化時刻はまだ古いので、数え直さないと
//   次の周回で同じタスクがすぐ停滞に戻る
const snooze = (statusDir: string): boolean => {
  const file = join(statusDir, 'stall.json')
  const current: JsonObject = { ...(asObject(readJson(file)) ?? {}), snoozed_at: nowSeconds() }
  Reflect.deleteProperty(current, 'detected_at')
  Reflect.deleteProperty(current, 'idle_min')
  return writeAtomic(file, `${JSON.stringify(current)}\n`)
}

// ★ Orca に worker を止めさせる。**端末を直接閉じない**（`terminal close` で閉じると、Orca はその worker を
//   retained / retainedReason: user_takeover として残し、worker-release でも解放できない。記録から外せば
//   [C7] が Run 全体の片付けを止める。2026-09-23 の P1 の dispatch で実測）。
//   Orca が決着済みと言う worker は worker-release（出力を保存してから閉じる）。決着していない worker には
//   release が効かない（Orca は active な端末を保持する）ので worker-stop（dispatch を fence して、その worker の
//   端末だけを閉じる）。**状態が読めなければどちらも打たない** — 生死の分からないものには触らない
const stopWorker = (
  run: string,
  dispatch: string,
  role: string,
  environment: string,
): { ok: boolean; line: string } => {
  const kept = `${role} is recorded as stopped`
  const shown = runOrca(['orchestration', 'worker-show', '--dispatch', dispatch, '--json'])
  if (!receiptOk(shown) || asObject(get(shown.json, 'result')) === null) {
    return {
      ok: false,
      line: `cannot read the worker state for dispatch ${dispatch}; ${kept}, but nothing was stopped`,
    }
  }
  const status = asString(get(shown.json, 'result', 'dispatch', 'status')) ?? ''
  const state = workerState(shown.json)
  // ★ **どちらへ進めるかの証拠が揃ったときだけ打つ。**決着の証拠があれば release、走っている証拠があれば stop
  //   （分類は lib/orca.ts）。state / status が無い・知らない値（outcome_unknown など）は「読めない」と同じく、何も打たない
  //   ★ **未確認（start_unknown）には stop を打つ。**生死のどちらの証拠でもないが、worker-stop は dispatch を fence して
  //   その worker の端末だけを閉じるので、生きていても死んでいても「止める」として正しい。決着していれば dispatch の
  //   status が先に決着を言うので、出力を保存せずに閉じることもない。Orca は start_unknown の worker への worker-stop を
  //   受け付ける（2026-09-24 に手で確認）。以前はここで何も打たず、止めると決めた役が止まらなかった
  const kind = workerStateClass(state)
  const settled = dispatchSettled(status) || kind === 'settled'
  const running = !settled && (kind === 'live' || kind === 'unconfirmed')
  if (!settled && !running) {
    return {
      ok: false,
      line: `cannot tell whether the worker for dispatch ${dispatch} has settled (state '${state || 'none'}', status '${status || 'none'}'); ${kept}, but nothing was stopped`,
    }
  }
  const verb = settled ? 'worker-release' : 'worker-stop'
  const result = runOrca(['orchestration', verb, '--dispatch', dispatch, '--json'])
  if (!receiptOk(result)) {
    return { ok: false, line: `${verb} failed for ${role} (dispatch ${dispatch}, ${failureDetail(result)}); ${kept}` }
  }
  // ★ receipt の ok だけでは「閉じた」と言えない（実測 O43）。orca-cleanup.ts と同じ worker-list から読み直す
  const worker = (run === '' ? null : listWorkers(run))?.find((entry) => get(entry, 'dispatchId') === dispatch)
  // ★ 遠くの worker の行は state を持たないことがある（lib/auto-cleanup.ts の 2026-11-17 の実測）。そのときは
  //   そのマシンの worker-show の liveness で決める。releaseState が保持と言うなら、下で保持のまま報告する。
  //   terminalState の retained は止まったあとも返る（CLAUDE.md の A5-3）ので、それだけでは保持と読まない
  const stated = asString(get(worker, 'resource', 'releaseState')) ?? ''
  if (environment !== '' && stated === '' && !GONE_STATES.includes(releaseState(worker))) {
    const verdict = remoteWorker(dispatch, environment, runOrca)
    if (verdict === 'exited') {
      return { ok: true, line: `stopped ${role} (dispatch ${dispatch}; its machine says that the worker exited)` }
    }
    return {
      ok: false,
      line: `${verb} was accepted for ${role} (dispatch ${dispatch}), but its machine does not say that the worker exited (${verdict}); ${kept}`,
    }
  }
  if (worker === undefined) {
    return {
      ok: false,
      line: `${verb} was accepted for ${role} (dispatch ${dispatch}), but its state could not be read back; ${kept}`,
    }
  }
  const release = releaseState(worker)
  if (GONE_STATES.includes(release)) {
    return { ok: true, line: `stopped ${role} (dispatch ${dispatch}; ${verb} closed its terminal)` }
  }
  const reason = asString(get(worker, 'resource', 'retainedReason'))
  const why = `releaseState: ${release || 'unknown'}${reason === null ? '' : `, retainedReason: ${reason}`}`
  return {
    ok: false,
    line: `${verb} was accepted for ${role} (dispatch ${dispatch}), but Orca still holds its terminal (${why}); ${kept}, and Step 5 decides what happens to that terminal`,
  }
}

const recordStop = (file: string, confirmed = false): boolean => {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const time = nowSeconds()
    return writeAtomic(
      file,
      `${JSON.stringify({ stopped_at: time, by: 'user', ...(confirmed ? { confirmed_at: time } : {}) })}\n`,
    )
  } catch {
    return false
  }
}

const stopPartRole = (partDir: string, role: string, prefix = ''): boolean => {
  const show = (line: string): void => log(NAME, prefix + line)
  const file = join(partDir, 'roles', role, 'stopped.json')
  if (stopState(partDir, role) === 'stopped') return true

  const workersFile = join(partDir, 'workers.json')
  const field = (key: string): string => asString(get(readJson(workersFile), 'roles', role, key)) ?? ''
  let dispatch = field('dispatch')
  if (!dispatch) {
    if (!field('task')) {
      show(`role '${role}' has no dispatch recorded in ${partDir}; nothing was stopped`)
      return false
    }
    const adopted = adoptStart(partDir, role)
    if (adopted === 'unreadable') {
      show(`cannot read whether ${role} was started; nothing was stopped`)
      return false
    }
    if (adopted === 'none') {
      if (recordStop(file, true)) return true
      show(`could not record that ${role} never started`)
      return false
    }
    dispatch = field('dispatch')
  }
  if (!existsSync(file) && !recordStop(file)) {
    show(`could not record that ${role} was stopped; its worker was left running`)
    return false
  }
  if (confirmStop(partDir, role) === 'confirmed') return true
  const run = asString(get(readJson(join(partDir, 'run.json')), 'run_id')) ?? ''
  const stopped = stopWorker(run, dispatch, role, field('environment'))
  show(stopped.line)
  if (confirmStop(partDir, role) === 'confirmed') return true
  const terminal = field('terminal')
  const where = terminal ? ` with ${switchCommand(terminal, field('environment'))}` : ''
  show(
    `${role}: Orca does not say that dispatch ${dispatch} ended; run this again. If it says the same, look at its terminal${where} and close it if the worker still runs there`,
  )
  return false
}

const stopParts = (taskDir: string): boolean => {
  let confirmed = true
  for (const part of partDirs(taskDir).map(partState)) {
    if (part.state === 'unreadable') {
      log(NAME, `${part.slug}: its record cannot be read; nothing was stopped`)
      confirmed = false
    }
    for (const role of part.open) if (!stopPartRole(part.dir, role, `${part.slug}: `)) confirmed = false
  }
  return confirmed
}

const main = (argv: string[]): number => {
  let statusDir = ''
  let role = ''
  let snoozing = false
  for (let index = 0; index < argv.length; ) {
    const flag = argv[index] ?? ''
    if (flag === '--snooze') {
      snoozing = true
      index += 1
      continue
    }
    const value = argv[index + 1]
    if (flag !== '--status-dir' && flag !== '--role') return die(NAME, `unknown option: ${flag}`)
    if (value === undefined) return die(NAME, `${flag} requires a value`)
    if (flag === '--status-dir') statusDir = value
    else role = value
    index += 2
  }
  if (statusDir === '') return die(NAME, '--status-dir is required')
  if (snoozing && role !== '') return die(NAME, 'pass either --role or --snooze, not both')
  if (!snoozing && role === '') return die(NAME, 'pass --role <role> or --snooze')
  const workersFile = join(statusDir, 'workers.json')
  try {
    accessSync(workersFile, constants.R_OK)
  } catch {
    return die(NAME, `cannot read the dispatch state in ${statusDir}`)
  }

  if (snoozing) {
    if (!snooze(statusDir)) {
      log(NAME, `could not record the snooze in ${statusDir}/stall.json`)
      return 1
    }
    log(NAME, `the stall clock for ${basename(statusDir)} restarts now`)
    return 0
  }

  const workers = readJson(workersFile)
  const field = (name: string, value: string): string => asString(get(workers, 'roles', name, value)) ?? ''
  const task = field(role, 'task')
  const dispatch = field(role, 'dispatch')
  const part = partOf(statusDir) !== ''
  const cascade = isSplit(statusDir) && get(workers, 'integration_role') === role
  if (!part && (task === '' || dispatch === '')) {
    log(NAME, `role '${role}' has no dispatch recorded in ${statusDir}; nothing was stopped`)
    if (cascade) stopParts(statusDir)
    return 1
  }
  // ★ 役の receipt が在れば決着している（その役は worker_done を送った）
  const received = asArray(readJson(join(statusDir, 'received.json')))
  const settled = (name: string): boolean => {
    const prefix = `worker_done|${field(name, 'task')}|${field(name, 'dispatch')}|`
    return (
      field(name, 'task') !== '' &&
      field(name, 'dispatch') !== '' &&
      (received ?? []).some((item) => typeof item === 'string' && item.startsWith(prefix))
    )
  }
  const stoppedFile = (name: string): string => join(statusDir, 'roles', name, 'stopped.json')
  // ★ 知らせる相手は「dispatch が在り、決着しておらず、止められていない」役だけ
  const waiting = (name: string): boolean =>
    field(name, 'dispatch') !== '' && !settled(name) && !existsSync(stoppedFile(name))

  let rc = 0
  let acted = false
  if (settled(role)) {
    // 1. 決着済みなら記録も止めることもしない。止める対象がもう無い
    log(NAME, `${role} has already settled; nothing to stop`)
  } else if (part) {
    acted = stopState(statusDir, role) !== 'stopped'
    if (!stopPartRole(statusDir, role)) {
      if (!existsSync(stoppedFile(role))) return 1
      rc = 1
    }
  } else if (existsSync(stoppedFile(role))) {
    // ★ **止め直しを失敗にしない。**記録を上書きせず、止めた worker を止め直さない
    log(NAME, `${role} was already stopped; nothing to stop`)
  } else {
    // ★ **つながらないマシンの役は、記録する前に断る。**記録だけ残ると、待機は動き続ける worker の成果を「ユーザーが
    //   止めた」として捨て、もう一度呼んでも「止め済み」になって停止は届かない。--auto の記録には尋ねない。
    //   Orca の中でだけ切れたマシンは、手元の記録で見分ける
    const environment = field(role, 'environment')
    const away = (): boolean => {
      if (environment === '' || !manualMail(workers)) return false
      if (hostReachable(environment)) {
        const shown = runOrca(['orchestration', 'worker-show', '--dispatch', dispatch, '--json'])
        if (!receiptOk(shown) || !recordOnly(shown.json)) return false
      }
      const machine = asString(get(workers, 'machine')) || environment
      log(
        NAME,
        `${role} runs on ${machine}, which is not reachable; nothing was recorded or stopped. Run this again when the machine is back`,
      )
      return true
    }
    if (away()) return 1
    // 2. 記録する。**書けなければ止めない**
    if (!recordStop(stoppedFile(role))) {
      log(NAME, `could not record that ${role} was stopped; its worker was left running`)
      if (cascade) stopParts(statusDir)
      return 1
    }
    acted = true
    // 3. Orca に止めさせる。止め切れなくても 2 の記録は残す（待機は止めた役として扱える）
    const run = asString(get(readJson(join(statusDir, 'run.json')), 'run_id')) ?? ''
    const outcome = stopWorker(run, dispatch, role, environment)
    // 確かめたあとで切れたときも同じ。今書いた記録を戻して、断ったのと同じ形で終わる
    if (!outcome.ok && away()) {
      rmSync(stoppedFile(role), { force: true })
      return 1
    }
    log(NAME, outcome.line)
    if (!outcome.ok) rc = 1
  }

  if (cascade && !stopParts(statusDir)) rc = 1

  // 4. 相方へ知らせる。**送れなくても 1〜3 は覆さない。**決着済み・止め済みでも送る —
  //   ★ **reviewer は verdict を届けられないまま決着しうる。**依頼側は `review-verdict:` か `review-skipped:`
  //   でしか待機を抜けないので、ここで送らないと永久に待つ。reviewer も依頼か `abort-reviewer:` でしか抜けない
  const peer = PEERS[role]
  if (peer !== undefined && waiting(peer.peer)) {
    const sent = runNode(SEND, [
      '--workers',
      workersFile,
      '--to',
      peer.peer,
      '--subject',
      peer.subject,
      '--body',
      peer.body(role),
    ])
    process.stderr.write(sent.stderr)
    if (sent.rc === 0) acted = true
    else log(NAME, `could not tell ${peer.peer} that ${role} was stopped; it may keep waiting`)
  }
  // 何かをしたときだけ停滞の時計を数え直す
  if (acted && !snooze(statusDir)) {
    log(NAME, `could not restart the stall clock for ${basename(statusDir)}; the next wait may report it again`)
  }
  return rc
}

process.exitCode = main(process.argv.slice(2))
