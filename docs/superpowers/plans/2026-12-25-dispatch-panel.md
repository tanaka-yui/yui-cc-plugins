# dispatch-panel Implementation Plan

**Goal:** リモートのマシンの空きと dispatch の設定を、Orca の右サイドバーの 1 画面で見て変えられるようにする。

**Architecture:** `orca-team-dispatch-task` に JSON で答える読み取り（`orca-state.ts capacity` / `settings`）と最大の保存（`orca-remote.ts limit`）を足す。`apps/dispatch-panel` の worker がそれを Orca 同梱の Node で呼び、components パネルが描く。

**Spec:** `docs/superpowers/specs/2026-12-25-dispatch-panel-design.md`

## Global Constraints

- `any` / `unknown` / `class` を使わない。Claude 向け指示文書は英語で、`guide-ja.md` を同じ commit で直す。
- テストは偽の orca で流し、本物の worker・端末・worktree を作らない。

## Tasks

1. **dispatch 側の計算と入口**（`lib/capacity.ts`、`lib/remote-config.ts`、`lib/remote-status.ts`、`bin/orca-state.ts`、`bin/orca-remote.ts`）→ 確認: 単体テスト、`test-state.sh`
2. **dispatch の手順**（SKILL.md、guide-ja.md、CLAUDE.md、版 3.39.0）→ 確認: `test-docs.sh`、`check:doc-lang`
3. **パネル**（`apps/dispatch-panel`）→ 確認: `orca plugin test` / `check` / `validate`、型、biome
4. **入口の文書**（ルートの CLAUDE.md、README.md、install.sh、lockfile）→ 確認: `pnpm check`
5. 書いていない subagent のレビュー → 指摘を直して PR

## Review Focus

- つながらないマシンが 1 台あっても、ほかのマシンの行は出る。
- dispatch のプラグインが無い・古いときに、更新のしかたを言う。
- 設定ファイルが壊れているときは、上書きせずに理由を出す。
- 保存に失敗したら、画面を成功したように見せない。
- 今の model が候補に無いときも、選び直すまで変えない。
