import { SPEC_CANCEL_MARKER_PREFIX, SPEC_MARKER_PREFIX } from './defaults.ts'

export type SpecMarker = { kind: 'ready' | 'cancel'; channel: string; ts: string }

export const specReadyMarker = (channel: string, ts: string): string =>
  `<!-- ${SPEC_MARKER_PREFIX}:${channel}:${ts} -->`
export const specCancelMarker = (channel: string, ts: string): string =>
  `<!-- ${SPEC_CANCEL_MARKER_PREFIX}:${channel}:${ts} -->`

// 接頭辞は ready が cancel の前半と重なるので、cancel を先に試して取り違えない
const MARKER_KINDS = [
  { kind: 'cancel', prefix: SPEC_CANCEL_MARKER_PREFIX },
  { kind: 'ready', prefix: SPEC_MARKER_PREFIX },
] as const

// 空でない最後の行だけを読む（本文の途中に引用された印を信じない）
export const parseSpecMarker = (body: string): SpecMarker | null => {
  const last = body
    .split(/\r?\n/)
    .filter((s) => s.trim())
    .at(-1)
    ?.trim()
  if (!last) return null
  for (const { kind, prefix } of MARKER_KINDS) {
    const head = `<!-- ${prefix}:`
    if (!last.startsWith(head) || !last.endsWith(' -->')) continue
    const [channel, ts, ...rest] = last.slice(head.length, -' -->'.length).split(':')
    if (channel && ts && rest.length === 0) return { kind, channel, ts }
  }
  return null
}
