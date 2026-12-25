import { deleteSpecTalk, getIssueStatus, getSpecTalk, listSpecTalks, saveSpecTalk } from './db.ts'
import { ERROR_LEASE_LOST, SPEC_STATUSES, STATUS_BACKLOG } from './defaults.ts'
import { asString } from './json.ts'
import { compareTs } from './slack-text.ts'

import type { IssueStatusRow, SpecTalkRow, TrackedIssue } from './db.ts'
import type { DriveContext } from './drive.ts'
import type { JsonObject } from './json.ts'

export type SettleReport = { ended: number; errors: string[] }

// 仕様の相談ができる Issue か（開いていて、ステータスが Backlog か Ready_Eng）
const inSpecRange = (status: IssueStatusRow | null): boolean =>
  status?.state === 'open' && SPEC_STATUSES.some((s) => s === status.status)

// 転記できたメンションを spec talk として記録する。'spec' は spec talk として扱った（「転記しました」を出さない）、
// 'relay-only' は転記だけ、'stop' はリースを失った
export const noteSpecMention = (
  ctx: DriveContext,
  thread: TrackedIssue,
  m: JsonObject,
): 'spec' | 'relay-only' | 'stop' => {
  const { rt, token } = ctx
  if (!inSpecRange(getIssueStatus(rt.db, thread.repo, thread.number))) return 'relay-only'
  const row = getSpecTalk(rt.db, thread.repo, thread.number)
  // 上限などで終えた会話は、ステータスが範囲の外へ出て行が消えるまで転記だけ
  if (row?.state === 'ended') return 'relay-only'
  const ts = String(m.ts)
  // 同じメンションをもう一度記録しない（転記の応答が届かずにやり直した回）
  if (row && compareTs(ts, row.latestTs) <= 0) return 'spec'
  const now = ctx.now().toISOString()
  const latest = { latestTs: ts, latestUser: asString(m.user) ?? '', updatedAt: now }
  const next: SpecTalkRow = !row
    ? {
        repo: thread.repo,
        issueNumber: thread.number,
        channel: thread.channel,
        threadTs: thread.ts,
        state: 'pending',
        approverId: thread.reporterId ?? latest.latestUser,
        ...latest,
        collectedTs: null,
        rounds: 0,
        summary: null,
        confirmTs: null,
        fromStatus: null,
        agreedTs: null,
        agreedName: null,
        step: null,
        stepAt: null,
        attempts: 0,
        lastError: null,
      }
    : row.state === 'readying'
      ? // Ready にする途中は段を進め終えるまで state を変えず、最新のメンションだけ残す
        { ...row, ...latest }
      : row.state === 'ready'
        ? // Ready にしたあとのメンションは新しい会話として始める（合意できる人は引き継ぐ）
          {
            ...row,
            ...latest,
            state: 'pending',
            collectedTs: null,
            rounds: 0,
            summary: null,
            confirmTs: null,
            fromStatus: null,
            agreedTs: null,
            agreedName: null,
            step: null,
            stepAt: null,
            attempts: 0,
            lastError: null,
          }
        : // 話の途中。summary と confirmTs は合意の判定に使うので残す
          { ...row, ...latest, state: 'pending' }
  return saveSpecTalk(rt.db, token, next, now, row?.state ?? null) ? 'spec' : 'stop'
}

// poll の毎回、話している途中の行を issue_status2 に合わせて直す（Slack と GitHub には書かない）。
// 範囲の外へ出た・閉じた → ended、Backlog に戻った confirming → waiting。そのあと、範囲の外にある ended の行を消し、
// ステータスが戻ったあとのメンションで新しい会話を始められるようにする
export const settleSpecTalks = (ctx: DriveContext): SettleReport => {
  const { rt, token } = ctx
  const report: SettleReport = { ended: 0, errors: [] }
  const now = ctx.now().toISOString()
  const status = (row: SpecTalkRow): IssueStatusRow | null => getIssueStatus(rt.db, row.repo, row.issueNumber)
  for (const row of listSpecTalks(rt.db, ['pending', 'waiting', 'confirming'])) {
    const current = status(row)
    // Backlog から出したまとめ（仕様待ちの Backlog）は、Backlog のままなら confirming を保つ。fromStatus が無い前の行は Ready_Eng 扱い
    const state = !inSpecRange(current)
      ? 'ended'
      : row.state === 'confirming' && current?.status === STATUS_BACKLOG && row.fromStatus !== STATUS_BACKLOG
        ? 'waiting'
        : null
    if (!state) continue
    // waiting に入るときは summary と confirmTs を消す（最後の投稿が confirm の間だけ持つ。ready の検査がこれを頼る）
    const next: SpecTalkRow = {
      ...row,
      state,
      updatedAt: now,
      ...(state === 'waiting' ? { summary: null, confirmTs: null } : {}),
    }
    if (!saveSpecTalk(rt.db, token, next, now, row.state)) {
      report.errors.push(ERROR_LEASE_LOST)
      return report
    }
    if (state === 'ended') report.ended++
  }
  // ended の行は範囲の外にあるのを見たら消す。この回にステータスで ended にした行も同じ回に消すので、次の回までに
  // 範囲の中へ戻されても新しい会話にできる。上限で ended にした行は範囲の中にある間は残し、転記だけにする
  for (const row of listSpecTalks(rt.db, ['ended'])) {
    if (inSpecRange(status(row))) continue
    if (!deleteSpecTalk(rt.db, token, row.repo, row.issueNumber, now, 'ended')) {
      report.errors.push(ERROR_LEASE_LOST)
      return report
    }
  }
  return report
}
