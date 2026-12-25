---
name: orca-team-dispatch-task
description: >
  Orca の worktree で 1 つ以上のタスクを worker に並列実行させる。
  worker を起動し、全件の完了を待ち、成果を親ブランチへ取り込む。
  親は設計しない — タスクを分け、ユーザーに進め方を尋ねてすぐ dispatch し、
  brainstorming や計画は各 worker が自分の worktree で並列に行う。
  Use when: "orca dispatch", "orca でタスクを実行", "dispatch on orca",
  "orca light"（Simple のタスクを 1 回で終える。`--light` と同じ）,
  "orca chat"（Simple のタスクに続けて頼む。`--chat` と同じ）.
argument-hint: "[--light | --chat] <task description>"
---

## Output Language

All user-facing questions, option labels, tables, and progress reports MUST be
rendered in Japanese. This file is written in English for consistency; it does
not change the language presented to the user.

# Orca Team Dispatch

Run each task in its own Orca worktree with its own worker, all on one shared Run, then
bring the results home.

**No parent-side design.** The parent splits the request into tasks, asks how the tasks should go in Step 1b, and dispatches immediately. Brainstorming, planning, clarifying questions about the
requirements, and reading code to decide an approach all belong to each worker, in parallel,
in its own worktree. The parent does none of them before dispatching.

```bash
PLUGIN="<PLUGIN_ROOT>"
ORCA_BIN="${ORCA_BIN:-${ORCA_CLI_COMMAND:-/Applications/Orca.app/Contents/Resources/bin/orca}}"
```

`<PLUGIN_ROOT>` is the installed copy of this plugin. No environment variable carries it into the
Bash tool, so resolve it once and write the literal path in its place:

- Claude Code: two directories above the `Base directory for this skill` shown when this skill loaded.
- Codex: two directories above the directory that holds this SKILL.md, as the skill list gives its path.
- Claude Code without that line: `jq -er '.plugins["orca-team-dispatch-task@yui-cc-plugins"][0].installPath' ~/.claude/plugins/installed_plugins.json`.

Never pick the newest-looking version directory under the plugin cache (older versions stay there),
and never fall back to a development checkout of this repository: either runs a copy other than the
installed one. If none of the above resolves, stop and tell the user.

Orca exports `ORCA_CLI_COMMAND` with the name of its CLI; on WSL2 that is `orca-ide`,
which is on PATH, and on macOS the CLI lives inside the app bundle. Never assume either
shape: always call it through `$ORCA_BIN`, including in commands you show the user.

Every script this skill runs is TypeScript that `node` runs directly, which needs Node 22.18 or
later. If `node` is missing or older, each call fails before it does anything: tell the user, and
do not fall back to doing a step by hand.

**Route on the arguments first.** `--auto` follows Auto mode and does not enter Step 1b. `--setup` and `--reset` configure and dispatch nothing:
do the Configuration section and stop. `--issue` takes its work from GitHub instead of from
the user: do the Issue mode section. `--light` and `--chat` are dispatches with the Step 1b answers already given, as Step 1b says.
Anything else is a dispatch, which reads that
configuration, asks S0 once when there is none, and starts at Step 1.

## Configuration

Each role runs an Orca agent with an optional model and reasoning effort. `--setup` and
`--reset` are the only mechanical entry points; both dispatch nothing.

| File | Purpose |
|---|---|
| `~/.claude/config/orca-team-dispatch-task/config.json` | Global role tuples |
| `<repo>/.dispatch/config.json` | Project role tuples, shadowing the global layer |

A role tuple has `agent`, `model`, `effort` and, for Codex on `gpt-6.2-sol`, `service_tier`. These resolve **field by field**
through override, then project, then global. There is no runner registry: `--agent` is what
Orca launches, so the agent id is the runner. **A layer that is present but unreadable stops
the dispatch** rather than being read as absent.

`remote`, the other machines (paired with Orca) that a dispatch can send tasks to, lives only in the
global layer; a `remote` in the project layer is not read. S2b sets it up. `--issue` and `--auto` never
use these machines: `--auto` keeps its own `hosts`.

`review_mode` decides which roles a dispatch starts. It resolves through the same three
layers.

| `review_mode` | Roles started | What happens |
|---|---|---|
| `off` (default) | `design` | One worker builds the thing. This is what a dispatch did before this setting existed |
| `on` | `design`, `design_review` | A reviewer starts first and waits; `design` has its plan reviewed before building it |
| `on` with `phase_b=on` | adds `exec_review` | The implementation is reviewed too, the same way. **A reviewer for the builder only exists when there is a separate builder** |

`phase_b` splits planning from building, and `integration` decides how the work comes back.
Both resolve through the same three layers, and **both default to what a dispatch did before
they existed**.

| Setting | Default | The other value |
|---|---|---|
| `phase_b` | `off` — `design` plans and builds | `on` — `design` writes a plan and builds nothing; a second worker, `exec`, builds from it in its own worktree |
| `integration` | `merge` — the work is merged into the branch you dispatched from | `pr` — the branch is pushed and a pull request is opened instead |
| `setup` | `skip` — the worktree is created without running the repository's setup hooks | `run` — they run, and **a worker is never started on a worktree whose setup failed** |
| `design_mode` | `direct` — `design` is given the request and gets on with it | `plan` — it must decide and record an approach before the first edit. `brainstorm` — it starts with the `superpowers:brainstorming` skill and works the request through with a person (in its own terminal or through you, as `ask_via` says), writes the agreed design to `spec.md`, then plans with `superpowers:writing-plans` into `plan.md`; with `phase_b=off` it then builds with `superpowers:subagent-driven-development` |
| `ask_via` | `terminal` — a `brainstorm` design asks its questions, and its request to review the written spec, in its own terminal and waits there for the answer. The coordinator uses the same path to ask for agreement on the division. A reviewed role uses it to ask for more review rounds. | `parent` — it asks through `orchestration ask`, and the wait exits 6 so that you relay the question. **The one default that is not the old behaviour**: `terminal` is what these documents always described |
| `cleanup` | `end` — a task's terminal, worktree and record stay until Step 5 offers them and Step 6 asks; Step 5 never offers the worktree or record of a task whose work came home as a pull request, because that work is not merged | `pr_created` — right after Step 4 opens a task's pull request, that task is cleaned up without asking. `pr_merged` — at the start of a later dispatch or `--issue` run, every task whose pull request has merged is cleaned up without asking |
| `close_on_merge` | `off` — an `--issue` run that merged an issue's work labels it `Testing` and leaves it open; a person tests the change and then moves it to `Done` and closes it. **Not the old behaviour either**: a merge used to close the issue as `Done` before anyone had tested it | `on` — the issue is labeled `Testing` and closed. `--auto` does not read this setting; it has its own `closeOnMerge` |
| `light_mode` | `once` — a Simple task is one request: the worker finishes it and ends | `rounds` — the Simple worker reports each request and waits in the same worktree and conversation for the next one, until you say that nothing more is wanted (Step 3, "Tasks that take further requests"). It has no effect on other weights, `--issue` or `--auto` |
| `remote_integration` | `pr` — a task on another machine comes home as a pull request | `merge` — this checkout fetches the branch that task pushed, checks it against the commit the worker reported, and merges it with no pull request. It has no effect on tasks on this machine, `--issue` or `--auto` |

**`cleanup` acts only on work that came home as a pull request.** It applies Step 5's checks with one change: a recorded pull request whose branch on origin matches the local branch counts as merged. Under `pr_merged`, so does a merged pull request whose head commit (`headRefOid`) is the local branch's commit, so a head branch deleted on merge does not keep its task. A dispatch started with `integration=merge` records `end` whatever is configured, and `--auto` ignores `cleanup`: it already cleans up right after its own pull request. The value is recorded in `workers.json` when the dispatch starts, so changing the setting later does not change how an earlier dispatch is cleaned up, and a dispatch recorded before this setting existed counts as `end`. Whatever Step 5's other checks keep — an uncommitted checkout, a reused worktree, or a terminal that no longer matches — stays. A terminal the user has operated keeps its worktree too, because removing the worktree would close that terminal without asking. When anything of a task stays, its dispatch record stays with it. Each kept item is printed with its reason.

**`phase_b` decides which branch carries the work** — `design` when off, `exec` when on.
Both merging and opening a pull request read that one recorded value, so they cannot
disagree about which branch to take.

A role's tuple can be configured while its role is switched off, so a reviewer can be set up
before `review_mode` is turned on. A tuple for a role that is off is not shown to the
dispatch.

`roles.light` supplies the tuple for tasks the user marks Simple in Step 1b, `--light` and `--chat` included. `config-resolve.ts` prints it as `light`. Unset, it is `claude` / `claude-opus-5-6[1m]` / `high`.

A field left unset in every layer takes its role's built-in default:

| Role | `agent` | `model` | `effort` |
|---|---|---|---|
| `design` | `claude` | `claude-opus-5-6[1m]` | `max` |
| `design_review` | `codex` | `gpt-6.3-astra` | `xhigh` |
| `exec` | `codex` | `gpt-6.2-sol` | `high` |
| `exec_review` | `claude` | `claude-opus-5-6[1m]` | `max` |

For Codex on `gpt-6.2-sol`, ask for speed separately from reasoning effort. Offer `fast` (default) and `ultrafast`.
Include the choice in the S4 call, for example `--set roles.exec.service_tier=ultrafast`. Keep the chosen effort.
Changing to another model drops the speed from the resolved role. Astra 6.3 does not support Ultrafast.

Orca's `worker-start` has no speed flag. During local startup, the plugin temporarily sets `service_tier` in the
worker worktree's `.codex/config.toml`. Codex reads project settings only in trusted worktrees. The plugin restores
the file after startup if it is unchanged. Remote workers use their host settings. A local override is skipped with
a warning if the file already sets a tier, differs from HEAD or cannot be safely updated.
If the launcher is killed, the next launch in that worktree restores the file before checking for local edits.
This requires a confirmed exit of the original process and an exact match with the temporary settings.

**The default `model` and `effort` apply only while the role runs its default agent**, so a
model meant for one agent is never handed to another. A role switched to another agent without
a model gets no `--model`, and Orca's own default applies. Orca requires `--model` with
`--effort`, so an effort without a model is dropped with a warning.

### S0. Ask once when nothing is configured

A dispatch reads this configuration, so **a dispatch that finds none asks once before
Step 1**. A layer file holding only third-party keys is not configured.

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-resolve.ts"
```

It prints the resolved configuration of the repository you are in as JSON. Exit 1 means a layer
is present but unreadable, and exit 2 means you are not inside a git repository; either way, stop
and tell the user. When its `configured` field is `false`, ask one question with three answers:
configure now (go to S1), dispatch on the built-in defaults, or set values for this one dispatch
only. **Declining is a real answer** — dispatch on the defaults and do not ask again in this
session. Never block a dispatch on this question, and never ask it when `configured` is already
`true`.

### S1. Show the current state

Show both layers, the resolved tuple, and which accounts Orca holds. This writes nothing.

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-resolve.ts"
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-edit.ts" --layer global --show
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-edit.ts" --layer project --show
```

It prints three JSON documents in this order: the resolved configuration, whose `roles` field is
the resolved tuple, then the global layer, then the project layer. A layer with no file prints `{}`.

The account an agent signs in as is **not** part of a role tuple, and this skill cannot
change it. Orca's CLI has only `account add` and `account list`; nothing selects the active
account, so every role uses whatever the Orca app has active for that runtime. Show it so the
user knows which account their dispatch will spend, and say that switching happens in the
Orca app:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-state.ts" accounts
```

It prints, for `claude` and `codex`, the ids of the accounts Orca holds and the active account for
each runtime.

Show the other machines too:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-remote.ts" list
```

It prints `enabled=<yes|no>`, whether a dispatch may use other machines, then one
`environment=<id> configured=<yes|no> name=<name>` line per machine paired with Orca or already in the
settings. Exit 1 means the `remote` setting or Orca's list cannot be read: show the reason, skip S2b and
go on.

### S2. Ask which layer, then ask the tuple

Ask one question for the destination: the global layer or the project layer. The chosen
layer is the only one written. Then ask `review_mode`, and after it `agent`, `model` and
`effort` for each role that mode actually starts. **Do not ask for a role the chosen mode
does not start** — a tuple nobody reads is a setting the user cannot verify.

Offer `claude` and `codex` as agent choices, and take a free-text answer for anything else —
the list is a convenience, **not an allowlist**, so Orca gaining an agent does not require a
change here. Offer models and efforts that match the chosen agent, and always offer "leave
unset" so the user can fall back to the role's default.

### S2b. Offer to set up other machines

When S1's `list` printed at least one machine, ask whether to set up other machines too. The answers go
into `remote` in the global layer, whichever layer S2 chose, and apart from the write in S4. For each
machine the user names, look for this repository's checkouts there first:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-remote.ts" probe --environment "<environment id printed by list>"
```

It writes nothing, registers nothing and opens no terminal. `reachable=no` means Orca cannot reach the
machine now: say so and leave it out. Otherwise it prints one `checkout=<path> selector=id:<id>` line per
checkout of this repository registered in that machine's Orca. Exit 1 says what could not be read: tell the user and
leave the machine out. Then ask two things: the checkout (offer
the printed ones, and take an absolute path on that machine as free text) and max parts, 1 to 4 with 1
as the recommendation: how many parts of a divided task that machine may run at once. Say that max parts
is only recorded now and that no command uses it yet.

Before `save`, tell the user that it opens a terminal on that machine for up to about 30 seconds, and
that a checkout which is not registered in that machine's Orca yet gets registered, which no command can
undo.

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-remote.ts" save --environment "<environment id printed by list>" \
  --checkout "<absolute path on that machine>" --max-parts "<1-4>"
```

It checks the tools and the origin there and records the machine for this repository; run `--setup` in
another repository to add that one. Pass on every line it prints, warnings included. `verified=no` means
the origin of that checkout could not be read, so Step 1b does not offer the machine for this repository.
Exit 1 changes no setting and says why, but a registration it already made stays. Run it again after
installing an agent there, because the usable agents are recorded by `save`.

**`save` alone does not turn the feature on.** While `enabled` is `no`, ask whether to turn it on, and if
so run:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-remote.ts" enable
```

`disable` turns it off again, and `remove --environment <id>` drops one machine from the settings
(with `--repo <owner/name>`, only that repository). The Dispatch Panel in Orca's right sidebar can assign and remove machines too.

### S3. Validate before writing

Keep the answers as a pending tuple. Reject an empty answer, leading or trailing whitespace,
control characters, and `'`, `"`, `` ` ``, `$`, `\`, or `!`; re-ask only the invalid
dimension. Do not trim an answer — saving a different value than the one typed is worse than
refusing it. `config-edit.ts` validates again and writes nothing if any part is invalid.

### S4. Preview, confirm, then write once

Show the chosen file before and after, and offer write or abort. On write, make **exactly
one** `config-edit.ts` call carrying every `--set`, so the whole result lands in a single
atomic move and a rejected value leaves the file untouched. `--layer` names the file, and the call creates its directory when there is none yet. For the
project layer, tell the user it now shadows the global layer for this repository.

```bash
: "${PLUGIN:?run the block at the top of this file first}"
# --layer global, or --layer project for the project layer, in both calls.
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-edit.ts" --layer global \
  --set roles.design.agent="$AGENT" --set roles.design.model="$MODEL" --set roles.design.effort="$EFFORT"
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-edit.ts" --layer global --show
```

Drop the `--set` for any dimension the user left unset, and use `--unset` to clear one that
was previously set.

### R. `--reset`

Ask which layer, then clear only the key this skill owns. Other keys in that file are kept,
and an absent file is not created.

```bash
: "${PLUGIN:?run the block at the top of this file first}"
# --layer global, or --layer project for the project layer.
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-edit.ts" --layer global --unset roles
```

Report what changed and offer to continue at S1.

### Choosing how `design` starts

`design_mode` only ever changes the `design` role's instructions. `exec` follows the plan and
a reviewer builds nothing, so telling them how to start would just blur who decides.

For a dispatch someone is watching, Step 1b chooses `WEIGHT` and sets how `design` starts. `direct` is available through configuration and `--issue`.

**`brainstorm` needs a person.** The worker's terminal is a real one you can talk to, which
is what makes it work — and it is also why an `--issue` run silently downgrades it to `plan`
and says so: an unattended run has nobody to answer, so the worker would only wait a round
and then decide alone anyway. That run asks nothing, so it has no Step 1b.

**`ask_via` decides where that person is.** With `terminal`, the worker writes each question
into its own terminal and ends its turn; whoever answers types into that terminal, and nothing
goes through you. Before it ends such a turn it runs `awaiting-user.ts`, which leaves
`roles/design/awaiting-user.json`: while that is the newest thing the task's workers wrote,
the wait counts the task as waiting on a person, never as stalled. With `parent`, the worker
asks through `orchestration ask` and the wait exits 6 so that you can relay it. The question a
reviewed role asks at the review round limit goes the same way, on `direct` and `plan` too, and
leaves `roles/<role>/awaiting-user.json` for that role.

A `brainstorm` worker waits for as long as nobody answers — whether to answer or to stop it is
the user's decision — and when a skill is not installed it says so in `result.md` rather than
inventing its own version of it.

### Trying one dispatch without saving

Step 2 accepts `--agent`, `--model`, `--effort`, `--service-tier`, `--design-mode` and `--cleanup`. They outrank both layers
for that one call and write nothing, so a model can be tried before it is saved.
`--cleanup` is fixed when the dispatch starts: `--resume` and `--phase exec` refuse it.
Two more flags work the same way for one task: `--light-mode once|rounds` with `--weight light`, and `--integration merge|pr`, which with `--machine` outranks `remote_integration`.
Use `--effort xhigh --service-tier ultrafast` to set both on Sol 6.2. The shorthand `--effort ultrafast` changes speed alone.
The agent, model, effort and speed flags apply to `design`, to `exec` with `--phase exec`, or to the light tuple in a Simple task.
For `divide`, those flags apply to the coordinator alone. `--review-mode` applies to the coordinator and its parts, and `--phase-b` applies to its parts.

**Quote a model id that contains brackets**, here and in S4: write `--model 'claude-opus-5-6[1m]'`,
not the bare id. zsh reads an unquoted `[1m]` as a filename pattern and stops the whole call with
`no matches found` before the script ever runs.

### Changing settings from a terminal

A person can change these settings in a terminal with `make setup <name>` from the plugin directory (default
name: `main`). Do not run it through a Bash tool: non-terminal stdin exits 2 without writing files. Every
question shows the current value as its default, and Enter keeps it. It asks four things:

1. Each role's agent, model, effort and Sol 6.2 speed where applicable, then the toggles above. Only changed values are written, to the
   global layer, with one `config-edit.ts` call after a confirmation. A project layer that exists for an
   `--auto` checkout is named, since it still shadows the global layer there. The toggles are the defaults of
   a manual dispatch; `--auto` takes `review_mode` and `phase_b` from `make roles <name>`.
2. The `--auto` judge's model and effort in `auto/<name>/config.json`. Skipped when that file is missing or
   `make auto-setup <name>` is unfinished. It is written under the tick lock and replaces only `judge`.
