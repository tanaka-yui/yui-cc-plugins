// 続けて頼む light（light_mode=rounds）の担当へ、次の依頼か「これで終わり」を送る。
// Usage: node orca-round.ts next --status-dir <d> --request-file <f>
//        node orca-round.ts finish --status-dir <d>
// Exit: 0 = 担当のメールボックスに届いた / 1 = 送らなかった・確かめられない / 2 = 使用法
//
// ★ **終わった dispatch へは送らない。**Orca が followUp の worker を起こし、待機はそれを読み流す。終わったか読めないとき、
//   マシンが切れていて手元の記録しか無いときも送らない
// ★ **送る前に sending を書く。**送信の結果が分からないまま打ち直すと、同じ依頼を 2 回させる。打ち直しは、担当の
//   メールボックスにその nonce の返事が無いと読めたときだけ送る
import { die, log } from '../lib/cli.ts'
import { readJson, writeAtomic } from '../lib/fs.ts'
import { asArray, asString, get } from '../lib/json.ts'
import { failureDetail, receiptOk, recordOnly, runOrca, workerEnded } from '../lib/orca.ts'
import { stopState } from '../lib/parts.ts'
import {
  currentRound,
  FINISH_REQUEST,
  NEXT_REQUEST,
  REQUEST_MAX_BYTES,
  ROUND_ROLE,
  type Round,
  type RoundAnswer,
  readRound,
  usesRounds,
  writeRound,
} from '../lib/round.ts'
import { nowSeconds, runNode } from '../lib/sys.ts'

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const NAME = 'orca-round'
const HERE = dirname(fileURLToPath(import.meta.url))
const INBOX_LIMIT = 100

// その nonce への返事が、担当のメールボックスに届いているか。読めなければ null
const delivered = (dispatch: string, environment: string, nonce: string): RoundAnswer | '' | null => {
  const inbox = runOrca([
    'orchestration',
    'inbox',
    ...(environment ? ['--environment', environment] : []),
    '--terminal',
    `dispatch:${dispatch}`,
    '--limit',
    String(INBOX_LIMIT),
    '--json',
  ])
  const messages = receiptOk(inbox) ? asArray(get(inbox.json, 'result', 'messages')) : null
  if (messages === null) return null
  const found = ([NEXT_REQUEST, FINISH_REQUEST] as const).find((kind) =>
    messages.some((message) => get(message, 'subject') === `${kind}: ${nonce}`),
  )
  return found ?? (messages.length >= INBOX_LIMIT ? null : '')
}

