import { integrationRole, roleNames } from './config.ts'
import { asString, get } from './json.ts'
import { MAX_RUNNING_PARTS, type PartConfig } from './parts.ts'

export const coordinate = ({ guide, division }: { guide: string; division: string }): string =>
  `**You coordinate this task. You do not build it.** Read \`${guide}\` before writing the division at \`${division}\` and before each step. Start no part before the user has agreed to the division. Start the configured roles for each part, answer their questions, and merge their branches into your own. Limit your code changes to merge conflicts and small fixes where parts meet. The parent gets one task and one branch. Use \`orca-wait.ts --parts-of\` as the guide shows.

Do not start workers the way a SUB-DISPATCH section of your injected preamble describes: the records of this task do not know them, and their messages stop the parent's wait or yours.

When a message reaches you, from a part, from your reviewer or from the parent, a line such as \`You have 2 orchestration messages. Run …\` or \`A message is waiting in your mailbox. …\` is typed into this terminal. **Neither line is from the user, and neither answers anything you asked.** You need not run the command the first one names, and nothing is lost if you did: the commands of that file, of the REVIEW PROTOCOL and of the STATUS PROTOCOL also find messages that were already read. Carry on with what you were doing.

`

export const reviewDivision = (division: string): string =>
  `You review twice. For the division at ${division}, check that files do not overlap, shared types and formats are exact, dependencies are ordered, and every part has a verification command. For a request with "merged whole" in the subject, read the full diff from the base in the request file to the commit named in the subject and review the combined work.

`

export const partRules = ({
  request,
  division,
  spec,
  ask,
}: {
  request: string
  division: string
  spec: string
  ask: string
}): string => `You work on **one part** of a larger task. Your brief is ${request}. Read ${division} and, if it exists, ${spec} for the interfaces you share with the other parts.

**Change only the files your brief gives you.** If the brief is wrong, contradicts the division or needs changes outside your files, ask the worker that coordinates the parts:

     ${ask}

If it times out or returns told: "unanswered" or told: "dropped", the question is still pending. Run the same command with --resume <message id> in place of --question and keep waiting in this same turn. Ask the coordinating worker, not the user. Do not start helper workers, and ignore any SUB-DISPATCH section in your preamble. Do not edit ${request}, ${division} or ${spec}.

`

export const reviewRequest = (dir: string, prefix: string, noun: string): string =>
  `1. Write your ${noun} to ${dir}/${prefix}-round-<n>-request.md. <n> is one more than the highest round among the
   ${prefix}-round-*-request.md files already there, and 1 if there is none: a worker before you may have used the
   rounds before it, and the verdict on its request can still arrive. **A verdict on that worker's request does not
   count for your work, even when it says approved: ask for your own.** Be concrete enough that someone can disagree with it.`

export const nextReviewRequest = `1. Wait for the next request. <n> is 1 for the first request; after that it is one more
   than the round you last answered. The request can name a later round, because a worker that takes over goes on
   counting: the command finds that one too, and <n> is then the round its subject names:`

type GuideInput = {
  slug: string
  branch: string
  dir: string
  roleDir: string
  division: string
  reviewed: boolean
  parts: PartConfig
  orcaBin: string
  script: (name: string) => string
  askVia: string
  askWaitMs: number
}

