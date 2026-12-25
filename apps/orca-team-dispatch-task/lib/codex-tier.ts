import { log } from './cli.ts'
import { isSol, solTier } from './config.ts'
import { asString, get, type Json } from './json.ts'
import { run } from './sys.ts'

import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'

import type { SolTier } from './config.ts'

// workers.json から起動し直すときも、記録に無い速度を後付けしない。
export const workerTier = (role: Json | undefined): SolTier | undefined =>
  isSol(asString(get(role, 'agent')) ?? '', asString(get(role, 'model')) ?? '')
    ? solTier(asString(get(role, 'service_tier')) ?? '')
    : undefined

const writeConfig = (fd: number, text: string): void => {
  const bytes = Buffer.from(text)
  for (let offset = 0; offset < bytes.length; ) {
    const count = writeSync(fd, bytes, offset, bytes.length - offset, offset)
    if (!count) throw new Error('incomplete write')
    offset += count
  }
  ftruncateSync(fd, bytes.length)
}

const marker =
  /^# orca-team-dispatch-task temporary pid=([1-9]\d*) original=(directory|file|tracked) tier=(fast|ultrafast)\nservice_tier = "\3"\n/
const exited = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

// worker-start を待つ親が強制終了すると finally は動かない。次の起動で、作成元の終了と
// 内容の完全一致を確認できた設定だけを戻す。起動が重なったときやユーザーの編集には触れない。
export const recoverWorkerTier = (path: string): void => {
  if (!isAbsolute(path)) return
  const dir = join(path, '.codex')
  const file = join(dir, 'config.toml')
  let fd: number | undefined
  try {
    if (!lstatSync(join(path, '.git'), { throwIfNoEntry: false })?.isFile()) return
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return
    const existing = lstatSync(file, { throwIfNoEntry: false })
    if (!existing?.isFile() || existing.nlink !== 1) return
    const content = readFileSync(file)
    const match = marker.exec(content.toString())
    if (!match || !exited(Number(match[1]))) return
    const tracked = match[2] === 'tracked'
    const git = run('git', [
      '-C',
      path,
      ...(tracked ? ['cat-file', 'blob', 'HEAD:.codex/config.toml'] : ['ls-tree', 'HEAD', '--', '.codex/config.toml']),
    ])
    if (git.rc !== 0 || (!tracked && git.stdout) || !content.equals(Buffer.from(match[0] + git.stdout))) return
    fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW)
    if (fstatSync(fd).ino !== existing.ino || !readFileSync(fd).equals(content)) return
    if (tracked) writeConfig(fd, git.stdout)
    else unlinkSync(file)
    if (match[2] === 'directory' && readdirSync(dir).length === 0) rmdirSync(dir)
    log('codex', `restored ${file} after an interrupted launch`)
  } catch (error) {
    log('codex', `cannot check ${file} after startup (${error instanceof Error ? error.message : String(error)})`)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Orca 1.4.313 の worker-start が渡せるのは model と推論の effort だけ。
// Codex が起動時に読む worktree の設定にだけ速度を置く。別の起動と共有する ~/.codex は触らない。
export const withWorkerTier = <T>(path: string, tier: SolTier | undefined, start: () => T): T => {
  recoverWorkerTier(path)
  if (!tier) return start()
  const warn = (message: string): void => log('codex', `service_tier=${tier}: ${message}`)
  if (!path) {
    warn("no local worktree, using the host's Codex settings")
    return start()
  }
  const dir = join(path, '.codex')
  const file = join(dir, 'config.toml')
  let createdDir = false
  let original: string | null = null
  let fd: number | undefined
  let content = ''
  try {
    try {
      if (!isAbsolute(path) || !lstatSync(join(path, '.git')).isFile())
        throw new Error('expected a local linked worktree')
      const folder = lstatSync(dir, { throwIfNoEntry: false })
      if (!folder) {
        mkdirSync(dir)
        createdDir = true
      } else if (!folder.isDirectory()) throw new Error(`${dir} is not a directory`)
      const existing = lstatSync(file, { throwIfNoEntry: false })
      const kind = existing ? 'tracked' : createdDir ? 'directory' : 'file'
      content = `# orca-team-dispatch-task temporary pid=${process.pid} original=${kind} tier=${tier}\nservice_tier = "${tier}"\n`
      if (existing) {
        // 既存の設定は HEAD と同じ通常ファイルだけ。速度を指定済みのプロジェクトを優先する。
        if (!existing.isFile() || existing.nlink !== 1) throw new Error(`leaving ${file} untouched`)
        const head = run('git', ['-C', path, 'cat-file', 'blob', 'HEAD:.codex/config.toml'])
        if (head.rc !== 0 || /\bservice_tier\b/.test(head.stdout)) throw new Error(`leaving ${file} untouched`)
        original = head.stdout
        content += original
      }
      const flags = constants.O_RDWR | constants.O_NOFOLLOW
      fd = openSync(file, existing ? flags : flags | constants.O_CREAT | constants.O_EXCL, 0o600)
      if (existing && (fstatSync(fd).ino !== existing.ino || !readFileSync(fd).equals(Buffer.from(original ?? '')))) {
        closeSync(fd)
        fd = undefined
        throw new Error(`${file} changed before startup`)
      }
      writeConfig(fd, content)
    } catch (error) {
      warn(`using the host's Codex settings (${error instanceof Error ? error.message : String(error)})`)
    }
    return start()
  } finally {
    // 起動に失敗した場合も戻す。worker が書き換えていたら消さない。
    try {
      if (fd !== undefined) {
        if (
          !lstatSync(dir).isDirectory() ||
          lstatSync(file).ino !== fstatSync(fd).ino ||
          readFileSync(file, 'utf8') !== content
        ) {
          warn(`${file} changed during startup, leaving it untouched`)
        } else if (original === null) unlinkSync(file)
        else writeConfig(fd, original)
      }
      if (createdDir && lstatSync(dir).isDirectory() && readdirSync(dir).length === 0) rmdirSync(dir)
    } catch (error) {
      warn(`check ${file} after startup (${error instanceof Error ? error.message : String(error)})`)
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }
}
