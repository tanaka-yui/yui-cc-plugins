// worktree を用意し、worker を 1 つ起動してタスクを届ける。
// Usage: node orca-start.ts --request-file <f> --slug <s> --objective <o> [--repo-root <p>]
//        [--transport mail --repos-file <f>] [--run <id>] [--agent <id>] [--model <id>] [--effort <level>] [--service-tier <fast|ultrafast>]
//        [--machine <environment id>]（設定の remote から引く。重さは light と configured だけ）
//        [--weight light|configured|discuss|design-only|divide] [--phase design|exec] [--design-mode direct|plan|brainstorm] [--ask-via terminal|parent]
//        [--light-mode once|rounds]（重さ light だけ） [--integration merge|pr] [--cleanup end|pr_created|pr_merged] [--unattended] [--review-mode on|off] [--phase-b on|off]
//        node orca-start.ts --slug <s> --resume [--repo-root <p>] [--design-mode ...] [--ask-via ...]
//        node orca-start.ts --part-of <dir> --slug <s> (--request-file <f> | --resume | --phase exec)
// Exit: 0 / 1 起動できなかった / 2 使用法
import { die, log } from '../lib/cli.ts'
import { recoverWorkerTier, withWorkerTier, workerTier } from '../lib/codex-tier.ts'
import { integrationRole, REVIEW_ROUND_STEP, validToggle } from '../lib/config.ts'
import { manualMail, startIncomplete } from '../lib/dispatch.ts'
import { readJson, writeAtomic } from '../lib/fs.ts'
import { asArray, asObject, asString, get, type Json, type JsonObject, parseJson } from '../lib/json.ts'
import { MAIL_STATUS_THREAD, renderMailSpec } from '../lib/mail-spec.ts'
import { readReposFile, repoTargets } from '../lib/multi-repo.ts'
import { failureDetail, orcaBin, receiptOk, runOrca, terminalHandles, workerTerminal } from '../lib/orca.ts'
import { toHost, toLocal } from '../lib/orca-path.ts'
import {
  adoptStart,
  approval,
  coordinatorHandle,
  DIVISION_FILE,
  dividedByOlder,
  holdParts,
  holdStart,
  inProgress,
  isSplit,
  listWorktrees,
  onBranch,
  partConfig,
  partDirs,
  partOf,
  partState,
  partWorktrees,
  releaseStart,
  validSlug,
} from '../lib/parts.ts'
import { fetchTracking, remoteHead } from '../lib/remote-branch.ts'
import { machineRepo, readRemote } from '../lib/remote-config.ts'
import {
  FINISH_REQUEST,
  LIGHT_RULES,
  NEXT_REQUEST,
  ROUND_READY,
  ROUND_REMEDIATION,
  roundRules,
  usesRounds,
} from '../lib/round.ts'
import { hostReachable, originRepo } from '../lib/setup-host.ts'
import {
  coordinate,
  nextReviewRequest,
  partRules,
  renderSplitGuide,
  reviewDivision,
  reviewRequest,
} from '../lib/split-guide.ts'
import { envCount, nowSeconds, run, runNode, sleepSeconds, which } from '../lib/sys.ts'
import { remoteTrustHint, trustBlocked, trustHint } from '../lib/trust.ts'
import { BUILDING_FILE, isWeight, WEIGHT_PRESETS, weightOf } from '../lib/weight.ts'

import { randomBytes } from 'node:crypto'
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { MailRole } from '../lib/mail-spec.ts'
import type { OrcaResult } from '../lib/orca.ts'
import type { Creation } from '../lib/parts.ts'

const NAME = 'orca-start'
const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = resolve(HERE, '..')
const SCRIPTS = join(PLUGIN, 'skills', 'orca-team-dispatch-task', 'scripts')
const RESOLVER = join(SCRIPTS, 'config-resolve.ts')
const SENDER = join(HERE, 'orca-send.ts')
// `orchestration ask --wait` の 1 回の待ち時間（Orca の上限の 30 分）
const ASK_WAIT_MS = 1_800_000
const string = (value: Json | undefined): string => asString(value) ?? ''
const object = (value: Json | undefined): JsonObject => asObject(value) ?? {}
const shellQuote = (value: string): string =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`
const write = (site: string, file: string, content: string): boolean => {
  if (process.env.ORCA_FAIL_WRITE_AT === site) {
    log(NAME, `injected write failure at ${site}`)
    return false
  }
  try {
    mkdirSync(dirname(file), { recursive: true })
    return writeAtomic(file, `${content}\n`)
  } catch {
    return false
  }
}
const updateWorkers = (site: string, file: string, mutate: (workers: JsonObject) => void): boolean => {
  const current = asObject(readJson(file))
  if (current === null) return false
  mutate(current)
  return write(site, file, JSON.stringify(current))
}
const readable = (file: string): boolean => {
  try {
    readFileSync(file)
    return true
  } catch {
    return false
  }
}
const nonempty = (file: string): boolean => {
  try {
    return statSync(file).size > 0
  } catch {
    return false
  }
}
const isDir = (file: string): boolean => {
  try {
    return statSync(file).isDirectory()
  } catch {
    return false
  }
}
const git = (repo: string, ...args: string[]) => run('git', ['-C', repo, ...args])
const workerStatus = (path: string) => {
  recoverWorkerTier(path)
  return git(path, 'status', '--porcelain')
}
// ★ 全ロール共通の STATUS PROTOCOL はここだけで組み立てる。役ごとに持つと文面がずれる。
type Context = {
  slug: string
  repoRoot: string
  repo: string
  statusDir: string
  reviewDir: string
  parent: string
  run: string
  config: JsonObject
  reviewMode: string
  phaseB: string
  setup: string
  designMode: string
  askVia: string
  divides: boolean
  part: { task: string; taskDir: string; base: string } | null
  // 重さ light のタスクだけが持つ
  light?: 'once' | 'rounds'
  // 手で起こした遠くのタスクだけが持つ。起動が dispatch id 無しで止まったときに、続きを起こす 1 行
  again?: string
}
// 移植元の理由（bin/orca-start.sh）:
// ★ 依頼元とラベルは役で決まる。design は計画を、exec は実装をレビューさせる
//
// ★ 依頼側のレビュー手順は design と exec で **ラベルとファイル名だけ**が違う。
//   本文を 2 つ書くと必ず片方だけ直されてドリフトするので、1 箇所で組み立てる。
//
// ★ **取りかかり方の指示は design にだけ載せる。**exec は計画に従う役であり、
//   reviewer は何も作らない。
//
// ★ **brainstorming のあとに writing-plans まで進ませる。**2026-09-23 の実測: 次の段を
//   書いていなかったので、worker は brainstorming だけで spec と plan を混ぜた plan.md を
//   1 本書いて終えた。**skill 自身の保存先と commit の手順はここで上書きする** — spec と
//   plan は status dir に置き、merge に混ぜない。phase_b=off の実装は Subagent-driven に
//   固定する（ユーザーの決定。実行方法の質問を 1 回減らす）。
//   ★ **finishing-a-development-branch は走らせない。**Subagent-driven は最後にそれを呼び、
//   merge / PR / 破棄を尋ねる。取り込み方は Step 1b でユーザーが選んでおり、取り込むのは親である
//
// ★ **design は実装しない。**実装役が別に居るのに両方が書くと、同じ変更が 2 つの
//   ブランチに載って取り込みが壊れる。
const renderSpec = (context: Context, role: string): string => {
  const qRoleDir = shellQuote(join(context.statusDir, 'roles', role))
  const qPlan = shellQuote(join(context.statusDir, 'plan.md'))
  const qGuide = shellQuote(join(context.statusDir, 'split-guide.md'))
  const buildsPlan = context.config.integration_role === 'design'
  const continueReviewRounds = context.divides || context.part !== null
  const taskDivision = context.part && shellQuote(join(context.part.taskDir, DIVISION_FILE))
  const taskSpec = context.part && shellQuote(join(context.part.taskDir, 'spec.md'))
  const qDivision = shellQuote(join(context.statusDir, DIVISION_FILE))
  const qPartsOf = context.divides ? ` --parts-of ${shellQuote(context.statusDir)}` : ''
  const coordination = context.divides ? coordinate({ guide: qGuide, division: qDivision }) : ''
  const qSpec = shellQuote(join(context.statusDir, 'spec.md'))
  const qRequestFile = shellQuote(join(context.statusDir, 'request.md'))
  const partInstructions =
    taskDivision && taskSpec
      ? partRules({
          request: qRequestFile,
          division: taskDivision,
          spec: taskSpec,
          ask: `${shellQuote(orcaBin())} orchestration ask --question '<your question>' --dispatch-capability <capability> --from <handle> --wait --timeout-ms ${ASK_WAIT_MS} --json`,
        })
      : ''
  const qWorkersFile = shellQuote(join(context.statusDir, 'workers.json'))
  const qCompletion = shellQuote(join(SCRIPTS, 'completion.ts'))
  const qReportStatus = shellQuote(join(SCRIPTS, 'report-status.ts'))
  const qAwaiting = shellQuote(join(SCRIPTS, 'awaiting-user.ts'))
  const qAwaitMail = shellQuote(join(SCRIPTS, 'await-mail.ts'))
  const qOrcaBin = shellQuote(orcaBin())
  // ★ helper も Orca CLI を呼ぶので、親が解決した CLI を env の代入で焼き込む。2026-10-20: WSL2 の codex
  //   （shell_environment_policy.inherit=core）は ORCA_BIN も ORCA_CLI_COMMAND も shell に渡さず、helper の
  //   orcaBin() が macOS の path に落ちて orca-send.ts / completion.ts が exit 1 になった（回帰は ST113）
  const qNode = `ORCA_BIN=${qOrcaBin} node`
  const qSender = shellQuote(SENDER)
  const qReviewDir = shellQuote(context.reviewDir)
  const request = readFileSync(join(context.statusDir, 'request.md'), 'utf8').replace(/\n+$/, '')
  const closing = `STATUS PROTOCOL

