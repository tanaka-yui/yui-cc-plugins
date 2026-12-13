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
import { allMail, mailSequence } from './inbox.ts'
import { asArray, asString, get, type Json } from './json.ts'
import { receiptOk, runOrca } from './orca.ts'
import { envCount, sleepSeconds } from './sys.ts'

export type MailScope = {
  boxes?: string[]
  skip?: string[]
  prefer?: string
  orLater?: boolean
}

export type MailWaitResult =
  | { kind: 'matched'; id: string; subject: string; body: string }
  | { kind: 'timeout' }
  | { kind: 'error'; rc: number }

// ★ 件名が wanted で始まり、続く文字が数字でないこと。`round 1` が `round 10` に合ってはならない
export const subjectMatches = (subject: string, wanted: string): boolean =>
  subject.startsWith(wanted) && !/^\d/.test(subject.slice(wanted.length))

export const findMatch = (messages: Json[], wanted: string[], scope: MailScope = {}): Json | undefined => {
  const skip = new Set(scope.skip)
  const available = messages.filter((message) => !skip.has(asString(get(message, 'id')) ?? ''))
  const subjectOf = (message: Json): string => asString(get(message, 'subject')) ?? ''
  const preferred = scope.prefer
  if (preferred !== undefined) {
    const found = available.find((message) => subjectMatches(subjectOf(message), preferred))
    if (found !== undefined) return found
  }
  if (!scope.orLater) return available.find((message) => wanted.some((w) => subjectMatches(subjectOf(message), w)))

  // 番号が付く件名だけ、最後に届くべき番号へ進める。中止などは到着順を保つ。
  const candidates = new Set<Json>()
  for (const pattern of wanted) {
    const match = /^(.*?)(\d+)$/.exec(pattern)
    if (!match) {
      for (const message of available) if (subjectMatches(subjectOf(message), pattern)) candidates.add(message)
      continue
    }
    const prefix = match[1] ?? ''
    let highest = Number(match[2]) - 1
    let found: Json | undefined
    for (const message of available) {
      const subject = subjectOf(message)
      if (!subject.startsWith(prefix)) continue
      const round = /^\d+/.exec(subject.slice(prefix.length))
      if (!round || Number(round[0]) <= highest) continue
      highest = Number(round[0])
      found = message
    }
    if (found !== undefined) candidates.add(found)
  }
  return available.find((message) => candidates.has(message))
}

const matched = (message: Json): MailWaitResult => ({
  kind: 'matched',
  id: asString(get(message, 'id')) ?? '',
  subject: asString(get(message, 'subject')) ?? '',
  body: asString(get(message, 'body')) ?? '',
})

const sleepMs = (ms: number): void => sleepSeconds(ms / 1000)

export const waitForSubject = (terminal: string, wanted: string[], scope: MailScope = {}): MailWaitResult => {
  // ★ 1 回の呼び出しは 10 分（agent の shell の上限）。尽きたら timeout を返し、呼び直しで続けさせる
  const windowMs = envCount('ORCA_AWAIT_WINDOW_MS', 600000)
  const pollMs = envCount('ORCA_MAIL_POLL_MS', 5000)
  const waiterRetryMs = envCount('ORCA_WAITER_RETRY_SECONDS', 20) * 1000
  const deadline = Date.now() + windowMs
  const check = (extra: string[]) =>
    runOrca(['orchestration', 'check', '--terminal', terminal, '--peek', ...extra, '--json'])
  const boxes = scope.boxes ?? []
  const history = (): Json[] | null => {
    const rows: Json[] = []
    for (const box of boxes) {
      const result = allMail(['--terminal', box])
      if (result === null) return null
      rows.push(...result)
    }
    return rows.sort((a, b) => mailSequence(a) - mailSequence(b))
  }
  const match = (rows: Json[], unread: Json[]): Json | undefined => {
    const ids = new Set(rows.map((message) => get(message, 'id')))
    return findMatch([...rows, ...unread.filter((message) => !ids.has(get(message, 'id')))], wanted, scope)
  }
  while (true) {
    const rows = history()
    if (rows === null) return { kind: 'error', rc: 1 }
    const peeked = check([])
    if (!receiptOk(peeked)) return { kind: 'error', rc: peeked.rc }
    const unread = asArray(get(peeked.json, 'result', 'messages')) ?? []
    const found = match(rows, unread)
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
    const after = boxes.length > 0 ? history() : []
    if (after === null) return { kind: 'error', rc: 1 }
    const hit = match(after, delivered)
    if (hit !== undefined) return matched(hit)
    // ★ 空で返ったのは窓が尽きたということ。届いたのが合わないメッセージなら、次の周の --peek で見直す
    if (delivered.length === 0) return { kind: 'timeout' }
  }
}