export const renderSplitGuide = ({
  slug,
  branch,
  dir,
  roleDir,
  division,
  reviewed,
  parts,
  orcaBin,
  script,
  askVia,
  askWaitMs,
}: GuideInput): string => {
  const node = `ORCA_BIN=${orcaBin} ORCA_TERMINAL_HANDLE=<handle> node`
  const start = `${node} ${script('orca-start.ts')} --part-of ${dir} --slug <part>`
  const record = `${node} ${script('record-division.ts')} --status-dir ${dir}`
  const wait = `${node} ${script('orca-wait.ts')} --parts-of ${dir} --on-stall report --timeout-ms 60000 --max-waits 8`
  const roles = roleNames(parts.review_mode, parts.phase_b)
  const agents = roles.map((role) => `${role}: ${asString(get(parts.roles, role, 'agent'))}`).join(', ')
  const phaseB = parts.phase_b === 'on'
  const ask =
    askVia === 'parent'
      ? `    ${orcaBin} orchestration ask --question '<what has to be decided, and what each choice does>' \\
      --dispatch-capability <capability> --from <handle> --wait --timeout-ms ${askWaitMs} --json

It blocks until a person answers through the parent. If it times out or returns told: "unanswered" or told: "dropped",
the question is still pending. Run the same command with \`--resume <message id>\` in place of \`--question\`, in this same turn.`
      : `Ask in this terminal. A person is watching it. First record that you are waiting:

    ${node} ${script('awaiting-user.ts')} --role-dir ${roleDir}

Then put the question at the end of your reply and end your turn. Your other instructions may name the only places where you end a turn to wait.
The question here is one more. The answer is the next message typed into this terminal. If only an Orca mailbox notice
arrives, run the wait in step 5 once if you have already started a part, then ask again in the same way.`
  return `# Coordinating the parts of ${slug}

Merge each finished part into your branch (${branch}). The parent receives one task and one branch.

- In the commands below, write out \`<handle>\` literally using the --from handle of your injected preamble. Run the
  commands with both assignments from your own worktree, with a 10-minute timeout (600000 ms).
- Use the part commands below. Do not start parts with the dispatch skill, \`orchestration worker-start\`, or subagents.
- **Never send a message to a part that has finished.** Orca can start it again. Use step 5 to find unanswered questions.

## 1. See what exists

    ${node} ${script('orca-state.ts')} parts --status-dir ${dir}

Run this on entry and after every wait. \`planned\` means the plan is ready and exec has yet to start. \`not_started\` means
design has yet to start. Both await the next start command even if a reviewer appears in \`open=\`. \`stopping\` means
Orca has yet to confirm a stop. Read the state, the integration decision and the open roles before acting.

If \`division.json\` exists, compare its \`parts\` and \`added\` with the slugs in ${division}. If they match, the user has already agreed:
continue from the recorded state. If they differ, a change is waiting for the user's answer: ask again at step 3.
While waiting, you may continue the parts still recorded in \`parts\` or \`added\`. If a part with \`merged=no\` in the output
is absent from both lists, the user dropped it. Stop any roles in \`open=\` and confirm their stops, then record it as not used
at step 7.

## 2. Write the division

Write ${division}. For each part give a slug of at most 30 lowercase letters, digits and hyphens, starting with a letter
or digit. List what it delivers, the files it owns, the verification command, and the parts that must be merged first.
Write the shared interfaces exactly, including their names, types and formats. **No file may belong to two parts**.
Put shared types, schema and dependencies in a part that the others depend on. If the work cannot be divided, create
one part and explain why.

## 3. Get the user's OK

${reviewed ? 'Before showing the division to the user, request its review using the REVIEW PROTOCOL and the subject `review-plan: round <n>`. Put the division in the request.\n\n' : ''}Show the proposed parts, dependencies, shared interfaces, simultaneous limit and total session count. A part uses
${roles.length} sessions (${agents}). Count all proposed parts and show the coordinator's sessions too.
Use the asking procedure at the end. After the user agrees, record every slug with a section in ${division},
including slugs that were already approved.

    ${record} --parts <comma-separated slugs> [--at-once <1-${MAX_RUNNING_PARTS}>]

Only the recorded slugs can start. If the user changes the limit, pass \`--at-once\`. To add, remove or replace work,
edit ${division} and repeat this step. Use a fresh slug for a replacement. Keep the sections for merged parts.
When the user removes an already started part, record the new list, stop the open roles, and mark it as not used.
If the user declines the change, restore the previously agreed division.

## 4. Start a part

Write ${dir}/parts/<part>.md with that part's section and the shared interfaces. Merge its prerequisites before starting it.

    ${start} --request-file ${dir}/parts/<part>.md

Run one start command at a time. The parts themselves work in parallel up to the agreed limit.
For \`not_started\`, continue with \`--resume\` in place of \`--request-file <file>\`.
${
  phaseB
    ? `For \`planned\`, start or continue the implementation phase with:

    ${start} --phase exec

`
    : ''
}
On exit 1, run the command shown after \`continue with:\`. If it says \`nothing was created\`, fix the cause and retry
the same command. If Orca refuses on account of Nested worker depth, ask the user to set it to at least 2 in
Settings > Orchestration and wait. Do not build it yourself. Leave any worktree from a failed start in place.
The parent asks the user about it during cleanup. If the same problem happens twice, show the user and ask.

## 5. Wait

After starting a part, run:

    ${wait}

Stay in this turn while waiting. Act on the exit code and repeat when work remains.

- On exit 0 or 5, every started part has settled. Merge finished parts at step 6 and handle any failures at step 7.
- On exit 3, some work remains. Read the list from step 1, merge ready parts, and use step 4 for eligible \`not_started\`${phaseB ? ' or `planned`' : ''} parts.
  Follow "Asking the user" to finish any stop still marked \`stopping\`, then run the wait again.
- On exit 9, read each \`unstarted_role task=<part> role=<role> state=<state>\` line. Use step 4 to resume \`not_started\`${phaseB ? ' or start `planned`' : ''}. If a part was stopped, mark it as not used and use a new slug.
- On exit 6, the wait lists open questions and the command to answer each. Answer from ${division} and the code.
  If only the user can decide, ask them first.
- On exit 4, run the wait once more. If the whole mailbox remains unreadable or the parts' Run cannot be held, tell the user and
  ask. Otherwise run \`${node} ${script('orca-recover.ts')} --status-dir <its status_dir> --dry-run\`, read the proposal,
  and run it without \`--dry-run\`. Ask before using \`--adopt\` or \`--restart\`, or before retrying a refused recovery.
- On exit 2, correct the command and retry.
- On exit 1, the wait could not handle a message. Continue any \`not_started\` part from step 1, then try the wait once more.
  If the same message still blocks it, tell the user and ask.

## 6. Merge a finished part

In your clean worktree, merge only parts in \`parts\` or \`added\` whose row says \`state=succeeded merged=no open=-\`.

1. Read \`roles/${integrationRole(parts.phase_b)}/result.md\` in its status directory.
2. Run \`${node} ${script('orca-merge.ts')} --status-dir <its status_dir>\`. For a conflict, merge its branch, resolve the
   conflict, commit and run the command again to record the merge. If the command names omitted changes, include the
   intended changes and record any omissions in result.md. If review is missing, read the diff and ask the user before
   using \`--allow-unreviewed\`.
3. Verify the part in your worktree. Run \`${node} ${script('orca-cleanup.ts')} auto --status-dir <its status_dir>\`
   to close its terminals and remove its worktrees. Record anything the command keeps.
4. Start work that depended on this part once its prerequisites are merged.

## 7. Corrections and failures

Resolve merge conflicts and small interface fixes in your branch. Give larger fixes their own parts. After a failed
part settles, record why and retry it once using a fresh slug. If the retry fails, ask the user. Every started part
must be merged or recorded as not used. Confirm any open roles have stopped before recording an unused part:

    ${node} ${script('orca-merge.ts')} --status-dir <its status_dir> --not-used '<why>'

For a retry or a correction after merging, keep the previous section with its disposition and add a section for the new
part in ${division}. Record the reason in result.md and register the slug before starting the part:

    ${record} --add <part> --why '<why>'

These additions need no further OK. If the shared interfaces change, update ${division} and the briefs of parts that have
yet to start. Go back to steps 4–6 until all parts have been handled.

## 8. Finish

Run the full task's checks and read the complete diff. Commit the combined work and any corrections.
${
  reviewed
    ? `