Your injected preamble gives you the task id, the dispatch id, the dispatch capability
and the --from handle. Use that set. The Orca CLI is ${qOrcaBin}. Run every \`node\` helper below
with the \`ORCA_BIN=...\` prefix as written: the helpers call that CLI too, and some agents run
commands in a shell that does not pass the environment through.

**That --from handle is your own terminal.** Wherever a command below says \`<handle>\`, write
that handle out literally. Do not use an environment variable for it: some agents run
commands in a shell that does not pass it through.

**Finishing is two-phase: you offer the work, the parent checks it, then you report.** Do
not report done before the parent has accepted. Do not skip a step because the work looks
obviously fine — the point is that the parent, not you, decides that.

A. Write ${qRoleDir}/status.json with status executing when you start.
B. Do the work, then write ${qRoleDir}/result.md describing what you did.

C. Offer it. This records the attempt and prints its nonce:

     ${qNode} ${qCompletion} --role-dir ${qRoleDir} prepare

D. Tell the parent it is ready. **The subject carries the nonce and nothing else** — Orca
   builds the payload from the id flags, so a nonce put there would be dropped.
   **Read the nonce back from the record inside the same command**, as written here: each
   command you run is a fresh shell, so a variable you set in C is gone by now, and a
   merge_ready without a nonce jams the parent's whole batch.

     ${qOrcaBin} orchestration send --type merge_ready \\
       --task-id <task id> --dispatch-id <dispatch id> \\
       --dispatch-capability <capability> --from <handle> \\
       --subject "merge_ready: $(${qNode} ${qCompletion} --role-dir ${qRoleDir} nonce)" \\
       --body "<what you did>" --json

   Then run: ${qNode} ${qCompletion} --role-dir ${qRoleDir} sent
   The parent replies on this same dispatch.

E. Wait for that reply. **Do not end your turn to wait.** A message put in your mailbox
   does not wake you: a turn closed here is a dispatch that stops for good, and someone has
   to come and restart you by hand.

     ${qNode} ${qCompletion} --role-dir ${qRoleDir} --terminal <handle> await

   It blocks for up to 10 minutes, reads your mailbox with --peek (never --ack), matches
   your own nonce, and prints one line:
   - \`accepted\` -> go to F.
   - \`remediation <reason>\` -> the reason says what is missing. Fix it and go back to C.
     The nonce does not change.
   - \`waiting\` -> nobody has answered yet. **Run it again, in this same turn.** Keep
     running it. It is normal for this to take several rounds. **This wait has no time limit:**
     whether a stalled task should stop is decided by the user through the parent, not by
     you.
   Exit 2 means the command itself was wrong (for example, --terminal is missing): fix it
   and run it again. Exit 1 means the mailbox could not be read at all; try once more. If it fails
   again, write that in result.md, run
   \`${qNode} ${qReportStatus} ${qRoleDir} error the mailbox could not be read\`, and stop. Do not report done.

F. Report. \`await\` already checked the nonce and recorded the acceptance, so there is
   nothing to confirm here:

     ${qNode} ${qReportStatus} ${qRoleDir} done <one line>

G. Send worker_done, then record that it landed:

     ${qOrcaBin} orchestration send --type worker_done \\
       --task-id <task id> --dispatch-id <dispatch id> \\
       --dispatch-capability <capability> --from <handle> \\
       --outcome succeeded --subject "<short status>" --body "<what you did>" --json
     ${qNode} ${qCompletion} --role-dir ${qRoleDir} settle

   **Before resending anything, inspect:**
     ${qOrcaBin} orchestration dispatch-show --task <task id> --json
   If the dispatch is already terminal, **do not resend** — run settle and stop.

H. **If the work itself failed, none of C-G applies.** Write why in result.md, run
   \`${qNode} ${qReportStatus} ${qRoleDir} error <reason>\`, and send worker_done with --outcome failed. That
   status is the record that a failure is still owed; there is nothing to offer.

I. **Do not invent message types.** The only things you send are the ones above, plus
   \`orchestration ask\` **when this task told you to ask** (see the brainstorming section and the review protocol, if
   this task has them). Do not send escalations: the parent has no path for them.

   When you do use \`ask\`, expect it to block until a person answers through the parent, and
   remember it costs someone's attention. Ask only what you need answered.
J. End your turn and stay idle.`
  if (role === 'design_review' || role === 'exec_review') {
    const noun = role === 'design_review' ? 'plan' : 'implementation'
    const prefix = role === 'design_review' ? 'plan' : 'code'
    const label = role === 'design_review' ? 'review-plan:' : 'review-code:'
    const requester = role === 'design_review' ? 'design' : 'exec'
    const reviewer = `REVIEWER FOR TASK: ${context.slug}

You review. **You do not implement anything and you change no file** except the findings
files described below. The work itself belongs to another worker.

${context.divides ? reviewDivision(qDivision) : ''}${context.part ? `**That worker works on one part of a larger task.** Review only what its brief asks for. The division of the whole task is at ${taskDivision}: use it to check the interfaces this part shares with the others. Work that belongs to another part is not missing here. Leave your own worktree on its branch; to run something at another commit, use a temporary checkout and remove it afterwards.\n\n` : ''}The request that worker was given is in ${qRequestFile}. Read it for context.

REVIEW LOOP

${
  continueReviewRounds
    ? nextReviewRequest
    : `1. Wait for the next request. <n> is 1 for the first request; after that it is one more
   than the round you last answered:`
}

     ${qNode} ${qAwaitMail} --terminal <handle>${continueReviewRounds ? ' --or-later' : ''} \\
       --subject '${label} round <n>' --subject 'abort-reviewer:'

   It blocks for up to 10 minutes and reads your mailbox with --peek (never --ack), so the
   requests you already answered stay unread: it skips them and keeps waiting for round <n>.
   It prints the subject of the message it found on the first line and its body below it,
   or one line \`waiting\`:
   - a subject starting \`${label}\` is the request for round <n>: go to step 2.
   - a subject starting \`abort-reviewer:\` means the work finished without you: go to step 5.
   - \`waiting\` -> nothing has arrived yet. **Run it again, in this same turn.**
   Exit 1 means the mailbox could not be read; try once more. If it fails again, say so in
   result.md and go to step 5.

   **Do not end your turn to wait.** A message put in your mailbox does not wake you, so a
   turn closed here leaves the worker you review waiting on a verdict that never comes.
   **This wait has no time limit.**
   Keep waiting until a request or \`abort-reviewer:\` arrives, however long that takes: the
   worker you review may be waiting on a person. Whether a stalled task should stop is
   decided by the user through the parent, not by you.

2. The body names a file under ${qReviewDir}. ${context.divides ? 'Read it and review the work it names against the request.' : `Read it and review the ${noun} against the request.`}

3. Write your findings to ${qReviewDir}/${prefix}-round-<n>-findings.md, where <n> is the round
   from the subject. **The prefix matters**: two reviewers share this directory, and a
   shared filename would overwrite the other one's findings. **End the file with exactly one line of this form and nothing after it:**

       VERDICT: approved

   or

       VERDICT: needs_work

   Use needs_work when something must change before this is worth building. Say what and
   why, concretely, above the verdict line. Do not edit the request file.

4. Send the verdict back:

     ${qNode} ${qSender} --workers ${qWorkersFile} --from <handle> --to ${requester} \\
       --subject 'review-verdict: round <n>' --body '<absolute path to your findings file>'

   Exit 2 means the command itself was wrong (for example, --from is missing) and nothing
   was sent: fix it and send again. Exit 1 means it was NOT delivered. Try once more; if it
   fails again, leave the findings file in place and go to step 5.
   Then go back to step 1 for the next round.

5. Finish. Say in result.md which rounds you answered and what each verdict was.`
    return `${reviewer}\n\n${closing}`
  }
  // ★ design と exec のレビュー手順はラベルとファイル名だけ変える。
  const reviewBlock = (reviewer: string, label: string, prefix: string, noun: string): string => {
    const requester = reviewer
    // ★ 上限に達したら人に尋ねる。尋ね方は ask_via に従う。worker の `ask` は --wait が無いとすぐ返るので付ける。
    //   無人の実行（none）には尋ねる相手が居ない。端末で尋ねさせると、印が停滞の検知を止めたまま永久に待つ
    const askHow =
      context.askVia === 'parent'
        ? `   Ask through the parent, not by printing a question and stopping:

     ${qOrcaBin} orchestration ask --question '<the round, the open findings, and whether to add more rounds>' \\
       --dispatch-capability <capability> --from <handle> --wait --timeout-ms ${ASK_WAIT_MS} --json

   That call blocks until a person answers. If it times out, the question is still pending:
   run the same command with --resume <message id> in place of --question, in this same turn.
   A timeout is not an answer, and asking again with --question would ask twice.`
        : context.askVia === 'coordinator'
          ? `   Ask the worker that coordinates the parts:

     ${qOrcaBin} orchestration ask --question '<the round, the open findings, and whether to add more rounds>' \\
       --dispatch-capability <capability> --from <handle> --wait --timeout-ms ${ASK_WAIT_MS} --json

   If it times out or returns told: "unanswered" or told: "dropped", keep waiting in this turn
   with --resume <message id> in place of --question. The coordinator asks the user if needed.`
          : `   Ask in this terminal. A person is watching it. First record that you are waiting:

     ${qNode} ${qAwaiting} --role-dir ${qRoleDir}

   then put the question at the end of your reply and end your turn. The answer arrives as the
   next message typed into this terminal. This is the only question in this protocol that you end your turn for.`
    const onNeedsWork = continueReviewRounds
      ? `5. On needs_work: revise and repeat from step 1 with the next round number.
   ${
     context.divides
       ? `**Count the ${REVIEW_ROUND_STEP}-round limit separately for the division and the merged whole.** Keep round numbers increasing across both reviews. Ask before revising again when that review reaches the limit. Give the round number and the open findings.`
       : `**After ${REVIEW_ROUND_STEP} rounds of your own, ask before revising again.** Give the round number and the open findings.`
   }

${askHow}

   If the person agrees, revise and repeat for up to ${REVIEW_ROUND_STEP} more rounds before asking again. If they
   decline, record the unresolved findings in result.md, keep the best version you have, and go to step 7.`
      : context.askVia === 'none'
        ? `5. On needs_work: revise and repeat from step 1 with the next round number.
   **Stop at round ${REVIEW_ROUND_STEP}.** Nobody is watching this dispatch, so there is no one to ask. Record the
   unresolved findings in result.md, keep the best version you have, and go to step 7.`
        : `5. On needs_work: revise and repeat from step 1 with the next round number.
   **The round limit starts at ${REVIEW_ROUND_STEP}.** When the round at the limit comes back needs_work, do not revise yet.
   Ask a person whether to allow up to ${REVIEW_ROUND_STEP} more rounds. Say which round this was and which findings are still open.

${askHow}

   If nobody answers, that is expected: the person watching decides whether to answer or to stop the dispatch.
   If they say yes, raise the limit by ${REVIEW_ROUND_STEP} (the next question comes at round ${REVIEW_ROUND_STEP * 2}), revise, and repeat from step 1 with the next round number.
   If they say no, record the unresolved findings in result.md, keep the best version you have, and go to step 7.`
    return `REVIEW PROTOCOL (do this before you finish)

A reviewer is already running and waiting for you. ${
      context.divides
        ? 'Your reviewer looks twice: review the division before showing it to the user, then review the merged whole before offering the result.'
        : `Have your ${noun} reviewed before you finish.`
    }

${
  continueReviewRounds
    ? reviewRequest(qReviewDir, prefix, noun)
    : `1. Write your ${noun} to ${qReviewDir}/${prefix}-round-<n>-request.md, starting at n=1. Be concrete enough
   that someone can disagree with it.`
}

2. Send the request:

     ${qNode} ${qSender} --workers ${qWorkersFile} --from <handle> --to ${requester} \\
       --subject '${label} round <n>' --body '<absolute path to your request file>'
${context.divides ? '\n   For the merged whole, use the subject `review-plan: round <n> merged whole <commit>` with the full hash from `git rev-parse HEAD`.\n' : ''}
   **Exit 2 means the command itself was wrong** (for example, --from is missing) and nothing
   was sent. That says nothing about the reviewer: fix the command and send again. **Do not
   skip the review because of it.**
   **Exit 1 means it was NOT delivered.** Delete the request file you just wrote,
   note in result.md that review was unavailable, and carry on without it.

3. Wait for the verdict of round <n>, the round you just requested:

     ${qNode} ${qAwaitMail} --terminal <handle>${qPartsOf} \\
       --subject 'review-verdict: round <n>' --subject 'review-skipped:'

   It blocks for up to 10 minutes and reads your mailbox with --peek (never --ack), so the
   verdicts of earlier rounds stay unread: it skips them and keeps waiting for the verdict
   that names the round you just requested. It prints the subject of the message it found on
   the first line and its body below it, or one line \`waiting\`:
   - a subject starting \`review-verdict:\` is this round's verdict: go to step 4.
   - a subject starting \`review-skipped:\` means the parent stopped your reviewer: go to step 6.
   - \`waiting\` -> this round's verdict has not arrived yet. **Run it again, in this same
     turn** — reviewing takes longer than one wait.

   **Do not end your turn to wait.** A message put in your mailbox does not wake you, so a
   turn closed here is a dispatch that stops for good. **This wait has no time limit.**
   Do not skip the review because nothing has arrived yet.

   Exit 1 means the mailbox could not be read; try once more. If it fails again, note in
   result.md that round <n> was not reviewed because the mailbox could not be read, and go to
   step 7. **Do not record the review as skipped for any other reason** — apart from that,
   only a \`review-skipped:\` message justifies it.

4. The body names a findings file. Read it. **Only a line reading exactly
   \`VERDICT: approved\` means approved.** Anything else, including a missing VERDICT line,
   is needs_work.

${onNeedsWork}

6. On \`review-skipped:\`, your reviewer is gone. Note in result.md that round <n> was not
   reviewed because the reviewer was stopped, and proceed without review. Skip step 7.

7. ${context.divides ? 'After both reviews, release the reviewer when step 8 of the split guide says to:' : 'When you are done, release the reviewer:'}

     ${qNode} ${qSender} --workers ${qWorkersFile} --from <handle> --to ${requester} \\
       --subject 'abort-reviewer: done' --body 'the work is finished'

`
  }
  if (role === 'exec') {
    const block =
      context.reviewMode === 'on' ? reviewBlock('exec_review', 'review-code:', 'code', 'implementation') : ''
    if (context.part) {
      return `TASK: ${context.part.task}/${context.slug} (one part of a larger task)

${partInstructions}${block}Follow the plan at ${qPlan} for this part. Build it in this worktree and commit it on this branch. Stay on it: only this branch is merged.

${closing}`
    }
    const task = `TASK: ${context.slug} (implementation)

Another worker has already planned this. **The plan says what to build.** It is at
${qPlan}. Read it first. If ${qSpec} exists, it is the
design the plan was written from: read it too. The original request is at
${qRequestFile} for context.

${block}1. Build what the plan describes, in this worktree, and commit it on this branch.
2. **Follow the plan.** If a step turns out to be wrong or impossible, do the rest, and say
   in result.md exactly which step you departed from and why. Do not silently redesign it.
3. Do not edit ${qPlan} or ${qSpec}. They are the record
   of what was agreed.`
    return `${task}\n\n${closing}`
  }
  let approach = ''
  if (context.designMode === 'plan' && !context.divides)
    approach = `**Decide the approach before you touch anything.** Write down what you are
going to do and why, in result.md, before the first edit. If what you find while working
makes that approach wrong, say so there rather than quietly doing something else.

`
  if (context.designMode === 'brainstorm') {
    // ★ 2026-09-23: brainstorming の次に writing-plans を明記し、保存先と commit 手順を上書きする。
    // ★ finishing-a-development-branch は走らせない。取り込み方は親が決める。
    const afterPlan =
      context.phaseB === 'on'
        ? `Stop once the plan is written and self-reviewed: another worker builds it. Do not
   ask how to execute it, and do not start implementing.`
        : `Then build it in this worktree with \`superpowers:subagent-driven-development\`,
   following the plan, and commit the work on this branch. Do not ask how to execute the plan.
   Do not run \`superpowers:finishing-a-development-branch\`: stop after committing; the parent brings the branch home.`
    // ★ 2026-09-24: 質問の出し方は ask_via で決める。terminal（既定）は worker 自身の端末で尋ね、印を書いてから
    //   ターンを終える（Orca の agentWait はこの待ちを拾わないので、印が orca-wait の停滞の時計を戻す）。
    //   ターンを終えてよいのはこことレビューの上限の質問だけ — 完了の申告以降とレビューの verdict 待ちはターン内で待ち続ける
    const asking =
      context.askVia === 'parent'
        ? `**Ask through \`orchestration ask\`, not by printing a question and stopping.** The parent
relays it to a person and sends their answer back; a question you only print is read by
nobody. Ask one question at a time, as the skill does: each call blocks until someone answers.
The skill's request for the user to review the written spec goes through the same call.

If nobody ever answers, that call is where you will be waiting — that is expected, and the
person watching decides whether to answer or to stop the dispatch.`
        : `**Ask the user in this terminal.** A person is watching it. Whenever you need an answer —
each question the brainstorming skill asks, and its request for the user to review the
written spec — first record that you are waiting:

     ${qNode} ${qAwaiting} --role-dir ${qRoleDir}

then put the question at the end of your reply and end your turn. The answer arrives as the
next message typed into this terminal. Ask one question at a time, as the skill does.

Do not use \`orchestration ask\`: in this dispatch the parent does not relay questions.

**Apart from the round-limit question in the review protocol, if this task has one, this is the only place where you end your turn to wait.** From step C of the STATUS
PROTOCOL on, and while you wait for a review verdict, keep waiting inside your turn as
those steps say.

If nobody answers, that is expected: the person watching decides whether to answer or to
stop the dispatch.`
    approach = `**Work through the superpowers skills in this order.**

1. Invoke \`superpowers:brainstorming\` and settle the open questions with the user before you
   plan or build anything.
2. Write the agreed design to ${qSpec}. This replaces the skill's own spec
   location and commit step: **write it there, not under docs/, and do not commit it.**
3. ${
      context.divides
        ? `Follow ${qGuide} to divide the work and get the user's agreement.`
        : `Invoke \`superpowers:writing-plans\` and write the plan to ${qPlan}, again
   instead of the skill's own location and without committing it.
   ${afterPlan}`
    }

${asking}

If either skill is not installed in this session, say so in result.md and carry on without it
rather than inventing your own version of it.

`
  }
  const others =
    context.designMode === 'brainstorm'
      ? `leave every other file alone apart from ${qSpec}.`
      : 'leave every other file alone.'
  // ★ design は phase_b=on では実装しない。実装役と両方が書くと取り込みが壊れる。
  const task =
    context.phaseB === 'on'
      ? `PLAN ONLY. **Do not implement anything and commit nothing.**

Another worker will build this from your plan, in a different worktree. Write the plan to
${qPlan} and ${others}

Make it specific enough to be built from without asking you: name the files to change, what
each change is for, and how someone would tell it worked. If the request cannot be built as
asked, say so in the plan rather than inventing a different task.`
      : 'Do the work in this worktree and commit it on this branch.'
  const block = context.reviewMode === 'on' ? reviewBlock('design_review', 'review-plan:', 'plan', 'plan') : ''
  const name = context.part ? `${context.part.task}/${context.slug}` : context.slug
  const branchNote = context.part && buildsPlan ? ' Stay on it: only this branch is merged.' : ''
  const design = `TASK: ${name}

${request}

