import { MAX_RUNNING_PARTS } from './parts.ts'

const rules = `For each part give: a slug (lowercase letters, digits and hyphens, at most 30 characters), the files it creates or changes, which steps of the plan it builds, the interfaces it shares with other parts (exact names, types and formats), the command that shows it works, and which parts must be merged before it can start. **No file may belong to two parts**; put a change that several parts need in a part the others wait for.`
const division = `${rules} If the work does not divide, say so under that heading in one line and why: it is then built in one piece.`

export const partsSection = (plan: string): string =>
  `**This task will be built in parts.** The worker that builds your plan divides it among several workers, each in its own worktree, so the plan must say where it divides. End \`${plan}\` with a section headed exactly \`## Parts\`. ${division}\n\n`

export const reviewParts = (): string =>
  `This plan will be built in parts by several workers at the same time. Check its \`## Parts\` section too: no file belongs to two parts, every interface two parts share is written down exactly, and a part that needs another one waits for it.\n\n`

const coordination = (guide: string, plan: string): string =>
  `This task asks you to start workers of your own, and only in the way \`${guide}\` describes. Read that file before you divide the work, and again before each of its steps: it has the exact commands. In short: the \`## Parts\` section of \`${plan}\` says how the work divides (write the plan there first, with that section, if it is missing); you give each part to a worker in its own worktree, answer its questions, merge its branch into yours, check the whole, and only then offer the finished branch to the parent. **To the parent this stays one task and one branch.** If the plan says the work does not divide, or Orca refuses to start a worker below you, build it yourself and say so in result.md. Do not start workers the way a SUB-DISPATCH section of your injected preamble describes: the records of this task do not know them, and their messages stop the parent's wait or yours.\n\nWhen a message reaches you, from a part, from your reviewer or from the parent, a line such as \`You have 2 orchestration messages. Run …\` or \`A message is waiting in your mailbox. …\` is typed into this terminal. **Neither line is from the user, and neither answers anything you asked.** You need not run the command the first one names, and nothing is lost if you did: the commands of that file, of the REVIEW PROTOCOL and of the STATUS PROTOCOL also find messages that were already read. Carry on with what you were doing.\n\n`

export const coordinateParts = (guide: string, plan: string): string =>
  `**Build this in parts, and coordinate them yourself.** ${coordination(guide, plan)}`

type DecideInput = {
  plan: string
  splitFile: string
  record: string
  awaiting: string
  guide: string
  orcaBin: string
  askVia: string
  askWaitMs: number
  reviewed: boolean
  builds: boolean
}

export const decideParts = ({
  plan,
  splitFile,
  record,
  awaiting,
  guide,
  orcaBin,
  askVia,
  askWaitMs,
  reviewed,
  builds,
}: DecideInput): string => {
  const timing = reviewed
    ? 'When the review of your plan is over (approved, or ended without an approval)'
    : 'Once the plan is written'
  const before = builds
    ? 'before you build anything'
    : `before ${reviewed ? 'you release the reviewer and go on to ' : ''}step C of the STATUS PROTOCOL`
  const who = builds ? 'The command that starts a part' : 'The worker that builds the plan'
  const ask =
    askVia === 'parent'
      ? `Ask through the parent, not by printing a question and stopping: \`${orcaBin} orchestration ask --question '<the parts, what waits for what, how many workers, and the two choices>' --dispatch-capability <capability> --from <handle> --wait --timeout-ms ${askWaitMs} --json\`. If it times out, or returns told: "unanswered" or told: "dropped", nobody has answered yet, whatever its notice says about deciding yourself: run the same command with \`--resume <message id>\` in place of \`--question\`, in this same turn, and record nothing until a person has answered. The same holds for every other question you ask through the parent.`
      : `Ask in this terminal. A person is watching it. First record that you are waiting:

    ${awaiting}

then put the question at the end of your reply and end your turn. Your other instructions may name the only places where
you end a turn to wait; this is one more. The answer is the next message typed into this terminal. When that message is
only a line such as \`You have 2 orchestration messages. Run …\` or \`A message is waiting in your mailbox. …\`, nobody has
answered yet: ask again in the same way.`

  return `**Decide whether this divides, and ask before anyone builds it in parts.** Once you know how to build it, look for parts that could be built at the same time: at least two, no file touched by two of them, each big enough to be worth a worker of its own. Most tasks do not divide: then leave the plan without a \`## Parts\` section, ask nothing and record nothing. When it does divide:

1. End \`${plan}\` with a section headed exactly \`## Parts\` (create the file, with the plan in it, if it is not there yet)${reviewed ? ', and put that section in what you ask your reviewer to check' : ''}. ${rules}
2. ${timing}, and ${before}, ask the user one question: should the parts be built at the same time, each by a worker of its own, or one after another by one worker? Give each part in one line, say which parts wait for others, and say what it costs: one more worker per part${reviewed ? ', and a reviewer for each' : ''}, at most ${MAX_RUNNING_PARTS} parts at a time. This is the one question about building that you do ask, whatever your other instructions say about not asking how to execute the plan.
3. Record the answer. ${who} goes by this record, not by what you remember:

     ${record} --split on     (at the same time)
     ${record} --split off    (one after another, by one worker)

When the user has already said which of the two they want, in the request above or to you since, record that and do not ask. When \`${splitFile}\` is already there, somebody before you asked: go by it and do not ask again. If the user wants the work divided in another way, change the section first${reviewed ? ', have it reviewed again' : ''}, and then record \`on\`.

${ask}

${builds ? `If the answer is one after another, build all of it yourself, as your other instructions say. If it is at the same time, this replaces the way of building they name, and everything from here to the end of this section applies: coordinate the parts yourself. ${coordination(guide, plan)}` : ''}`
}

