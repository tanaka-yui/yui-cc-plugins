import { enableArgs } from '../automation.ts'
import { parseFlags } from '../cli.ts'
import { loadConfig } from '../config.ts'
import { openDb } from '../db.ts'
import { GH_ACCOUNT_LEASE_POLL_MS, GH_ACCOUNT_LEASE_WAIT_MS, GH_ACCOUNT_TEXT } from '../defaults.ts'
import { asArray, get } from '../json.ts'
import { readLease } from '../lease.ts'
import { runOrca } from '../orca.ts'
import { homePaths, intakeHome, pluginRoot } from '../paths.ts'
import { makeCommand, noConfigReason } from '../workspace.ts'

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

const EXIT_FAILED = 1

// gh のアカウントの切り替えを 1 回で済ませる。automation を止め、動いている poll の終わりを待ってから init で設定を
// 書き換え、最初に有効だったときだけ有効に戻す。init が断った（作成中の起票がある、など）ときは止めたままにする
// （切り替えないまま新しいアカウントで動かすと、作成中の起票が止まり続けるため）
export const run = async (argv: string[]): Promise<void> => {
  parseFlags('gh-account', { args: argv, options: {} })
  const home = intakeHome()
  const config = loadConfig(home)
  if (!config) {
    console.error(noConfigReason(home))
    process.exitCode = 2
    return
  }
  const id = config.orca.automationId
  let wasEnabled = false
  if (id) {
    const listed = runOrca(['automations', 'list'])
    const item = asArray(get(listed.json ?? undefined, 'result', 'automations'))?.find((a) => get(a, 'id') === id)
    if (!listed.ok || !item) {
      console.error(GH_ACCOUNT_TEXT.listFailed.replace('{error}', listed.stderr || id))
      process.exitCode = EXIT_FAILED
      return
    }
    wasEnabled = get(item, 'enabled') === true
    if (wasEnabled) {
      const stopped = runOrca(['automations', 'edit', id, '--disabled'])
      if (!stopped.ok) {
        console.error(GH_ACCOUNT_TEXT.stopFailed.replace('{error}', stopped.stderr))
        process.exitCode = EXIT_FAILED
        return
      }
      console.log(GH_ACCOUNT_TEXT.stopped)
    }
  }
  // 止める前に始まった poll は最後まで走るので、リースが空くまで待つ（init はリースが取れないと断る）
  const db = openDb(homePaths(home).db)
  const until = Date.now() + GH_ACCOUNT_LEASE_WAIT_MS
  let told = false
  for (;;) {
    const lease = readLease(db)
    if (!lease || Date.parse(lease.expiresAt) <= Date.now()) break
    if (Date.now() >= until) {
      db.close()
      console.error(GH_ACCOUNT_TEXT.busy.replace('{retry}', makeCommand(home, 'gh-account')))
      process.exitCode = EXIT_FAILED
      return
    }
    if (!told) console.log(GH_ACCOUNT_TEXT.waiting)
    told = true
    await new Promise((resolve) => setTimeout(resolve, GH_ACCOUNT_LEASE_POLL_MS))
  }
  db.close()
  const code =
    spawnSync(process.execPath, [join(pluginRoot(), 'bin', 'slack-issue-intake.ts'), 'init'], {
      stdio: ['ignore', 'inherit', 'inherit'],
    }).status ?? EXIT_FAILED
  if (code !== 0) {
    if (wasEnabled) console.error(GH_ACCOUNT_TEXT.keptStopped.replace('{retry}', makeCommand(home, 'gh-account')))
    process.exitCode = code
    return
  }
  if (id && wasEnabled) {
    const enabled = runOrca(enableArgs(id))
    if (!enabled.ok) {
      console.error(GH_ACCOUNT_TEXT.enableFailed.replace('{error}', enabled.stderr))
      process.exitCode = EXIT_FAILED
      return
    }
    console.log(GH_ACCOUNT_TEXT.enabled)
  }
  console.log(GH_ACCOUNT_TEXT.done.replace('{login}', loadConfig(home)?.github.login ?? ''))
}