const main = (argv: string[]): number => {
  const [command, ...rest] = argv
  if (command !== 'next' && command !== 'finish') return die(NAME, 'the first argument must be next or finish')
  let statusDir = ''
  let requestFile = ''
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index] ?? ''
    const value = rest[index + 1]
    if (flag !== '--status-dir' && !(flag === '--request-file' && command === 'next'))
      return die(NAME, `unknown option for ${command}: ${flag}`)
    if (value === undefined || value === '') return die(NAME, `${flag} requires a value`)
    if (flag === '--status-dir') statusDir = resolve(value)
    else requestFile = value
  }
  if (statusDir === '') return die(NAME, '--status-dir is required')
  let body = 'no more requests; finish as your task instructions say'
  if (command === 'next') {
    if (requestFile === '') return die(NAME, '--request-file is required')
    try {
      body = readFileSync(requestFile, 'utf8')
    } catch {
      return die(NAME, `--request-file is not readable: ${requestFile}`)
    }
    if (body.trim() === '') return die(NAME, `--request-file must not be empty: ${requestFile}`)
    if (Buffer.byteLength(body, 'utf8') > REQUEST_MAX_BYTES)
      return die(NAME, `--request-file is larger than ${REQUEST_MAX_BYTES} bytes: ${requestFile}`)
  }
  const answer: RoundAnswer = command === 'next' ? NEXT_REQUEST : FINISH_REQUEST
  const refuse = (reason: string): number => {
    log(NAME, `${reason}; nothing was sent`)
    return 1
  }

  const workersFile = join(statusDir, 'workers.json')
  const workers = readJson(workersFile)
  if (workers === null) return refuse(`cannot read ${workersFile}`)
  if (!usesRounds(workers)) return refuse('this task was not started with --light-mode rounds')
  const dispatch = asString(get(workers, 'roles', ROUND_ROLE, 'dispatch')) ?? ''
  const environment = asString(get(workers, 'roles', ROUND_ROLE, 'environment')) ?? ''
  const parent = asString(get(readJson(join(statusDir, 'run.json')), 'parent_handle')) ?? ''
  if (dispatch === '' || parent === '') return refuse(`the dispatch identity in ${statusDir} is incomplete`)
  if (stopState(statusDir, ROUND_ROLE) !== '') return refuse('the worker was stopped')
  const round = currentRound(statusDir)
  if (round === null)
    return refuse('the running worker has not reported a round yet; wait for its report with orca-wait.ts')
  if (round.state === 'requested')
    return refuse(`the worker is already on the request after round ${round.round}; wait for its report`)
  if (round.state === 'finishing') {
    log(NAME, `the worker was already told to finish after round ${round.round}; wait for it with orca-wait.ts`)
    return command === 'finish' ? 0 : 1
  }

  // 停滞の時計は人が動いた時刻から数え直す（lib/awaiting.ts は human.json を含めず、待機が別に数える）。送れたか分からない
  // 間も、長く待った担当がすぐ停滞と言われないように、送る前に書く
  writeAtomic(join(statusDir, 'human.json'), `${JSON.stringify({ last_human_at: nowSeconds() })}\n`)
  const settle = (sent: RoundAnswer): boolean => {
    // 送ってから書くまでの間に、待機が次の報告を記録していれば、それを古い記録で上書きしない
    if (readRound(statusDir)?.nonce !== round.nonce) {
      log(NAME, 'a newer report arrived meanwhile; read it with orca-wait.ts before asking for more')
      return true
    }
    const next: Round = {
      ...(readRound(statusDir) ?? round),
      state: sent === NEXT_REQUEST ? 'requested' : 'finishing',
      answer: sent,
    }
    return writeRound(statusDir, next)
  }
  if (round.state === 'sending') {
    const found = delivered(dispatch, environment, round.nonce)
    if (found === null)
      return refuse(
        'an earlier send could not be confirmed and the mailbox of the worker cannot be read in full; try again later',
      )
    if (found !== '') {
      if (!settle(found)) return refuse(`the earlier ${found} was delivered, but it could not be recorded`)
      log(NAME, `the earlier ${found} for round ${round.round} was delivered; it was not sent again`)
      // 届いていたのが前と同じ文面とは限らない。別の依頼を送ったつもりにさせない
      if (found === answer && command === 'finish') return 0
      log(NAME, 'what this command was given was not sent; check what the worker received before asking for more')
      return 1
    }
  }
  const shown = runOrca(['orchestration', 'worker-show', '--dispatch', dispatch, '--json'])
  if (!receiptOk(shown)) return refuse(`cannot read the worker of dispatch ${dispatch} (${failureDetail(shown)})`)
  if (recordOnly(shown.json))
    return refuse('the machine of the worker is not reachable; run this again when it is back')
  if (workerEnded(shown.json)) return refuse(`dispatch ${dispatch} has already ended; start a new task instead`)

  // worker-show の間に待機が新しい報告を記録していれば、古い記録で消さない
  const latest = readRound(statusDir)
  if (latest === null || latest.nonce !== round.nonce || latest.state !== round.state)
    return refuse('a newer report arrived meanwhile; read it with orca-wait.ts first')
  if (!writeRound(statusDir, { ...latest, state: 'sending', answer })) return refuse('could not record the send')
  const sent = runOrca([
    'orchestration',
    'send',
    '--to',
    `dispatch:${dispatch}`,
    '--type',
    'status',
    '--subject',
    `${answer}: ${round.nonce}`,
    '--body',
    body,
    '--from',
    parent,
    '--json',
  ])
  // 遠くの dispatch への send は message を持たず、relay.messageId を返す（orca-wait.ts の sendMail と同じ）
  const messageId =
    asString(get(sent.json, 'result', 'message', 'id')) || asString(get(sent.json, 'result', 'relay', 'messageId'))
  if (!receiptOk(sent) || !messageId) {
    log(
      NAME,
      `the send could not be confirmed (${failureDetail(sent)}); run the same command again: it checks the mailbox of the worker first`,
    )
    return 1
  }
  if (!settle(answer)) {
    log(NAME, `${answer} was delivered, but it could not be recorded; run the same command again to record it`)
    return 1
  }
  // 配送は起床ではない。起こせなくても配送の成否は変えない（orca-send.ts と同じ）
  if (runNode(join(HERE, 'orca-wake.ts'), ['--workers', workersFile, '--role', ROUND_ROLE]).rc !== 0)
    log(
      NAME,
      'delivered, but the terminal of the worker could not be woken; a worker that waits as told reads it anyway',
    )
  process.stdout.write(`${answer} round=${round.round} message=${messageId}\n`)
  return 0
}

process.exitCode = main(process.argv.slice(2))
