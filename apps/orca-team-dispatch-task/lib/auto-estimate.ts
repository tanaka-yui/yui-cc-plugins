// 見積もり時間を超えた Issue の扱い（設計は docs/superpowers/specs/2026-12-05-estimate-overrun-design.md）。
//
// ★ **超えても止めない。**見積もり時間（判定の limitMinutes + 取り次ぎの余裕）を超えたら、今の状態を知らせて
//   続けるか止めるかを人に尋ねる。返事が無ければ見積もり時間ごとに知らせ直し、起点から 3 倍で止める
//   （レーンを永久には占有しない）。止めたら、変更があれば draft PR にして、状態と勧めを知らせる。
// ★ **状態と勧めは tick が事実から組み立てる。**AI を起こさない（固まった worker からは返事が来ないため）。
// ★ **Slack の答えは決まった語との完全一致だけ。**「続けないで」のような否定を取り違えないため。
import { AUTO_GITHUB_PAGE_SIZE, AUTO_TIMELINE_MAX_PAGES, github, readGithub } from './auto-github.ts'
import { autoRun as run } from './auto-paths.ts'
import { workerLastChange } from './awaiting.ts'
import { readJson } from './fs.ts'
import { asArray, asObject, asString, get, type JsonObject } from './json.ts'
import { repoTargets, roleWorktrees } from './multi-repo.ts'
import { STATUS_LABELS } from './status.ts'

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { IssueState, PrRef } from './auto-state.ts'
import type { IssueComment } from './intake-spec.ts'

// 起点から見積もり時間の何倍で、返事が無ければ止めるか
export const ESTIMATE_STOP_FACTOR = 3
// slack-issue-intake の lib/defaults.ts の REPLY_MARKER_PREFIX の写し（scripts/check-shared-contracts.mjs が照合する）
export const INTAKE_REPLY_MARKER_PREFIX = 'slack-issue-intake-reply'
const TRUSTED_ASSOCIATIONS: readonly string[] = ['OWNER', 'MEMBER', 'COLLABORATOR']
const IN_PROGRESS_SLUG = STATUS_LABELS.find((l) => l.slug === 'in-progress')?.slug ?? 'in-progress'

const STOP_WORDS: readonly string[] = [
  '止めて',
  '止める',
  '止めてください',
  'とめて',
  '中止',
  '中止して',
  'やめて',
  'stop',
]
const CONTINUE_WORDS: readonly string[] = [
  '続けて',
  '続ける',
  '続けてください',
  'つづけて',
  '継続',
  '継続して',
  'continue',
]

export type EstimateAnswer = 'stop' | 'continue'
export type EstimateDue = 'stop' | 'notice' | null

const minutes = (ms: number): number => Math.floor(ms / 60_000)
const estimateMs = (issue: Pick<IssueState, 'limitMinutes' | 'relayMinutes'>): number =>
  (issue.limitMinutes + issue.relayMinutes) * 60_000
