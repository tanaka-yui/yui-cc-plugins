// worker が受信箱で、件名の合うメッセージを待つ口（レビューの依頼と verdict）。
//
// Usage: node await-mail.ts --terminal <handle> --subject <text> [--subject <text> ...]
// Out:   合えば 1 行目に件名、2 行目から本文。10 分の窓が尽きれば `waiting` の 1 行
// Exit:  0 / 1 = 受信箱が読めない / 2 = 使用法エラー
//
// ★ **`orchestration check --peek --wait` を worker に直接打たせない。**前の round のメッセージが未読で残ると
//   `--wait` がすぐ返り、Claude Code の worker は前景の sleep を禁じられているので間を置けず空回りした
//   （2026-12-08、unki-note の admin-referrals-2）。待ち方は lib/mail-wait.ts が受け持つ
// ★ 件名は「その文字で始まる」で合わせる。続く文字が数字なら合わない（`round 1` は `round 10` に合わない）
import { die, log } from '../../../lib/cli.ts'
import { waitForSubject } from '../../../lib/mail-wait.ts'
import { coordinatorMail } from '../../../lib/parts.ts'

const NAME = 'await-mail'

const main = (argv: string[]): number => {
  let terminal = ''
  let partsOf = ''
  let orLater = false
  const subjects: string[] = []
  for (let index = 0; index < argv.length; ) {
    const argument = argv[index] ?? ''
    if (argument === '--or-later') {
      orLater = true
      index += 1
      continue
    }
    const value = argv[index + 1]
    if (!['--terminal', '--subject', '--parts-of'].includes(argument)) return die(NAME, `unknown argument: ${argument}`)
    if (value === undefined || value === '') return die(NAME, `${argument} requires a value`)
    if (argument === '--terminal') terminal = value
    else if (argument === '--parts-of') partsOf = value
    else subjects.push(value)
    index += 2
  }
  // ★ selector を省いて Orca に推測させない。別の端末のメールボックスを読むより、読めないほうがよい
  if (terminal === '') return die(NAME, '--terminal <your terminal handle> is required')
  if (subjects.length === 0) return die(NAME, 'at least one --subject is required')
  const result = waitForSubject(terminal, subjects, { boxes: partsOf ? coordinatorMail(partsOf) : [], orLater })
  if (result.kind === 'error') {
    log(NAME, `could not read the mailbox (rc=${result.rc})`)
    return 1
  }
  if (result.kind === 'timeout') {
    process.stdout.write('waiting\n')
    return 0
  }
  process.stdout.write(`${result.subject}\n${result.body}\n`)
  return 0
}

process.exitCode = main(process.argv.slice(2))