3. For each local git repository registered with Orca, the directory where Orca creates new worktrees
   (`orca project setup-update --worktree-base-path`). It shows the free space and whether the directory is
   on the checkout's disk, and reads the setting back from Orca. Existing worktrees do not move. Resetting
   to Orca's default, and this directory on other machines, are done in Orca's settings.
4. The other machines a dispatch can send tasks to: whether to use them, then a machine, one of the
   repositories registered with Orca here, its checkout on that machine and max parts, saved with the same
   checks as `save` in S2b. With no paired machine it asks nothing.

`make setup` preserves the saved `roles.light` and does not ask about it. To change it, use the Dispatch Panel or `config-edit.ts --layer global --set roles.light.agent=… --set roles.light.model=… --set roles.light.effort=…`.

The `--auto` setup itself is `make auto-setup <name>`.

## Auto mode

`--auto` maintains one priority queue across the configured repositories managed by slack-issue-intake. It picks open Ready Issues carrying `from-slack` or `slack-thread`. In a repository whose slack-issue-intake `existing` setting is `active`, Issues created by hand on GitHub are picked as well, once intake has imported them and added `slack-thread`. Queued Issues keep Ready until dispatch. It judges difficulty, starts the configured role combination, advances each Issue's Run, creates PRs, merges eligible work or requests review, and cleans up. Auto dispatch can run on this Mac or a paired server (worker placement uses `--on`), and implements up to two target repositories per Issue on one machine; three or more targets go to Ready_Eng. The judging agent routes each Issue to `auto`, to `eng` (Ready_Eng), or to `spec` (waiting for the reporter to settle the specification, below); being a new feature alone never sends an Issue to Ready_Eng. It sends to Ready_Eng only table or schema changes and data migrations, large logic changes, changes that break an existing API's compatibility, changes touching payments, authentication, authorization, or personal information, long work, and work needing a repository outside the Issue's `related` list ([auto-judge.md](references/auto-judge.md) is the full text).

### Configuration and prerequisites

Use a dedicated checkout for each implementation repository, already cloned and registered with Orca. Uncommitted changes prevent dispatch. The settings are in `~/.claude/config/orca-team-dispatch-task/auto/main/config.json` (or under `ORCA_DISPATCH_CONFIG_HOME`). `intakeConfigs` lists one or more slack-issue-intake `config.json` files, one per Slack workspace. Their repository lists, merged in order without duplicates, are authoritative; `sources` selects their entries and supplies related implementation repositories. The older single `intakeConfig` is still read as a one-entry list, and `make auto-setup` rewrites it as `intakeConfigs`; setting both is invalid. An unreadable intake config drops only its repositories, and tick prints one line for it.

Run `make auto-setup <name>` from the plugin directory in a human-operated terminal (default name: `main`). Do not run it through a Bash tool: non-terminal stdin exits 2 without writing files. The twelve stages cover prerequisites, intake sources, related checkouts, optional Projects, status labels, machines, verification commands (optionally drafted by `claude -p` with read-only tools; a person confirms them), worktree capacity, review modes and interval, saving, automation registration, and permission approval. The intake sources stage lists the named slack-issue-intake homes' `~/.slack-issue-intake-<name>/config.json` (the unnamed `~/.slack-issue-intake` is no longer offered, but a path already in `intakeConfigs` stays listed, selected, and read), lets you choose several, and accepts other absolute paths. It then lists the repositories of the chosen intake configs and takes several comma-separated numbers for the sources; on the first run every listed repository is selected by default (intake files Issues into any repository its form offers), and a rerun keeps the current selection. The machines stage also takes several comma-separated numbers; on the first run every machine Orca lists is selected by default, and a rerun keeps the current selection.

Answers are saved to `setup.json` after each stage; rerun to resume completed stages or, after finishing, use Enter to retain existing values. Setup decides the verification commands but never runs them: the worker runs them after implementing, and an Issue whose commands did not pass goes to human review. For a repository that pins its tools with mise (`mise.toml`, `.mise.toml`, or `.tool-versions`), the AI draft and the prompt ask for the repository's own tasks run through `mise run` or `mise exec --`, and for the checks CI runs rather than new ones. The verification stage checks only where each checkout is: this machine's checkout must be the top of a git checkout whose origin is the repository, and a remote pair must appear in Orca's repository list of that machine with that origin. A pair that passes becomes verified. Capacity recommendations use CPU, total memory, and free disk measured in the machines stage; a per-worktree peak memory and disk growth recorded by an earlier version is kept while the pair's location is unchanged and replaces the per-worktree defaults with a safety margin. Recommendations count worktrees rather than Issues.

After setup has finished once, `make hosts <name>` changes only the machines and `make roles <name>` only `review_mode`, `phase_b`, and `closeOnMerge`, from the same human-operated terminal. `make hosts` runs the machines, verification, lanes, and saving stages, because a changed checkout is checked again by its location and each machine has its own lanes; `make roles` asks those three settings and saves. Both start from `config.json`, show the difference and ask before writing, refuse to drop a machine or repository that an active Issue uses, and leave the automation untouched. Neither runs before setup has finished or while `setup.json` holds an unfinished setup. An Issue already dispatched keeps the modes and worktrees recorded when it started; the change applies to Issues dispatched afterwards. A machine's lanes must hold at least one Issue's worktrees for one target repository (2 with `review_mode` on, for example): once the modes are known, the lanes stage refuses a smaller number and defaults to that count, and choosing modes raises any machine below it to that count and says so, because such a machine could never run an Issue beside another one. When a configuration still has such a machine, `orca-auto.ts status` names it with the `make hosts` / `make roles` fix; tick still starts its Issues one at a time, as described under capacity below.

`make repos <name>` changes the repositories an Issue of an existing source is implemented in, from the same human-operated terminal. It lists them and lets the user add one (name and checkout), change one's checkout, or remove one at a time, keeping at least one; a repository no source uses any more leaves the configuration. It runs that stage, then the machines, verification, lanes, and saving stages, then the judge permission approval, because the judge reads every checkout and its rules change with them. It does not change the automation itself or whether it is enabled; until the new rules are approved, a tick through the launcher does not start judging. Adding a source still needs `make auto-setup <name>`, because the intake configuration, Project, and labels belong to the source. Like `make hosts`, it starts from `config.json`, refuses to drop a repository that an active Issue uses, and does not run before setup has finished or while `setup.json` holds an unfinished setup.

Setup registers `orca-auto-<name>` disabled, shows the exact judging permissions, then writes and enables only after approval. Existing automations keep their enabled state until approval. The stable launcher is `~/.claude/config/orca-team-dispatch-task/bin/orca-auto`; launcher tick stops when permissions are unapproved or differ from approval. Each run resolves the current installed plugin, with the setup checkout as fallback.

Dedicated checkouts must already exist. Setup checks clean git roots and origins, registers the chosen workspaces, preserves existing Project options when adding missing statuses after confirmation, and refuses removal of machines, sources, or repository mappings used by active Issues. Stop GitHub's built-in Project workflows as instructed. For manual configuration, replace the absolute paths in this example:

```json
{
  "version": 1,
  "name": "main",
  "intakeConfigs": ["/absolute/path/to/slack-issue-intake/config.json"],
  "sources": [{ "repo": "acme/app", "related": ["acme/app"], "pick": "Ready", "project": { "owner": "acme", "number": 3 } }],
  "repos": {
    "acme/app": {
      "checkout": "/absolute/path/to/auto-checkout",
      "verify": ["node --test"],
      "infra": false,
      "verified": false,
      "ci": true,
      "baseBranch": "develop",
      "branches": ["develop", "main"]
    }
  },
  "lanes": 1,
  "roles": { "review_mode": "off", "phase_b": "off" },
  "limits": { "defaultMinutes": 60, "maxMinutes": 240, "stallMinutes": 30 },
  "judge": { "model": "claude-opus-5-6[1m]", "effort": "high" },
  "minFreeMemoryMb": 4096,
  "minFreeDiskMb": 10240
}
```

Lanes count worktrees. One Issue reserves 1, 2, 2, or 4 worktrees for off/off, on/off, off/on, or on/on respectively, including roles that start later. An Issue with two target repositories reserves twice that number. Orphan worktrees also consume capacity. `verified: false` and infrastructure repositories may run, but their PRs require human review. A repository with `humanMerge: true` (default false; for backend repositories, say) also sends its PRs to human review, without the infrastructure instruction that limits verification to fmt / validate; with two targets, either repository having it is enough. The verification stage of `make auto-setup`, `make hosts`, and `make repos` asks whether a person merges the repository's PRs right after the infrastructure question, only when that answer is no, and writes `humanMerge` only when it is true. Set `ci: false` only for a repository without CI.


A source may set `project` to one GitHub Project (`owner` is the user or organization login, `number` is the Project number). Tick then keeps the Project's Status and the Issues' status labels in step in both directions: early in each tick, again after the queue is refilled, and once at the end of `judge-apply`. When only one side changed since the last sync, the other side follows it; when both changed, the newer change wins, and the label wins within the same second. An Issue that the sync has just written is synced again on the next tick, not later in the same tick. Only Issues of that source's repository that are already on the Project are synced: managed Issues and, in a repository whose slack-issue-intake `existing` setting is `active`, Issues without `from-slack` or `slack-thread` as well (a hand-made Issue moved to Ready on the Project gets the Ready label, intake imports it, and a later tick picks it). Archived items are ignored. An Issue that tick tracks (any Issue in the state file) of that source's repository that has never been seen on the Project is added to it: tick reads the Issue's node id and state, adds an open Issue with one `addProjectV2ItemById` call and prints one line, and remembers a closed Issue without adding it. On the next tick the added item's Status is set to the status label whatever it holds, because GitHub's built-in Project workflows may set a Status at the moment an item is added; after that the usual rules apply. An Issue already seen on the Project is not added again, so one a person removed from the Project stays removed. When the Status is not one of the nine status names, such as `Todo` or empty, the Status is set to the status label only when the label changed since the last sync; an unchanged label leaves it alone. Removing every status label does not clear the Status. Issues with an unfinished label transition are skipped until it finishes. The Project needs a single-select `Status` field; add the nine status names as its options yourself. A missing option skips that Issue with one line in the tick output, and `orca-auto.ts status` lists each Project's missing options until they exist (rerunning `make auto-setup` offers to add them; an option of the same name added on the Project screen also works). gh needs the `project` scope (`gh auth refresh -s project`); without it, or when the Project cannot be read, tick prints one line and continues.

A source whose `pick` is `Ready` may set `autoReady: true` (auto-ready; `make auto-setup` asks per source, default no). Tick then also lists that repository's open managed Issues whose only status label is Backlog and that were created after tick first saw auto-ready enabled; earlier Backlog Issues are not picked, except as below, and Issues already in the state are never picked again (including one a person moved back to Backlog). In a repository whose slack-issue-intake `existing` setting is `active`, an Issue carrying `slack-thread` whose only status label is Backlog is judged too, however old it is. An open `slack-thread` Issue there with no status label first gets Backlog, then is judged from the next tick. In an `active` repository `slack-thread` counts as a person's mark, so after a repository is switched from `thread` to `active`, every Issue intake labeled while in `thread` mode (old Backlog ones included) is judged; remove `slack-thread` from Issues AI should not judge, or turn `autoReady` off first. Handle each repository in one intake home and do not mix `thread` and `active` across homes: if any readable intake config lists the repository as `thread`, `active` is ignored for it and one log line names the repository. When the source has a `project`, the Issue gets no label while its Project Status is one of the nine status names or the sync already acted on it in the same tick, and no Issue gets one in a tick where that Project could not be read. The judge reads them like Ready Issues, marked `autoReady`. `auto` comments and moves the Issue from Backlog to Ready (event `auto-ready`), then it is queued; `eng` moves it from Backlog to Ready_Eng, and `spec` leaves it in Backlog with only a `needs-spec` comment (below). The PR of an auto-ready Issue goes to In review: AI does not merge it, unless the source also sets `autoMerge: true` (`make auto-setup` asks right after a yes to auto-ready, default no; it is meaningless without `autoReady`, and a config with `autoMerge` but not `autoReady` is rejected). With `autoMerge`, an auto-ready Issue is merged by AI when every other merge condition holds, and the `auto-ready` comment says so unless the decided base is not `baseBranch`. `autoMerge` never lifts the base restriction below: a merge into a base other than `baseBranch` still goes to In review. If a person makes the Issue Ready before the decision is applied, it becomes an ordinary Issue; if a person moves it to another status, it stops. Turning auto-ready off drops Backlog Issues still waiting for judgment.

slack-issue-intake's spec talk may move an Issue from Ready_Eng, or from Backlog after a `needs-spec` comment, back to Ready (slack-issue-intake 0.17.0 or later, and 0.22.0 or later for `needs-spec`; upgrade both plugins together: an older intake writes no marker, and tick then treats the Issue as one a person returned). Tick reads the Issue's comments when it picks a Ready Issue that is not in the state, and when it picks again an Issue in `failed`, `stopped`, `eng`, `spec`, `review`, or `done`. The generation counts as returned by intake when, after the latest judgment marker comment (`orca-auto:ready-eng:<generation>:judged` or `orca-auto:backlog:<generation>:needs-spec`), there is a `slack-issue-intake:spec-ready` marker comment with no later `spec-ready-cancel` for the same agreement and no later orca marker of a newer generation (a newer generation has used that marker up). Only comments written by an OWNER, MEMBER, or COLLABORATOR of the repository, or by the `github.login` of an intake config, are read, so the gh account `--auto` uses must be one of these (merging needs write access anyway); otherwise its judged comments are not counted and no Issue counts as returned by intake. Such a generation goes to the judge marked `returnedFromEng`, so the judge prefers `auto` and may not choose `spec`. Its PR follows the source's `autoMerge` like an auto-ready Issue: without `autoMerge`, and therefore always in a source that does not use auto-ready, the PR goes to In review with the reason that the Issue was made Ready in the Slack discussion; the base restriction still applies. Tick does not record the generation as returned from engineering in its learning history. When the comments cannot be read, tick does not pick the Issue in that tick and decides once they can be read. When every page up to the limit is full, so tick cannot be sure it saw the last comment, it logs one line and treats the generation as returned by intake for the merge gate and the learning record, but the marker does not set `returnedFromEng`. Known limit: if a person stops a generation picked again while it is being judged or queued, before orca writes any comment for that generation, and moves the Issue back to Ready, the old ready marker counts again (the merge stays gated).

When the judging agent routes an Issue `spec` (it fits `auto`, but an open point only the reporter can settle blocks the work; a simple visual fix such as a wording mistake never goes there), tick writes a `needs-spec` comment with the reason and the numbered questions, ending with the marker `orca-auto:backlog:<generation>:needs-spec`, and moves an Issue it picked from Ready back to Backlog; an auto-ready Issue judged while still in Backlog stays there with only the comment. No new status label is used. slack-issue-intake (0.22.0 or later) relays the comment to the Slack thread with a mention; the reporter answers by mentioning the bot in the thread, and once they agree to the specification, intake writes it into the Issue body and moves the Issue to Ready. A person may instead add the answers to the Issue body and move it to Ready (the judge and the worker read the body, not the comments). While it waits, the Issue is in phase `spec`: tick neither judges nor asks it again, and adds no line to the learning history. A closed one leaves the state, as a closed Issue in engineering does. One a person moves to a status other than Backlog or Ready becomes `stopped`, with no learning line, and a later move to Ready picks it up as an ordinary stopped Issue. When it returns to Ready from `spec`, tick starts a new generation marked `specReturned`, and the judge may then choose only `auto` or `eng`. A return through intake's agreement marker also counts as returned by intake (above), so its merge follows the source's `autoMerge`; a return by a person without the marker does not set `returnedFromEng`. Neither is recorded as returned from engineering.

Each repository may set `baseBranch` (the usual base: where PRs go and the only branch AI may merge into) and `branches` (the candidate bases, which must include `baseBranch`). Both are optional: without them the repository has one candidate, GitHub's default branch, and nothing below applies. `make auto-setup` asks for them in the repositories stage, for each repository including related-only ones, only when at least two of the default branch, `develop`, `main`, and `master` exist on origin; it offers the usual base (`develop` when it exists, otherwise the default branch) and the candidates (the ones found), requires the usual base to be a candidate, and shows the current values as defaults on a rerun. With fewer than two branches found it asks nothing and writes neither field.

When a repository has two or more candidates, each Issue gets a base, decided in this order: (1) one `base:<branch>` label that names a candidate; (2) otherwise, if every target has a single candidate, that candidate; (3) otherwise the judge decides (its `base` output is a candidate name, or `ask` when the evidence is unclear; a production incident, an emergency, or a hotfix points to the production branch, anything else to the usual base). A `base:<branch>` label is not a status label. One label per Issue applies to every target: a target uses the branch when it is among that target's candidates, otherwise that target's `baseBranch`. Two or more `base:*` labels, or a branch that is no target's candidate, are treated as unknown and the Issue is asked. When no target has two or more candidates, `base:*` labels are ignored and every target uses its `baseBranch` (or the default branch), as before. An Issue the judge sends to Ready_Eng is never asked; the engineer decides. The decided base is recorded with the Issue's generation and kept until the generation changes. Dispatch cuts the work from that base's `origin/<branch>`, and the PR targets it. A new generation continues from the previous generation's branch only for a repository whose base is unchanged; when the base changed, the request says so and the work starts fresh from the new base.

When the base is unknown (`ask`), tick writes a `needs-base` comment that gives the reason when it is known (for example, two `base:*` labels), lists the candidate labels, says what happens after a label is added (an auto-ready source picks the Issue up by itself; any other source waits until a person moves it back to the pick status), and names the base used when the Issue returns to the pick status without a label (per repository for two targets), and moves an Issue it picked from the source's `pick` status back to Backlog. An auto-ready Issue that was judged while still in Backlog stays in Backlog with only the comment. The event is mentioned in Slack even though the status may not change. The Issue is not judged again while it waits, and is asked at most once per generation. A person answers in one of two ways: adding a `base:<branch>` label (an auto-ready Issue is judged again and proceeds with that base, even if it predates auto-ready being enabled; otherwise move it back to the pick status and it proceeds with that base), or moving it back to the pick status with no label, which proceeds on `baseBranch`. A re-picked Issue keeps the `autoReady` value it had before it was asked.

A merge into a base that is not the repository's `baseBranch` always goes to In review, whatever the other conditions say, with the reason recorded; this also covers an Issue already in flight when the setting was added, judged by the base its run used. Tick also reads each PR's real base on GitHub: a PR whose base differs from the decided one (retargeted by a person, or an earlier generation's PR picked up again) goes to In review, and the restriction applies to the real base too. AI merges only into `baseBranch`, and a repository without `baseBranch` behaves as before. When such a PR has been merged (by a person), tick opens a back-merge PR `<base> -> <baseBranch>` (from the PR's real base when GitHub reports it) before it writes the Testing comment, once per repository for an Issue with two targets, and links it in the Testing comment. It never merges the back-merge PR. If a PR is already open in that direction it is reused, nothing is opened when the branches do not differ, and a failure to open one is written in the Testing comment without blocking Testing.

Optional `hosts` selects machines. Without it, the existing `lanes`, checkout paths, and repository verification describe this Mac. With it, each host has its own capacity and repository selectors; `id: local` means this machine, and every paired server uses its stable environment ID. `orcaBin` is the executable on that host, and a remote repository selector identifies the repository registered there, not the parent's checkout. Each host needs Git/gh authentication and access to the same origin. `verified` describes that repository's checks on that host; set it true only after they pass there. Add a top-level `hosts` entry to the configuration, for example:

