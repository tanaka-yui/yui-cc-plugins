import { statusOfEvent } from './auto-comment.ts'
import { AUTO_GITHUB_PAGE_SIZE, AUTO_TIMELINE_MAX_PAGES, readGithub } from './auto-github.ts'
import { readJson } from './fs.ts'
import { asArray, asObject, asString } from './json.ts'
import { STATUS_LABELS } from './status.ts'

import type { AutoConfig } from './auto-config.ts'

// slack-issue-intake の lib/defaults.ts の写し。scripts/check-shared-contracts.mjs が一致を確かめる
export const INTAKE_SPEC_MARKER_PREFIX = 'slack-issue-intake:spec-ready'
export const INTAKE_SPEC_CANCEL_MARKER_PREFIX = 'slack-issue-intake:spec-ready-cancel'
// 印のコメントを信じる書き手（公開リポジトリでは誰でもコメントできるため）
const TRUSTED_ASSOCIATIONS: readonly string[] = ['OWNER', 'MEMBER', 'COLLABORATOR']
const JUDGED_SLUG = STATUS_LABELS.find((label) => label.name === statusOfEvent('judged'))?.slug ?? ''
const JUDGED_MARKER = new RegExp(`^<!-- orca-auto:${JUDGED_SLUG}:([1-9][0-9]*):judged -->$`)
// 仕様待ち（needs-spec）の印。判定の印と同じく、intake の合意の起点になる
const NEEDS_SPEC_SLUG = STATUS_LABELS.find((label) => label.name === statusOfEvent('needs-spec'))?.slug ?? ''
const NEEDS_SPEC_MARKER = new RegExp(`^<!-- orca-auto:${NEEDS_SPEC_SLUG}:([1-9][0-9]*):needs-spec -->$`)
// 合意の起点になる印（判定か仕様待ち）
const BASE_MARKERS: readonly RegExp[] = [JUDGED_MARKER, NEEDS_SPEC_MARKER]
const isBaseMarker = (line: string): boolean => BASE_MARKERS.some((marker) => marker.test(line))
// orca の印（事象を問わない）。世代を読む
const ORCA_MARKER = /^<!-- orca-auto:[^:\s]+:([1-9][0-9]*):[^:\s]+ -->$/
const generationOf = (line: string, marker: RegExp): number => Number(marker.exec(line)?.[1] ?? 0)

// intake の印の読み取りの結果。null は読めない、'capped' は上限のページまで満杯で全件と言えない
export type IntakeRead = boolean | 'capped' | null

// 並びは GitHub の一覧の順（古い順）
export type IssueComment = { body: string; login: string; association: string }

// 空でない最後の行だけを読む（本文の途中に引用された印を信じない）
const lastLine = (body: string): string =>
  body
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .at(-1)
    ?.trim() ?? ''
// 接頭辞は ready が cancel の前半と重なるので、':' まで含めて比べる
const specMarker = (line: string, prefix: string): string | null => {
  const head = `<!-- ${prefix}:`
  if (!line.startsWith(head) || !line.endsWith(' -->')) return null
  const parts = line.slice(head.length, -' -->'.length).split(':')
  return parts.length === 2 && parts.every(Boolean) ? parts.join(':') : null
}

// 最新の判定（または仕様待ち）のコメントより後に intake の spec-ready の印があり、
// 同じ合意の cancel がその後に無ければ true。
// 印の後に判定より新しい世代の orca の印があれば、その印は拾い直した世代で使い終えている（古い世代の印は数えない）
export const intakeReturnedFrom = (comments: IssueComment[], trustedLogins: readonly string[]): boolean => {
  const logins = trustedLogins.map((login) => login.toLowerCase())
  const lines = comments.map((comment) =>
    TRUSTED_ASSOCIATIONS.includes(comment.association) || logins.includes(comment.login.toLowerCase())
      ? lastLine(comment.body)
      : '',
  )
  const judged = lines.findLastIndex(isBaseMarker)
  if (judged < 0) return false
  const generation = generationOf(lines[judged] ?? '', ORCA_MARKER)
  return lines.some((line, i) => {
    const agreement = i > judged ? specMarker(line, INTAKE_SPEC_MARKER_PREFIX) : null
    return (
      agreement !== null &&
      !lines
        .slice(i + 1)
        .some(
          (later) =>
            specMarker(later, INTAKE_SPEC_CANCEL_MARKER_PREFIX) === agreement ||
            generationOf(later, ORCA_MARKER) > generation,
        )
    )
  })
}

// コメントを全ページ読んで判定する。読めなければ null、上限のページまで満杯なら（終わりを確かめられないので）'capped'
export const intakeReturned = (repo: string, number: number, trustedLogins: readonly string[]): IntakeRead => {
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
    if (rows.length < AUTO_GITHUB_PAGE_SIZE) return intakeReturnedFrom(comments, trustedLogins)
  }
  return 'capped'
}

// intake の設定の github.login を集める。読めない設定は飛ばす
export const intakeLogins = (config: AutoConfig): string[] => [
  ...new Set(
    config.intakeConfigs.flatMap((path) => {
      const login = asString(asObject(asObject(readJson(path))?.github)?.login)
      return login ? [login] : []
    }),
  ),
]
