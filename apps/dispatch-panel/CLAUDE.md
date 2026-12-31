# dispatch-panel

この端末とリモートのマシンの空きと、`orca-team-dispatch-task` の設定を、Orca の右サイドバーの 1 画面で見て変える Orca プラグイン（`trusted-worker`）。Claude Code プラグインではない。

設計: `docs/superpowers/specs/2026-12-25-dispatch-panel-design.md`、ディスクは `docs/superpowers/specs/2026-12-30-dispatch-panel-disk-design.md`、この端末は `docs/superpowers/specs/2026-12-31-dispatch-panel-this-machine-design.md`

## Make

| ターゲット | 内容 |
|-----------|------|
| `make install` | Orca にインストール。インストール済みなら更新。承認が要るときは権限を表示し、`[y/N]` で確認してから `--approve` を付ける |
| `make dev` | `orca plugin dev watch .`。保存するたびにリロードされ、ログが流れる。Ctrl-C で外れる |
| `make test` | `orca plugin test .` |
| `make check` | `orca plugin types .` → `tsc --noEmit` → biome |
| `make validate` | マニフェストの検証 |

Make と `package.json` の script は `bin/orca` を通す（WSL では Windows の `orca.exe` を呼ぶ）。**動かせるのは macOS だけ**で、`make install` はほかでは止まる。

## 構成

- `src/worker.ts` … パネルの頼みごとを、`orca-team-dispatch-task` のコマンドに直す。
- `src/dispatch-cli.ts` … インストール済みの `orca-team-dispatch-task` を `~/.claude/plugins/installed_plugins.json` の user スコープから探し、Orca 同梱の Node（`Orca.app/Contents/MacOS/Orca` + `ELECTRON_RUN_AS_NODE=1`）で走らせる。Dock から起動した Orca の PATH に `node` があるとは限らないため。`process.execPath` は使わない。worker を動かすのが同梱の Bun（`orca-runtime`）のことがあり、スクリプトを渡すと `Unknown command` で落ちる。
- `src/state.ts` … 状態と読み直し。`src/panel.tsx` … 描画。
- `src/protocol.ts` … パネルと worker の約束。値の形は `orca-state.ts capacity` / `settings` と `orca-remote.ts repos` / `disk` の JSON と同じ。
- `src/panel.check.ts` … `orca plugin check` と `plugin shot --scenario` の場面。テストも同じ値を使う。

## 規則

- **計算と検証をここに持たない。**推奨の最大・あと何件・設定の値の検証は `orca-team-dispatch-task` が決める。JSON の欄を増やしたら、`dispatch-cli.ts` の `MIN_VERSION` を上げる。
- 失敗は例外ではなく `{ ok: false, message }` で返し、文をそのまま見せる。保存に失敗したときは画面の値を変えない。
- **割り当ては 1 リポジトリずつ頼み、足し終えてから外す。**確認は相手のマシンで端末を開くので 1 件に 1 分ほどかかりうる。途中で失敗しても、任せているリポジトリは減らない。その間も設定の保存は止めない（`assigning` と `saving` を分ける）。
- **割り当て・外す・オンにするは、worker の `inTurn` で 1 つずつ走らせる。**パネルは閉じると状態を失うが、worker の仕事は続く。画面のボタンを止めるだけでは、外したマシンを遅れた割り当てが書き戻す。
- `dispatch-cli.ts` の時間の上限（110 秒）は、確認の端末を待つ時間より長く、Orca の `plugin.request` の上限（120 秒）より短くする。途中で切ると、相手の端末が開いたまま残る。
- 表示名とコマンドの書き方を混ぜない。役の名前は `Simple`、コマンド（`/orca-team-dispatch-task --light` / `--chat`）は開いた欄に分けて出す。
- **ディスクは 1 時間に 1 回だけ測る。**測るたびに相手のマシンで端末が開くため。結果と時刻は worker が `orca.storage`（`storage:own`）に残し、間隔もそこで見る。パネルは測っている間に閉じると答えを受け取れず、Orca は使われない worker を止めるので、どちらの記憶だけでも足りない。更新ボタンだけは `force` で間隔を待たない。測れなかった結果も 1 時間使う。
- ディスクの結果は待たずに進める。待つと、更新ボタンとほかの行が最長 110 秒止まる。
- この端末（`LOCAL`）は `machines` に混ぜず `thisMachine` に持ち、一番上に出す。リモートの設定を変える操作は付けない。ディスクは端末を開かずに読めるので、間隔を空けない。
- 1 台ずつ並行に読む。遅い・つながらない 1 台が、ほかの行を待たせない。
- パネルは隠れると閉じ、開くと `setup` からやり直す（`whenHidden` の既定）。だから 5 分ごとのタイマーは表示中だけ動く。前の値は `persist: 'plugin'` で残し、開いた直後に出す。
- `plugin shot --scenario` は、Orca のウィンドウが隠れているか最小化されているときだけ動く。
