// ある役の成果がレビューを経たかを 1 語で言う（旧版 review-state の移植）。
// Usage: node review-state.ts --status-dir <d> --role <r>
// 出力: reviewed / unreviewed / none（レビューを求めていない）。改行は付けない
// Exit: 0 = 判定した / 2 = 使用法エラー
//
// ★ **判定を 1 箇所に置く。**orca-wait.ts は受理時の警告と最終行に、orca-merge.ts は取り込みの gate に、
//   **同じ問い**を使う。2 箇所に書くと必ず片方だけ直されてドリフトする。
//
// ★ **「findings が在る」は「レビューされた」ではない。**依頼側が先に決着していれば verdict は受け取られない
//   （実測 2026-09-12: 3 Run 中 2 Run で未配送）。配送された記録（sent.json）まで揃って初めて reviewed である。
import { die } from '../lib/cli.ts'
import { readJson } from '../lib/fs.ts'
import { asArray, asString, get } from '../lib/json.ts'
import { subjectMatches } from '../lib/mail-wait.ts'
import { isSplit, partOf } from '../lib/parts.ts'
import { run } from '../lib/sys.ts'
import { weightOf } from '../lib/weight.ts'

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const NAME = 'review-state'
const PREFIX: { [role: string]: string } = { design: 'plan', exec: 'code' }

const verdictIn = (file: string): boolean => {
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .some((line) => line.startsWith('VERDICT: '))
  } catch {
    return false
  }
}
const hasVerdict = (reviewDir: string, prefix: string): boolean => {
  let names: string[] = []
  try {
    names = readdirSync(reviewDir)
  } catch {
    return false
  }
  const pattern = new RegExp(`^${prefix}-round-.*-findings\\.md$`)
  return names.some((name) => pattern.test(name) && verdictIn(join(reviewDir, name)))
}

const main = (argv: string[]): number => {
  let statusDir = ''
  let role = ''
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index] ?? ''
    const value = argv[index + 1]
    if (flag !== '--status-dir' && flag !== '--role') return die(NAME, `unknown option: ${flag}`)
    if (value === undefined) return die(NAME, `${flag} requires a value`)
    if (flag === '--status-dir') statusDir = value
    else role = value
  }
  if (statusDir === '' || role === '') return die(NAME, '--status-dir and --role are required')
  const answer = (word: string): number => {
    process.stdout.write(word)
    return 0
  }
  // レビューされうるのは成果を作る役だけである。reviewer 自身は対象ではない
  const prefix = PREFIX[role]
  if (prefix === undefined) return answer('none')
  // その役の reviewer が起きていなければ、そもそもレビューを求めていない
  const workers = readJson(join(statusDir, 'workers.json'))
  const reviewer = asString(get(workers, 'roles', `${role}_review`, 'dispatch')) ?? ''
  if (reviewer === '') return answer('none')
  const sent = asArray(readJson(join(statusDir, 'sent.json'))) ?? []
  const divides = weightOf(statusDir) === 'divide'
  if (divides || isSplit(statusDir) || partOf(statusDir)) {
    const terminal = asString(get(workers, 'roles', role, 'terminal'))
    if (!terminal) return answer('unreviewed')
    const pattern = new RegExp(`^review-${prefix}: round (\\d+)`)
    let round = 0
    let lastRequest = ''
    for (const entry of sent) {
      if (get(entry, 'to') !== `${role}_review` || get(entry, 'from') !== terminal) continue
      const subject = asString(get(entry, 'subject')) ?? ''
      const match = pattern.exec(subject)
      if (match && Number(match[1]) >= round) {
        round = Number(match[1])
        lastRequest = subject
      }
    }
    if (!round || !verdictIn(join(statusDir, 'review', `${prefix}-round-${round}-findings.md`)))
      return answer('unreviewed')
    if (divides) {
      const repo = asString(get(readJson(join(statusDir, 'run.json')), 'repo_root'))
      const branch = asString(get(workers, 'roles', role, 'branch'))
      if (!repo || !branch) return answer('unreviewed')
      const head = run('git', ['-C', repo, 'rev-parse', '--verify', `refs/heads/${branch}`])
      const commit = head.stdout.trim()
      if (head.rc !== 0 || !commit || lastRequest !== `review-plan: round ${round} merged whole ${commit}`)
        return answer('unreviewed')
    }
    const delivered = sent.some(
      (entry) =>
        get(entry, 'to') === role &&
        subjectMatches(asString(get(entry, 'subject')) ?? '', `review-verdict: round ${round}`),
    )
    return answer(delivered ? 'reviewed' : 'unreviewed')
  }
  if (!hasVerdict(join(statusDir, 'review'), prefix)) return answer('unreviewed')
  // ★ **ここが「findings が在る」と「届いた」を分ける。**記録が無ければ未配送として扱う —
  //   取り違えるなら、通してしまうより止めるほうへ倒す（gate は override を持っている）
  const delivered = sent.some(
    (entry) =>
      (asString(get(entry, 'to')) ?? '') === role &&
      (asString(get(entry, 'subject')) ?? '').startsWith('review-verdict:'),
  )
  return answer(delivered ? 'reviewed' : 'unreviewed')
}

process.exitCode = main(process.argv.slice(2))
