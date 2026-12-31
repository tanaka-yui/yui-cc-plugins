import './protocol.ts'

import {
  Badge,
  Button,
  Callout,
  Card,
  Checkbox,
  Collapsible,
  Heading,
  IconButton,
  Input,
  KeyValue,
  type PanelContext,
  RelativeTime,
  Row,
  read,
  Select,
  Separator,
  Spinner,
  Stack,
  Switch,
  set,
  Text,
} from 'orca'

import { LOCAL } from './protocol.ts'
import {
  type Assignment,
  assigning,
  assignment,
  assignNotes,
  assignProblem,
  disks,
  draftOf,
  drafts,
  editRole,
  enabled,
  limitDraft,
  machines,
  machinesProblem,
  openAssignment,
  pickRepo,
  REFRESH_INTERVAL_MS,
  type Reading,
  readAt,
  readings,
  refresh,
  refreshing,
  removeMachine,
  removing,
  saveAssignment,
  saveLimit,
  saveRole,
  saveToggle,
  saving,
  settings,
  settingsProblem,
  thisMachine,
} from './state.ts'

import type { Capacity, DiskReading, Machine, RoleSetting, Settings } from './protocol.ts'

const CUSTOM_MODEL = '__custom__'
const ROLE_TITLES: Record<string, string> = {
  design: '設計',
  design_review: '設計レビュー',
  exec: '実装',
  exec_review: '実装レビュー',
  light: 'Simple',
}
// 名前とは別に、その組を使うコマンドを見せる
const ROLE_COMMANDS: Record<string, { label: string; value: string }[]> = {
  light: [
    { label: '1 回で終わる', value: '/orca-team-dispatch-task --light' },
    { label: '続けて頼む', value: '/orca-team-dispatch-task --chat' },
  ],
}

/** パネルは隠れると閉じ、開くとここからやり直す。だからタイマーは表示中だけ動く。 */
export function setup(ctx: PanelContext): void {
  const timer = setInterval(() => void refresh(), REFRESH_INTERVAL_MS)
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) })
  void refresh()
}

const gb = (mb: number | null): string => (mb === null ? '不明' : `${Math.round(mb / 1024)} GB`)

const ago = (at: number): string => {
  const minutes = Math.floor((Date.now() - at) / 60_000)
  if (minutes < 1) return 'たった今'
  return minutes < 60 ? `${minutes}分前` : `${Math.floor(minutes / 60)}時間前`
}
// 測るのはときどきなので、いつの値かを添える
const describeDisk = (disk: DiskReading | undefined): string => {
  if (!disk) return '測っています'
  const { at, answer } = disk
  const size = answer.ok ? `空き ${gb(answer.value.diskFreeMb)} / ${gb(answer.value.diskTotalMb)}` : '不明'
  return `${size}（${ago(at)}）`
}

function RoomBadge({ reading }: { reading: Reading | undefined }) {
  if (!reading) return <Spinner label="読み込み中" labelHidden />
  if (!reading.ok) return <Badge tone="danger">読めません</Badge>
  const { reachable, room } = reading.value
  if (!reachable) return <Badge>接続できません</Badge>
  if (room === null) return <Badge>空きは不明</Badge>
  return room === 0 ? <Badge tone="warning">空きなし</Badge> : <Badge tone="success">あと {room} 件</Badge>
}

// 推奨は全メモリとコア数からの計算（orca-team-dispatch-task の lib/capacity.ts）
const recommended = ({ limit, auto }: Capacity): string =>
  auto === null ? '' : limit === null ? '（推奨）' : `（推奨 ${auto}）`

function LimitEditor({ environment, capacity }: { environment: string; capacity: Capacity }) {
  const draft = read(limitDraft)
  if (draft?.environment !== environment)
    return (
      <Button
        size="xs"
        variant="outline"
        onPress={() => set(limitDraft, { environment, text: String(capacity.max ?? '') })}
      >
        最大を変更
      </Button>
    )
  const max = Number(draft.text)
  const valid = /^\d+$/.test(draft.text) && max >= 1 && max <= 99
  return (
    <Stack gap="xs">
      <Input
        label={`最大（1〜99${capacity.auto === null ? '' : `・推奨 ${capacity.auto}`}）`}
        value={draft.text}
        invalid={!valid}
        onChange={(text) => set(limitDraft, { environment, text })}
      />
      <Row gap="xs" wrap>
        <Button size="xs" disabled={!valid || read(saving)} onPress={() => saveLimit(environment, max)}>
          保存
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={capacity.limit === null || read(saving)}
          onPress={() => saveLimit(environment, null)}
        >
          推奨に戻す
        </Button>
        <Button size="xs" variant="ghost" onPress={() => set(limitDraft, null)}>
          やめる
        </Button>
      </Row>
    </Stack>
  )
}

