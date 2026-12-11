import { forgetRun, getSpecTalk, issueKey, listSpecTalks, registerRun, saveSpecTalk } from './db.ts'
import {
  ERROR_DEADLINE,
  ERROR_LEASE_LOST,
  ERROR_STATE_CHANGED,
  ERROR_THREAD_NOT_FOUND,
  ISSUE_SCAN_PER_PAGE,
  MSG_ANSWER_SOURCES,
  REPLY_TEXT,
  SPEC_SECTION_END,
  SPEC_SECTION_HEADING,
  SPEC_TEXT,
  STATUS_MAX_ATTEMPTS,
  STATUS_MIN_REMAINING_MS,
  STATUS_READY,
  STATUS_READY_ENG,
} from './defaults.ts'
import { stopError } from './drive.ts'
import { writeAtomic } from './fs.ts'
import { issueMarker, lastLineIsMarker, neutralizeMentions } from './issue-body.ts'
import { currentStatus } from './issue-status.ts'
import { asArray, asObject, asString, get, parseJson } from './json.ts'
import { renewLease } from './lease.ts'
import { headingName, isBotRequest } from './reply-relay.ts'
import { maskSecrets } from './secrets.ts'
import { fetchReplies, postThread } from './slack-api.ts'
import { compareTs, escapeMrkdwn, messagePermalink, tsMicro } from './slack-text.ts'
import { confirmPostText } from './spec-decisions.ts'
import { specCancelMarker, specReadyMarker } from './spec-markers.ts'

import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

import type { ReadyStep, SpecTalkRow } from './db.ts'
import type { SpecStatus } from './defaults.ts'
import type { DriveContext } from './drive.ts'
import type { JsonObject } from './json.ts'
import type { SpecDecision } from './spec-decisions.ts'
import type { SpecWorkItem } from './spec-work.ts'

// done は今回の分を終えた、pending は次の回に回す、stop はこの回をやめる。error は出力に出す理由（伏せ字済み）
export type SpecOutcome = { result: 'done' | 'pending' | 'stop'; error: string | null }
type StepFailure = { ok: false; error: string }
type StepResult = { ok: true; patch: Partial<SpecTalkRow> } | StepFailure

const NEXT_STEP: Record<ReadyStep, ReadyStep | null> = {
  body: 'comment',
  comment: 'label',
  label: 'thread',
  thread: null,
}
// 合意の行（SPEC_TEXT.sectionMeta の {at} と {name} を任意の文字列にした形）。見出しとこの行で自分の節を見分ける
const META_LINE = new RegExp(
  `^${SPEC_TEXT.sectionMeta.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\{(?:at|name)\\\}/g, '.+')}$`,
)

// 本文の「確定した仕様」の節を section にする。節は見出しの行とその次の空でない行（合意の行）で始まり、
// SPEC_SECTION_END の行で終わる。終わりの印のある最後の節だけを置き換え、その後ろの文（人が書き足した文・intake の印）は
// 残す。終わりの印の無い節（人が消した、など）は触らず、最後の行の印の手前（印が無ければ末尾）に新しい節を足す。
// 同じ section で何度呼んでも同じ本文になる
export const withSpecSection = (body: string, section: string, marker: string): string => {
  const lines = body.split(/\r?\n/)
  const tail = lastLineIsMarker(body, marker) ? lines.lastIndexOf(marker) : lines.length
  const head = lines.slice(0, tail)
  const isStart = (i: number): boolean =>
    head[i]?.trim() === SPEC_SECTION_HEADING &&
    META_LINE.test(
      head
        .slice(i + 1)
        .find((n) => n.trim())
        ?.trim() ?? '',
    )
  const endOf = (i: number): number => head.findIndex((l, j) => j > i && l.trim() === SPEC_SECTION_END)
  const start = head.findLastIndex((_, i) => isStart(i) && endOf(i) >= 0)
  if (start < 0) return [head.join('\n').trimEnd(), section, lines.slice(tail).join('\n')].filter(Boolean).join('\n\n')
  const after = lines
    .slice(endOf(start) + 1)
    .join('\n')
    .replace(/^(?:[ \t]*\n)+/, '')
  return [head.slice(0, start).join('\n').trimEnd(), section, after].filter(Boolean).join('\n\n')
}

