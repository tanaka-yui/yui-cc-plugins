import {
  FAQ_MAX_ENTRIES,
  FAQ_TEXT_MAX_CHARS,
  GITHUB_BLOB_URL,
  KNOWLEDGE_CLAUDE_BIN,
  KNOWLEDGE_CLAUDE_ENV,
  KNOWLEDGE_CLAUDE_TIMEOUT_MS,
  KNOWLEDGE_CLONE_TIMEOUT_MS,
  KNOWLEDGE_CODE_EXTENSIONS,
  KNOWLEDGE_CODE_MAX_FILES,
  KNOWLEDGE_CODE_MAX_TOTAL_BYTES,
  KNOWLEDGE_CODE_SECRET_PATTERN,
  KNOWLEDGE_CODE_SKIP_DIRS,
  KNOWLEDGE_COMMIT_PATTERN,
  KNOWLEDGE_DOC_EXTENSIONS,
  KNOWLEDGE_DROP,
  KNOWLEDGE_ERRORS,
  KNOWLEDGE_FILES,
  KNOWLEDGE_GIT_BIN,
  KNOWLEDGE_GIT_TIMEOUT_MS,
  KNOWLEDGE_INDEX_TEXT,
  KNOWLEDGE_MAX_BUFFER,
  KNOWLEDGE_MAX_FILE_BYTES,
  KNOWLEDGE_MAX_FILES,
  KNOWLEDGE_MAX_TOTAL_BYTES,
  KNOWLEDGE_OVERVIEW_MAX_CHARS,
  KNOWLEDGE_PROMPT,
  KNOWLEDGE_SETTING_SOURCES,
  KNOWLEDGE_STALE_DAYS,
  KNOWLEDGE_TEXT_MAX_CHARS,
  KNOWLEDGE_TOOLS,
  MSG_KNOWLEDGE_CODE_TRUNCATED,
  MSG_KNOWLEDGE_EMPTY,
  MSG_KNOWLEDGE_FAILED,
} from './defaults.ts'
import { ensurePrivateDir, readJson, writeAtomic, writeJson } from './fs.ts'
import { truncate } from './issue-body.ts'
import { asArray, asObject, asString, parseJson } from './json.ts'
import { homePaths } from './paths.ts'
import { maskSecrets } from './secrets.ts'
import { makeCommand } from './workspace.ts'

import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { extname, isAbsolute, join, normalize, sep } from 'node:path'

import type { Json } from './json.ts'

// 仕様の索引（knowledge）の置き場所と読み方。作るのは buildKnowledge（setup・form・knowledge サブコマンド）、
// 読むのは collect（work.json に場所を書く）と無人の Claude（INDEX.md・docs/・code/・code-files.txt・faq.jsonl）、FAQ に足すのは回答の投稿

export type KnowledgeMeta = { commit: string; builtAt: string; files: string[] }
// work.json の質問の item に付ける。index・faq・docs・code は無ければ null。files は根拠に使えるドキュメントのパス。
// codeFiles は code/ に写したソースコードのパスの一覧（1 行 1 件のファイル）で、これも根拠に使える
export type WorkKnowledge = {
  repo: string
  index: string | null
  faq: string | null
  docs: string | null
  commit: string | null
  builtAt: string | null
  stale: boolean
  files: string[]
  code: string | null
  codeFiles: string | null
}
export type FaqEntry = {
  at: string
  repo: string
  questionKind: string
  question: string
  answer: string
  sources: string[]
  permalink: string
}

export const knowledgeDir = (home: string, repo: string): string =>
  join(homePaths(home).knowledgeDir, ...repo.split('/'))
export const knowledgeFile = (dir: string, name: keyof typeof KNOWLEDGE_FILES): string =>
  join(dir, KNOWLEDGE_FILES[name])

export const readKnowledgeMeta = (dir: string): KnowledgeMeta | null => {
  const o = asObject(readJson(knowledgeFile(dir, 'meta')))
  const commit = asString(o?.commit)
  const builtAt = asString(o?.builtAt)
  const files = asArray(o?.files)
  if (!commit || !builtAt || !files || files.some((f) => typeof f !== 'string')) return null
  return { commit, builtAt, files: files as string[] }
}

