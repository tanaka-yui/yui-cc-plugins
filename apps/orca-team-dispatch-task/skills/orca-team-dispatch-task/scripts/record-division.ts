// 孫タスクの一覧に対するユーザーの OK と、計画外のやり直し・修正を記録する。
import { die, log, parseFlags } from '../../../lib/cli.ts'
import { readJson, writeAtomic } from '../../../lib/fs.ts'
import { asObject, get } from '../../../lib/json.ts'
import {
  APPROVAL_FILE,
  approval,
  DIVISION_FILE,
  MAX_RUNNING_PARTS,
  partConfig,
  partOf,
  validSlug,
} from '../../../lib/parts.ts'
import { nowSeconds } from '../../../lib/sys.ts'

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const NAME = 'record-division'
const refuse = (message: string): number => {
  log(NAME, message)
  return 1
}

const main = (args: string[]): number => {
  const { values } = parseFlags(NAME, {
    args,
    options: {
      'status-dir': { type: 'string' },
      parts: { type: 'string' },
      'at-once': { type: 'string' },
      add: { type: 'string' },
      why: { type: 'string' },
    },
  })
  const dir = values['status-dir']
  const { parts, add, why } = values
  const requestedLimit = values['at-once']
  if (!dir || !statSync(dir, { throwIfNoEntry: false })?.isDirectory())
    return die(NAME, '--status-dir must be a directory')
  if (
    (parts === undefined) === (add === undefined) ||
    (add !== undefined ? !why?.trim() || requestedLimit !== undefined : why !== undefined)
  )
    return die(NAME, 'use --parts <a,b,…> [--at-once <1–4>] or --add <slug> --why <reason>')
  const slugs = parts?.split(',') ?? []
  if (
    add !== undefined
      ? !validSlug.test(add)
      : slugs.some((slug) => !validSlug.test(slug)) || new Set(slugs).size !== slugs.length
  )
    return die(NAME, 'use distinct slugs of up to 30 lowercase letters, digits and hyphens')
  const limit = Number(requestedLimit)
  if (requestedLimit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > MAX_RUNNING_PARTS))
    return die(NAME, `--at-once must be an integer from 1 to ${MAX_RUNNING_PARTS}`)

  const workers = readJson(join(dir, 'workers.json'))
  if (get(workers, 'split') !== 'on' || !partConfig(dir) || partOf(dir)) return refuse(`${dir} is not a divided task`)
  const division = join(dir, DIVISION_FILE)
  try {
    if (!readFileSync(division, 'utf8').trim()) return refuse(`${DIVISION_FILE} is missing or empty`)
  } catch {
    return refuse(`${DIVISION_FILE} is missing or empty`)
  }
  const file = join(dir, APPROVAL_FILE)
  const previous = approval(dir)
  const at_once = requestedLimit !== undefined ? limit : (previous?.atOnce ?? MAX_RUNNING_PARTS)
  if (add !== undefined && why !== undefined) {
    const prior = asObject(readJson(file))
    if (!previous || !prior) return refuse('the user has not agreed to a division yet')
    const added = { ...asObject(get(prior, 'added')), [add]: why }
    if (!writeAtomic(file, `${JSON.stringify({ ...prior, added })}\n`)) return refuse(`cannot write ${file}`)
    process.stdout.write(`added=${add}\n`)
  } else {
    if (!writeAtomic(file, `${JSON.stringify({ approved_at: nowSeconds(), at_once, parts: slugs, added: {} })}\n`))
      return refuse(`cannot write ${file}`)
    process.stdout.write(`approved=yes at_once=${at_once} parts=${slugs.join(',')}\n`)
  }
  return 0
}

process.exitCode = main(process.argv.slice(2))