// 本文に足す節。合意した時刻は合意のメンションの ts から作る（やり直しても同じ文にする）。summary は GitHub の
// メンションで人に通知しないよう、ほかの Slack 由来の文と同じく neutralizeMentions を通す（見た目は変わらない）
const sectionText = (row: SpecTalkRow, agreedTs: string, summary: string): string =>
  [
    SPEC_SECTION_HEADING,
    '',
    SPEC_TEXT.sectionMeta
      .replace('{at}', () => new Date(Math.floor(tsMicro(agreedTs) / 1000)).toISOString())
      .replace('{name}', () => headingName(row.agreedName ?? REPLY_TEXT.unknownName)),
    '',
    neutralizeMentions(summary),
    '',
    SPEC_SECTION_END,
  ].join('\n')

// spec の決定を 1 件進める。reply・confirm は投稿してから状態を保存する（投稿に失敗したら pending のまま）。
// ready は今の行で合意の条件を確かめ直してから readying にし、driveSpec で Ready にする
export const applySpecDecision = async (
  ctx: DriveContext,
  d: SpecDecision,
  item: SpecWorkItem,
): Promise<SpecOutcome> => {
  const { rt, token } = ctx
  const now = (): string => ctx.now().toISOString()
  if (Date.now() >= ctx.deadline) return { result: 'stop', error: ERROR_DEADLINE }
  if (!renewLease(rt.db, token, ctx.now(), ctx.ttlMs)) return { result: 'stop', error: ERROR_LEASE_LOST }
  const row = getSpecTalk(rt.db, item.issue.repo, item.issue.number)
  if (row?.state !== 'pending') return { result: 'pending', error: ERROR_STATE_CHANGED }
  // collect のあとに来たメンションは、次の回に Claude が読んでから答える
  const mentionedAfter = 'collect のあとに新しいメンションが来たので、次の回に答えます'
  if (row.collectedTs !== row.latestTs) return { result: 'pending', error: mentionedAfter }
  if (d.action === 'ready') {
    // 合意のメンションは、まとめの投稿より後に合意できる人が書いたものだけ（まとめを見る前の「OK」は数えない）
    if (
      row.summary === null ||
      row.confirmTs === null ||
      compareTs(row.latestTs, row.confirmTs) <= 0 ||
      row.latestUser !== row.approverId
    )
      return { result: 'pending', error: 'ready の条件を満たさなくなりました' }
    // collect から apply まではリースを持ち続けるので、poll はこの間のメンションを記録できない。Slack を読み直し、
    // collect のあとに人がボットにメンションしていれば Ready にせず、次の poll に記録させてから決め直す（設計書 6.4）
    const replies = await fetchReplies(rt.slack, row.channel, row.threadTs, row.collectedTs, ctx.deadline)
    if (!replies.ok) return failed(ctx, row, replies.error)
    if (replies.messages.some((m) => isBotRequest(rt.config.slack, m)))
      return { result: 'pending', error: mentionedAfter }
    const at = now()
    const readying: SpecTalkRow = {
      ...row,
      state: 'readying',
      step: 'body',
      stepAt: at,
      agreedTs: row.latestTs,
      agreedName: item.approverName ?? item.latestMention.name,
      attempts: 0,
      lastError: null,
      updatedAt: at,
    }
    if (!saveSpecTalk(rt.db, token, readying, at, 'pending')) return changed(ctx)
    return driveSpec(ctx, readying)
  }
  // reply と confirm は最新のメンションの書き手に知らせる
  const sources =
    d.action === 'reply' && d.links.length
      ? [MSG_ANSWER_SOURCES.replace('{links}', () => d.links.map((l) => `• ${l}`).join('\n'))]
      : []
  const text =
    d.action === 'reply'
      ? `<@${row.latestUser}> ${[escapeMrkdwn(d.message), ...sources].join('\n\n')}`
      : `<@${row.latestUser}> ${confirmPostText(d.message, d.summary)}`
  // 投稿の前に前のまとめを消す。届いたのに失敗が返った・保存の前に落ちたときに、人が見ていない古いまとめで
  // ready を通さない（confirm のまとめは投稿に成功してから保存する）
  if (row.summary !== null) {
    const at = now()
    if (!saveSpecTalk(rt.db, token, { ...row, summary: null, confirmTs: null, updatedAt: at }, at, 'pending'))
      return changed(ctx)
  }
  const posted = await postThread(rt.slack, row.channel, row.threadTs, text, ctx.deadline)
  const current = getSpecTalk(rt.db, row.repo, row.issueNumber) ?? row
  if (!posted.ok) return failed(ctx, current, posted.error)
  // reply は summary を消す（確認のあとに答え直したら、合意の前にまとめを出し直させる）。confirm は投稿の ts を
  // 残し、それより後のメンションだけを合意として扱う
  const patch: Partial<SpecTalkRow> =
    d.action === 'reply'
      ? { state: 'waiting', rounds: current.rounds + 1, summary: null, confirmTs: null }
      : {
          state: 'confirming',
          rounds: current.rounds + 1,
          summary: d.summary,
          confirmTs: posted.ts,
          // ready とラベルの付け替えは、このときのステータスから Ready にする
          fromStatus: item.status,
        }
  const at = now()
  return saveSpecTalk(
    rt.db,
    token,
    { ...current, ...patch, attempts: 0, lastError: null, updatedAt: at },
    at,
    'pending',
  )
    ? { result: 'done', error: null }
    : changed(ctx)
}

