// worker の成果を親ブランチへ取り込む。資源は消さない。
// Usage: node orca-merge.ts --status-dir <d> [--allow-unreviewed | --not-used <reason>]
// Exit: 0 = merge 済み（冪等）/ 1 = 未 merge / 2 = 使用法エラー
// 続けて頼む light は、終わる前なら最後に報告された 1 回分を取り込む。何度でも打てる
import { die, log } from '../lib/cli.ts'
import { manualMail } from '../lib/dispatch.ts'
import { readJson, writeAtomic } from '../lib/fs.ts'
import { asArray, asString, get } from '../lib/json.ts'
import { receiptOk, recordOnly, runOrca, workerEnded } from '../lib/orca.ts'
import { isSplit, partOf, partState, stopState } from '../lib/parts.ts'
import { fetchTracking } from '../lib/remote-branch.ts'
import { currentRound } from '../lib/round.ts'
import { run, runNode } from '../lib/sys.ts'
import { plansOnly, settledPlan, weightOf } from '../lib/weight.ts'

import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const NAME = 'orca-merge'
const HERE = dirname(fileURLToPath(import.meta.url))
const value = (file: string, ...path: string[]): string => asString(get(readJson(file), ...path)) ?? ''
const git = (repo: string, ...args: string[]) => run('git', ['-C', repo, ...args])
const nonempty = (file: string): boolean => {
  try {
    return statSync(file).size > 0
  } catch {
    return false
  }
}
const persist = (
  file: string,
  valueToWrite: {
    merged: boolean
    reason?: string
    branch?: string
    base?: string
    not_used?: string
    round?: number
    head?: string
  },
): boolean => writeAtomic(file, `${JSON.stringify(valueToWrite)}\n`)
const stop = (statusDir: string, reason: string): number => {
  persist(join(statusDir, 'integration-result.json'), { merged: false, reason })
  log(NAME, reason)
  return 1
}

const received = (file: string, task: string, dispatch: string): boolean => {
  const entries = asArray(readJson(file))
  if (entries === null) return false
  const valid = entries.every((entry) => {
    if (typeof entry !== 'string') return false
    const parts = entry.split('|')
    return (
      parts.length === 4 &&
      parts[0] === 'worker_done' &&
      parts[1] !== '' &&
      parts[2] !== '' &&
      (parts[3] === 'succeeded' || parts[3] === 'failed')
    )
  })
  return valid && entries.includes(`worker_done|${task}|${dispatch}|succeeded`)
}

// 移植元の理由（bin/orca-merge.sh）:
// ★ **PR と決めた dispatch を merge しない。**両方やるとレビュー前に成果が入る。記録が無い
//   （旧版で起動した）dispatch は今までどおり通す。`stop` は integration-result.json を書くので
//   使わない — PR 側の記録を汚さない。
//
// ★ **取り込む役は記録から引く。既定を置かない。**`// "design"` と書くと、記録を書き
//   損ねた dispatch が黙って design のブランチを取り込む。取り込み先の取り違えは成果の
//   喪失につながるので、他の identity と同じく「無ければ止まる」。
//
// ★ **レビューを求めておいて verdict が 1 つも無い成果を、黙って取り込まない。**
//   実測 2026-09-12: reviewer の verdict が未配送のまま捨てられ（3 Run 中 2 Run）、
//   無レビューの成果が succeeded のまま取り込み待ちになった。
//   **worker を差し戻して閉じてはならない** — 「レビューの上限で打ち切り」も「諦めて進む」も
//   spec が認めた離脱経路であり、そこを塞ぐと worker は永久に差し戻される。だから
//   **人の承認を経る離散的な一手であるここ**で閉じ、明示の override だけを通す。
const leftOut = (repo: string, branch: string): { changed: number; missing: string[]; mergedAt: string } | null => {
  const history = git(repo, 'rev-list', '--first-parent', '--ancestry-path', '--reverse', `${branch}..HEAD`)
  if (history.rc !== 0) return null
  const mergedAt = history.stdout.split('\n')[0] ?? ''
  if (!mergedAt) return { changed: 0, missing: [], mergedAt }
  const parent = `${mergedAt}^1`
  const before = git(repo, 'merge-base', '--is-ancestor', branch, parent)
  if (before.rc === 0) return { changed: 0, missing: [], mergedAt }
  if (before.rc !== 1) return null
  const base = git(repo, 'merge-base', parent, branch)
  if (base.rc !== 0 || !base.stdout.trim()) return null
  const names = (from: string, to: string): string[] | null => {
    const result = git(repo, 'diff', '--no-renames', '--name-only', '-z', from, to, '--')
    return result.rc === 0 ? result.stdout.split('\0').filter(Boolean) : null
  }
  const part = names(base.stdout.trim(), branch)
  const landed = names(parent, 'HEAD')
  const different = names('HEAD', branch)
  if (!part || !landed || !different) return null
  const alreadyChanged = new Set(landed)
  const remainsDifferent = new Set(different)
  return {
    changed: part.length,
    missing: part.filter((name) => remainsDifferent.has(name) && !alreadyChanged.has(name)),
    mergedAt,
  }
}

