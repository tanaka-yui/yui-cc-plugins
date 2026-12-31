# yui-cc-plugins

Claude Code と Orca 向けのプラグイン集。

## インストール（プラグイン）

```bash
# マーケットプレイスを登録して個別インストール
/plugin marketplace add tanaka-yui/yui-cc-plugins
/plugin install dev-up@yui-cc-plugins
/plugin install e2e-test@yui-cc-plugins
/plugin install orca-team-dispatch-task@yui-cc-plugins
/plugin install token-meter@yui-cc-plugins
/plugin install codex-bridge@yui-cc-plugins
/plugin install dev-digest@yui-cc-plugins
/plugin install slack-issue-intake@yui-cc-plugins

# または一括インストール
bash install.sh
```

> **既にマーケットプレイスを登録済みの環境**で新しいプラグインが一覧に出ない場合は、カタログを更新する:
> ```bash
> claude plugin marketplace update yui-cc-plugins
> ```
> `/reload-plugins` はインストール済みプラグインの再読込のみで、マーケットプレイスのカタログは更新しない。

## インストール（Orca プラグイン）

`dispatch-panel` は Claude Code プラグインではなく Orca のプラグインなので、`orca` CLI で入れる（`bash install.sh` からも呼ばれる）:

```bash
make -C apps/dispatch-panel install
```

コードを動かすプラグインのため、初回と権限が増えたときに Orca が承認を求める。`install` は与える権限を表示し、`[y/N]` で確認してから `--approve` 付きで再実行する。

パネルは、Orca の右サイドバーの「Dispatch」か、次のコマンドで開く。上でこの端末とリモートのマシンの空き（メモリ・CPU・ディスク）を見て、最大割当数を変え、dispatch の振り先に割り当て・外せる。下で `orca-team-dispatch-task` のレビューの有無と、役ごとのエージェント・モデル・effort を変えられる。`orca-team-dispatch-task` 3.41.0 以上が要る。

```bash
orca plugin open local.dispatch-panel --panel dispatch
```

## 更新

```bash
git pull                                                          # 手元の checkout から入れている場合
claude plugin marketplace update yui-cc-plugins
claude plugin update orca-team-dispatch-task@yui-cc-plugins       # ほかのプラグインも名前を変えて同じ
make -C apps/dispatch-panel install                               # Orca プラグインの更新も同じコマンド
```

更新したら Claude Code を開き直すか、`/reload-plugins` を実行する。

---

## 一覧

### Plugins

| プラグイン | 概要 | 詳細 |
|-----------|------|------|
| dev-up | worktree 分離された dev stack ライフサイクル（compose + 直接コマンド） | [README](apps/dev-up/README.md) |
| e2e-test | agent-browser ベースの E2E テスト（dev-up と連携） | [README](apps/e2e-test/README.md) |
| orca-team-dispatch-task | Orca の worktree で並列タスクディスパッチ（レビュー役・計画/実装分離・PR・GitHub issue 対応） | [README](apps/orca-team-dispatch-task/README.md) |
| token-meter | hook 経由で圧縮プラグイン (rtk/caveman/headroom) の効きを観測・JSONL 集計 | [README](apps/token-meter/README.md) |
| codex-bridge | Claude の rules / CLAUDE.md を Codex 用 AGENTS.md にネスト生成（`/codex-bridge`） | [CLAUDE.md](apps/codex-bridge/CLAUDE.md) |
| dev-digest | 毎朝の開発速報（JVN / AWS / Google Cloud / X / dev.to / 監視リポジトリの Releases）を Slack に送り、履歴を SQLite に残す | [README](apps/dev-digest/README.md) |
| slack-issue-intake | Slack のフォーム投稿から GitHub Issue を起票（判断待ちだけ Claude を起動） | [README](apps/slack-issue-intake/README.md) |
| dispatch-panel（Orca プラグイン） | リモートのマシンの空きと dispatch の設定を、Orca の右サイドバーで見て変える | [CLAUDE.md](apps/dispatch-panel/CLAUDE.md) |