```json
{
  "hosts": [
    {
      "id": "local",
      "name": "This Mac",
      "lanes": 2,
      "orcaBin": "orca",
      "repos": { "acme/app": { "selector": "path:/absolute/path/to/auto-checkout", "verified": false } }
    },
    {
      "id": "environment-id",
      "name": "Paired server",
      "lanes": 2,
      "orcaBin": "orca-ide",
      "repos": { "acme/app": { "selector": "id:remote-repo-id", "verified": false } }
    }
  ]
}
```

Capacity is counted by `(host, path)`: identical paths on different machines are different worktrees. For each Issue, tick checks all configured hosts for verification of all target repositories before checking availability. If any host is verified for every target, only those hosts may run it; if none of them is currently usable, that Issue waits while other repositories may proceed. Among eligible hosts, choose the one with the most room: the smallest of its remaining lanes, the worktrees that fit in its free memory above `minFreeMemoryMb`, and the worktrees that fit in its free disk above `minFreeDiskMb` (one worktree costs the peak memory and disk growth measured with a safety margin for that host's target repositories, or the defaults when unmeasured; a value that cannot be read is left out). Ties go to the greater free-lane ratio, then local, then configuration order. A host without room or any target repository is skipped. An Issue that needs more worktrees than every eligible host's lanes (two target repositories with `review_mode` on need 4, for example) starts alone on an eligible host on which nothing is running, going over its lanes while it runs. Until such a host is empty the Issue keeps its place in the queue and the Issues behind it wait too, so that it is not passed over forever; tick prints one line saying so. Only when no configured host is verified for every target may work run on a host that has all targets but has unverified repositories, and it must go to In review. Free memory is read at dispatch on every candidate host (remote hosts through `orca diagnostics memory --environment <id>`, once per host per tick); a host below `minFreeMemoryMb` is skipped, and a remote host whose memory cannot be read is ranked without it. Local free disk is read at dispatch. Remote free disk is measured at most once an hour per host: at the end of a tick that had waiting Issues, when at least 60 seconds of the tick remain, tick measures the one remote host whose measurement is oldest, through a short-lived Orca terminal titled `orca-auto-disk` on that host, and keeps the result in the state file for later ticks. A failed measurement is retried after the hour. A remote host whose last measured free disk is below `minFreeDiskMb` is skipped. A disconnected host keeps its assigned Issues; tick does not restart them elsewhere or operate their workers/worktrees. After the estimate it posts one stalled comment naming the host, then resumes the ordinary completion and estimate handling when the connection returns.

Every new `--auto` dispatch uses `transport: mail`, including local workers. The embedded request and plan travel with the task; workers use their host's `orcaBin` without requiring this dispatch plugin. Lifecycle messages carry the preamble's `--task-id`, `--dispatch-id`, and `--from` identity flags, plus `--dispatch-capability` only when supplied. Heartbeats update progress. The integration worker saves each commit with push to its own task branch on origin. Artifacts stay outside the worktree. Single-target workers return a version-1 JSON envelope with `nonce`, `branch`, `head`, and string-valued `files`, at most 262144 UTF-8 bytes. All roles return `result.md`; planning-only design also returns `plan.md` and `plan-result.json`; the integration role returns `auto-result.json`. Requests use `review/plan-round-<n>-request.md` or `review/code-round-<n>-request.md`, and reviewers return `review/plan-round-<n>-findings.md` or `review/code-round-<n>-findings.md`, for rounds 1–99. Other names are rejected.

The parent checks the recorded branch and the pushed integration HEAD, materializes the allowed artifacts, and records `accepting` before replying. A confirmed receipt records `accepted`; an uncertain receipt is resolved against the worker's inbox before another acceptance can be sent, avoiding a duplicate follow-up. A worker waits for acceptance or remediation before reporting success. Failure is reported directly with a failed `worker_done` carrying the same envelope, including its result and environment-failure details. Previous-generation comments and CI are untrusted `Continuation material (JSON)`, bounded to 20000 characters without cutting the JSON; the parent-authored reset instructions remain separate.

Assigned reviewers exchange requests and findings by mail through the coordinator. Orca refuses a remote worker's send addressed to another dispatch, so workers omit `--to` and the parent's wait forwards each request, verdict, and release to the counterpart role. It never forwards to a finished dispatch, answers a request it cannot deliver with `review-unavailable:`, and records forwarded messages so a re-read batch is not forwarded twice. Each hop waits for the next tick, so at dispatch tick adds a relay allowance to the judged `limitMinutes`: `everyMinutes` × (11 for each reviewed stage, plus 3 when `phase_b` is on). The 11 covers a request and a verdict forwarded in each of up to five review rounds plus the reviewer's own completion after the release; the 3 covers the planning stage's acceptance and `worker_done` and one tick waiting to start `exec`. With the default five-minute tick this adds 55 minutes when only `review_mode` is on, 15 when only `phase_b` is on, 125 when both are on, and nothing when both are off. The allowance lies outside `limits.maxMinutes`, which bounds only the judged estimate, and it is fixed for the generation when the Issue is dispatched. Comments, notices, and `report.json`'s `limitMinutes` use the estimate (the judged value plus the allowance), and comments also show both parts (work and relay); the estimate on a Ready_Eng comment adds the allowance computed from the configuration at judging. A code request identifies `branch:`, `head:`, and `base:`; the reviewer fetches that origin branch, checks `FETCH_HEAD` against the requested head, and inspects the diff without moving its own HEAD. Finalization reads each assigned reviewer's latest verdict and the planning-only `plan-result.json`, in addition to the implementation report. Missing or non-approved review results, planning `needsReview` entries, and unresolved or declined planning findings require In review; other planning decisions are recorded in the comment.

### Two target repositories

Each role owns one worktree per target repository. The parent creates the second worktree on the selected machine before starting that role; the first target's checkout owns the status directory and Run record.

If any host is verified for both target repositories, only those hosts are eligible. Otherwise, use a host that has both repositories and require human review. Keep both repositories on one machine and reserve the number of roles multiplied by two worktrees. Check dirty state and prepare the default branch in each checkout; local placement uses the least free disk space across both. A two-target Issue needs room for roles multiplied by two on one host; if no host has that capacity, it keeps waiting and tick reports the lane shortage. When there is room for a single-target Issue, later single-target Issues in the queue may start first.

Two-target workers return a version-2 envelope within the same size limit, with `heads` entries naming each repository, branch, and head. The parent checks every recorded branch and every pushed integration head before acceptance. Code review requests give one `repo:` / `branch:` / `head:` / `base:` group per repository, and the reviewer inspects each in its own worktree. Single-target dispatches and records without `repos` keep their existing protocol.

Create one PR per repository and retry only missing PRs. Once all PRs satisfy verification, review, CI, and conflict checks, merge them in the order of `targets`, which is dependency order. A failure after any PR has merged posts a `partial-merge` comment listing merged and unmerged PRs and moves the Issue to In review; finish the remaining merges yourself.

Cleanup runs per (role, repository). Only a merged repository's integration branch is treated as merged; other resources follow their own repository's preservation checks. A detected user-owned role retains its worktrees in both repositories.

### Run one tick or judge the queue

The automation that `make auto-setup` registers does this every `everyMinutes`: its precheck runs `orca-auto.ts tick` through the stable launcher, and only when tick exits 0 does Orca start the judging agent with the configured model and effort. There is no separate command for it. The judging agent runs `orca-auto.ts judge-doc`, which prints [auto-judge.md](references/auto-judge.md) and the caller's `judge-list` and `judge-apply --file <decisionsFile>` commands under `## Commands`. It follows those instructions and writes only the returned `decisionsFile`. A judgment lease lasts 20 minutes; `judge-list` takes it only when it lists Issues or a reflection, so a run with nothing to judge (for example one started by hand without the precheck) leaves the lease as it was. Tick exits 0 when judging or a reflection (below) is needed, 1 otherwise, and 2 for usage errors.

To run the precheck directly:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-auto.ts" tick
```

To inspect state without changing it:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-auto.ts" status
```

`status` also prints a table with one row per role of every Issue that has started: the Issue key,
the role, its agent and model, its state, and the `terminal switch` command that brings that
role's terminal to the front in Orca (with `--environment` for a role on a paired server). Show
the table to the user as printed, and run a `terminal switch` command only when the user asks.

Tick learns from the results of its judgments. When a generation of a judged Issue ends, tick adds one line to its repository's history: the key, generation, title, labels, the judge's route, the route that took effect and why the CLI forced engineering if it did, the judge's reason, the rules the judge relied on, and the outcome (merged by AI, merged by a person, failed, failed for an environment reason, stopped, kept in engineering, or returned from engineering). Issue bodies are never recorded. A failure, or a stop past the estimate, also counts as failed for an environment reason when some role with a dispatch never delivered anything to the parent: no `worker_done`, no heartbeat, no relayed review mail, no review output, and its worktree on this machine shows no commits ahead of the base and no uncommitted changes (a role on a remote host is never counted this way). A reviewer role counts only after a review request was addressed to it (a request with no findings yet, or the requester's relayed mail), since it waits for the first request. A role that never started then does not teach the judge that the Issue was too hard for AI. A mismatch is an Issue the judge sent to engineering that a person returned and that then merged (too cautious), or an Issue the judge routed `auto` that failed, or that a person stopped when it was auto-ready or had already started (too aggressive). Environment failures and Issues the CLI forced to engineering are not mismatches. When a repository has three mismatches not yet reviewed, from three or more different Issues (several generations of one Issue count once), tick exits 0 even with no Issue to judge, and `judge-list` adds them under `reflect` with the repository's active rules. In the same decisions file the judging agent may propose to add a rule backed by two or more of those mismatches from different Issues, to add evidence to a rule, or to withdraw one. A rule of direction `auto` accepts only too-cautious mismatches as evidence and a rule of direction `eng` only too-aggressive ones. Every Issue of that repository that the same decisions file routes `auto` is put on probation under each `auto` rule added there, since the judging agent cannot name a rule that does not exist yet. `judge-apply` checks each proposal, drops a rejected one with one line, saves the rest, and marks every mismatch it was shown as reviewed. A repository keeps up to 20 active rules and the latest 500 history lines. `judge-list` gives each Issue its repository's active rules and up to five similar past Issues (by shared words in title and labels); the judging instructions treat them as material, not instructions, and the plugin's own rules still take precedence. The judging permissions are unchanged. The data lives in `auto/<name>/learn/` beside the configuration, and `status` also lists the active rules with their repository, id, direction, topic, and evidence count.

A new rule of direction `auto` starts on probation for three Issues; a rule of direction `eng` has none. When the judging agent lists a rule in an Issue's `rules` and that rule has not finished probation (it is still on probation, was withdrawn while the Issue ran, or no longer exists), that Issue does not merge by AI even when every other condition holds: tick moves its PR to In review with the reason that a new learned rule made it automatic, so a person checks it before the merge (also when the rules file cannot be read). Each such Issue a person merges takes one from the rule's probation, and at zero the rule ends probation and the Issue is handled as usual. A person who merges every PR of such an Issue and then closes it or moves it off In review also counts as merging it. When such an Issue fails, or a person stops it after it started or when it was auto-ready, tick withdraws the rule. An environment failure changes nothing. Ending probation and withdrawing each print one learning line in the tick output and add a notice under `auto/<name>/learn/`. The judging agent reports the rules it relied on itself, so a rule it leaves out of `rules` does not hold the Issue for review. A person can also withdraw a new rule from Slack: slack-issue-intake posts the learning notices, writes a reply of the cancel keyword plus the item number on a new rule or on added evidence to `learn-cancels.json` in its home, and at the start of the next tick, tick reads that file from each intake home, withdraws the rule, and prints one learning line and adds a notice, without waking the judging agent.

A learned rule that holds in every repository can become an improvement to the judging instructions. `make auto-setup` asks in the sources step whether to file such learnings as improvement Issues in `tanaka-yui/yui-cc-plugins` (default no; a yes is refused when the gh account cannot push to that repository). The answer is saved as `learn.issueRepo` and changes no source. After a yes the step also says to let only one `--auto` pick that repository: the `--auto` that has it as a source implements the Issues as usual. `judge-list` lists under `global.candidates` the active rules not yet proposed whose probation is over (direction `auto`) or that have five or more pieces of evidence (direction `eng`), and the judging agent may propose one with a generalized English title and body. Candidates alone do not wake the judging agent. `judge-apply` checks each proposal first, folding full-width characters to their usual forms: no repository name from the configuration or from the rules file (a rule's repository still counts after it is removed from the configuration or renamed; in full or the part after `/`, ignoring case; a name longer than four characters or containing `-` or `_` is rejected even inside a longer word, and a shorter one only as a standalone word where only letters and digits continue a word, so `app` rejects `my-app` but not `apply`; a match lying entirely inside the `auto-judge.md` or `auto-judge-ja.md` path or the target repository's own name does not count, but a name glued to one of them does), no `#` followed by a digit, no URL, no invisible character (control, format, private-use, or unassigned) and no line break except `\n` in the body (the title is one line), a title of at most 80 characters and a body of at most 2000; a rejected proposal prints one line and creates nothing. On a machine that answered yes, the CLI does not file the Issue right away. It keeps the title and body in the rule as a draft and adds a learning notice that carries them, and sends nothing to GitHub for it (no Issue, no label) until a person has read the full text and approved it. The repository is public and the text is written by AI; the checks above catch names and links, but not a paraphrased or encoded leak. When its report channel is set, slack-issue-intake posts the draft with its full body, and a reply in that thread of the publish keyword or the cancel keyword plus the item number approves or discards it. Without a report channel the post would land in the form channel, so it shows only a line saying that a draft exists and how to read and publish it in the terminal, and takes no request for it. A draft whose body is too long to show in one post is shortened, says so, and cannot be approved from Slack; neither can a draft whose title or body had to be masked or altered for display, and a publish reply from a bot or an integration is ignored. `status` prints every draft's title and full body, and `orca-auto.ts learn-publish --name <name> --rule <rule id>` approves one from the terminal (it needs no TTY and is not one of the judging permissions). An approval in Slack takes effect on the next tick; the line printed when the Issue is filed names the approver's Slack user id (or the terminal), which is never sent to GitHub. Approval checks the draft again with the current configuration and discards it with one line when it now fails; the draft of a withdrawn rule is discarded too, and a machine without `learn.issueRepo` keeps the draft. Otherwise the CLI creates the labels it needs when they are missing, files the Issue with Ready, `slack-thread`, and `judge-learning`, keeps the Issue's key in the rule, and adds a learning notice with the Issue URL; when filing fails, the draft stays and the next approval or tick retries, but when gh reports success without a readable Issue number the draft is discarded with one line so the same Issue is not filed again. Discarding a draft keeps the rule active. A Slack request takes effect only when it points at an item of this machine's own notices whose content hashes to the value recorded with the request (the content the person saw; a request without it does nothing), and a publish also needs the current draft to hash to that value, and a draft that has both requests is discarded. When this machine moves that Issue's PR to In review, it adds one more notice with the PR URL. On a machine that answered no, it files no Issue and only adds a notice of a learning that may hold everywhere. An Issue labeled `judge-learning` never merges by AI, even when every other condition holds: tick moves its PR to In review with the reason that a PR changing the judging criteria is merged by a person.

`make auto-setup` registers the scheduled precheck through the stable launcher and enables the automation after permission approval. Each Issue has its own coordinator terminal and Run. Closing that terminal is handled on the next tick by creating a replacement and rebinding only that Issue's Run. Orca opens a new judge tab for every run that passes the precheck and leaves it open; tick closes the tabs of this automation's finished runs (`completed`, or `dispatch_failed` older than the judging lease) once they have been quiet for three minutes. It never closes a running judge or a terminal that is not in this automation's run history; the judge's final message stays in `orca automations runs`.

### Completion, recovery, and cleanup

Comments precede label changes and close. Saved transition stages allow retries without posting the comment again; a person's changed status cancels the pending transition. A clean result can merge only after verification and successful CI (or explicitly configured no CI), on a non-infrastructure repository verified on the selected execution host. Entries a worker puts in `needsReview`, unresolved or declined review findings, or failed checks send the work to In review. Workers put in `needsReview` only the choices a person must confirm: a reading of the Issue where another reading would change what users see, behavior added or removed beyond the Issue, a choice affecting security, data, public API compatibility, or cost, and an assumption they could not verify. Other choices go to `decisions`; the Issue comment records them when the work merges, partly merges, or goes to In review, and they do not block a merge by themselves. A result without a `needsReview` key, written under the earlier instructions, still sends any decision to In review. When the execution host is reachable, worker failures become Failed; an Issue past its estimate is asked about first (below). Returning an Issue in review, failed, stopped, engineering, or specification-waiting (`spec`) state to Ready creates a new generation after cleanup, retaining the previous branch and PR context.

When a running Issue passes its estimate (the judged `limitMinutes` plus the relay allowance, counted from the start of implementation), tick does not fail it. It posts an `over-estimate` comment that keeps the Issue In progress and that slack-issue-intake relays to the Slack thread with a mention. The comment states facts tick can read without starting an AI: elapsed time and the estimate, each role's reported status, the commits and changed files on the integration branch of each local worktree (a remote role is named as not counted), and how long ago the worker last wrote anything. It recommends continuing when the worker wrote something within `limits.stallMinutes`, and stopping otherwise. People answer in one of two ways. A Slack reply that mentions the bot is relayed to the Issue as a comment; tick reads trusted relayed replies (OWNER, MEMBER, or COLLABORATOR, or an intake config's `github.login`) after the latest notice of the generation, and accepts only a reply whose whole text is one of the fixed stop or continue words (`stop`, `continue`, and the Japanese words listed in `lib/auto-estimate.ts`), so a negated sentence is never taken as an answer. A continue answer restarts the estimate from that moment and posts an `estimate-extended` comment without a mention; each reply is used once. Changing the status to Failed after a notice stops the run as well. Without an answer, tick posts the notice again at twice the estimate and stops at three times it; it never stops before at least one notice was posted. To stop, it stops every role, confirms the stop, and pushes, as for a failure; then for each target whose integration branch is ahead of its base it opens a draft PR (or reuses the open PR for that head) without `Closes`, and posts an `estimate-stopped` comment with the reason, the facts, the draft PR or the absence of changes, and what to do next, moving the label to Failed (a status a person already set to Failed is left as it is). The draft PR is kept as the generation's PR, so returning the Issue to Ready continues from its branch; when the next generation picks up the same PR, tick marks it ready for review before finishing. Any other status change, and a change before the first notice, still stops the run silently. A disconnected host keeps the earlier behaviour: one stalled comment, no stop.

A merge, by AI or by a person, moves the Issue to `Testing`, not `Done`, with a comment asking for a test (event `ai-merged` or `human-merged`). The Issue stays open unless the config sets `closeOnMerge: true`; `make auto-setup` and `make roles` ask it in the review-mode stage, default no. A person tests the change and moves the Issue to `Done`. An Issue that GitHub closed while it was In review, because a person merged a PR carrying `Closes #N`, gets the same comment and `Testing` once every PR has merged: it is reopened first, or left closed under `closeOnMerge`. A closed Issue with a PR that has not merged is still a person stopping it. When a status label such as `Testing` does not exist on the repository yet (setup not rerun after an upgrade), tick creates it and moves the label again. Returning a `Testing` Issue to Ready also creates a new generation, but it starts from the base, not the merged branch, and reads the merged PRs and the Issue's new comments as context.