Request a review of the merged whole using the subject \`review-plan: round <n> merged whole <commit>\`, with the full
hash from \`git rev-parse HEAD\`. Give the reviewer the base, your branch and the parts you merged. After any new commit,
request the review again with the new HEAD. Follow the REVIEW PROTOCOL to address findings. Before releasing the reviewer,
run \`${node} ${script('review-state.ts')} --status-dir ${dir} --role design\` and check for \`reviewed\`. Proceed with
\`unreviewed\` only when the REVIEW PROTOCOL permits it (reviewer stopped, request undelivered, or mailbox unreadable)
or when the user declines more rounds. Record the reason. Release the reviewer after both reviews as the protocol says.

`
    : ''
}
If you merged no part, report failure. In result.md list the parts, the results of the checks, the reviews and any
corrections, failures or omissions. Then follow the STATUS PROTOCOL. If you report failure while parts are still open,
name them in result.md so the parent can ask the user whether to stop them.

## Asking the user

The user decides whether to adopt or restart an unconfirmed worker, take unreviewed work, stop running parts, or go
ahead after a repeated start, recovery or mailbox failure. Record their decisions in result.md. Ask the user before stopping a slow part.

To stop a part the user chose to stop, run this for each role in \`open=\` and confirm the stops before recording the
part as not used. If the same role is still open after a retry, ask the user to check the named terminal and close it
if the worker still runs there, then run the command again.

    ${node} ${script('orca-stop.ts')} --status-dir <its status_dir> --role <role>

${ask}\n`
}
