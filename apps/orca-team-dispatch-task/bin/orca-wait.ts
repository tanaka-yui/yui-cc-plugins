// 自分の worker たちの worker_done を待つ。
// Usage: node orca-wait.ts --status-dir <d> [--status-dir <d> ...] [--max-waits <n>]
//        [--timeout-ms <n>] [--stall-after-min <n>] [--on-stall ask|report]
// Exit: 0 全件成功 / 5 失敗 / 1 batch 不明 / 2 使用法 / 3 時間切れ / 4 transport 不明
//       / 6 worker の質問 / 8 停滞 / 9 段の終わり（phase_b=on で exec がまだ起動されていない）
//       / 10 続けて頼む light の 1 回分の報告（round_ready の行。同じ報告では二度戻らない）
// --timeout-ms は 1 回の check --wait の窓の長さ。待機全体の上限は --max-waits × --timeout-ms
//   （既定 288 × 5 分 = 24 時間）で、窓が明けても何も無ければ黙って次の窓を待つ
// ★ cursor は ack だけで進む。batch を全件処理できなければ ack しない。
import { readPlanResult } from '../lib/auto-request.ts'
import { awaitingSince, fileMtime, workerLastChange } from '../lib/awaiting.ts'
import { die, log } from '../lib/cli.ts'
import { manualMail, startIncomplete } from '../lib/dispatch.ts'
import { readJson, writeAtomic } from '../lib/fs.ts'
import { allMail } from '../lib/inbox.ts'
import { asArray, asObject, asString, get, type Json, type JsonObject, parseJson } from '../lib/json.ts'
import { materialize, parseEnvelope } from '../lib/mail-artifacts.ts'
import { MAIL_ENVELOPE_MAX_BYTES } from '../lib/mail-spec.ts'
import { repoTargets, roleWorktrees } from '../lib/multi-repo.ts'
import {
  dispatchSettled,
  failureDetail,
  type OrcaResult,
  orcaBin,
  receiptArray,
  receiptOk,
  recordOnly,
  runOrca,
  workerEnded,
  workerState,
  workerStateClass,
  workerTerminal,
} from '../lib/orca.ts'
import {
  confirmStop,
  coordinatorHandle,
  holdParts,
  isSplit,
  type PartState,
  partDirs,
  partOf,
  partState,
  SEEN_FILE,
  stopState,
} from '../lib/parts.ts'
import { fetchBranch, originReadable, remoteHead } from '../lib/remote-branch.ts'
import {
  awaitsRequest,
  currentRound,
  finishAsked,
  ROUND_READY,
  ROUND_REMEDIATION,
  ROUND_ROLE,
  type Round,
  readRound,
  usesRounds,
  writeRound,
} from '../lib/round.ts'
import { shellQuote } from '../lib/setup-automation.ts'
import { hostReachable } from '../lib/setup-host.ts'
import { envCount, nowSeconds, run, runNode, sleepSeconds } from '../lib/sys.ts'
import { switchCommand } from '../lib/terminals.ts'
import { BUILDING_FILE, plansOnly, weightOf } from '../lib/weight.ts'

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const NAME = 'orca-wait'
const HERE = dirname(fileURLToPath(import.meta.url))
// 移植元の理由（bin/orca-wait.sh）:
// ★ **既定は 24 時間**（5 分 × 288）。子は待機に期限を持たないので、これは子を見捨てる期限では
//   ない。24 時間ごとに exit 3 で状況を報告し、親が呼び直すための区切りである。
// ★ **停滞の既定は 120 分。**子が書くものがそれだけ変わらなければ知らせる（止めはしない）。
const DEFAULT_MAX_WAITS = 288
const DEFAULT_TIMEOUT_MS = 300000
const DEFAULT_STALL_MIN = 120
const ROUND_EXIT = 10
const CONTINUE_START = 'run the "continue with" command that orca-start.ts printed for it'
type Entry = { statusDir: string; role: string; task: string; dispatch: string }
type Expected = { parent: string; run: string; entries: Entry[] }
type State = {
  statusDirs: string[]
  maxWaits: number
  timeoutMs: number
  onStall: 'ask' | 'report'
  stallSeconds: number
  wakeInterval: number
  waiterRetry: number
  waiterTries: number
  settleGrace: number
  expected: Expected
  settleSeen: Map<string, number>
  unconfirmedSeen: Set<string>
  awaitingSeen: Map<string, number>
  noted: Set<string>
  unknown: { type: string; task: string; dispatch: string; batch: string }
  held: string
  // 手で起こした遠くの役のマシン（environment）。away はつながらないと言ったもの、cut は今の周回でつながらないと分かったもの、
  // stuck は今の周回の drain を止めたもの
  away: Set<string>
  cut: Set<string>
  stuck: Set<string>
  // stuck の間の停滞の時計（status dir ごと）。止まっている message 自身は毎周やり直され、差し戻しの completion.json や
  // 決着の status.json を書き直すので、時計を止めておく
  stuckClock: Map<string, number>
  // 今の batch で処理し終えた message の id と、決着し終えた dispatch。stuck で残した batch の読み直しだけが飛ばす
  handled: Set<string>
  parts: { taskDir: string; rows: Json[] } | null
}
const string = (value: Json | undefined): string => asString(value) ?? ''
const object = (value: Json | undefined): JsonObject => asObject(value) ?? {}
const array = (value: Json | undefined): Json[] | null => asArray(value)
const read = (statusDir: string, name: string): Json | null => readJson(join(statusDir, name))
const write = (statusDir: string, name: string, content: Json): boolean =>
  writeAtomic(join(statusDir, name), `${JSON.stringify(content)}\n`)