`--auto` is the resource-deletion exception: after proving all workers stopped or released, it pushes local unmerged branches or verifies remote branches saved on origin, removes released worktrees and safe local branches, closes its coordinator, and archives the status directory. Merged integration branches are not pushed again. Detected user-owned local worktrees are retained; a live user-owned worker blocks cleanup and another generation. Ordinary dispatch and `--issue` still use Steps 5 and 6, and the `cleanup` setting.

Remote stop/release evidence is `projection.liveness.verdict: exited` from a worker inventory including `--include-remote`; partial host errors do not prove exit. Remote deletion also needs evidence that the inventory HEAD is saved on origin: it must be an ancestor of its own branch, the integration base, or the previous-generation branch, or match the accepted integration HEAD after merge. When the inventory has no HEAD, only an integration role whose accepted HEAD matches its origin branch can use that fallback. An unsaved HEAD keeps the worktree. Unreadable or truncated worktree inventories hold cleanup; a known absent worktree allows retry to continue. A fetched local branch is deleted only when its SHA matches origin tracking or it is the merged integration branch. Remote pre-removal liveness receipts still need the end-to-end check. `orca-recover.ts` refuses remote-role replacement; inspect that role in Orca.

The 100-second tick budget controls starting more work. Reads have kill deadlines; writes and child operations can exceed the budget. A living local lock owner is never displaced. An interrupted start remains held, occupying its lane, until a person verifies the Orca operation and runs `orca-auto.ts clear-start --key <owner/repo#N>`. Process age or absence alone does not prove that operation finished. An unrecorded worker also requires inspection; automatic worker replacement is not performed.

State and `report.json` live alongside the configuration; completed status directories go to `archive/`. Slack reporting is owned by slack-issue-intake, which reads this report and the Issue comments and labels. This plugin does not post to Slack.


## Issue mode

`--issue` takes the work from GitHub issues instead of from the user's message. `--issue <N>`
carries exactly that one issue and skips I1 entirely; bare `--issue` asks I1 and then claims
issues in batches until it runs out or hits the batch limit.

**One issue is carried end to end by one call**, and `bin/orca-issue.ts` is that call. It
dispatches, waits, merges, and moves the labels; it closes the issue only under `close_on_merge=on`. **It removes nothing** —
Step 5 decides and Step 6 asks, exactly as for a hand-written dispatch. The `cleanup` setting applies as it does to a hand-written dispatch: under `pr_created`, pass 3 of I3 cleans up each issue whose pull request opened, and under `pr_merged`, I0 cleans up the issues of earlier runs whose pull request has merged.

| Property | This version |
|---|---|
| Integration | The configured `integration`, `merge` or `pr`, fixed for the run and never asked. With `pr`, I3 opens a pull request per issue instead of merging |
| Driving | One batch at a time, waiting for it to finish before claiming the next |
| Roles | Whatever `review_mode` resolves to, used for every issue in the run |
| Base branch | The branch the parent checkout is on, which the parent never switches. An issue labeled `base:<branch>` is carried only when `<branch>` is that branch. `fetch` skips an issue whose `base:*` label names another branch, one with two or more `base:*` labels, and every one with a `base:*` label when the checkout is on no branch (a detached HEAD). Each skip prints a `[skip]` line giving the reason; report each in one line. A skipped issue is not claimed and its labels do not change. An issue with no `base:*` label is carried as before |
| Labels | The status labels shared with slack-issue-intake: `In progress` on claim; at the end `Testing` when the work was merged, `In review` when a pull request was opened, or `Failed`. Moving a tested issue to `Done` is left to a person. The search never picks up an issue that already carries another status label or an old `dispatch/*` label; a named issue (`--issue <N>`) is carried whatever it carries. A claim replaces the issue's status labels with `In progress` and puts them back if the claim is undone; the end leaves only that one label |

### I0. Preflight

Check `gh` and the Orca runtime, then take the lock. **Do not start if the lock is
live** — two loops claiming the same issues collide on the same worktree name.

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-issue-loop.ts" start
```

It takes the lock next to the state file, `<repo root>/.dispatch-issue/state.json`, and prints that
path as `state_file=`. It also adds `.dispatch-issue/` to the repository's `info/exclude` the way
`.dispatch/` is excluded: the state and its lock would otherwise leave the parent checkout dirty, and
every merge refuses a dirty checkout. Exit 1 means a check failed or the lock is live, and nothing was
taken. Taking the lock needs a stable session id; export `LOOP_SESSION_ID` if the environment does
not already provide one. **Release the lock on every exit path**, including the ones you did
not plan for.

Once the lock is taken, clean up what earlier runs left under `cleanup=pr_merged`, with the same call as Step 1:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-cleanup.ts" sweep
```

It never asks and exits 0 whatever it finds (2 only for a wrong call), so it cannot stop the run. Report what it printed in one line.

### I1a. One named issue

`--issue <N>` names the work, so **there is nothing to ask**: no filter, no batch size, no
batch count. Do I0, then claim that issue and carry it. **Claiming goes through the same
`fetch`**, which skips the search for a named issue and keeps the compensation that removes
the label again when the state cannot be written.

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${NUM:?set NUM to the issue number given on the command line}"
node "$PLUGIN/bin/orca-issue-loop.ts" claim --issue "$NUM"
```

It prints `slug=` and `request_file=`, a file holding the issue's title and body; pass 1 of I3 takes
both. Exit 1 with `was not claimed` is not a failure to hide: it means the issue is already in the
state file, from this run or an earlier one, or that its `base:*` label does not match the branch this
checkout is on (a `[skip]` line gives the reason). Say which, and stop rather than claiming it twice.

Then carry it with the I3 blocks, with `RUN` empty in pass 1, and release the lock with the I4
block. **Skip I1 and I2** — there is no batch. `claim` runs `init` first because `fetch` needs the
state file; `reconcile` is deliberately left out, because a named issue does not depend on the rest
of the state and `fetch --issue` already refuses one that is already recorded.

### I1. Ask once, then stop asking

This section is for bare `--issue` only. A named issue never reaches it.

Ask a single question with these four parts. An issue run is unattended once it starts, so
**nothing may ask again until it ends**.

1. **Label filter** — the top labels from `gh label list`, plus "no filter" and free text.
2. **Assignee** — `@me`, unassigned only, or no filter.
3. **How many issues at once** — an integer from 1 to 10, default 5. These really do run
   at the same time: I3 dispatches the whole batch before waiting for any of it. **The cap
   of 10 is a safety valve against resource amplification and is not raised on request**:
   each issue costs a worktree and a worker, and doubles under `review_mode=on`.
4. **How many batches** — a number, or until the issues run out.

Do not ask about `review_mode`, `phase_b` or `integration`: they come from the configuration
and are fixed for the run. **Say which ones are in effect** before starting, because they
change what the run costs and where the work ends up.

### I2. Reconcile before claiming anything

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-issue-loop.ts" reconcile
```

It prints JSON whose `action` is `ok` or `abort`, with the `reasons`. **`reconcile` reporting `abort` stops the run.** It means an earlier run left an issue marked
as dispatched, and that worker may still be alive. Release the lock, show the reasons, and
stop. Do not clear the state by hand.

### I3. Claim a batch and carry each issue

`fetch` — `issue-fetch.ts` in the skill's `scripts/` directory, given the `state_file` I0 printed as
`--state-file` — claims up to `--limit` issues and prints them as JSON, each with the `slug` it assigned. Exit 3 means nothing could be claimed and exit 4 means exhaustion could not be
confirmed; **both end the run rather than looping again**.

**The batch runs in parallel, in three passes.** Dispatch every issue first, then wait for
all of them with **one** call, then finish them one by one. Carrying an issue end to end
before starting the next would make the batch size meaningless — the issues would run one at
a time no matter what the user chose.

Pass 1, once per issue. Write its title and body to a request file, then:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${NUM:?set NUM, SLUG and REQ from the claimed issue}"
: "${SLUG:?set NUM, SLUG and REQ from the claimed issue}"
: "${REQ:?set NUM, SLUG and REQ from the claimed issue}"
# RUN is empty for the first issue and the run_id it printed for every later one.
node "$PLUGIN/bin/orca-issue.ts" --phase dispatch --issue "$NUM" --slug "$SLUG" \
  --request-file "$REQ" --run "$RUN"
```

**Keep the `run_id` it prints and set `RUN` to it for every later issue in the batch**, so
the whole batch shares one Run and one parent mailbox. Keep every printed `status_dir` too.
A later issue joins that Run even when this terminal has started another Run in between.
An issue that fails to dispatch is already marked `Failed` with its resources kept;
carry on with the next one, and leave it out of pass 2.

Pass 2, once for the whole batch — one `--status-dir` per issue that dispatched:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-wait.ts" --status-dir "<status_dir 1>" --status-dir "<status_dir 2>" \
  --on-stall report
```

`--on-stall report` keeps an unattended run from stopping to ask: a stalled task is written to
its `stall.json` and the log, and the wait goes on. When someone comes back, a `stall.json` with
`detected_at` names the task to take through Step 3's exit 8 steps.

Read its exit code the way Step 3 describes, and run it in the background for the reason
given there. Exit 5 is a partial failure, not a batch failure: go on to pass 3 for every
issue whose own `role=design` line said `succeeded`.

Pass 3, once per issue that dispatched. It merges or opens the pull request, and moves the labels:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${NUM:?set NUM and SLUG from the issue you dispatched}"
: "${SLUG:?set NUM and SLUG from the issue you dispatched}"
# REPO is the owner/repo printed below when integration is pr, and empty when it is merge.
node "$PLUGIN/bin/orca-issue.ts" --phase finish --issue "$NUM" --slug "$SLUG" --repo "$REPO"
```

When `integration` is `pr`, resolve the repository **once for the whole run** and set `REPO` to
what this prints, for the reason given in Step 4. If it fails, stop rather than guess the repository:

```bash
gh repo view --json nameWithOwner -q .nameWithOwner
```

**A run that opens pull requests does not close its issues.** Each pull request body carries
`Closes #<N>`, so GitHub closes the issue when it merges. Closing it here would leave it
closed even if the pull request is rejected. The issue is labeled `In review` until then.

Exit 1 means that issue was not carried; its labels are already moved to `Failed`
and **its resources are kept on purpose**. Carry on with the next issue — one issue failing
says nothing about the others.

When `integration` is `pr` and an issue's pass 3 exited 0, apply its `cleanup` mode, with `SD` set to the `status_dir` pass 1 printed for that issue. It works as the same call in Step 4 does:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the status_dir pass 1 printed for this issue}"
node "$PLUGIN/bin/orca-cleanup.ts" auto --status-dir "$SD"
```

### I4. Between batches

Report what happened per issue, then claim the next batch. Stop when the batch limit is
reached, when `fetch` finds nothing, or on exit 3 or 4. **Release the lock at the end:**

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-issue-loop.ts" release
```