// 見積もりを数える起点からの経過（ms）。起点が無ければ null
export const estimateElapsedMs = (
  issue: Pick<IssueState, 'estimateFrom' | 'startedAt'>,
  now: string,
): number | null => {
  const from = issue.estimateFrom ?? issue.startedAt
  return from ? Date.parse(now) - Date.parse(from) : null
}
// 今の経過ですること。止めるのは起点から 3 倍を超え、一度は知らせたとき。知らせるのはまだ書いていない回の境目を超えたとき
export const estimateDue = (
  issue: Pick<IssueState, 'estimateFrom' | 'startedAt' | 'estimateNotices' | 'limitMinutes' | 'relayMinutes'>,
  now: string,
): EstimateDue => {
  const elapsed = estimateElapsedMs(issue, now)
  const unit = estimateMs(issue)
  if (elapsed === null || unit <= 0) return null
  // 一度も知らせていなければ止めずに先に知らせる（尋ねないまま止めない。tick が長く止まっていたときなど）
  if (elapsed > unit * ESTIMATE_STOP_FACTOR && issue.estimateNotices > 0) return 'stop'
  return elapsed > unit * (issue.estimateNotices + 1) ? 'notice' : null
}
// 知らせに書く、次に知らせる経過と止める経過（分。実装を始めてから。「続けて」で起点が動いた分も足す）
export const estimateSchedule = (
  issue: Pick<IssueState, 'estimateFrom' | 'startedAt' | 'limitMinutes' | 'relayMinutes'>,
  notice: number,
): { nextMinutes: number; stopMinutes: number } => {
  const unit = issue.limitMinutes + issue.relayMinutes
  const offset =
    issue.estimateFrom && issue.startedAt ? minutes(Date.parse(issue.estimateFrom) - Date.parse(issue.startedAt)) : 0
  return {
    nextMinutes: offset + unit * Math.min(notice + 1, ESTIMATE_STOP_FACTOR),
    stopMinutes: offset + unit * ESTIMATE_STOP_FACTOR,
  }
}
// この世代で、最後に延ばしてから書いた見積もり超えの知らせの数（応答が届かずに書けたか分からなかった回を二度書かない）
export const estimateNoticesPosted = (comments: IssueComment[], generation: number): number => {
  const marks = comments.map((c) => lastLine(c.body))
  const extended = marks.lastIndexOf(`<!-- orca-auto:${IN_PROGRESS_SLUG}:${generation}:estimate-extended -->`)
  return marks
    .slice(extended + 1)
    .filter((m) => m === `<!-- orca-auto:${IN_PROGRESS_SLUG}:${generation}:over-estimate -->`).length
}
// 返信の本文から答えを読む。決まった語と完全一致したものだけ
export const parseEstimateAnswer = (text: string): EstimateAnswer | null => {
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s。、．，.,!！?？「」『』"'`]/g, '')
  if (STOP_WORDS.includes(normalized)) return 'stop'
  if (CONTINUE_WORDS.includes(normalized)) return 'continue'
  return null
}
const lines = (body: string): string[] => body.split(/\r?\n/)
const lastLine = (body: string): string =>
  lines(body)
    .filter((line) => line.trim())
    .at(-1)
    ?.trim() ?? ''
