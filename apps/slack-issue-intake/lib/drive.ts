import { mentionPrefix } from './config.ts'
import {
  confirmInflightDead,
  DRIVEN_STATES,
  forgetRun,
  getMeta,
  getSubmission,
  listByStates,
  registerRun,
  setInflight,
  setInflightChild,
  transition,
  transitionWithStatus,
} from './db.ts'
import {
  BASE_LABEL_FAILED,
  BASE_LABEL_PREFIX,
  CREATE_LOOKBACK_MINUTES,
  CREATE_SETTLE_MS,
  ERROR_CREATE_IN_FLIGHT,
  ERROR_CREATE_SETTLING,
  ERROR_DEADLINE,
  ERROR_GH_ACCOUNT_CHANGED,
  ERROR_LEASE_LOST,
  ERROR_RATELIMITED,
  ERROR_STATE_CHANGED,
  labelsHashKey,
  MAX_ACTION_ATTEMPTS,
  MAX_ANSWER_ROUNDS,
  MAX_TITLE_CHARS,
  MSG_ANSWER_FOOTER,
  MSG_ANSWER_NO_SOURCE,
  MSG_ANSWER_PROPOSE,
  MSG_ANSWER_SOURCES,
  MSG_CLOSE_HANDOFF,
  MSG_CREATED,
  MSG_CREATED_ANSWERED,
  MSG_CREATED_TIMEOUT,
  MSG_FAILED,
  MSG_QUESTION_FOOTER,
  MSG_REJECTED,
  PROBLEM_SEPARATOR,
  STATUS_BACKLOG,
  TITLE_ELLIPSIS,
} from './defaults.ts'
import { writeAtomic } from './fs.ts'
import { createIssue, ensureBaseLabel, findIssueByMarker, labelsHash } from './github.ts'
import { buildIssueBody, issueLabels, issueMarker, neutralizeMentions, withoutBase } from './issue-body.ts'
import { asString, get, parseJson } from './json.ts'
import { appendFaq } from './knowledge.ts'
import { renewLease } from './lease.ts'
import { isAlive, selfIdentity } from './process.ts'
import { maskSecrets } from './secrets.ts'
import { isFatalSlackError, postThread } from './slack-api.ts'
import { escapeMrkdwn } from './slack-text.ts'

import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

import type { Submission, SubmissionPatch } from './db.ts'
import type { Runtime } from './runtime.ts'
import type { AnswerContent, State } from './types.ts'
export type DriveContext = { rt: Runtime; token: string; ttlMs: number; now: () => Date; deadline: number }
// warning は進め方を変えない知らせ（向き先のラベルを作れず、付けずに起票したなど）。poll と apply が出力する
export type DriveOutcome = {
  id: number
  from: State
  to: State
  error: string | null
  stop: boolean
  warning?: string
}
export const stopError = (error: string): boolean =>
  [ERROR_RATELIMITED, ERROR_DEADLINE, ERROR_LEASE_LOST, ERROR_GH_ACCOUNT_CHANGED].includes(error) ||
  isFatalSlackError(error)
