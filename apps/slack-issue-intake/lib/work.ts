import { downloadFiles, resolveFiles } from './attachments.ts'
import { cachedUserName, saveUserName, transition } from './db.ts'
import {
  CATEGORY_KEYS,
  ERROR_LEASE_LOST,
  ERROR_THREAD_NOT_FOUND,
  MAX_ACTION_ATTEMPTS,
  MAX_ANSWER_ROUNDS,
  MAX_ITEMS_PER_RUN,
  MAX_QUESTION_ROUNDS,
  MSG_ANSWER_PROPOSE,
  QUESTION_KIND_KEYS,
  SPEC_STATUSES,
} from './defaults.ts'
import { stopError } from './drive.ts'
import { readJson } from './fs.ts'
import { asArray, asObject, asString } from './json.ts'
import { workKnowledge } from './knowledge.ts'
import { maskSecrets } from './secrets.ts'
import { fetchReplies, userInfoName } from './slack-api.ts'
import { messageText } from './slack-text.ts'

import { join } from 'node:path'

import type { WorkAttachment } from './attachments.ts'
import type { Submission } from './db.ts'
import type { DriveContext } from './drive.ts'
import type { WorkKnowledge } from './knowledge.ts'
import type { RunPaths } from './paths.ts'
import type { SlackFailure } from './slack-api.ts'
import type { SpecWorkItem } from './spec-work.ts'
import type { Category, CategoryKey, Priority, QuestionKindKey, TranscriptEntry } from './types.ts'
export type WorkThreadEntry = {
  from: 'bot' | 'human'
  name: string | null
  text: string
  attachments: WorkAttachment[]
}
export type WorkItem = {
  id: number
  kind: 'new' | 'answered' | 'timed_out'
  mustCreate: boolean
  // 質問のときだけ意味を持つ。roundsAsked / maxRounds は質問では回答した回数と回答の上限
  mustClose: boolean
  questionKind: QuestionKindKey | null
  issueProposed: boolean
  knowledge: WorkKnowledge | null
  roundsAsked: number
  maxRounds: number
  title: string
  category: Category
  categoryKey: CategoryKey
  priority: Priority
  reporter: string | null
  body: string
  attachments: WorkAttachment[]
  thread: WorkThreadEntry[]
}
// specs は spec talk の材料（lib/spec-work.ts）。0.16 以前の work.json には無い
export type WorkFile = { runId: string; createdAt: string; items: WorkItem[]; specs: SpecWorkItem[] }
export type BuildResult = {
  work: WorkFile
  skipped: Array<{ id: number; reason: string }>
  failed: number[]
  stop: string | null
}
export type SlackNames = {
  // Slack の名前（キャッシュ → users.info）。見えない人は name が null
  name: (id: string | null) => Promise<{ ok: true; name: string | null } | SlackFailure>
  // 本文のメンションを @名前 にし、秘密を伏せる
  mentions: (text: string) => Promise<{ ok: true; text: string } | SlackFailure>
}
// buildWork と buildSpecWork（lib/spec-work.ts）が共有する、名前の引き方とメンションの置き換え
export const slackNames = (ctx: DriveContext): SlackNames => {
  const { rt } = ctx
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
  return { name, mentions }
}
export const buildWork = async (
  ctx: DriveContext,
  candidates: Submission[],
  runId: string,
  run: RunPaths,
): Promise<BuildResult> => {
  const { rt, token } = ctx
  const result: BuildResult = {
    work: { runId, createdAt: ctx.now().toISOString(), items: [], specs: [] },
    skipped: [],
    failed: [],
    stop: null,
  }
  const skip = (submission: Submission, error: string): void => {
    const attempts = submission.attempts + 1
    const failed = attempts >= MAX_ACTION_ATTEMPTS
    if (
      !transition(
        rt.db,
        token,
        submission.id,
        submission.state,
        {
          attempts,
          lastError: maskSecrets(error),
          ...(failed ? { state: 'failed', failedFrom: submission.state } : {}),
        },
        ctx.now().toISOString(),
      )
    ) {
      result.stop = ERROR_LEASE_LOST
      return
    }
    if (failed) result.failed.push(submission.id)
    else result.skipped.push({ id: submission.id, reason: maskSecrets(error) })
    if (stopError(error)) result.stop = error
  }
  const { name, mentions } = slackNames(ctx)
  candidateLoop: for (const s of candidates) {
    if (result.work.items.length >= MAX_ITEMS_PER_RUN) break
    const replies = await fetchReplies(rt.slack, s.channel, s.ts, null, ctx.deadline)
    if (!replies.ok) {
      if (replies.error === ERROR_THREAD_NOT_FOUND) {
        if (
          !transition(
            rt.db,
            token,
            s.id,
            s.state,
            { state: 'failed', failedFrom: s.state, lastError: ERROR_THREAD_NOT_FOUND },
            ctx.now().toISOString(),
          )
        ) {
          result.stop = ERROR_LEASE_LOST
          break
        }
        result.failed.push(s.id)
        continue
      }
      skip(s, replies.error)
      if (result.stop) break
      continue
    }
    if (!s.fields || !['new', 'answered', 'timed_out'].includes(s.state)) continue
    const transcript: TranscriptEntry[] = []
    for (const m of replies.messages) {
      const userId = asString(m.user)
      const own = m.bot_id === rt.config.slack.botId || userId === rt.config.slack.botUserId
      if (!own && (m.bot_id || !userId)) continue
      const files = await resolveFiles(rt.slack, m, ctx.deadline)
      if (!files.ok) {
        skip(s, files.error)
        if (result.stop) break candidateLoop
        continue candidateLoop
      }
      const author = own ? { ok: true as const, name: null } : await name(userId)
      if (!author.ok) {
        skip(s, author.error)
        if (result.stop) break candidateLoop
        continue candidateLoop
      }
      const text = await mentions(messageText(m).text)
      if (!text.ok) {
        skip(s, text.error)
        if (result.stop) break candidateLoop
        continue candidateLoop
      }
      const previous = s.transcript.find((e) => e.userId === userId)?.name ?? null
      transcript.push({
        ts: asString(m.ts) ?? '',
        from: own ? 'bot' : 'human',
        userId,
        name: author.name ?? previous,
        text: text.text,
        files: files.files,
      })
    }
    const files = await resolveFiles(rt.slack, s.raw, ctx.deadline)
    if (!files.ok) {
      skip(s, files.error)
      if (result.stop) break
      continue
    }
    const reporter = await name(s.reporterId)
    if (!reporter.ok) {
      skip(s, reporter.error)
      if (result.stop) break
      continue
    }
    const body = await mentions(s.fields.body)
    if (!body.ok) {
      skip(s, body.error)
      if (result.stop) break
      continue
    }
    const reporterName = reporter.name ?? s.reporterName
    if (
      !transition(
        rt.db,
        token,
        s.id,
        s.state,
        { transcript, files: files.files, reporterName, attempts: 0, lastError: null },
        ctx.now().toISOString(),
      )
    ) {
      result.stop = ERROR_LEASE_LOST
      break
    }
    const dir = join(run.filesDir, String(s.id))
    let index = 1
    const attachments = await downloadFiles(rt.slack, files.files, dir, index, ctx.deadline)
    index += files.files.length
    const thread: WorkThreadEntry[] = []
    for (const e of transcript) {
      const attachments = await downloadFiles(rt.slack, e.files, dir, index, ctx.deadline)
      index += e.files.length
      thread.push({ from: e.from, name: e.name, text: e.text, attachments })
    }
    const questionKind = s.fields.questionKind
    result.work.items.push({
      id: s.id,
      kind: s.state as WorkItem['kind'],
      mustCreate: !questionKind && (s.state === 'timed_out' || s.rounds >= MAX_QUESTION_ROUNDS),
      mustClose: Boolean(questionKind) && s.rounds >= MAX_ANSWER_ROUNDS,
      questionKind: questionKind ? QUESTION_KIND_KEYS[questionKind] : null,
      issueProposed:
        Boolean(questionKind) && transcript.some((e) => e.from === 'bot' && e.text.includes(MSG_ANSWER_PROPOSE)),
      knowledge: questionKind ? workKnowledge(rt.home, s.repo ?? rt.config.defaultRepo, ctx.now()) : null,
      roundsAsked: s.rounds,
      maxRounds: questionKind ? MAX_ANSWER_ROUNDS : MAX_QUESTION_ROUNDS,
      title: s.fields.title,
      category: s.fields.category,
      categoryKey: CATEGORY_KEYS[s.fields.category],
      priority: s.fields.priority,
      reporter: reporterName,
      body: body.text,
      attachments,
      thread,
    })
  }
  return result
}
export const readWork = (file: string): WorkFile | null => {
  const raw = asObject(readJson(file))
  if (!raw || !asString(raw.runId) || !asString(raw.createdAt) || !asArray(raw.items)) return null
  for (const value of asArray(raw.items) ?? []) {
    const item = asObject(value)
    if (
      !item ||
      typeof item.id !== 'number' ||
      !Number.isSafeInteger(item.id) ||
      !['new', 'answered', 'timed_out'].includes(asString(item.kind) ?? '') ||
      typeof item.mustCreate !== 'boolean' ||
      typeof item.mustClose !== 'boolean'
    )
      return null
  }
  const specs = raw.specs === undefined ? [] : asArray(raw.specs)
  if (!specs) return null
  for (const value of specs) {
    const spec = asObject(value)
    const issue = asObject(spec?.issue)
    const latest = asObject(spec?.latestMention)
    if (
      !spec ||
      !issue ||
      !latest ||
      typeof latest.text !== 'string' ||
      (latest.name !== null && typeof latest.name !== 'string') ||
      !asString(spec.key) ||
      !SPEC_STATUSES.some((s) => s === spec.status) ||
      !asString(issue.repo) ||
      typeof issue.number !== 'number' ||
      !Number.isSafeInteger(issue.number) ||
      typeof issue.title !== 'string' ||
      typeof issue.body !== 'string' ||
      !asArray(spec.thread) ||
      typeof spec.latestFromApprover !== 'boolean' ||
      typeof spec.mustEnd !== 'boolean'
    )
      return null
  }
  return JSON.parse(JSON.stringify({ ...raw, specs })) as WorkFile
}