const main = (argv: string[]): number => {
  let statusDir = ''
  let allowUnreviewed = false
  let notUsed: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--status-dir') {
      if (i + 1 >= argv.length) die(NAME, `${arg} requires a value`)
      statusDir = argv[++i] ?? ''
    } else if (arg === '--not-used') {
      notUsed = argv[++i]?.trim()
      if (!notUsed) return die(NAME, '--not-used requires a reason')
    } else if (arg === '--allow-unreviewed') {
      allowUnreviewed = true
    } else {
      die(NAME, `unknown option: ${arg}`)
    }
  }
  if (statusDir === '') die(NAME, '--status-dir is required')
  const workersFile = join(statusDir, 'workers.json')
  const runFile = join(statusDir, 'run.json')
  const part = partOf(statusDir)
  const resultFile = join(statusDir, 'integration-result.json')
  if (notUsed !== undefined) {
    if (!part && !plansOnly(statusDir))
      return die(NAME, '--not-used is only for a part of a split task, or for a task that has nothing but its plan')
    if (!part && !settledPlan(statusDir)) {
      const { open } = partState(statusDir)
      log(
        NAME,
        open.length
          ? `still open: ${open.join(', ')}; run orca-wait.ts for this task, or stop the role, first`
          : `cannot read the dispatch state in ${statusDir}`,
      )
      return 1
    }
    if (get(readJson(resultFile), 'merged') === true) {
      log(NAME, 'already merged')
      return 1
    }
    const role = part ? value(workersFile, 'integration_role') : 'design'
    const branch = value(workersFile, 'roles', role, 'branch')
    const base = value(workersFile, 'integration_branch')
    if (persist(resultFile, { merged: false, not_used: notUsed, branch, base })) return 0
    log(NAME, `could not record why the ${part ? 'part' : 'plan'} was left out in ${resultFile}`)
    return 1
  }
  try {
    readFileSync(workersFile)
    readFileSync(runFile)
  } catch {
    die(NAME, `cannot read the dispatch state in ${statusDir}`)
  }

  const workers = readJson(workersFile)
  // ★ PR と決めた dispatch を merge しない。stop は PR 側の記録を汚すので使わない。
  if (get(workers, 'integration') === 'pr') {
    log(NAME, 'this dispatch was started to open a pull request; use orca-pr.ts instead')
    return 1
  }
  if (get(readJson(join(statusDir, 'integration-result.json')), 'merged') === true) {
    log(NAME, 'already merged')
    return 0
  }
  const repoRoot = value(runFile, 'repo_root')
  if (repoRoot === '') return stop(statusDir, 'no repository identity recorded')
  // ★ 取り込む役は記録から引く。既定を置くと別の役のブランチを取り込む。
  const role = value(workersFile, 'integration_role')
  if (role === '') return stop(statusDir, 'no integration role recorded; refusing to guess')
  const branch = asString(get(workers, 'roles', role, 'branch')) ?? ''
  if (branch === '') return stop(statusDir, `no branch identity recorded for role '${role}'; refusing to guess`)
  const baseBranch = value(workersFile, 'integration_branch')
  if (baseBranch === '') return stop(statusDir, 'no integration branch recorded; refusing to guess')
  const task = asString(get(workers, 'roles', role, 'task')) ?? ''
  const dispatch = asString(get(workers, 'roles', role, 'dispatch')) ?? ''
  if (task === '' || dispatch === '') return stop(statusDir, `the dispatch identity is incomplete for role '${role}'`)
  if (git(repoRoot, 'rev-parse', '--is-inside-work-tree').rc !== 0) {
    return stop(statusDir, 'the recorded repository is unavailable')
  }
  const status = value(join(statusDir, 'roles', role, 'status.json'), 'status')
  // ★ **1 回分の取り込みは、タスクの完了ではない。**merged:true を書くと、片付けが働いている担当の worktree を提示する
  const last = currentRound(statusDir)
  const ended = status === 'done' && received(join(statusDir, 'received.json'), task, dispatch)
  const round = last !== null && last.head !== '' && !ended ? last : null
  if (!round && status !== 'done') return stop(statusDir, `the worker status is '${status || 'missing'}', not done`)
  if (!round && !received(join(statusDir, 'received.json'), task, dispatch)) {
    return stop(statusDir, 'no succeeded worker_done was received for this dispatch; run orca-wait.ts first')
  }
  if (!nonempty(join(statusDir, 'roles', role, 'result.md'))) return stop(statusDir, 'result.md is missing or empty')

  // ★ verdict が届かないままレビュー済みとして取り込まない。明示 override だけ通す。
  const review = runNode(join(HERE, 'review-state.ts'), ['--status-dir', statusDir, '--role', role])
  const divides = weightOf(statusDir) === 'divide'
  const reviewState = review.rc === 0 ? review.stdout.trim() : divides ? 'unreviewed' : 'none'
  if (reviewState === 'unreviewed' && !allowUnreviewed) {
    if (divides)
      return stop(
        statusDir,
        `the merged whole needs a delivered verdict for the commit being merged. Read ${statusDir}/roles/${role}/result.md and ${statusDir}/review. Pass --allow-unreviewed only if the user agrees.`,
      )
    const scope = part || isSplit(statusDir) ? ' for the last review its current worker asked for' : ''
    return stop(
      statusDir,
      `a reviewer was started for '${role}' but no delivered verdict exists${scope}; read ${statusDir}/roles/${role}/result.md and ${statusDir}/review, then pass --allow-unreviewed to take it anyway`,
    )
  }
  // 遠くのタスクの成果は origin に push したブランチにある。手元の同じ名前のブランチは人のものかもしれないので見ない
  const remote = manualMail(workers)
  const ref = remote ? `refs/remotes/origin/${branch}` : `refs/heads/${branch}`
  if (remote && !fetchTracking(repoRoot, branch))
    return stop(statusDir, `could not fetch ${branch} from origin; nothing was merged`)
  if (git(repoRoot, 'show-ref', '--quiet', ref).rc !== 0) {
    return stop(statusDir, `branch ${branch} does not exist`)
  }
  // 取り込む commit。遠くのタスクと 1 回分は、親が確かめた報告の HEAD そのものを取り込む
  const reported = round ? round.head : remote ? value(join(statusDir, 'roles', role, 'completion.json'), 'head') : ''
  let whole = !round
  if (remote || round) {
    if (!/^[0-9a-f]{40,64}$/.test(reported)) return stop(statusDir, `no reported commit is recorded for ${branch}`)
    const at = git(repoRoot, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`).stdout.trim()
    const contains = git(repoRoot, 'merge-base', '--is-ancestor', reported, ref).rc === 0
    const stopped = stopState(statusDir, role) === 'stopped'
    // 止めた担当からは次の報告が来ないので、origin が先へ進んでいても、報告された所までは取り込む
    if (remote && at !== reported && !(round && stopped && contains))
      return stop(
        statusDir,
        `${branch} on origin is at ${at || 'an unreadable commit'}, not at the reported ${reported}; nothing was merged. If the worker is on its next request, merge after its next report`,
      )
    if (!contains) return stop(statusDir, `${branch} does not contain the reported ${reported}; nothing was merged`)
    // 報告のあとに commit が無く、担当が終わったと Orca が言うなら、その 1 回分がタスクの成果の全部。stopped.json は止まったと
    // 確かめられなくても残るので、それだけでは足りない
    if (!whole && stopped && at === reported) {
      const dispatch = value(join(statusDir, 'workers.json'), 'roles', role, 'dispatch')
      const shown = runOrca(['orchestration', 'worker-show', '--dispatch', dispatch, '--json'])
      whole = receiptOk(shown) && !recordOnly(shown.json) && workerEnded(shown.json)
    }
  }
  const target = reported || branch
  const label = round ? `round ${round.round} of ${branch}` : branch
  const done =
    round && !whole
      ? {
          merged: false,
          branch,
          round: round.round,
          head: reported,
          reason: `round ${round.round} is merged; the task is not finished`,
        }
      : { merged: true, branch }
  const base = git(repoRoot, 'symbolic-ref', '--short', 'HEAD')
  const current = base.rc === 0 ? base.stdout.trim() : ''
  if (current !== baseBranch) {
    return stop(
      statusDir,
      `the parent checkout is on '${current || 'detached'}', not the '${baseBranch}' it started on`,
    )
  }
  if (current === branch) return stop(statusDir, 'the parent checkout is on the worker branch itself')
  const porcelain = git(repoRoot, 'status', '--porcelain')
  if (porcelain.rc !== 0) return stop(statusDir, 'cannot inspect the parent checkout')
  if (porcelain.stdout !== '') return stop(statusDir, 'the parent checkout has uncommitted changes')
  // ★ **衝突を親が手で直して merge したら、もう一度この script で取り込みを記録する。**記録しないと
  //   integration-result.json が merged:false のまま残り、orca-cleanup.ts plan が worktree も record も offer しない
  //   （3.10.13、sample-app）。ブランチが親ブランチの祖先なら成果はもう入っているので、merge を打たずに記録する
  if (git(repoRoot, 'merge-base', '--is-ancestor', target, 'HEAD').rc === 0) {
    if (part) {
      const missing = leftOut(repoRoot, `refs/heads/${branch}`)
      if (!missing) return stop(statusDir, `cannot tell whether the changes of ${branch} are in ${current}`)
      if (missing.missing.length > 0 && missing.missing.length === missing.changed) {
        return stop(
          statusDir,
          `${branch} is in the history of ${current}, but none of its changes are there (merged in ${missing.mergedAt}); bring them in, commit and run this again, or record that this part is not used: node ${join(HERE, 'orca-merge.ts')} --status-dir ${statusDir} --not-used '<why>'`,
        )
      }
      if (missing.missing.length > 0)
        process.stdout.write(
          `left out of ${current}: ${missing.missing.join(', ')}; bring them in if that was not meant\n`,
        )
    }
    if (!persist(join(statusDir, 'integration-result.json'), { ...done, base: current })) {
      log(NAME, `${current} already contains ${label}, but the result cannot be persisted`)
      return 1
    }
    log(NAME, `${current} already contains ${label}; recorded it as merged`)
    return 0
  }
  // commit の id で merge すると、git の既定の文面はブランチ名を言わない
  const message = reported ? ['-m', `Merge branch '${branch}'${round ? ` (round ${round.round})` : ''}`] : ['--no-edit']
  if (git(repoRoot, 'merge', ...message, target).rc === 0) {
    if (!persist(join(statusDir, 'integration-result.json'), { ...done, base: current })) {
      log(NAME, 'merged but cannot persist the result')
      return 1
    }
    log(NAME, `merged ${label} into ${current}`)
    return 0
  }
  git(repoRoot, 'merge', '--abort')
  if (round)
    return stop(
      statusDir,
      `merge conflict with ${label}; nothing was changed. Ask the worker to merge ${current} into its branch in the next request${remote ? ` (push ${current} to origin first)` : ''}, then merge that round`,
    )
  return stop(
    statusDir,
    `merge conflict; the worktree and branch are kept for manual resolution. Once ${remote ? `origin/${branch}` : branch} is merged into ${current} by hand, run this command again to record it`,
  )
}

process.exitCode = main(process.argv.slice(2))