function AssignmentEditor({ open, machine }: { open: Assignment; machine: Machine }) {
  const { choices, selected } = open
  const busy = read(assigning) !== null
  const cancel = (
    <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(assignment, null)}>
      やめる
    </Button>
  )
  if (choices === null)
    return (
      <Row gap="xs">
        <Spinner label="リポジトリを読み込み中" />
        {cancel}
      </Row>
    )
  if (choices.length === 0)
    return (
      <Stack gap="xs">
        <Text size="xs">
          このパソコンと {machine.name} の両方の Orca で見つかったリポジトリがありません。origin に SSH
          の別名を使っているものは出ないので、make setup で登録してください。
        </Text>
        {cancel}
      </Stack>
    )
  const others = (read(machines) ?? []).filter((row) => row.registered && row.environment !== machine.environment)
  const changed = choices.some(({ repo, assigned }) => assigned !== selected.includes(repo))
  return (
    <Stack gap="xs">
      <Text size="xs" muted>
        このマシンに任せるリポジトリ
      </Text>
      {choices.map(({ repo, checkout, ambiguous }) => (
        <Checkbox
          key={repo}
          label={repo}
          description={ambiguous ? checkout : undefined}
          checked={selected.includes(repo)}
          disabled={busy}
          onChange={(on) => pickRepo(repo, on)}
        />
      ))}
      {!read(enabled) && (
        <Callout tone="warning">
          リモートへの dispatch もオンになります。
          {others.length > 0 &&
            `登録済みの ${others.map(({ name }) => name).join('、')} にも割り当てられるようになります。`}
        </Callout>
      )}
      <Row gap="xs" wrap>
        <Button
          size="xs"
          disabled={busy || selected.length === 0 || (machine.dispatch && !changed)}
          onPress={() => void saveAssignment(open)}
        >
          {machine.dispatch ? '保存' : '割り当てる'}
        </Button>
        {cancel}
      </Row>
      <Text size="xs" muted>
        足すリポジトリを確かめるため、相手のマシンで端末を一時的に開きます（1 件あたり数秒〜1 分ほど）。
      </Text>
    </Stack>
  )
}

function RemoveConfirm({ environment }: { environment: string }) {
  const busy = read(assigning) !== null
  return (
    <Stack gap="xs">
      <Callout tone="warning">
        自動リモートから外しますか？ 選んだリポジトリと最大の設定も消えます。動作中のタスクは止まりません。
      </Callout>
      <Row gap="xs" wrap>
        <Button size="xs" tone="danger" disabled={busy} onPress={() => void removeMachine(environment)}>
          外す
        </Button>
        <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(removing, null)}>
          やめる
        </Button>
      </Row>
    </Stack>
  )
}

// つながらないマシンは確かめられないので割り当てられない。外すのは設定を消すだけなので、いつでもできる
function MachineActions({ machine, capacity }: { machine: Machine; capacity: Capacity | null }) {
  const { environment, registered, dispatch } = machine
  const open = read(assignment)
  if (open?.environment === environment) return <AssignmentEditor open={open} machine={machine} />
  if (read(removing) === environment) return <RemoveConfirm environment={environment} />
  const busy = read(assigning) !== null
  const assign = (
    <Button
      size="xs"
      variant={dispatch ? 'outline' : undefined}
      disabled={capacity === null || busy}
      onPress={() => void openAssignment(environment)}
    >
      {dispatch ? 'リポジトリを変更' : '自動リモートに割り当てる'}
    </Button>
  )
  if (!registered) return <Row>{assign}</Row>
  return (
    <Stack gap="xs">
      {capacity && <LimitEditor environment={environment} capacity={capacity} />}
      <Row gap="xs" wrap>
        {assign}
        <Button
          size="xs"
          variant="outline"
          tone="danger"
          disabled={busy}
          onPress={() => {
            set(assignment, null)
            set(removing, environment)
          }}
        >
          外す
        </Button>
      </Row>
    </Stack>
  )
}