const replyId = (line: string): string | null => {
  const head = `<!-- ${INTAKE_REPLY_MARKER_PREFIX}:`
  if (!line.startsWith(head) || !line.endsWith(' -->')) return null
  const id = line.slice(head.length, -' -->'.length)
  return /^[^:\s]+:[^:\s]+$/.test(id) ? id : null
}
// intake の転記の本文（見出し・フェンス・添付の行・印を除いた部分）
export const relayedText = (body: string): string => {
  const rows = lines(body).filter((line) => line.trim())
  // 先頭は見出し、最後は印。フェンスの行と添付の件数の行は答えに含めない
  return rows
    .slice(1, -1)
    .filter((line) => !/^\s*(`{3,}|~{3,})/.test(line) && !/^添付が [0-9]+ 件あります/.test(line))
    .join('\n')
    .trim()
}
// この世代の最後の見積もり超えの知らせより後の、信じられる書き手の転記のうち、まだ使っていない最新の答え。
// 答えになっていない返信は飛ばす。使った返信まで遡ったら、それより前は見ない
export const latestEstimateAnswer = (
  comments: IssueComment[],
  generation: number,
  trustedLogins: readonly string[],
  used: string | null,
): { id: string; answer: EstimateAnswer } | null => {
  const logins = trustedLogins.map((login) => login.toLowerCase())
  const trusted = (c: IssueComment): boolean =>
    TRUSTED_ASSOCIATIONS.includes(c.association) || logins.includes(c.login.toLowerCase())
  const notice = `<!-- orca-auto:${IN_PROGRESS_SLUG}:${generation}:over-estimate -->`
  // 知らせの印は書き手を問わない（印を偽っても窓がずれるだけで、答えに使うのは信じられる書き手の返信だけ）
  const from = comments.findLastIndex((c) => lastLine(c.body) === notice)
  if (from < 0) return null
  for (const comment of comments.slice(from + 1).reverse()) {
    if (!trusted(comment)) continue
    const id = replyId(lastLine(comment.body))
    if (!id) continue
    if (id === used) return null
    const answer = parseEstimateAnswer(relayedText(comment.body))
    if (answer) return { id, answer }
  }
  return null
}
// Issue のコメントを全ページ読む（古い順）。読めない・上限のページまで満杯なら null
export const readIssueComments = (repo: string, number: number): IssueComment[] | null => {
  const comments: IssueComment[] = []
  for (let page = 1; page <= AUTO_TIMELINE_MAX_PAGES; page++) {
    const rows = asArray(
      readGithub([
        'api',
        '--method',
        'GET',
        `repos/${repo}/issues/${number}/comments?per_page=${AUTO_GITHUB_PAGE_SIZE}&page=${page}`,
      ]),
    )
    if (!rows) return null
    for (const value of rows) {
      const row = asObject(value)
      comments.push({
        body: asString(row?.body) ?? '',
        login: asString(asObject(row?.user)?.login) ?? '',
        association: asString(row?.author_association) ?? '',
      })
    }
    if (rows.length < AUTO_GITHUB_PAGE_SIZE) return comments
  }
  return null
}

const git = (dir: string, ...args: string[]) => run('git', ['-C', dir, ...args])
const count = (stdout: string): number => stdout.split('\n').filter((line) => line.trim()).length
// worktree の向き先からの変更（コミット数・変更したファイル数・未コミット数）。読めなければ null
const worktreeChanges = (dir: string, base: string): { commits: number; files: number; uncommitted: number } | null => {
  const commits = git(dir, 'rev-list', '--count', `refs/remotes/origin/${base}..HEAD`)
  const files = git(dir, 'diff', '--name-only', `refs/remotes/origin/${base}...HEAD`)
  if (commits.rc !== 0 || files.rc !== 0) return null
  const dirty = git(dir, 'status', '--porcelain')
  return {
    commits: Number(commits.stdout.trim()) || 0,
    files: count(files.stdout),
    uncommitted: dirty.rc === 0 ? count(dirty.stdout) : 0,
  }
}
// 役の worktree に作業の跡（向き先より進んだコミット、または未コミットの変更）があるか。
// 遠くのマシンの役・worktree を読めない役は見えないので、あるものとして数える（保守的。今までどおり failed で学ぶ）
export const roleShowsWork = (workers: JsonObject | null, checkout: string, role: string): boolean => {
  if (asString(get(workers, 'roles', role, 'environment'))) return true
  const worktrees = roleWorktrees(workers, checkout, role)
  if (!worktrees.length) return true
  const targets = repoTargets(workers, checkout)
  return worktrees.some((w) => {
    const base = targets.find((t) => t.repo === w.repo)?.integrationBranch ?? ''
    if (!w.worktreePath || !existsSync(w.worktreePath) || !base) return true
    const changes = worktreeChanges(w.worktreePath, base)
    return !changes || changes.commits > 0 || changes.uncommitted > 0
  })
}
export type EstimateFacts = {
  // コメントに書く事実の行
  facts: string[]
  // 最後に動いてからの分。読めなければ null
  idleMinutes: number | null
}
// tick が読める事実から今の状態を組み立てる。worktree はこのマシンの役のものだけ読む
export const estimateFacts = (issue: IssueState, checkout: string, now: string): EstimateFacts => {
  const facts: string[] = []
  const workers = asObject(readJson(join(issue.statusDir, 'workers.json')))
  const roles = asObject(get(workers, 'roles')) ?? {}
  const states = Object.keys(roles).map((role) => {
    const status = asString(get(readJson(join(issue.statusDir, 'roles', role, 'status.json')), 'status'))
    return `${role} は ${status || 'まだ報告なし'}`
  })
  if (states.length) facts.push(`役の状態: ${states.join('、')}`)
  const integration = asString(workers?.integration_role) ?? ''
  const record = asObject(get(roles, integration))
  const targets = repoTargets(workers, checkout)
  if (!record) facts.push('変更: まだ実装の段に入っていません')
  else if (asString(record.environment)) facts.push('変更: 遠くのマシンで動いているので数えていません')
  else
    for (const w of roleWorktrees(workers, checkout, integration)) {
      const repo = w.repo || issue.targets[0] || ''
      const base = targets.find((t) => t.repo === w.repo)?.integrationBranch ?? ''
      if (!w.worktreePath || !existsSync(w.worktreePath) || !base) {
        facts.push(`変更: ${repo} の作業場所を読めません`)
        continue
      }
      const changes = worktreeChanges(w.worktreePath, base)
      if (!changes) {
        facts.push(`変更: ${repo} のブランチを読めません`)
        continue
      }
      const { commits, files, uncommitted } = changes
      facts.push(
        `変更: ${repo} のブランチ ${w.branch} にコミット ${commits} 件・変更したファイル ${files} 件${uncommitted ? `（ほかに未コミットの変更 ${uncommitted} 件）` : ''}`,
      )
    }
  const last = workerLastChange(issue.statusDir)
  const idleMinutes = last > 0 ? Math.max(0, minutes(Date.parse(now) - last * 1000)) : null
  facts.push(idleMinutes === null ? '最後に動いた時刻: 読めません' : `最後に動いた時刻: ${idleMinutes} 分前`)
  return { facts, idleMinutes }
}
// 知らせの勧め。最後に動いてから停滞の時間以内なら続ける、超えていれば止める
export const noticeAdvice = (idleMinutes: number | null, stallMinutes: number): string =>
  idleMinutes === null
    ? '動きを読めません。Orca で worker の端末を見てから決めてください。'
    : idleMinutes <= stallMinutes
      ? `続ける（最後に動いてから ${idleMinutes} 分で、まだ進んでいます）`
      : `止める（${idleMinutes} 分動きがなく、途中で止まっている可能性があります）`
// 止めたときの勧め
export const stopAdvice = (prs: number, idleMinutes: number | null, stallMinutes: number): string => {
  const idle = idleMinutes !== null && idleMinutes > stallMinutes
  if (!prs)
    return `${idle ? 'worker が途中で止まっていた可能性があります。' : ''}変更はありませんでした。Issue の範囲を狭めるか書き方を見直してから Ready に戻してください。`
  return `${idle ? 'worker が途中で止まっていた可能性があります。' : 'まだ進んでいたので、作業が見積もりより大きかった可能性があります。'}AI に続けさせるときは Issue を Ready に戻してください（このブランチから続けます）。人が仕上げるときは draft PR を引き取ってください。`
}

// 止めたあと、統合する役のブランチが向き先より進んでいれば draft PR を作る（開いた PR があればそれを使う）。
// 呼ぶのは push のあと。読めない・作れない対象は飛ばして reasons に書く
export const openDraftPrs = (
  issue: IssueState,
  checkout: string,
  facts: string[],
): { prs: PrRef[]; reasons: string[] } => {
  const workers = asObject(readJson(join(issue.statusDir, 'workers.json')))
  const integration = asString(workers?.integration_role) ?? ''
  const targets = repoTargets(workers, checkout)
  const prs: PrRef[] = []
  const reasons: string[] = []
  for (const w of roleWorktrees(workers, checkout, integration)) {
    const repo = w.repo || issue.targets[0] || ''
    const base = targets.find((t) => t.repo === w.repo)?.integrationBranch ?? ''
    if (!repo || !base || !w.branch) continue
    const fetched = git(
      w.checkout,
      'fetch',
      'origin',
      `+refs/heads/${base}:refs/remotes/origin/${base}`,
      `+refs/heads/${w.branch}:refs/remotes/origin/${w.branch}`,
    )
    // origin に無いブランチ（push するコミットが無かった）は変更なし
    if (fetched.rc !== 0) continue
    const ahead = git(w.checkout, 'rev-list', '--count', `refs/remotes/origin/${base}..refs/remotes/origin/${w.branch}`)
    if (ahead.rc !== 0) {
      reasons.push(`${w.branch} の進みを読めません`)
      continue
    }
    if (ahead.stdout.trim() === '0') continue
    const listed = asArray(
      readGithub(['pr', 'list', '--repo', repo, '--head', w.branch, '--state', 'open', '--json', 'number,url']),
    )
    const open = asObject(listed?.[0])
    if (typeof open?.number === 'number' && typeof open.url === 'string') {
      prs.push({ repo, number: open.number, url: open.url })
      continue
    }
    const body = [
      `見積もり時間を超えて止めた ${issue.repo}#${issue.number} の途中の成果です。`,
      '',
      ...facts.map((f) => `- ${f}`),
    ].join('\n')
    const created = github([
      'pr',
      'create',
      '--draft',
      '--repo',
      repo,
      '--base',
      base,
      '--head',
      w.branch,
      '--title',
      `[WIP] ${[...issue.title].slice(0, 64).join('')}`,
      '--body',
      body,
    ])
    const url = [...created.stdout.matchAll(/https:\/\/\S+\/pull\/([0-9]+)/g)].at(-1)
    if (created.rc !== 0 || !url?.[1]) {
      reasons.push(`draft PR を作れません: ${repo} ${w.branch}`)
      continue
    }
    prs.push({ repo, number: Number(url[1]), url: url[0] })
  }
  return { prs, reasons }
}
