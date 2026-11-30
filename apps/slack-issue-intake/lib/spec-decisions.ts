import {
  ANSWER_MAX_SOURCES,
  SLACK_TEXT_MAX,
  SPEC_MENTION_RESERVE_CHARS,
  SPEC_MESSAGE_MAX_CHARS,
  SPEC_SUMMARY_MAX_CHARS,
  SPEC_TEXT,
  STATUS_READY_ENG,
} from './defaults.ts'
import { asArray, asObject, asString } from './json.ts'
import { sourceLink } from './knowledge.ts'
import { maskSecrets } from './secrets.ts'
import { escapeMrkdwn } from './slack-text.ts'

import type { SpecTalkRow } from './db.ts'
import type { Json, JsonObject } from './json.ts'
import type { SpecWorkItem } from './spec-work.ts'
import type { WorkFile } from './work.ts'

export type SpecDecision =
  | { key: string; action: 'reply'; message: string; sources: string[]; links: string[] }
  | { key: string; action: 'confirm'; message: string; summary: string }
  | { key: string; action: 'ready' }
  | { key: string; action: 'end'; message: string }

// confirm で Slack に出す本文（メンションを除く）。検査と投稿で同じ文字列を使う
export const confirmPostText = (message: string, summary: string): string =>
  [escapeMrkdwn(message), escapeMrkdwn(summary), SPEC_TEXT.confirmFooter].join('\n\n')

// decisions.json の specs を検査する。current は key の今の spec_talks の行（無ければ null）
export const validateSpecDecisions = (
  raw: Json | null,
  work: WorkFile,
  current: (key: string) => SpecTalkRow | null,
): { ok: true; value: SpecDecision[] } | { ok: false; errors: string[] } => {
  const errors: string[] = []
  const decisions: SpecDecision[] = []
  // ファイルがオブジェクトでないことは submission の検査が知らせる。spec の item が無い回は specs の鍵が無くてよい
  const specs = asObject(raw)?.specs
  if (specs === undefined && !work.specs.length) return { ok: true, value: [] }
  const entries = asArray(specs)
  if (!entries) errors.push('specs は配列にしてください')
  const items = new Map(work.specs.map((item) => [item.key, item]))
  const seen = new Set<string>()
  const text = (key: string, value: Json | undefined, label: string, max: number): string => {
    const s = asString(value)
    if (!s?.trim() || s.length > max) errors.push(`key=${key} ${label} は1〜${max}文字にしてください`)
    return s ?? ''
  }
  // confirm と ready は、orca が足りないと判定した Ready_Eng の Issue だけ（空の判定の理由は無いとみなす）
  const judged = (item: SpecWorkItem): boolean => item.status === STATUS_READY_ENG && Boolean(item.engReason?.trim())
  const readyProblem = (key: string, item: SpecWorkItem): string | null => {
    const row = current(key)
    if (!judged(item)) return 'ready は判定の理由がある Ready_Eng の Issue だけに使えます'
    if (row?.state !== 'pending' || row.summary === null) return 'ready はまとめを出したあとの返信にだけ使えます'
    if (row.collectedTs !== row.latestTs) return 'collect のあとに新しいメンションが来たので ready は使えません'
    if (!item.latestFromApprover) return 'ready は合意できる人のメンションにだけ使えます'
    return null
  }
  const decide = (key: string, o: JsonObject, item: SpecWorkItem): void => {
    if (item.mustEnd && o.action !== 'end' && o.action !== 'ready') errors.push(`key=${key} は end が必要です`)
    if (o.action === 'reply') {
      const message = text(key, o.message, 'message', SPEC_MESSAGE_MAX_CHARS)
      const sources = o.sources === undefined ? [] : asArray(o.sources)
      const known = item.knowledge?.files ?? []
      if (!sources || sources.length > ANSWER_MAX_SOURCES)
        errors.push(`key=${key} sources は${ANSWER_MAX_SOURCES}件以内の配列にしてください`)
      const paths = (sources ?? []).map((v) => asString(v) ?? '')
      for (const path of paths)
        if (!known.includes(path)) errors.push(`key=${key} sources の ${path} は索引にありません`)
      const repo = item.knowledge?.repo ?? ''
      const commit = item.knowledge?.commit ?? ''
      decisions.push({
        key,
        action: 'reply',
        message,
        sources: paths,
        links: paths.map((path) => sourceLink(repo, commit, path)),
      })
    } else if (o.action === 'confirm') {
      if (!judged(item)) errors.push(`key=${key} confirm は判定の理由がある Ready_Eng の Issue だけに使えます`)
      const message = text(key, o.message, 'message', SPEC_MESSAGE_MAX_CHARS)
      const summary = text(key, o.summary, 'summary', SPEC_SUMMARY_MAX_CHARS)
      // Slack に見せる文と本文に足す文がずれないよう、伏せ字になる・1 つの投稿に収まらない summary は断る
      if (maskSecrets(summary) !== summary) errors.push(`key=${key} summary に伏せ字になる文字列があります`)
      if (confirmPostText(message, summary).length + SPEC_MENTION_RESERVE_CHARS > SLACK_TEXT_MAX)
        errors.push(`key=${key} message と summary を合わせた投稿が Slack の上限（${SLACK_TEXT_MAX}文字）を超えます`)
      decisions.push({ key, action: 'confirm', message, summary })
    } else if (o.action === 'ready') {
      const problem = readyProblem(key, item)
      if (problem) errors.push(`key=${key} ${problem}`)
      decisions.push({ key, action: 'ready' })
    } else if (o.action === 'end')
      decisions.push({ key, action: 'end', message: text(key, o.message, 'message', SPEC_MESSAGE_MAX_CHARS) })
    else errors.push(`key=${key} action は reply・confirm・ready・end のどれかにしてください`)
  }
  for (const entry of entries ?? []) {
    const o = asObject(entry)
    const key = asString(o?.key)
    if (!o || !key) {
      errors.push('spec の決定に文字列の key が必要です')
      continue
    }
    const item = items.get(key)
    if (!item) errors.push(`key=${key} は今回の対象にありません`)
    if (seen.has(key)) errors.push(`key=${key} が重複しています`)
    seen.add(key)
    if (item) decide(key, o, item)
  }
  for (const key of items.keys()) if (!seen.has(key)) errors.push(`key=${key} の決定がありません`)
  return errors.length ? { ok: false, errors } : { ok: true, value: decisions }
}