function MachineCard({ machine }: { machine: Machine }) {
  const reading = read(readings)[machine.environment]
  const capacity = reading?.ok && reading.value.reachable ? reading.value : null
  const disk = read(disks)[machine.environment]
  const items = capacity
    ? [
        {
          label: '割当',
          value: `${capacity.workers ?? '不明'} / 最大 ${capacity.max ?? '不明'}${recommended(capacity)}`,
        },
        { label: 'メモリ', value: `空き ${gb(capacity.memoryFreeMb)} / ${gb(capacity.memoryTotalMb)}` },
        {
          label: 'CPU',
          value: `${capacity.cpus ?? '不明'} コア${capacity.load === null ? '' : `（負荷 ${capacity.load.toFixed(1)}）`}`,
        },
        { label: 'ディスク', value: describeDisk(disk) },
        ...(machine.registered
          ? [
              {
                label: '対象',
                value: `${machine.repos.join(', ') || 'リポジトリなし'}${machine.dispatch ? '' : '（オフ中）'}`,
              },
            ]
          : []),
      ]
    : []
  return (
    <Card>
      <Stack gap="xs">
        <Row justify="between" wrap>
          <Text weight="semibold">{machine.name}</Text>
          <RoomBadge reading={reading} />
        </Row>
        {items.length > 0 && <KeyValue label={machine.name} items={items} />}
        {capacity && disk && !disk.answer.ok && (
          <Text size="xs" tone="danger">
            {disk.answer.message}
          </Text>
        )}
        {reading && !reading.ok && (
          <Text size="xs" tone="danger">
            {reading.message}
          </Text>
        )}
        {machine.environment !== LOCAL && <MachineActions machine={machine} capacity={capacity} />}
      </Stack>
    </Card>
  )
}

function MachineGroup({ title, rows }: { title: string; rows: Machine[] }) {
  if (rows.length === 0) return null
  return (
    <Stack gap="sm">
      <Row gap="xs">
        <Heading level={3}>{title}</Heading>
        <Badge>{rows.length} 台</Badge>
      </Row>
      {rows.map((machine) => (
        <MachineCard key={machine.environment} machine={machine} />
      ))}
    </Stack>
  )
}

function Machines() {
  const rows = read(machines)
  const mine = read(thisMachine)
  const problem = read(machinesProblem)
  const at = read(readAt)
  const progress = read(assigning)
  const failure = read(assignProblem)
  const notes = read(assignNotes)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading level={2}>空き</Heading>
        <Row gap="xs">
          {at !== null && (
            <Text size="xs" muted>
              <RelativeTime at={at} /> に更新
            </Text>
          )}
          <IconButton icon="refresh" label="更新" disabled={read(refreshing)} onPress={() => void refresh(true)} />
        </Row>
      </Row>
      {problem !== null && (
        <Callout tone="danger" title="うまくいきませんでした">
          {problem}
        </Callout>
      )}
      {progress !== null && <Spinner label={progress} />}
      {failure !== null && (
        <Callout tone="danger" title="うまくいきませんでした">
          {failure}
        </Callout>
      )}
      {notes.length > 0 && <Callout tone="warning">{notes.join('\n')}</Callout>}
      {mine && (
        <Stack gap="sm">
          <Heading level={3}>この端末</Heading>
          <MachineCard machine={mine} />
        </Stack>
      )}
      {!read(enabled) && (
        <Callout tone="warning">リモートへの dispatch がオフなので、自動で割り当てるマシンはありません。</Callout>
      )}
      {rows === null && problem === null && <Spinner label="マシンを読み込み中" />}
      {rows?.length === 0 && <Text muted>つながっているリモートのマシンはありません。</Text>}
      <MachineGroup title="自動リモート割当可" rows={rows?.filter((row) => row.dispatch) ?? []} />
      <MachineGroup title="そのほか" rows={rows?.filter((row) => !row.dispatch) ?? []} />
      <Text size="xs" muted>
        表示中は 5 分ごとに更新します。最大は目安で、起動を止めるものではありません。ディスクは 1
        時間ごとに、相手のマシンで端末を一時的に開いて測ります（この端末は開かずに読みます）。
      </Text>
    </Stack>
  )
}