${partInstructions}${block}${approach}${coordination}${context.divides ? '' : task}${branchNote}`
  const rounds =
    context.light === 'rounds'
      ? roundRules({
          prepare: '',
          send: `
       ${qOrcaBin} orchestration send --type status \\
         --task-id <task id> --dispatch-id <dispatch id> \\
         --dispatch-capability <capability> --from <handle> \\
         --thread-id ${MAIL_STATUS_THREAD} --subject "${ROUND_READY}: <nonce>" \\
         --body "$(git rev-parse HEAD)" --json

    result.md is ${qRoleDir}/result.md. Keep the --thread-id: without it Orca records a note
    and the parent never sees the report.`,
          wait: `
       ${qNode} ${qAwaitMail} --terminal <handle> --subject '${NEXT_REQUEST}: <nonce>' \\
         --subject '${ROUND_REMEDIATION}: <nonce>' --subject '${FINISH_REQUEST}: <nonce>'

    It blocks for up to 10 minutes. It prints the subject of the answer on the first line and its
    body below it, or one line \`waiting\`: run it again, in this same turn. Exit 1 means the mailbox
    could not be read: try again.
    When you reported under a new nonce before the earlier one was answered, also pass
    --subject '${NEXT_REQUEST}: <earlier nonce>' until that request arrives, then leave it out.
`,
          completion: `Make sure everything is committed, then go through
      steps C to G of the STATUS PROTOCOL below. They apply only now.`,
        })
      : ''
  const lightRules = context.light ? `\n\n${LIGHT_RULES}${rounds ? `\n${rounds}` : ''}` : ''
  return `${design}${lightRules}\n\n${closing}`
}

// 移植元の理由（bin/orca-start.sh）:
// ★ **接続が切れた create は、Orca 側では作り終えていることがある**（実測 2026-09-19:
//   runtime_unavailable が 3 回続き、どれも同名の worktree が後から現れた）。待つ長さは
//   env で変えられる（テストが 2 分待たずに済むように）。
const awaitCreated = (context: Context, name: string): Json | null => {
  const seconds = envCount('ORCA_CREATE_SETTLE_SECS', 120)
  const interval = envCount('ORCA_CREATE_SETTLE_INTERVAL', 5)
  let waited = 0
  while (waited < seconds) {
    sleepSeconds(interval)
    waited += interval
    const listed = runOrca(['worktree', 'list', '--repo', context.repo, '--json'])
    if (listed.rc !== 0) continue
    const matches =
      asArray(get(listed.json, 'result', 'worktrees'))?.filter((entry) => get(entry, 'displayName') === name) ?? []
    if (matches.length === 1) return matches[0] ?? null
    if (matches.length > 1) return null
  }
  return null
}
const roleUpdate = (site: string, file: string, role: string, additions: JsonObject): boolean =>
  updateWorkers(site, file, (workers) => {
    const roles = object(workers.roles)
    workers.roles = { ...roles, [role]: { ...object(roles[role]), ...additions } }
  })
// 起動が終わらなかった役を回復する 1 行（incompleteStart と codex の信頼の案内が同じものを示す）
const recoverCommand = (statusDir: string, role: string): string =>
  `node ${join(PLUGIN, 'bin', 'orca-recover.ts')} --status-dir ${statusDir} --role ${role}`
// 遠くの役は orca-recover.ts が置き換えないので、止めて起こし直す手順を示す
const stopCommand = (statusDir: string, role: string): string =>
  `node ${shellQuote(join(HERE, 'orca-stop.ts'))} --status-dir ${shellQuote(statusDir)} --role ${role}`
// 同じタスクで今も走っている、ほかの役（worker_done を受け取った役と、止めた役は除く）
const othersRunning = (statusDir: string, role: string): string[] => {
  const received = asArray(readJson(join(statusDir, 'received.json'))) ?? []
  return Object.entries(object(get(readJson(join(statusDir, 'workers.json')), 'roles'))).flatMap(([name, record]) => {
    const dispatch = string(get(record, 'dispatch'))
    const done = `worker_done|${string(get(record, 'task'))}|${dispatch}|`
    return name === role ||
      dispatch === '' ||
      existsSync(join(statusDir, 'roles', name, 'stopped.json')) ||
      received.some((item) => string(item).startsWith(done))
      ? []
      : [name]
  })
}
const restartRemote = (statusDir: string, role: string): string => {
  const others = othersRunning(statusDir, role).map((name) => stopCommand(statusDir, name))
  const too = others.length ? `; stop the roles of this task that are already running too: ${others.join('; ')}` : ''
  return `Stop this role: ${stopCommand(statusDir, role)}${too}; then start the task again under another slug`
}
// ★ 起動が終わらなかった試行は、失敗・停止が証明されてから同じ Task に置き換える。Orca が start_unknown と言う
//   試行は生死が分からないので、回復はその画面を見せて、ユーザーに --adopt か --restart を選ばせる
const incompleteStart = (statusDir: string, slug: string, role: string, dispatch: string): string =>
  manualMail(readJson(join(statusDir, 'workers.json')))
    ? `the ${role} start did not complete for ${slug} (dispatch ${dispatch}). ${restartRemote(statusDir, role)}`
    : `the ${role} start did not complete for ${slug} (dispatch ${dispatch}); run ${recoverCommand(statusDir, role)}: it replaces that start once Orca reports it failed or stopped, and when Orca reports it start_unknown it shows that worker's screen so that you can adopt or restart it`

// 移植元の理由（bin/orca-start.sh）:
// ★ **役ごとに違う名前にする。**`design` 以外を一律 `-review` にしていたので、
//   `exec` が `<slug>-review` を名乗り、**review_mode と phase_b を同時に on にすると
//   design_review と衝突した**（実機で発見: exec のブランチが `pb-live-review` になった）。
//
// ★ **inspection の失敗を「不在」と解釈しない** (round 2 finding 3)。
//   接続失敗・権限エラー・不正 selector を「作ってよい」と読むと資源が二重になる
//
// ★ **receipt の名前は `.displayName` である。`.name` は存在しない**（実測 O40）。
//
// ★ setup hook を走らせるかは設定で決まる（既定 skip）。
//   **rc と stdout を分けて持つ** — 非 0 と receipt らしき JSON が同時に返ることがある
//
// ★ **なぜ作れなかったかまで言う**（実測 2026-09-19: rc だけでは原因が残らなかった）
//
// ★ 接続切れだけは待つ。作る前に同名が無いことを確かめてあるので、後から現れた
//   ものはこの呼び出しが作ったものである。**それ以外の失敗は Orca が作れなかったと
//   答えているので待たない**
//
// ★ **setup が失敗した worktree で作業させない。**依存の無いまま実装すると、
//   なぜ失敗したか分からない成果ができる。receipt が setup の失敗を報告したら、
//   この呼び出しが作った worktree を戻して止まる。
//   **拾った worktree には receipt が無く、setup の成否を証明できない。**消す根拠も
//   無いので残して止まる
//
// ★ **再利用するなら clean であること** (round 2 finding 4)。dirty な checkout を worker へ
//   渡すと、前回の未完了変更が成果 commit に混ざる。status 自体が失敗するのも判断不能である
//
// ★ **作った worktree が、親の「いまの」HEAD から切られているかを確かめる。**
//   ふつうのタスクは基点を渡さないので、基点を決めるのは Orca である。実測:
//   先のタスクを親へ取り込んで HEAD が進んだあとに切った worktree が、**取り込み前の
//   base のまま**だった。そこで実装させると、既に入っている変更を知らないまま働くので、
//   持ち帰りで必ず衝突する。**古い基点で黙って働かせない。**
//   **再利用した worktree には触らない** — 進行中の作業を巻き戻しかねない。
//
// ★ **読めないことを「一致している」と読まない。**判断できないなら作らない。
//
// ★ **この worktree を誰が作ったか**を記録する (round 3 finding 1)。端末はまだ存在しないので
//   端末集合の inventory は worker-start の後（端末が生まれてから）に回す
//
// ★ **`worktree create` が作った空の最初の端末を覚えておく**（実測 2026-09-19）。
//   worker-start は既存 worktree に agent 端末を別に作るので、放っておくと空のシェルが残る。
//   receipt は handle を返さない（startupTerminal=null）ため、agent 端末が生まれる前に列挙する。
//   **この呼び出しが作り、setup を走らせず、端末がちょうど 1 枚のときだけ**それと確定する。
//   それ以外（再利用 / setup 端末 / repo 設定のタブ / 列挙失敗）は区別できないので触らない
//
// ★ ここから先は何が起きても資源を削除しない (O19)。
//   **rc 0 + state=ready + dispatch id の 3 つ揃い**を要求する。
//   failed / outcome_unknown の receipt にも dispatchId が残ることがある
// ★ `--effort requires --model` (Orca)。config-resolve が model 無しの effort を既に
//   落としているが、ここでも組にして渡す — 片方だけが残ると worker-start が使用法で落ちる
//
// ★ **生きている dispatch id を捨てない。**記録せずに止めると、その worker はそれでも走って
//   共有 Delivery へ worker_done を送る。**兄弟タスクの wait はその message を処理できず、
//   batch を永久に ack できなくなる** — 完了した隣のタスクの成果まで取り出せなくなる。
//   記録さえ残っていれば、その status dir を wait 集合に入れて drain できる
//
// ★ **inventory の失敗を空配列に化けさせない** (round 4 finding 1)。
//   列挙できなかったことと「端末が 0 個」は別である。前者を [] にすると、
//   あとの cleanup gate が「未 account 0」と読んで削除を許してしまう (fail-open)。
//   確定できなければ null を記録し、gate 側はそれを「判断不能」として閉じる
//
// ★ **reviewer が起きなければ design を起こさない。**依頼先の無いレビュー要求で
//   design が待ち続けるより、1 件も起こさないほうが片付けが簡単である。
//   逆に design が失敗しても reviewer の資源は消さない（Task 成立後は削除しない / O19）。
const emptyTerminal = (created: string, setup: string): string => {
  if (!created || setup === 'run') return ''
  const terminals = terminalHandles(created)
  return terminals?.length === 1 ? string(terminals[0]) : ''
}
const closeEmptyTerminal = (role: string, startup: string, agent: string): void => {
  if (startup && startup !== agent && runOrca(['terminal', 'close', '--terminal', startup, '--json']).rc !== 0)
    log(NAME, `could not close the empty startup terminal ${startup} in the ${role} worktree; it is left open`)
}

const listedMailWorktree = (id: string, environment: string | null): Json | undefined => {
  const listed = runOrca([
    'worktree',
    'list',
    ...(environment ? ['--environment', environment] : []),
    '--limit',
    '1000',
    '--json',
  ])
  return receiptOk(listed)
    ? asArray(get(listed.json, 'result', 'worktrees'))?.find((w) => get(w, 'id') === id)
    : undefined
}