Then go to Step 5 for every `status_dir` the run produced that still exists (pass 3's `auto` removes the ones it cleans up), calling `orca-cleanup.ts plan` once per Run with every remaining `status_dir` that printed that `run_id` — `plan` refuses a list that mixes Runs. Cleanup is the same as for a hand-written dispatch: it decides, the user approves, and only what they approve is removed.

## Step 1: Write the request down

Dispatch at most four tasks at once. Four tasks is already four live agent sessions, and
Step 6 asks one question per task — `AskUserQuestion` takes at most four. If
the user wants more, show them the task count and the number of sessions it will start, and get
an explicit yes before going past four.

**Split, do not design.** Splitting the request into tasks is the parent's only decision about
its content. Do not invoke `superpowers:brainstorming` yourself, do not ask the user about the
requirements, and do not explore the code to shape a task — a worker started with `brainstorm`
does all of that with the user, in its own terminal or through you as `ask_via` says. When the split itself is unclear, ask only
how to split it.

The worker reads the request from a file. Copy it verbatim — summarising it is how the
user's actual instructions get lost. Do this once per task, giving each task its own slug
and its own request file.

```bash
SLUG=<lowercase, digits and hyphens, 1-30 chars>
REQ=$(mktemp)
# Use the coding environment's file-write tool to write the user's request verbatim to "$REQ".
# Do not use a shell heredoc: a request may contain REQUEST (or any delimiter) on its own line.
printf 'request_file=%s\n' "$REQ"
```

Give the file-write tool the printed `request_file` path. Shell variables do not cross tool
calls, so set `REQ` to that exact printed path before running Step 2.

**Then, once per dispatch, clean up what earlier dispatches left.** A task an earlier dispatch recorded with `cleanup=pr_merged` is cleaned up here once its pull request has merged; nothing else is touched:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-cleanup.ts" sweep
```

It reads each such pull request's state and head commit with `gh` and cleans up only a `MERGED` one, by the same rules as `auto` in Step 4 with one addition: a local branch at the pull request's head commit counts as saved even when its branch is gone from origin. An open or closed pull request, one `gh` cannot read (`could not read <url>; left as is`), a local branch that is neither on origin nor at that head commit, and anything Step 5's other checks would keep are left as they are. It never asks and exits 0 whatever it finds (2 only for a wrong call), so it cannot stop this dispatch. Tell the user in one line what it removed and what it left, then go on to Step 1b.

## Step 1b: Ask how each task starts

**`--light` and `--chat` answer this step in one word**, and so does a request that asks for "orca light" or "orca chat". Every task of
that dispatch is Simple and is merged directly with no pull request. With `--light` it ends after the one request; with `--chat` it
takes further requests. When both are given, `--chat` wins. Do not ask about the weight, the integration, `ask_via` or the
machine. Still run the `current-branch` block below. Then go to Step 2:

- On this machine use `WEIGHT=light`, `INTEGRATION=merge` and the configured `ask_via` as `ASK_VIA`, and add `--light-mode once` for `--light` or `--light-mode rounds` for `--chat`.
- Use another machine only when the request names it. Run the `machines` block below, refuse a machine that cannot take the
  work as it says there, and add the same `--light-mode` and `--integration merge` to the block for another machine
  (`--chat`: `--light-mode rounds --integration merge`).
- What the user says in the same request wins, for example a pull request instead of the merge.

Neither saves anything or changes a configured value. Without them, do the rest of this step.

**Ask how each task starts before Step 2.** When the request already asks to divide a task, use `divide` for it. Use configuration values as recommendations.

Before asking anything, find out which branch the finished work comes home to. It is the branch
this checkout is on, and **the parent never switches its checkout**:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-state.ts" current-branch
```

It prints `branch=<name>`. Tell the user the work comes home to `<name>`, and that to use a
different branch they should switch their checkout and start again. Exit 1 means the checkout is on
no branch (a detached HEAD): say so, ask the user to check out the branch the work should come
home to, and stop.

Then find out whether another machine can take tasks. This comes before the weights, because another
machine takes only some of them:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-state.ts" machines
```

On `remote=off`, ask nothing about machines and go on with the configured values below. On
`remote=broken reason=<text>`, tell the user the reason in one line and go on the same way. On
`remote=on` it also prints `repo=`, then `pushed=<yes|no> local=<sha> origin=<sha|none>`, then one line
per configured machine: `machine=<environment id> reachable=… repo=… workers=… free_memory_mb=… max_workers=… room=…
light=… configured=… speed=… name=<name>`. `max_workers` is how many workers the machine should run at once (the user can
set it in the Dispatch Panel), and `room` is how many more fit now. With no machine line, go on the same way. A `-` means the value could
not be read, not zero.

Do not offer a machine that cannot take the work. Give the reason in one line, and the way to fix it when there is one:

- `pushed=no` → no other machine can be used, because work there starts from the branch on origin. Show both SHAs
  and say that the branch has to be pushed first (pulled first when origin is ahead). `origin=none` means that origin has
  no such branch, or that origin could not be read. The parent does not push. After the user has pushed, run the block again.
- `reachable=no` → Orca cannot reach that machine now.
- `repo=missing` or `repo=unverified` → this repository has no checkout recorded there, or its origin could not be
  read. `--setup` or `make setup <name>` sets it up.
- `light=missing:<agents>` or `configured=missing:<agents>` → that machine lacks those agents, so do not offer it for
  tasks of that weight, and not at all when both are missing. After installing them there, save the machine again (S2b).
- `room=0` → the machine is full now. When the request names that machine, do not refuse: say how many workers it runs and its
  `max_workers`, and ask whether to start there anyway.

**When `pushed=yes` and at least one machine has `reachable=yes`, `repo=ready`, a `room` other than 0 (`-` is unknown, so it counts) and the agents for at least one of the two
weights, ask where the tasks run, in an `AskUserQuestion` call of its own.** Put a proposed allocation in one question, naming
the machine of every task, with the `workers`, `max_workers`, `room` and `free_memory_mb` of each machine. Do not propose more workers for a machine than its
`room`: a task starts one worker for each of its roles. Propose this machine for a task that the
request wants divided or talked through first, and say in the question that a task on another machine is Simple or As configured
only and comes home as a pull request, or merged directly when `remote_integration` is `merge`. Offer two answers, as proposed and every task on this machine, and
take changes through free text. Those values are only material for the proposal, and `workers` includes agents
others started there. The user decides, and nothing queues or moves a task afterwards.

A task that goes to another machine differs in three ways:

- Its weight is **Simple** or **As configured**: offer only these two. If a free-text answer asks for another weight or
  `--design-mode brainstorm` there, refuse it, say that other machines cannot run it, and ask that task again.
- It comes home as the configured `remote_integration` says (a pull request by default), and its workers ask nobody. When the user
  asks for the other way, add `--integration merge` or `--integration pr` to that task's Step 2 command. The integration and `ask_via` questions below
  apply only to the tasks on this machine: say so when you ask them, and leave them out when every task goes to another machine.
- When `speed` names a role the task starts (`light` for a Simple task), say that the Codex speed follows that machine's own Codex
  settings, not the configured `service_tier`.

Read the configured values first; they are the `design_mode`, `review_mode`, `phase_b`, `roles`, `light`, `integration` and `ask_via` fields of what this
prints:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-resolve.ts"
```

Then ask how each task should go: one single-select question per task, naming the task in the question. The integration and `ask_via` questions below go in the same `AskUserQuestion` call. It holds four questions, so the first call covers two tasks; ask about the others in further calls, up to four tasks in each. A task on another machine has only **Simple** and **As configured** as answers.

Show the **Simple** answer to the user as `Simple`, untranslated, and take "light" in any language as the same answer. Flags and configuration keep the value `light`.

| Answer | `WEIGHT` | Workers started | What happens |
|---|---|---|---|
| Simple | `light` | One, on the `roles.light` tuple | It records its approach and builds at once. Nobody reviews it |
| As configured | `configured` | The roles the configuration starts | Plan, review, build, review |
| Talk it through first | `discuss` | The same roles | The worker settles the open questions with the user first (`superpowers:brainstorming`), then goes on as configured |
| Plan only | `design-only` | `design`, and its reviewer when `review_mode=on` | It writes the plan and stops. The build can be started later (Step 3.5) |
| Divide and coordinate | `divide` | `design` as coordinator, plus `design_review` when `review_mode=on` | The coordinator proposes parts, gets the user's agreement, runs each part with the configured roles and merges their work into one branch |

Say which roles **As configured** starts and how many they are, from what the command above printed. Recommend what the user's own words point to. Without such words, recommend **Talk it through first** when the configured `design_mode` is `brainstorm`, and **As configured** otherwise.

A free-text answer can combine them. Keep the closest `WEIGHT` and add only the flag that differs to that task's Step 2 command: `--design-mode brainstorm` with `design-only` talks it through and stops at the plan; `--review-mode on` with `light` adds a reviewer. A flag given there wins over what the weight stands for.

**A Simple task can take further requests.** Under `light_mode=rounds` its worker reports each result and waits for the next request instead of ending. When the user's words ask for that (look at it, then ask for more), add `--light-mode rounds` to that task's Step 2 command; when they want a single request although `rounds` is configured, add `--light-mode once`. Say which one applies when you name the Simple answer. It cannot be combined with `--review-mode on`. It works on this machine and on another machine.

Use the request's words to judge its size. A task with several pieces of work that can be verified independently is large enough to offer **Divide and coordinate** in place of **Simple**. A question has at most four choices. Accept either choice through free text when it is absent from the list. If the request already asks to divide the task, use `divide` without asking that task's weight. Combine it with `--design-mode brainstorm` when the user wants to talk through the task first. The coordinator investigates the code and proposes the division for the user's agreement.

**The same call also asks how the finished work comes home**, the way
`cmux-team-dispatch-task` asks its Step 1e. Add one single-select question with two answers:
**Wait and merge** — every task is waited for and its branch merged into the branch you
dispatched from — and **PR per task** — each task's branch is pushed and a pull request is
opened instead. Mark the configured `integration` as the recommendation. It is asked every time,
like the question above: the configuration is the recommendation, never a reason to skip it.

The answer covers every task in the dispatch that runs on this machine. Keep it as `INTEGRATION`, `merge` or `pr`, and
pass it in Step 2 for each of them.

**The same call also asks where `brainstorm` tasks ask their questions.** Add one single-select
question with two answers: **In each worker's terminal** — the worker writes its questions,
and its request to review the written spec, into its own terminal and waits there, so you
answer each task in its terminal — and **Through the parent** — the worker asks through
`orchestration ask`, the wait exits 6, and the question is relayed here. Mark the configured
`ask_via` as the recommendation. Keep the answer as `ASK_VIA`, `terminal` or `parent`, and pass
it in Step 2 for every task on this machine. This also sets where workers ask about the review round limit and where the coordinator asks the user to agree to the division.

Pass each task's answer as its `WEIGHT` in Step 2.

**`--issue` has no Step 1b.** An unattended run has nobody to ask, so it takes `design_mode`
from the configuration and downgrades `brainstorm` to `plan`. It takes `integration` from the configuration as it is. It never splits an issue.

## Step 2: Start

Run this once per task. **The first call creates the Run and prints `run_id`; every later
call passes that same `run_id` back with `--run`, so all tasks share one Run and one parent
mailbox.** Call them one after another, not in parallel. A later call joins that Run even when
this terminal has started another Run in between, and it refuses before creating anything when
this terminal does not coordinate the Run it was given.

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${REQ:?set REQ to the exact request_file path printed in Step 1}"
: "${WEIGHT:?set WEIGHT to the Step 1b answer for this task: light, configured, discuss, design-only or divide}"
: "${INTEGRATION:?set INTEGRATION to the Step 1b answer: merge or pr}"
: "${ASK_VIA:?set ASK_VIA to the Step 1b answer: terminal or parent}"
# RUN is empty for the first task and the run_id it printed for every task after it.
node "$PLUGIN/bin/orca-start.ts" --request-file "$REQ" --slug "$SLUG" \
  --weight "$WEIGHT" --ask-via "$ASK_VIA" --integration "$INTEGRATION" \
  --objective "<one line naming the outcome>" --run "$RUN"
```

For a task that goes to another machine, run this block instead, in the same sequence and with the same `run_id`:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${REQ:?set REQ to the exact request_file path printed in Step 1}"
: "${MACHINE:?set MACHINE to the machine= value Step 1b printed for the machine of this task}"
: "${WEIGHT:?set WEIGHT to the Step 1b answer for this task: light or configured}"
# RUN is empty for the first task and the run_id it printed for every task after it.
node "$PLUGIN/bin/orca-start.ts" --request-file "$REQ" --slug "$SLUG" \
  --machine "$MACHINE" --weight "$WEIGHT" \
  --objective "<one line naming the outcome>" --run "$RUN"
```

Do not add `--ask-via`: it is fixed to `parent` there. Add `--integration` only when the user chose a way for this task that differs from
`remote_integration`; the `integration` setting has no effect there, and the start says so in one line when it differs. Its worktrees start from the branch on origin. The start checks the recorded machine,
the push and whether the machine can be reached again. When it refuses with `nothing was created`, tell the user the reason and ask again where that task runs.
If it moves to this machine, ask the integration and `ask_via` questions of Step 1b first when they were not asked.

Take `--objective` from the request's own words; it names the outcome, it is not a design to
work out first. Set `WEIGHT`, `ASK_VIA`, `INTEGRATION` and `RUN` in this call. Use the Step 1b answers and, after the first task, the `run_id` it printed. The chosen weight, integration and questions location are recorded in `workers.json`. `--resume` and `--phase exec` continue from those records.
Keep each printed `status_dir` and the single `run_id` for Step 3, Step 4 and Step 5.

Exit 1 means that task's worker did not start. If the message says resources are KEPT, the
Task already exists: do not delete anything, and run the inspection command it prints. Tasks
that already started are unaffected — wait for them in Step 3 as usual.

When the start failed after the task's reviewer started but before its `design` did, the
status dir already exists, so Step 2 refuses the same slug. Continue it instead with
`node "$PLUGIN/bin/orca-start.ts" --slug "$SLUG" --resume`. For records from 3.32.0 or earlier without a weight, pass the original `--design-mode` as before.
It uses the recorded request and Run, starts only the roles that have no dispatch yet, and refuses when `design` already has one.

A failed start on this machine can still leave a live worker. When the exit-1 message names a `dispatch=<id>`,
or says `worker-start did not report ready` — which records the dispatch id it did get without
printing it — that worker may still send its completion to the shared mailbox. Add that task's
status dir, `<repo root>/.dispatch/<slug>`, to Step 3's wait set anyway — but only once the id
actually reached `workers.json`, which both messages above satisfy; if the message instead says
the dispatch id could not be recorded, the id exists only on stderr, so write it into
`workers.json` by hand before adding that dir, or the whole wait fails at startup with `the
dispatch identity is incomplete` and every sibling task goes down with it. Leaving it out blocks
the whole batch: the wait cannot process a message for a dispatch it was never told about, and
every sibling task's result stays stuck behind it.

When the message says `worker-start did not report ready`, do not start that task again with
Step 2 or Step 3.5: both refuse, because the task already has that dispatch. Run
`orca-recover.ts` for that role as Step 3's recovery block shows. Once Orca reports that worker
`failed` or `stopped`, it releases the terminal the failed start still owns and starts a
replacement on the same Task and worktree. When Orca reports it `start_unknown` instead, it
prints the last lines of that worker's screen and changes nothing: the user chooses between
`--adopt` and `--restart`, as Step 3 describes.

When the message also says that codex stopped at its `Trust this folder?` screen
(`agent-trust-workspace`), trust the folder first — on that screen, or with the two lines it
prints for `~/.codex/config.toml` — and then recover. codex keeps that trust for the
repository's main checkout, so later worktrees of it start without asking.

When a start on another machine does not complete, follow its message instead of the three paragraphs above. There are two cases:

- It prints `continue with: <command>`: no dispatch came back, as when the machine went away during the start. Leave that
  task out of Step 3's wait, because the wait refuses a role without a dispatch: it exits 2 and says the same. When the machine can be reached again, run
  the printed command as it is. Add the task to the wait only when that start has completed. To give the task up instead,
  run the `orca-stop.ts` command the message prints for each role that is already running. A role that is already running
  still sends mail to this Run. Until you do one of the two, that mail stops the wait for the other tasks with exit 1, and
  the wait says both ways again; once the role is stopped, the wait passes its mail over.
- It says to stop the role: the dispatch came back but the worker did not get ready. Run the `orca-stop.ts` commands it
  prints, one for that role and one for every role of the task that is already running, then start the task again under
  another slug. `orca-recover.ts` does not replace a role there. The two lines for the codex trust belong in
  `~/.codex/config.toml` on that machine.

## Step 3: Wait

**Finishing takes two phases, and this wait drives the parent's half.** A worker does not
report itself done: it offers the work with a `merge_ready` carrying a nonce, and waits. This
wait checks that the work is actually there — a plan for a planning role, a `result.md` for a
building one, a `VERDICT:` line for a reviewer — and replies on the same dispatch with either
`completion-accepted:` or `completion-remediation:`. Only then does the worker report and
send `worker_done`.

**Reviewers are not exempt from the check.** If they were, the moment their findings became
official would be undefined, and findings could go missing with nobody noticing.

You do not run anything extra for this: the wait below does it while it waits.

Tell the user first: when a worker finishes, this skill retains its terminal before it
acknowledges the message. Nothing is released here. The terminal, the worktree and the
dispatch record all survive until Step 5 decides what may go and Step 6 asks the user, unless
the dispatch recorded `cleanup=pr_created` or `cleanup=pr_merged`: then `auto` in Step 4,
or a later dispatch's `sweep`, cleans up a task whose pull request is saved without asking
(see Configuration).
Retention is deliberate — a later stage sends review feedback back to the same session.

One call waits for every task at once: the tasks share one Run and one parent mailbox, so a
single drain settles all of them. Pass one `--status-dir` per task. Keep Plan only tasks in the wait set so that a build you start later is recognized.

```bash
# One --status-dir per task, in Step 2's order. Repeat the flag for every further task.
node "$PLUGIN/bin/orca-wait.ts" --status-dir "<task 1 status_dir printed by Step 2>" \
                               --status-dir "<task 2 status_dir printed by Step 2>"
```

**Run it in the background, not in the foreground.** It waits up to 24 hours (`--max-waits`
288 windows of five minutes), and your own shell call is cut off long before that. A wait
that is cut off does not lose anything — nothing is acknowledged until a batch is fully
processed — but while it is gone nobody is answering the workers, so start it again.

**Nothing restarts this wait for you, and nothing announces that it stopped.** It is
resident for up to 24 hours, so the host can stop it for reasons that have nothing to do with
this run — measured twice on 2026-09-11, when a worker's own test run filled the machine and
the harness stopped the wait to reclaim memory. Restarting it is always safe; a batch is
never acknowledged until it has been processed in full. To find out whether anyone is
waiting, read the stamp the wait leaves for every task it watches:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
node "$PLUGIN/bin/orca-state.ts" wait-stamp --status-dir "$SD"
```

It prints `age=<seconds>s window=<seconds>s`, or `no wait has ever stamped this task`.

An age above three windows means nobody is answering that task's workers: start the wait
again with the same `--status-dir` set. `orca-recover.ts` reports the same thing before it
decides anything, so a lost worker and a lost wait do not get mistaken for each other.

When a host keeps stopping it, the wait can be detached from whatever supervises it. **Decide
that deliberately**, because it trades one failure for another:

```bash
setsid nohup node "$PLUGIN/bin/orca-wait.ts" --status-dir "<task 1 status_dir>" \
  --on-stall report >> "$SD/wait.log" 2>&1 < /dev/null &
```

A detached wait survives, but **its exit codes reach nobody**. Exit 6 is the one that hurts:
a worker that asked a person a question stays blocked until someone reads `wait.log` and
answers it. Exit 10 ends it too, at every report of a task that takes further requests, so do not detach a wait that
includes one. Detach only if you will poll that log.
It passes `--on-stall report` because a stall would otherwise end it with exit 8, which nobody
sees, and after that no worker's completion is answered; with `report` the stall is only
written to `wait.log`.

**When `phase_b` is on, nothing has started `exec` yet, and only Step 3.5 starts it.** Go to
Step 3.5 **while this wait keeps running**, then come back to the exit table below. If every
worker this wait can see settles first, it returns 9 with an `unstarted_role` line for each
task whose `exec` was never started. While another task is still working, it does not return:
it logs `exec of <slug> has not been started` once and keeps waiting.

While it runs it does two things besides collecting outcomes. It answers each `merge_ready`
with an acceptance or a remediation, and it **types one line into that worker's terminal**.
That second part is not decoration: a message put in an Orca mailbox does not wake a worker
that has closed its turn, so a reply nobody reads stops that dispatch for good. For the same
reason the wait re-types that line every 30 minutes into any worker that is still holding an
unanswered completion. Workers that are still working are never typed into.

| Exit | Meaning | What you do |
|---|---|---|
| 0 | Every worker finished and reported success | Read each task's `$SD/roles/design/result.md`, tell the user, go to Step 4 for every task. Follow its Plan only paragraph for tasks named on a `planned_task` line |
| 5 | At least one worker reported failure | Read each `result.md`, tell the user which task failed and why, go to Step 4 only for the tasks that succeeded, and to Step 5 for all of them. **Do not merge a failed task** |
| 3 | Still running | Report progress, then call it again with the same `--status-dir` set |
| 6 | A worker asked a person through `orchestration ask` and is blocked on the answer — under `ask_via=parent`, or a worker that asked that way although it was not told to | Relay the question to the user verbatim with the `open <role>'s terminal with:` command the wait printed, run the `reply` command the wait printed with their answer, then run the same wait again. Nothing failed; the worker resumes on the reply |
| 8 | A task has made no progress for two hours, and none of its roles is waiting on a person — through Orca's own observation or its `awaiting-user.json` | Nothing was stopped. Follow the stalled-task steps below: show the user what each role's terminal shows, ask once, run what they chose, then run the same wait again |
| 9 | A stage ended: every worker that was started has settled, and each task on an `unstarted_role` line has no `exec` yet (`phase_b=on`) | Nothing failed and nothing is merged yet. Go to Step 3.5 for each task an `unstarted_role` line names, then run the same wait again with the same `--status-dir` set, including Plan only tasks. Follow Step 4 for any `planned_task` lines. The wait returns 0 or 5 once `exec` has settled. If Step 3.5 refuses because `exec` already has a dispatch, it was started meanwhile: run the wait again |
| 10 | A Simple task that takes further requests reported a result, one `round_ready` line each | Nothing finished and nothing failed. Follow "Tasks that take further requests" below for each line, and run the same wait again as soon as you have read the lines, so that the other tasks go on being answered |
| 4 | A worker stopped or failed, or an Orca call the wait depends on could not be verified | Inspect and tell the user; do not delete anything. The retention or the acknowledgement did not complete, so rerun the canonical wait; do not recover a batch by hand. If a worker was lost while its completion was still owed, see the recovery block below |
| 1 | A batch carries a message this version cannot handle, or its outcome contradicts what is recorded | It was not acknowledged. Do not acknowledge it by hand; inspect it as described below |

A worker under `ask_via=terminal` (a `brainstorm` design, a coordinator asking for agreement on the division, or a role whose review reached the round limit) asks in its own terminal, so its questions never
reach this wait. The wait logs `<role> of <slug> is waiting for an answer in its terminal
<handle>` once per question, followed by `open <role>'s terminal with: <command>` when that
terminal is recorded; when you report progress on exit 3, tell the user which terminals are
waiting for them and give them that command. Nothing is typed into a worker that is waiting for an answer: every line
typed into a worker goes through `orca-wake.ts`, which refuses while that worker's
`awaiting-user.json` is the newest thing its task's workers wrote, so a message sent meanwhile,
such as `review-skipped:`, waits in its mailbox until the worker reads it.

**Show the user where every worker runs.** Once Step 2 has started every task, and each time
you report progress on exit 3, 6 or 8, print one table of every role's terminal and show it to
the user as printed:

```bash
# One --status-dir per task, in Step 2's order. Repeat the flag for every further task.
node "$PLUGIN/bin/orca-state.ts" terminals --status-dir "<task 1 status_dir printed by Step 2>" \
                                          --status-dir "<task 2 status_dir printed by Step 2>"
```

Each row is one role of one task: the task's slug, its issue number in issue mode, the role, its
agent and model, its state (stopped, waiting for an answer in its terminal, or the status it last
reported), and the `terminal switch` command that brings that role's terminal to the front in
Orca, with `--environment` for a role on a paired server. For a task on another machine the role column also
names that machine; name it too when you report progress. A role whose terminal is not recorded
gets no command; the table does not guess a handle. Orca has no link that opens a terminal, so
this command is how the user jumps there. Run it only when the user asks you to switch: it
changes the terminal the user is looking at. The table only reads; it writes nothing and calls
nothing in Orca.

On exit 6 nothing has gone wrong. A worker used `orchestration ask`, which blocks it until a
person answers through this parent — so the answer is the only thing that moves it. Show the
user the question as printed, ask them, and run the printed
`orchestration reply --id <message id>` with their answer. Then run the same wait again: it
treats a question it has already relayed as handled, so the batch drains and that worker's
completion is processed. Do not acknowledge anything by hand, and do not treat the block as
a failure — the worker is alive and waiting.

On exit 8 nothing has been stopped either. The wait found a task where nothing a worker
writes — its status, result, completion record, spec, plan, review files, or the files and commits
in its worktree — has changed for `--stall-after-min` minutes (120 by default), while no role
was waiting on a person. **Workers never give up waiting by themselves**, so this is the only
place a stuck task is noticed, and **whether to stop anything is the user's decision, never
yours.**

For every `stalled_role` line the wait printed, read what that terminal shows now:

```bash
: "${TERM_HANDLE:?set TERM_HANDLE to the terminal= value of one stalled_role line}"
"$ORCA_BIN" terminal read --terminal "$TERM_HANDLE" --screen --json
```

For a role on another machine, add the `--environment` value of its row in the table above, because the handle belongs
to that machine's Orca. A line that ends in `reachable=no machine=<name>` may not be readable until that machine is back: say so.

An `unstarted_role` line names the role that carries the work but was never started. For
`exec` it means Step 3.5 was skipped for that task: do not ask about it, go to Step 3.5,
then run the same wait again so that `exec`'s completion is answered.

Show the user how long each task has been idle and the last lines of each role's screen, then
ask in one `AskUserQuestion` call: one `multiSelect` question per stalled task, whose options
are **Keep waiting** and one option per role on that task's `stalled_role` lines. One call
holds at most four questions; past four stalled tasks, ask the rest in a further call. A role
whose line says `reachable=no` is not an option, because stopping does nothing while its machine is away. A task whose roles
all say so gets two options, **Keep waiting** until the machine is back and **End the wait**. Ending the wait stops waiting for
every task, so recommend it only when nothing else is left to wait for. While
the user is being asked, the wait is not running, so no worker's completion is answered until
you start it again. For a task where only **Keep waiting** was chosen, restart its stall clock:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the status_dir= value of the stalled task line}"
node "$PLUGIN/bin/orca-stop.ts" --status-dir "$SD" --snooze
```

For every role the user chose to stop, run this once, with `ROLE` set to that role:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the status_dir= value of the stalled task line}"
: "${ROLE:?set ROLE to one role the user chose to stop}"
node "$PLUGIN/bin/orca-stop.ts" --status-dir "$SD" --role "$ROLE"
```