const starts = (role: string, { reviewMode, phaseB }: Settings): boolean =>
  (role !== 'design_review' || reviewMode) &&
  (role !== 'exec' || phaseB) &&
  (role !== 'exec_review' || (reviewMode && phaseB))

const describe = (setting: RoleSetting, all: Settings): string => {
  const tuple = setting.agent
    ? [
        setting.agent,
        setting.model ?? 'model は既定',
        setting.effort ?? 'effort は既定',
        ...(setting.serviceTier ? [`速度 ${setting.serviceTier}`] : []),
      ].join(' / ')
    : '未設定'
  const origin = setting.stored || !setting.agent ? '' : '（既定）'
  return `${tuple}${origin}${starts(setting.role, all) ? '' : '・今の設定では起動しません'}`
}

const options = (values: string[], current: string) =>
  (current === '' || values.includes(current) ? values : [current, ...values]).map((value) => ({
    value,
    label: value,
  }))

function RoleEditor({ setting, all }: { setting: RoleSetting; all: Settings }) {
  const { agents, models, efforts } = all.choices
  const draft = draftOf(setting, read(drafts))
  const { agent, model, effort, custom } = draft
  const changed = agent !== setting.agent || model !== setting.model || effort !== setting.effort
  const commands = ROLE_COMMANDS[setting.role]
  const complete = [agent, model, effort].every((value) => value.trim() !== '')
  return (
    <Collapsible title={ROLE_TITLES[setting.role] ?? setting.role} description={describe(setting, all)}>
      <Stack gap="sm">
        {commands !== undefined && <KeyValue label="この設定を使うコマンド" items={commands} />}
        <Select
          label="エージェント"
          value={agent}
          placeholder="選んでください"
          options={options(agents, agent)}
          onChange={(next) =>
            // model と effort は agent ごとに違うので、一緒に選び直す
            editRole(setting, {
              agent: next,
              model: models[next]?.[0] ?? '',
              effort: efforts[next]?.[0] ?? '',
              custom: false,
            })
          }
        />
        <Select
          label="モデル"
          value={custom ? CUSTOM_MODEL : model}
          placeholder="選んでください"
          options={[...options(models[agent] ?? [], custom ? '' : model), { value: CUSTOM_MODEL, label: '手で入力' }]}
          onChange={(next) =>
            editRole(setting, next === CUSTOM_MODEL ? { custom: true } : { custom: false, model: next })
          }
        />
        {custom && <Input label="モデルの名前" value={model} onChange={(next) => editRole(setting, { model: next })} />}
        <Select
          label="effort"
          value={effort}
          placeholder="選んでください"
          options={options(efforts[agent] ?? [], effort)}
          onChange={(next) => editRole(setting, { effort: next })}
        />
        <Row gap="xs" wrap>
          <Button
            size="sm"
            disabled={!changed || !complete || read(saving)}
            onPress={() => saveRole(setting, { agent, model, effort })}
          >
            保存
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!setting.stored || read(saving)}
            onPress={() => saveRole(setting, null)}
          >
            既定に戻す
          </Button>
        </Row>
      </Stack>
    </Collapsible>
  )
}

function SettingsSection() {
  const all = read(settings)
  const problem = read(settingsProblem)
  return (
    <Stack gap="md">
      <Heading level={2}>設定</Heading>
      {problem !== null && (
        <Callout tone="danger" title="うまくいきませんでした">
          {problem}
        </Callout>
      )}
      {all === null && problem === null && <Spinner label="設定を読み込み中" />}
      {all !== null && (
        <Stack gap="sm">
          <Switch
            label="レビューする"
            checked={all.reviewMode}
            disabled={read(saving)}
            onChange={(on) => void saveToggle('review_mode', on)}
          />
          <Switch
            label="設計と実装を分ける"
            checked={all.phaseB}
            disabled={read(saving)}
            onChange={(on) => void saveToggle('phase_b', on)}
          />
          {all.roles.map((setting) => (
            <RoleEditor key={setting.role} setting={setting} all={all} />
          ))}
          <Text size="xs" muted>
            これから起動する worker に効きます（途中のタスクで、まだ起動していない役も含みます）。リポジトリに
            .dispatch/config.json があればそちらが優先され、--auto には効きません。
          </Text>
        </Stack>
      )}
    </Stack>
  )
}

export default function Panel() {
  return (
    <Stack gap="lg">
      <Machines />
      <Separator />
      <SettingsSection />
    </Stack>
  )
}
