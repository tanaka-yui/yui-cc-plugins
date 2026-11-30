import { downloadFiles, resolveFiles } from './attachments.ts'
import { cachedUserName, getIssueStatus, issueKey, listSpecTalks, saveSpecTalk, saveUserName } from './db.ts'
import {
  ERROR_LEASE_LOST,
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
import { fetchReplies, userInfoName } from './slack-api.ts'
import { messageText } from './slack-text.ts'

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
  thread: WorkThreadEntry[]
  // 前に出したまとめ（行の summary）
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
  const name = async (id: string | null): Promise<{ ok: true; name: string | null } | SlackFailure> => {
    if (!id) return { ok: true, name: null }
    const cached = cachedUserName(rt.db, id, ctx.now().toISOString())
    if (cached) return { ok: true, name: cached }
    const fetched = await userInfoName(rt.slack, id, ctx.deadline)
    if (fetched.ok && fetched.name) saveUserName(rt.db, id, fetched.name, ctx.now().toISOString())
    return fetched
  }
  const mentions = async (text: string): Promise<{ ok: true; text: string } | SlackFailure> => {
    let output = text
    for (const match of text.matchAll(/<@(U[A-Z0-9]+)(?:\|[^>]+)?>/g)) {
      const id = match[1] ?? ''
      const found = await name(id)
      if (!found.ok) return found
      output = output.replaceAll(match[0], `@${found.name ?? id}`)
    }
    return { ok: true, text: maskSecrets(output) }
  }
  // 信じられる書き手の、最後の行が ready-eng の判定のマーカーである最新のコメント
  const engReason = async (row: SpecTalkRow): Promise<{ ok: true; reason: string | null } | Failure> => {
    const slug = statusSlug(STATUS_READY_ENG)
    let reason: string | null = null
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
        if (marker?.slug !== slug || marker.event !== SPEC_ENG_REASON_EVENT) continue
        if (!isTrusted(author, rt.config.github.login)) continue
        // 最後の行はマーカーなので除く
        reason = maskSecrets(body.trimEnd().split(/\r?\n/).slice(0, -1).join('\n').trim())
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
    const thread: Material['thread'] = []
    for (const m of replies.messages) {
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
    if (!material.ok) {
      skip(row, material.error)
      if (result.stop) break
      continue
    }
    const now = ctx.now().toISOString()
    const collected: SpecTalkRow = { ...row, collectedTs: row.latestTs, attempts: 0, lastError: null, updatedAt: now }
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
      confirmed: row.summary,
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
