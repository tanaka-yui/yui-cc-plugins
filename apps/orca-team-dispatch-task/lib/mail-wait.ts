// worker の受信箱で、件名が合うメッセージを 1 回の呼び出しの中で待ち切る（completion.ts await と await-mail.ts）。
//
// ★ **`--peek --wait` だけで待たない。**`--peek` は既読にしないので、前の round の verdict や前の nonce の返事が
//   未読のまま残る。Orca の `--wait` は未読が 1 通でもあればすぐ返すので、古い未読があるだけで待機が空振りし、
//   呼び直しても毎回すぐ返る（2026-12-08、unki-note の admin-referrals-2 の design が round 2 の verdict を待てず、
//   tool call を繰り返した。Claude Code は前景の sleep を禁じるので、指示文の「数秒置いて」も守れない）。
//   未読が無いときだけ `--wait` でブロックし、古い未読しか無いときは node の中で間を置いて `--peek` を読み直す。
// ★ **--peek のみ。`--ack` を絶対に付けない** — cursor を進めるのは親である (O22/O23)
// ★ 合うかどうかは、配送された batch ではなく `--peek` の一覧で見る。batch は一覧より小さいことがある
//   （orca-wait.ts の deliveredNormally と同じ理由）
import { asArray, asString, get, type Json } from './json.ts'
import { receiptOk, runOrca } from './orca.ts'
import { envCount, sleepSeconds } from './sys.ts'

export type MailWaitResult =
  | { kind: 'matched'; subject: string; body: string }
  | { kind: 'timeout' }
  | { kind: 'error'; rc: number }

// ★ 件名が wanted で始まり、続く文字が数字でないこと。`round 1` が `round 10` に合ってはならない
export const subjectMatches = (subject: string, wanted: string): boolean =>
  subject.startsWith(wanted) && !/^\d/.test(subject.slice(wanted.length))

const findMatch = (messages: Json[], wanted: string[]): Json | undefined =>
  messages.find((message) => {
    const subject = asString(get(message, 'subject')) ?? ''
    return wanted.some((w) => subjectMatches(subject, w))
  })

const matched = (message: Json): MailWaitResult => ({
  kind: 'matched',
  subject: asString(get(message, 'subject')) ?? '',
  body: asString(get(message, 'body')) ?? '',
})

const sleepMs = (ms: number): void => sleepSeconds(ms / 1000)

export const waitForSubject = (terminal: string, wanted: string[]): MailWaitResult => {
  // ★ 1 回の呼び出しは 10 分（agent の shell の上限）。尽きたら timeout を返し、呼び直しで続けさせる
  const windowMs = envCount('ORCA_AWAIT_WINDOW_MS', 600000)
  const pollMs = envCount('ORCA_MAIL_POLL_MS', 5000)
  const waiterRetryMs = envCount('ORCA_WAITER_RETRY_SECONDS', 20) * 1000
  const deadline = Date.now() + windowMs
  const check = (extra: string[]) =>
    runOrca(['orchestration', 'check', '--terminal', terminal, '--peek', ...extra, '--json'])
  while (true) {
    const peeked = check([])
    if (!receiptOk(peeked)) return { kind: 'error', rc: peeked.rc }
    const unread = asArray(get(peeked.json, 'result', 'messages')) ?? []
    const found = findMatch(unread, wanted)
    if (found !== undefined) return matched(found)
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { kind: 'timeout' }
    if (unread.length > 0) {
      // 古い未読しか無い。`--wait` はすぐ返るので、間を置いて読み直す
      sleepMs(Math.min(pollMs, remaining))
      continue
    }
    const waited = check(['--wait', '--timeout-ms', String(remaining)])
    if (!receiptOk(waited)) {
      // ★ **`waiter_exists` は「壊れた」ではなく「まだ空いていない」。**間を置いて窓の中で続ける
      if (asString(get(waited.json, 'error', 'code')) === 'waiter_exists') {
        sleepMs(Math.min(waiterRetryMs, Math.max(0, deadline - Date.now())))
        continue
      }
      return { kind: 'error', rc: waited.rc }
    }
    const delivered = asArray(get(waited.json, 'result', 'messages')) ?? []
    const hit = findMatch(delivered, wanted)
    if (hit !== undefined) return matched(hit)
    // ★ 空で返ったのは窓が尽きたということ。届いたのが合わないメッセージなら、次の周の --peek で見直す
    if (delivered.length === 0) return { kind: 'timeout' }
  }
}