// フェンス付きの保存が通らなかった。リースが生きていれば行が動いた、生きていなければこの回をやめる
const changed = (ctx: DriveContext): SpecOutcome =>
  renewLease(ctx.rt.db, ctx.token, ctx.now(), ctx.ttlMs)
    ? { result: 'pending', error: ERROR_STATE_CHANGED }
    : { result: 'stop', error: ERROR_LEASE_LOST }

// 失敗を数える。締め切り・リース・レート制限などは数えずにこの回をやめる。スレッドが消えた・STATUS_MAX_ATTEMPTS 回に
// 達したら ended にして lastError を残す
const failed = (ctx: DriveContext, row: SpecTalkRow, error: string): SpecOutcome => {
  const e = maskSecrets(error)
  if (stopError(e)) return { result: 'stop', error: e }
  const attempts = row.attempts + 1
  const ended = e === ERROR_THREAD_NOT_FOUND || attempts >= STATUS_MAX_ATTEMPTS
  const at = ctx.now().toISOString()
  const next: SpecTalkRow = { ...row, attempts, lastError: e, updatedAt: at, ...(ended ? { state: 'ended' } : {}) }
  return saveSpecTalk(ctx.rt.db, ctx.token, next, at, row.state) ? { result: 'pending', error: e } : changed(ctx)
}