It records the stop first, so the wait settles that role as `outcome=stopped` instead of
reporting a lost worker, and `orca-recover.ts` leaves it alone. Then it has Orca end the worker:
`orchestration worker-release` when Orca already reports that worker settled, which archives its
output before closing, and `orchestration worker-stop` otherwise, which fences the dispatch and
closes only that worker's terminal. It never closes the terminal directly (`terminal close` is not used): a terminal closed by
hand stays recorded as `retained` with `retainedReason: user_takeover`, no release can clear it,
and it stops Step 5 for the whole Run. It restarts the stall clock too. Stopping a reviewer tells
the worker it reviews to carry on without review: that work is then unreviewed, and Step 4's gate
applies as usual. A reviewer that has already finished is still listed while the worker it
reviews is waiting, since one that could not deliver its verdict leaves that worker waiting;
stopping it tells that worker to carry on. Stopping `design` or `exec` tells its reviewer there is
nothing left to review, so the reviewer finishes, and it fails the task: do not bring it home, and
take it to Step 5. Exit 1 means the role's machine could not be reached, the stop could not be recorded, the worker's state could not be
read, or Orca did not confirm that the terminal closed; the message says which, and a role whose
stop was recorded stays stopped. Tell the user: Step 5 decides what happens to a terminal Orca
kept. Then run the same wait again.

**The exit code is the authority, not the text.** Before the aggregate line, the wait prints
one `task=... role=... dispatch=... status_dir=... outcome=...` line **per dispatched role**,
so a task under review contributes two lines; on a partial failure those lines carry both
outcomes at once. Use them to name which task failed, and never decide success by searching
the output for `outcome=`.

**A task's outcome is its `design` line.** A reviewer that failed means the work went
unreviewed, not that the work was lost, so it does not by itself make the task fail. Say so
when it happens rather than hiding it — its own line is right there.

On exit 1, **do not run `--ack` yourself**. Read the error first. Acknowledging a batch
declares that every message in it was processed, and this batch was not: it carries a
message type this version cannot handle, an outcome that contradicts what is already
recorded on disk, or a `worker_done` Orca rejected (`_orcaLifecycleRejection`) for a dispatch
that has no accepted `worker_done`. A rejection is passed over, not stopped on, when its dispatch
is already settled or superseded, or when the mailbox carries that dispatch's accepted
`worker_done`, in the same batch or a later one (the wait reads the later ones with `--peek`). An `escalation` Orca sends on its own when a worker ends its turn without `worker_done` ("Worker stopped [on an error] without reporting") is not one of these either: the dispatch is still open, so the wait logs one line, acknowledges it with its batch and keeps waiting; a worker that then stays quiet is reported by the stall check (exit 8). For a role on another machine that the user stopped, the line says that it was stopped. Nor is a `status` note a worker sends to the Run (for example, that the requester asked for more): the wait prints its subject and body, acknowledges it with its batch and keeps waiting, so relay it to the user when the wait returns. Nor is a message from a follow-up dispatch: Orca starts one, with a new worker in the same worktree, when a `status` reaches a dispatch that has already finished. The wait follows its `followUpOf` back to the role, records it under that role's `follow_ups` in `workers.json`, logs one line and passes over its messages; the role's own dispatch carries the outcome. The wait does not answer a `merge_ready` whose acceptance is already recorded (`completion.json` has the same nonce at `accepted` or `settled`), since that second reply is what starts such a follow-up. The wait reads only its own Run's mail (`check --run <run_id>`), so several Runs started from the same parent terminal do not take each other's batches; if Orca still returns another Run's batch, the wait keeps it as `foreign-batch-<run_id>.json` in the first status dir and stops with exit 1 — move that file to `pending-batch.json` in a status dir of that Run and run its wait. Mail from a task on another machine that is not in this wait is passed over with one line when the user stopped the role that sent it, or when that role has already settled. When the error instead says that the message comes from a role of a task of this Run that is not in this wait, do what that line says: run the wait again with that task's `--status-dir` as well, and when its start did not complete, finish that start first or give the task up with the printed `orca-stop.ts` command. The kept batch is then read again and handled. None of the others is repairable by hand, and rerunning the wait cannot help — it will
read the same batch again. Keep the terminal and worktree, do not acknowledge, and
**do not proceed to Step 4**. Inspect the recorded receipt and result with the user. If they show a successful worker outcome, the user may explicitly choose the
manual integration command below; it does not acknowledge the batch. Orca marks a batch read the
moment a check returns it, so the wait keeps the batch it stopped on in `pending-batch.json` of each
status dir and every later wait reads that file first; when the error names `held-messages.json` instead, the message is in
that file of the task on another machine, so use that task's status dir as `SD` below. Manual integration does not unblock that
queue. Start every later dispatch by opening another Orca terminal and invoking this skill
there. `orca-start.ts` has no parent-terminal flag: it reads `ORCA_TERMINAL_HANDLE` from the
Orca terminal that runs it, so it uses the new terminal's handle. Do not copy or set the blocked
handle. Inspect without moving the cursor and stop for user direction; do not discard a
message this version cannot handle:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
# Rerun the canonical wait only for exit 4; it retries the retention and the acknowledgement.
# For an unhandled or contradictory batch, do not rerun it, and never ack by hand.
node "$PLUGIN/bin/orca-state.ts" mailbox --status-dir "$SD"
```

It prints `pending_batch` (the batch the wait stopped on, from `$SD/pending-batch.json`; `--peek`
alone no longer shows it), `held_messages` (the mail held for a machine that is away, from `$SD/held-messages.json`) and `unread` (an `orchestration check --peek` against the parent terminal
recorded in `$SD/run.json`, which acknowledges nothing), and refuses when no parent terminal is recorded. If the check itself fails,
it exits 1 and prints the reason on stderr. After that inspection, show the user the recorded outcome
and result: read `$SD/received.json` and `$SD/roles/design/result.md`. If they explicitly
decide to integrate a successful result, they may run this safe merge command. It performs the normal receipt, status, result, branch, and clean-checkout
guards; it does not acknowledge the blocked batch:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
# Only after the user has inspected both files and chosen manual integration:
node "$PLUGIN/bin/orca-merge.ts" --status-dir "$SD"
```

A dispatch recorded as `pr` uses `orca-pr.ts` instead, as Step 4 shows; `orca-merge.ts`
refuses it.

Show the user the inspected message and why this version could not handle it — an unknown
message type, or an outcome that contradicts the recorded one. A transport/health failure is
exit 4, not an invitation to recover a batch manually.

### A task that is built in parts

A task started with `divide` is one task here, with one branch, one `status_dir` and one outcome. The coordinator proposes the division and gets the user's agreement. It starts the configured roles for each part, answers questions and merges the finished branches. **Do not start, wait for, answer or merge a part from here.** Use this command to show progress.

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
node "$PLUGIN/bin/orca-state.ts" parts --status-dir "$SD"
```

`state=planned` means the part has a finished plan and its implementation stage is ready to start. A task built in one piece returns 1 with `is not being built in parts`.

What else differs:

- The terminals table lists the workers of a part as `<slug>/<part>`.
- The role that coordinates the parts asks the user, in the way `ask_via` says, before it takes a part nobody reviewed,
  adopts or restarts a worker that recovery could not confirm, or goes on after a start that keeps failing or a message its
  wait cannot handle.
- The stall check covers the parts: the task counts as quiet only when it and all of its parts are. Exit 8 then also prints
  a `stalled task=<slug>/<part> status_dir=<path>` block for each part that is still open; to stop one role of a part, use
  that `status_dir` as `SD`. `--snooze` with the task's own `status_dir` covers its parts.
- When the task offers its work while a part is still open, or is neither merged nor recorded as not used, the wait sends
  it back and names those parts. Nothing is needed from you.
- Stopping the role that builds the task also stops its parts. Exit 1 names each part that Orca did not confirm as ended:
  run the same command again. If it says the same a second time, ask the user to look at the terminal it names and to close
  it if the worker still runs there. Until Orca confirms the stop, the part shows as `stopping`, counts as open, and Step 5
  keeps the task.
- `running_part` lines mean that the task has settled while those parts are still open. Ask the user, then run the command
  the wait prints before Step 5.
- `not_used_part` lines name each part whose work was left out on purpose, and why. Tell the user.
- The task removes the terminals and worktrees of the parts it merged. The rest stays, and Step 5 names it.

### Tasks that take further requests

A Simple task started with `light_mode=rounds` stays open after each request. The wait returns 10 and prints one line per report:
`round_ready task=<slug> round=<n> branch=<branch> head=<commit> integration=<merge|pr> status_dir=<path> result=<path>`.
Each report is announced once, whether or not the wait is started again, and a worker that is waiting for you is never counted as stalled.

1. Show the user the section `Round <n>` of the `result` file, with the branch and the commit.
2. On `integration=merge`, ask whether to take this result in now. If so, run `orca-merge.ts` as Step 4 says. It merges exactly the
   reported commit, can be run after every round, and changes nothing when that commit is already in. It says that the task is not
   finished. On `integration=pr`, the pull request is opened in Step 4, once the task has finished.
3. Ask what comes next. For another request, write the user's words to a file with your file-write tool and send it:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the status_dir of the round_ready line}"
: "${NEXT:?set NEXT to the path of the file with the next request}"
node "$PLUGIN/bin/orca-round.ts" next --status-dir "$SD" --request-file "$NEXT"
```

When the user wants nothing more, say so to the worker. It then offers its work and sends `worker_done` as usual, and the wait returns 0:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the status_dir of the round_ready line}"
node "$PLUGIN/bin/orca-round.ts" finish --status-dir "$SD"
```

Exit 0 means the message is in the worker's mailbox. On exit 1 it was not sent or could not be confirmed, and stderr says which: run
the same command again when it says so. It looks in the worker's mailbox first and never sends one request twice. It refuses while the
worker is still on a request, and when the worker has ended, was stopped or cannot be reached. Keep a wait running in both cases,
and go to Step 4 after the worker has finished, also when every round was already taken in: that last run records the task as merged.

There is no hurry: the worker waits with no time limit. Until it is told to finish, Step 5 offers nothing for this task. When its worker is lost,
`orca-recover.ts` starts a replacement that knows only the original request, and `next` and `finish` refuse until the replacement
reports. Tell it by Orca mail, as below, which rounds are done and what the current request is. On another machine,
stop the role and start a new task; what it had pushed is still on origin. After a stop, `orca-merge.ts` still takes in the last reported commit,
and records the task as merged when nothing was committed after it and Orca says that the worker has ended.

### Tasks on another machine

- **Its workers ask nobody.** When something is unclear they choose, and record the choice in `result.md`. A review
  there ends at round 5 without asking for more rounds, and the unresolved findings go into `result.md`. Their review
  requests and verdicts travel through this wait, so a review there stands still while no wait is running.
- **A machine that cannot be reached does not end the wait.** The wait logs `<name> is not reachable; the wait goes on and reads
  its workers again when it is back` once per disconnection. Tell the user. When Orca refuses to send there, mail that needs it is
  held in `held-messages.json` of its own task's status dir and handled first when the machine is back, also by a wait started
  later. Otherwise Orca queues what is sent. Messages of other tasks do not wait for that machine, so end the wait only when nothing else is left to wait for.
- **While the machine is disconnected in Orca, mail is late, not lost.** Orca accepts what the parent sends there and delivers it
  after the reconnection. The mail of the workers there arrives then too.
- **While its machine is away, stopping a role does nothing.** For a role that is not recorded as stopped yet, `orca-stop.ts`
  records and stops nothing, says so and exits 1; run it again when the machine is back. That includes a machine that is only
  disconnected in Orca. For a role whose completion is recorded,
  it says that the role has already settled.
- **A lost worker there is never nudged or replaced.** Stop the role with `orca-stop.ts` and start the task again under
  another slug. When the machine can be reached and the stop still exits 1, that machine did not confirm that the worker ended: say so.

### Recovering a lost worker

A worker that has offered its work, or written `error`, still owes a `worker_done`. **Orca
will not let the parent send that on its behalf**, so if the agent process is gone, nobody
can — the work is finished but the task never settles. A worker that ended before it offered
anything owes nothing, but its task cannot finish without a worker either. This decides what to
do about both, one role at a time:

```bash
: "${SD:?set SD to the exact status_dir printed in Step 2}"
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-recover.ts" --status-dir "$SD" --dry-run
```

Read what it says it would do, then run it again without `--dry-run` to act. Its choices are
narrow on purpose:

- **Alive** → it only nudges. Replacing a live worker would let two of them drive the same
  completion.
- **Proven `failed` or `stopped`** → it starts a replacement on the *same* task with
  `--retry-of`, raises the generation, and drops the old completion record so the new worker
  offers again with a fresh nonce.
- **Lost in the middle of its work** — the role has offered nothing and written no `error`, its
  `status.json` still says `starting` or `executing`, and Orca proves its worker `failed` or
  `stopped`: its agent ended without reporting (a usage limit, a crash, a closed terminal) → it
  starts a replacement on the same task the same way. While Orca reports that worker alive, or
  cannot say, nothing is owed and it does nothing. The replacement works in the same worktree
  and status dir, so whatever the lost worker left there is still in place. **It is not told
  about that work**: it gets the task's original instructions. When the lost worker left a plan
  or review files to continue from, tell the replacement with Orca mail to the new dispatch this
  prints (`orchestration send --to dispatch:<id>`): name the files, and the number of the next
  review round so that the earlier rounds are kept. Never type into its terminal.
- **A start that did not complete** — the role's latest attempt never became ready, and Step 2,
  Step 3.5 or this block marked it `start_incomplete` → once Orca proves it `failed` or
  `stopped`, it releases the terminal that start still owns with `orchestration worker-release`
  and starts a replacement the same way. `start_unknown` is the next item; any other state of
  that start is only reported, never replaced. This comes before anything about the completion
  the role owes, because the role's status and completion record belong to an earlier attempt.
  If Orca reports a terminal for this attempt, start/recover record it even without `ready`.
  Once the wait receives this attempt's `worker_done`, it clears `start_incomplete`.
- **A start that Orca reports as `start_unknown`** — Orca typed the task in but never saw the
  agent's turn begin, and it keeps saying so while the worker works. That proves neither that
  the worker runs nor that it died: measured 2026-09-24, one such codex worker was waiting for
  review requests while another had dropped back to a shell after updating itself. The wait does
  not stop on it: it says so once and keeps waiting, and a dead one is reported as a stall
  (exit 8). This block prints the last lines of that worker's screen and changes nothing. Show
  them to the user and ask. Working → run it again with `--role <role> --adopt`: it records the
  worker's terminal and clears `start_incomplete`, and the dispatch carries on. Not working →
  `--role <role> --restart`: it has Orca stop the worker with `orchestration worker-stop` first,
  which fences the dispatch, and replaces it once Orca reports it stopped. A wait that is
  running may then exit 4 on the stopped attempt; start it again.
- **Anything it cannot confirm, including `outcome_unknown`** → it does nothing and says so.
  Fencing comes first; guessing here is how two capabilities end up driving one lifecycle.
- **Orca already settled it** → nothing is sent; the local record is brought into line.
- **The dispatch belongs to another Run** than the one in `run.json` → it does nothing and names
  both Runs. Up to 3.10.16, Step 3.5 could start `exec` and `exec_review` in whichever Run this
  terminal had started last (measured 2026-11-10), and that worker's messages never reach this
  dispatch's wait. Inspect it with the user and decide whether to stop it. A replacement is always
  started with `--run <the recorded Run>`, and one that Orca still puts in another Run is not
  recorded: the message names the `worker-stop` call for it.
- **The role runs on another machine** → it does nothing, says so and exits 1.

A replaced dispatch is kept in that role's `superseded` list in `workers.json`, oldest first. A
replacement that Orca does not report ready is still recorded as the role's dispatch, so running
this again replaces the latest attempt, not the first. Before it starts a replacement, it moves
the replaced attempt's completion record aside, so a replacement that runs before or without
reporting ready offers its own work and waits for its own acceptance. An absent dispatch ID in the
startup response does not prove that Orca started nothing: the record stays parked. Step 5 checks
what Orca still holds for every replaced attempt, and the wait neither answers nor records a
message from one.
If recovery was interrupted after moving that record aside, or startup returned no dispatch ID,
it stops and shows the parked file and an Orca worker-list command. If that task has no new
dispatch and `completion.json` is absent, move the parked file back to `completion.json`, then
rerun recover. If the task has a new dispatch, leave the parked file aside: record the new ID in
`roles.<role>.dispatch`, set `start_incomplete: true` and `retained: false`, increment `generation`,
append the old ID to `superseded`, record its agent terminal from Orca, and put only that known
handle in `worktree_terminals`. Then remove the parked file, rerun recover, and restart the wait.

Run it when Step 3 reports exit 4, when a task sits unfinished with no worker left, when Step 2
or Step 3.5 says a start did not complete, or when the wait says a worker is `start_unknown`.

### Taking over after the parent terminal was replaced

Every script here calls Orca as the parent terminal recorded in `run.json`. When your own session
was restarted or resumed and its Orca terminal handle changed, that record names a terminal that
no longer exists: the wait exits 4 and says that Orca refuses the recorded parent terminal, and
Step 3.5 says that the Run is not coordinated by this terminal. Take the dispatch over from the
terminal you are in:

```bash
: "${SD:?set SD to the exact status_dir printed in Step 2}"
: "${PLUGIN:?run the block at the top of this file first}"
# One --status-dir per task of this Run. Repeat the flag for every further task.
node "$PLUGIN/bin/orca-rebind.ts" --status-dir "$SD" --dry-run
```

Read what it says it would do, then run it again without `--dry-run` to act. It makes this
terminal the coordinator of the Run with `orchestration run-use` and records this terminal in
each `run.json`. **This is the only use of `run-use` for a dispatch you started; never run it by
hand.** It refuses, and changes nothing, when:

- **The recorded terminal is still open** → run the wait there, or close that terminal first.
  Taking a Run from a live terminal stops the wait that runs in it.
- **Orca cannot confirm that the terminal is closed** → it does not guess.
- **This terminal already coordinates another Run** → `run-use` keeps only the Run it names, so
  the other Run would lose its mailbox. Open another Orca terminal and run it there.
- **The status dir is a part of a split task** → the worker that coordinates the parts takes
  that Run over by itself.

A status dir of the same Run that was left out keeps the old terminal: run it again with that
status dir, and it only corrects the record.

Then start the wait again, as in Step 3. A batch that an earlier wait kept in
`pending-batch.json` was taken before the takeover, and Orca no longer accepts its
acknowledgement. The wait handles its messages as usual, says that it drops the batch, and
carries on. A worker that was lost while nobody waited makes the wait exit 4: recover it as above.

## Step 3.5: Start the exec phase when `phase_b` is on

Use the roles chosen at dispatch. Skip this step for Simple, Divide and coordinate, and tasks started with `phase_b=off`. Follow any `unstarted_role` lines in the wait. Start a Plan only task only when the user asks to build it.

`orca-start.ts` starts one stage per call. Step 2 ran `--phase design`; the builder is a
separate stage, because nobody can implement a plan that does not exist yet. **Nothing else
starts it** — not Step 2, not the wait, not the workers. Step 3's wait cannot finish a task
before its `exec` has run unless the task is Plan only. Once every worker it can see has settled, it returns 9 and names
the task on an `unstarted_role` line; while another task is still working, it logs that once
and keeps waiting.

**Leave Step 3's wait running. Do not stop it.** It reads `workers.json` again whenever a
message names a dispatch it does not know, so it picks `exec` and `exec_review` up by itself
once this step has recorded them. The batch that named them is never acknowledged before it
is understood, so nothing is lost while it reloads.

Stopping it to start a replacement is worse than doing nothing: Orca's waiter outlives the
process that held it, so the new one is refused for a while, and nobody answers any worker
during that gap.

Because the wait holds the mailbox, `design`'s own status file is what tells you it is done.
Look at it, once per task, and check again in a minute if it is not settled yet:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
node "$PLUGIN/bin/orca-state.ts" design-status --status-dir "$SD"
```

