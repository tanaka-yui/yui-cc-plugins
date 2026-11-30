import { downloadFiles, resolveFiles } from './attachments.ts'
import { getIssueStatus, issueKey, listSpecTalks, saveSpecTalk } from './db.ts'
import {
  ERROR_LEASE_LOST,
  ERROR_THREAD_NOT_FOUND,
  ISSUE_SCAN_PER_PAGE,
  MAX_ACTION_ATTEMPTS,
  SPEC_ENG_REASON_EVENT,
  SPEC_FILES_DIR_PREFIX,
  SPEC_MAX_ROUNDS,
  SPEC_STATUSES,
  STATUS_READY_ENG,
} from './defaults.ts'
import { stopError } from './drive.ts'
import { isTrusted, parseMarker, statusSlug } from './issue-status.ts'
import { asArray, asObject, asString, get, parseJson } from './json.ts'
import { workKnowledge } from './knowledge.ts'
import { maskSecrets } from './secrets.ts'
import { fetchReplies } from './slack-api.ts'
import { compareTs, messageText } from './slack-text.ts'
import { slackNames } from './work.ts'

import { join } from 'node:path'

import type { SpecTalkRow } from './db.ts'
import type { DriveContext } from './drive.ts'
import type { WorkKnowledge } from './knowledge.ts'
import type { RunPaths } from './paths.ts'
import type { SlackFailure } from './slack-api.ts'
import type { FileRef } from './types.ts'
import type { WorkThreadEntry } from './work.ts'

export type SpecStatus = (typeof SPEC_STATUSES)[number]
// work.json の specs の 1 件。submission の item と混ざらないよう、Issue を key（owner/repo#番号）で指す
export type SpecWorkItem = {
  key: string
  status: SpecStatus
  issue: { repo: string; number: number; title: string; body: string }
  // Ready_Eng のとき、orca-team-dispatch-task の判定のコメント（マーカーの行を除く）。無ければ null
  engReason: string | null
  // スレッドのうち、記録した最新のメンション（latestTs）までの投稿
  thread: WorkThreadEntry[]
  // 記録した最新のメンション（ボットへのメンションを除く）。合意かどうかはこれだけで判断する
  latestMention: { name: string | null; text: string }
  // 前に出したまとめ（行の summary）。最新のメンションがまとめの投稿より前なら null
  confirmed: string | null
  approverName: string | null
  latestFromApprover: boolean
  roundsAnswered: number
  maxRounds: number
  mustEnd: boolean
  knowledge: WorkKnowledge | null
}
export type SpecWorkResult = { specs: SpecWorkItem[]; stop: string | null }
type Failure = { ok: false; error: string }
type Material = {
  ok: true
  title: string
  body: string
  engReason: string | null
  approverName: string | null
  latestMention: SpecWorkItem['latestMention']
  thread: Array<{ from: WorkThreadEntry['from']; name: string | null; text: string; files: FileRef[] }>
}

