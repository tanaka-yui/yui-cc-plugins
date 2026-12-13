// 計画が分かれたタスクで、人が選んだ作り方を記録する。
import { die, log, parseFlags } from '../../../lib/cli.ts'
import { readJson, writeAtomic } from '../../../lib/fs.ts'
import { asObject, asString, get } from '../../../lib/json.ts'
import { PARTS_FILE, partDirs, SPLIT_FILE, splitOf, taskDivides } from '../../../lib/parts.ts'
import { nowSeconds } from '../../../lib/sys.ts'
import { asksSplit, buildStarted, weightOf } from '../../../lib/weight.ts'

import { existsSync } from 'node:fs'
import { join } from 'node:path'

const NAME = 'record-split'
const refuse = (message: string): number => {
  log(NAME, message)
  return 1
}

const main = (args: string[]): number => {
  const { values } = parseFlags(NAME, {
    args,
    options: { 'status-dir': { type: 'string' }, split: { type: 'string' } },
  })
  const dir = values['status-dir']
  const answer = values.split
  if (!dir || (answer !== 'on' && answer !== 'off')) return die(NAME, 'usage: --status-dir <dir> --split on|off')

  const workers = asObject(readJson(join(dir, 'workers.json')))
  if (!workers) return refuse(`cannot read the dispatch state in ${dir}`)
  const weight = weightOf(dir)
  if (!asksSplit(weight)) return refuse(`this task does not ask whether to split (weight: ${weight || 'none'})`)
  if (answer === 'on' && !taskDivides(dir))
    return refuse(`${join(dir, 'plan.md')} has no ## Parts section outside a code block; write it first`)

  const previous = splitOf(dir)
  if (previous !== answer) {
    if (existsSync(join(dir, PARTS_FILE)) || partDirs(dir).length > 0)
      return refuse('its parts have already been started, so the answer is kept')
    if (buildStarted(dir) && (previous || asString(get(workers, 'roles', 'exec', 'dispatch'))))
      return refuse('the stage that builds it has already been started, so the answer is kept')
    const file = join(dir, SPLIT_FILE)
    if (!writeAtomic(file, `${JSON.stringify({ split: answer, at: nowSeconds() })}\n`))
      return refuse(`cannot write ${file}`)
  }
  process.stdout.write(`split=${answer}\n`)
  return 0
}

process.exitCode = main(process.argv.slice(2))