export const driveOne = async (ctx: DriveContext, s: Submission): Promise<DriveOutcome> => {
  const { rt, token } = ctx
  const repo = s.repo ?? rt.config.defaultRepo
  const now = () => ctx.now().toISOString()
  const renew = (): boolean => renewLease(rt.db, token, ctx.now(), ctx.ttlMs)
  let warning: string | null = null
  const out = (error: string | null = null, stop = false): DriveOutcome => ({
    id: s.id,
    from: s.state,
    to: getSubmission(rt.db, s.id)?.state ?? s.state,
    error,
    stop,
    ...(warning ? { warning } : {}),
  })
  const changed = (): DriveOutcome => out(renew() ? ERROR_STATE_CHANGED : ERROR_LEASE_LOST, !renew())
  const update = (patch: SubmissionPatch): boolean => transition(rt.db, token, s.id, s.state, patch, now())
  const mention = s.reporterId ? `<@${s.reporterId}> ` : ''
  let attempts = s.attempts
  const fail = async (error: string, count = true): Promise<DriveOutcome> => {
    const e = maskSecrets(error)
    const failed = count && attempts >= MAX_ACTION_ATTEMPTS
    if (!update({ lastError: e, ...(failed ? { state: 'failed', failedFrom: s.state } : {}) })) return changed()
    if (failed && s.state === 'creating' && !stopError(e) && renew())
      await postThread(rt.slack, s.channel, s.ts, mention + MSG_FAILED, ctx.deadline)
    return out(e, stopError(e) || Date.now() >= ctx.deadline)
  }
  const countAttempt = (): boolean => {
    attempts++
    return update({ attempts })
  }
  const success = (patch: SubmissionPatch): DriveOutcome =>
    update({ ...patch, attempts: 0, lastError: null }) ? out() : changed()
  const withStatus = (): boolean => getMeta(rt.db, labelsHashKey(repo)) === labelsHash()
  // Issue ができたら、ステータスの最初の記録も同じトランザクションで残す（通知はこの記録との差で出す）
  const created = (issue: { url: string; number: number }, backlog: boolean): DriveOutcome =>
    transitionWithStatus(
      rt.db,
      token,
      s.id,
      s.state,
      {
        state: 'notifying',
        issueUrl: issue.url,
        issueNumber: issue.number,
        inflight: null,
        attempts: 0,
        lastError: null,
      },
      {
        repo,
        issueNumber: issue.number,
        status: backlog ? STATUS_BACKLOG : null,
        state: 'open',
        lastCommentId: 0,
        seenUpdatedAt: null,
        attempts: 0,
      },
      now(),
    )
      ? out()
      : changed()
  if (Date.now() >= ctx.deadline) return out(ERROR_DEADLINE, true)
  if (!renew()) return out(ERROR_LEASE_LOST, true)
  if (s.state === 'creating') {
    if (s.inflight) {
      if (isAlive(s.inflight.owner) || (s.inflight.child && isAlive(s.inflight.child)))
        return fail(ERROR_CREATE_IN_FLIGHT, false)
      const dead = confirmInflightDead(rt.db, token, s.id, now())
      if (!dead) return out(ERROR_LEASE_LOST, true)
      if (ctx.now().getTime() < Date.parse(dead) + CREATE_SETTLE_MS) return fail(ERROR_CREATE_SETTLING, false)
    }
    const viewer = await rt.gh(['api', 'user'], ctx.deadline)
    if (viewer.code !== 0) {
      if (!countAttempt()) return changed()
      return fail(viewer.stderr || 'GitHub の認証を確認できません')
    }
    const login = asString(get(parseJson(viewer.stdout) ?? undefined, 'login'))
    if (!login) {
      if (!countAttempt()) return changed()
      return fail('GitHub のログイン名を読み取れません')
    }
    if (login !== (s.createLogin ?? rt.config.github.login)) return fail(ERROR_GH_ACCOUNT_CHANGED, false)
    if (!countAttempt()) return changed()
    const started = s.createStartedAt ?? now()
    if (!update({ createStartedAt: started, createLogin: s.createLogin ?? rt.config.github.login })) return changed()
    const since = new Date(Date.parse(started) - CREATE_LOOKBACK_MINUTES * 60000).toISOString()
    const found = await findIssueByMarker(rt.gh, repo, issueMarker(s.channel, s.ts), since, login, ctx.deadline)
    if (!found.ok) return fail(found.error)
    if (found.issue) return created(found.issue, withStatus())
    if (!s.fields || s.decision?.action !== 'create') return fail('Issue の決定内容がありません')
    let body: string
    try {
      body = buildIssueBody(s, s.decision)
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error))
    }
    // 向き先のラベルは無ければ作る（作り直しても害は無い）。作れなければ付けずに起票し、理由を知らせる（ラベルで受け付けを止めない）
    let fields = s.fields
    if (fields.base) {
      if (!renew()) return out(ERROR_LEASE_LOST, true)
      const label = BASE_LABEL_PREFIX + fields.base
      const made = await ensureBaseLabel(rt.gh, repo, label, ctx.deadline)
      // 呼び出しの途中で締め切りが来た（timeout で切られた）ときも、ラベルの失敗ではなく締め切りとして次の回へ回す。
      // ラベル無しで起票へ進むと、起票者が選んだ向き先が理由も無く落ちる
      if (made.stderr === ERROR_DEADLINE || Date.now() >= ctx.deadline) return out(ERROR_DEADLINE, true)
      if (made.code !== 0) {
        warning = maskSecrets(BASE_LABEL_FAILED.replace('{label}', label).replace('{error}', made.stderr))
        fields = withoutBase(fields)
      }
    }
    if (
      !setInflight(rt.db, token, s.id, { owner: selfIdentity(), child: null, at: now(), deadConfirmedAt: null }, now())
    )
      return out(ERROR_LEASE_LOST, true)
    // pollにも独立したrunディレクトリを割り当て、古い持ち主が新しい本文を消せないようにする。
    const bodyRunId = randomUUID()
    if (registerRun(rt.db, token, bodyRunId, now()) === null) return out(ERROR_LEASE_LOST, true)
    const backlog = withStatus()
    const dir = join(rt.paths.runsDir, bodyRunId)
    const file = join(dir, `issue-${s.id}.md`)
    try {
      writeAtomic(file, body)
      if (!renew()) return out(ERROR_LEASE_LOST, true)
      const title = [...neutralizeMentions(maskSecrets(s.fields.title))]
      const result = await createIssue(
        rt.gh,
        repo,
        {
          title:
            title.length > MAX_TITLE_CHARS
              ? title.slice(0, MAX_TITLE_CHARS - 1).join('') + TITLE_ELLIPSIS
              : title.join(''),
          bodyFile: file,
          labels: issueLabels(fields, backlog),
        },
        ctx.deadline,
        (child) => setInflightChild(rt.db, s.id, process.pid, child),
      )
      if (!result.ok) return fail(result.error)
      return created(result, backlog)
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error))
    } finally {
      rmSync(dir, { recursive: true, force: true })
      forgetRun(rt.db, bodyRunId)
    }
  }
  if (!DRIVEN_STATES.includes(s.state)) return out()
  if (!countAttempt()) return changed()
  let text = ''
  // 質問への回答は asking を通って waiting になる（ask と同じく、返信を待って次の回を数える）
  const answer: AnswerContent | null = s.decision?.action === 'answer' ? s.decision : null
  if (s.state === 'asking') {
    if (answer) text = answerText(answer, mentionPrefix(rt.config))
    else if (s.decision?.action === 'ask') text = `${escapeMrkdwn(s.decision.message)}\n\n${MSG_QUESTION_FOOTER}`
    else return fail('質問の決定内容がありません')
  } else if (s.state === 'closing') {
    if (s.decision?.action !== 'close') return fail('締めの決定内容がありません')
    // 回答の上限に達して閉じるときは、担当者にメンションして人へ渡す
    text =
      s.rounds >= MAX_ANSWER_ROUNDS
        ? `${escapeMrkdwn(s.decision.message)}\n\n${mentionPrefix(rt.config)}${MSG_CLOSE_HANDOFF.replace('{n}', String(MAX_ANSWER_ROUNDS))}`
        : escapeMrkdwn(s.decision.message)
  } else if (s.state === 'notifying') {
    if (!s.issueUrl) return fail('Issue URL がありません')
    // 聞き返したうえで時間切れでなければ、答えをもとに作っている
    text = (s.timedOutAt ? MSG_CREATED_TIMEOUT : s.rounds > 0 ? MSG_CREATED_ANSWERED : MSG_CREATED).replace(
      '{url}',
      s.issueUrl,
    )
  } else if (s.state === 'rejecting')
    text = MSG_REJECTED.replace('{problems}', escapeMrkdwn(s.problems.join(PROBLEM_SEPARATOR)))
  if (!renew()) return out(ERROR_LEASE_LOST, true)
  const result = await postThread(rt.slack, s.channel, s.ts, mention + text, ctx.deadline)
  if (!result.ok) return fail(result.error)
  const done = success(
    s.state === 'asking'
      ? { state: 'waiting', rounds: s.rounds + 1, lastQuestionTs: result.ts, askedAt: now(), decision: null }
      : s.state === 'notifying'
        ? { state: 'created' }
        : s.state === 'closing'
          ? { state: 'closed', decision: null }
          : { state: 'rejected' },
  )
  // FAQ は根拠のドキュメントを示せた回答だけ残す（根拠の無い回答とスレッドの文を、次の回答の材料に混ぜない）
  if (answer && answer.sources.length && !done.error && s.fields) {
    const question = s.transcript.filter((e) => e.from === 'human').at(-1)?.text ?? s.fields.body
    try {
      appendFaq(rt.home, {
        at: now(),
        repo,
        questionKind: s.fields.questionKind ?? '',
        question,
        answer: answer.message,
        sources: answer.sources,
        permalink: s.permalink,
      })
    } catch {
      // FAQ は回答の助けにすぎない。投稿は済んでいるので、書けなくても処理の結果は変えない
    }
  }
  return done
}
// 回答の本文。根拠の permalink を並べ、根拠が無ければ担当者にメンションし、提案なら起票の案内を足す
const answerText = (d: AnswerContent, groupMention: string): string =>
  [
    escapeMrkdwn(d.message),
    d.links.length
      ? MSG_ANSWER_SOURCES.replace('{links}', d.links.map((l) => `• ${l}`).join('\n'))
      : `${groupMention}${MSG_ANSWER_NO_SOURCE}`,
    ...(d.proposeIssue ? [MSG_ANSWER_PROPOSE] : []),
    MSG_ANSWER_FOOTER,
  ].join('\n\n')
export const driveItem = async (ctx: DriveContext, s: Submission): Promise<DriveOutcome[]> => {
  const results: DriveOutcome[] = []
  let current = s
  for (let i = 0; i < 3 && DRIVEN_STATES.includes(current.state); i++) {
    const r = await driveOne(ctx, current)
    results.push(r)
    if (r.error || r.stop) break
    const next = getSubmission(ctx.rt.db, s.id)
    if (!next || next.state === current.state) break
    current = next
  }
  return results
}
export const driveAll = async (ctx: DriveContext): Promise<DriveOutcome[]> => {
  const results: DriveOutcome[] = []
  for (const s of listByStates(ctx.rt.db, DRIVEN_STATES)) {
    const next = await driveItem(ctx, s)
    results.push(...next)
    if (next.some((r) => r.stop)) break
  }
  return results
}