// ソースコードの写しまで作り終えた索引か（0.22 以前の索引には写しが無い）。meta.json は最後に書く
export const hasCodeCopy = (dir: string): boolean =>
  readKnowledgeMeta(dir) !== null &&
  existsSync(knowledgeFile(dir, 'code')) &&
  existsSync(knowledgeFile(dir, 'codeFiles'))

export const workKnowledge = (home: string, repo: string, now: Date): WorkKnowledge => {
  const dir = knowledgeDir(home, repo)
  const meta = readKnowledgeMeta(dir)
  const code = hasCodeCopy(dir)
  const existing = (name: keyof typeof KNOWLEDGE_FILES): string | null =>
    existsSync(knowledgeFile(dir, name)) ? knowledgeFile(dir, name) : null
  return {
    repo,
    index: meta ? existing('index') : null,
    faq: existing('faq'),
    docs: meta ? existing('docs') : null,
    commit: meta?.commit ?? null,
    builtAt: meta?.builtAt ?? null,
    stale: !meta || now.getTime() - Date.parse(meta.builtAt) > KNOWLEDGE_STALE_DAYS * 86_400_000,
    files: meta?.files ?? [],
    code: code ? knowledgeFile(dir, 'code') : null,
    codeFiles: code ? knowledgeFile(dir, 'codeFiles') : null,
  }
}

// code/ に写したソースコードのリポジトリ内のパス
export const codePaths = (knowledge: WorkKnowledge | null): string[] => {
  const file = knowledge?.codeFiles
  return file && existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
}

export const sourceLink = (repo: string, commit: string, path: string): string =>
  GITHUB_BLOB_URL.replace('{repo}', repo)
    .replace('{commit}', commit)
    .replace('{path}', path.split('/').map(encodeURIComponent).join('/'))

// 答えた質問を faq.jsonl に足す。件数の上限を超えたら古い順に捨てる。作り直し（buildKnowledge）では消さない
export const appendFaq = (home: string, entry: FaqEntry): void => {
  const file = knowledgeFile(knowledgeDir(home, entry.repo), 'faq')
  const text = (s: string): string => truncate(maskSecrets(s), FAQ_TEXT_MAX_CHARS)
  const line = JSON.stringify({
    ...entry,
    question: text(entry.question),
    answer: text(entry.answer),
    sources: entry.sources.map(maskSecrets),
  })
  const previous = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
  writeAtomic(file, `${[...previous, line].slice(-FAQ_MAX_ENTRIES).join('\n')}\n`)
}

// AI が作る索引の形（コードが検査したあとの値）
export type KnowledgeIndex = {
  overview: string
  topics: Array<{ name: string; files: string[] }>
  glossary: Array<{ term: string; meaning: string }>
  docs: Array<{ path: string; title: string; summary: string; topics: string[] }>
}
export type BuildResult =
  | {
      ok: true
      commit: string
      files: string[]
      dropped: Array<{ path: string; reason: string }>
      code: { files: number; dropped: number; truncated: number }
    }
  | { ok: false; error: string }

const run = (bin: string, args: string[], cwd: string | undefined, timeout: number) =>
  spawnSync(bin, args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: KNOWLEDGE_MAX_BUFFER,
  })
