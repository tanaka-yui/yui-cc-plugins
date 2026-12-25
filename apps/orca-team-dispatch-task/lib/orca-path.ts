import { run, which } from './sys.ts'

// 移植元の理由（bin/orca-start.sh）:
// ★ WSL2 では Orca 本体が Windows 側に居るので、**CLI 境界で path 形式が変わる**（実測）。
//   送り: `path:` selector が Linux path のままだと repo_not_found になる
//   受け: receipt の path は UNC で返り、bash の -d も git -C も解釈できない
//   HOST_KIND だけを根拠にしない — wslpath の無い環境で変換すると path が空文字になる
const onWsl = (): boolean =>
  process.env.ORCA_ORCHESTRATION_COMPATIBILITY_HOST_KIND === 'wsl' && which('wslpath') !== null
export const toHost = (path: string): string | null => {
  if (!onWsl()) return path
  const result = run('wslpath', ['-w', path])
  return result.rc === 0 ? result.stdout.trimEnd() || null : null
}
export const toLocal = (path: string): string | null => {
  if (path.startsWith('/') || !onWsl()) return path
  const result = run('wslpath', ['-u', path])
  return result.rc === 0 ? result.stdout.trimEnd() || null : null
}