export const reviewPossibleParts = (): string =>
  `If this plan ends with a \`## Parts\` section, the user may have its parts built by several workers at the same time. Check that section too: no file belongs to two parts, every interface two parts share is written down exactly, and a part that needs another one waits for it.\n\n`

export const buildInOnePiece = (): string =>
  `**Build it in one piece.** The plan has a \`## Parts\` section, but the user chose to have one worker build all of it: take the parts one after another, in the order that section gives, and start no workers of your own.\n\n`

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
  plan: string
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
  plan,
  orcaBin,
  script,
  askVia,
  askWaitMs,
}: GuideInput): string => {
  const node = `ORCA_BIN=${orcaBin} ORCA_TERMINAL_HANDLE=<handle> node`
  const ask =
    askVia === 'parent'
      ? `    ${orcaBin} orchestration ask --question '<what has to be decided, and what each choice does>' \\
      --dispatch-capability <capability> --from <handle> --wait --timeout-ms ${askWaitMs} --json

It blocks until a person answers through the parent. If it times out or returns told: "unanswered" or told: "dropped",
the question is still pending. Run the same command with \`--resume <message id>\` in place of \`--question\`, in this same turn.`
      : `Ask in this terminal. A person is watching it. First record that you are waiting:

    ${node} ${script('awaiting-user.ts')} --role-dir ${roleDir}

then put the question at the end of your reply and end your turn. Your other instructions may name the only places where
you end a turn to wait; this is one more. The answer is the next message typed into this terminal. When that message is
only a line such as \`You have 2 orchestration messages. Run …\` or \`A message is waiting in your mailbox. …\`, nobody has
answered yet: run step 4 once, then ask again in the same way.`
  return `# Building ${slug} in parts

You coordinate the parts of this task. Each part is built by another worker in its own worktree, and you merge its
branch into yours (${branch}). To the parent this stays one task and one branch.

- In the commands below \`<handle>\` is your own terminal handle: the --from handle of your injected preamble. Write it out
  literally. Otherwise run every command exactly as written, including the two assignments in front of it, from your own
  worktree, with a 10-minute timeout (600000 ms).
- Start parts only with the commands below: not with the orca-team-dispatch-task skill, not with
  \`orchestration worker-start\`, not with subagents.
- **Never send a message to a part that has finished.** Orca would start it again. Do not answer a part's messages by hand
  either: the wait of step 4 does that, and prints the questions you have to answer.

## 1. See what exists

    ${node} ${script('orca-state.ts')} parts --status-dir ${dir}

Run this first, and again whenever you come back to this file. Parts may exist although you did not start them: you may
have taken over from a worker that was lost. Carry on from where they are. One line per part:
\`part=<slug> state=not_started|running|succeeded|failed|stopping|stopped|unreadable merged=yes|no|not-used open=<roles> branch=<branch> status_dir=<path>\`.
\`open=\` names the roles that have not finished. \`stopping\` means that a stop was asked for and Orca has not confirmed it:
that worker may still be changing files. \`no parts\` means that none has been started.

## 2. Divide the work

Use the \`## Parts\` section of ${plan}. If it is missing, write it first (create the file if you have to).
${division}
If the work does not divide, build it yourself and go to step 6.

If your REVIEW PROTOCOL asks for a review of the plan, get that verdict now, before you start a part. If it asks for a
review of the implementation, leave it for step 6.

Then build what several parts need (shared types, a schema, a new dependency) yourself and commit it. **A part starts
from the last commit of your branch, so it sees only what you have committed.**

## 3. Start a part

Write its brief to ${dir}/parts/<part>.md: what to build, the files it owns, the interfaces it shares (copied exactly),
the parts that are already merged, and the command that shows it works. The part sees this brief and the plan, not your
conversation. Then:

    ${node} ${script('orca-start.ts')} --part-of ${dir} --slug <part> --request-file ${dir}/parts/<part>.md

Start parts one after another, never two commands at once, and at most 4 at a time. Start a part that needs another one
only after that one is merged. On exit 1:

- It says that Orca's nested worker depth does not allow a part: build the whole plan yourself and go to step 6.
- It ends with \`nothing was created\`: fix the cause and run the command above again.
- Otherwise run the command it names, or the one above with \`--resume\` in place of \`--request-file <file>\`. Do the same
  for a part that step 1 shows as \`state=not_started\`. Each try makes a worktree of its own. Leave one that a failed try
  left behind alone: the parent asks the user about it at the end.

If it fails a second time for the same reason, stop trying, show the user what it printed and ask.

## 4. Wait

    ${node} ${script('orca-wait.ts')} --parts-of ${dir} --on-stall report --timeout-ms 60000 --max-waits 8

It returns within ten minutes. **Do not end your turn to wait:** act on the exit code and run it again in this same turn.

- 0 or 5: every part that was started has settled (5: at least one failed or was stopped). Go to step 5.
- 3: some are not finished. Run step 1, do step 5 for the parts that are ready, start what waited for them, finish the
  stop of a part that is \`stopping\` (see "Asking the user"), and wait again.
- 9: a part was started only halfway. Continue it with \`--resume\`, as step 3 says, and wait again.
- 6: parts ask you something. It prints every question that is still open and the command that answers it. Answer each one
  from the plan and the code before you wait again; it prints them again until you do. If only the user can decide, ask
  first, as described under "Asking the user".
- 4: Orca did not answer, or a worker is gone. Run the wait once more. If it exits 4 again and says that it cannot read
  the whole mailbox or cannot hold the Run of the parts, a question or a result may be out of your sight: do not go on,
  show the user what it printed and ask. Otherwise run
  \`${node} ${script('orca-recover.ts')} --status-dir <the part's status_dir> --dry-run\`, read it, then run it without
  \`--dry-run\`. Where it offers \`--adopt\` and \`--restart\`, ask the user which. Where it says that nothing was replaced, show
  the user the message and ask before you run it again.
- 2: the command itself was wrong. Fix it and run it again.
- 1: a message it cannot handle. If step 1 shows a part as \`not_started\`, continue that part with \`--resume\` first: its
  worker may be the sender. Then run the wait once more. If it exits 1 again, show the user what it printed and ask.

A part that is slow is no reason to stop it. Stopping is the user's decision, and the parent asks the user.

## 5. Merge a finished part

For each part that step 1 shows as \`state=succeeded merged=no open=-\`, with your worktree clean. (While its reviewer is
still finishing, \`open=\` is not \`-\` yet: wait once more.)

1. Read \`roles/exec/result.md\` in its status_dir.
2. \`${node} ${script('orca-merge.ts')} --status-dir <its status_dir>\`
   - A conflict: run \`git merge <its branch>\`, resolve it so that the work of both sides is kept, commit, and run the same
     command again so that it is recorded.
   - It names files whose changes were left out: if you did not mean that, bring them in and commit. Say in result.md what
     was left out and why.
   - It says that no verdict was delivered: nobody reviewed what the worker of that part last asked about. Findings of an
     earlier round, or for a worker that was replaced, do not change that. Read its diff, ask the user whether to take it,
     and add \`--allow-unreviewed\` only when they agree.
3. Run the command that shows the part works, in your worktree.
4. \`${node} ${script('orca-cleanup.ts')} auto --status-dir <its status_dir>\` closes its terminals and removes its worktrees.
   What it keeps stays; say so in result.md. Its branch stays too.

If a merged part needs a correction, make it yourself or start a new part with a new slug. If a part failed or was
stopped, build it yourself or start it again under a new slug, but never while it is \`stopping\`: two workers would do the
same work. **Every part you started must end up merged or recorded as not used**; the parent sends the work back
otherwise. When you do without the branch of a part, whatever its state, record why. This merges nothing:

    ${node} ${script('orca-merge.ts')} --status-dir <its status_dir> --not-used '<why>'

When no part is left to start, wait for or merge, go to step 6.

## 6. Finish

Run the checks of the whole task and read the complete diff of your branch. In result.md list the parts, what each one
changed, and what failed, was left out or was done another way. Then do what is left of your REVIEW PROTOCOL, and the
STATUS PROTOCOL.

If you have to report the whole task as failed, do not stop parts that still run: name them in result.md. The parent asks
the user.

## Asking the user

Only the user decides: whether to adopt or restart a worker that recovery could not confirm, whether to take a part nobody
reviewed, whether to stop a part that has not finished, and what to do about a start that keeps failing, a replacement
that was refused, a message the wait cannot handle, a mailbox it cannot read or a Run it cannot hold. Without an answer,
do none of these. Write each decision in result.md. Your parts wait meanwhile; nothing is lost.

To stop a part the user wants stopped, run this for each role in its \`open=\`, then record the part as not used. While a
role stays in \`open=\`, Orca has not confirmed the stop: run it again. If it says the same a second time, ask the user to
look at the terminal it names and to close it if the worker still runs there, then run it once more.

    ${node} ${script('orca-stop.ts')} --status-dir <its status_dir> --role <role>

${ask}\n`
}