const text = (value: Json | undefined, max = KNOWLEDGE_TEXT_MAX_CHARS): string | null => {
  const s = asString(value)
  return s === null ? null : truncate(maskSecrets(s), max)
}
const strings = (value: Json | undefined): string[] | null => {
  const array = asArray(value)
  return array?.every((v) => typeof v === 'string') ? (array as string[]) : null
}
// AI が ./docs/a.md のように書いたパスは、先頭の ./ を外して docs/a.md として扱う
const repoPath = (path: string): string => path.replace(/^(?:\.\/)+/, '')
// claude の出力（--output-format json）から索引の JSON を取り出し、形を確かめる。文字列は maskSecrets を通す
export const parseIndex = (stdout: string): KnowledgeIndex | null => {
  const result = asString(asObject(parseJson(stdout))?.result)
  if (result === null) return null
  const start = result.indexOf('{')
  const end = result.lastIndexOf('}')
  const o = asObject(start >= 0 && end > start ? parseJson(result.slice(start, end + 1)) : null)
  const overview = text(o?.overview, KNOWLEDGE_OVERVIEW_MAX_CHARS)
  const topics = asArray(o?.topics)
  const glossary = asArray(o?.glossary)
  const docs = asArray(o?.docs)
  if (overview === null || !topics || !glossary || !docs) return null
  const index: KnowledgeIndex = { overview, topics: [], glossary: [], docs: [] }
  for (const t of topics) {
    const name = text(asObject(t)?.name)
    const files = strings(asObject(t)?.files)
    if (name === null || !files) return null
    index.topics.push({ name, files: files.map(repoPath) })
  }
  for (const g of glossary) {
    const term = text(asObject(g)?.term)
    const meaning = text(asObject(g)?.meaning)
    if (term === null || meaning === null) return null
    index.glossary.push({ term, meaning })
  }
  for (const d of docs) {
    const path = asString(asObject(d)?.path)
    const title = text(asObject(d)?.title)
    const summary = text(asObject(d)?.summary)
    const docTopics = strings(asObject(d)?.topics)
    if (path === null || title === null || summary === null || !docTopics) return null
    index.docs.push({ path: repoPath(path), title, summary, topics: docTopics.map((t) => text(t) ?? '') })
  }
  return index
}

// 写してよいファイルか。clone の中の通常のファイル（symlink でなく、realpath も clone の内側）で、拡張子が extensions にある
const checkFile = (
  root: string,
  path: string,
  extensions: readonly string[],
): { size: number } | { reason: string } => {
  const normalized = normalize(path)
  if (
    !path ||
    isAbsolute(path) ||
    normalized !== path ||
    normalized.split(sep).some((part) => part === '..' || part === '.git')
  )
    return { reason: KNOWLEDGE_DROP.path }
  const full = join(root, path)
  try {
    const stat = lstatSync(full)
    if (!stat.isFile() || !realpathSync(full).startsWith(realpathSync(root) + sep))
      return { reason: KNOWLEDGE_DROP.missing }
    if (!extensions.includes(extname(path).toLowerCase())) return { reason: KNOWLEDGE_DROP.ext }
    if (stat.size > KNOWLEDGE_MAX_FILE_BYTES) return { reason: KNOWLEDGE_DROP.size }
    return { size: stat.size }
  } catch {
    return { reason: KNOWLEDGE_DROP.missing }
  }
}

// git が追うソースコードを staging に写す。写したパスと、写さなかった数（truncated は上限を超えた分）を返す
const copyCode = (
  root: string,
  staging: string,
  tracked: string[],
): { files: string[]; dropped: number; truncated: number } => {
  const files: string[] = []
  let dropped = 0
  let truncated = 0
  let total = 0
  for (const path of tracked) {
    if (
      !KNOWLEDGE_CODE_EXTENSIONS.includes(extname(path).toLowerCase()) ||
      path.split('/').some((part) => KNOWLEDGE_CODE_SKIP_DIRS.includes(part))
    )
      continue
    const checked = checkFile(root, path, KNOWLEDGE_CODE_EXTENSIONS)
    // 一覧は 1 行 1 件なので、改行を含む名前は写さない
    if ('reason' in checked || path.includes('\n')) {
      dropped++
      continue
    }
    if (files.length >= KNOWLEDGE_CODE_MAX_FILES || total + checked.size > KNOWLEDGE_CODE_MAX_TOTAL_BYTES) {
      truncated++
      continue
    }
    const body = readFileSync(join(root, path), 'utf8')
    if (KNOWLEDGE_CODE_SECRET_PATTERN.test(body)) {
      dropped++
      continue
    }
    writeAtomic(join(staging, path), maskSecrets(body))
    files.push(path)
    total += checked.size
  }
  return { files, dropped, truncated }
}

