// 重さ light の「続けて頼む」進め方（workers.json の light_mode が rounds）の記録と、担当への指示文。
//
// ★ **1 回分の報告は worker_done ではない。**worker_done を送った dispatch へ続きを送ると Orca が followUp の dispatch を
//   起こし、待機はそれを読み流す。だから担当は同じターンの中で次の依頼を待ち、dispatch は最後の 1 回まで active のまま続く
// ★ 報告と返事は担当が作る nonce で対にする。`--peek` は前のメールも返すので、番号だけでは古い依頼を読み直す
import { readJson, writeAtomic } from './fs.ts'
import { asArray, asString, get, type Json } from './json.ts'
import { stopState } from './parts.ts'

import { join } from 'node:path'

export const ROUND_READY = 'round-ready'
export const NEXT_REQUEST = 'next-request'
export const FINISH_REQUEST = 'finish-request'
export const ROUND_REMEDIATION = 'round-remediation'
// 本文はメールの 1 通として担当へ渡る。Orca CLI の引数の上限（lib/mail-spec.ts の 120000）に合わせる
export const REQUEST_MAX_BYTES = 120_000

export const LIGHT_MODES = ['once', 'rounds'] as const
export type LightMode = (typeof LIGHT_MODES)[number]

export type RoundAnswer = typeof NEXT_REQUEST | typeof FINISH_REQUEST
// reported: 報告が来て親の返事を待つ / sending: 返事を送る前に書く（届いたか分からない）/ requested, finishing: 届いた
export type RoundState = 'reported' | 'sending' | 'requested' | 'finishing'
export type Round = {
  round: number
  nonce: string
  dispatch: string
  branch: string
  head: string
  state: RoundState
  // 待機がこの報告を親へ伝えたか
  announced: boolean
  // 処理し終えた報告の nonce。batch を読み直しても二重に扱わない
  seen: string[]
  answer: RoundAnswer | ''
}

// light の担当は design の 1 人だけ
export const ROUND_ROLE = 'design'
const roundFile = (statusDir: string): string => join(statusDir, 'roles', ROUND_ROLE, 'round.json')
export const usesRounds = (workers: Json | null): boolean => get(workers, 'light_mode') === 'rounds'

const isState = (value: string): value is RoundState =>
  value === 'reported' || value === 'sending' || value === 'requested' || value === 'finishing'
export const readRound = (statusDir: string): Round | null => {
  const saved = readJson(roundFile(statusDir))
  const text = (key: string): string => asString(get(saved, key)) ?? ''
  const round = get(saved, 'round')
  const state = text('state')
  const answer = text('answer')
  if (typeof round !== 'number' || !isState(state)) return null
  return {
    round,
    nonce: text('nonce'),
    dispatch: text('dispatch'),
    branch: text('branch'),
    head: text('head'),
    state,
    announced: get(saved, 'announced') === true,
    seen: (asArray(get(saved, 'seen')) ?? []).flatMap((nonce) => (typeof nonce === 'string' ? [nonce] : [])),
    answer: answer === NEXT_REQUEST || answer === FINISH_REQUEST ? answer : '',
  }
}
export const writeRound = (statusDir: string, round: Round): boolean =>
  writeAtomic(roundFile(statusDir), `${JSON.stringify(round)}\n`)

// 今の dispatch の報告だけを返す。置き換えた担当（orca-recover.ts）の報告に返事をしても、読む者が居ない
export const currentRound = (statusDir: string): Round | null => {
  const workers = readJson(join(statusDir, 'workers.json'))
  const round = usesRounds(workers) ? readRound(statusDir) : null
  return round !== null && round.dispatch === asString(get(workers, 'roles', ROUND_ROLE, 'dispatch')) ? round : null
}
export const awaitsRequest = (statusDir: string): boolean => currentRound(statusDir)?.state === 'reported'
// 担当がまだ依頼を受ける（働いているか、次を待っている）か。worker_done が届くか、ユーザーが止めるまで続く
export const takesRequests = (statusDir: string): boolean => {
  const workers = readJson(join(statusDir, 'workers.json'))
  const field = (key: string): string => asString(get(workers, 'roles', ROUND_ROLE, key)) ?? ''
  if (!usesRounds(workers) || field('dispatch') === '' || stopState(statusDir, ROUND_ROLE) !== '') return false
  const receipt = `worker_done|${field('task')}|${field('dispatch')}|`
  return !(asArray(readJson(join(statusDir, 'received.json'))) ?? []).some(
    (entry) => typeof entry === 'string' && entry.startsWith(receipt),
  )
}
// 親が終わりを伝えたか。伝える前の完了の申告は受理しない
export const finishAsked = (statusDir: string): boolean => {
  const round = currentRound(statusDir)
  return round?.state === 'finishing' || (round?.state === 'sending' && round.answer === FINISH_REQUEST)
}

// 重さ light の担当すべてに載せる
export const LIGHT_RULES = `WORKING RULES
- You may use subagents for any part of this work. **Use this repository's own subagents first.** Before you
  start, look in .claude/agents/ and .codex/agents/, and read what CLAUDE.md, AGENTS.md and .claude/rules/ say
  about subagents. Give the writing and the review to the ones whose description fits the files you change,
  and follow the repository's rules for them. If your session cannot start one by name, have a general
  subagent read its file and follow it. When none fits, use a general subagent or do the work yourself.
- Before you report, have one subagent that did not write the change review it once, and fix what it finds.
  Use the repository's review subagent when it has one that fits.
  If your session has no subagents, review the diff yourself and say so in result.md.
- Do not run several heavy checks (full test suites, type checks, builds) at the same time.
`

export type RoundCommands = {
  // 報告を送る 1 コマンドと、送る前に要る準備
  prepare: string
  send: string
  wait: string
  completion: string
}
export const roundRules = (commands: RoundCommands): string => `ROUNDS: THIS TASK IS A SERIES OF REQUESTS
A person looks at each result and then asks for the next change. The request in this task is only the
first one. **When you finish a request, do not offer completion and do not send worker_done.** Report the
round and wait for the next request, in this same turn, worktree, branch and conversation:

R1. Commit the work on this branch.${commands.prepare}
R2. Add a section "Round <n>" to result.md, newest last: what you did, every check you ran and its
    result, and anything the person should look at or decide. If you could not do what was asked, say
    why there and report the round anyway. Do not stop to ask: the answer comes as the next request.
R3. Generate a nonce for this report with openssl rand -hex 8 and write it out literally below.
    Use a new nonce for every report.
${commands.send}
R4. Wait for the answer. **Do not end your turn to wait.** This wait has no time limit.
${commands.wait}
    - ${NEXT_REQUEST}: <nonce> -> its body is the next request, in full. Carry it out here, then go to R1.
    - ${ROUND_REMEDIATION}: <nonce> -> your report could not be used; the body says why. Fix it and go to R1.
    - ${FINISH_REQUEST}: <nonce> -> no more requests. ${commands.completion}
    Act only on answers to your latest nonce, with one exception: if the person typed a request in this
    terminal and you reported it under a new nonce, a ${NEXT_REQUEST} for the earlier nonce that you have
    not carried out yet is still a request. Requests typed in this terminal are carried out the same way.
`
