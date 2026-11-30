import { parseFlags } from '../cli.ts'
import {
  ANSWER_MAX_CHARS,
  ANSWER_MAX_SOURCES,
  DECISIONS_FILE,
  DETAILS_MAX_CHARS,
  MAX_ANSWER_ROUNDS,
  MAX_QUESTIONS_PER_ROUND,
  MAX_TITLE_CHARS,
  QUESTION_MAX_CHARS,
  SLACK_TEXT_MAX,
  SPEC_MAX_ROUNDS,
  SPEC_MENTION_RESERVE_CHARS,
  SPEC_MESSAGE_MAX_CHARS,
  SPEC_SUMMARY_MAX_CHARS,
  SUMMARY_MAX_CHARS,
  UNRESOLVED_ITEM_MAX_CHARS,
  UNRESOLVED_MAX_ITEMS,
  WORK_FILE,
} from '../defaults.ts'
import { homePaths, intakeHome, pluginRoot } from '../paths.ts'
import { confirmPostText } from '../spec-decisions.ts'

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// confirm の投稿のうち、message と summary に使える文字数の目安。検査（lib/spec-decisions.ts）と同じ式で、
// 区切りと締めの行（空の message と summary の confirmPostText）とメンションの見込みを Slack の上限から引く。
// エスケープで増える分は手順書で説明する
const CONFIRM_MAX_CHARS = SLACK_TEXT_MAX - SPEC_MENTION_RESERVE_CHARS - confirmPostText('', '').length
export const run = (argv: string[]): void => {
  parseFlags('procedure', { args: argv, options: {} })
  const paths = homePaths(intakeHome())
  const values: Record<string, string | number> = {
    LAUNCHER: paths.launcher,
    RUN_DIR: paths.runDir,
    KNOWLEDGE_DIR: paths.knowledgeDir,
    WORK_FILE,
    DECISIONS_FILE,
    MAX_QUESTIONS: MAX_QUESTIONS_PER_ROUND,
    QUESTION_MAX_CHARS,
    SUMMARY_MAX_CHARS,
    DETAILS_MAX_CHARS,
    UNRESOLVED_MAX_ITEMS,
    UNRESOLVED_ITEM_MAX_CHARS,
    MAX_ANSWERS: MAX_ANSWER_ROUNDS,
    ANSWER_MAX_CHARS,
    ANSWER_MAX_SOURCES,
    MAX_TITLE_CHARS,
    SPEC_MAX_ROUNDS,
    SPEC_MESSAGE_MAX_CHARS,
    SPEC_SUMMARY_MAX_CHARS,
    SLACK_TEXT_MAX,
    SPEC_CONFIRM_MAX_CHARS: CONFIRM_MAX_CHARS,
  }
  const template = readFileSync(join(pluginRoot(), 'skills/slack-issue-intake/references/procedure.md'), 'utf8')
  console.log(template.replace(/{{([A-Z_]+)}}/g, (match, key: string) => String(values[key] ?? match)))
}