const renderIndex = (repo: string, commit: string, builtAt: string, index: KnowledgeIndex): string => {
  const t = KNOWLEDGE_INDEX_TEXT
  return [
    t.heading.replace('{repo}', repo),
    t.built.replace('{commit}', commit).replace('{at}', builtAt),
    t.overview,
    index.overview,
    t.topics,
    index.topics.map((topic) => `- **${topic.name}**: ${topic.files.map((f) => `\`${f}\``).join(', ')}`).join('\n'),
    t.glossary,
    index.glossary.map((g) => `- **${g.term}**: ${g.meaning}`).join('\n'),
    t.docs,
    index.docs
      .map(
        (d) =>
          `### ${d.title}（\`${d.path}\`）\n\n${d.summary}${d.topics.length ? `\n\n${t.topicsLabel}: ${d.topics.join(', ')}` : ''}`,
      )
      .join('\n\n'),
  ].join('\n\n')
}

// リポジトリを浅く clone し、読み取りだけの claude -p にドキュメントの索引を作らせ、検査を通ったドキュメントとソースコードだけを写す。
// 古い docs/・code/ と置き換えるのは、新しい版を全部書けたあと。faq.jsonl には触れない。clone はいつも消す
export const buildKnowledge = (home: string, repo: string, ghPath: string, now: Date): BuildResult => {
  const tmp = homePaths(home).tmpDir
  ensurePrivateDir(tmp)
  const work = mkdtempSync(join(tmp, 'knowledge-'))
  const dir = knowledgeDir(home, repo)
  const staged: string[] = []
  const stage = (name: 'docs' | 'code'): string => {
    const path = join(dir, `${KNOWLEDGE_FILES[name]}.new-${randomUUID()}`)
    ensurePrivateDir(path)
    staged.push(path)
    return path
  }
  const swap = (name: 'docs' | 'code', path: string): void => {
    const current = knowledgeFile(dir, name)
    const old = join(dir, `${KNOWLEDGE_FILES[name]}.old-${randomUUID()}`)
    if (existsSync(current)) renameSync(current, old)
    renameSync(path, current)
    rmSync(old, { recursive: true, force: true })
  }
  try {
    const checkout = join(work, 'repo')
    const clone = run(
      ghPath,
      ['repo', 'clone', repo, checkout, '--', '--depth', '1'],
      undefined,
      KNOWLEDGE_CLONE_TIMEOUT_MS,
    )
    if (clone.status !== 0)
      return { ok: false, error: `${KNOWLEDGE_ERRORS.clone}: ${maskSecrets((clone.stderr ?? '').trim())}` }
    const head = run(KNOWLEDGE_GIT_BIN, ['-C', checkout, 'rev-parse', 'HEAD'], undefined, KNOWLEDGE_GIT_TIMEOUT_MS)
    const commit = (head.stdout ?? '').trim()
    if (head.status !== 0 || !KNOWLEDGE_COMMIT_PATTERN.test(commit))
      return { ok: false, error: KNOWLEDGE_ERRORS.commit }
    const tracked = run(KNOWLEDGE_GIT_BIN, ['-C', checkout, 'ls-files', '-z'], undefined, KNOWLEDGE_GIT_TIMEOUT_MS)
    if (tracked.status !== 0) return { ok: false, error: KNOWLEDGE_ERRORS.files }
    const claude = run(
      process.env[KNOWLEDGE_CLAUDE_ENV] || KNOWLEDGE_CLAUDE_BIN,
      [
        '-p',
        KNOWLEDGE_PROMPT,
        '--output-format',
        'json',
        '--tools',
        KNOWLEDGE_TOOLS,
        // 素の Read/Glob/Grep の許可は clone の外（ホームの鍵など）まで読ませるので、clone の中の読み取りだけを許す
        '--allowedTools',
        `Read(/${realpathSync(checkout)}/**)`,
        '--permission-mode',
        'dontAsk',
        '--strict-mcp-config',
        // clone の .claude/settings.json（hooks など）を読み込ませない。clone は信頼できないリポジトリの中身として扱う
        '--setting-sources',
        KNOWLEDGE_SETTING_SOURCES,
      ],
      checkout,
      KNOWLEDGE_CLAUDE_TIMEOUT_MS,
    )
    if (claude.error)
      return {
        ok: false,
        error:
          'code' in claude.error && claude.error.code === 'ETIMEDOUT'
            ? KNOWLEDGE_ERRORS.timeout
            : KNOWLEDGE_ERRORS.start,
      }
    if (claude.status !== 0) return { ok: false, error: KNOWLEDGE_ERRORS.claude }
    const parsed = parseIndex(claude.stdout ?? '')
    if (!parsed) return { ok: false, error: KNOWLEDGE_ERRORS.shape }
    const dropped: Array<{ path: string; reason: string }> = []
    const files: string[] = []
    let total = 0
    for (const path of new Set(parsed.docs.map((d) => d.path))) {
      const checked = checkFile(checkout, path, KNOWLEDGE_DOC_EXTENSIONS)
      const reason =
        'reason' in checked
          ? checked.reason
          : files.length >= KNOWLEDGE_MAX_FILES
            ? KNOWLEDGE_DROP.count
            : total + checked.size > KNOWLEDGE_MAX_TOTAL_BYTES
              ? KNOWLEDGE_DROP.total
              : null
      if (reason !== null || 'reason' in checked) {
        dropped.push({ path: maskSecrets(path), reason: reason ?? '' })
        continue
      }
      files.push(path)
      total += checked.size
    }
    const index: KnowledgeIndex = {
      overview: parsed.overview,
      topics: parsed.topics.map((t) => ({ ...t, files: t.files.filter((f) => files.includes(f)) })),
      glossary: parsed.glossary,
      docs: parsed.docs.filter(
        (d, i) => files.includes(d.path) && parsed.docs.findIndex((x) => x.path === d.path) === i,
      ),
    }
    ensurePrivateDir(dir)
    const docs = stage('docs')
    for (const path of files) writeAtomic(join(docs, path), maskSecrets(readFileSync(join(checkout, path), 'utf8')))
    const codeDir = stage('code')
    const code = copyCode(checkout, codeDir, (tracked.stdout ?? '').split('\0').filter(Boolean))
    const builtAt = now.toISOString()
    swap('docs', docs)
    swap('code', codeDir)
    writeAtomic(knowledgeFile(dir, 'codeFiles'), code.files.map((path) => `${path}\n`).join(''))
    writeJson(knowledgeFile(dir, 'indexJson'), index)
    writeAtomic(knowledgeFile(dir, 'index'), `${renderIndex(repo, commit, builtAt, index)}\n`)
    // meta.json は最後に書く（collect はこれを見て索引があるとみなし、commit で permalink を作る）
    writeJson(knowledgeFile(dir, 'meta'), { commit, builtAt, files })
    return { ok: true, commit, files, dropped, code: { ...code, files: code.files.length } }
  } finally {
    for (const path of staged) rmSync(path, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  }
}

// 設定のリポジトリの索引を順に作る。結果を 1 行ずつ log に、失敗を warn に出し、すべて作れたら true
export const buildRepos = (
  home: string,
  repos: readonly string[],
  ghPath: string,
  log: (line: string) => void,
  warn: (line: string) => void,
): boolean => {
  let ok = true
  for (const repo of repos) {
    const built = buildKnowledge(home, repo, ghPath, new Date())
    if (!built.ok) {
      ok = false
      warn(
        MSG_KNOWLEDGE_FAILED.replace('{repo}', repo)
          .replace('{error}', built.error)
          .replace('{knowledge}', makeCommand(home, 'knowledge')),
      )
      continue
    }
    for (const d of built.dropped) log(`dropped repo=${repo} path=${d.path} reason=${d.reason}`)
    log(`knowledge repo=${repo} files=${built.files.length} commit=${built.commit}`)
    log(`code repo=${repo} files=${built.code.files} dropped=${built.code.dropped}`)
    if (built.code.truncated)
      warn(MSG_KNOWLEDGE_CODE_TRUNCATED.replace('{repo}', repo).replace('{count}', String(built.code.truncated)))
    if (!built.files.length)
      warn(MSG_KNOWLEDGE_EMPTY.replace('{repo}', repo).replace('{knowledge}', makeCommand(home, 'knowledge')))
  }
  return ok
}