const readable = (file: string): boolean => {
  try {
    readFileSync(file)
    return true
  } catch {
    return false
  }
}
const nonempty = (file: string): boolean => {
  try {
    return statSync(file).size > 0
  } catch {
    return false
  }
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ **鍵は status dir ではなく (status dir, role) の組である。**レビューモードでは 1 つの
//   タスクが 2 つの dispatch を持ち、**両方が worker_done を送る**。status dir 単位で
//   期待集合を作ると reviewer の message が未知になり、`batch carries a message this
//   version cannot handle` で **batch ごと永久に詰まる**。
//
// ★ **期待集合は組み直せる必要がある。**`orca-start.ts --phase exec` は、この待機が
//   走っている最中に `workers.json` へ 2 段目の dispatch を足す。起動時に 1 度読んだ
//   きりだと、その dispatch の message が「未知」になって batch ごと落ちる
//   （実測 2026-09-11: exec の merge_ready が `unknown dispatch` で exit 1 になった）。
//
// ★ **まだ起動していない役は飛ばす。**片方だけ在るのは記録の破れなので開始時に閉じる —
//   dispatch を知らない worker の worker_done は routing できず、batch を詰まらせる。
//
// ★ **同じ (task, dispatch) を 2 つが名乗ってはならない**（2 つの dir でも、
//   1 つの dir の 2 役でも同じ事故である）。idx_of は先頭しか返さない
//   ので、batch は 1 つ目だけに記録されたまま ack される。2 つ目は永久に settle せず
//   receipt も残らない。他の identity 不一致と同じく **開始時に閉じる**
const loadRoles = (statusDirs: string[], parts?: { run: string; parent: string }): Expected => {
  let parent = parts?.parent ?? ''
  let run = parts?.run ?? ''
  const entries: Entry[] = []
  for (const statusDir of statusDirs) {
    if (!readable(join(statusDir, 'run.json')) || !readable(join(statusDir, 'workers.json'))) {
      if (!parts) die(NAME, `cannot read the dispatch state in ${statusDir}`)
      log(NAME, `skipping unreadable part record in ${statusDir}`)
      continue
    }
    const currentParent = string(get(read(statusDir, 'run.json'), 'parent_handle'))
    const currentRun = string(get(read(statusDir, 'run.json'), 'run_id'))
    if (
      parts &&
      (currentParent !== parts.parent ||
        currentRun !== parts.run ||
        !asObject(get(read(statusDir, 'workers.json'), 'roles')))
    ) {
      log(NAME, `skipping unreadable part record in ${statusDir}`)
      continue
    }
    if (currentParent === '' || currentRun === '') die(NAME, `the dispatch identity is incomplete in ${statusDir}`)
    if (parent !== '' && parent !== currentParent) die(NAME, 'the status dirs do not share one parent terminal')
    if (run !== '' && run !== currentRun) die(NAME, 'the status dirs do not share one Run')
    let found = false
    const roles = object(get(read(statusDir, 'workers.json'), 'roles'))
    for (const role of Object.keys(roles).sort()) {
      const task = string(get(roles[role], 'task'))
      const dispatch = string(get(roles[role], 'dispatch'))
      if (task === '' && dispatch === '') continue
      if (task === '' || dispatch === '') {
        if (!parts) {
          const unstarted = dispatch === '' && manualMail(read(statusDir, 'workers.json'))
          die(
            NAME,
            `the dispatch identity is incomplete for role '${role}' in ${statusDir}${unstarted ? `. Its start did not complete: ${CONTINUE_START}, then run this wait again; or leave this task out of the wait` : ''}`,
          )
        }
        log(NAME, `skipping the incomplete dispatch record for ${role} in ${statusDir}`)
        continue
      }
      if (entries.some((entry) => entry.task === task && entry.dispatch === dispatch)) {
        die(NAME, `the same dispatch is named twice (task '${task}' dispatch '${dispatch}')`)
      }
      entries.push({ statusDir, role, task, dispatch })
      found = true
    }
    if (!found && !parts) die(NAME, `no dispatched role is recorded in ${statusDir}`)
    parent = currentParent
    run = currentRun
  }
  return { parent, run, entries }
}
const rolesKey = (state: State): string =>
  state.expected.entries.map((entry) => `${entry.task}|${entry.dispatch}`).join('\n')
// 移植元の理由（bin/orca-wait.sh）:
// ★ 添字が (task, dispatch) の鍵である。bash 3.2 に連想配列は無いので、
//   T_SD/T_ROLE/TASKS/DISPS を同じ添字で引ける整数を map の key として使う。
const indexOf = (state: State, task: string, dispatch: string): number =>
  state.expected.entries.findIndex((entry) => entry.task === task && entry.dispatch === dispatch)
// ★ 読めない記録を「置き換えられた」と誤認すると worker_done を ack で失う。
const currentState = (entry: Entry): 'current' | 'superseded' | 'unreadable' | 'mismatch' => {
  const workers = asObject(readJson(join(entry.statusDir, 'workers.json')))
  const roles = asObject(workers?.roles)
  const record = asObject(roles?.[entry.role])
  if (workers === null || roles === null || record === null) return 'unreadable'
  if (string(record.dispatch) === entry.dispatch) return 'current'
  if ((array(record.superseded) ?? []).includes(entry.dispatch)) return 'superseded'
  return 'mismatch'
}
// superseded は「この役の今の試行ではない dispatch」。why はそれを読み流す理由として log に出す
type Superseded = { kind: 'superseded'; statusDir: string; role: string; why: string }
const followUpWhy = (role: string): string =>
  `it comes from a follow-up dispatch Orca started for ${role} after its work had finished`
const supersededBy = (statusDirs: string[], dispatch: string): Superseded | { kind: 'unreadable' } | null => {
  for (const statusDir of statusDirs) {
    const workers = asObject(readJson(join(statusDir, 'workers.json')))
    const roles = asObject(workers?.roles)
    if (roles === null) return { kind: 'unreadable' }
    for (const [role, record] of Object.entries(roles)) {
      if ((array(get(record, 'superseded')) ?? []).includes(dispatch))
        return { kind: 'superseded', statusDir, role, why: `it was replaced (superseded) for ${role} in ${statusDir}` }
      if ((array(get(record, 'follow_ups')) ?? []).includes(dispatch))
        return { kind: 'superseded', statusDir, role, why: followUpWhy(role) }
    }
  }
  return null
}
type Resolved = { kind: 'current'; index: number } | Superseded | { kind: 'unreadable' } | { kind: 'unknown' }
const resolveDispatch = (state: State, task: string, dispatch: string): Resolved => {
  const index = indexOf(state, task, dispatch)
  const entry = state.expected.entries[index]
  if (entry !== undefined) {
    const current = currentState(entry)
    if (current === 'current') return { kind: 'current', index }
    if (current === 'unreadable') return { kind: 'unreadable' }
    // 期待集合に残る旧 dispatch は読み直しへ渡す。ここで無視すると health check が旧試行を見続ける。
    if (current === 'superseded') return { kind: 'unknown' }
    return { kind: 'unknown' }
  }
  const replaced = supersededBy(state.statusDirs, dispatch)
  return replaced ?? followUp(state, dispatch) ?? closedOutside(state, dispatch) ?? { kind: 'unknown' }
}
// その dispatch の役（置き換え前や followUp の dispatch も含む）
const roleOfDispatch = (statusDir: string, dispatch: string): string => {
  if (dispatch === '') return ''
  for (const [role, record] of Object.entries(object(get(read(statusDir, 'workers.json'), 'roles')))) {
    const ids = [
      get(record, 'dispatch'),
      ...(array(get(record, 'superseded')) ?? []),
      ...(array(get(record, 'follow_ups')) ?? []),
    ]
    if (ids.includes(dispatch)) return role
  }
  return ''
}
// ★ **待機に入れていないタスクの役も、同じ Run のメールを送る。**起動が途中で止まった遠くのタスクは待機に入れられない
//   （loadRoles が断る）のに、もう起きたレビュー役の escalation や worker_done は届き、ほかのタスクの待機を exit 1 で止めた。
//   隣の status dir（<repo>/.dispatch/<slug>）の記録から、どのタスクのどの役かを引く
const outsideRole = (state: State, dispatch: string): { statusDir: string; role: string } | null => {
  if (state.parts) return null
  const own = state.statusDirs.map((dir) => resolve(dir))
  for (const root of new Set(own.map(dirname))) {
    if (basename(root) !== '.dispatch') continue
    for (const statusDir of readdirSync(root).map((name) => join(root, name))) {
      if (own.includes(statusDir) || string(get(read(statusDir, 'run.json'), 'run_id')) !== state.expected.run) continue
      const role = roleOfDispatch(statusDir, dispatch)
      if (role !== '') return { statusDir, role }
    }
  }
  return null
}
// 手で起こした遠くのタスクの、ユーザーが止めた役と決着した役のメールは読み流す。止めても無くならないので、残すと抜け道が無い
const closedOutside = (state: State, dispatch: string): Superseded | null => {
  const found = outsideRole(state, dispatch)
  if (found === null || !manualMail(read(found.statusDir, 'workers.json'))) return null
  const outcome = roleOutcome(found.statusDir, found.role) ?? ''
  if (outcome === '') return null
  const who = `${found.role} of ${basename(found.statusDir)}, a task that is not in this wait`
  const why = outcome === 'stopped' ? `the user stopped ${who}` : `${who}, has already settled (${outcome})`
  return { kind: 'superseded', ...found, why }
}
const sayOutside = (state: State, dispatch: string): void => {
  const found = outsideRole(state, dispatch)
  if (found === null) return
  const { statusDir, role } = found
  const who = `the message comes from ${role} of ${basename(statusDir)}, a task of this Run that is not in this wait`
  const both = `run this wait again with --status-dir ${shellQuote(statusDir)} as well`
  const workers = read(statusDir, 'workers.json')
  // task-create より前で止まった起動は、先に起きたレビュー役だけを残し、依頼側には Task も無い
  const unstarted = Object.entries(object(get(workers, 'roles'))).some(
    ([name, record]) =>
      string(get(record, 'dispatch')) === '' &&
      (string(get(record, 'task')) !== '' || string(get(workers, 'roles', `${name}_review`, 'dispatch')) !== ''),
  )
  if (!manualMail(workers) || !unstarted) {
    log(NAME, `${who}; ${both}`)
    return
  }
  const stops = dispatchedRoles(statusDir)
    .filter((name) => !roleSettled(statusDir, name))
    .map(
      (name) => `node ${shellQuote(join(HERE, 'orca-stop.ts'))} --status-dir ${shellQuote(statusDir)} --role ${name}`,
    )
  log(
    NAME,
    `${who}. Its start did not complete: ${CONTINUE_START}, then ${both}. Or give that task up with: ${stops.join('; ')}; then run this wait again as it was.`,
  )
}
// ★ **Orca は終わった dispatch に status / dispatch / handoff が届くと、followUpOf の新しい dispatch を作って
//   同じ worktree に worker を起動し直す**（Orca 1.4.246 の orchestration.send）。2026-11-03、sample-app: 待機が
//   読み直した merge_ready にもう一度 completion-accepted を送り、worker_done を送り終えた design に followUp
//   （ctx_f9ae8ad32373、followUpOf ctx_602497124f12）ができた。その worker は worker_done の権限確認で止まり、
//   escalation が「does not know」の exit 1 になって pending-batch.json ごと次の待機も止めた。
//   followUpOf を辿って知っている役に行き着けば、その役の follow_ups に記録して読み流す。決着は元の dispatch が
//   運ぶので、followUp の worker_done では記録しない。記録は orca-cleanup がこの Run の保持を自分のものと読む根拠になる
const followUp = (state: State, dispatch: string): Superseded | null => {
  const seen = new Set<string>([dispatch])
  let current = dispatch
  for (;;) {
    const of = string(
      get(
        runOrca(['orchestration', 'worker-show', '--dispatch', current, '--json']).json,
        'result',
        'dispatch',
        'followUpOf',
      ),
    )
    if (of === '' || seen.has(of)) return null
    seen.add(of)
    for (const statusDir of state.statusDirs) {
      const workers = asObject(read(statusDir, 'workers.json'))
      const roles = asObject(workers?.roles)
      if (workers === null || roles === null) continue
      for (const [role, raw] of Object.entries(roles)) {
        const record = asObject(raw)
        if (record === null) continue
        const known = [record.dispatch, ...(array(record.superseded) ?? []), ...(array(record.follow_ups) ?? [])]
        if (!known.includes(of)) continue
        const ups = (array(record.follow_ups) ?? []).filter((id): id is string => typeof id === 'string')
        const next = { ...workers, roles: { ...roles, [role]: { ...record, follow_ups: [...ups, dispatch] } } }
        if (write(statusDir, 'workers.json', next)) {
          log(
            NAME,
            `dispatch ${dispatch} is a follow-up of ${of} that Orca started for ${role} after its work had finished; recorded it in follow_ups and passing over its messages`,
          )
        } else
          log(NAME, `could not record follow-up dispatch ${dispatch} for ${role}; passing over its messages anyway`)
        return { kind: 'superseded', statusDir, role, why: followUpWhy(role) }
      }
    }
    current = of
  }
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ **「誰も待っていない」をディスクから分かるようにする。**この待機は最大 24 時間
//   常駐するので、**ホスト側の都合で外から止められることがある**（実測 2026-09-11、
//   2 回連続: worker 自身が同じマシンでテストを並列に回してメモリを食い、ハーネスが
//   メモリ逼迫を理由にこのプロセスを停止した）。ack より前に落ちるので取りこぼしは
//   無い設計どおりだが、**誰も起動し直さなければ worker は永久に返事を待つ。**
//   気づくかどうかを人の記憶に賭けない — 鼓動を残し、`orca-recover.ts` に読ませる。
//   **鼓動の失敗で待機を止めない。**書けないことは、待てないことではない。
const beat = (state: State): void => {
  for (const statusDir of state.statusDirs)
    write(statusDir, 'wait.json', { pid: process.pid, beat: nowSeconds(), window_ms: state.timeoutMs })
}
// ★ 破損や重複のある receipt を正常と扱うと、ack の根拠が消える。
const storedOutcome = (statusDir: string, role: string): string | null => {
  const workers = read(statusDir, 'workers.json')
  const task = string(get(workers, 'roles', role, 'task'))
  const dispatch = string(get(workers, 'roles', role, 'dispatch'))
  const file = join(statusDir, 'received.json')
  if (!existsSync(file)) return ''
  if (!nonempty(file)) return ''
  const entries = array(readJson(file))
  if (entries === null || entries.some((entry) => typeof entry !== 'string' || entry.split('|').length !== 4)) {
    log(NAME, 'received outcome record is invalid or unreadable; it is not acknowledged')
    return null
  }
  const matches = entries.filter(
    (entry) => typeof entry === 'string' && entry.startsWith(`worker_done|${task}|${dispatch}|`),
  )
  if (matches.length > 1) {
    log(NAME, 'received outcome record has duplicate receipts; it is not acknowledged')
    return null
  }
  return matches.length === 0 ? '' : (String(matches[0]).split('|')[3] ?? '')
}
const isStopped = (statusDir: string, role: string): boolean => stopState(statusDir, role) === 'stopped'
// 移植元の理由（bin/orca-wait.sh）:
// ★ **ユーザーが止めた役は決着済みとして扱う**（`orca-stop.ts`）。止めた端末は閉じてあり、
//   worker_done は二度と来ない。**receipt が在ればそれが優先する**（閉じる直前に送られた場合）。
const roleOutcome = (statusDir: string, role: string): string | null => {
  const outcome = storedOutcome(statusDir, role)
  return outcome === '' && isStopped(statusDir, role) ? 'stopped' : outcome
}
// 停滞の時計の起点。人とのやりとり（human.json）は親が書くが、4-2 の例外として数える
const taskLastChange = (statusDir: string): number =>
  Math.max(
    workerLastChange(statusDir),
    fileMtime(join(statusDir, 'human.json')),
    fileMtime(join(statusDir, BUILDING_FILE)),
  )
// 端末で人の答えを待つ役のうち最も新しく尋ねたもの（判定は lib/awaiting.ts の awaitingSince）
const awaitingUser = (statusDir: string): { role: string; at: number } | null => {
  let roles: string[] = []
  try {
    roles = readdirSync(join(statusDir, 'roles'))
  } catch {
    return null
  }
  const latest = workerLastChange(statusDir)
  let found: { role: string; at: number } | null = null
  for (const role of roles) {
    // ★ 決着した役・止めた役の印は数えない。止めた design の印が最新のまま残ると、reviewer が決着しない限り
    //   停滞が二度と知らされない（最終レビューの指摘）
    if (roleSettled(statusDir, role)) continue
    const at = awaitingSince(statusDir, role, latest)
    if (at > 0 && (found === null || at > found.at)) found = { role, at }
  }
  return found
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ **人を待っている間は停滞ではない。**人とのやりとりを見た時点を残し、時計をそこから戻す。
//   書けなくても待機は止めない（最悪、ユーザーに 1 回余計に尋ねるだけで、誤って止めはしない）
const markHuman = (statusDir: string): void => {
  write(statusDir, 'human.json', { last_human_at: nowSeconds() })
}
// 端末で待っている役を、印ごとに 1 回だけ言う（exit 3 の進捗報告で、親がどの端末に答えるかを伝えられるように）
// 役の端末へ飛ぶコマンドを 1 行で添える。端末が記録されていなければ何も言わない（handle を推測しない）
const noteSwitch = (statusDir: string, role: string): void => {
  const record = get(read(statusDir, 'workers.json'), 'roles', role)
  const terminal = string(get(record, 'terminal'))
  if (terminal === '') return
  const environment = string(get(record, 'environment'))
  log(NAME, `  open ${role}'s terminal with: ${switchCommand(terminal, environment)}`)
}
const noteAwaiting = (state: State, statusDir: string, asking: { role: string; at: number }): void => {
  const key = `${statusDir}|${asking.role}`
  if (state.awaitingSeen.get(key) === asking.at) return
  state.awaitingSeen.set(key, asking.at)
  const terminal = string(get(read(statusDir, 'workers.json'), 'roles', asking.role, 'terminal')) || 'none'
  log(NAME, `${asking.role} of ${basename(statusDir)} is waiting for an answer in its terminal ${terminal}`)
  noteSwitch(statusDir, asking.role)
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ **停滞の判定は workers.json をその都度読む。**期待集合（TASKS）が読み直されるのは知らない
//   dispatch の message が来たときだけなので、`--phase exec` で足された exec は最初の message
//   まで見えない。そこで決着済みの design だけを見てタスクを決着済みと数えると、exec が何時間
//   黙っていても誰にも知らされない。
const dispatchedRoles = (statusDir: string): string[] =>
  Object.entries(object(get(read(statusDir, 'workers.json'), 'roles')))
    .filter(([, role]) => string(get(role, 'dispatch')) !== '')
    .map(([role]) => role)
const integrationRoleOf = (statusDir: string): string =>
  string(get(read(statusDir, 'workers.json'), 'integration_role')) || 'design'
const outcomeRoleOf = (statusDir: string, onlyPlan = plansOnly(statusDir)): string =>
  onlyPlan ? 'design' : integrationRoleOf(statusDir)
const roleSettled = (statusDir: string, role: string): boolean => (roleOutcome(statusDir, role) ?? '') !== ''
// 移植元の理由（bin/orca-wait.sh）:
// ★ **成果が載る見込みの無くなったタスクは失敗で決着する。**作る役（design / exec）を
//   ユーザーが止めた（receipt 無し）か、計画役の design が失敗した。どちらも exec は起こされない
//   （Step 3.5）ので、integration_role=exec の status を待つと永久に終わらない。
const taskGivenUp = (statusDir: string): boolean => {
  for (const role of ['design', 'exec']) {
    if (isStopped(statusDir, role) && storedOutcome(statusDir, role) === '') return true
  }
  return integrationRoleOf(statusDir) !== 'design' && storedOutcome(statusDir, 'design') === 'failed'
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ **成果を載せる役がまだ起動されていなければ決着していない**（Step 3.5 の飛ばし）
const taskSettled = (statusDir: string): boolean => {
  if (partOf(statusDir)) {
    const part = partState(statusDir)
    if (part.state !== 'unreadable' && part.notUsed && part.open.length === 0) return true
  }
  if (!dispatchedRoles(statusDir).every((role) => roleSettled(statusDir, role))) return false
  return taskGivenUp(statusDir) || roleSettled(statusDir, outcomeRoleOf(statusDir))
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ 依頼側がまだ待っている = dispatch が在り、receipt も stopped.json も無い（orca-stop.ts の waiting と同じ問い）
const roleWaiting = (statusDir: string, role: string): boolean =>
  string(get(read(statusDir, 'workers.json'), 'roles', role, 'dispatch')) !== '' && !roleSettled(statusDir, role)
// 手で起こした遠くの役のマシン。手元の役と --auto の記録は null
type Machine = { environment: string; name: string }
const machineOf = (statusDir: string, role: string): Machine | null => {
  const workers = read(statusDir, 'workers.json')
  const environment = string(get(workers, 'roles', role, 'environment'))
  if (environment === '' || !manualMail(workers)) return null
  return { environment, name: string(get(workers, 'machine')) || environment }
}
// ★ **つながらないマシンは知らせるだけで、待機は続ける。**ほかのタスクを巻き込まない。Orca の呼び出しが失敗したあとにだけ
//   尋ね（普段の周回で呼び出しを増やさない）、切断 1 回につき 1 行だけ言う
const machineAway = (state: State, statusDir: string, role: string): string => {
  const machine = machineOf(statusDir, role)
  if (machine === null || hostReachable(machine.environment)) return ''
  return markAway(state, machine)
}
const markAway = (state: State, machine: Machine): string => {
  if (!state.away.has(machine.environment)) {
    state.away.add(machine.environment)
    log(NAME, `${machine.name} is not reachable; the wait goes on and reads its workers again when it is back`)
  }
  return machine.environment
}
// worker_done は記録したが、端末の保持（settleEntry の最後）がまだの役
const unretained = (statusDir: string, role: string): boolean =>
  stopState(statusDir, role) === '' && get(read(statusDir, 'workers.json'), 'roles', role, 'retained') !== true
// 決着済みに見えるが、つながらないマシンのために取り置いたメールか残した batch が片付いていない役。待機は終われない
// （取り置いたメールが読めなければ、どの役のものか分からないので、遠くの役はどれもそう数える）
const cutOff = (state: State, statusDir: string, role: string): boolean => {
  if (!roleSettled(statusDir, role)) return false
  if (state.stuckClock.has(statusDir) && unretained(statusDir, role)) return true
  const held = heldMail(statusDir)
  if (held === null) return machineOf(statusDir, role) !== null
  return held.some((message) => remoteRoleOf(statusDir, message)?.role === role)
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ **決着済み・止めた役は載せない。**載せると、止めたのに同じ役をまた尋ねる。
//   ★ **例外は決着済みの reviewer で、依頼側がまだ待っているとき。**verdict を届けられずに
//   終えた reviewer を止めれば依頼側へ review-skipped が届くが、止める選択肢はこの行からしか
//   作られない。載せないと、ユーザーは待ち続けるか依頼側を止めるかしか選べない
//
// ★ 起動されていない成果の役を知らせるのは、起動済みの役が全部決着してから（計画役がまだ
//   働いている間に Step 3.5 へ送らない）
const stallLines = (state: State, statusDir: string, idleMin: number, slug = basename(statusDir)): string[] => {
  const lines = [`stalled task=${slug} status_dir=${statusDir} idle_min=${idleMin}`]
  let open = false
  for (const role of dispatchedRoles(statusDir)) {
    if (roleSettled(statusDir, role) && !cutOff(state, statusDir, role)) {
      if (role === 'design_review' && (isStopped(statusDir, role) || !roleWaiting(statusDir, 'design'))) continue
      if (role === 'exec_review' && (isStopped(statusDir, role) || !roleWaiting(statusDir, 'exec'))) continue
      if (role !== 'design_review' && role !== 'exec_review') continue
    } else open = true
    const phase =
      string(get(read(statusDir, `roles/${role}/completion.json`), 'phase')) ||
      string(get(read(statusDir, `roles/${role}/status.json`), 'status')) ||
      'none'
    const terminal = string(get(read(statusDir, 'workers.json'), 'roles', role, 'terminal')) || 'none'
    const machine = machineOf(statusDir, role)
    // マシン名は空白を含みうるので最後に置く
    const away = machine && state.away.has(machine.environment) ? ` reachable=no machine=${machine.name}` : ''
    lines.push(`stalled_role task=${slug} role=${role} phase=${phase} terminal=${terminal}${away}`)
  }
  if (!open) {
    const integrationRole = outcomeRoleOf(statusDir)
    if (
      string(get(read(statusDir, 'workers.json'), 'roles', integrationRole, 'dispatch')) === '' &&
      !taskGivenUp(statusDir)
    ) {
      lines.push(`unstarted_role task=${slug} role=${integrationRole}`)
    }
  }
  return lines
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ report は抜けない（無人の --issue）。**同じ停滞で毎周書かない**
const checkStall = (state: State): boolean => {
  let found = false
  const now = nowSeconds()
  for (const statusDir of state.statusDirs) {
    if (taskSettled(statusDir) && !dispatchedRoles(statusDir).some((role) => cutOff(state, statusDir, role))) continue
    // 報告を終えた担当は、親の次の依頼を待っている。動くのは人の番なので停滞ではない
    if (awaitsRequest(statusDir)) continue
    const asking = awaitingUser(statusDir)
    if (asking !== null) {
      markHuman(statusDir)
      noteAwaiting(state, statusDir, asking)
    }
    let last = state.stuckClock.get(statusDir) ?? taskLastChange(statusDir)
    const current = object(read(statusDir, 'stall.json'))
    const snoozed = typeof current.snoozed_at === 'number' ? current.snoozed_at : 0
    if (snoozed > last) last = snoozed
    const parts = isSplit(statusDir) ? partDirs(statusDir).map(partState) : []
    for (const child of parts) {
      const snoozed = get(read(child.dir, 'stall.json'), 'snoozed_at')
      last = Math.max(last, taskLastChange(child.dir), typeof snoozed === 'number' ? snoozed : 0)
    }
    if (now - last < state.stallSeconds) {
      if (Object.hasOwn(current, 'detected_at')) {
        const next = { ...current }
        delete next.detected_at
        delete next.idle_min
        write(statusDir, 'stall.json', next)
      }
      continue
    }
    const idle = Math.floor((now - last) / 60)
    const lines = () => [
      ...stallLines(state, statusDir, idle),
      ...parts.flatMap((child) =>
        child.open.length > 0 ? stallLines(state, child.dir, idle, `${basename(statusDir)}/${child.slug}`) : [],
      ),
    ]
    if (state.onStall === 'ask') {
      process.stdout.write(`${lines().join('\n')}\n`)
      found = true
      continue
    }
    if (Object.hasOwn(current, 'detected_at')) continue
    for (const line of lines()) log(NAME, line)
    if (!write(statusDir, 'stall.json', { ...current, detected_at: now, idle_min: idle })) {
      log(NAME, `could not record the stall in ${statusDir}/stall.json`)
    }
  }
  return !found
}
// ★ 空ファイルを receipt 0 件と読まない。ack すると結果が消える。
// 移植元の理由（bin/orca-wait.sh）:
// ★ **空を「receipt 0 件」と読まない。**jq は空入力に空を返して 0 で終わるので、
//   検査しないまま追記すると空のまま write が成功し、**ack が通って message が消える**
//
// ★ jq の出力を **検査せずに write へ渡さない**。空を書けば receipt が消える
const recordOutcome = (statusDir: string, task: string, dispatch: string, outcome: string): 0 | 1 | 2 => {
  const file = join(statusDir, 'received.json')
  if (existsSync(file) && !nonempty(file)) {
    log(NAME, `the received outcome record in ${statusDir} is empty; it is not acknowledged`)
    return 1
  }
  const records = existsSync(file) ? array(readJson(file)) : []
  if (records === null) {
    log(NAME, 'received outcome record is invalid or unreadable; it is not acknowledged')
    return 1
  }
  if (!write(statusDir, 'received.json', [...records, `worker_done|${task}|${dispatch}|${outcome}`])) {
    log(NAME, `could not record the worker outcome for dispatch '${dispatch}'; it is not acknowledged`)
    return 2
  }
  return 0
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ **無レビューの成果を黙って通さない。**レビュー役が起きているのに verdict が 1 つも
//   残らないまま終わることが起きる（実測 2026-09-11: exec の review 待ちが waiter_exists で
//   始められず、verdict 無しで成果を差し出して succeeded になった）。
//   **ここで差し戻してはならない** — 「レビューの上限で打ち切り」も「1 時間 ×2 で諦めて進む」も
//   spec が認めた離脱経路であり、ゲートにするとその worker は永久に差し戻され続ける。
//   受理はする。**そのうえで、そう見えるようにする。**
//   判定そのものは `review-state.ts` が正本で、`orca-merge.ts` の gate と同じ問いを使う。
const reviewState = (statusDir: string, role: string): string => {
  const result = runNode(join(HERE, 'review-state.ts'), ['--status-dir', statusDir, '--role', role])
  return result.rc === 0 ? result.stdout.trim() : 'none'
}
// ★ 相 3 の検証。成果が無いのに受理して端末を閉じると欠落に気づけない。
// 移植元の理由（bin/orca-wait.sh）:
// ★ **相 3 の検証。**役ごとに「成果が検証可能な形で在るか」を見る（spec 10-1 の表）。
//   ここを緩めると、成果が無いのに受理して端末を閉じ、**欠落に誰も気づかない**。
//
// ★ **review 役を例外にしない**（spec 10-4）。例外にすると findings の受理時点が
//   未定義のまま端末が閉じられ、欠落に誰も気づかない。
const unfinishedParts = (taskDir: string, requireMerge: boolean): string => {
  const reasons: string[] = []
  const parts = partDirs(taskDir).map(partState)
  for (const child of parts) {
    const roles = object(get(read(child.dir, 'workers.json'), 'roles'))
    const started = Object.values(roles).some((role) => string(get(role, 'task')) || string(get(role, 'dispatch')))
    const reason =
      child.state === 'unreadable'
        ? 'its record cannot be read'
        : child.open.length > 0
          ? `still open: ${child.open.join(', ')}`
          : started && !child.merged && !child.notUsed
            ? `${child.state}, neither merged nor recorded as not used`
            : ''
    if (reason) reasons.push(`${child.slug} (${reason})`)
  }
  if (reasons.length)
    return `the parts are not finished: ${reasons.join(', ')}; finish them as split-guide.md describes, then offer again`
  return requireMerge && !parts.some((part) => part.merged) ? 'no part has been merged' : ''
}
const verifyRole = (statusDir: string, role: string): string => {
  const roleDir = join(statusDir, 'roles', role)
  if (role === ROUND_ROLE && usesRounds(read(statusDir, 'workers.json')) && !finishAsked(statusDir))
    return `the user has not said that this task is finished; report this work with ${ROUND_READY} as the ROUNDS section says, and wait for the answer`
  if (role === 'design') {
    const integrationRole = integrationRoleOf(statusDir)
    if (integrationRole !== 'design') {
      if (!nonempty(join(statusDir, 'plan.md'))) return 'plan.md is missing or empty'
      const workers = read(statusDir, 'workers.json')
      if (
        get(workers, 'transport') === 'mail' &&
        !manualMail(workers) &&
        !readPlanResult(join(statusDir, 'plan-result.json'))
      )
        return 'plan-result.json is missing or invalid'
    } else if (!nonempty(join(roleDir, 'result.md'))) return 'result.md is missing or empty'
  } else if (role === 'design_review' || role === 'exec_review') {
    const prefix = role === 'exec_review' ? 'code' : 'plan'
    let found = false
    let names: string[] = []
    try {
      names = readdirSync(join(statusDir, 'review')).sort()
    } catch {
      /* review はまだ無い */
    }
    for (const name of names) {
      if (!new RegExp(`^${prefix}-round-.*-findings\\.md$`).test(name)) continue
      found = true
      try {
        if (/^VERDICT: /m.test(readFileSync(join(statusDir, 'review', name), 'utf8'))) continue
      } catch {
        // 読めない findings を承認しない
      }
      return `${name} has no VERDICT line`
    }
    if (!found && !nonempty(join(roleDir, 'result.md'))) return 'neither findings nor result.md exist'
  } else if (!nonempty(join(roleDir, 'result.md'))) return 'result.md is missing or empty'
  const divides = weightOf(statusDir) === 'divide'
  return role === integrationRoleOf(statusDir) && (divides || isSplit(statusDir))
    ? unfinishedParts(statusDir, divides)
    : ''
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ **相 4a / 4b。**受理も差し戻しも **同じ active な Dispatch** へ返す。別の宛先へ送ると
//   worker は待ち続ける。
// 親から dispatch へ status を 1 通送り、確かめられた message id を返す（確かめられなければ ''）。
// ★ 遠くの dispatch への send は `result.message` を持たず、--full では `result.relay.messageId`（relay_*）を返す
//   （2026-11-16 の実機。届いた受理を「確かめられない」と読んで 2 通送った。親の手での転送で生の返り値を写した）
const sendMail = (state: State, dispatch: string, subject: string, body: string): string => {
  const sent = runOrca([
    'orchestration',
    'send',
    '--to',
    `dispatch:${dispatch}`,
    '--type',
    'status',
    '--subject',
    subject,
    '--body',
    body,
    '--from',
    state.expected.parent,
    '--json',
  ])
  return receiptOk(sent)
    ? string(get(sent.json, 'result', 'message', 'id')) || string(get(sent.json, 'result', 'relay', 'messageId'))
    : ''
}
const replyCompletion = (
  state: State,
  dispatch: string,
  nonce: string,
  accepted: boolean,
  body: string,
  mail = false,
): boolean | string => {
  const subject = `${accepted ? 'completion-accepted' : 'completion-remediation'}: ${nonce}`
  if (mail) return sendMail(state, dispatch, subject, body)
  const sent = runOrca([
    'orchestration',
    'send',
    '--to',
    `dispatch:${dispatch}`,
    '--type',
    'status',
    '--subject',
    subject,
    '--body',
    body,
    '--from',
    state.expected.parent,
    '--json',
  ])
  return sent.rc === 0
}
// ★ 配送と起床は別の事実。起床の失敗で配送や batch の結末を覆さない。
// 移植元の理由（bin/orca-wait.sh）:
// ★ **配送と起床は別の事実である。**`orchestration send` はメールボックスに入れるだけで、
//   ターンを終えた worker を起こさない（実測 2026-09-10: 1 Run の 4 worker 全員が
//   `completion-accepted` を未読のまま停止し、端末へ直接入力して初めて動き出した）。
//   **ベストエフォート。**起こせなかったことで配送を無かったことにしてはならないので、
//   ここの失敗は batch の結末に影響させない。
const wakeRole = (statusDir: string, role: string): void => {
  const roleDir = join(statusDir, 'roles', role)
  try {
    mkdirSync(roleDir, { recursive: true })
    writeFileSync(join(roleDir, '.woken'), `${nowSeconds()}\n`)
  } catch {
    /* 起床自体は試す */
  }
  const woke = runNode(join(HERE, 'orca-wake.ts'), ['--workers', join(statusDir, 'workers.json'), '--role', role])
  if (woke.rc !== 0) log(NAME, `could not wake ${role}; the reply is delivered but it may be sitting unread`)
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ **返事の直後の 1 回では足りない。**その 1 回が空振りしたら、24 時間だれも気づかない。
//   **叩いてよいのは「返事を待っていることが確定している役」だけ** — `merge_ready_sent`
//   のまま settle していない役である。働いている worker の端末に文字列を撃ち込まない。
const rewakeStalled = (state: State): void => {
  for (const entry of state.expected.entries) {
    if ((roleOutcome(entry.statusDir, entry.role) ?? '') !== '') continue
    if (stopState(entry.statusDir, entry.role) === 'stopping') continue
    if (string(get(read(entry.statusDir, `roles/${entry.role}/completion.json`), 'phase')) !== 'merge_ready_sent')
      continue
    let last = 0
    try {
      last = Number.parseInt(readFileSync(join(entry.statusDir, 'roles', entry.role, '.woken'), 'utf8'), 10) || 0
    } catch {
      /* まだ起床していない */
    }
    if (nowSeconds() - last >= state.wakeInterval) wakeRole(entry.statusDir, entry.role)
  }
}
const unknown = (state: State, type: string, task: string, dispatch: string, batch: string): 7 => {
  state.unknown = { type, task, dispatch, batch }
  return 7
}
// message の並びに、同じ dispatch の拒否されていない worker_done があるか（順序は問わない）
const deliveredNormally = (messages: Json[], task: string, dispatch: string): boolean =>
  messages.some((rawMessage) => {
    const message = object(rawMessage)
    if (string(message.type) !== 'worker_done') return false
    const rawPayload = message.payload
    const payload = asObject(typeof rawPayload === 'string' ? parseJson(rawPayload) : rawPayload)
    return (
      payload !== null &&
      !Object.hasOwn(payload, '_orcaLifecycleRejection') &&
      string(payload.taskId) === task &&
      string(payload.dispatchId) === dispatch
    )
  })
// 受信箱全体（後ろの batch を含む）を --peek で覗く。cursor は動かさない。覗けなければ null
const queuedNormally = (state: State, task: string, dispatch: string): boolean | null => {
  if (state.parts) {
    const rows = allMail(['--run', state.expected.run])
    const messages = rows && unreadPartRows(state, rows)
    return messages === null ? null : deliveredNormally(messages, task, dispatch)
  }
  const peeked = runOrca([
    'orchestration',
    'check',
    '--terminal',
    state.expected.parent,
    '--run',
    state.expected.run,
    '--peek',
    '--json',
  ])
  const queued = array(get(peeked.json, 'result', 'messages'))
  if (peeked.rc !== 0 || !receiptOk(peeked) || queued === null) return null
  return deliveredNormally(queued, task, dispatch)
}
// ★ 全 message を処理してから ack する。知らない dispatch は集合の読み直しへ渡す。
// 移植元の理由（bin/orca-wait.sh）:
// ★ **heartbeat は liveness signal であって、記録すべき状態を持たない。**Orca が
//   worker preamble で 5 分ごとに送らせるので、未知として batch を止めると
//   起動した全 dispatch が永久に詰まる（実測）。読み飛ばして ack を通す。
//   捨てても失われる内容は無い — outcome も nonce も質問も運ばない。
//
// ★ **`question` は詰まりではなく「人へ取り次げ」である。**worker は `ask` で
//   ブロックしており、**親は `orchestration reply` で答えられる**。未知として扱って
//   batch を止めると、答えれば進む dispatch が永久に止まる（実測で踏んだ）。
//
//   ★ **初回は ack しない**（答えるまで処理済みではない）が、**2 度目は処理済みとして
//   通す。**通さないと、人が答えたあとも同じ質問が queue の先頭に居座り、その worker の
//   `merge_ready` が永久に後ろで待つ（実測: 答えたのに count が 2 のまま減らなかった）。
//
// ★ **一度出した質問で二度止まらない。**取り次いだ時点でこの message の用は済んで
//   いる（worker が動き出すのは `reply` であって ack ではない）。記録しないと、
//   答えたあとも同じ質問で永久に止まり続ける（実測で踏んだ）。
//
// ★ **相 3〜4。**`merge_ready` は worker が「検証してくれ」と言っている状態である。
//   検証して受理か差し戻しを **同じ Dispatch** へ返し、この message は処理済みにする。
//
// ★ **止めた役には返事をしない。**端末は閉じており、受理を送っても読む者は居ない
//
// ★ **nonce は subject で運ぶ。**`--payload` は `--task-id` などの便宜フラグに
//   上書きされるので、そこへ入れても届かない（実測: payload に taskId と dispatchId
//   しか残らなかった）。payload 側も一応見るが、正本は subject である。
//
// ★ **処理できない message は捨てない。**捨てて ack すると cursor だけ進んで内容が消える
//
// ★ **Orca が拒否した worker_done（`_orcaLifecycleRejection`）は、その dispatch が決着済みか、受信箱に
//   同じ dispatch の正常な worker_done があれば、記録だけして通す。**2026-10-01 の実測: design_review が
//   worker_done を 2 回送り、capability が失効したあとの 1 回を Orca が拒否した。拒否通知で止まると、その
//   batch が先頭に居座って後ろの merge_ready に誰も答えなかった。
//   ★ **batch の中だけを見ない。**配送される batch は --peek の一覧より小さい（同日の実測: 届いた batch は
//   heartbeat と拒否通知の 2 件だけで、正常な worker_done は次の batch に居た）。正常な方は ack のあと通常どおり
//   受領される。worker の completion.json / status.json は証拠にしない — Orca が唯一の worker_done を拒否
//   しても settled / done になりうるので、通すと来ない worker_done を待ち続ける。
//   受信箱のどこにも正常な worker_done が無い dispatch の拒否は、今までどおり止めて人に見せる
//
// ★ 矛盾は **同じ (task, dispatch) の中だけ**で見る。別タスクが別 outcome で settle するのは正常
//
// ★ 記録できなかったのは **retention の write 失敗と同じ種類の事故**である。
//   ふつうの filesystem エラーを 1 (再実行しても無駄) に落としてはならない (return 2)
//
// ★ 止めた役は端末を閉じてある。保持する資源が無いので retain をかけない
//   （かけると失敗して batch が ack されず、同じ batch を永久に読み直す）
//
// ★ **ack より前に owner を決める**（Orca guide）。この版の owner は常に「保持」である。
//   解放は Step 6 のユーザー承認後だけが行う (spec D12)。
//
// ★ **どの dispatch で失敗したかを名指しする。**4 件を drain している最中に id の無い
//   診断だけ出しても、どれを調べればよいか分からない。
//   receipt が問題のときに rc= を出さない — RETRC は process の状態であって receipt ではない
// ★ **Orca の consuming check は返した batch をその場で既読にする**（Orca 1.4.246。`--ack` は要らず、既読の batch への
//   `--ack` は何もしない）。「ack するまで batch は queue の先頭に残る」を前提にしたこの待機は、止まった batch を
//   失っていた: 2026-11-02 の sample-app で、escalation で exit 1 になった batch と、待機ループの `check --wait`
//   （これも consuming）が返して捨てた batch の merge_ready が、返事なしに既読になった。そこで drain が受け取った
//   batch は処理する前に各 status dir の pending-batch.json へ残し、最後まで処理し切ってから消す。次の drain
//   （起動し直した待機も）は Orca より先にそれを読む — 止まった batch がもう一度読まれる、という元の挙動に戻る
const PENDING = 'pending-batch.json'
// ★ **親端末が入れ替わったことを、rc だけの診断で終わらせない。**親の会話が再開されて端末の handle が変わると、記録した
//   handle への check を Orca は `stable_pane_required`（閉じた端末）か `consumer_fenced`（別の端末が Run を引き継いだ）で
//   断る。2026-12-13 の weight-and-split-ask では「check --wait failed (rc=1)」としか出ず、原因を Orca に手で尋ねて
//   初めて分かった。この 3 つの code のときだけ、理由と引き継ぎの入口（orca-rebind.ts）を言う
const REBIND = join(HERE, 'orca-rebind.ts')
const PARENT_GONE = ['stable_pane_required', 'terminal_handle_stale', 'consumer_fenced']
const sayParentGone = (state: State, failed: OrcaResult): void => {
  if (!PARENT_GONE.includes(string(get(failed.json, 'error', 'code')))) return
  log(
    NAME,
    `Orca refuses the parent terminal ${state.expected.parent} recorded in run.json (${failureDetail(failed)}); it was closed or replaced`,
  )
  log(
    NAME,
    `  to carry on from the Orca terminal you are in, run: node ${REBIND} ${state.statusDirs.map((dir) => `--status-dir ${dir}`).join(' ')}`,
  )
}
// ★ **Run を引き継ぐ前に受け取った batch は、もう ack できない。**`run-use` は Run の consumer generation を上げ、
//   Orca は前の generation の Delivery への ack を `consumer_fenced` で断り続ける（Orca 1.4.306 の実装と、2026-12-13 の
//   実機: 引き継いだあとの待機が、置き換え済みの dispatch の escalation 3 件だけの batch で exit 4 を繰り返した）。
//   その batch は受け取った時点で既読になっていて、中身はここまでで処理し切っている。ack は要らないので、
//   **この待機の親端末が今の coordinator だと Orca が言うときだけ**捨てて進む。coordinator が別の端末なら、fence されて
//   いるのはこの待機のほうなので進まない
const ackFenced = (state: State, ack: OrcaResult): boolean => {
  if (string(get(ack.json, 'error', 'code')) !== 'consumer_fenced') return false
  const shown = runOrca(['orchestration', 'run-show', '--id', state.expected.run, '--json'])
  return receiptOk(shown) && string(get(shown.json, 'result', 'run', 'coordinator_handle')) === state.expected.parent
}
const pendingBatch = (state: State): JsonObject | null => {
  for (const statusDir of state.statusDirs) {
    const saved = asObject(read(statusDir, PENDING))
    if (saved !== null) return saved
  }
  return null
}
const keepBatch = (state: State, result: JsonObject): boolean =>
  state.statusDirs.map((statusDir) => write(statusDir, PENDING, result)).every(Boolean)
const dropBatch = (state: State): void => {
  for (const statusDir of state.statusDirs) rmSync(join(statusDir, PENDING), { force: true })
  state.held = ''
}
// ★ **つながらないマシンのメールだけを取り置く。**batch ごと残していた版は、1 台が切れている間、同じ Run のほかのタスクの
//   merge_ready にも答えず、手元のタスクだけの待機もその batch で exit 1 になった（3.36.0 の最終レビューの I2）。そのタスクの
//   status dir に届いた順に残し、戻ったら新しいメールより先に、batch と同じ規則で処理する
const HELD = 'held-messages.json'
const holds = (statusDir: string): boolean => existsSync(join(statusDir, HELD))
// 読めなければ null
const heldMail = (statusDir: string): Json[] | null => (holds(statusDir) ? array(read(statusDir, HELD)) : [])
// message を送った、手で起こした遠くの役（置き換え前や followUp の dispatch も含む）
const remoteRoleOf = (statusDir: string, message: Json): { role: string; environment: string } | null => {
  const dispatch = string(messagePayload(message)?.dispatchId)
  const role = roleOfDispatch(statusDir, dispatch)
  const environment = machineOf(statusDir, role)?.environment ?? ''
  return environment === '' ? null : { role, environment }
}
// 決着は最後にまとめて行うので、worker_done は dispatch が決着するまで処理済みではない
const fullyHandled = (state: State, message: Json): boolean =>
  state.handled.has(
    get(message, 'type') === 'worker_done' ? string(messagePayload(message)?.dispatchId) : string(get(message, 'id')),
  )
// 今の batch から、つながらないマシンのメールと、先に取り置いたメールのあるタスクのメールを HELD へ移す。
// ★ HELD を先に書き、batch はそのあとで書き直す。間で落ちても、次の待機が同じ id を除いてやり直す。書けなければ batch に残す
const holdBack = (state: State, result: JsonObject): JsonObject => {
  let rest = array(result.messages) ?? []
  for (const statusDir of state.statusDirs) {
    if (state.cut.size === 0 && !holds(statusDir)) continue
    const mine = rest.filter((message) => {
      const owner = remoteRoleOf(statusDir, message)
      return owner !== null && (holds(statusDir) || state.cut.has(owner.environment))
    })
    if (mine.length === 0) continue
    const held = heldMail(statusDir)
    const known = new Set((held ?? []).map((message) => string(get(message, 'id'))).filter((id) => id !== ''))
    const added = mine.filter((message) => !fullyHandled(state, message) && !known.has(string(get(message, 'id'))))
    if (held === null || (added.length > 0 && !write(statusDir, HELD, [...held, ...added]))) {
      const failure = `could not hold mail in ${join(statusDir, HELD)}; the whole batch waits`
      if (!state.noted.has(failure)) log(NAME, failure)
      state.noted.add(failure)
      continue
    }
    if (added.length > 0)
      log(
        NAME,
        `held ${added.length} message(s) of ${basename(statusDir)} in ${HELD} until its machine is back; the other tasks go on`,
      )
    rest = rest.filter((message) => !mine.includes(message))
  }
  if (rest.length === (array(result.messages) ?? []).length) return result
  const next = { ...result, messages: rest }
  if (!keepBatch(state, next))
    log(NAME, `could not rewrite ${PENDING}; what is held is read again from it if this wait stops`)
  return next
}
// 役の worker_done を記録し、端末を保持する（drain と、worker_done を失った役の回復 recoverLost が使う）。
// ★ 止めた役は端末を閉じてある。保持する資源が無いので retain をかけない
const settleEntry = (entry: Entry, outcome: string): 0 | 1 | 2 => {
  const previous = storedOutcome(entry.statusDir, entry.role)
  if (previous === null) return 1
  if (previous !== '' && previous !== outcome) {
    log(
      NAME,
      `received outcome '${previous}' contradicts batch outcome '${outcome}' for task '${entry.task}' dispatch '${entry.dispatch}'`,
    )
    return 1
  }
  if (previous === '') {
    const recorded = recordOutcome(entry.statusDir, entry.task, entry.dispatch, outcome)
    if (recorded !== 0) return recorded
  }
  if (stopState(entry.statusDir, entry.role) !== '') return 0
  const retained = runOrca(['orchestration', 'worker-retain', '--dispatch', entry.dispatch, '--json'])
  if (get(retained.json, 'ok') !== true) {
    log(NAME, `worker-retain receipt was not ok for dispatch '${entry.dispatch}'; the batch is not acknowledged`)
    return 2
  }
  if (retained.rc !== 0) {
    log(
      NAME,
      `worker-retain failed (rc=${retained.rc}) for dispatch '${entry.dispatch}'; the batch is not acknowledged`,
    )
    return 2
  }
  const workers = read(entry.statusDir, 'workers.json')
  const record = asObject(workers)
  const roles = asObject(record?.roles)
  const role = asObject(roles?.[entry.role])
  if (record === null || roles === null || role === null || string(role.dispatch) !== entry.dispatch) {
    log(NAME, `could not record the retention for dispatch '${entry.dispatch}'; the batch is not acknowledged`)
    return 2
  }
  const nextRole: JsonObject = { ...role, retained: true }
  delete nextRole.start_incomplete
  const next = {
    ...record,
    roles: { ...roles, [entry.role]: nextRole },
  }
  if (!write(entry.statusDir, 'workers.json', next)) {
    log(NAME, `could not record the retention for dispatch '${entry.dispatch}'; the batch is not acknowledged`)
    return 2
  }
  return 0
}
// 止まった batch の調べ方。pending-batch.json と、既読も含めた Run のメールボックス
//   （`--peek` は未読しか返さないので、待機が受け取った batch はもう見えない）
const inspectBatch = (state: State, batch: string): void => {
  if (state.parts) {
    log(NAME, `inspect: ${orcaBin()} orchestration inbox --run ${state.expected.run} --json`)
    return
  }
  // 取り置いたメールを読んでいたときの batch は、そのファイルのパス（replayHeld）
  const held = basename(batch) === HELD
  const where = held ? batch : `${PENDING} of each status dir`
  log(NAME, `it is kept in ${where} and is read again by the next wait. Inspect with:`)
  log(NAME, `  cat ${held ? shellQuote(batch) : join(state.statusDirs[0] ?? '', PENDING)}`)
  log(NAME, `  ${orcaBin()} orchestration inbox --terminal run:${state.expected.run} --limit 20 --full --json`)
}
const mailOffer = (state: State, entry: Entry, nonce: string, body: string): 0 | 2 => {
  const workers = asObject(read(entry.statusDir, 'workers.json'))
  const repoRoot = string(get(read(entry.statusDir, 'run.json'), 'repo_root'))
  const targets = repoTargets(workers, repoRoot)
  const worktrees = roleWorktrees(workers, repoRoot, entry.role)
  const multi = targets.length > 1
  const branch = string(get(workers, 'roles', entry.role, 'branch'))
  const integration = integrationRoleOf(entry.statusDir) === entry.role
  const planOnly = entry.role === 'design' && !integration
  const completionFile = `roles/${entry.role}/completion.json`
  const completion = read(entry.statusDir, completionFile)
  const accepting =
    targets.length > 0 && string(get(completion, 'nonce')) === nonce && get(completion, 'phase') === 'accepting'
  let head = string(get(completion, 'head'))
  let heads = object(get(completion, 'heads'))
  if (accepting) {
    // ★ 遠くの dispatch の受信箱は --environment を付けないと、ok の空の一覧が返る（2026-11-16 の実機）
    const environment = string(get(workers, 'roles', entry.role, 'environment'))
    const inbox = runOrca([
      'orchestration',
      'inbox',
      ...(environment ? ['--environment', environment] : []),
      '--terminal',
      `dispatch:${entry.dispatch}`,
      '--limit',
      '100',
      '--json',
    ])
    const messages = receiptOk(inbox) ? array(get(inbox.json, 'result', 'messages')) : null
    const found = messages?.find((m) => get(m, 'subject') === `completion-accepted: ${nonce}`)
    if (found) {
      return write(entry.statusDir, completionFile, {
        nonce,
        phase: 'accepted',
        head,
        ...(multi ? { heads } : {}),
        message_id: string(get(found, 'id')),
      })
        ? 0
        : 2
    }
    if (!messages || messages.length >= 100) return 2
  } else {
    const envelope = parseEnvelope(body)
    let reason = ''
    if (!targets.length) reason = `the dispatch record lists no repository for ${entry.role}`
    else if (
      !multi &&
      Buffer.byteLength(body, 'utf8') <= MAIL_ENVELOPE_MAX_BYTES &&
      get(parseJson(body), 'version') === 2
    )
      reason = 'envelope must be a version 1 object'
    else if ('error' in envelope) reason = envelope.error
    else if (envelope.nonce !== nonce) reason = 'the envelope nonce does not match the subject'
    else if (multi && envelope.version !== 2)
      reason = `this dispatch spans ${targets.length} repositories; send a version 2 envelope with heads for ${targets.map((t) => t.repo).join(', ')}`
    else if (!multi && envelope.heads[0]?.branch !== branch)
      reason = `the envelope names branch ${envelope.heads[0]?.branch}, but this role works on ${branch}`
    else {
      if (multi) {
        if (
          envelope.heads.length !== targets.length ||
          envelope.heads.some((h) => !targets.some((t) => t.repo === h.repo))
        )
          reason = `the envelope heads name ${envelope.heads.map((h) => h.repo).join(', ')}, but this dispatch spans ${targets.map((t) => t.repo).join(', ')}`
        for (const h of envelope.heads) {
          if (reason) break
          const recorded = worktrees.find((w) => w.repo === h.repo)?.branch ?? ''
          if (h.branch !== recorded)
            reason = `the envelope names branch ${h.branch} for ${h.repo}, but this role works on ${recorded}`
        }
      }
      if (!reason) {
        head = envelope.heads.find((h) => h.repo === (multi ? targets[0]?.repo : ''))?.head ?? ''
        heads = Object.fromEntries(envelope.heads.map((h) => [h.repo, h.head]))
        reason = materialize(entry.statusDir, entry.role, envelope, integration, planOnly, manualMail(workers))
        if (!reason && integration) {
          if (multi) {
            for (const h of envelope.heads) {
              const checkout = worktrees.find((w) => w.repo === h.repo)?.checkout ?? ''
              if (remoteHead(checkout, h.branch) !== h.head) {
                reason = `${h.branch} of ${h.repo} is not pushed to origin at ${h.head}`
                break
              }
            }
          } else if (remoteHead(repoRoot, branch) !== head) reason = `${branch} is not pushed to origin at ${head}`
        }
        if (!reason) reason = verifyRole(entry.statusDir, entry.role)
      }
    }
    if (reason) {
      if (!write(entry.statusDir, completionFile, { nonce, phase: 'remediated' })) return 2
      if (!replyCompletion(state, entry.dispatch, nonce, false, reason, true)) return 2
      log(NAME, `sent ${entry.role} back for remediation (dispatch ${entry.dispatch}): ${reason}`)
      wakeRole(entry.statusDir, entry.role)
      return 0
    }
    if (!write(entry.statusDir, completionFile, { nonce, phase: 'accepting', head, ...(multi ? { heads } : {}) }))
      return 2
  }
  const id = replyCompletion(state, entry.dispatch, nonce, true, 'the work is accepted; finish and report', true)
  if (typeof id !== 'string' || !id) {
    log(
      NAME,
      `the acceptance for dispatch ${entry.dispatch} could not be confirmed; it is not sent again until the worker's inbox shows whether it arrived`,
    )
    return 2
  }
  write(entry.statusDir, completionFile, {
    nonce,
    phase: 'accepted',
    head,
    ...(multi ? { heads } : {}),
    message_id: id,
  })
  log(NAME, `accepted ${entry.role} (dispatch ${entry.dispatch})`)
  if (reviewState(entry.statusDir, entry.role) === 'unreviewed')
    log(NAME, `WARNING: ${entry.role} produced no review verdict; its work is accepted UNREVIEWED`)
  wakeRole(entry.statusDir, entry.role)
  return 0
}
// ★ 遠くの worker（federated dispatch）は `--to` 付きの send を「Federated Dispatch messages route to their Run home」で
//   拒まれ、レビュー役へ直接送れない（2026-11-16 の実機。計画のレビューが付かず、レビュー役が待ち続けた）。mail の役は
//   レビューのメールを --to 無しで親へ送り、ここが対の役へ転送する。送り主は payload.dispatchId だけで引く（遠くの
//   from_handle は当てにならない）。決着した dispatch へは送らない — Orca が followUp の worker を起こす。届けられない
//   依頼には review-unavailable を返す（依頼側は上限時間まで待たずに「レビューなし」で進む）。転送した message id は
//   relayed.json に残し、batch を読み直しても二重に送らない。生きた相手への転送に失敗したときだけ batch を残す
const REVIEW_RELAY = /^(review-request|review-verdict|abort-reviewer|review-skipped):/
const REVIEW_PAIR: Record<string, string> = {
  design: 'design_review',
  design_review: 'design',
  exec: 'exec_review',
  exec_review: 'exec',
}
// ★ 手動の遠くのタスクは review-state.ts がレビュー済みかを読む。転送できた verdict を orca-send.ts と同じ形で残さないと、
//   レビュー済みの成果を毎回 unreviewed と言う。**ベストエフォート** — 書けなくても転送をやり直さない
const recordVerdict = (state: State, sender: Entry, subject: string, body: string, messageId: string): void => {
  const [, kind, round] = /^review-verdict: (plan|code) round ([1-9][0-9]?)$/.exec(subject) ?? []
  if (kind === undefined || sender.role !== (kind === 'plan' ? 'design_review' : 'exec_review')) return
  if (!manualMail(read(sender.statusDir, 'workers.json'))) return
  try {
    mkdirSync(join(sender.statusDir, 'review'), { recursive: true })
  } catch {
    /* 下の書き込みが失敗する */
  }
  const findings = writeAtomic(join(sender.statusDir, 'review', `${kind}-round-${round}-findings.md`), body)
  const entry = {
    to: REVIEW_PAIR[sender.role] ?? '',
    subject,
    message_id: messageId,
    at: nowSeconds(),
    from: state.expected.parent,
  }
  const sent = write(sender.statusDir, 'sent.json', [...(array(read(sender.statusDir, 'sent.json')) ?? []), entry])
  if (!findings || !sent) log(NAME, `forwarded '${subject}', but the review could not be recorded`)
}
const relayReview = (state: State, sender: Entry, message: JsonObject): boolean => {
  const id = string(message.id)
  const subject = string(message.subject)
  const file = `roles/${sender.role}/relayed.json`
  const done = (array(read(sender.statusDir, file)) ?? []).map((v) => string(v))
  if (id && done.includes(id)) return true
  const target = string(
    get(read(sender.statusDir, 'workers.json'), 'roles', REVIEW_PAIR[sender.role] ?? '', 'dispatch'),
  )
  let live = false
  if (target) {
    const shown = runOrca(['orchestration', 'worker-show', '--dispatch', target, '--json'])
    if (!receiptOk(shown)) {
      log(NAME, `cannot read dispatch ${target} to forward '${subject}'; the batch is not acknowledged`)
      return false
    }
    live = !dispatchSettled(string(get(shown.json, 'result', 'dispatch', 'status')))
  }
  if (live) {
    const messageId = sendMail(state, target, subject, string(message.body))
    if (!messageId) {
      log(
        NAME,
        `could not forward '${subject}' from ${sender.role} to dispatch ${target}; the batch is not acknowledged`,
      )
      return false
    }
    log(NAME, `forwarded '${subject}' from ${sender.role} to dispatch ${target}`)
    recordVerdict(state, sender, subject, string(message.body), messageId)
  } else if (subject.startsWith('review-request:')) {
    const unavailable = `review-unavailable: ${subject.slice('review-request:'.length).trim()}`
    if (!sendMail(state, sender.dispatch, unavailable, 'the reviewer is not running; review was not delivered')) {
      log(NAME, `could not tell ${sender.role} that review is unavailable; the batch is not acknowledged`)
      return false
    }
    log(NAME, `no running reviewer for ${sender.role}; answered '${unavailable}'`)
  } else log(NAME, `no running counterpart for ${sender.role}; '${subject}' was not forwarded`)
  if (id === '') return true
  mkdirSync(join(sender.statusDir, 'roles', sender.role), { recursive: true })
  return write(sender.statusDir, file, [...done, id])
}
// 続けて頼む light の 1 回分の報告（件名 round-ready: <nonce>）。確かめて round.json に残す。親へ伝えるのは announceRounds。
// ★ 担当は返事を待ち続けるので、使えない報告は理由を付けて差し戻す。nonce は返事を送れてから、記録は ack より前に残す。
//   batch を読み直しても二重に扱わず、途中で落ちても報告を失わない
// ★ 記録した状態に関わらず、新しい nonce は受ける。人が担当の端末に直接頼むと、親の依頼なしで次の報告が来る
const roundReport = (state: State, entry: Entry, nonce: string, body: string, id: string): boolean => {
  const { statusDir, role, dispatch } = entry
  const workers = read(statusDir, 'workers.json')
  const seen = readRound(statusDir)?.seen ?? []
  // 形の壊れた nonce では報告を見分けられないので、message の id で覚える
  const validNonce = /^[0-9a-f]{16,64}$/.test(nonce)
  const key = validNonce ? nonce : id
  if (seen.includes(key)) {
    log(NAME, `the round ${nonce} of ${role} of ${basename(statusDir)} was already handled; ignoring it`)
    return true
  }
  if (roleSettled(statusDir, role) || stopState(statusDir, role) !== '') {
    log(NAME, `${role} of ${basename(statusDir)} reported a round after it ended or was stopped; ignoring it`)
    return true
  }
  const branch = string(get(workers, 'roles', role, 'branch'))
  const repoRoot = string(get(read(statusDir, 'run.json'), 'repo_root'))
  const mail = get(workers, 'transport') === 'mail'
  let head = ''
  let reason = ''
  if (!validNonce) reason = 'the nonce in the subject must be 16 to 64 hex characters'
  else if (mail) {
    const envelope = parseEnvelope(body)
    if ('error' in envelope) reason = envelope.error
    else if (envelope.version !== 1) reason = 'envelope must be a version 1 object'
    else if (envelope.nonce !== nonce) reason = 'the envelope nonce does not match the subject'
    else if (envelope.heads[0]?.branch !== branch)
      reason = `the envelope names branch ${envelope.heads[0]?.branch}, but this role works on ${branch}`
    else {
      head = envelope.heads[0].head
      const at = remoteHead(repoRoot, branch)
      // 読めなかっただけの origin を「push していない」と担当に言わない
      if (at === null && !originReadable(repoRoot)) {
        log(NAME, `cannot read origin to check the round of ${role} of ${basename(statusDir)}; it is read again later`)
        return false
      }
      if (at !== head) reason = `${branch} is not pushed to origin at ${head}`
      else if (!envelope.files['result.md']?.trim()) reason = 'result.md is missing or empty'
      else reason = materialize(statusDir, role, envelope, true, false, true)
    }
  } else {
    head = body.trim()
    const at = run('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).stdout.trim()
    if (at === '' || at !== head)
      reason = `${branch} is at ${at || 'no commit'}, not at the reported ${head || '(empty)'}`
    else if (!nonempty(join(statusDir, 'roles', role, 'result.md'))) reason = 'result.md is missing or empty'
  }
  if (reason) {
    // ★ 終わった dispatch へは送らない。Orca が followUp の worker を同じ worktree に起こす
    const shown = runOrca(['orchestration', 'worker-show', '--dispatch', dispatch, '--json'])
    if (!receiptOk(shown)) {
      log(NAME, `cannot read dispatch ${dispatch} to send its round back; the batch is not acknowledged`)
      return false
    }
    if (workerEnded(shown.json))
      log(NAME, `the round of ${role} cannot be used (${reason}), and its worker has ended; nothing was sent`)
    else if (!sendMail(state, dispatch, `${ROUND_REMEDIATION}: ${nonce}`, reason)) {
      log(NAME, `could not send the round of ${role} back (dispatch ${dispatch}); the batch is not acknowledged`)
      return false
    } else {
      log(NAME, `sent the round of ${role} back (dispatch ${dispatch}): ${reason}`)
      wakeRole(statusDir, role)
    }
  }
  // 確かめている間に orca-round.ts が書いた状態を、読んだときの値で上書きしない
  const latest = readRound(statusDir)
  const handled = [...(latest?.seen ?? []), key]
  const recorded: Round = reason
    ? {
        ...(latest ?? { round: 0, nonce: '', branch, head: '', dispatch, state: 'requested', answer: '' }),
        announced: latest?.announced ?? true,
        seen: handled,
      }
    : {
        round: (latest?.round ?? 0) + 1,
        nonce,
        dispatch,
        branch,
        head,
        state: 'reported',
        announced: false,
        seen: handled,
        answer: '',
      }
  if (writeRound(statusDir, recorded)) return true
  log(NAME, `could not record the round of ${role} in ${statusDir}; the batch is not acknowledged`)
  return false
}
// まだ親へ伝えていない報告を 1 行ずつ出す。出してから印を付けるので、間で落ちれば次の待機がもう一度伝える
const announceRounds = (state: State): boolean => {
  let found = false
  for (const statusDir of state.statusDirs) {
    const round = currentRound(statusDir)
    if (round === null || round.state !== 'reported') continue
    if (roleSettled(statusDir, ROUND_ROLE) || stopState(statusDir, ROUND_ROLE) !== '') continue
    if (round.announced) {
      const waiting = `${basename(statusDir)} waits for the request after round ${round.round}`
      if (!state.noted.has(waiting)) log(NAME, `${waiting}; send it, or finish the task, with orca-round.ts`)
      state.noted.add(waiting)
      continue
    }
    const integration = string(get(read(statusDir, 'workers.json'), 'integration'))
    process.stdout.write(
      `round_ready task=${basename(statusDir)} round=${round.round} branch=${round.branch} head=${round.head} integration=${integration} status_dir=${statusDir} result=${join(statusDir, 'roles', ROUND_ROLE, 'result.md')}\n`,
    )
    const latest = readRound(statusDir) ?? round
    if (latest.nonce === round.nonce && !writeRound(statusDir, { ...latest, announced: true }))
      log(NAME, `could not record that round ${round.round} was reported; the next wait reports it again`)
    found = true
  }
  return found
}
const seenIds = (taskDir: string): string[] | null => {
  if (!existsSync(join(taskDir, SEEN_FILE))) return []
  const rows = array(read(taskDir, SEEN_FILE))
  if (!rows?.every((id): id is string => typeof id === 'string' && id !== '')) return null
  return rows
}
const unreadPartRows = (state: State, rows: Json[]): Json[] | null => {
  if (!state.parts) return null
  const ids = seenIds(state.parts.taskDir)
  if (!ids) return null
  const seen = new Set(ids)
  return rows.filter(
    (row) => get(row, 'to_handle') === `run:${state.expected.run}` && !seen.has(string(get(row, 'id'))),
  )
}
const takePartsMail = (state: State): Json[] | null => {
  if (!state.parts) return null
  const { run, parent } = state.expected
  const consumed = new Set<string>()
  while (true) {
    const result = runOrca(['orchestration', 'check', '--terminal', parent, '--run', run, '--json'])
    const rows = receiptArray(result, 'messages')
    if (!rows) {
      log(NAME, `could not clear unread mail of Run ${run}`)
      return null
    }
    if (rows.length === 0) break
    for (const row of rows) {
      const id = string(get(row, 'id'))
      if (!id || consumed.has(id)) {
        log(NAME, `check returned the same or missing message id in Run ${run}; it did not clear unread mail`)
        return null
      }
      consumed.add(id)
    }
  }
  const rows = allMail(['--run', run])
  const messages = rows && unreadPartRows(state, rows)
  if (!rows || !messages || messages.some((row) => !string(get(row, 'id')))) {
    log(NAME, `cannot read the whole mailbox of Run ${run}; nothing in it was marked as handled`)
    return null
  }
  state.parts.rows = rows
  return messages
}
const markSeen = (state: State, rows: Json[]): boolean => {
  if (!state.parts) return false
  if (rows.length === 0) return true
  const record = seenIds(state.parts.taskDir)
  return (
    record !== null &&
    write(state.parts.taskDir, SEEN_FILE, [...new Set([...record, ...rows.map((row) => string(get(row, 'id')))])])
  )
}

const messagePayload = (message: Json): JsonObject | null => {
  const payload = get(message, 'payload')
  return asObject(typeof payload === 'string' ? parseJson(payload) : payload)
}
const partMail = (state: State, message: Json, payload: JsonObject | null): boolean => {
  if (!state.parts) return false
  const dispatch = string(get(payload, 'dispatchId'))
  const ownRoles = object(get(read(state.parts.taskDir, 'workers.json'), 'roles'))
  if (dispatch) return Object.values(ownRoles).every((role) => get(role, 'dispatch') !== dispatch)
  const from = string(get(message, 'from_handle'))
  return (
    from !== '' &&
    state.expected.entries.some(
      (entry) => get(read(entry.statusDir, 'workers.json'), 'roles', entry.role, 'terminal') === from,
    )
  )
}

const openQuestions = (state: State): { entry: Entry; id: string; body: string }[] => {
  if (!state.parts) return []
  const rows = state.parts.rows
  const answers = new Set<string>()
  for (const row of rows) {
    // Orca は休んでいるまとめ役に代わり「未回答」と通知する。実際の返事とは区別する。
    if (string(get(row, 'body')).includes('Decide it yourself and say what you chose when you report.')) continue
    const thread = string(get(row, 'thread_id'))
    if (thread) answers.add(`${get(row, 'to_handle')}|${thread}`)
  }
  const questions: { entry: Entry; id: string; body: string }[] = []
  for (const row of rows) {
    if (get(row, 'type') !== 'question' || get(row, 'to_handle') !== `run:${state.expected.run}`) continue
    const payload = messagePayload(row)
    const index = indexOf(state, string(get(payload, 'taskId')), string(get(payload, 'dispatchId')))
    const entry = state.expected.entries[index]
    const id = string(get(row, 'id'))
    if (
      !entry ||
      !id ||
      roleSettled(entry.statusDir, entry.role) ||
      stopState(entry.statusDir, entry.role) ||
      answers.has(`dispatch:${entry.dispatch}|${id}`)
    )
      continue
    questions.push({ entry, id, body: string(get(row, 'body')) })
  }
  return questions
}

const alreadyHandled = (state: State, id: string): boolean => state.stuck.size > 0 && state.handled.has(id)
// ★ **つながらないマシンのために残した batch の読み直しでは、処理し終えた message を飛ばす。**最初からやり直すと、手元の役への
//   差し戻しと起床を毎周繰り返す。worker_done だけは飛ばさない — 決着は batch の最後にまとめて行う。
//   yield のあとに戻ってきた = 呼び出し側が return せずに次へ進んだ message だけを、処理済みとして覚える
function* unhandled(state: State, messages: Json[]): Generator<Json> {
  for (const message of messages) {
    const id = string(get(message, 'id'))
    if (alreadyHandled(state, id) && get(message, 'type') !== 'worker_done') continue
    yield message
    if (id !== '') state.handled.add(id)
  }
}
// message を届いた順に処理し、最後に worker_done をまとめて決着させる。ack は呼び出し側がする
const handleMail = (state: State, messages: Json[], batch: string): 0 | 1 | 2 | 6 | 7 => {
  const settled = new Map<number, string>()
  const settledBodies = new Map<number, string>()
  for (const rawMessage of unhandled(state, messages)) {
    const message = object(rawMessage)
    const type = string(message.type)
    if (type === 'heartbeat') continue
    const payload = messagePayload(message)
    if (state.parts && !partMail(state, message, payload)) {
      log(NAME, `left ${string(message.id)} (${string(message.subject)}) for its own reader`)
      continue
    }
    // ★ **worker が run 宛てに送る status は知らせであって決着ではない。**payload を持たないのが普通で、
    //   2026-11-03、sample-app の design が依頼者からの追加依頼を知らせたとき「handles only worker_done」の exit 1 になり、
    //   pending-batch.json の batch を読み直すたびに同じ所で止まった。中身を表示して既読にし、待ち続ける。
    //   Orca が拒否した送信の通知（_orcaLifecycleRejection を持つ status）は下の拒否の分岐が受け持つ
    if (type === 'status' && (payload === null || !Object.hasOwn(payload, '_orcaLifecycleRejection'))) {
      const from = string(message.from_handle)
      const dispatchId = payload === null ? '' : string(payload.dispatchId)
      const sender = state.expected.entries.find(
        (entry) =>
          (dispatchId !== '' && entry.dispatch === dispatchId) ||
          (from !== '' && string(get(read(entry.statusDir, 'workers.json'), 'roles', entry.role, 'terminal')) === from),
      )
      const heartbeatSender = dispatchId
        ? state.expected.entries.find((entry) => entry.dispatch === dispatchId)
        : sender
      if (
        heartbeatSender &&
        string(message.subject).startsWith('heartbeat:') &&
        get(read(heartbeatSender.statusDir, 'workers.json'), 'transport') === 'mail'
      ) {
        write(heartbeatSender.statusDir, `roles/${heartbeatSender.role}/heartbeat.json`, { at: nowSeconds() })
        log(NAME, `${heartbeatSender.role} heartbeat: ${string(message.subject).slice('heartbeat:'.length).trim()}`)
        continue
      }
      // ★ 待機が知らない dispatch の 1 回分の報告を、知らせとして既読にしない。担当は返事を待ち続け、報告は二度と来ない。
      //   merge_ready と同じく役を読み直し、それでも知らなければ batch を残す（待機に入れていないタスク、置き換えた担当）
      if (string(message.subject).startsWith(`${ROUND_READY}:`) && dispatchId !== '') {
        const task = string(payload?.taskId) || (heartbeatSender?.task ?? '')
        const resolved = resolveDispatch(state, task, dispatchId)
        if (resolved.kind === 'unreadable') {
          log(NAME, `cannot read workers.json for dispatch '${dispatchId}'; the batch is not acknowledged`)
          return 2
        }
        if (resolved.kind === 'superseded') {
          log(NAME, `ignoring a round report from dispatch '${dispatchId}': ${resolved.why}`)
          continue
        }
        if (resolved.kind === 'unknown') return unknown(state, type, task, dispatchId, batch)
      }
      if (
        heartbeatSender?.role === ROUND_ROLE &&
        string(message.subject).startsWith(`${ROUND_READY}:`) &&
        usesRounds(read(heartbeatSender.statusDir, 'workers.json'))
      ) {
        const nonce = string(message.subject)
          .slice(ROUND_READY.length + 1)
          .trim()
        if (!roundReport(state, heartbeatSender, nonce, string(message.body), string(message.id))) return 2
        continue
      }
      const relaySender = dispatchId ? state.expected.entries.find((entry) => entry.dispatch === dispatchId) : undefined
      if (
        relaySender &&
        REVIEW_RELAY.test(string(message.subject)) &&
        get(read(relaySender.statusDir, 'workers.json'), 'transport') === 'mail'
      ) {
        if (!relayReview(state, relaySender, message)) return 2
        continue
      }
      const who =
        sender === undefined ? `terminal ${from || 'unknown'}` : `${sender.role} (dispatch ${sender.dispatch})`
      log(NAME, `${who} sent a status note (${string(message.id) || 'no id'}); the wait goes on:`)
      log(NAME, `  ${string(message.subject) || '(no subject)'}`)
      const body = string(message.body)
      if (body !== '') log(NAME, `  ${body}`)
      continue
    }
    if (payload === null) {
      log(NAME, 'this version handles only worker_done messages; the message was left unacknowledged')
      return 1
    }
    const task = string(payload.taskId)
    const dispatch = string(payload.dispatchId)
    if (Object.hasOwn(payload, '_orcaLifecycleRejection')) {
      const code = string(get(payload, '_orcaLifecycleRejection', 'code')) || 'unknown'
      const reason = string(get(payload, '_orcaLifecycleRejection', 'reason')) || 'unknown'
      const rejection = `worker_done from dispatch '${dispatch}' was rejected by Orca (code='${code}' reason='${reason}')`
      const resolved = resolveDispatch(state, task, dispatch)
      if (resolved.kind === 'unreadable') {
        log(NAME, `cannot read workers.json for dispatch '${dispatch}'; the batch is not acknowledged`)
        return 2
      }
      if (resolved.kind === 'superseded') {
        log(NAME, `${rejection}; ignoring it: ${resolved.why}`)
        continue
      }
      if (resolved.kind === 'unknown') return unknown(state, `rejected ${type}`, task, dispatch, batch)
      const entry = state.expected.entries[resolved.index]
      if (entry === undefined) return 1
      const outcome = roleOutcome(entry.statusDir, entry.role)
      if (outcome === null) return 1
      if (outcome !== '') {
        log(NAME, `${rejection}; ignoring it: ${entry.role} is already settled (${outcome})`)
        continue
      }
      if (deliveredNormally(messages, task, dispatch)) {
        log(NAME, `${rejection}; ignoring it: this batch also carries the worker_done Orca accepted for ${entry.role}`)
        continue
      }
      const queued = queuedNormally(state, task, dispatch)
      if (queued === null) {
        log(
          NAME,
          `${rejection}; could not peek the mailbox for its accepted worker_done; the batch is not acknowledged`,
        )
        return 2
      }
      if (queued) {
        log(NAME, `${rejection}; ignoring it: a later batch carries the worker_done Orca accepted for ${entry.role}`)
        continue
      }
      log(NAME, `${rejection}; the batch is not acknowledged`)
      return 1
    }
    if (type === 'question') {
      const resolved = resolveDispatch(state, task, dispatch)
      if (resolved.kind === 'unreadable') {
        log(NAME, `cannot read workers.json for dispatch '${dispatch}'; the batch is not acknowledged`)
        return 2
      }
      if (resolved.kind === 'superseded') {
        log(NAME, `ignoring ${type} from dispatch '${dispatch}': ${resolved.why}`)
        continue
      }
      if (resolved.kind === 'unknown') return unknown(state, type, task, dispatch, batch)
      const index = resolved.index
      const entry = state.expected.entries[index]
      if (entry === undefined) return 1
      if (state.parts) continue
      const id = string(message.id)
      const body = string(message.body)
      const prior = array(read(entry.statusDir, 'questions.json')) ?? []
      if (prior.includes(id)) {
        log(NAME, `${entry.role}'s question was already relayed; treating it as handled`)
        markHuman(entry.statusDir)
        continue
      }
      const next = [...new Set([...prior.filter((item): item is string => typeof item === 'string'), id])].sort()
      if (!write(entry.statusDir, 'questions.json', next)) {
        log(NAME, 'could not record that this question was relayed; it may be surfaced again')
      }
      log(NAME, `${entry.role} is asking a question and is blocked until someone answers:`)
      log(NAME, `  ${body}`)
      log(NAME, 'relay it to the user, then answer with:')
      log(
        NAME,
        `  ${orcaBin()} orchestration reply --id ${id || '<message id>'} --body '<their answer>' --from ${state.expected.parent}`,
      )
      log(NAME, 'then run this wait again')
      noteSwitch(entry.statusDir, entry.role)
      markHuman(entry.statusDir)
      return 6
    }
    if (type === 'merge_ready') {
      const resolved = resolveDispatch(state, task, dispatch)
      if (resolved.kind === 'unreadable') {
        log(NAME, `cannot read workers.json for dispatch '${dispatch}'; the batch is not acknowledged`)
        return 2
      }
      if (resolved.kind === 'superseded') {
        log(NAME, `ignoring ${type} from dispatch '${dispatch}': ${resolved.why}`)
        continue
      }
      if (resolved.kind === 'unknown') return unknown(state, type, task, dispatch, batch)
      const index = resolved.index
      const entry = state.expected.entries[index]
      if (entry === undefined) return 1
      if (stopState(entry.statusDir, entry.role) !== '') {
        log(NAME, `ignoring merge_ready from ${entry.role} (dispatch ${dispatch}): the user stopped it`)
        continue
      }
      if (
        (state.parts || isSplit(entry.statusDir)) &&
        (roleSettled(entry.statusDir, entry.role) || deliveredNormally(messages, entry.task, entry.dispatch))
      )
        continue
      const subject = string(message.subject)
      const nonce = subject.match(/^merge_ready: *(.*)/)?.[1] || string(payload.nonce)
      if (!nonce) {
        log(NAME, `merge_ready from dispatch '${dispatch}' carries no nonce (subject '${subject || 'none'}')`)
        return 1
      }
      // ★ **返事済みの merge_ready に二度返さない。**pending-batch.json の読み直しで同じ merge_ready をまた読むと、
      //   worker_done を送り終えた worker の dispatch に completion-accepted が届き、Orca が followUp の worker を
      //   起動し直す（上の followUp）。worker は受理を completion.json に記録してから worker_done を送るので、
      //   同じ nonce で accepted / settled なら、返事はもう届いている
      const completion = read(entry.statusDir, `roles/${entry.role}/completion.json`)
      const answered = string(get(completion, 'phase'))
      if (string(get(completion, 'nonce')) === nonce && (answered === 'accepted' || answered === 'settled')) {
        log(
          NAME,
          `merge_ready from ${entry.role} (dispatch ${dispatch}) is already accepted (${answered}); not answering it again`,
        )
        continue
      }
      if (get(read(entry.statusDir, 'workers.json'), 'transport') === 'mail') {
        const offered = mailOffer(state, entry, nonce, string(message.body))
        if (offered !== 0) return offered
        continue
      }
      if (state.parts || isSplit(entry.statusDir)) {
        const shown = runOrca(['orchestration', 'worker-show', '--dispatch', dispatch, '--json'])
        if (!receiptOk(shown)) {
          log(NAME, `cannot check whether dispatch '${dispatch}' is still open; the offer will be read again`)
          return 2
        }
        if (workerEnded(shown.json)) continue
      }
      const reason = verifyRole(entry.statusDir, entry.role)
      if (reason === '') {
        if (!replyCompletion(state, dispatch, nonce, true, 'the work is accepted; finish and report')) {
          log(NAME, `could not send the acceptance to dispatch '${dispatch}'; the batch is not acknowledged`)
          return 2
        }
        log(NAME, `accepted ${entry.role} (dispatch ${dispatch})`)
        if (reviewState(entry.statusDir, entry.role) === 'unreviewed') {
          log(NAME, `WARNING: ${entry.role} produced no review verdict; its work is accepted UNREVIEWED`)
        }
      } else {
        if (!replyCompletion(state, dispatch, nonce, false, reason)) {
          log(NAME, `could not send the remediation to dispatch '${dispatch}'; the batch is not acknowledged`)
          return 2
        }
        log(NAME, `sent ${entry.role} back for remediation (dispatch ${dispatch}): ${reason}`)
      }
      wakeRole(entry.statusDir, entry.role)
      continue
    }
    // ★ **Orca が自動で出す escalation（「Worker stopped [on an error] without reporting」）は知らせであって決着ではない。**
    //   worker_done を送らずにターンを終えるたびに来る。ask_via=terminal の design は人に尋ねるたびにターンを終えるので
    //   毎回来るし、スリープで API が切れたときは on an error の方が来る（2026-11-02、sample-app）。dispatch は開いたままで、
    //   生死は worker-show、人待ちは awaiting-user.json、黙った worker は停滞（exit 8）がそれぞれ受け持つ。ここで止めると
    //   batch ごと永久に詰まるので、1 行言って既読にする。起床もしない — 端末で人が答えを打っている最中かもしれない
    if (type === 'escalation') {
      // ★ Orca の escalation は taskId が空のことがある（2026-11-03、sample-app）。dispatch id だけで期待集合から引く
      const owner = task || (state.expected.entries.find((entry) => entry.dispatch === dispatch)?.task ?? '')
      const resolved = resolveDispatch(state, owner, dispatch)
      if (resolved.kind === 'unreadable') {
        log(NAME, `cannot read workers.json for dispatch '${dispatch}'; the batch is not acknowledged`)
        return 2
      }
      if (resolved.kind === 'unknown') return unknown(state, type, owner, dispatch, batch)
      const subject = string(message.subject) || 'none'
      if (resolved.kind === 'superseded') {
        log(NAME, `ignoring escalation '${subject}' from dispatch '${dispatch}': ${resolved.why}`)
        continue
      }
      const entry = state.expected.entries[resolved.index]
      if (entry === undefined) return 1
      if (manualMail(read(entry.statusDir, 'workers.json')) && isStopped(entry.statusDir, entry.role)) {
        // 止めた遠くの役への配送が届かないと、Orca が送ってくる（2026-12-23 の実機）
        log(NAME, `passing over escalation '${subject}' from ${entry.role} (dispatch ${dispatch}): the user stopped it`)
      } else if (awaitingSince(entry.statusDir, entry.role) > 0) {
        log(NAME, `${entry.role} ended its turn to wait for an answer in its terminal (Orca: '${subject}')`)
      } else {
        log(
          NAME,
          `${entry.role} (dispatch ${dispatch}) ended its turn without reporting (Orca: '${subject}'); its dispatch is still open, so the wait goes on and the stall check reports it if it stays quiet`,
        )
      }
      continue
    }
    const resolved = type === 'worker_done' ? resolveDispatch(state, task, dispatch) : { kind: 'unknown' as const }
    if (resolved.kind === 'unreadable') {
      log(NAME, `cannot read workers.json for dispatch '${dispatch}'; the batch is not acknowledged`)
      return 2
    }
    if (resolved.kind === 'superseded') {
      log(NAME, `ignoring ${type} from dispatch '${dispatch}': ${resolved.why}`)
      continue
    }
    if (type === 'worker_done' && resolved.kind === 'unknown') return unknown(state, type, task, dispatch, batch)
    const index = resolved.kind === 'current' ? resolved.index : -1
    if (index < 0) {
      log(
        NAME,
        `batch ${batch} carries a message this version cannot handle (type='${type}' task='${task}' dispatch='${dispatch}')`,
      )
      inspectBatch(state, batch)
      return 1
    }
    const outcome = string(payload.outcome)
    if (outcome !== 'succeeded' && outcome !== 'failed') {
      log(NAME, `worker_done has outcome '${outcome || 'none'}'`)
      return 1
    }
    const previous = settled.get(index) ?? ''
    if (previous !== '' && previous !== outcome) {
      log(NAME, `batch ${batch} has contradictory outcomes for task '${task}' dispatch '${dispatch}'`)
      return 1
    }
    settled.set(index, outcome)
    settledBodies.set(index, string(message.body))
  }
  for (const [index, outcome] of settled) {
    const entry = state.expected.entries[index]
    if (entry === undefined) return 1
    if (alreadyHandled(state, entry.dispatch)) continue
    const current = currentState(entry)
    if (current === 'unreadable' || current === 'mismatch') {
      log(NAME, `cannot confirm the current dispatch '${entry.dispatch}'; the batch is not acknowledged`)
      return 2
    }
    if (current === 'superseded') {
      log(NAME, `not recording dispatch '${entry.dispatch}': it was replaced while this batch was read`)
      continue
    }
    const mail = get(read(entry.statusDir, 'workers.json'), 'transport') === 'mail'
    if (mail) {
      if (outcome === 'failed') {
        const envelope = parseEnvelope(settledBodies.get(index) ?? '')
        if (!('error' in envelope)) {
          const integration = integrationRoleOf(entry.statusDir) === entry.role
          const reason = materialize(
            entry.statusDir,
            entry.role,
            envelope,
            integration,
            entry.role === 'design' && !integration,
            manualMail(read(entry.statusDir, 'workers.json')),
          )
          if (reason) log(NAME, reason)
        }
      }
      if (
        !write(entry.statusDir, `roles/${entry.role}/status.json`, {
          status: outcome === 'succeeded' ? 'done' : 'error',
        })
      )
        return 2
    }
    const settledEntry = settleEntry(entry, outcome)
    if (settledEntry !== 0) return settledEntry
    if (mail && outcome === 'succeeded' && integrationRoleOf(entry.statusDir) === entry.role) {
      const workers = asObject(read(entry.statusDir, 'workers.json'))
      const role = get(workers, 'roles', entry.role)
      // 手で起こした遠くのタスクの成果は orca-pr.ts が追跡 ref へ取る。手元の branch は動かさない
      if (string(get(role, 'environment')) && !manualMail(workers)) {
        const root = string(get(read(entry.statusDir, 'run.json'), 'repo_root'))
        for (const w of roleWorktrees(workers, root, entry.role)) {
          if (!fetchBranch(w.checkout, w.branch))
            log(NAME, `could not fetch ${w.branch} from origin; finishing tries again`)
        }
      }
    }
    state.handled.add(entry.dispatch)
  }
  return 0
}
// ★ 取り置いたメールは、新しいメールより先に処理する。尋ねるのは取り置きのあるマシンにだけ、1 周に 1 回。処理し終えた分だけを
//   ファイルから外す。途中で落ちてももう一度読むだけで、二重にはならない（nonce・relayed.json・received.json）
const replayHeld = (state: State): 0 | 1 | 2 | 6 | 7 => {
  for (const statusDir of state.statusDirs) {
    if (!holds(statusDir)) continue
    const role = dispatchedRoles(statusDir).find((name) => machineOf(statusDir, name) !== null) ?? ''
    const environment = machineOf(statusDir, role)?.environment ?? ''
    const cut = (): boolean => {
      if (!state.cut.has(environment) && machineAway(state, statusDir, role) !== '') state.cut.add(environment)
      return state.cut.has(environment)
    }
    if (cut()) continue
    const messages = heldMail(statusDir)
    if (messages === null) {
      log(NAME, `cannot read ${join(statusDir, HELD)}; the mail in it is not handled`)
      return 2
    }
    const result = handleMail(state, messages, join(statusDir, HELD))
    if (result === 0) {
      rmSync(join(statusDir, HELD), { force: true })
      continue
    }
    const left = messages.filter((message) => !fullyHandled(state, message))
    if (left.length < messages.length) write(statusDir, HELD, left)
    if (result !== 2 || !cut()) return result
  }
  return 0
}
const drain = (state: State): 0 | 1 | 2 | 6 | 7 => {
  let result = state.parts ? null : pendingBatch(state)
  // 前に取り置きの途中で落ちた batch を、取り置いたメールより先に片付ける。空になった batch も ack は要る
  if (result !== null) result = holdBack(state, result)
  const kept = result !== null
  const replayed = state.parts ? 0 : replayHeld(state)
  if (replayed !== 0) return replayed
  if (state.parts) {
    const messages = takePartsMail(state)
    if (!messages) return 2
    result = { messages, deliveryId: state.expected.run }
  } else if (result !== null) {
    if (string(result.deliveryId) !== state.held) {
      log(
        NAME,
        `reading again batch ${string(result.deliveryId)}, kept in ${PENDING} when an earlier wait stopped on it`,
      )
    }
  } else {
    const checked = runOrca([
      'orchestration',
      'check',
      '--terminal',
      state.expected.parent,
      '--run',
      state.expected.run,
      '--json',
    ])
    if (checked.rc !== 0) {
      log(NAME, `check failed (rc=${checked.rc}); the batch is not acknowledged`)
      sayParentGone(state, checked)
      return 2
    }
    result = asObject(get(checked.json, 'result'))
    if (!receiptOk(checked) || result === null) {
      log(NAME, 'check receipt was not ok; the batch is not acknowledged')
      sayParentGone(state, checked)
      return 2
    }
    // ★ **別の Run の batch をこの Run の記録に混ぜない。**`--run` を付ける前は、同じ親端末から 2 つ目の Run を
    //   起動すると Orca が「bound Run」= 最後に作った Run の batch を返し、1 つ目の待機がそれを読んで「does not know」で
    //   止まり、pending-batch.json を誤った status dir に残した（2026-11-04、php-app）。それでも来たら、
    //   consuming check で既読になっているので捨てずに別名で残し、持ち主の status dir へ移す手順を言う
    const owner = string(result.runId)
    if (owner !== '' && owner !== state.expected.run && (array(result.messages) ?? []).length > 0) {
      const file = join(state.statusDirs[0] ?? '', `foreign-batch-${owner}.json`)
      const kept = writeAtomic(file, `${JSON.stringify(result, null, 2)}\n`)
      log(
        NAME,
        `Orca returned batch ${string(result.deliveryId)} of Run ${owner}, not this wait's Run ${state.expected.run}`,
      )
      log(
        NAME,
        kept
          ? `it is kept in ${file}; move it to pending-batch.json in a status dir of Run ${owner} and run that Run's wait`
          : `could not keep it in ${file}; inspect: ${orcaBin()} orchestration inbox --terminal run:${owner} --limit 20 --full --json`,
      )
      return 1
    }
  }
  let messages = array(result.messages)
  if (messages === null) {
    log(NAME, 'check receipt messages are invalid; the batch is not acknowledged')
    return 2
  }
  if (messages.length === 0 && !state.parts && !kept) return 0
  const batch = string(result.deliveryId)
  if (batch === '') {
    log(NAME, 'a non-empty batch has no deliveryId')
    return 1
  }
  if (!state.parts && batch !== state.held) {
    state.held = batch
    if (!keepBatch(state, result)) {
      log(NAME, `could not keep batch ${batch} in ${PENDING}; it is read now, but is lost if this wait stops on it`)
    }
  }
  if (!state.parts) messages = array(holdBack(state, result).messages) ?? []
  const handled = handleMail(state, messages, batch)
  if (handled !== 0) return handled
  if (state.parts) {
    if (!markSeen(state, messages)) {
      log(NAME, `could not write ${SEEN_FILE}; the mailbox will replay`)
      return 2
    }
    return 0
  }
  const ack = runOrca([
    'orchestration',
    'check',
    '--terminal',
    state.expected.parent,
    '--run',
    state.expected.run,
    '--ack',
    batch,
    '--json',
  ])
  if (ackFenced(state, ack)) {
    log(
      NAME,
      `batch ${batch} was taken before this terminal took Run ${state.expected.run} over, so Orca no longer accepts its acknowledgement; it is fully handled and already read, dropping it`,
    )
    dropBatch(state)
    return 0
  }
  if (ack.rc !== 0) {
    log(NAME, 'ack transport failed; the batch will replay')
    sayParentGone(state, ack)
    return 2
  }
  if (!receiptOk(ack)) {
    log(NAME, 'ack receipt was not ok; the batch will replay')
    sayParentGone(state, ack)
    return 2
  }
  dropBatch(state)
  return 0
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ **知らない dispatch は「この版が扱えない」とは限らない。「まだ読んでいない」ことがある。**
//   2 段目 (`orca-start.ts --phase exec`) は、この待機が走っている最中に `workers.json` へ
//   dispatch を足す。ack していない以上 batch はキューの先頭に残っているので、期待集合を
//   読み直してもう一度 drain すれば、そのまま処理できる。
//   **読み直しても集合が変わらなければ、それは本当に未知である** — そこで初めて止まる。
const reloadParts = (state: State): void => {
  if (!state.parts) return
  const dirs = partDirs(state.parts.taskDir)
  const roles = loadRoles(dirs, state.expected)
  state.expected = roles
  state.statusDirs = dirs
}
const drainBatch = (state: State): 0 | 1 | 2 | 6 => {
  reloadParts(state)
  let result = drain(state)
  if (result === 0 && state.parts) {
    const questions = openQuestions(state)
    for (const { entry, id, body } of questions) {
      log(NAME, `${entry.role} of ${basename(entry.statusDir)} is asking:`)
      log(NAME, `  ${body}`)
      log(
        NAME,
        'you coordinate this part. Answer from division.md and the code. If only the user can decide, ask the user first. Use the reply command below.',
      )
      const { parent, run } = state.expected
      log(
        NAME,
        `  ORCA_TERMINAL_HANDLE=${parent} ${orcaBin()} orchestration reply --id ${id} --body '<your answer>' --from ${parent} --run ${run}`,
      )
    }
    if (questions.length > 0) return 6
  }
  if (result !== 7) return result
  const previous = rolesKey(state)
  if (state.parts) reloadParts(state)
  else state.expected = loadRoles(state.statusDirs)
  if (rolesKey(state) !== previous) {
    log(NAME, 'a dispatch was added after this wait started; reloaded the role set from workers.json')
    result = drain(state)
    if (result !== 7) return result
  }
  const current = state.unknown
  log(
    NAME,
    `batch ${current.batch} carries a ${current.type} for a dispatch this wait does not know (task='${current.task}' dispatch='${current.dispatch}')`,
  )
  log(NAME, 'A stage started later is only visible here once its dispatch is recorded in workers.json.')
  sayOutside(state, current.dispatch)
  inspectBatch(state, current.batch)
  return 1
}
// 決着の途中（worker_done は記録したが端末の保持がまだ）の役も、残した batch が決着させるので終わっていない
const unfinished = (entry: Entry): boolean =>
  !roleSettled(entry.statusDir, entry.role) || unretained(entry.statusDir, entry.role)
// 今の周回で新しくつながらないと分かったマシンがあれば true。尋ねるのは、終わっていない手動の遠くの役のマシンだけ
const foundCut = (state: State): boolean => {
  const before = state.cut.size
  for (const entry of state.expected.entries) {
    const environment = machineOf(entry.statusDir, entry.role)?.environment ?? ''
    if (environment === '' || state.cut.has(environment) || !unfinished(entry)) continue
    if (machineAway(state, entry.statusDir, entry.role) !== '') state.cut.add(environment)
  }
  return state.cut.size > before
}
// ★ **マシンが切れている間は、drain の中の送信（レビューの転送・受理の返事）も失敗する。**そこで 4 を返すとほかのタスクの
//   待機も落ちる。手動の遠くの役のマシンが切れていれば、そのマシンのメールを取り置いて、残りを同じ周回で読み直す。それでも
//   2 なら（取り置けない・ほかの失敗）batch を残して 'stuck' を返し、次の周回で読み直す
const takeBatch = (state: State): 0 | 1 | 2 | 6 | 'stuck' => {
  state.cut.clear()
  let drained = drainBatch(state)
  if (drained === 2 && foundCut(state) && !state.parts) {
    // 2 回目は、1 回目に処理し終えた message を飛ばす
    state.stuck = new Set(state.cut)
    drained = drainBatch(state)
  }
  state.stuck = new Set(drained === 2 ? state.cut : [])
  if (state.stuck.size === 0) {
    state.stuckClock.clear()
    state.handled.clear()
    return drained
  }
  for (const { statusDir } of state.expected.entries) {
    if (manualMail(read(statusDir, 'workers.json')) && !state.stuckClock.has(statusDir))
      state.stuckClock.set(statusDir, taskLastChange(statusDir))
  }
  return 'stuck'
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ **終端の条件は「起動した全 dispatch の receipt が揃うこと」。**reviewer の
//   worker_done を待たずに戻ると、その message はあとから来て次の batch を詰まらせる。
//
// ★ **タスクの結末を決めるのは「成果を載せる役」である。**レビュー役が失敗しても、
//   それは「レビューが付かなかった」であって成果が失われたわけではない。その役の
//   outcome は finish が 1 行ずつ出すので、握り潰してはいない。
//
//   ★ 成果を載せる役は `integration_role`（実装役を分けたら design ではなく exec）。
//   **記録が無ければ design に落とす。**merge は同じ場面で止まるが (MG12)、あちらは
//   取り違えると成果を失う破壊的な操作である。待機は何も壊さないうえ、取り違えても
//   merge の厳格な gate が受け止める。ここで止めると、記録の無い古い status dir を
//   drain できなくなるほうが害が大きい。
//
// ★ 作る役をユーザーが止めたら（計画役を含む）、そのタスクは失敗である。status は書きかけの
//   まま残り、止めた計画役のあとに exec は起こされないので、status を待つと永久に終わらない。
//   計画役が失敗した場合も同じく exec は起こされない（task_given_up）
//
// ★ **無レビューのときだけ足す。**常に出すと、読む側が探す語が 1 つ増えるだけになる
//
// ★ **成果を載せる役が起動されていないまま、起動済みの役が全部決着したら、段の終わりとして返す（9）。**
//   phase_b=on の design の段がこれで、exec を起こすのは Step 3.5 だけである。返さずにいると、その役の
//   status.json を待って黙って回り続ける（実測 2026-10-11: design と design_review の worker_done を受けた
//   あと 1 時間 25 分、何も log に出さなかった）。起動済みかは workers.json をその都度読んで決める —
//   Step 3.5 が起こした exec は、最初の message が来るまで期待集合に居ない。
//
// ★ **全役が決着したのに集約できない理由は、1 回だけ言う。**黙って回ると、待っているのか詰まっているのかを
//   外から見分けられない
type Outcome = 'succeeded' | 'failed' | 'unstarted'
const settleDir = (
  state: State,
  statusDir: string,
  onlyPlan: boolean,
  part: PartState | null,
): { outcome: Outcome | null; reason: string } => {
  const pending = { outcome: null, reason: '' }
  if (part?.notUsed && part.open.length === 0) return { outcome: 'succeeded', reason: '' }
  // 設計役が未起動か計画が済んでいれば、相方を待つレビュー役の決着より先に次の起動を促す。
  if (part && !part.notUsed && (part.state === 'planned' || part.state === 'not_started'))
    return { outcome: 'unstarted', reason: '' }
  const mine = state.expected.entries.filter((entry) => entry.statusDir === statusDir)
  if (mine.some((entry) => (roleOutcome(entry.statusDir, entry.role) ?? '') === '')) return pending
  if (taskGivenUp(statusDir)) return { outcome: 'failed', reason: '' }
  const slug = basename(statusDir)
  const role = outcomeRoleOf(statusDir, onlyPlan)
  const dispatch = string(get(read(statusDir, 'workers.json'), 'roles', role, 'dispatch'))
  if (dispatch === '') {
    if (part || !dispatchedRoles(statusDir).every((started) => roleSettled(statusDir, started))) return pending
    // design は Step 2 が起こす役で、Step 3.5 の段ではない。段の終わりとは言わず、理由だけを残して待つ
    if (role === 'design') {
      return {
        outcome: null,
        reason: `design of ${slug} has not been started, and every role started there has settled`,
      }
    }
    return {
      outcome: 'unstarted',
      reason: `${role} of ${slug} has not been started, and every role started there has settled; Step 3.5 starts it`,
    }
  }
  // 起動済みでも、まだ期待集合に居なければ最初の message を待つ（drainBatch が読み直す）
  if (!mine.some((entry) => entry.role === role && entry.dispatch === dispatch)) return pending
  const status = string(get(read(statusDir, `roles/${role}/status.json`), 'status'))
  const final = status === 'done' ? 'succeeded' : status === 'error' ? 'failed' : ''
  const received = storedOutcome(statusDir, role)
  if (final === '' || received !== final) {
    return {
      outcome: null,
      reason: `${role} of ${slug} settled as ${received ?? 'unreadable'} but its status.json says '${status || 'none'}'`,
    }
  }
  return { outcome: final, reason: '' }
}
type Settlement = { outcome: Outcome; planned: string[]; unstarted: { dir: string; part: PartState | null }[] }
const aggregate = (state: State): Settlement | null => {
  const verdicts = state.statusDirs.map((dir) => {
    const onlyPlan = plansOnly(dir)
    const part = state.parts ? partState(dir) : null
    return { dir, onlyPlan, part, ...settleDir(state, dir, onlyPlan, part) }
  })
  if (verdicts.some(({ part }) => part?.state === 'unreadable')) return null
  for (const { reason } of verdicts) {
    if (reason === '' || state.noted.has(reason)) continue
    state.noted.add(reason)
    log(NAME, reason)
  }
  const unstarted = verdicts.filter((verdict) => verdict.outcome === 'unstarted')
  if ((!state.parts || unstarted.length === 0) && verdicts.some((verdict) => verdict.outcome === null)) return null
  const outcome =
    unstarted.length > 0
      ? 'unstarted'
      : verdicts.some((verdict) => verdict.outcome === 'failed')
        ? 'failed'
        : 'succeeded'
  const planned = verdicts
    .filter((verdict) => verdict.onlyPlan && verdict.outcome === 'succeeded')
    .map(({ dir }) => dir)
  return { outcome, planned, unstarted }
}
// ★ 段の終わり（9）では集約の outcome= 行を出さない。まだ結末が無いので、起動されていない役を名指しする
const finish = (state: State): number | null => {
  // 取り置いたメールのある役は、決着済みに見えても終わっていない
  if (state.statusDirs.some(holds)) return null
  const ready = aggregate(state)
  if (!ready) return null
  const lines: string[] = []
  for (const entry of state.expected.entries) {
    if (state.parts && !roleSettled(entry.statusDir, entry.role)) continue
    // worker_done 後は healthy() の対象外になる。空の端末 ID は決着時にも Orca から補う
    if (string(get(read(entry.statusDir, 'workers.json'), 'roles', entry.role, 'terminal')) === '') {
      const shown = runOrca(['orchestration', 'worker-show', '--dispatch', entry.dispatch, '--json'])
      if (receiptOk(shown)) recordTerminal(entry, shown.json)
    }
    const roleResult = roleOutcome(entry.statusDir, entry.role) || 'unknown'
    const review = reviewState(entry.statusDir, entry.role) === 'unreviewed' ? ' review=unreviewed' : ''
    lines.push(
      `task=${entry.task} role=${entry.role} dispatch=${entry.dispatch} status_dir=${entry.statusDir} outcome=${roleResult}${review}`,
    )
  }
  // ★ 端末やレビューの照合中に実装が始まることがある。終了コードと planned_task は同じ判定を使う。
  const settlement = ready.planned.length > 0 ? aggregate(state) : ready
  if (!settlement) return null
  const { outcome, planned, unstarted } = settlement
  for (const statusDir of planned) {
    lines.push(`planned_task task=${basename(statusDir)} plan=${join(statusDir, 'plan.md')}`)
  }
  if (outcome === 'unstarted') {
    for (const { dir, part } of unstarted) {
      lines.push(
        part
          ? `unstarted_role task=${part.slug} role=${part.role} state=${part.state}`
          : `unstarted_role task=${basename(dir)} role=${integrationRoleOf(dir)}`,
      )
    }
  } else {
    for (const statusDir of state.statusDirs) {
      if (!isSplit(statusDir)) continue
      const task = basename(statusDir)
      let open = false
      for (const child of partDirs(statusDir).map(partState)) {
        for (const role of child.open) {
          open = true
          lines.push(`running_part task=${task}/${child.slug} role=${role} status_dir=${child.dir}`)
        }
        if (child.notUsed) lines.push(`not_used_part task=${task}/${child.slug} why=${child.notUsed}`)
      }
      if (open)
        log(
          NAME,
          `${task} has settled but parts of it are still open; ask the user, then stop them with: node ${join(HERE, 'orca-stop.ts')} --status-dir ${statusDir} --role ${integrationRoleOf(statusDir)}`,
        )
    }
    lines.push(`outcome=${outcome}`)
  }
  process.stdout.write(`${lines.join('\n')}\n`)
  return outcome === 'succeeded' ? 0 : outcome === 'failed' ? 5 : 9
}
// ★ **記録に端末が無ければ、Orca が見せている端末で埋める。**ready にならなかった起動でも Orca が
//   handle を返せば orca-start / orca-recover は記録するが、後で見つかることもある。
//   埋めないと停滞（exit 8）の stalled_role 行が terminal=none になって画面を読めず、Orca が live と言っても
//   orca-wake.ts が叩けない。**起動が終わらなかった役は、埋めても起動が終わらなかった役のまま残す** — 印を外すのは
//   画面を見たユーザーの判断（orca-recover.ts --adopt）である。印の無い旧形式の記録は「端末なし・status が starting」で
//   読まれる（lib/dispatch.ts）ので、端末だけ埋めると起動が終わったことになり、--adopt / --restart が効かなくなる。
//   同じ書き込みで印を明示する（round 1 のレビュー F2）。worker_done を受領したら印を外す。
//   inventory を後から列挙するとユーザーの端末まで所有したように記録するので、確かな agent 端末だけを補う。
//   書けなくても待機は止めない
const recordTerminal = (entry: Entry, shown: Json | null): void => {
  const handle = workerTerminal(shown)
  if (handle === '') return
  const workers = asObject(read(entry.statusDir, 'workers.json'))
  const roles = asObject(workers?.roles)
  const role = asObject(roles?.[entry.role])
  if (workers === null || roles === null || role === null) return
  if (string(role.dispatch) !== entry.dispatch || string(role.terminal) !== '') return
  const next: JsonObject = { ...role, terminal: handle }
  const worktreeId = string(role.worktree_id)
  if (worktreeId !== '' && asArray(role.worktree_terminals) === null) next.worktree_terminals = [handle]
  if (startIncomplete(entry.statusDir, entry.role)) next.start_incomplete = true
  if (write(entry.statusDir, 'workers.json', { ...workers, roles: { ...roles, [entry.role]: next } })) {
    log(NAME, `recorded terminal ${handle} for ${entry.role} (dispatch ${entry.dispatch}) as Orca reports it`)
  } else log(NAME, `could not record terminal ${handle} for ${entry.role}; a stall report will show terminal=none`)
}
// ★ **start_unknown で待機を落とさない**（lib/orca.ts の unconfirmed）。Orca がターン開始を観測できなかっただけで、
//   生死のどちらの証拠でもない。以前はここで 4 を返し、動いている reviewer が依頼を待っているのに Step 3 が
//   起動直後に止まった（2026-09-24、web-platform）。**死んでいれば子が何も書かないので、停滞（exit 8）で
//   見つかる。**同じ dispatch で毎周言わない。起動が終わらなかった役なら、画面を見て選ぶ回復の 1 行も添える
const noteUnconfirmed = (state: State, entry: Entry): void => {
  if (state.unconfirmedSeen.has(entry.dispatch)) return
  state.unconfirmedSeen.add(entry.dispatch)
  log(
    NAME,
    `${entry.role} (dispatch ${entry.dispatch}) is 'start_unknown': Orca never saw its turn start, which proves neither that it runs nor that it died; this wait keeps waiting on it, and a dead one is reported as a stall`,
  )
  if (!startIncomplete(entry.statusDir, entry.role)) return
  if (machineOf(entry.statusDir, entry.role) !== null) {
    log(
      NAME,
      `its start did not complete; stop this role: node ${join(HERE, 'orca-stop.ts')} --status-dir ${entry.statusDir} --role ${entry.role}; then start the task again under another slug`,
    )
    return
  }
  log(
    NAME,
    `its start did not complete; to see its screen and adopt or restart it, run: node ${join(HERE, 'orca-recover.ts')} --status-dir ${entry.statusDir} --role ${entry.role}`,
  )
}
// ★ worker_done 送信後の Orca の終端 state を、receipt 到着前に停止と読まない。
// 移植元の理由（bin/orca-wait.sh）:
// ★ **報告済みで記録前の worker を停止と読み違えない**（実測 2026-09-19、2 回）。worker は
//   `worker_done` を送った直後に Orca 側で終端状態になるが、こちらがそれを drain して
//   receipt にするのは次の周回である。その隙間で 4 を返すと、**まだ働いている兄弟タスクごと
//   待機が落ちる。**そこで、自分で報告して終わる状態（succeeded / failed）に限り、receipt が
//   来るまで数周だけ待つ。**待つのは数周だけ** — 送れずに終わった worker は猶予を使い切った
//   ところで今までどおり 4 になり、recovery の入口を塞がない。
//
// ★ **settle した dispatch を health check にかけない**（実測: 決着済みの dispatch の
//   worker-show は state 'succeeded' を返す。許容集合の外である）。かけると、先に
//   終わった 1 件が、まだ働いている兄弟ごと wait を 4 で落とす。
//   receipt があるなら、その dispatch はもう待つ対象ではない
const healthy = (state: State): boolean => {
  // この周回で読めたマシンと、読めなかった・送れなかったマシン。同じマシンの 1 役でも失敗していれば切断は続いている
  const back = new Set<string>()
  const lost = new Set(state.cut)
  const lostMachine = (entry: Entry): boolean => {
    const environment = machineAway(state, entry.statusDir, entry.role)
    if (environment !== '') lost.add(environment)
    return environment !== ''
  }
  for (const entry of state.expected.entries) {
    if ((roleOutcome(entry.statusDir, entry.role) ?? '') !== '') continue
    if (stopState(entry.statusDir, entry.role) === 'stopping') {
      const stop = confirmStop(entry.statusDir, entry.role)
      if (stop === 'unreadable') {
        if (lostMachine(entry)) continue
        return false
      }
      back.add(machineOf(entry.statusDir, entry.role)?.environment ?? '')
      if (stop === 'open' && !state.noted.has(entry.dispatch)) {
        state.noted.add(entry.dispatch)
        log(
          NAME,
          `${entry.role} of ${basename(entry.statusDir)} is being stopped, but Orca does not say that its worker ended; run again: node ${join(HERE, 'orca-stop.ts')} --status-dir ${entry.statusDir} --role ${entry.role}`,
        )
      }
      continue
    }
    const shown = runOrca(['orchestration', 'worker-show', '--dispatch', entry.dispatch, '--json'])
    if (!receiptOk(shown) || asObject(get(shown.json, 'result')) === null) {
      if (lostMachine(entry)) continue
      log(NAME, shown.rc !== 0 ? `worker-show failed (rc=${shown.rc})` : 'worker-show receipt was not ok')
      return false
    }
    const machine = machineOf(entry.statusDir, entry.role)
    // ★ **切れている間の答えは手元の記録で、state は最後に聞いたまま。**その state では何も決めない
    if (machine !== null && recordOnly(shown.json)) {
      lost.add(markAway(state, machine))
      continue
    }
    back.add(machine?.environment ?? '')
    const status = workerState(shown.json)
    const kind = workerStateClass(status)
    // ★ 端末の補完と未確認の通知は、人を待っている worker にも行う（round 1 のレビュー F3）。agentWait で先に
    //   読み飛ばすと、入力待ちの start_unknown の worker の端末がいつまでも埋まらない
    if (kind === 'live' || kind === 'unconfirmed') {
      recordTerminal(entry, shown.json)
      if (kind === 'unconfirmed') noteUnconfirmed(state, entry)
    }
    const agentWait = get(shown.json, 'result', 'observation', 'agentWait')
    if (agentWait !== undefined && agentWait !== null && agentWait !== false && agentWait !== '') {
      markHuman(entry.statusDir)
      if (state.stuckClock.has(entry.statusDir)) state.stuckClock.set(entry.statusDir, nowSeconds())
      continue
    }
    if (kind === 'live' || kind === 'unconfirmed') {
      state.settleSeen.set(entry.dispatch, 0)
    } else if (kind === 'settled') {
      // 残した batch の中か、その後ろの未読か、取り置いたメールに worker_done が居るかもしれない。読めるようになってから数える
      if (state.stuck.size > 0 || holds(entry.statusDir)) continue
      const seen = (state.settleSeen.get(entry.dispatch) ?? 0) + 1
      state.settleSeen.set(entry.dispatch, seen)
      if (seen <= state.settleGrace) {
        log(
          NAME,
          `dispatch '${entry.dispatch}' reports '${status}' but its worker_done has not arrived yet (${seen}/${state.settleGrace})`,
        )
      } else {
        const lost = recoverLost(state, entry, shown.json)
        if (lost === 'waiting') continue
        if (lost !== 'recovered') {
          log(NAME, `the worker for dispatch '${entry.dispatch}' is '${status}'`)
          return false
        }
      }
    } else {
      log(NAME, `the worker for dispatch '${entry.dispatch}' is '${status}'`)
      return false
    }
  }
  for (const environment of back) if (!lost.has(environment)) state.away.delete(environment)
  return true
}
// ★ **worker_done だけを失った役を、Orca と親自身の記録から決着させる。**3.10.8 / 3.10.9 の待機は、Orca の
//   consuming check が既読にした batch を捨てていた（3.10.10 で直した）。そこで捨てられた worker_done はもう届かず、
//   待機は猶予のあと exit 4 を繰り返した（2026-11-03、sample-app の task-c: design と design_review）。
//   証拠が 3 つ揃ったときだけ受領として記録する: Orca が worker を succeeded・dispatch を completed と言う（Orca は
//   その worker_done を受理した）、親がその役の成果を受理している（completion.json が accepted か settled）、
//   そして受信箱にその worker_done が残っていない（残っていれば drain に任せて待つ）。failed や受理していない役は
//   今までどおり exit 4 で人に見せる — Orca の failed は起動の失敗でもなりうる
const recoverLost = (state: State, entry: Entry, shown: Json | null): 'recovered' | 'waiting' | 'no' => {
  if (workerState(shown) !== 'succeeded') return 'no'
  if (string(get(shown, 'result', 'dispatch', 'status')) !== 'completed') return 'no'
  const phase = string(get(read(entry.statusDir, `roles/${entry.role}/completion.json`), 'phase'))
  if (phase !== 'accepted' && phase !== 'settled') return 'no'
  const queued = queuedNormally(state, entry.task, entry.dispatch)
  if (queued === null) return 'no'
  if (queued) return 'waiting'
  if (settleEntry(entry, 'succeeded') !== 0) return 'no'
  log(
    NAME,
    `recorded ${entry.role} (dispatch ${entry.dispatch}) as succeeded: Orca completed it and its work was accepted, but its worker_done never reached this wait`,
  )
  return 'recovered'
}
const positive = (flag: string, value: string): number => {
  if (!/^[1-9][0-9]*$/.test(value)) die(NAME, `${flag} must be a positive integer`)
  return Number(value)
}
// 移植元の理由（bin/orca-wait.sh）:
// ★ **`waiter_exists` は「壊れた」ではなく「まだ空いていない」。**段を足すために待機を
//   止めて再起動すると、サーバ側の waiter がしばらく残って再起動が弾かれる（実測
//   2026-09-10: ここで親が降り、worker たちは誰も受理しない返事を待ち続けた）。
//   タイムアウトで解放されるので、待って試し直す。**他の失敗では粘らない。**
const main = (argv: string[]): number => {
  const statusDirs: string[] = []
  let partsOf: string | undefined
  let maxWaitsText = String(DEFAULT_MAX_WAITS)
  let timeoutText = String(DEFAULT_TIMEOUT_MS)
  let stallText = String(DEFAULT_STALL_MIN)
  let onStallText = 'ask'
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (
      flag === '--status-dir' ||
      flag === '--parts-of' ||
      flag === '--max-waits' ||
      flag === '--timeout-ms' ||
      flag === '--stall-after-min' ||
      flag === '--on-stall'
    ) {
      if (i + 1 >= argv.length) die(NAME, `${flag} requires a value`)
      const value = argv[++i] ?? ''
      if (flag === '--status-dir') statusDirs.push(value)
      if (flag === '--parts-of') partsOf = value
      if (flag === '--max-waits') maxWaitsText = value
      if (flag === '--timeout-ms') timeoutText = value
      if (flag === '--stall-after-min') stallText = value
      if (flag === '--on-stall') onStallText = value
    } else die(NAME, `unknown option: ${flag}`)
  }
  if (partsOf !== undefined && statusDirs.length) die(NAME, '--parts-of and --status-dir cannot be combined')
  if (partsOf === undefined && statusDirs.length === 0) die(NAME, '--status-dir is required')
  for (const dir of statusDirs) {
    const taskDir = partOf(dir)
    if (taskDir) die(NAME, `${dir} is a part; wait for all parts of its task with --parts-of ${taskDir}`)
  }
  const maxWaits = positive('--max-waits', maxWaitsText)
  const timeoutMs = positive('--timeout-ms', timeoutText)
  const stallMin = positive('--stall-after-min', stallText)
  if (onStallText !== 'ask' && onStallText !== 'report') die(NAME, `--on-stall must be ask or report: ${onStallText}`)
  const onStall = onStallText === 'report' ? 'report' : 'ask'
  let parts: State['parts'] = null
  let expected: Expected
  if (partsOf !== undefined) {
    const taskDir = resolve(partsOf)
    if (!partsOf || !isSplit(taskDir) || partOf(taskDir)) return die(NAME, `${taskDir} is not being built in parts`)
    const dirs = partDirs(taskDir)
    if (!dirs.some((dir) => dispatchedRoles(dir).length > 0)) return die(NAME, `no part of ${taskDir} has been started`)
    const owner = coordinatorHandle(taskDir)
    if ('error' in owner) return die(NAME, owner.error)
    const record = holdParts(taskDir, owner.handle)
    if (!record) {
      log(NAME, 'cannot hold the Run of the parts')
      return 4
    }
    expected = loadRoles(dirs, { run: record.run_id, parent: owner.handle })
    statusDirs.push(...dirs)
    parts = { taskDir, rows: [] }
  } else expected = loadRoles(statusDirs)
  const state: State = {
    statusDirs,
    parts,
    maxWaits,
    timeoutMs,
    onStall,
    stallSeconds: envCount('ORCA_STALL_AFTER_SECONDS', stallMin * 60),
    wakeInterval: envCount('ORCA_WAKE_INTERVAL_SECONDS', 1800),
    waiterRetry: envCount('ORCA_WAITER_RETRY_SECONDS', 20),
    waiterTries: envCount('ORCA_WAITER_RETRY_TRIES', 15),
    settleGrace: envCount('ORCA_WAIT_SETTLE_GRACE', 3),
    expected,
    settleSeen: new Map(),
    unconfirmedSeen: new Set(),
    awaitingSeen: new Map(),
    noted: new Set(),
    unknown: { type: '', task: '', dispatch: '', batch: '' },
    held: '',
    away: new Set(),
    cut: new Set(),
    stuck: new Set(),
    stuckClock: new Map(),
    handled: new Set(),
  }
  beat(state)
  let drained = takeBatch(state)
  if (drained !== 0 && drained !== 'stuck') return drained === 2 ? 4 : drained === 6 ? 6 : 1
  if (announceRounds(state)) return ROUND_EXIT
  let finished = drained === 0 ? finish(state) : null
  if (finished !== null) return finished
  let rounds = 0
  let waiterErrors = 0
  while (true) {
    beat(state)
    // ★ **待つ呼び出しは `--peek --wait`。**`--peek` の無い `--wait` も consuming で、返した batch を既読にする。
    //   応答はここで捨てるので、その batch は drain に届かなかった（2026-11-02、sample-app の merge_ready が返事なしに
    //   既読になった）。起こされるだけにして、受け取るのは drain の consuming check に任せる
    const began = Date.now()
    const waited = runOrca([
      'orchestration',
      'check',
      '--terminal',
      state.expected.parent,
      '--run',
      state.expected.run,
      '--peek',
      '--wait',
      '--timeout-ms',
      String(state.timeoutMs),
      '--json',
    ])
    if (!receiptOk(waited)) {
      if (string(get(waited.json, 'error', 'code')) === 'waiter_exists' && waiterErrors < state.waiterTries) {
        waiterErrors++
        log(
          NAME,
          `another waiter still holds this terminal; retrying in ${state.waiterRetry}s (${waiterErrors}/${state.waiterTries})`,
        )
        sleepSeconds(state.waiterRetry)
        continue
      }
      if (waited.rc === 0) log(NAME, 'check --wait receipt was not ok')
      else log(NAME, `check --wait failed (rc=${waited.rc})`)
      sayParentGone(state, waited)
      return 4
    }
    waiterErrors = 0
    // 残した batch の後ろに未読があると --wait はすぐ返る。1 周を窓の長さに保ち、--max-waits を数分で使い切らない
    if (drained === 'stuck') sleepSeconds((state.timeoutMs - (Date.now() - began)) / 1000)
    drained = takeBatch(state)
    if (drained !== 0 && drained !== 'stuck') return drained === 2 ? 4 : drained === 6 ? 6 : 1
    if (announceRounds(state)) return ROUND_EXIT
    finished = drained === 0 ? finish(state) : null
    if (finished !== null) return finished
    if (!healthy(state)) return 4
    rewakeStalled(state)
    if (!checkStall(state)) {
      log(
        NAME,
        `a task has made no progress for ${Math.floor(state.stallSeconds / 60)} minutes or more and nobody is waiting on a person;`,
      )
      log(NAME, 'ask the user whether to keep waiting or stop a role (orca-stop.ts), then run this wait again')
      return 8
    }
    rounds++
    if (rounds >= state.maxWaits) {
      log(NAME, `reached --max-waits (${state.maxWaits}); inspect and decide`)
      return 3
    }
  }
}

process.exitCode = main(process.argv.slice(2))
