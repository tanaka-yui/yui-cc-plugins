import { readJson } from './fs.ts'
import { asString, get } from './json.ts'
import { partState, splitOf, taskDivides } from './parts.ts'

import { existsSync } from 'node:fs'
import { join } from 'node:path'

export const WEIGHTS = ['light', 'configured', 'discuss', 'design-only'] as const
export type Weight = (typeof WEIGHTS)[number]
export const isWeight = (value: string): value is Weight => WEIGHTS.some((weight) => weight === value)
export const WEIGHT_PRESETS: {
  [key in Weight]: { review_mode?: 'off'; phase_b?: 'on' | 'off'; design_mode: 'plan' | 'brainstorm' }
} = {
  light: { review_mode: 'off', phase_b: 'off', design_mode: 'plan' },
  configured: { design_mode: 'plan' },
  discuss: { design_mode: 'brainstorm' },
  'design-only': { phase_b: 'on', design_mode: 'plan' },
}

export const weightOf = (statusDir: string): Weight | '' => {
  const weight = asString(get(readJson(join(statusDir, 'workers.json')), 'weight')) ?? ''
  return isWeight(weight) ? weight : ''
}
export const asksSplit = (weight: Weight | ''): boolean => weight !== '' && weight !== 'light'

export const BUILDING_FILE = 'building.json'
export const buildStarted = (statusDir: string): boolean => existsSync(join(statusDir, BUILDING_FILE))
export const plansOnly = (statusDir: string): boolean => {
  if (weightOf(statusDir) !== 'design-only' || buildStarted(statusDir)) return false
  const workers = readJson(join(statusDir, 'workers.json'))
  return ['exec', 'exec_review'].every((role) => !asString(get(workers, 'roles', role, 'dispatch')))
}

export const splitUnanswered = (statusDir: string): boolean =>
  asksSplit(weightOf(statusDir)) && taskDivides(statusDir) && splitOf(statusDir) === ''

export const settledPlan = (statusDir: string): boolean => {
  if (!plansOnly(statusDir)) return false
  const state = partState(statusDir)
  return state.state === 'not_started' && state.open.length === 0
}

export const droppedPlan = (statusDir: string): string =>
  settledPlan(statusDir) ? (asString(get(readJson(join(statusDir, 'integration-result.json')), 'not_used')) ?? '') : ''