// readying の行を step の順に進める（設計書 6.7）。段ごとに成功を保存し、応答が届かなかった段は次の回に
// 本文の節・コメントの印・今のラベルを読み直してから進める
export const driveSpec = async (ctx: DriveContext, start: SpecTalkRow): Promise<SpecOutcome> => {
  const { rt, token } = ctx
  // スレッドへの知らせを届けられなかった理由（Ready にはする）
  let notice: string | null = null
  const gh = (args: string[]) => rt.gh(args, ctx.deadline)
  const issueArgs = (row: SpecTalkRow): string[] => [String(row.issueNumber), '--repo', row.repo]
  // stepAt（readying にした時刻）以降に自分の gh のアカウントが書いた、最後の行が marker のコメントがあるか
  const commented = async (row: SpecTalkRow, marker: string): Promise<{ ok: true; found: boolean } | StepFailure> => {
    for (let page = 1; ; page++) {
      const r = await gh([
        'api',
        `repos/${row.repo}/issues/${row.issueNumber}/comments?per_page=${ISSUE_SCAN_PER_PAGE}&page=${page}${row.stepAt ? `&since=${row.stepAt}` : ''}`,
      ])
      const items = r.code === 0 ? asArray(parseJson(r.stdout)) : null
      if (!items) return { ok: false, error: r.stderr || 'Issue のコメントを読めません' }
      if (
        items.some(
          (c) =>
            asString(get(c, 'user', 'login')) === rt.config.github.login &&
            (asString(asObject(c)?.body) ?? '').trimEnd().split('\n').at(-1) === marker,
        )
      )
        return { ok: true, found: true }
      if (items.length < ISSUE_SCAN_PER_PAGE) return { ok: true, found: false }
    }
  }
  // 印のコメントが無ければ書く
  const commentOnce = async (row: SpecTalkRow, marker: string, text: string): Promise<{ ok: true } | StepFailure> => {
    const found = await commented(row, marker)
    if (!found.ok || found.found) return found
    if (!renewLease(rt.db, token, ctx.now(), ctx.ttlMs)) return { ok: false, error: ERROR_LEASE_LOST }
    const r = await gh(['issue', 'comment', ...issueArgs(row), '--body', text ? `${text}\n\n${marker}` : marker])
    return r.code === 0 ? { ok: true } : { ok: false, error: r.stderr || REPLY_TEXT.commentFailed }
  }
  const view = async (row: SpecTalkRow, fields: string): Promise<{ ok: true; value: JsonObject } | StepFailure> => {
    const r = await gh(['issue', 'view', ...issueArgs(row), '--json', fields])
    if (r.code !== 0) return { ok: false, error: r.stderr || 'Issue を読めません' }
    const o = asObject(parseJson(r.stdout))
    return o ? { ok: true, value: o } : { ok: false, error: 'Issue の応答が不正です' }
  }
  // confirm を出したときのステータス（前の版の行は Ready_Eng）。Ready にするとき、これを外す
  const fromOf = (row: SpecTalkRow): SpecStatus => row.fromStatus ?? STATUS_READY_ENG
  // 今のステータスラベル、Ready が付いているか、閉じているか。status は currentStatus だが、元のステータスと Ready が
  // 両方付いた（付け替えが途中で止まった）ときは元のステータスにする（Backlog は優先順が Ready より後なので、
  // そのままでは Ready に見えて元のラベルが残る）
  const labelState = async (
    row: SpecTalkRow,
  ): Promise<{ ok: true; status: string | null; hasReady: boolean; closed: boolean } | StepFailure> => {
    const read = await view(row, 'labels,state')
    if (!read.ok) return read
    const labels = asArray(read.value.labels)
    const state = asString(read.value.state)
    if (!labels || state === null) return { ok: false, error: 'Issue の応答が不正です' }
    const names = labels.map((l) => asString(get(l, 'name')) ?? '')
    const has = (label: string): boolean => names.some((n) => n.toLowerCase() === label.toLowerCase())
    const status = currentStatus(names)
    return {
      ok: true,
      status: status === STATUS_READY && has(fromOf(row)) ? fromOf(row) : status,
      hasReady: has(STATUS_READY),
      closed: state.toUpperCase() === 'CLOSED',
    }
  }
  const editLabel = async (row: SpecTalkRow, flag: string, label: string): Promise<{ ok: true } | StepFailure> => {
    if (!renewLease(rt.db, token, ctx.now(), ctx.ttlMs)) return { ok: false, error: ERROR_LEASE_LOST }
    const r = await gh(['issue', 'edit', ...issueArgs(row), flag, label])
    return r.code === 0 ? { ok: true } : { ok: false, error: r.stderr || 'Issue のラベルを変えられません' }
  }
  // 2 のコメントを打ち消す印を書いて終える
  const cancel = async (row: SpecTalkRow, agreedTs: string): Promise<StepResult> => {
    const r = await commentOnce(row, specCancelMarker(row.channel, agreedTs), '')
    return r.ok ? { ok: true, patch: { state: 'ended', step: null } } : r
  }
  const step = async (row: SpecTalkRow, agreedTs: string, summary: string): Promise<StepResult> => {
    if (row.step === 'body') {
      const read = await view(row, 'body')
      if (!read.ok) return read
      const body = asString(read.value.body)
      if (body === null) return { ok: false, error: 'Issue の応答が不正です' }
      const target = withSpecSection(body, sectionText(row, agreedTs, summary), issueMarker(row.channel, row.threadTs))
      // 前の回に書けていた（応答が届かなかった）なら書き直さない
      if (target === body) return { ok: true, patch: {} }
      // 本文の一時ファイルは台帳に登録した独立の run に置く（drive の起票と同じ）
      const runId = randomUUID()
      if (registerRun(rt.db, token, runId, ctx.now().toISOString()) === null)
        return { ok: false, error: ERROR_LEASE_LOST }
      const dir = join(rt.paths.runsDir, runId)
      const file = join(dir, 'spec-body.md')
      try {
        writeAtomic(file, target)
        if (!renewLease(rt.db, token, ctx.now(), ctx.ttlMs)) return { ok: false, error: ERROR_LEASE_LOST }
        const r = await gh(['issue', 'edit', ...issueArgs(row), '--body-file', file])
        return r.code === 0 ? { ok: true, patch: {} } : { ok: false, error: r.stderr || 'Issue の本文を書けません' }
      } catch (error) {
        // 一時ファイルを書けなかったなども段の失敗として数える（apply の途中で落とさない）
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      } finally {
        rmSync(dir, { recursive: true, force: true })
        forgetRun(rt.db, runId)
      }
    }
    if (row.step === 'comment') {
      const link = messagePermalink(rt.config.slack.teamUrl, row.channel, row.threadTs)
      const r = await commentOnce(
        row,
        specReadyMarker(row.channel, agreedTs),
        SPEC_TEXT.readyComment.replace('{link}', () => link),
      )
      return r.ok ? { ok: true, patch: {} } : r
    }
    if (row.step === 'label') {
      const read = await labelState(row)
      if (!read.ok) return read
      // 閉じた Issue のラベルは変えない
      if (read.closed) return cancel(row, agreedTs)
      if (read.status === STATUS_READY) return { ok: true, patch: {} }
      // 人が先にほかのステータスにした。付け替えない
      if (read.status !== fromOf(row)) return cancel(row, agreedTs)
      // Ready を足してから元のステータス（Ready_Eng か Backlog）を外す。途中で止まっても元のステータス（と Ready）が
      // 残り、次の回にここから続ける（labelState は両方あれば元のステータスを返す）
      if (!read.hasReady) {
        const added = await editLabel(row, '--add-label', STATUS_READY)
        if (!added.ok) return added
      }
      const removed = await editLabel(row, '--remove-label', fromOf(row))
      return removed.ok ? { ok: true, patch: {} } : removed
    }
    // スレッドへの知らせ。届かなくても Ready にする（返信の転記と同じく、知らせはやり直さない）
    const posted = await postThread(
      rt.slack,
      row.channel,
      row.threadTs,
      `${row.approverId ? `<@${row.approverId}> ` : ''}${SPEC_TEXT.readyThread}`,
      ctx.deadline,
    )
    if (!posted.ok) notice = maskSecrets(posted.error)
    // readying の間に来たメンションには、Ready にし終えたあとで新しい会話として答える
    return {
      ok: true,
      patch:
        row.latestTs !== agreedTs
          ? {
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
            }
          : { state: 'ready', step: null },
    }
  }
  let row = start
  for (;;) {
    if (Date.now() >= ctx.deadline) return { result: 'stop', error: ERROR_DEADLINE }
    if (!renewLease(rt.db, token, ctx.now(), ctx.ttlMs)) return { result: 'stop', error: ERROR_LEASE_LOST }
    const fresh = getSpecTalk(rt.db, row.repo, row.issueNumber)
    if (fresh?.state !== 'readying' || fresh.step !== row.step) return { result: 'pending', error: ERROR_STATE_CHANGED }
    if (!fresh.step || !fresh.agreedTs || fresh.summary === null) return failed(ctx, fresh, '合意の記録がありません')
    let r = await step(fresh, fresh.agreedTs, fresh.summary)
    const current = getSpecTalk(rt.db, fresh.repo, fresh.issueNumber) ?? fresh
    if (!r.ok) {
      const e = maskSecrets(r.error)
      // ready のコメントを書いたあと（label の段）で上限に達したら、ended にする前にラベルを読み直す。
      // 付け替えが効いていた（応答だけが失敗した）なら段を終えたとみなし、そうでなければ打ち消しの印を 1 回だけ試す
      if (!stopError(e) && current.attempts + 1 >= STATUS_MAX_ATTEMPTS && current.step === 'label') {
        const left = `${e}（打ち消せなかったので、Ready の印のコメントが残っているかもしれません）`
        const read = renewLease(rt.db, token, ctx.now(), ctx.ttlMs) ? await labelState(current) : null
        if (!read?.ok) return failed(ctx, current, left)
        if (read.closed || read.status !== STATUS_READY) {
          // 開いた Issue に自分の付けた Ready が残っていれば、打ち消す前に外す（Ready と打ち消しの印が並ぶと、orca が
          // 「人が戻した」として拾う）。外せなければ打ち消さず、Ready の印で orca の merge の関門を保つ
          if (!read.closed && read.hasReady) {
            const removed = await editLabel(current, '--remove-label', STATUS_READY)
            if (!removed.ok)
              return failed(
                ctx,
                current,
                `${e}（Ready を外せなかったので、Ready と ${fromOf(current)} が両方残っているかもしれません。Ready の印は打ち消していません）`,
              )
          }
          const cancelled = await cancel(current, fresh.agreedTs)
          return failed(ctx, current, cancelled.ok ? e : left)
        }
        r = { ok: true, patch: {} }
      } else return failed(ctx, current, e)
    }
    const at = ctx.now().toISOString()
    const next: SpecTalkRow = {
      ...current,
      step: NEXT_STEP[fresh.step],
      ...r.patch,
      attempts: 0,
      lastError: null,
      updatedAt: at,
    }
    if (!saveSpecTalk(rt.db, token, next, at, 'readying')) return changed(ctx)
    if (next.state !== 'readying') return { result: 'done', error: notice }
    row = next
  }
}

// poll が settleSpecTalks のあとで呼び、readying の行を進める。driven は進めようとした行の数
export const driveSpecs = async (ctx: DriveContext): Promise<{ driven: number; errors: string[] }> => {
  const report = { driven: 0, errors: [] as string[] }
  for (const row of listSpecTalks(ctx.rt.db, ['readying'])) {
    if (ctx.deadline - Date.now() < STATUS_MIN_REMAINING_MS) break
    const r = await driveSpec(ctx, row)
    report.driven++
    if (r.error) report.errors.push(`spec key=${issueKey(row.repo, row.issueNumber)} ${r.error}`)
    if (r.result === 'stop') break
  }
  return report
}