// pending の spec talk を work.json の specs にする。limit は submission の item と合わせた 1 回の上限の残り。
// 材料をすべて読めた行だけ collectedTs を latestTs にして入れる（apply はこの値で collect のあとのメンションを見分ける）
export const buildSpecWork = async (ctx: DriveContext, run: RunPaths, limit: number): Promise<SpecWorkResult> => {
  const { rt, token } = ctx
  const result: SpecWorkResult = { specs: [], stop: null }
  const failure = (error: string): Failure => ({ ok: false, error })
  const skip = (row: SpecTalkRow, error: string): void => {
    const now = ctx.now().toISOString()
    const attempts = row.attempts + 1
    const next: SpecTalkRow = {
      ...row,
      attempts,
      lastError: maskSecrets(error),
      updatedAt: now,
      ...(attempts >= MAX_ACTION_ATTEMPTS ? { state: 'ended' as const } : {}),
    }
    if (!saveSpecTalk(rt.db, token, next, now, row.state)) result.stop = ERROR_LEASE_LOST
    else if (stopError(error)) result.stop = error
  }
  const { name, mentions } = slackNames(ctx)
  const botMention = new RegExp(`<@${rt.config.slack.botUserId}(?:\\|[^>]+)?>`, 'g')
  // 信じられる書き手の、最後の行が ready-eng の判定のマーカーである最新のコメント。そのあとに信じられる書き手の、
  // 判定より新しい世代の orca のマーカーがあれば、orca が拾い直したあと（人が手で Ready_Eng にしたなど）なので使わない
  // （orca-team-dispatch-task の intakeReturnedFrom と同じ規則）
  const engReason = async (row: SpecTalkRow): Promise<{ ok: true; reason: string | null } | Failure> => {
    const slug = statusSlug(STATUS_READY_ENG)
    let reason: string | null = null
    let generation = 0
    for (let page = 1; ; page++) {
      const r = await rt.gh(
        ['api', `repos/${row.repo}/issues/${row.issueNumber}/comments?per_page=${ISSUE_SCAN_PER_PAGE}&page=${page}`],
        ctx.deadline,
      )
      if (r.code !== 0) return failure(r.stderr || 'Issue のコメントを読めません')
      const items = asArray(parseJson(r.stdout))
      if (!items) return failure('Issue のコメントの応答が不正です')
      for (const c of items) {
        const body = asString(get(c, 'body')) ?? ''
        const marker = parseMarker(body)
        const author = {
          authorAssociation: asString(get(c, 'author_association')) ?? '',
          login: asString(get(c, 'user', 'login')) ?? '',
        }
        if (!marker || !isTrusted(author, rt.config.github.login)) continue
        if (marker.slug !== slug || marker.event !== SPEC_ENG_REASON_EVENT) {
          if (marker.generation > generation) reason = null
          continue
        }
        // 最後の行はマーカーなので除く
        reason = maskSecrets(body.trimEnd().split(/\r?\n/).slice(0, -1).join('\n').trim())
        generation = marker.generation
      }
      if (items.length < ISSUE_SCAN_PER_PAGE) return { ok: true, reason }
    }
  }
  const gather = async (row: SpecTalkRow, status: SpecStatus): Promise<Material | Failure | SlackFailure> => {
    const view = await rt.gh(
      ['issue', 'view', String(row.issueNumber), '--repo', row.repo, '--json', 'title,body'],
      ctx.deadline,
    )
    if (view.code !== 0) return failure(view.stderr || 'Issue を読めません')
    const issue = asObject(parseJson(view.stdout))
    const title = asString(issue?.title)
    if (title === null) return failure('Issue の応答が不正です')
    const reason = status === STATUS_READY_ENG ? await engReason(row) : { ok: true as const, reason: null }
    if (!reason.ok) return reason
    const replies = await fetchReplies(rt.slack, row.channel, row.threadTs, null, ctx.deadline)
    if (!replies.ok) return replies
    // poll が記録したメンションより新しい投稿は渡さない（合意の判定が記録していない返信に引きずられないように）
    const messages = replies.messages.filter((m) => compareTs(String(m.ts), row.latestTs) <= 0)
    const latest = messages.find((m) => String(m.ts) === row.latestTs)
    if (!latest) return failure('記録したメンションがスレッドにありません')
    const latestAuthor = await name(asString(latest.user))
    if (!latestAuthor.ok) return latestAuthor
    const latestText = await mentions(messageText(latest).text.replace(botMention, '').trim())
    if (!latestText.ok) return latestText
    const thread: Material['thread'] = []
    for (const m of messages) {
      const userId = asString(m.user)
      const own = m.bot_id === rt.config.slack.botId || userId === rt.config.slack.botUserId
      if (!own && (m.bot_id || !userId)) continue
      const files = await resolveFiles(rt.slack, m, ctx.deadline)
      if (!files.ok) return files
      const author = own ? { ok: true as const, name: null } : await name(userId)
      if (!author.ok) return author
      const text = await mentions(messageText(m).text)
      if (!text.ok) return text
      thread.push({ from: own ? 'bot' : 'human', name: author.name, text: text.text, files: files.files })
    }
    const approver = await name(row.approverId)
    if (!approver.ok) return approver
    return {
      ok: true,
      title: maskSecrets(title),
      body: maskSecrets(asString(issue?.body) ?? ''),
      engReason: reason.reason,
      approverName: approver.name,
      latestMention: { name: latestAuthor.name, text: latestText.text },
      thread,
    }
  }
  for (const row of listSpecTalks(rt.db, ['pending'])) {
    if (result.specs.length >= limit) break
    const current = getIssueStatus(rt.db, row.repo, row.issueNumber)
    const status = current?.state === 'open' ? SPEC_STATUSES.find((s) => s === current.status) : undefined
    // 範囲の外へ出た行は、次の poll の settleSpecTalks が ended にする
    if (!status) continue
    const material = await gather(row, status)
    // スレッドが消えた行は読み直しても戻らないので、すぐ終える（buildWork・返信の転記と同じ）
    if (!material.ok && material.error === ERROR_THREAD_NOT_FOUND) {
      const now = ctx.now().toISOString()
      const ended: SpecTalkRow = { ...row, state: 'ended', lastError: ERROR_THREAD_NOT_FOUND, updatedAt: now }
      if (!saveSpecTalk(rt.db, token, ended, now, row.state)) {
        result.stop = ERROR_LEASE_LOST
        break
      }
      continue
    }
    if (!material.ok) {
      skip(row, material.error)
      if (result.stop) break
      continue
    }
    const now = ctx.now().toISOString()
    // attempts は戻さない（戻すのは投稿や遷移に成功したときだけ。戻すと投稿の失敗が上限に届かず、Claude を起こし続ける）
    const collected: SpecTalkRow = { ...row, collectedTs: row.latestTs, lastError: null, updatedAt: now }
    if (!saveSpecTalk(rt.db, token, collected, now, row.state)) {
      result.stop = ERROR_LEASE_LOST
      break
    }
    // owner に _ は使えないので、最初の / を _ にすれば repo ごとに分かれる
    const dir = join(run.filesDir, `${SPEC_FILES_DIR_PREFIX}${row.repo.replace('/', '_')}-${row.issueNumber}`)
    let index = 1
    const thread: WorkThreadEntry[] = []
    for (const e of material.thread) {
      const attachments = await downloadFiles(rt.slack, e.files, dir, index, ctx.deadline)
      index += e.files.length
      thread.push({ from: e.from, name: e.name, text: e.text, attachments })
    }
    result.specs.push({
      key: issueKey(row.repo, row.issueNumber),
      status,
      issue: { repo: row.repo, number: row.issueNumber, title: material.title, body: material.body },
      engReason: material.engReason,
      thread,
      latestMention: material.latestMention,
      // まとめの投稿より前に書かれたメンションには、確認済みのまとめとして見せない（起票者はまだ見ていない）
      confirmed:
        row.summary !== null && row.confirmTs !== null && compareTs(row.latestTs, row.confirmTs) > 0
          ? row.summary
          : null,
      approverName: material.approverName,
      latestFromApprover: row.latestUser === row.approverId,
      roundsAnswered: row.rounds,
      maxRounds: SPEC_MAX_ROUNDS,
      mustEnd: row.rounds >= SPEC_MAX_ROUNDS,
      knowledge: workKnowledge(rt.home, row.repo, ctx.now()),
    })
  }
  return result
}