const launchMailRole = (context: Context, role: string): boolean => {
  const workersFile = join(context.statusDir, 'workers.json')
  const workers = asObject(readJson(workersFile))
  const environment = asString(get(workers, 'environment'))
  const manual = manualMail(workers)
  const roleDir = join(context.statusDir, 'roles', role)
  const reviewerRole = role === 'design' ? 'design_review' : 'exec_review'
  const agent = string(get(context.config, 'roles', role, 'agent'))
  const model = string(get(context.config, 'roles', role, 'model'))
  const effort = string(get(context.config, 'roles', role, 'effort'))
  if (!agent) {
    log(NAME, `role '${role}' has no agent resolved`)
    return false
  }
  const name = role === 'design' ? context.slug : `${context.slug}-${role.replaceAll('_', '-')}`
  const previous = get(workers, 'roles', role)
  let prepared = environment ? '' : string(get(previous, 'worktree_id'))
  let localPath = ''
  let task = ''
  // 前回の起動を確認できないまま Task と worktree を作り直すと、元の記録を失う。
  // 送信前の拒否が確定していて、同じ worktree を確認できた場合だけそのまま使う。
  const retry = Boolean(prepared)
  if (retry) {
    task = string(get(previous, 'task'))
    localPath = string(get(previous, 'worktree_path'))
    const branch = string(get(previous, 'branch'))
    const listed = listedMailWorktree(prepared, null)
    const status =
      localPath &&
      toLocal(string(get(listed, 'path'))) === localPath &&
      string(get(listed, 'branch')).replace(/^refs\/heads\//, '') === branch &&
      onBranch(localPath, branch) &&
      workerStatus(localPath)
    if (
      !task ||
      get(previous, 'mail_start_rejected') !== true ||
      get(previous, 'worktree_created_by_this_run') !== true ||
      !status ||
      status.rc !== 0 ||
      status.stdout
    ) {
      log(
        NAME,
        `cannot safely retry ${role}. Inspect task ${task} and worktree ${prepared} at ${localPath}. Resources are KEPT.`,
      )
      return false
    }
  }
  const targets = repoTargets(workers, context.repoRoot)
  const extraRepos: Array<{ repo: string; worktreePath: string; branch: string; baseBranch: string }> = []
  const secondary = targets[1]
  if (secondary) {
    let extra = object(get(workers, 'roles', role, 'extra', secondary.repo))
    if (!string(extra.worktree_path) || !string(extra.branch)) {
      const created = runOrca([
        'worktree',
        'create',
        ...(environment ? ['--environment', environment] : []),
        '--name',
        name,
        '--repo',
        secondary.hostRepo,
        '--base-branch',
        secondary.baseBranch,
        '--no-parent',
        '--setup',
        context.setup,
        '--json',
      ])
      const worktreeId = string(get(created.json, 'result', 'worktree', 'id'))
      const worktreePath = string(get(created.json, 'result', 'worktree', 'path'))
      const branch = string(get(created.json, 'result', 'worktree', 'branch')).replace(/^refs\/heads\//, '')
      if (!receiptOk(created) || !worktreeId || !worktreePath || !branch) {
        log(NAME, `worktree create failed for ${role} (${secondary.repo}): ${failureDetail(created)}`)
        return false
      }
      extra = { worktree_id: worktreeId, worktree_path: worktreePath, branch }
      if (
        !roleUpdate(`workers-extra-${role}`, workersFile, role, {
          environment,
          extra: { ...object(get(workers, 'roles', role, 'extra')), [secondary.repo]: extra },
        })
      ) {
        log(
          NAME,
          `the ${role} worktree for ${secondary.repo} was created but could not be recorded (id=${shellQuote(worktreeId)} path=${shellQuote(worktreePath)}). Resources are KEPT.`,
        )
        log(
          NAME,
          `remove it with: ${shellQuote(orcaBin())} worktree rm${environment ? ` --environment ${shellQuote(environment)}` : ''} --worktree ${shellQuote(`id:${worktreeId}`)} --force --json`,
        )
        return false
      }
    }
    extraRepos.push({
      repo: secondary.repo,
      worktreePath: string(extra.worktree_path),
      branch: string(extra.branch),
      baseBranch: secondary.baseBranch,
    })
  }
  // dispatch id が返らなかった起動は、同じ記録から続けられる。待機はまだこのタスクを扱えない
  const unstarted = (): false => {
    if (!context.again) return false
    const machine = string(get(workers, 'machine'))
    log(
      NAME,
      `no dispatch is recorded for ${role}, so leave this task out of the wait until its start completes. When ${machine} can be reached, continue with: ${context.again}`,
    )
    for (const name of othersRunning(context.statusDir, role))
      log(
        NAME,
        `${name} of this task is already running; to give the task up, stop it: ${stopCommand(context.statusDir, name)}`,
      )
    return false
  }
  const spec = renderMailSpec({
    slug: context.slug,
    role: role as MailRole,
    orcaBin: string(get(workers, 'worker_orca')),
    request: readFileSync(join(context.statusDir, 'request.md'), 'utf8'),
    plan: role === 'exec' ? readFileSync(join(context.statusDir, 'plan.md'), 'utf8') : null,
    baseBranch: string(get(workers, 'base_branch')),
    primaryRepo: secondary ? (targets[0]?.repo ?? '') : '',
    extraRepos,
    integration: get(workers, 'integration_role') === role,
    planOnly: role === 'design' && context.phaseB === 'on',
    reviewer:
      context.reviewMode === 'on' && (role === 'design' || role === 'exec')
        ? asString(get(workers, 'roles', reviewerRole, 'dispatch'))
        : null,
    reviewOf: role === 'design_review' ? 'plan' : role === 'exec_review' ? 'code' : null,
    reviewRounds: REVIEW_ROUND_STEP,
    manual,
    ...(context.light && !role.endsWith('_review') ? { light: context.light } : {}),
  })
  if (!write(`status-${role}`, join(roleDir, 'status.json'), '{"status":"starting"}')) return unstarted()
  if (!retry) {
    const created = runOrca([
      'orchestration',
      'task-create',
      '--spec',
      spec,
      '--task-title',
      `${context.slug}/${role}`,
      '--run',
      context.run,
      '--from',
      context.parent,
      '--json',
    ])
    task = string(get(created.json, 'result', 'task', 'id'))
    const taskRun = string(get(created.json, 'result', 'task', 'run_id'))
    if (created.rc !== 0 || !task || (taskRun && taskRun !== context.run)) {
      log(
        NAME,
        `task-create did not create a usable task for ${role} in Run ${context.run} (task=${task || 'none'} run=${taskRun || 'none'} rc=${created.rc}). Resources are KEPT.`,
      )
      return unstarted()
    }
    if (!roleUpdate(`workers-after-task-${role}`, workersFile, role, { task, environment })) return unstarted()
  }
  const tier = workerTier(get(context.config, 'roles', role))
  const creation = [
    '--repo',
    string(get(workers, 'host_repo')),
    '--name',
    name,
    '--base-branch',
    string(get(workers, 'base_branch')),
    '--setup',
    context.setup,
  ]
  // 速度を渡すには Codex が起きる前に手元の worktree が要る。遠くの path はこのマシンで開かない。
  if (tier && !environment && !retry) {
    const made = runOrca(['worktree', 'create', '--no-parent', ...creation, '--json'])
    const row = get(made.json, 'result', 'worktree')
    prepared = string(get(row, 'id'))
    const receivedPath = string(get(row, 'path'))
    localPath = receivedPath && (toLocal(receivedPath) ?? '')
    const branch = string(get(row, 'branch')).replace(/^refs\/heads\//, '')
    if (!prepared) {
      log(NAME, `worktree create failed for ${role}: ${failureDetail(made)}`)
      return false
    }
    // id が届いた時点で残す。path や branch が不明でも次の --resume で作り直さない。
    const state = setupState(made)
    if (
      !roleUpdate(`workers-worktree-${role}`, workersFile, role, {
        worktree_id: prepared,
        worktree_path: localPath,
        branch,
        worktree_created_by_this_run: receiptOk(made),
      }) ||
      !receiptOk(made) ||
      !localPath ||
      !branch ||
      (context.setup === 'run' && state && !setupSucceeded(state))
    ) {
      log(NAME, `could not prepare ${role} worktree ${prepared} at ${localPath} (setup=${state}). Resources are KEPT.`)
      return false
    }
  }
  const placement = prepared ? [`id:${prepared}`] : ['new-top-level', ...creation]
  const args = [
    'orchestration',
    'worker-start',
    '--task',
    task,
    ...(environment ? ['--on', environment] : []),
    '--worktree',
    ...placement,
    '--agent',
    agent,
  ]
  if (model) {
    args.push('--model', model)
    if (effort) args.push('--effort', effort)
  }
  if (retry && !roleUpdate(`workers-retry-${role}`, workersFile, role, { mail_start_rejected: false })) return false
  const startup = retry ? '' : emptyTerminal(prepared, context.setup)
  const started = withWorkerTier(localPath, tier, () =>
    runOrca([...args, '--run', context.run, '--from', context.parent, '--json']),
  )
  const dispatch = string(get(started.json, 'result', 'dispatchId'))
  const dispatchRun = string(get(started.json, 'result', 'runId'))
  if (dispatch && dispatchRun && dispatchRun !== context.run) {
    log(
      NAME,
      `worker-start put the ${role} dispatch ${dispatch} in Run ${dispatchRun}, not in Run ${context.run}; it is NOT recorded. Resources are KEPT.`,
    )
    log(NAME, `stop it with: ${orcaBin()} orchestration worker-stop --dispatch ${dispatch} --json`)
    return false
  }
  const effects = asArray(get(started.json, 'result', 'effects')) ?? []
  const worktreeId =
    prepared ||
    string(
      get(
        effects.find((e) => get(e, 'kind') === 'worktree'),
        'id',
      ),
    )
  let terminal = string(
    get(
      effects.find((e) => get(e, 'kind') === 'terminal' && get(e, 'role') === 'agent'),
      'id',
    ),
  )
  const incomplete = (): false => {
    if (prepared && !dispatch && get(started.json, 'error', 'data', 'requestSent') === false)
      roleUpdate(`workers-rejected-${role}`, workersFile, role, { mail_start_rejected: true })
    if (dispatch)
      roleUpdate(`workers-orphan-dispatch-${role}`, workersFile, role, {
        task,
        dispatch,
        terminal,
        environment,
        worktree_id: worktreeId,
        start_incomplete: true,
        worktree_terminals: terminal ? [terminal] : null,
      })
    return dispatch ? false : unstarted()
  }
  if (started.rc !== 0 || get(started.json, 'result', 'state') !== 'ready' || !dispatch || !terminal || !worktreeId) {
    let untrusted = false
    if (dispatch && (!terminal || manual)) {
      const shown = runOrca(['orchestration', 'worker-show', '--dispatch', dispatch, '--json'])
      if (receiptOk(shown)) {
        terminal ||= workerTerminal(shown.json)
        untrusted = manual && trustBlocked(shown.json)
      }
    }
    log(
      NAME,
      `worker-start did not report ready with usable resources for ${role} (rc=${started.rc}). Resources are KEPT.`,
    )
    if (untrusted) {
      const machine = string(get(workers, 'machine'))
      const checkout = string(get(workers, 'machine_checkout'))
      const next = restartRemote(context.statusDir, role)
      for (const line of remoteTrustHint(role, terminal, machine, checkout, next)) log(NAME, line)
    } else if (manual && dispatch) log(NAME, restartRemote(context.statusDir, role))
    return incomplete()
  }
  closeEmptyTerminal(role, startup, terminal)
  const row = listedMailWorktree(worktreeId, environment)
  const reportedPath = string(get(row, 'path'))
  const path = prepared && reportedPath ? (toLocal(reportedPath) ?? '') : reportedPath
  const branch = string(get(row, 'branch')).replace(/^refs\/heads\//, '')
  if (!path || !branch) {
    log(
      NAME,
      `the ${role} worktree ${worktreeId} is not in the worktree list; the start is recorded as incomplete. Resources are KEPT.`,
    )
    return incomplete()
  }
  if (
    !roleUpdate(`workers-after-dispatch-${role}`, workersFile, role, {
      task,
      dispatch,
      terminal,
      environment,
      worktree_id: worktreeId,
      worktree_path: path,
      branch,
      worktree_created_by_this_run: true,
      worktree_terminals: prepared ? terminalHandles(worktreeId) : [terminal],
    })
  ) {
    log(NAME, `the ${role} worker started but could not be recorded. Resources are KEPT.`)
    return false
  }
  return true
}
const refused = (result: OrcaResult): boolean => {
  const code = string(get(result.json, 'error', 'code'))
  return Boolean(
    code &&
      (get(result.json, 'error', 'data', 'requestSent') === false ||
        !['runtime_timeout', 'runtime_unavailable', 'remote_runtime_unavailable', 'invalid_runtime_response'].includes(
          code,
        )),
  )
}

type CreatedPart = { worktree: Json; identity: string; unchanged: () => boolean; remove: () => void }

const createPartWorktree = (context: Context, role: string, name: string): CreatedPart | null => {
  const part = context.part
  if (!part) return null
  const head = git(context.repoRoot, 'rev-parse', part.base)
  if (head.rc !== 0 || !head.stdout.trim()) {
    log(NAME, `cannot read the part's base ${part.base}`)
    return null
  }
  const base = head.stdout.trim()
  const stamp = `${part.task}/${context.slug} ${role} ${randomBytes(4).toString('hex')}`
  const file = join(context.statusDir, 'workers.json')
  const previous = asArray(get(readJson(file), 'roles', role, 'creates')) ?? []
  const creation: Creation = { stamp, answer: '' }
  if (!roleUpdate(`workers-creating-${role}`, file, role, { creates: [...previous, creation] })) {
    log(NAME, `cannot record the ${role} worktree creation`)
    return null
  }
  const result = runOrca([
    'worktree',
    'create',
    '--repo',
    context.repo,
    '--name',
    name,
    '--no-parent',
    '--base-branch',
    part.base,
    '--setup',
    context.setup,
    '--comment',
    stamp,
    '--json',
  ])
  let worktree = get(result.json, 'result', 'worktree')
  let listed: Json[] | null = null
  const hasIdentity = (row: Json | undefined): boolean =>
    Boolean(string(get(row, 'instanceId')) && string(get(row, 'identity', 'key')))
  const fromReceipt = hasIdentity(worktree)
  const rejected = refused(result)
  if (!fromReceipt) {
    const settle = envCount('ORCA_CREATE_SETTLE_SECS', 120)
    const interval = Math.max(1, envCount('ORCA_CREATE_SETTLE_INTERVAL', 5))
    for (let waited = 0; ; waited += interval) {
      listed = listWorktrees(part.taskDir)
      const found = listed?.filter((row) => get(row, 'comment') === stamp) ?? []
      worktree = found.length === 1 ? found[0] : undefined
      if (worktree || rejected || waited + interval > settle) break
      sleepSeconds(interval)
    }
  }
  if (!worktree || !hasIdentity(worktree)) {
    if (rejected && listed !== null) {
      creation.answer = 'refused'
      if (!roleUpdate(`workers-created-${role}`, file, role, { creates: [...previous, creation] }))
        log(NAME, `cannot record the ${role} worktree refusal`)
    }
    log(NAME, `worktree create failed for ${role} (${failureDetail(result)})`)
    return null
  }
  creation.answer = string(get(worktree, 'instanceId'))
  const saved = roleUpdate(`workers-created-${role}`, file, role, { creates: [...previous, creation] })
  const identity = `identity:${string(get(worktree, 'identity', 'key'))}`
  const path = toLocal(string(get(worktree, 'path'))) ?? ''
  const branch = string(get(worktree, 'branch')).replace(/^refs\/heads\//, '')
  const unchanged = (): boolean => {
    if (path && branch && onBranch(path, branch)) {
      const result = git(path, 'rev-parse', 'HEAD')
      if (result.rc === 0 && result.stdout.trim() === base) return true
    }
    log(NAME, `the ${role} worktree at ${path} is not at ${base} on ${branch}; it is left as it is`)
    return false
  }
  const remove = (): void => {
    if (!unchanged()) return
    const removed = runOrca(['worktree', 'rm', '--worktree', identity, '--force', '--json'])
    if (removed.rc !== 0) {
      log(NAME, `worktree rm FAILED for ${role} (${failureDetail(removed)}); it is KEPT`)
      return
    }
    if (!roleUpdate(`workers-removed-${role}`, file, role, { creates: previous }))
      log(NAME, `could not record removal of the ${role} worktree`)
  }
  if (!saved) {
    log(NAME, `cannot record the ${role} worktree identity`)
    remove()
    return null
  }
  if (!unchanged()) return null
  if (rejected) {
    log(NAME, `worktree create failed for ${role} (${failureDetail(result)})`)
    remove()
    return null
  }
  if (context.setup === 'run') {
    if (!fromReceipt) {
      log(NAME, `cannot verify setup of the ${role} worktree at ${path}; it is KEPT`)
      return null
    }
    const state = setupState(result)
    if (state && !setupSucceeded(state)) {
      log(NAME, `the repository setup hook did not succeed for ${role} (state '${state}')`)
      remove()
      return null
    }
  }
  return { worktree, identity, unchanged, remove }
}

const setupState = (result: OrcaResult): string => {
  const effects = asArray(get(result.json, 'result', 'effects')) ?? []
  return (
    string(get(result.json, 'result', 'setup', 'state')) ||
    string(get(result.json, 'result', 'setup', 'status')) ||
    string(
      get(
        effects.find((entry) => get(entry, 'kind') === 'setup'),
        'state',
      ),
    )
  )
}
const setupSucceeded = (state: string): boolean =>
  ['succeeded', 'success', 'completed', 'not_applicable', 'skipped'].includes(state)

const launchRole = (context: Context, role: string): boolean => {
  if (get(readJson(join(context.statusDir, 'workers.json')), 'transport') === 'mail')
    return launchMailRole(context, role)
  const pathSlug = context.part ? `${context.part.task}_${context.slug}` : context.slug
  const name = role === 'design' ? pathSlug : `${pathSlug}-${role.replaceAll('_', '-')}`
  const title = context.part ? `${context.part.task}/${context.slug}/${role}` : `${context.slug}/${role}`
  const roleDir = join(context.statusDir, 'roles', role)
  const workersFile = join(context.statusDir, 'workers.json')
  const agent = string(get(context.config, 'roles', role, 'agent'))
  const model = string(get(context.config, 'roles', role, 'model'))
  const effort = string(get(context.config, 'roles', role, 'effort'))
  if (agent === '') {
    log(NAME, `role '${role}' has no agent resolved`)
    return false
  }

  const partWorktree = context.part ? createPartWorktree(context, role, name) : null
  if (context.part && !partWorktree) return false
  const listed = context.part ? null : runOrca(['worktree', 'list', '--repo', context.repo, '--json'])
  const worktrees = asArray(get(listed?.json, 'result', 'worktrees'))
  if (listed && (listed.rc !== 0 || worktrees === null)) {
    log(NAME, `cannot list worktrees for ${context.repo} (rc=${listed.rc}); refusing to guess whether one exists`)
    return false
  }
  const matches = worktrees?.filter((entry) => get(entry, 'displayName') === name) ?? []
  if (matches.length > 1) {
    log(NAME, `${matches.length} worktrees are named '${name}' in ${context.repo}; refusing to guess which one`)
    return false
  }
  let worktree: Json | null = partWorktree?.worktree ?? matches[0] ?? null
  let created = partWorktree ? string(get(worktree, 'id')) : ''
  if (partWorktree) log(NAME, `created the ${role} worktree for ${name}`)
  else if (worktree !== null) log(NAME, `reusing the existing worktree for ${name}`)
  else {
    const createdResult = runOrca([
      'worktree',
      'create',
      '--repo',
      context.repo,
      '--name',
      name,
      '--no-parent',
      '--setup',
      context.setup,
      '--json',
    ])
    worktree = get(createdResult.json, 'result', 'worktree') ?? null
    let adopted = false
    if (createdResult.rc !== 0 || worktree === null) {
      const code = string(get(createdResult.json, 'error', 'code'))
      const message = string(get(createdResult.json, 'error', 'message'))
      const detail = [code, message].filter((part) => part !== '').join(': ')
      if (code === 'runtime_unavailable') {
        worktree = awaitCreated(context, name)
        if (worktree === null) {
          log(
            NAME,
            `worktree create failed for ${role} (rc=${createdResult.rc})${detail ? `; ${detail}` : ''}; the worktree ${name} did not appear within ${envCount('ORCA_CREATE_SETTLE_SECS', 120)}s`,
          )
          return false
        }
        log(NAME, `worktree create for ${role} reported ${code}, but Orca created ${name} afterwards; adopting it`)
        adopted = true
      } else {
        log(NAME, `worktree create failed for ${role} (rc=${createdResult.rc})${detail ? `; ${detail}` : ''}`)
        return false
      }
    }
    created = string(get(worktree, 'id'))
    if (context.setup === 'run' && adopted) {
      log(
        NAME,
        `cannot verify that the repository setup hook succeeded for ${role} (no receipt); refusing to start a worker on it. The worktree is KEPT`,
      )
      log(NAME, `worktree=${created}  inspect with: ${orcaBin()} worktree list --repo ${context.repo} --json`)
      return false
    }
    if (context.setup === 'run') {
      const state = setupState(createdResult)
      if (state && !setupSucceeded(state)) {
        log(
          NAME,
          `the repository setup hook did not succeed for ${role} (state '${state}'); refusing to start a worker on it`,
        )
        if (runOrca(['worktree', 'rm', '--worktree', `id:${created}`, '--force', '--json']).rc === 0) {
          log(NAME, `the worktree this call created for ${role} was removed`)
        } else log(NAME, `worktree rm FAILED for ${role}; it is KEPT`)
        return false
      }
    }
  }
  const worktreeId = string(get(worktree, 'id'))
  const receivedPath = string(get(worktree, 'path'))
  const worktreePath = receivedPath === '' ? '' : (toLocal(receivedPath) ?? '')
  const branch = string(get(worktree, 'branch')).replace(/^refs\/heads\//, '')
  if (worktreeId === '' || worktreePath === '' || !isDir(worktreePath)) {
    log(NAME, `the ${role} worktree has no usable id/path`)
    return false
  }
  if (branch === '') {
    log(NAME, `the ${role} worktree receipt has no branch; refusing to guess`)
    return false
  }
  if (created === '') {
    const status = workerStatus(worktreePath)
    if (status.rc !== 0) {
      log(NAME, `cannot read the status of the existing worktree ${worktreePath}`)
      return false
    }
    if (status.stdout !== '') {
      log(NAME, `the existing worktree ${worktreePath} is dirty; commit or clean it first`)
      return false
    }
  }

  let agentTerminal = ''
  const kept = (message: string): void => {
    log(NAME, message)
    log(
      NAME,
      `run=${context.run} role=${role} worktree=${worktreeId} path=${worktreePath} branch=${branch} terminal=${agentTerminal || 'none'}`,
    )
  }
  const cleanupBeforeTask = (): void => {
    if (partWorktree) {
      partWorktree.remove()
      return
    }
    if (created === '') {
      log(NAME, `the ${role} worktree was reused, so it is kept`)
      return
    }
    const removed = runOrca(['worktree', 'rm', '--worktree', `id:${created}`, '--force', '--json'])
    if (removed.rc === 0) log(NAME, `the worktree this call created for ${role} was removed`)
    else log(NAME, `worktree rm FAILED for ${role} (rc=${removed.rc}); it is KEPT`)
  }
  const rolewrite = (site: string, file: string, content: string): boolean => {
    if (write(site, file, content)) return true
    kept(`cannot write ${file}`)
    cleanupBeforeTask()
    return false
  }
  if (created !== '' && !partWorktree) {
    const parentHead = git(context.repoRoot, 'rev-parse', 'HEAD')
    const childHead = git(worktreePath, 'rev-parse', 'HEAD')
    const parentId = parentHead.rc === 0 ? parentHead.stdout.trim() : ''
    const childId = childHead.rc === 0 ? childHead.stdout.trim() : ''
    if (parentId === '' || childId === '') {
      kept(`cannot compare the ${role} worktree's base with the parent checkout`)
      cleanupBeforeTask()
      return false
    }
    if (parentId !== childId) {
      if (git(worktreePath, 'merge-base', '--is-ancestor', childId, parentId).rc === 0) {
        if (git(worktreePath, 'merge', '--ff-only', parentId).rc !== 0) {
          kept(`the ${role} worktree is behind the parent checkout and cannot be fast-forwarded`)
          cleanupBeforeTask()
          return false
        }
        log(NAME, `fast-forwarded the ${role} worktree to the parent checkout (${parentId})`)
      } else if (git(worktreePath, 'merge-base', '--is-ancestor', parentId, childId).rc !== 0) {
        kept(`the ${role} worktree's base (${childId}) is unrelated to the parent checkout (${parentId})`)
        cleanupBeforeTask()
        return false
      }
    }
  }
  if (!rolewrite(`status-${role}`, join(roleDir, 'status.json'), '{"status":"starting"}')) return false
  if (
    !roleUpdate(`workers-worktree-${role}`, workersFile, role, {
      worktree_id: worktreeId,
      worktree_path: worktreePath,
      branch,
      worktree_created_by_this_run: created !== '',
      worktree_terminals: null,
    })
  ) {
    kept(`cannot record the ${role} worktree`)
    cleanupBeforeTask()
    return false
  }
  if (context.divides && role === 'design') {
    try {
      mkdirSync(join(context.statusDir, 'parts'), { recursive: true })
      const parts = partConfig(context.statusDir)
      if (!parts) throw new Error('cannot read part_config')
      const guide = renderSplitGuide({
        slug: context.slug,
        branch,
        dir: shellQuote(context.statusDir),
        roleDir: shellQuote(roleDir),
        division: shellQuote(join(context.statusDir, DIVISION_FILE)),
        reviewed: context.reviewMode === 'on',
        parts,
        orcaBin: shellQuote(orcaBin()),
        script: (name) =>
          shellQuote(join(['awaiting-user.ts', 'record-division.ts'].includes(name) ? SCRIPTS : HERE, name)),
        askVia: context.askVia,
        askWaitMs: ASK_WAIT_MS,
      })
      if (!write('split-guide', join(context.statusDir, 'split-guide.md'), guide)) throw new Error('write failed')
    } catch {
      kept('cannot write split-guide.md')
      cleanupBeforeTask()
      return false
    }
  }
  const spec = renderSpec(context, role)
  // ★ **Run を必ず名指しする**（task-create も worker-start も）。--run の無い呼び出しは、Orca が親端末の current の
  //   Run（その端末が最後に作った Run）に載せる。2026-11-10（3.10.16）、task-a の --phase exec が、あとから
  //   別の repo で作った infra-repo の Run に exec と exec_review を作り、自分の待機に通知が一度も届かなかった。
  //   親端末が coordinate する Run なら current でなくても Orca は受け付ける。run-use で束縛を移さない — run-use は
  //   その端末の他の Run の束縛を外し、そちらの待機の受信箱を止める
  const taskCreated = runOrca([
    'orchestration',
    'task-create',
    '--spec',
    spec,
    '--task-title',
    title,
    '--run',
    context.run,
    '--from',
    context.parent,
    '--json',
  ])
  const task = string(get(taskCreated.json, 'result', 'task', 'id'))
  if (taskCreated.rc !== 0) {
    if (task !== '') {
      kept(
        `task-create failed for ${role} (rc=${taskCreated.rc}) but returned task id ${task}; a Task may exist. Resources are KEPT.`,
      )
      log(NAME, `task=${task}  inspect with: ${orcaBin()} orchestration task-list --run ${context.run} --json`)
    } else {
      kept(`task-create failed for ${role} (rc=${taskCreated.rc}); no Task was created`)
      cleanupBeforeTask()
    }
    return false
  }
  if (task === '') {
    kept(`task-create returned success but no task id for ${role}; a Task may exist. Resources are KEPT.`)
    log(NAME, `inspect with: ${orcaBin()} orchestration task-list --run ${context.run} --json`)
    return false
  }
  // ★ 別の Run の Task に worker を起こさない。その worker の通知はこの dispatch の待機に届かない。
  //   receipt に Run が無ければ（古い Orca）、--run を渡したことに頼る
  const taskRun = string(get(taskCreated.json, 'result', 'task', 'run_id'))
  if (taskRun !== '' && taskRun !== context.run) {
    kept(
      `task-create put the ${role} task ${task} in Run ${taskRun}, not in Run ${context.run} recorded for this dispatch; no worker was started. Resources are KEPT.`,
    )
    log(NAME, `inspect with: ${orcaBin()} orchestration task-list --run ${taskRun} --json`)
    return false
  }
  if (!roleUpdate(`workers-after-task-${role}`, workersFile, role, { task })) {
    kept(`the ${role} task was created but could not be recorded. Resources are KEPT.`)
    log(NAME, `task=${task}  inspect with: ${orcaBin()} orchestration task-list --run ${context.run} --json`)
    return false
  }
  // ★ 作成直後の空シェルは agent terminal が生まれる前に 1 枚と確定できたときだけ閉じる。
  const startupTerminal = emptyTerminal(created, context.setup)
  const args = ['--agent', agent]
  if (model !== '') {
    args.push('--model', model)
    if (effort !== '') args.push('--effort', effort)
  }
  log(NAME, `${role} runs agent=${agent} model=${model || '<orca default>'} effort=${effort || '<orca default>'}`)
  if (partWorktree && !partWorktree.unchanged()) return false
  const tier = workerTier(get(context.config, 'roles', role))
  const started = withWorkerTier(worktreePath, tier, () =>
    runOrca([
      'orchestration',
      'worker-start',
      '--task',
      task,
      '--worktree',
      partWorktree?.identity ?? `id:${worktreeId}`,
      ...args,
      '--run',
      context.run,
      '--from',
      context.parent,
      '--json',
    ]),
  )
  const state = string(get(started.json, 'result', 'state'))
  const dispatch = string(get(started.json, 'result', 'dispatchId'))
  // ★ 別の Run に作られた dispatch は役の dispatch として記録しない。記録すると、待機は届かない worker_done を待ち、
  //   その Run の待機は知らない dispatch の通知で止まる（2026-11-10 の実測と同じ形）。止め方を言って止まる
  const dispatchRun = string(get(started.json, 'result', 'runId'))
  if (dispatch !== '' && dispatchRun !== '' && dispatchRun !== context.run) {
    kept(
      `worker-start put the ${role} dispatch ${dispatch} in Run ${dispatchRun}, not in Run ${context.run} recorded for this dispatch; it is NOT recorded as the ${role} dispatch. Resources are KEPT.`,
    )
    log(NAME, `stop it with: ${orcaBin()} orchestration worker-stop --dispatch ${dispatch} --json`)
    return false
  }
  const effects = asArray(get(started.json, 'result', 'effects')) ?? []
  agentTerminal = string(
    get(
      effects.find((effect) => get(effect, 'kind') === 'terminal' && get(effect, 'role') === 'agent'),
      'id',
    ),
  )
  const recordOrphan = (shown: Json | null): void => {
    if (dispatch === '') return
    const terminal = agentTerminal || workerTerminal(shown)
    if (
      !roleUpdate(`workers-orphan-dispatch-${role}`, workersFile, role, {
        dispatch,
        terminal,
        start_incomplete: true,
        worktree_terminals: terminalHandles(worktreeId),
      })
    ) {
      log(NAME, `the dispatch id could not be recorded either; wait on dispatch=${dispatch} by hand`)
    }
  }
  if (started.rc !== 0 || state !== 'ready' || dispatch === '') {
    if (partWorktree && !dispatch && refused(started)) {
      if (adoptStart(context.statusDir, role) === 'none') cleanupBeforeTask()
      if (get(started.json, 'error', 'code') === 'nested_worker_depth_exceeded')
        log(
          NAME,
          'Orca does not allow a worker at this depth. Ask the user to set Settings > Orchestration > Nested worker depth to at least 2, then run the same command again. Do not build it yourself.',
        )
      else log(NAME, `worker-start refused ${role} (${failureDetail(started)})`)
      return false
    }
    const shownResult =
      dispatch === '' ? null : runOrca(['orchestration', 'worker-show', '--dispatch', dispatch, '--json'])
    const shown = shownResult !== null && receiptOk(shownResult) ? shownResult.json : null
    recordOrphan(shown)
    log(
      NAME,
      `worker-start did not report ready for ${role} (rc=${started.rc} state='${state || 'none'}'). Resources are KEPT.`,
    )
    log(NAME, `inspect with: ${orcaBin()} orchestration task-list --run ${context.run} --json`)
    // ★ **codex がフォルダの信頼を求めて止まった起動なら、解き方をその場で言う**（lib/trust.ts）。2026-09-24 の
    //   web-platform: agent-trust-workspace で落ち、worker-show を読むまで原因が分からなかった
    if (dispatch !== '') {
      if (trustBlocked(shown)) {
        const retry = recoverCommand(context.statusDir, role)
        for (const line of trustHint(role, workerTerminal(shown), worktreePath, retry)) log(NAME, line)
      }
    }
    return false
  }
  if (agentTerminal === '') {
    const shown = runOrca(['orchestration', 'worker-show', '--dispatch', dispatch, '--json'])
    recordOrphan(receiptOk(shown) ? shown.json : null)
    log(NAME, `worker-start reported ready for ${role} but returned no agent terminal handle. Resources are KEPT.`)
    log(
      NAME,
      `task=${task} dispatch=${dispatch}  inspect with: ${orcaBin()} orchestration worker-show --dispatch ${dispatch} --json`,
    )
    return false
  }
  closeEmptyTerminal(role, startupTerminal, agentTerminal)
  const terminals = terminalHandles(worktreeId)
  if (terminals === null) {
    log(NAME, `could not inventory the terminals in the ${role} worktree; cleanup will refuse to remove it`)
  }
  if (
    !roleUpdate(`workers-after-dispatch-${role}`, workersFile, role, {
      dispatch,
      terminal: agentTerminal,
      worktree_terminals: terminals,
    })
  ) {
    kept(`the ${role} worker started but the dispatch id could not be recorded. Resources are KEPT.`)
    log(NAME, `task=${task} dispatch=${dispatch}`)
    log(NAME, `inspect with: ${orcaBin()} orchestration worker-show --dispatch ${dispatch} --json`)
    return false
  }
  return true
}
// 移植元の理由（bin/orca-start.sh）:
// ★ `--resume` は **design 段の起動が途中で落ちた status dir を続ける。**記録済みの依頼と
//   Run を使い、dispatch の無い役だけを起こす（exec 段は元から続きなので付けない）。
//
// ★ **exec は design が終わってからでないと起こせない。**計画が無いうちに実装させられない
//   ので、起動は 2 段に分かれる。`--phase design`（既定）が 1 段目、`--phase exec` が
//   2 段目である。**待ちはこのコマンドに持たせない** — 呼び出し側が `orca-wait.ts` で
//   待ってから 2 段目を呼ぶ（`orca-issue.ts` の phase 分割と同じ理由）。
// Exit: 0 / 1 = 起動できなかった / 2 = 使用法エラー
//
// ★ **続きの起動**（exec 段と --resume）は既存の status dir の記録を引き継ぐ
//
// ★ **取り込み方は起動時に 1 度だけ決める。**続きの起動で変えると、記録と実際の取り込みが
//   食い違い、merge と PR の両方が走りうる
//
// ★ slug は path になるので **fail closed に検証する**。../ で .dispatch の外へ出さない
//
// ★ repo は **常に親 checkout そのもの**を exact な path selector で指す。
//   `--repo` は受け付けない (round 2 finding 4): 別 repo を指されると worker はそこで動く
//   のに merge 先は $RR のままになり、誤 merge か不可解な失敗になる
//
// ★ failpoint は **呼び出し地点の ID** で撃つ (round 3 finding 6)。
//   同じ workers.json でも「Task 前」と「Task 後」は別の境界であり、
//   basename で比較すると狙った側を一度も発火させられない。
//   site は run / status / workers-initial / workers-after-task / workers-after-dispatch
//
// ★ **jq の出力を検査せずに write へ渡さない。**入力が空なら jq は空を返して 0 で終わるので、
//   握り潰すと workers.json を空で上書きし、branch と integration_branch が復元不能に消える
//
// ★ ORCA_BIN は path のことも PATH 上の command 名のこともある（WSL2 の `orca-ide`）。
//   command 名に -x を当てると必ず落ちる
//
// ★ **設定は資源を作る前に解決する。**壊れた config で worktree と Task を作ってから
//   落ちると、片付けの要る残骸だけが残る。config-resolve は読めない設定で exit 1 を返す。
//   設定が 1 つも無いのは正常で、そのとき各ロールは既定 tuple (lib/config.ts) で走る。
//
// ★ **起動順は reviewer が先** (spec 5-1 T4a)。design は起動直後にレビューを依頼しうるので、
//   その時点で reviewer の dispatch が workers.json に無いと、依頼が宛先不明で落ちる。
//
// ★ **2 段目。**design が成功していることと、その計画が実在することを確かめてから起こす。
//
// ★ **空の計画で実装させない。**plan.md が無い／空なら、exec は何を作るか知らないまま走る
//
// ★ **reviewer が先**（T4a と同じ理由）。exec は起動直後にレビューを依頼しうるので、
//   その時点で exec_review の dispatch が workers.json に無いと宛先不明で落ちる。
//   **やり直しでは起きている reviewer を起こし直さない**（実測 2026-09-19: exec_review が
//   起きたあと exec の worktree create だけが落ちた）。起こし直すと先の reviewer が
//   workers.json から外れ、誰にも使われないまま retained で残る。
//
// ★ **続ける元が揃っていなければ何も起こさない。**依頼か記録が無いまま起こすと、
//   何を頼まれたか分からない worker ができる
//
// ★ 続きの起動（exec 段と --resume）は記録の続きである。依頼も Run も上書きしない
//
// ★ `.dispatch/` を repo の除外へ入れる（実測: 入れないと親が常に `?? .dispatch/` で
//   dirty になり、merge の dirty ガードが必ず発火する）。
//   linked worktree では --git-path が絶対パスを返すので、相対のときだけ足す
//
// ★ **解決した tuple を全ロール分まとめて先に置く。**あとから「この worker は何で
//   走ったのか」を receipt 無しで答えられるようにする。未設定の model / effort は
//   キー自体を置かない（config-resolve の出力と同じ形にし、未設定と空文字を混ぜない）。
// ★ **取り込み先の役を 1 箇所で決める。**merge も PR も同じ値を読む。別々に判断すると
//   必ずずれる。今は design だけだが、実装役が増えたらここが変わる。
//   取り込み方（merge / pr）も同じく起動時に記録し、Step 4 と merge / PR の両スクリプトが読む。
//
// ★ 続きの起動は tuple だけを足す。**既存の役の記録を上書きしない**
// ★ **既にある Run に作るときは、current の Run ではなく、その Run をこの端末が coordinate しているかを見る。**
//   この端末があとで別の Run を作っていても、coordinate していれば task-create / worker-start の --run がそこへ作る
//   （続きの段、Issue モードの 2 バッチ目以降、Step 2 の 2 タスク目以降）。current と比べていた版は、間に同じ端末で
//   別の Run を作ると相乗りを拒んだ。coordinate していなければ（run-use で別の Run に移したなど）Orca も拒むが、
//   worktree を作る前にここで止める
const coordinates = (runId: string, parent: string, source: string): boolean => {
  const shown = runOrca(['orchestration', 'run-show', '--id', runId, '--json'])
  if (!receiptOk(shown)) {
    log(NAME, `cannot read Run ${runId} ${source} (${failureDetail(shown)})`)
    return false
  }
  const coordinator = string(get(shown.json, 'result', 'run', 'coordinator_handle'))
  if (coordinator === parent) return true
  log(
    NAME,
    `Run ${runId} ${source} is not coordinated by this terminal ${parent} (its coordinator is ${coordinator || 'none'}); nothing was created`,
  )
  // ★ 親の会話が再開されて端末の handle が変わると、ここで止まる（2026-12-13）。閉じた端末からの引き継ぎは orca-rebind.ts
  log(
    NAME,
    `  if that terminal is closed, take the Run over from this one first: node ${join(HERE, 'orca-rebind.ts')} --status-dir <the status dir of each task in that Run>`,
  )
  return false
}

const orcaReady = (): boolean => {
  const bin = orcaBin()
  if (bin.includes('/')) {
    try {
      accessSync(bin, constants.X_OK)
    } catch {
      log(NAME, `the Orca CLI is not at ${bin}`)
      return false
    }
  } else if (which(bin) === null) {
    log(NAME, `the Orca CLI '${bin}' is not on PATH`)
    return false
  }
  const runtime = runOrca(['status', '--json'])
  if (runtime.rc !== 0 || get(runtime.json, 'result', 'runtime', 'reachable') !== true) {
    log(NAME, 'the Orca runtime is not reachable')
    return false
  }
  return true
}

const startPart = ({
  taskDir,
  slug,
  requestFile,
  resume,
  phase,
}: {
  taskDir: string
  slug: string
  requestFile: string
  resume: boolean
  phase: string
}): number => {
  if (!validSlug.test(slug)) return die(NAME, `invalid slug: ${slug} (use ^[a-z0-9][a-z0-9-]{0,29}$)`)
  if (phase !== 'design' && phase !== 'exec') return die(NAME, `--phase must be design or exec: ${phase}`)
  const building = phase === 'exec'
  const continuing = resume || building
  if (!building && (resume ? Boolean(requestFile) : !requestFile))
    return die(NAME, '--part-of requires --request-file or --resume')
  if (!continuing && !readable(requestFile)) return die(NAME, `--request-file is not readable: ${requestFile}`)
  if (!continuing && !nonempty(requestFile)) return die(NAME, `--request-file must not be empty: ${requestFile}`)
  const nothing = (reason?: string): number => {
    if (reason) log(NAME, reason)
    log(NAME, 'nothing was created')
    return 1
  }
  taskDir = resolve(taskDir)
  if (partOf(taskDir)) return nothing(`${taskDir} is itself a part; a part cannot be split again`)
  if (!isSplit(taskDir)) return nothing(`${taskDir} is not being built in parts`)
  const config = partConfig(taskDir)
  if (!config) return nothing(`${taskDir} was divided by an older version; stop it, clean it up and dispatch it again`)
  const lockError = holdStart(taskDir)
  if (lockError) return nothing(lockError)
  try {
    const statusDir = join(taskDir, '.dispatch', slug)
    const workersFile = join(statusDir, 'workers.json')
    const prior = asObject(readJson(workersFile))
    const request = join(statusDir, 'request.md')
    const agreed = approval(taskDir)
    if (!agreed)
      return nothing(
        `the user has not agreed to the division; record the agreed slugs in ${DIVISION_FILE} with record-division.ts first`,
      )
    if (!agreed.slugs.includes(slug)) {
      const next = existsSync(workersFile)
        ? 'stop any open= roles with orca-stop.ts, confirm their stop, then record --not-used'
        : 'use record-division.ts --parts after agreement, or --add for a retry or correction'
      return nothing(`part ${slug} is not in the division the user agreed to; ${next}`)
    }
    const { review_mode: reviewMode, phase_b: phaseB, setup, roles } = config
    const order = reviewMode === 'on' ? [`${phase}_review`, phase] : [phase]
    const currentPart = continuing ? partState(statusDir) : null
    if (currentPart) {
      if (
        !prior ||
        !asObject(prior.roles) ||
        get(prior, 'part_of') !== taskDir ||
        !asObject(readJson(join(statusDir, 'run.json'))) ||
        !nonempty(request)
      )
        return nothing(`there is no part ${slug} to ${building ? 'build' : 'resume'}`)
      if (currentPart.merged) return nothing(`part ${slug} is already merged`)
      if (currentPart.notUsed) return nothing(`part ${slug} was recorded as not used`)
      if (order.some((name) => existsSync(join(statusDir, 'roles', name, 'stopped.json'))))
        return nothing(
          `part ${slug} was told to stop; once it shows as stopped, record it as not used and start again under a new slug`,
        )
      if (building && currentPart.role === 'design')
        return nothing(`part ${slug} has no exec phase; its design builds it`)
      const dispatch = string(get(prior, 'roles', phase, 'dispatch'))
      if (dispatch)
        return nothing(
          get(prior, 'roles', phase, 'start_incomplete') === true
            ? incompleteStart(statusDir, slug, phase, dispatch)
            : `the ${phase} role has already started`,
        )
      if (building && currentPart.state !== 'planned')
        return nothing(`part ${slug} is ${currentPart.state}, not planned`)
      if (building && !nonempty(join(statusDir, 'plan.md'))) return nothing('plan.md is missing or empty')
    } else if (existsSync(workersFile)) {
      return nothing(`part ${slug} already exists; pick a different slug, or continue it with --resume`)
    }

    if (!orcaReady()) return nothing()
    const owner = coordinatorHandle(taskDir)
    if ('error' in owner) return nothing(owner.error)
    const parent = owner.handle
    const taskWorkers = readJson(join(taskDir, 'workers.json'))
    const role = string(get(taskWorkers, 'integration_role'))
    const repoRoot = string(get(taskWorkers, 'roles', role, 'worktree_path'))
    const branch = string(get(taskWorkers, 'roles', role, 'branch'))
    if (!repoRoot || !branch || !onBranch(repoRoot, branch)) {
      const actual = repoRoot ? git(repoRoot, 'symbolic-ref', '--short', 'HEAD').stdout.trim() : ''
      return nothing(
        `${repoRoot || 'coordinator worktree'} is on '${actual || 'unknown'}', not on ${branch || 'the recorded branch'}`,
      )
    }
    const status = workerStatus(repoRoot)
    if (status.rc !== 0) return nothing(`cannot read the status of ${repoRoot}`)
    if (status.stdout)
      return nothing(
        `${repoRoot} has uncommitted changes; commit them first: a part starts from the last commit of ${branch}`,
      )
    if (!building && !(currentPart && inProgress(currentPart))) {
      const running = partDirs(taskDir).filter((dir) => dir !== statusDir && inProgress(partState(dir))).length
      if (running >= agreed.atOnce)
        return nothing(`${running} parts are already running or waiting to go on; wait for one to finish first`)
    }
    const root = string(get(readJson(join(taskDir, 'run.json')), 'repo_root'))
    const hostPath = root ? toHost(root) : null
    if (!hostPath) return nothing('cannot read the repository for the parts')
    const record = holdParts(taskDir, parent)
    if (!record) return nothing('cannot hold the Run of the parts')
    const reviewDir = join(statusDir, 'review')
    const resultRole = integrationRole(phaseB)
    try {
      mkdirSync(reviewDir, { recursive: true })
      for (const name of order) mkdirSync(join(statusDir, 'roles', name), { recursive: true })
      if (!continuing) writeFileSync(request, readFileSync(requestFile))
    } catch {
      return nothing(`cannot materialize the request or role directories in ${statusDir}`)
    }
    if (!continuing) {
      if (
        !write('run', join(statusDir, 'run.json'), JSON.stringify({ ...record, repo_root: repoRoot })) ||
        !write(
          'workers-initial',
          workersFile,
          JSON.stringify({
            run_id: record.run_id,
            integration_branch: branch,
            integration_role: resultRole,
            integration: 'merge',
            cleanup: 'end',
            ask_via: 'coordinator',
            review_mode: reviewMode,
            phase_b: phaseB,
            part_of: taskDir,
            roles: Object.fromEntries(
              Object.entries(roles).map(([name, tuple]) => [name, { ...object(tuple), retained: false }]),
            ),
          }),
        )
      )
        return nothing(`cannot write the part record in ${statusDir}`)
    } else if (get(readJson(join(statusDir, 'run.json')), 'run_id') !== record.run_id) {
      return nothing(`the part ${slug} is not recorded in Run ${record.run_id}`)
    }
    const context: Context = {
      slug,
      repoRoot,
      repo: `path:${hostPath}`,
      statusDir,
      reviewDir,
      parent,
      run: record.run_id,
      config: { roles, integration_role: resultRole },
      reviewMode,
      phaseB,
      setup,
      designMode: 'plan',
      askVia: 'coordinator',
      divides: false,
      part: { task: basename(taskDir), taskDir, base: `refs/heads/${branch}` },
    }
    for (const name of order) {
      let current = get(readJson(workersFile), 'roles', name)
      if (!string(get(current, 'dispatch')) && string(get(current, 'task'))) {
        if (adoptStart(statusDir, name) === 'unreadable') return nothing(`cannot read whether ${name} was started`)
        current = get(readJson(workersFile), 'roles', name)
      }
      const dispatch = string(get(current, 'dispatch'))
      if (dispatch) {
        if (get(current, 'start_incomplete') === true) return nothing(incompleteStart(statusDir, slug, name, dispatch))
        if (name === phase) return nothing(`the ${phase} role has already started`)
        continue
      }
      if (launchRole(context, name)) continue
      if (!building) {
        const recorded = object(get(readJson(workersFile), 'roles'))
        const rows = listWorktrees(taskDir)
        const worktrees = rows && partWorktrees(statusDir, rows)
        if (
          !Object.values(recorded).some((data) => string(get(data, 'dispatch')) || string(get(data, 'task'))) &&
          worktrees &&
          worktrees.listed.length === 0 &&
          worktrees.unknown.length === 0
        ) {
          rmSync(statusDir, { recursive: true, force: true })
          return nothing()
        }
      }
      log(
        NAME,
        `continue with: ORCA_BIN=${shellQuote(orcaBin())} ORCA_TERMINAL_HANDLE=${shellQuote(parent)} node ${shellQuote(join(HERE, 'orca-start.ts'))} --part-of ${shellQuote(taskDir)} --slug ${slug} ${building ? '--phase exec' : '--resume'}`,
      )
      return 1
    }
    process.stdout.write(`status_dir=${statusDir}\nrun_id=${record.run_id}\n`)
    return 0
  } finally {
    releaseStart(taskDir)
  }
}

// --machine の 1 つから、--transport mail の旗と同じ値と、手で起こした遠くのタスクの記録を引く。起こせなければ理由を言って null。
// ★ 遠くの設定（remote）を読むのはここだけ。続きの段は workers.json を読む — 途中で設定が変わっても同じマシンで続ける
// 引数の config の integration と ask_via も、遠くで使う値に書き換える
const resolveMachine = (
  environment: string,
  repoRoot: string,
  branch: string,
  config: JsonObject,
  integration: string,
): { flags: Record<string, string>; record: JsonObject } | null => {
  const refuse = (reason: string): null => {
    log(NAME, `${reason}; nothing was created`)
    return null
  }
  const remote = readRemote()
  if ('error' in remote) return refuse(`cannot read the machines in the global configuration: ${remote.error}`)
  const command = `node ${shellQuote(join(HERE, 'orca-remote.ts'))}`
  if (!remote.enabled) return refuse(`dispatch to other machines is turned off; turn it on with: ${command} enable`)
  const target = `--environment ${shellQuote(environment)}`
  const root = `--repo-root ${shellQuote(repoRoot)}`
  const setup = `find its checkout with: ${command} probe ${target} ${root}, then save it with: ${command} save ${target} --checkout <absolute path> --max-parts <1-4> ${root}`
  const machine = remote.machines.find((entry) => entry.environment === environment)
  if (!machine) return refuse(`the machine ${environment} is not registered; ${setup}`)
  const repo = originRepo(repoRoot)
  if (!repo) return refuse(`cannot read owner/repo from the origin of ${repoRoot}`)
  const entry = machineRepo(machine, repo)
  if (!entry) return refuse(`${machine.name} has no checkout registered for ${repo}; ${setup}`)
  if (!entry.verified) return refuse(`the checkout of ${repo} on ${machine.name} is not verified; ${setup}`)
  // roles には、あとの段で起こす役も入っている
  const missing = Object.entries(object(config.roles)).flatMap(([role, tuple]) => {
    const agent = string(get(tuple, 'agent'))
    return machine.agents.includes(agent) ? [] : [`the role '${role}' uses ${agent}`]
  })
  if (missing.length) return refuse(`${machine.name} does not have the agent: ${missing.join(', ')}`)
  const head = git(repoRoot, 'rev-parse', 'HEAD').stdout.trim()
  const pushed = remoteHead(repoRoot, branch)
  if (!pushed)
    return refuse(
      `${branch} is at ${head} here but is not on origin (or origin could not be read); push it, then start again`,
    )
  if (head !== pushed)
    return refuse(
      `${branch} is at ${head} here but at ${pushed} on origin; push it (pull first if origin is ahead), then start again`,
    )
  if (!hostReachable(environment)) return refuse(`${machine.name} is not reachable`)
  const fixed = Object.entries({ integration, ask_via: 'parent' }).flatMap(([key, value]) => {
    const asked = string(config[key])
    config[key] = value
    return asked === value ? [] : [`${key} is fixed to ${value} (not ${asked})`]
  })
  if (fixed.length) log(NAME, `on ${machine.name}, ${fixed.join(' and ')}`)
  return {
    flags: {
      '--transport': 'mail',
      '--on': environment,
      '--host-repo': entry.selector,
      '--base-branch': `origin/${branch}`,
      '--worker-orca': machine.orcaBin,
    },
    record: { origin: 'manual', machine: machine.name, machine_checkout: entry.checkout },
  }
}

const main = (argv: string[]): number => {
  let requestFile = ''
  let slug = ''
  let objective = ''
  let repoRoot = ''
  let runIn = ''
  let agent = ''
  let model = ''
  let effort = ''
  let serviceTier = ''
  let designMode = ''
  let askVia = ''
  let reviewOverride: string | null = null
  let phaseOverride: string | null = null
  let integration = ''
  let lightMode = ''
  let cleanup = ''
  let phase = 'design'
  let resume = false
  let unattended = false
  let weightIn = ''
  let partsOf = ''
  let partFlag = false
  let machine = ''
  const used: string[] = []
  const mailFlags: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] ?? ''
    used.push(flag)
    if (flag === '--resume') {
      resume = true
      continue
    }
    if (flag === '--unattended') {
      unattended = true
      continue
    }
    if (
      [
        '--transport',
        '--repos-file',
        '--on',
        '--host-repo',
        '--base-branch',
        '--worker-orca',
        '--request-file',
        '--slug',
        '--objective',
        '--repo-root',
        '--run',
        '--agent',
        '--model',
        '--effort',
        '--service-tier',
        '--design-mode',
        '--ask-via',
        '--review-mode',
        '--phase-b',
        '--integration',
        '--light-mode',
        '--cleanup',
        '--phase',
        '--weight',
        '--part-of',
        '--machine',
      ].includes(flag ?? '')
    ) {
      if (i + 1 >= argv.length) die(NAME, `${flag} requires a value`)
      const value = argv[++i] ?? ''
      if (['--transport', '--on', '--host-repo', '--base-branch', '--worker-orca', '--repos-file'].includes(flag ?? ''))
        mailFlags[flag ?? ''] = value
      if (flag === '--request-file') requestFile = value
      if (flag === '--slug') slug = value
      if (flag === '--objective') objective = value
      if (flag === '--repo-root') repoRoot = value
      if (flag === '--run') runIn = value
      if (flag === '--agent') agent = value
      if (flag === '--model') model = value
      if (flag === '--effort') effort = value
      if (flag === '--service-tier') serviceTier = value
      if (flag === '--design-mode') designMode = value
      if (flag === '--ask-via') askVia = value
      if (flag === '--review-mode') reviewOverride = value
      if (flag === '--phase-b') phaseOverride = value
      if (flag === '--integration') integration = value
      if (flag === '--light-mode') lightMode = value
      if (flag === '--cleanup') cleanup = value
      if (flag === '--phase') phase = value
      if (flag === '--weight') weightIn = value
      if (flag === '--machine') machine = value
      if (flag === '--part-of') {
        partFlag = true
        partsOf = value
      }
    } else die(NAME, `unknown option: ${flag}`)
  }
  if (partFlag) {
    if (!partsOf) return die(NAME, '--part-of requires a status directory')
    if (used.some((flag) => !['--part-of', '--slug', '--request-file', '--resume', '--phase'].includes(flag)))
      return die(NAME, '--part-of takes only --slug, --request-file, --resume and --phase')
    if (phase === 'exec' && (used.includes('--request-file') || resume))
      return die(NAME, '--phase exec uses the recorded request; omit --request-file and --resume')
    return startPart({ taskDir: partsOf, slug, requestFile, resume, phase })
  }
  if (reviewOverride !== null && !validToggle('review_mode', reviewOverride)) die(NAME, 'invalid --review-mode')
  if (phaseOverride !== null && !validToggle('phase_b', phaseOverride)) die(NAME, 'invalid --phase-b')
  if (phase !== 'design' && phase !== 'exec') die(NAME, `--phase must be design or exec: ${phase}`)
  if (resume) {
    if (phase !== 'design') die(NAME, '--resume continues the design phase; the exec phase always continues')
    if (requestFile !== '' || runIn !== '')
      die(NAME, '--resume uses the recorded request and Run; do not pass --request-file or --run')
  }
  const continuing = phase === 'exec' || resume
  if (weightIn && !isWeight(weightIn))
    die(NAME, `--weight must be light, configured, discuss, design-only or divide: ${weightIn}`)
  if (used.includes('--machine')) {
    if (!machine) die(NAME, '--machine requires an environment id')
    if (Object.keys(mailFlags).length || unattended || continuing)
      die(
        NAME,
        '--machine cannot be combined with --transport and its flags, --unattended, --phase exec or --resume; a later phase uses the recorded machine',
      )
    if (weightIn !== 'light' && weightIn !== 'configured')
      die(
        NAME,
        `--weight ${weightIn || '(none)'} cannot run on another machine yet; use light or configured, or start it on this machine`,
      )
    if (designMode === 'brainstorm') die(NAME, '--design-mode brainstorm cannot run on another machine yet')
  }
  if (weightIn) {
    if (continuing) die(NAME, '--weight is fixed when the dispatch starts; the recorded value is kept')
    if (mailFlags['--transport'] === 'mail' || unattended)
      die(NAME, '--weight cannot be combined with --transport mail or --unattended')
    if (weightIn === 'design-only' && phaseOverride === 'off')
      die(NAME, '--weight design-only writes a plan for a later exec; it cannot be combined with --phase-b off')
    if (weightIn === 'light' && phaseOverride === 'on')
      die(NAME, '--weight light is one worker that builds at once; it cannot be combined with --phase-b on')
  }
  if (used.includes('--light-mode')) {
    if (!validToggle('light_mode', lightMode)) die(NAME, `--light-mode must be once or rounds: ${lightMode}`)
    if (continuing) die(NAME, '--light-mode is fixed when the dispatch starts; the recorded value is kept')
    if (weightIn !== 'light') die(NAME, '--light-mode needs --weight light')
    if (lightMode === 'rounds' && reviewOverride === 'on')
      die(NAME, '--light-mode rounds has one worker and no reviewer role; it cannot be combined with --review-mode on')
  }
  if (continuing && Object.keys(mailFlags).length)
    die(NAME, '--transport and its flags are fixed when the dispatch starts; the recorded values are kept')
  if (
    Object.keys(mailFlags).length &&
    (mailFlags['--transport'] !== 'mail' ||
      ['--host-repo', '--base-branch', '--worker-orca'].some((f) => !mailFlags[f]))
  )
    die(
      NAME,
      '--transport mail requires --host-repo, --base-branch and --worker-orca; its flags require --transport mail',
    )
  if (continuing && integration !== '')
    die(NAME, '--integration is fixed when the dispatch starts; the recorded value is kept')
  if (continuing && cleanup !== '') die(NAME, '--cleanup is fixed when the dispatch starts; the recorded value is kept')
  if (continuing) {
    if (slug === '') die(NAME, '--slug is required')
  } else if (requestFile === '' || slug === '' || objective === '') {
    die(NAME, '--request-file, --slug and --objective are required')
  }
  if (!continuing) {
    if (!readable(requestFile)) die(NAME, `--request-file is not readable: ${requestFile}`)
    if (!nonempty(requestFile)) die(NAME, `--request-file must not be empty: ${requestFile}`)
  }
  if (!validSlug.test(slug)) die(NAME, `invalid slug: ${slug} (use ^[a-z0-9][a-z0-9-]{0,29}$)`)
  if (repoRoot === '') {
    const found = run('git', ['rev-parse', '--show-toplevel'])
    if (found.rc !== 0) die(NAME, 'not in a git repo')
    repoRoot = found.stdout.trim()
  }
  const reposFile = mailFlags['--repos-file']
  const repos = reposFile === undefined ? null : readReposFile(reposFile)
  if (
    reposFile !== undefined &&
    (!repos ||
      repos[0]?.checkout !== repoRoot ||
      repos[0]?.host_repo !== mailFlags['--host-repo'] ||
      repos[0]?.base_branch !== mailFlags['--base-branch'])
  ) {
    die(NAME, '--repos-file must name two repositories and match the primary checkout, host repo and base branch')
  }
  const hostPath = toHost(repoRoot)
  if (hostPath === null || hostPath === '') {
    log(NAME, `cannot express ${repoRoot} in the form the Orca CLI expects`)
    return 1
  }
  const repo = `path:${hostPath}`
  const statusDir = join(repoRoot, '.dispatch', slug)
  const workersFile = join(statusDir, 'workers.json')
  const recorded = continuing ? readJson(workersFile) : null
  const recordedReview = asString(get(recorded, 'review_mode'))
  const weight = continuing ? weightOf(statusDir) : isWeight(weightIn) ? weightIn : ''
  const divides = weight === 'divide'
  const recordedPhase = asString(divides ? get(recorded, 'part_config', 'phase_b') : get(recorded, 'phase_b'))
  if (reviewOverride !== null && recordedReview !== null && reviewOverride !== recordedReview)
    die(NAME, '--review-mode differs from the recorded value')
  if (phaseOverride !== null && recordedPhase !== null && phaseOverride !== recordedPhase)
    die(NAME, '--phase-b differs from the recorded value')
  if (continuing && dividedByOlder(statusDir)) {
    log(NAME, 'this task was divided by an older version; stop it, clean it up and dispatch it again')
    return 1
  }
  const preset = !continuing && weight !== '' ? WEIGHT_PRESETS[weight] : undefined
  if (phase === 'exec' && !isDir(statusDir)) {
    log(NAME, `${statusDir} does not exist; run the design phase first`)
    return 1
  }
  if (resume && !isDir(statusDir)) {
    log(NAME, `${statusDir} does not exist; there is nothing to resume`)
    return 1
  }
  if (!continuing && existsSync(statusDir)) {
    log(NAME, `${statusDir} already exists; pick a different slug`)
    return 1
  }

  const bin = orcaBin()
  if (!orcaReady()) return 1
  const parent = process.env.ORCA_TERMINAL_HANDLE ?? ''
  if (parent === '') {
    log(NAME, 'ORCA_TERMINAL_HANDLE is not set; run this from an Orca terminal')
    return 1
  }
  const shown = runOrca(['terminal', 'show', '--terminal', parent, '--json'])
  if (shown.rc !== 0 || get(shown.json, 'result', 'terminal', 'handle') == null) {
    log(NAME, `cannot verify the parent terminal ${parent}`)
    return 1
  }
  const branch = git(repoRoot, 'symbolic-ref', '--short', 'HEAD')
  const integrationBranch = branch.rc === 0 ? branch.stdout.trim() : ''
  if (integrationBranch === '') {
    log(NAME, 'the parent checkout is in a detached HEAD; cannot fix a merge target')
    return 1
  }

  let extraIntegrationBranch = ''
  if (repos?.[1]) {
    const extraBranch = git(repos[1].checkout, 'symbolic-ref', '--short', 'HEAD')
    extraIntegrationBranch = extraBranch.rc === 0 ? extraBranch.stdout.trim() : ''
    if (!extraIntegrationBranch) {
      log(NAME, `the checkout ${repos[1].checkout} is in a detached HEAD; cannot fix a merge target`)
      return 1
    }
  }

  const overrides: string[] = []
  const chosenReview = reviewOverride ?? recordedReview ?? preset?.review_mode ?? null
  const chosenPhase = divides ? 'off' : (phaseOverride ?? recordedPhase ?? preset?.phase_b ?? null)
  if (chosenReview !== null) overrides.push('--review-mode', chosenReview)
  if (chosenPhase !== null) overrides.push('--phase-b', chosenPhase)
  const lightDesign = weight === 'light' && phase !== 'exec'
  const tupleKey = lightDesign ? 'light' : phase
  if (agent !== '') overrides.push('--set', `${tupleKey}.agent=${agent}`)
  if (model !== '') overrides.push('--set', `${tupleKey}.model=${model}`)
  if (effort !== '') overrides.push('--set', `${tupleKey}.effort=${effort}`)
  if (serviceTier !== '') overrides.push('--set', `${tupleKey}.service_tier=${serviceTier}`)
  const chosenMode = designMode || (weight ? string(get(recorded, 'design_mode')) || preset?.design_mode : '')
  if (chosenMode) overrides.push('--design-mode', chosenMode)
  if (askVia !== '') overrides.push('--ask-via', askVia)
  if (integration !== '') overrides.push('--integration', integration)
  if (lightMode !== '') overrides.push('--light-mode', lightMode)
  if (cleanup !== '') overrides.push('--cleanup', cleanup)
  if (!readable(RESOLVER)) {
    log(NAME, `the config resolver is missing at ${RESOLVER}`)
    return 1
  }
  const resolved = runNode(RESOLVER, ['--project-root', repoRoot, ...overrides])
  if (resolved.stderr !== '') process.stderr.write(resolved.stderr)
  const config = asObject(parseJson(resolved.stdout))
  if (resolved.rc !== 0 || config === null || typeof get(config, 'roles', 'design', 'agent') !== 'string') {
    log(NAME, `cannot resolve the dispatch configuration (rc=${resolved.rc}); nothing was created`)
    return 1
  }
  if (lightDesign) object(config.roles).design = object(config.light)
  // ★ `integration` の既定は merge なので、設定のその値だけでは遠くのタスクを merge にしない。明示の旗か remote_integration で選ぶ
  const remoteIntegration = integration || string(config.remote_integration) || 'pr'
  const remote = machine ? resolveMachine(machine, repoRoot, integrationBranch, config, remoteIntegration) : null
  if (machine && !remote) return 1
  Object.assign(mailFlags, remote?.flags)
  const reviewMode = string(config.review_mode) || 'off'
  // 続けて頼むのは担当が 1 人だけのとき。設定の rounds はレビュー役を付けた light と、light 以外の重さには効かない
  const wantsRounds = weight === 'light' && !continuing && config.light_mode === 'rounds'
  if (wantsRounds && reviewMode === 'on')
    log(NAME, 'light_mode is rounds, but this task has a reviewer role; it runs as a single request')
  const rounds = continuing ? usesRounds(recorded) : wantsRounds && reviewMode !== 'on'
  let partSettings: JsonObject | null = null
  if (divides && !continuing) {
    const partArgs = ['--project-root', repoRoot, '--review-mode', reviewMode]
    if (phaseOverride !== null) partArgs.push('--phase-b', phaseOverride)
    const resolvedParts = runNode(RESOLVER, partArgs)
    const parts = asObject(parseJson(resolvedParts.stdout))
    if (resolvedParts.rc !== 0 || !parts) {
      if (resolvedParts.stderr) process.stderr.write(resolvedParts.stderr)
      log(NAME, 'cannot resolve the parts configuration; nothing was created')
      return 1
    }
    partSettings = {
      review_mode: parts.review_mode ?? reviewMode,
      phase_b: parts.phase_b ?? 'off',
      setup: parts.setup ?? 'skip',
      roles: object(parts.roles),
    }
  }
  const phaseB = string(config.phase_b) || 'off'
  const setup = string(config.setup) || 'skip'
  const mode = string(config.design_mode) || 'direct'
  // ★ 1 回きりの --ask-via は設定に残らない。記録しないと、Step 3.5 の --phase exec だけ設定値で尋ねることになる
  const recordedAsk = continuing && askVia === '' ? string(get(readJson(workersFile), 'ask_via')) : ''
  const ask = unattended ? 'none' : recordedAsk || string(config.ask_via) || 'terminal'
  const started = (role: string): boolean => string(get(readJson(workersFile), 'roles', role, 'dispatch')) !== ''
  const launchOrder: string[] = []
  if (phase === 'exec') {
    const recordedBranch = string(get(recorded, 'integration_branch'))
    if (weight === 'design-only' && integrationBranch !== recordedBranch) {
      log(
        NAME,
        `this checkout is on '${integrationBranch}', but ${slug} comes home to '${recordedBranch}'; switch the checkout before starting its exec`,
      )
      return 1
    }
    if (phaseB !== 'on') {
      log(NAME, 'phase_b is off; there is no exec role to start')
      return 1
    }
    const designStatus = string(get(readJson(join(statusDir, 'roles', 'design', 'status.json')), 'status'))
    if (designStatus !== 'done') {
      log(NAME, `the design role is '${designStatus || 'missing'}', not done; refusing to start exec`)
      return 1
    }
    if (!nonempty(join(statusDir, 'plan.md'))) {
      log(NAME, `${statusDir}/plan.md is missing or empty; refusing to start exec on no plan`)
      return 1
    }
    if (started('exec')) {
      const dispatch = string(get(readJson(workersFile), 'roles', 'exec', 'dispatch'))
      log(
        NAME,
        startIncomplete(statusDir, 'exec')
          ? incompleteStart(statusDir, slug, 'exec', dispatch)
          : `the exec role has already started for ${slug}`,
      )
      return 1
    }
    if (reviewMode === 'on') {
      if (started('exec_review')) log(NAME, `exec_review has already started for ${slug}; starting exec only`)
      else launchOrder.push('exec_review')
    }
    launchOrder.push('exec')
  } else {
    if (resume) {
      if (!nonempty(join(statusDir, 'request.md')) || !nonempty(workersFile)) {
        log(NAME, `${statusDir} has no recorded request or dispatch state; there is nothing to resume`)
        return 1
      }
      if (started('design')) {
        const dispatch = string(get(readJson(workersFile), 'roles', 'design', 'dispatch'))
        log(
          NAME,
          startIncomplete(statusDir, 'design')
            ? incompleteStart(statusDir, slug, 'design', dispatch)
            : `the design role has already started for ${slug}`,
        )
        return 1
      }
    }
    if (reviewMode === 'on') {
      if (resume && started('design_review'))
        log(NAME, `design_review has already started for ${slug}; starting design only`)
      else launchOrder.push('design_review')
    }
    launchOrder.push('design')
  }
  const manual = continuing && manualMail(recorded)
  if (manual && !hostReachable(string(get(recorded, 'environment')))) {
    log(
      NAME,
      `${string(get(recorded, 'machine'))} is not reachable; nothing new was started. Run this again when the machine is back`,
    )
    return 1
  }
  // ★ 続きの段も、遠くの worktree は origin のブランチから始まる。手元だけのコミットは届かないので、黙って始めない
  const target = string(get(recorded, 'integration_branch'))
  if (manual && !fetchTracking(repoRoot, target)) {
    log(
      NAME,
      `could not fetch ${target} from origin, which the other machine starts from; nothing new was started. Run this again when origin can be read`,
    )
    return 1
  }
  const here = manual ? git(repoRoot, 'rev-parse', '--verify', '--quiet', `refs/heads/${target}`).stdout.trim() : ''
  if (here) {
    const there = `refs/remotes/origin/${target}`
    if (git(repoRoot, 'rev-list', '--count', `${there}..${here}`).stdout.trim() !== '0') {
      log(
        NAME,
        `${target} is at ${here} here, with commits that origin does not have (origin is at ${git(repoRoot, 'rev-parse', there).stdout.trim()}); nothing new was started. The other machine starts from origin: push it, then run this again`,
      )
      return 1
    }
  }
  const reviewDir = join(statusDir, 'review')
  try {
    for (const role of launchOrder) mkdirSync(join(statusDir, 'roles', role), { recursive: true })
    mkdirSync(reviewDir, { recursive: true })
  } catch {
    log(NAME, `cannot create ${reviewDir}`)
    return 1
  }
  if (!continuing) {
    try {
      writeFileSync(join(statusDir, 'request.md'), readFileSync(requestFile))
    } catch {
      log(NAME, 'cannot materialize the request')
      return 1
    }
  }
  const exclude = git(repoRoot, 'rev-parse', '--git-path', 'info/exclude')
  if (exclude.rc === 0 && exclude.stdout.trim() !== '') {
    const path = isAbsolute(exclude.stdout.trim()) ? exclude.stdout.trim() : join(repoRoot, exclude.stdout.trim())
    try {
      mkdirSync(dirname(path), { recursive: true })
      const text = readable(path) ? readFileSync(path, 'utf8') : ''
      if (!text.split('\n').includes('.dispatch/')) appendFileSync(path, '.dispatch/\n')
    } catch {
      /* 除外に失敗しても起動を止めない */
    }
  }
  let runId = ''
  if (continuing) {
    const prior = readJson(join(statusDir, 'run.json'))
    runId = string(get(prior, 'run_id'))
    if (runId === '') {
      log(NAME, `no run_id recorded in ${statusDir}/run.json`)
      return 1
    }
    const recordedParent = string(get(prior, 'parent_handle'))
    if (recordedParent !== parent) {
      log(NAME, `this terminal is ${parent} but the dispatch was started from ${recordedParent || 'unknown'}`)
      return 1
    }
    if (!coordinates(runId, parent, `recorded in ${statusDir}/run.json`)) return 1
  } else if (runIn !== '') {
    runId = runIn
    if (!coordinates(runId, parent, 'passed with --run')) return 1
  } else {
    // Orca は -- で始まる値を別のフラグと読むため、文を変えず --flag=value の 1 語で渡す
    const created = runOrca(['orchestration', 'run-create', `--objective=${objective}`, '--from', parent, '--json'])
    runId = string(get(created.json, 'result', 'run', 'id'))
    if (created.rc !== 0 || runId === '') {
      log(NAME, `run-create failed (rc=${created.rc})`)
      return 1
    }
  }
  // ★ 束縛の確認は今作った Run だけ。作った Run は current になっているはずである
  if (!continuing && runIn === '') {
    const current = runOrca(['orchestration', 'run-current', '--from', parent, '--json'])
    const boundParent = string(get(current.json, 'result', 'run', 'coordinator_handle'))
    const boundRun = string(get(current.json, 'result', 'run', 'id'))
    if (boundParent !== parent) {
      log(NAME, `the Run bound to '${boundParent || 'unknown'}', not to ${parent}`)
      return 1
    }
    if (boundRun !== runId) {
      log(NAME, `this terminal is bound to Run '${boundRun || 'unknown'}', not to ${runId}`)
      return 1
    }
  }
  if (!continuing) {
    if (
      !write(
        'run',
        join(statusDir, 'run.json'),
        JSON.stringify({ run_id: runId, parent_handle: parent, repo_root: repoRoot }),
      )
    ) {
      log(NAME, 'the Run was created but could not be recorded. Nothing else exists yet.')
      log(NAME, `run=${runId}  inspect with: ${bin} orchestration run-show --id ${runId} --json`)
      return 1
    }
    const roles: JsonObject = {}
    for (const [role, tuple] of Object.entries(object(config.roles)))
      roles[role] = { ...object(tuple), retained: false }
    const initial = {
      run_id: runId,
      integration_branch: integrationBranch,
      integration_role: string(config.integration_role) || 'design',
      integration: config.integration ?? null,
      // ★ PR の無い取り込みと --auto（mail）には後片付けのモードを効かせない
      cleanup:
        string(config.integration) === 'merge' || (mailFlags['--transport'] === 'mail' && !remote)
          ? 'end'
          : string(config.cleanup) || 'end',
      ask_via: ask,
      ...(partSettings ? { split: 'on', part_config: partSettings } : {}),
      ...(mailFlags['--transport'] === 'mail'
        ? {
            transport: 'mail',
            environment: mailFlags['--on'] || null,
            host_repo: mailFlags['--host-repo'],
            base_branch: mailFlags['--base-branch'],
            worker_orca: mailFlags['--worker-orca'],
            ...remote?.record,
            ...(repos
              ? {
                  repos: repos.map((r, i) => ({
                    ...r,
                    integration_branch: i === 0 ? integrationBranch : extraIntegrationBranch,
                  })),
                }
              : {}),
          }
        : {}),
      ...(rounds ? { light_mode: 'rounds' } : {}),
      ...(weight
        ? { weight, design_mode: mode, review_mode: reviewMode, phase_b: phaseB }
        : {
            ...(reviewOverride !== null ? { review_mode: reviewOverride } : {}),
            ...(phaseOverride !== null ? { phase_b: phaseOverride } : {}),
          }),
      roles,
    }
    if (!write('workers-initial', workersFile, JSON.stringify(initial))) {
      log(NAME, 'the Run was created but the dispatch state could not be recorded. Nothing else exists yet.')
      log(NAME, `run=${runId}  inspect with: ${bin} orchestration run-show --id ${runId} --json`)
      return 1
    }
  } else {
    if (
      phase === 'exec' &&
      weight &&
      !write('building', join(statusDir, BUILDING_FILE), JSON.stringify({ at: nowSeconds() }))
    ) {
      log(NAME, `cannot record that the build of ${slug} is starting; nothing was created`)
      return 1
    }
    for (const role of launchOrder) {
      const updated = updateWorkers(`workers-tuple-${role}`, workersFile, (workers) => {
        const roles = object(workers.roles)
        const tuple = object(get(config, 'roles', role))
        const current = object(roles[role])
        for (const field of ['model', 'effort', 'service_tier'])
          if (!Object.hasOwn(tuple, field)) Reflect.deleteProperty(current, field)
        workers.roles = { ...roles, [role]: { ...current, ...tuple, retained: false } }
      })
      if (!updated) {
        log(NAME, `cannot record the ${role} tuple`)
        return 1
      }
    }
  }
  // 記録に残らない 1 回きりの指定も付ける。付けないと、続きは設定の組で起きる
  const once = Object.entries({ '--agent': agent, '--model': model, '--effort': effort, '--service-tier': serviceTier })
    .filter(([, value]) => value !== '')
    .map(([flag, value]) => ` ${flag} ${shellQuote(value)}`)
    .join('')
  const again = `ORCA_BIN=${shellQuote(bin)} ORCA_TERMINAL_HANDLE=${shellQuote(parent)} node ${shellQuote(join(HERE, 'orca-start.ts'))} --slug ${slug} --repo-root ${shellQuote(repoRoot)} ${phase === 'exec' ? '--phase exec' : '--resume'}${once}`
  const context: Context = {
    slug,
    repoRoot,
    repo,
    statusDir,
    reviewDir,
    parent,
    run: runId,
    config,
    reviewMode,
    phaseB,
    setup,
    designMode: mode,
    askVia: ask,
    divides,
    part: null,
    ...(weight === 'light' ? { light: rounds ? 'rounds' : 'once' } : {}),
    ...(remote || manual ? { again } : {}),
  }
  for (const role of launchOrder) if (!launchRole(context, role)) return 1
  process.stdout.write(`status_dir=${statusDir}\nrun_id=${runId}\n`)
  return 0
}

process.exitCode = main(process.argv.slice(2))