It prints one word:

- `stopped` → the user stopped `design` (`$SD/roles/design/stopped.json` exists): **do not start
  it**, whatever its status file says. Go to Step 5; the wait settles this task as failed.
- `done` → start the stage, below.
- `design-only` → start the stage below when the user asks to build it. Until then, show the plan as described in Step 4.
- `error` → **do not start it.** There is no plan worth building. Go to Step 5, and tell the
  user what `$SD/roles/design/result.md` says.
- anything else → `design` is still working. Look again later.

For each task, verify that this checkout is on the branch where its work will come home. The parent never switches its checkout. If it is on a different branch, ask the user to switch before starting the build. The build starts from the current HEAD. Tell the user if the branch has moved since the plan.

Run the following once per task whose design status is `done`, or whose status is `design-only` and the user has asked to build it.

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SLUG:?set SLUG to the slug of that task}"
node "$PLUGIN/bin/orca-start.ts" --phase exec --slug "$SLUG"
```

It continues that task's existing Run and status dir, so it takes no `--request-file`, no
`--objective` and no `--run`. It starts `exec_review` before `exec` when `review_mode` is on,
for the same reason Step 2 starts a reviewer first: the builder may ask for a review the
moment it starts.

A task on another machine uses the same command, and the stage starts on the machine recorded for it, from the branch on
origin as it is then. When the branch of that name here has a commit that origin lacks, the command starts nothing and names
both commits: ask the user to push, then run it again. `--resume` checks the same, and both start nothing when the machine cannot be reached.

It creates both in the Run recorded in `run.json`, even when this terminal has since started
another Run, in this repository or another one: every `task-create` and `worker-start` names the
Run with `--run`. It refuses before creating anything when this terminal no longer coordinates
that Run, and it stops without starting or recording a worker when Orca still puts the task or
the dispatch in another Run; the message names both Runs. **Do not run `orchestration run-use`
to change which Run this terminal is bound to**: it unbinds every other Run the terminal
coordinates, and their waits stop receiving mail. `--resume` checks and names the Run the same way.

It refuses, without starting anything, when `design` is not `done`, when `plan.md` is missing
or empty, or when `exec` already has a dispatch. Those are guards, not failures to retry
around — read what the message names and fix that.
When that dispatch is a start that did not complete, the message says so and names the
`orca-recover.ts` call that replaces it. For a task on another machine it names the `orca-stop.ts` calls instead.

Then go back to Step 3's exit table. If the wait you already have is still running, it is
still the one driving this: it now answers `exec` too, and it does not return until `exec` has
settled. Its log says `a dispatch was added after this wait started` at the moment it picks
the new stage up. If it returned 9, run the same wait again now. If no wait is running, return to Step 3 with this task and the others still working in the Run.

When another task finishes during a start, the wait can return 9 and name the role that is still starting. A wait started while that role is only partly recorded can return 2. Once it starts, run the wait again. If the start stopped partway, fix its cause and run the block above again.

## Step 4: Bring the result home

Run this once per succeeded task, with `SD` set to that task's `status_dir`. On exit 0, tasks with no `planned_task` line qualify. On exit 5 only the tasks whose own line for the **role that carries the
work** ended in `outcome=succeeded` do — that role is named in `integration_role`. A
reviewer's worktree carries no work to bring home.

For Plan only tasks on a `planned_task` line, show the user the plan path, a summary and any unresolved findings. Leave merging and pull requests for work that has been built. Tell the user what they can do next:

1. Ask to have the build started from this terminal whenever they are ready. Use Step 3.5 when they ask.
2. Ask the design worker to revise the plan while its terminal is open.
3. Decide to leave the plan unused and clean it up in Step 5.

First read how this dispatch was asked to come home — Step 1b's answer, recorded when it
started:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
node "$PLUGIN/bin/orca-state.ts" integration --status-dir "$SD"
```

`merge` means the merge below. `pr` means the pull request block further down. `not recorded`
means an older version started the dispatch: use the configured `integration`. Each script
refuses the other's recorded value, so the two cannot be mixed up. Exit 1 means
`$SD/workers.json` cannot be read or records something other than `merge` or `pr`: do not bring that
task home; inspect it.

```bash
node "$PLUGIN/bin/orca-merge.ts" --status-dir "$SD"
```

It merges that role's branch into the branch you were on when the dispatch started. It
refuses unless the worker reported success, `result.md` is non-empty, your checkout is
still on that branch, and the checkout is clean. On a conflict it aborts the merge and
keeps everything, so nothing is lost — tell the user how to resolve it. **Once they have merged
the branch by hand, run the same command again.** It sees the branch already in your checkout and
records the task as merged without merging anything; until then Step 5 offers nothing for that
task, and its plan names this command when the branch is already in. Merge the tasks one
after another and report each result; a refusal for one task says nothing about the others.

**It also refuses work that asked for a review and never got a verdict.** When a reviewer was
started for the integrating role, at least one `review/<plan|code>-round-*-findings.md` must
carry a `VERDICT:` line **and that verdict must have reached the worker it was written for**,
which `sent.json` records. For `divide`, the last request from the current coordinator must be the review of the merged whole at the exact commit being handed off. A findings file on its own proves only that someone wrote it. Measured 2026-09-12: a reviewer's verdict was refused delivery and
dropped in two runs out of three, and the unreviewed work still reported `succeeded`. The
worker is never sent back for this — stopping at the review round limit is a path this skill allows on
purpose — so the check lives here, where a person decides. Report the refusal to the user
with what `result.md` says about the review, and take the work anyway only if they say so:

```bash
node "$PLUGIN/bin/orca-merge.ts" --status-dir "$SD" --allow-unreviewed
```

**When it is `pr`, use this instead of the merge above.** Do not do both: opening
a pull request and then merging puts the work in before anyone reviews it. First resolve the repository, and stop if this fails rather than guess it:

```bash
gh repo view --json nameWithOwner -q .nameWithOwner
```

Then open the pull request with the `owner/repo` it printed:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
: "${REPO:?set REPO to the owner/repo printed by gh repo view}"
node "$PLUGIN/bin/orca-pr.ts" --status-dir "$SD" --repo "$REPO"
```

**A task on another machine that records `merge` is merged from origin.** `orca-merge.ts` fetches its branch there, and merges only when `origin/<branch>` is
exactly the commit the worker reported. When the fetch fails or the commit differs, it merges nothing and says so. No pull request is opened, and the
merge is not pushed: tell the user that the branch they dispatched from is now ahead of origin, and that the next task on another machine needs it pushed.

For a task on another machine that records `pr`, `orca-pr.ts` fetches its branch from origin itself, pushes nothing for it, and
opens no pull request when the fetch fails. It never moves a branch of this checkout, even one with the same name; it reads only
`origin/<branch>`. A `--remote` other than `origin` is refused for such a task.

When a `divide` task requested review, merge and PR require a verdict for the merged whole at the branch's current commit. If it is missing, show the user `result.md` and the review findings. Add `--allow-unreviewed` to the selected integration command only when the user agrees.

**Resolve the repository once, here, and pass it in.** Measured on 2026-09-02: a worker left
to resolve its own remote in a three-remote repository pushed to a personal fork and opened
the pull request inside that fork, where the issue does not exist, so its `Closes` line did
nothing and the fork's pull request was accepted as proof of completion.

**When `orca-pr.ts` exits 0, apply the task's `cleanup` mode.** It does nothing unless the dispatch recorded `cleanup=pr_created`:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
node "$PLUGIN/bin/orca-cleanup.ts" auto --status-dir "$SD"
```

