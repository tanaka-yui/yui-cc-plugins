import { get } from './json.ts'
import { receiptArray, runOrca } from './orca.ts'

import type { Json } from './json.ts'
import type { OrcaResult } from './orca.ts'

export type OrcaCall = (args: string[]) => OrcaResult

export const mailSequence = (message: Json): number => {
  const sequence = get(message, 'sequence')
  return typeof sequence === 'number' ? sequence : 0
}

// 上限に届いた応答では、古いメールが残っている可能性がある。
export const allMail = (selector: string[], orca: OrcaCall = runOrca): Json[] | null => {
  for (let limit = 1000; Number.isSafeInteger(limit); limit *= 10) {
    const messages = receiptArray(
      orca(['orchestration', 'inbox', ...selector, '--limit', String(limit), '--json']),
      'messages',
    )
    if (messages === null) return null
    if (messages.length < limit) return messages.toSorted((a, b) => mailSequence(a) - mailSequence(b))
  }
  return null
}
