// `orca plugin check` と `orca plugin shot --scenario` が描く場面。worker は呼ばず、答えをここで決める。
import { defineCheck } from 'orca/testing'

import type { Capacity, MachineList, RepoChoice, Settings } from './protocol.ts'

const list: MachineList = {
  enabled: true,
  local: 'my-mac',
  machines: [
    {
      environment: 'm5',
      name: 'macbook-dev-02',
      registered: true,
      dispatch: true,
      repos: ['acme/sample-app'],
    },
    {
      environment: 'mini',
      name: 'mac-mini-dev-01',
      registered: true,
      dispatch: true,
      repos: ['acme/sample-app'],
    },
    { environment: 'mac2', name: 'Mac 2', registered: false, dispatch: false, repos: [] },
    { environment: 'windows', name: 'Windows', registered: false, dispatch: false, repos: [] },
  ],
}
const away: Capacity = {
  reachable: false,
  workers: null,
  limit: null,
  memoryTotalMb: null,
  memoryFreeMb: null,
  cpus: null,
  load: null,
  auto: null,
  max: null,
  room: null,
}
const near: Capacity = {
  ...away,
  reachable: true,
  workers: 1,
  memoryTotalMb: 32768,
  memoryFreeMb: 23592,
  cpus: 10,
  load: 1.8,
  auto: 6,
  max: 6,
  room: 5,
}
const capacities: Record<string, Capacity> = {
  local: {
    ...near,
    workers: 9,
    memoryTotalMb: 131072,
    memoryFreeMb: 99328,
    cpus: 18,
    load: 6.4,
    auto: 18,
    max: 18,
    room: 9,
  },
  m5: near,
  mini: {
    ...near,
    limit: 4,
    memoryTotalMb: 49152,
    memoryFreeMb: 41779,
    cpus: 15,
    load: 2.7,
    auto: 10,
    max: 4,
    room: 3,
  },
  mac2: {
    ...near,
    workers: 0,
    memoryTotalMb: 65536,
    memoryFreeMb: 40960,
    cpus: 12,
    load: 0.9,
    auto: 12,
    max: 12,
    room: 10,
  },
}
const repos: RepoChoice[] = [
  { repo: 'acme/sample-app', checkout: '/w/sample-app', assigned: false, ambiguous: false },
  { repo: 'tanaka-yui/yui-cc-plugins', checkout: '/w/yui-cc-plugins', assigned: false, ambiguous: true },
]
const settings: Settings = {
  reviewMode: true,
  phaseB: true,
  roles: [
    { role: 'design', agent: 'claude', model: 'claude-opus-5-6[1m]', effort: 'max', serviceTier: null, stored: false },
    {
      role: 'design_review',
      agent: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'xhigh',
      serviceTier: null,
      stored: false,
    },
    { role: 'exec', agent: 'codex', model: 'gpt-6.2-sol', effort: 'high', serviceTier: 'fast', stored: false },
    {
      role: 'exec_review',
      agent: 'claude',
      model: 'claude-opus-5-6[1m]',
      effort: 'max',
      serviceTier: null,
      stored: false,
    },
    { role: 'light', agent: 'codex', model: 'gpt-6.2-sol', effort: 'high', serviceTier: 'fast', stored: true },
  ],
  choices: {
    agents: ['claude', 'codex'],
    models: { claude: ['claude-opus-5-6[1m]', 'sonnet'], codex: ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6-luna'] },
    efforts: {
      claude: ['xhigh', 'high', 'medium', 'low', 'max'],
      codex: ['xhigh', 'high', 'medium', 'low', 'minimal'],
    },
  },
}
const failed = { ok: false as const, message: 'orca-team-dispatch-task プラグインが入っていません' }

export default defineCheck({
  ready: {
    requests: {
      'machines.list': () => ({ ok: true, value: list }),
      'machines.read': ({ environment }) => ({ ok: true, value: capacities[environment] ?? away }),
      'machines.disk': ({ environment }) => ({
        at: Date.now() - 40 * 60_000,
        answer:
          environment === 'mini'
            ? { ok: false, message: 'mac-mini-dev-01 のディスクを読めません' }
            : { ok: true, value: { diskFreeMb: 215040, diskTotalMb: 1024000 } },
      }),
      'machines.repos': ({ environment }) => ({
        ok: true,
        value: repos.map((row, index) => ({ ...row, assigned: environment !== 'mac2' && index === 0 })),
      }),
      'settings.read': () => ({ ok: true, value: settings }),
    },
  },
  missing: { requests: { 'machines.list': () => failed, 'settings.read': () => failed } },
})