Under `pr_created` it plans the cleanup the way Step 5 does, with every remaining task of this Run (so the other tasks' workers are not mistaken for ones nobody recorded), and runs only what is offered for this task: its terminal release, then its worktree removal, then its record removal. It acts only when the pull request is recorded and the branch on origin matches the local one; otherwise it runs nothing and prints why. A terminal the user has operated keeps its worktree, and a task that keeps anything keeps its dispatch record. Exit 0 means it cleaned up or had nothing to do, exit 1 means an action failed and the output names it, and exit 2 is a wrong call. Report the printed lines per task. A task it removed has no `status_dir` any more, so leave it out of Step 5. For a task on another machine `auto` and `sweep` go by the evidence Step 5 describes, not by the fetched branch.

## Step 5: Give the user the exact cleanup commands

**This step removes nothing.** It decides what may go and prints the commands with real
values filled in. Never show a placeholder. Step 6 asks the user before any of them runs.

Nothing here releases a worker. `orca-cleanup.ts plan` asks Orca what it already holds, with
`orchestration worker-list --run <run_id> --json`, `terminal show` and `terminal list` — all
read-only — and classifies from those answers. The release that closes the worker's terminal
is one of the actions Step 6 asks about, so the worker's session is still there while the user
is deciding.

Run it once for the whole Run, with the exact `status_dir` of every task that still has one. `auto` (Step 4 and I3) removes the status dir of each task it cleans up, and passing a removed one stops the whole plan; when no task of this Run has one left, skip Step 5 and Step 6 and say that `auto` already cleaned everything up. Orca reports the whole Run, so a task left out looks like a retained worker nobody recorded and stops the cleanup of every task. Never substitute a made-up handle, dispatch, or worktree id: the plan reads them from the dispatch records.

For a Plan only task, Step 5 offers just terminals while the user decides whether to build it. If the user decides to leave it unused, run the printed `--not-used` command with the reason and repeat Step 5.

**A task that was built in parts keeps its record, and the worktree of the role that coordinated the parts, until the parts are out of the way**: each one merged or recorded as not used, none of its roles open, and its worktrees gone. If the coordinating role's worktree went first, work still in a part could not be merged any more. The plan names what is in the way and prints the command that plans those parts. They belong to another Run, so run that as a plan of its own, take its offers through Step 6, and then run this step again. A part recorded as not used is offered with the reason; its commits stay in its branch. A part that is neither merged nor recorded is not offered: show the user what is in it, and if they do not want it, run the `--not-used` command the plan prints. A worktree that a failed start left behind is named with its path: ask the user whether to remove or keep it, and do what the line says for that answer. When it is not known whether Orca made a worktree, the line says so: run the plan again after a few minutes, and if nothing has changed, ask the user whether to stop waiting for it.

```bash
: "${PLUGIN:?run the block at the top of this file first}"
# One --status-dir per task of this Run, in Step 2's order. Repeat the flag for every further task.
node "$PLUGIN/bin/orca-cleanup.ts" plan --status-dir "<task 1 status_dir printed by Step 2>" \
                                        --status-dir "<task 2 status_dir printed by Step 2>"
```

It runs the TypeScript file directly, which needs Node 22.18 or later. If `node` is missing or
older, the call fails before it reads anything: tell the user, and do not fall back to cleaning
up by hand.

**Read the exit code:**

- `0` — the plan is written. Its last line is `plan_file=<path>`; Step 6 passes that file on.
  For each task the output lists the commands it offers, what it keeps and why, and whether the
  task stopped. A plan that offers nothing is still exit 0.
- `1` — the whole Run stopped and no plan was written. stderr says why. Nothing may be closed or
  removed for any task; show the user the reason.
- `2` — the call itself was wrong. Fix the arguments.

A task that **stopped** offers nothing: its terminal, its worktree and its record all stay. Besides
[C1], a task stops when Orca's answer leaves out one of its workers or reports a state this
skill does not know, when a terminal that should still be there cannot be shown, or when a
role's record is incomplete. The output prints each reason.

Say these things to the user in plain language:

- [C1] `release_pending` and `release_unknown` mean Orca has not settled an earlier release,
  so the task stops and nothing may be closed or removed for it. There is nothing to acknowledge
  here: Step 3 already acknowledged the message that reported this worker. Show the reported
  state and the inspection command the plan prints for it,
  `$ORCA_BIN orchestration worker-show --dispatch <id> --json`, and leave the terminal, the
  worktree and the record where they are. `release_pending` can settle on its own, so running
  Step 5 again later may clear it; `release_unknown` needs the user to look.
- [C2] `retained`, `active`, `reclaimable` and `not_requested` mean the worker's terminal is
  still there, and only a terminal whose `handle` and `worktreeId` still match our recorded
  state is offered for release. `retained` is the ordinary state, because Step 3 retained this
  worker on purpose. `not_requested` simply means nobody has asked for a release yet, which is
  the normal state of a worker that failed on startup — measured 2026-09-11, and treating it as
  unreadable used to make Step 5 refuse to clean up after exactly the failures that most need
  cleaning up. If they do not match, someone else owns it now. `released` and
  `already_released` mean it is already gone, so there is nothing left to close for that task.
  The command offered is `orchestration worker-release --dispatch <id>`, not a raw terminal
  close: it archives the worker's output before closing, so `worker-read` still works
  afterwards, and it refuses to close a terminal whose identity it cannot prove or that someone
  has taken over. That refusal is a second gate under this one.
  A terminal Orca reports as `ownershipState: user_owned` is one the user has operated, and
  `worker-release` never closes it, whatever its `retainedReason` — including the ordinary
  `user_requested` that Step 3's retention sets. Its release is therefore not offered: the plan
  keeps it, saying that the user owns it and that removing its worktree closes it, and that
  worktree is still offered when [C3] holds. Tell the user that its output is not archived
  either, so anything worth keeping on that screen goes with the worktree.
- [C3] The removal command is offered only when the work is merged, **this dispatch
  created the worktree**, the checkout is clean and readable, the terminal identity
  matched, and every terminal still in that worktree is one we recorded. A reused
  worktree is never offered for removal: it was not ours to begin with. **If the
  terminals cannot be listed at all, that is not "none" — nothing is proven, so the
  command is not offered.** Under a released state, a terminal that can no longer be shown
  counts as matched, because Orca closing it is the proof. Step 6 runs the terminal action
  first, so a worktree may legitimately be offered while its terminal is still open. When a
  worker failed (Step 3 exit 5) its work is not merged, so no removal is offered for that task —
  that is the intended behaviour, not a gap.
  For a task on another machine the evidence is what that machine's Orca answers and what is on origin. The worktree is
  offered only when Orca there lists it on the recorded branch, its commit is on origin or is the head of the merged pull
  request, and every terminal in it is recorded. It counts as already gone only when neither its path nor its recorded id is
  listed. When that machine cannot be read, the task keeps everything. When such a task
  comes home as a pull request, its worktree is never offered here under `end`, and under `pr_created` and `pr_merged` `auto`
  and `sweep` remove it without asking when that evidence holds. When it was merged directly, its worktree is offered here only if the commit
  Orca lists for it is in the branch you dispatched from, and its record only after nothing else of the task is left. **Uncommitted changes, unpushed commits and what a person did on that machine are
  not visible from here.** Its terminal is released the same way; a worktree whose terminal the user owns can go only after that worker has ended.
- [C7] Before any removal, what Orca still holds for this Run must match what we recorded.
  `worker-retain` records a durable exception, so a session that died mid-dispatch leaves
  retained workers behind; one we did not record is someone else's, or our own from a previous
  run, and either way not ours to step on. A retained worker we cannot account for stops the
  whole Run's cleanup, not just its own task. A status dir from a **different** Run stops it
  too, because it would widen the known set and hide the very ghost this looks for.
  A dispatch that `orca-recover.ts` replaced is listed under its role's `superseded` and counts as
  recorded, and so is a follow-up dispatch the wait recorded under `follow_ups`. Its own state still matters: a replaced attempt whose release Orca has not settled, or
  that Orca no longer lists, stops that task as [C1] does, and while Orca still holds one, that
  task's dispatch record is kept, because the record is what tells a later Step 5 that it is ours.
  When Orca moved a role's terminal to a follow-up, that role's own dispatch no longer reports a
  terminal state. The plan then reads it from the one worker that Orca says took the terminal over
  from that dispatch: once that worker is released the role's terminal counts as closed, and while
  it still holds the terminal the task is stopped.
- [C4] `worktree rm` also tries to delete the branch. Orca keeps any branch whose changes
  it cannot prove are already merged, so a surviving branch is a signal, not a failure.
  Do not add `--force` unless the user has looked at the dirty files and accepted losing
  them. On another machine the command never carries `--force`, and a worktree Orca refuses to remove stays. A branch can remain in
  the checkout on that machine, and the removal names the one that carried the work: it is deleted there, since nothing here runs git on that machine.
  Nothing here deletes a branch on origin either. For a task that was merged directly, the output prints the command that does it by hand.
- [C5] The dispatch record under `.dispatch/<slug>` holds the only local copy of the request
  and the worker's result, so it is offered only once that task's work is merged, and only when
  the status dir really is a dispatch record directly inside `.dispatch`. Until then it holds
  the only copy of what was asked and what came back, and losing it loses the way to inspect or
  resume by hand.

## Step 6: Ask once, then run what the user approves

Step 5 decided. This step asks and executes. It derives no decision of its own: `run` executes
only an offer the plan holds, and nothing the plan does not hold. **This is where the worker's
terminal is released**, so closing the session is one of the actions the user approves, never a
side effect of deciding. The exception is the `cleanup` setting the user chose: under
`pr_created` or `pr_merged`, `auto` (Step 4 and I3) and `sweep` (Step 1 and I0) release the
terminal of a task whose pull request is saved, without asking.

[C6] The ask and the run:

- If the plan offers no cleanup command for any task, there is nothing to approve — [C1]'s
  inspection command is not one. Tell the user what is being kept and why, using the reasons
  Step 5 already printed, and stop. Do not ask.
- Ask one question per task, with the task's slug as the question header, and offer only the
  actions Step 5 printed for that task: its terminals, its worktrees, its dispatch record. A
  task for which Step 5 printed nothing — a stopped task included — is left out of the question
  entirely; say what is being kept for it and why.
- `AskUserQuestion` takes at most four questions. If the user approved more than four tasks
  in Step 1, ask a single question instead whose options are "every task's terminals",
  "every task's worktrees" and "every task's dispatch records", and offer an option only when
  Step 5 printed that action for at least one task.
- Never offer an action Step 5 declined to print.
- Selecting nothing is a valid answer. Do not call `run`; leave everything and say what remains.
- The dispatch record holds the ids of the terminal and the worktree. When it is offered
  next to them, say in that option what removing the record while keeping the others costs,
  so the choice is made knowingly.
- When Step 5 kept a task's terminal because the user owns it, say in the worktree option that
  covers that task that removing the worktree also closes that terminal.
- Pass each approved action to `run` as `--approve <slug>:<terminal|worktree|record>`, with the
  `plan_file` Step 5 printed. For the single-question form, pass the chosen action once for
  every task that offers it.

```bash
: "${PLUGIN:?run the block at the top of this file first}"
# One --approve per approved action; the plan file is the plan_file line Step 5 printed.
node "$PLUGIN/bin/orca-cleanup.ts" run --plan "<plan_file printed by Step 5>" \
                                       --approve "<slug>:<terminal|worktree|record>"
```

What `run` does, so you can report it truthfully:

- It runs the approved actions task by task in slug order, and within a task in this order:
  terminal, then worktree, then dispatch record. The terminal action is the
  `worker-release` Step 5 printed — that is what ends the worker's session. Orca does not
  let go of a worktree whose terminal is still open, and the record is the last thing to
  lose.
- It runs each one exactly as Step 5 printed it, from the plan file: it never retypes a handle
  or a worktree id, never adds `--force`, and never substitutes a selector. A plan whose
  argv or offered targets differ from the expected form and that task's recorded roles is
  refused as a whole. `run` also checks a record's path and merged state before removing it.
  An `--approve` the plan does not offer is a usage error (exit 2), and then nothing runs.
- It checks the receipt of each Orca command: it counted only when `.ok == true`. On anything
  else it reports what did not happen and holds back only the steps that depend on it: a role's
  worktree depends on that role's terminal, and the dispatch record depends on every step of its
  task. So a failure keeps the failed role's worktree and the task's record in place, while the
  other roles' terminals and worktrees still run — measured 2026-09-24, one `design` terminal
  that would not close used to leave three other terminals and four worktrees untouched. A
  failure never authorises a step that depends on it, and a failure in one task never authorises
  skipping ahead in another; the other tasks still run.
- **`.ok == true` is not enough for the terminal action.** Measured against a real runtime,
  `worker-release` answers `ok` while releasing nothing when Orca considers the terminal
  user-owned: the state still reads `releaseState: retained` with `ownershipState: user_owned`,
  and its `retainedReason` is `user_takeover` or the ordinary `user_requested` that Step 3's
  retention set — the latter measured on the `design` terminal in four Runs on 2026-09-23 and
  2026-09-24. `run` reads the state back from `orchestration worker-list` before it says the
  session was closed. A terminal Orca keeps because the user owns it, whatever its
  `retainedReason`, or keeps for `user_takeover`, is not a failure to stop on: that role's
  worktree step still proceeds, and removing the worktree closes the terminal. It is reported as
  kept, never as closed. Step 5 does not offer the release of a terminal it already sees as
  user-owned, so this applies to a terminal the user took over after Step 5. Any other answer is
  that role's failure, so its worktree and the task's record stay: a state that cannot be read
  back, a worker Orca no longer lists, a release still pending or unknown, or a terminal kept for
  any other reason.
- It removes a dispatch record only after checking again that it is a dispatch status directory
  directly inside `.dispatch`.
- It finishes by printing, per task, what was removed and what was kept. Exit 0 means every
  approved action ran; exit 1 means at least one failed, and the output names it and what it
  left undone; exit 2 is a usage error. Report that per task to the user.

## Known limitations

Unless a row names `--auto`, these rows describe ordinary dispatch and `--issue`.

State these when they apply. Do not work around them silently.

| Limitation | What the user does |
|---|---|
| Cleanup runs on its own only under `cleanup=pr_created` or `cleanup=pr_merged`, for a task whose pull request is recorded and whose branch on origin matches, or, under `pr_merged`, whose merged pull request's head commit is the local branch's commit | Otherwise answer the Step 6 question; only what you approve is removed, and anything you decline stays. Under `end`, Step 5 never offers the worktree or record of a pull request task, because its work is not merged |
| Recovery is never automatic; you decide when to run it | `orca-recover.ts` (Step 3) decides per role and acts only when you run it without `--dry-run`. Inspect with `$ORCA_BIN orchestration task-list --run <run_id> --json` and `$ORCA_BIN orchestration worker-show --dispatch <id> --json`, then clean up as in Step 5 and Step 6 |
| If a worker stops without reporting, waiting times out for the whole set | Same inspection; the state is on disk under `.dispatch/<slug>/`, one directory per task |
| Workers wait for a person during brainstorming, at review limits, and when the coordinator asks for agreement on the division | Under `ask_via=terminal`, answer in the worker's terminal. Under `ask_via=parent`, the wait exits 6 with the question and the `reply` command. Run the command with the answer to resume the worker. An ordinary `direct` or `plan` task with missing requirements records why it stopped in `result.md` |
| A worker that is sent back for remediation retries in the same session, and this skill does not cap those rounds | Watch the wait's output: each remediation is logged with its reason. A worker that cannot satisfy the check will keep being sent back until it fails or the wait times out |
| Review pauses every five rounds | When round 5 (then 10, 15, ...) comes back needs_work, the role being reviewed asks a person, where `ask_via` says, whether to add up to five more rounds. An `--issue` run has nobody to ask and stops at round 5. When the answer is no, or an `--issue` run stops, the role records the unresolved findings in `result.md` and keeps the best version it has. Read that section before integrating |
| The account each agent signs in as cannot be chosen | Orca's CLI has only `account add` and `account list`; nothing selects the active account. Switch it in the Orca app, and read the current one with `$ORCA_BIN account list --json` |
| Setup hooks do not run unless you ask for them | Set `setup` to `run`. A worktree whose setup failed never gets a worker, so a failure shows up as a refusal to start rather than as a confusing result |
| A pull request is opened, never merged or reviewed by this skill | Review and merge it yourself. The issue closes when the pull request merges, not when the run ends |
| A reviewer's verdict can be refused delivery, leaving the work unreviewed | Measured 2026-09-12 in two runs out of three: the reviewee stopped waiting and settled, so its dispatch no longer accepted the verdict and `orca-send.ts` reported it undelivered. The findings file stays on disk, which is why neither the wait nor Step 4 counts that file as a review — both read `sent.json` for the delivery. The wait says `accepted UNREVIEWED`, and Step 4 refuses to merge until you pass `--allow-unreviewed` |
| Nothing restarts the wait, and nothing announces that it stopped | It is resident for up to 24 hours, so the host may stop it — measured twice when a worker's own tests exhausted the machine's memory. Read `wait.json` (Step 3), or run `orca-recover.ts`, which says so before deciding anything. Restarting is always safe; detaching it with `setsid` keeps it alive but sends its exit codes nowhere |
| A new worktree is not cut from the parent checkout's current HEAD | Step 2 does not name a base, so Orca chooses one: measured 2026-09-12, a worktree created after an earlier task had been merged still started from the pre-merge base, and building there means working without changes that are already in. Step 2 fast-forwards a worktree **it created** to the parent's HEAD and says so, and refuses to start at all when the two histories are unrelated. A reused worktree is left alone, because moving it could undo work in progress. A part of a split task is different: it is cut from its task's branch by name. |
| A wait notices a new stage only once a message from it arrives | It reloads `workers.json` on the first message naming a dispatch it does not know, so Step 3.5 needs no restart. Until that first message the new roles are missing from its progress lines, which is not a sign that the stage failed to start |
| A worker may be unable to obtain its own review wait | Measured 2026-09-11: `exec` reported that its review wait could not start because Orca had an already-active actionable waiter for the Run, so it offered its work with no verdict. Workers are now told that this refusal means the mailbox is busy, not that review is unavailable, and to run the wait again. When it still ends up unreviewed the wait names it: `accepted UNREVIEWED` in its log, and `review=unreviewed` on that role's final line |
| `phase_b=on` needs its second stage started by hand | Step 3.5 starts it. Start a Plan only task when the user asks to build it. For the other tasks, once every started worker has settled, the wait returns 9 and names each task whose `exec` was never started on an `unstarted_role` line; while another task is still working, it logs that once and keeps waiting. |
| `phase_b=on` costs a second worker and a second worktree per task | Leave it off unless separating planning from building is worth that. The plan is kept at `.dispatch/<slug>/plan.md` either way it is written |
| An `--issue` run does not resume by itself after a crash | The next run's `reconcile` finds the claim, releases it when nothing is running, and stops the run when something might be |
| A slow issue holds up the rest of its batch | The wait is per batch. Use a smaller batch size when one issue is expected to be long |
| A terminal the user has operated is never released, and Orca keeps listing its worker as `retained` even after the terminal is gone, which makes [C7] stop a later dispatch on the same Run | Orca marks such a terminal `ownershipState: user_owned`, and `worker-release` then answers `ok` and closes nothing, whatever the `retainedReason`: measured with `user_takeover`, and on the `design` terminal of four Runs on 2026-09-23 and 2026-09-24 with the ordinary `user_requested` that Step 3's retention sets. Its output is not archived either. Step 5 does not offer that release and says why. Removing the worktree closes the terminal with it — `$ORCA_BIN worktree rm --worktree "id:<worktree id>"` succeeded where the release did not (measured 2026-09-11 and 2026-09-24) — so approve that in Step 6 for that task. Orca still lists the worker as `retained` afterwards, so start a fresh Run rather than reusing one whose dispatches are gone; [C7] is scoped to a Run, so a new Run is unaffected. In a Run with a Plan only task, `cleared-<run_id>.txt` remembers tasks cleaned up earlier so the rest can be cleaned up |
| A batch this version cannot handle stays unacknowledged and blocks its parent terminal's queue | Do not acknowledge it. Inspect `received.json` and `result.md`; guarded manual integration does not unblock that queue. Start later dispatches from another Orca terminal, whose `ORCA_TERMINAL_HANDLE` is used at launch |
| A dispatch Orca reports as `release_pending` or `release_unknown` is never cleaned up | [C1] stops that task. Leave its terminal, worktree and record alone and inspect it with `$ORCA_BIN orchestration worker-show --dispatch <id> --json`; `release_pending` may settle by itself, `release_unknown` needs a decision |
| Failure and edge receipt fixtures are partly simulated | The real E2E now proves the success path for one worker and for a reviewed pair, plus real `check` wait/ack, `worker-release` alternate-state, and terminal/worktree cleanup receipts. **Failure and rejection receipts are still simulated**; capture them before relying on the paths that consume them |
| A stalled task is only reported; nothing stops it unless you say so | Workers wait with no time limit. The wait exits 8 after two hours without progress, and Step 3 asks you whether to keep waiting or stop a role. An `--issue` run only records it in `stall.json` and keeps waiting |
| Orca can keep reporting a working worker as `start_unknown` | Measured 2026-09-24: Orca could not observe the start of a codex worker's turn and kept that state while the worker went on working. The wait keeps waiting on it and reports a dead one as a stall (exit 8). Nothing types into such a worker to wake it — a dead one may have left a bare shell — so it relies on its own waits. For a start that did not complete, `orca-recover.ts` shows its screen and you choose `--adopt` or `--restart` (Step 3) |
| A dispatch started by 3.10.16 or earlier with `--phase exec` or `--resume` may sit in another Run | Measured 2026-11-10: with two Runs started from the same terminal, `exec` and `exec_review` were created in the Run started last, so the recorded Run's wait never heard from them and the other Run's wait stopped on mail from a dispatch it did not know. `$ORCA_BIN orchestration worker-show --dispatch <id> --json` shows the Run as `result.dispatch.runId`. `orca-recover.ts` refuses such a role and names both Runs; decide with the user whether to stop it. Current versions name the Run on every start |
| codex asks once per repository whether to trust it, and until then a start fails with `agent-trust-workspace` | Trust the folder on that worker's screen, or add `[projects."<main checkout>"]` with `trust_level = "trusted"` to `~/.codex/config.toml`; Step 2 and `orca-recover.ts` print the exact lines. codex keeps the trust for the repository's main checkout, so later worktrees start without asking. Then replace the failed start with `orca-recover.ts` |
| `pr_merged` leaves a merged pull request's task in place when its local branch is neither on origin nor at the pull request's head commit | With the head branch gone from origin (GitHub's setting, or `gh pr merge --delete-branch`), this happens when commits were added to the local branch after the merge, when commits added on GitHub (Update branch, a suggested change) are missing from the local branch, or when `gh` reports no head commit. Look at the branch first, then remove its worktree with `$ORCA_BIN worktree rm --worktree "id:<worktree id>"` and its `.dispatch/<slug>` by hand |
| Under `pr_created` and `pr_merged`, a task that keeps anything keeps its dispatch record, and Step 5 does not offer those later | A terminal the user has operated keeps its worktree, because removing the worktree would close that terminal without asking; a worktree with uncommitted changes, or anything else Step 5 keeps, stays the same way. Step 5 never offers a pull request task's worktree or record, so once you have looked, remove the worktree with `$ORCA_BIN worktree rm --worktree "id:<worktree id>"` and the `.dispatch/<slug>` by hand. For a worktree on another machine, use the command with `--environment` in the row about that machine below |
| --auto orphan worktrees are not distinguished in Slack reports | Tick stdout names them; report.json hosts[].used includes their count, and the Slack report shows host names and reachability only, no counts |
| --auto cannot settle a worker whose worker_done was lost | --max-waits 1 restarts the grace tracking, so it passes its estimate and is asked about, then stops at three times the estimate without an answer; inspect its Run and archived files |
| --auto measures remote free disk at most once an hour | Between measurements the room uses the last value without subtracting worktrees started since; the host's lanes still cap it. A shell that asks a question when it starts (for example the oh-my-zsh update prompt) swallows the start of the measuring command, so measurement on that host fails until the prompt is gone |
| --auto supports at most two target repositories per Issue, run on one machine | Three or more targets go to Ready_Eng. When a merge fails partway, the Issue moves to In review with a partial-merge comment; merge the rest yourself |
| --auto mail roles can log `review=unreviewed` after a review, and remote roles are not replaced by `orca-recover.ts` | Mail has no `sent.json`; finalization reads returned verdicts and planning results instead. Inspect remote roles in Orca |
| --auto cannot reliably detect remote user takeover or uncommitted remote edits | Forced removal can discard those edits; do not rely on the local user-ownership guard for remote worktrees |
| --auto large envelopes on Linux servers are not yet verified | If the OS refuses an oversized argument, the worker is told to summarize below 120000 bytes and retry |
| Dividing a task starts more sessions | A coordinator and its optional reviewer use up to two sessions. Each part uses up to four configured roles, with up to four parts running at once. The coordinator shows the count when asking the user to agree to the division |
| Orca must allow workers to start workers | Parts need Nested worker depth (Orca, Settings > Orchestration) of at least 2. If the setting prevents a start, the coordinator asks the user to change it and waits |
| Orca types into the terminal of a split task | While a task has parts, Orca types a line such as `You have 2 orchestration messages. Run …` into the terminal of the role that coordinates them. That worker knows the line. If you answer a question there, check that the line did not end up in your text |
| Only `divide` starts a task in parts | Other weights, `--issue` and `--auto` run in one piece. Parts cannot divide further |
| Starting the build of a Plan only task requires the original terminal | From a different terminal, dispatch a new task with the plan path in its request and mark the original with `--not-used` |
| Another machine takes Simple and As configured tasks only | Run the other weights on this machine. Their work comes home as a pull request, or merged directly when that was chosen. A lost worker there is not recovered: stop the role and start the task again under another slug |
| Uncommitted changes, unpushed commits and what a person did on another machine are not visible from here | Under `pr_created` and `pr_merged` the worktree is removed without asking, so keep `cleanup` at `end` when someone works in it. Orca on that machine refused to remove a worktree with modified or untracked files, and the task was kept with the names of those files in the message (measured on 2026-12-23 with Orca 1.4.319). Under `end`, and for every worktree there that a cleanup kept, look at it on that machine, then remove it with `$ORCA_BIN worktree rm --environment <environment id> --worktree "path:<worktree path>"`. Remove the `.dispatch/<slug>` here by hand last, after the other tasks of the Run are cleaned up: Orca can go on listing the workers of that task, and the record is what tells Step 5 that they are ours |
| A task on another machine stays when its pull request got more commits, was squash-merged and had its branch deleted | Nothing on origin proves that worktree's commit saved. Look at it on that machine, remove the worktree and delete the branch there, then remove `.dispatch/<slug>` here by hand, last as in the row above |
| Taking in one round does not finish the task | `orca-merge.ts` records the round and says that the task is not finished. Tell the worker to finish with `orca-round.ts finish`, wait for it, then run `orca-merge.ts` once more; only then does Step 5 offer the worktree and record |
| A branch that was merged directly from another machine stays on origin | This skill never deletes a branch on origin. After the merge is pushed, delete it by hand with the command the cleanup prints |

## State on disk

One `.dispatch/<slug>/` per task: `request.md`, `run.json`, `workers.json`, `received.json`,
`integration-result.json`, `wait.json` (the stamp the wait leaves each round),
`sent.json` (one entry per message this task actually delivered), `stall.json` (when the
task was found stalled, and when the user chose to keep waiting), `human.json` (the last time
the wait saw a role waiting on a person), and
`roles/design/{status.json,result.md}`, plus `roles/<role>/stopped.json` for a role the user
stopped, `roles/<role>/awaiting-user.json` when that role last asked in its terminal, and `spec.md` / `plan.md` when a `brainstorm` design wrote them. Tasks of one Run carry
the same `run_id` in `run.json` and their own worktree in `workers.json`, whose `roles` map
holds one entry per role so a later stage can add more without moving anything. `workers.json` also records the `cleanup` mode the dispatch started with.

A task started with a weight records `weight`, `design_mode`, `review_mode` and `phase_b` in `workers.json`. `building.json` appears when a later build starts. `divide` records `split: "on"` and freezes the configured part roles and settings under `part_config`.

A task on another machine also records `origin: "manual"`, `machine` (the machine's name) and `machine_checkout` in `workers.json`, next to `environment` and `transport: "mail"`.

A Simple task that takes further requests records `light_mode: "rounds"` in `workers.json` and keeps `roles/design/round.json`: the number, commit and nonce of the last report, whether it was announced, and what was answered to it.

A task built in parts also has `division.md` (the proposed parts and shared interfaces), `division.json` (the approved slugs and concurrency limit), `parts.lock` (held while a start command runs), `split-guide.md` (the coordinator's instructions), `parts/<part>.md` (the request of each part), `parts.json` (the Run of its parts and the terminal that coordinates it), `parts-seen.json` (the messages its wait has processed) and one `.dispatch/<part>/` per part, with the same files as a task and `part_of` in its `workers.json`. In a part, `roles.<role>.creates` lists each worktree that was asked for: the comment that marks it, and Orca's answer (empty while it is not known whether Orca made it). Also in a part, `integration-result.json` may say `not_used` with the reason, and `stopped.json` has `confirmed_at` once Orca reported that the worker ended.

A role that `orca-recover.ts` replaced lists the dispatches it replaced under `superseded`, and a
role whose latest start did not become ready is marked `start_incomplete`. A follow-up dispatch Orca started for a finished role is listed under that role's `follow_ups`.

In a Run with a Plan only task, `cleared-<run_id>.txt` keeps the dispatch IDs of records already removed.

Step 5 writes `.dispatch/cleanup-<run_id>.json` next to them, and `auto` and `sweep` write the same file when they plan: Step 6's `run` executes only the offers in that plan. Everything
needed to resume or clean up by hand is here. `.dispatch/` is added to the repository's
`info/exclude`, so it never shows up in the user's `git status`.
