## 出力言語

ユーザーへ提示する質問、選択肢ラベル、表、進捗報告はすべて日本語で表示する。
この SKILL.md 本文は規約上の統一のため英語で書かれているだけであり、ユーザーへの
表示言語を変えるものではない。

# Orca Team Dispatch

各タスクを専用の Orca worktree と専用の worker で、1 つの共有 Run 上で実行し、
成果を親へ持ち帰る。

**親は設計しない。**親は依頼をタスクに分け、Step 1b で進め方などを尋ね、すぐ dispatch する。
brainstorming、計画、要件についての確認の質問、取りかかり方を決めるためのコード調査は、すべて
各 worker が自分の worktree で並列に行う。親は dispatch 前にそのどれも行わない。

```bash
PLUGIN="<PLUGIN_ROOT>"
ORCA_BIN="${ORCA_BIN:-${ORCA_CLI_COMMAND:-/Applications/Orca.app/Contents/Resources/bin/orca}}"
```

`<PLUGIN_ROOT>` はこのプラグインのインストール先。Bash ツールへこれを運ぶ環境変数は無いので、一度だけ
解決し、その実パスを書き込む。

- Claude Code: スキル起動時に表示される `Base directory for this skill` の 2 階層上。
- Codex: スキル一覧が示すこの SKILL.md の置き場所（ディレクトリ）の 2 階層上。
- その行が無い Claude Code: `jq -er '.plugins["orca-team-dispatch-task@yui-cc-plugins"][0].installPath' ~/.claude/plugins/installed_plugins.json`。

plugin cache の下から新しそうな版のディレクトリを選ばない（古い版が残っている）。開発用リポジトリの
checkout へフォールバックしない。どちらもインストール済みとは別の版を走らせる。上のどれでも解決できなければ、
止まってユーザーへ伝える。

Orca は自分の CLI 名を `ORCA_CLI_COMMAND` として export する。WSL2 ではそれが PATH 上の
`orca-ide` で、macOS では app bundle の中に居る。どちらの形も前提にせず、ユーザーへ見せる
コマンドも含めて常に `$ORCA_BIN` 経由で呼ぶ。

このスキルが走らせるスクリプトはすべて `node` が直接走らせる TypeScript で、Node 22.18 以上が要る。
`node` が無いか古ければ、どの呼び出しも何もしないうちに失敗する。ユーザーへ伝え、段を手作業で
代わりにやらない。

**まず引数で振り分ける。**`--auto` はAutoモードの節を実行し、Step 1bには進まない。`--setup` と `--reset` は設定するだけで dispatch を 1 件も起こさない
— 設定の節を実行して終わる。`--issue` は仕事をユーザーではなく GitHub から取る — Issue モードの節を
実行する。`--light` と `--chat` は、Step 1b の答えが先に決まっている dispatch である（Step 1b を参照）。それ以外は dispatch であり、その設定を読み、設定が無ければ S0 を一度だけ尋ねてから
Step 1 を始める。

## 設定

各ロールは Orca の agent で走り、model と reasoning effort を任意で指定できる。機械的な
入口は `--setup` と `--reset` の 2 つだけで、どちらも dispatch を 1 件も起こさない。

| ファイル | 役割 |
|---|---|
| `~/.claude/config/orca-team-dispatch-task/config.json` | グローバルの role tuple |
| `<repo>/.dispatch/config.json` | プロジェクトの role tuple。グローバルを覆う |

role tuple は `agent` / `model` / `effort` を持つ。Codex の `gpt-6.2-sol` では `service_tier` も持つ。override → project → global の順に
**フィールド単位で**解決する。runner のレジストリは無い。`--agent` が Orca の起動するものその
ものなので、**agent の id が runner である。**存在するのに読めない層は、不在として読まずに
**dispatch を止める。**

`remote`（Orca とペアリングした、dispatch がタスクを振れる遠くのマシン）はグローバル層だけに置く。プロジェクト層の
`remote` は読まない。設定は S2b で行う。`--issue` と `--auto` はこれらのマシンを使わない: `--auto` は自分の `hosts` を持つ。

`review_mode` は dispatch がどの役を起こすかを決める。同じ 3 層で解決する。

| `review_mode` | 起こす役 | 何が起きるか |
|---|---|---|
| `off`（既定） | `design` | 1 人の worker が作る。この設定が無かった頃の dispatch と同じである |
| `on` | `design` / `design_review` | reviewer が先に起きて待ち、`design` は作る前に計画をレビューさせる |
| `on` かつ `phase_b=on` | `exec_review` が増える | 実装も同じ形でレビューする。**作る役のレビュアーは、作る役が別に居るときだけ存在する** |

`phase_b` は計画と実装を分け、`integration` は成果の届け方を決める。どちらも同じ 3 層で
解決し、**どちらも既定はこれらが無かった頃の dispatch と同じ**である。

| 設定 | 既定 | もう一方の値 |
|---|---|---|
| `phase_b` | `off` — `design` が計画も実装もする | `on` — `design` は計画を書くだけで何も作らず、2 人目の worker `exec` が自分の worktree でそれを作る |
| `integration` | `merge` — dispatch した元のブランチへ取り込む | `pr` — ブランチを push して pull request を作る |
| `setup` | `skip` — repository の setup hook を走らせずに worktree を作る | `run` — 走らせる。**setup が失敗した worktree では worker を起こさない** |
| `design_mode` | `direct` — `design` は依頼を受けてそのまま取りかかる | `plan` — 最初の編集より前に手順を決めて記録する。`brainstorm` — `superpowers:brainstorming` skill から始め、`ask_via` に従い、自分の端末かあなた経由で人と依頼を詰め、合意した設計を `spec.md` に書き、`superpowers:writing-plans` で `plan.md` に計画する。`phase_b=off` ならそのあと `superpowers:subagent-driven-development` で実装する |
| `ask_via` | `terminal` — `brainstorm` の design は質問と、書いた spec のレビュー依頼を自分の端末で行い、そこで答えを待つ。分け方の承認を求める子（進行役）と、レビューが上限に達した役も同じ場所で尋ねる | `parent` — `orchestration ask` で尋ね、待機が終了コード 6 で抜けてあなたが質問を取り次ぐ。**既定が以前の挙動でない唯一の設定**: `terminal` はこれらの文書が一貫して書いてきた挙動である |
| `cleanup` | `end` — タスクの端末・worktree・記録は、Step 5 が提示して Step 6 で尋ねるまで残る。成果を pull request で届けたタスクは成果が merge されていないので、Step 5 はその worktree と記録を提示しない | `pr_created` — Step 4 でタスクの pull request を作った直後に、そのタスクを尋ねずに片付ける。`pr_merged` — 後の dispatch か `--issue` の実行の始めに、pull request が merge されたタスクを尋ねずに片付ける |
| `close_on_merge` | `off` — `--issue` の実行で成果を merge した issue に `Testing` を付け、開いたままにする。人が変更を動作確認してから `Done` にして閉じる。**これも前の挙動ではない**: 前は誰も確かめないうちに merge で `Done` にして閉じていた | `on` — `Testing` を付けて閉じる。`--auto` はこの設定を読まず、自分の `closeOnMerge` を読む |
| `light_mode` | `once` — Simple のタスクは依頼 1 つで終わる。worker は終えたら完了する | `rounds` — Simple のタスクの worker が依頼ごとに報告し、「これで終わり」と伝えられるまで、同じ worktree と会話のまま次の依頼を待つ（Step 3 の「続けて頼むタスク」）。ほかの進め方と `--issue`・`--auto` には効かない |
| `remote_integration` | `pr` — 遠くのマシンのタスクは pull request で届く | `merge` — そのタスクが push したブランチをこの checkout が fetch し、worker が報告したコミットと照合して、pull request なしで merge する。このマシンのタスクと `--issue`・`--auto` には効かない |

**`cleanup` が働くのは pull request で届けた成果だけ**で、Step 5 の条件のうち、PR が記録されて origin のブランチと手元のブランチが一致するタスクを merge 済みとみなす点だけを変えて判定する。`pr_merged` では、merge された pull request の head のコミット（`headRefOid`）が手元のブランチのコミットと同じタスクも merge 済みとみなすので、merge のときに head ブランチを消しても、そのタスクは残らない。`integration=merge` で始めた dispatch は設定にかかわらず `end` を記録し、`--auto` は `cleanup` を見ない（自分の pull request の直後に既に片付けている）。値は dispatch の開始時に `workers.json` に記録するので、あとで設定を変えても前の dispatch の片付け方は変わらず、この設定より前に記録された dispatch は `end` として扱う。未コミットの変更がある checkout、再利用した worktree、記録と一致しない端末など、Step 5 のほかの条件で残すものは残す。ユーザーが操作した端末はその worktree も残す（worktree を消すとその端末を尋ねずに閉じるため）。タスクの何かが残るときは、その dispatch 記録も残す。残したものは理由とともに 1 行ずつ表示する。

**`phase_b` が「どのブランチに成果が載るか」を決める** — off なら `design`、on なら `exec`。
merge も pull request も記録されたその 1 つの値を読むので、どちらのブランチを取るかで
食い違うことがない。

役が off の間もその tuple は設定できるので、`review_mode` を on にする前に reviewer を
用意できる。off の役の tuple は dispatch に見せない。

`roles.light` は Step 1b で「Simple」を選んだタスクの組である。`--light` と `--chat` もこの組を使う。`config-resolve.ts` は `light` として表示する。未設定なら `claude` / `claude-opus-5-6[1m]` / `high`。

どの層にも無い役のフィールドは、そのロールの組み込み既定を使う:

| ロール | `agent` | `model` | `effort` |
|---|---|---|---|
| `design` | `claude` | `claude-opus-5-6[1m]` | `max` |
| `design_review` | `codex` | `gpt-6.3-astra` | `xhigh` |
| `exec` | `codex` | `gpt-6.2-sol` | `high` |
| `exec_review` | `claude` | `claude-opus-5-6[1m]` | `max` |

Codex の `gpt-6.2-sol` では推論の強さと速度を別々に尋ねる。速度の候補は `fast`（既定）と `ultrafast`。
S4 の呼び出しに、実装役なら `--set roles.exec.service_tier=ultrafast` を加える。推論の強さは維持する。
別モデルに変えると解決結果から速度が外れる。Astra 6.3 は Ultrafast に対応していない。

Orca の `worker-start` には速度の指定が無い。手元の worker の起動中だけ、その worktree の
`.codex/config.toml` に `service_tier` を設定する。Codex は信頼済みの worktree でプロジェクト設定を読む。
起動中にファイルが変わっていなければ元に戻す。遠くの worker はそのマシンの設定で動く。
既に速度の指定がある、HEAD と内容が違う、安全に書き込めない場合は警告を出して設定を残す。
起動処理が強制終了した場合は、次にその worktree を使うとき、未コミットの変更を調べる前に設定を戻す。
前の起動プロセスの終了が確認でき、ファイルが一時設定と完全に一致する場合に限る。

**既定の `model` と `effort` は、そのロールが既定の agent で走るときだけ使う。**ある agent 向けの
model を別の agent へ渡さないためである。model を指定せずに別の agent へ切り替えたロールには
`--model` を渡さず、Orca 側の既定が使われる。Orca は `--effort` に `--model` を要求するので、
model の無い effort は警告して落とす。

### S0. 設定が無ければ一度だけ尋ねる

dispatch はこの設定を読む。だから **設定が 1 つも無い dispatch は Step 1 の前に一度だけ尋ねる。**
第三者キーしか持たない層のファイルは、未設定として扱う。

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-resolve.ts"
```

いま居るリポジトリの設定を解決し、JSON で表示する。exit 1 は存在するのに読めない層があること、
exit 2 は git リポジトリの中に居ないことを表す。どちらでも止まってユーザーへ伝える。`configured` が
`false` なら、3 つの答えを持つ質問を 1 問する: 今すぐ設定する（S1 へ）/ 組み込みの既定のまま
dispatch する / この 1 回だけ値を指定する。**断ることも正当な答えである** — 既定のまま dispatch し、
このセッションでは二度と尋ねない。この質問で dispatch を止めてはならず、`configured` が既に `true`
のときに尋ねてもならない。

### S1. 現状を表示する

両方の層、解決後の tuple、Orca が持っているアカウントを表示する。**何も書かない。**

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-resolve.ts"
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-edit.ts" --layer global --show
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-edit.ts" --layer project --show
```

JSON を 3 つ、この順に表示する: 解決後の設定（その `roles` が解決後の tuple）、グローバル層、
プロジェクト層。ファイルの無い層は `{}` と表示される。

agent がどのアカウントでサインインするかは role tuple の一部**ではなく**、この skill から
変更できない。Orca の CLI には `account add` と `account list` しか無く、アクティブな
アカウントを選ぶ口が無いので、全ロールが Orca アプリでそのランタイムに対してアクティブに
なっているアカウントを使う。どのアカウントを消費するかが分かるように表示し、切り替えは
Orca アプリ側で行う旨を伝える:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-state.ts" accounts
```

`claude` と `codex` のそれぞれについて、Orca が持つアカウントの id と、ランタイムごとのアクティブな
アカウントを表示する。

遠くのマシンも表示する:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-remote.ts" list
```

`enabled=<yes|no>`（dispatch が遠くのマシンを使ってよいか）を表示し、続けて Orca とペアリングしたマシンと
既に設定にあるマシンごとに `environment=<id> configured=<yes|no> name=<名前>` を 1 行ずつ表示する。exit 1 は
`remote` の設定か Orca の一覧を読めないことを表す。理由を見せ、S2b を飛ばして先へ進む。

### S2. 層を尋ね、次に tuple を尋ねる

書き込み先をグローバル層かプロジェクト層かで 1 問尋ねる。選ばれた層だけを書く。続けて
`review_mode` を尋ね、そのモードが**実際に起こす役**それぞれについて `agent` / `model` /
`effort` を尋ねる。**そのモードが起こさない役については尋ねない** — 誰も読まない tuple は、
利用者が正しさを確かめられない設定である。

agent の候補は `claude` と `codex` を出し、それ以外は自由入力で受ける。この一覧は便宜で
あって **allowlist ではない** — Orca が agent を増やしてもここを直さずに設定できる状態を
保つ。model と effort は選ばれた agent に合うものを出し、**常に「未設定のままにする」を
選べるようにする**（ロールの既定へ戻せる）。

### S2b. 遠くのマシンの設定を勧める

S1 の `list` がマシンを 1 台以上表示したら、遠くのマシンも設定するかを尋ねる。答えは、S2 で選んだ層に
かかわらずグローバル層の `remote` に、S4 の書き込みとは別に書く。ユーザーが名指ししたマシンごとに、まず
そこにあるこのリポジトリの checkout を探す:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-remote.ts" probe --environment "<environment id printed by list>"
```

何も書かず、何も登録せず、端末も開かない。`reachable=no` は、いま Orca がそのマシンにつながらないことを表す。
そう伝えて外す。つながれば、そのマシンの Orca に登録されたこのリポジトリの checkout ごとに
`checkout=<path> selector=id:<id>` を 1 行表示する。exit 1 は何を読めなかったかを言うので、ユーザーに伝えてそのマシンを外す。続けて 2 つ尋ねる。checkout（表示されたものを候補に出し、
そのマシンの絶対パスを自由入力でも受ける）と、孫タスクの上限（1〜4、推奨は 1。分けたタスクの孫をそのマシンで
同時にいくつ動かしてよいか）である。上限は今は記録するだけで、まだどのコマンドも使わないと伝える。

`save` の前に、そのマシンで最大 30 秒ほど端末を開くことと、そのマシンの Orca にまだ登録されていない checkout は
登録され、それを取り消すコマンドは無いことをユーザーに伝える。

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-remote.ts" save --environment "<environment id printed by list>" \
  --checkout "<absolute path on that machine>" --max-parts "<1-4>"
```

そのマシンの道具と origin を確かめ、このリポジトリ用にマシンを記録する。別のリポジトリを足すには、その
リポジトリで `--setup` を実行する。表示された行は、注意も含めてすべてユーザーに伝える。`verified=no` は、その
checkout の origin を読めなかったことを表し、Step 1b はこのリポジトリの振り先にそのマシンを出さない。exit 1 は
設定を何も変えずに理由を言うが、済んだ登録は残る。使える agent は `save` が記録するので、そのマシンに agent を
入れたらもう一度実行する。

**`save` だけでは有効にならない。**`enabled` が `no` の間は、有効にするかを尋ね、するなら実行する:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-remote.ts" enable
```

`disable` で無効に戻し、`remove --environment <id>` でマシン 1 台を設定から外す（`--repo <owner/name>` を付けると、そのリポジトリだけ）。Orca の右サイドバーの Dispatch Panel からも、マシンを割り当て・外せる。

### S3. 書く前に検証する

回答は pending tuple として保持する。空・前後の空白・制御文字と、`'`、`"`、`` ` ``、`$`、
`\`、`!` を拒否し、**無効だった次元だけ**を再度尋ねる。回答をトリムしてはならない —
入力された値と違う値が保存されるくらいなら拒否するほうがよい。`config-edit.ts` も再度検証し、
どこか 1 つでも無効なら何も書かない。

### S4. プレビューし、確認し、1 度だけ書く

選んだファイルの before と after を見せ、書き込みか中止かを選ばせる。書くときは **1 回だけ**
`config-edit.ts` を呼び、すべての `--set` をそこに載せる。こうすると結果全体が 1 度の
原子的な mv で入り、値が 1 つでも拒否されればファイルは元のままになる。プロジェクト層なら
`--layer` がファイルを決め、ディレクトリがまだ無ければその呼び出しが作る。プロジェクト層なら、以後
このリポジトリではグローバル層を覆うことを伝える。

```bash
: "${PLUGIN:?run the block at the top of this file first}"
# --layer global, or --layer project for the project layer, in both calls.
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-edit.ts" --layer global \
  --set roles.design.agent="$AGENT" --set roles.design.model="$MODEL" --set roles.design.effort="$EFFORT"
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-edit.ts" --layer global --show
```

未設定のままにする次元は `--set` ごと落とす。既に設定済みのものを消すには `--unset` を使う。

### R. `--reset`

層を尋ね、**この skill が所有するキーだけ**を消す。そのファイルの他のキーは保持し、存在しない
ファイルは作らない。

```bash
: "${PLUGIN:?run the block at the top of this file first}"
# --layer global, or --layer project for the project layer.
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-edit.ts" --layer global --unset roles
```

何が変わったかを報告し、S1 から続けるかを尋ねる。

### `design` の取りかかり方を選ぶ

`design_mode` が変えるのは **`design` の指示だけ**である。`exec` は計画に従う役であり、
reviewer は何も作らない。両方に取りかかり方を言うと、誰が決めるのかが曖昧になる。

人が見ている dispatch は Step 1b の `WEIGHT` が取りかかり方を決める。`direct` は設定を使う経路と `--issue` で選べる。

**`brainstorm` は人を要する。**worker の端末は実際に話しかけられる端末であり、それが
この mode を成立させている。同じ理由で、**`--issue` の実行は黙って `plan` へ落とし、
落としたことを言う** — 無人実行には答える人が居ないので、worker は 1 往復待ってから
どのみち自分で決めることになる。その実行は何も尋ねないので、Step 1b を持たない。

**その人がどこに居るかは `ask_via` が決める。**`terminal` では、worker は質問を自分の端末に書いてターンを
終える。答える人はその端末に打ち込み、あなたを経由するものは無い。そのようなターンを終える前に worker は
`awaiting-user.ts` を実行して `roles/design/awaiting-user.json` を残す。それがタスクの worker が最後に書いた
ものである間、待機はそのタスクを人待ちとして数え、停滞とはしない。`parent` では、worker は
`orchestration ask` で尋ね、待機が終了コード 6 で抜けてあなたが取り次ぐ。レビューの上限でレビューされる役が
尋ねる質問も、`direct` と `plan` を含めて同じ経路を通り、その役の `roles/<role>/awaiting-user.json` を残す。

`brainstorm` の worker は、誰も答えない間はいつまでも待つ（答えるか止めるかはユーザーが決める）。skill が
入っていなければ、自分流の代替を発明せず `result.md` にそう書く。

### 保存せずに 1 回だけ試す

Step 2 は `--agent` / `--model` / `--effort` / `--service-tier` / `--design-mode` / `--cleanup` を受け取る。これらはその 1 コールに
限り両方の層より強く、**何も書かない**ので、保存する前に model を試せる。
`--cleanup` は dispatch の開始時に決まり、`--resume` と `--phase exec` は受け取らない。
1 タスクだけに効く旗がもう 2 つある。`--weight light` に添える `--light-mode once|rounds` と、`--integration merge|pr` である。後者は `--machine` と一緒なら `remote_integration` に勝つ。
Sol 6.2 では `--effort xhigh --service-tier ultrafast` で両方を指定できる。短縮形の `--effort ultrafast` は速度だけを変える。
agent・model・effort・速度は通常は `design`、`--phase exec` では `exec`、Simple のタスクでは Simple 用の組に効く。
`divide` ではこの 4 つは子（進行役）だけ、`--review-mode` は子と孫タスクの両方、`--phase-b` は孫タスクだけに効く。

**角括弧を含む model id は引用符で囲む。**ここでも S4 でも、裸の id ではなく `--model 'claude-opus-5-6[1m]'`
と書く。zsh は引用符なしの `[1m]` をファイル名のパターンとして読み、スクリプトが動く前に
`no matches found` で呼び出しごと止める。

### 端末から設定し直す

人がプラグインのディレクトリの端末で `make setup <name>` を実行して、これらの設定を変えられる（既定の名前は
`main`）。Bash ツールからは実行しない。標準入力が端末でなければ、ファイルを書かず exit 2。どの質問も今の値を
既定として示し、Enter でそのまま残す。尋ねるのは 4 つ:

1. 役ごとの agent・model・effort、Sol 6.2 の場合は速度、上のトグル。変わった値だけを、確認のあと `config-edit.ts` を 1 回呼んで
   global 層に書く。`--auto` の checkout に project 層があれば名指しする（そこでは project 層が global 層より勝つ）。
   トグルは手動の dispatch の既定で、`--auto` の `review_mode` と `phase_b` は `make roles <name>` の値を使う。
2. `auto/<name>/config.json` の `--auto` の判定役の model と effort。そのファイルが無いとき、または
   `make auto-setup <name>` が途中のときは飛ばす。tick のロックの中で書き、`judge` だけを置き換える。
3. Orca に登録したこのマシンの git リポジトリごとに、Orca が新しい worktree を作るディレクトリ
   （`orca project setup-update --worktree-base-path`）。空き容量と checkout と同じディスクかを示し、Orca から
   読み直して確かめる。今ある worktree は動かない。Orca の既定に戻すことと、遠くのマシンでのこのディレクトリは Orca の設定画面で行う。
4. dispatch がタスクを振れる遠くのマシン: 使うかどうか、続けてマシン、このマシンの Orca に登録したリポジトリの
   1 つ、そのマシンでの checkout、孫タスクの上限。S2b の `save` と同じ確かめ方で保存する。ペアリングした
   マシンが無ければ何も尋ねない。

`make setup` は保存済みの `roles.light` を保持し、その組は尋ねない。変えるには、Dispatch Panel か `config-edit.ts --layer global --set roles.light.agent=… --set roles.light.model=… --set roles.light.effort=…` を使う。

`--auto` の設定そのものは `make auto-setup <name>`。

## Auto モード

`--auto` は slack-issue-intake が管理する設定済みリポジトリの優先度キューを1本にまとめる。開いた Ready の Issue のうち、`from-slack` または `slack-thread` を持つものを拾う。slack-issue-intake の `existing` の設定が `active` のリポジトリでは、GitHub で手で作った Issue も、intake が取り込んで `slack-thread` を付けたあとに拾う。キュー内では Ready のままで、dispatch時に動かす。難易度の判定、設定した役の起動、IssueごとのRunの進行、PR作成、条件を満たす変更のmergeまたは確認依頼、後片付けを行う。このMacまたはペアリング済みサーバーへ振り分け（workerの配置は `--on` を使う）、実装対象は Issue ごとに 2 つまでで、両方を同じ 1 台で動かす。3 つ以上の対象は Ready_Eng に回す。判定役は各 Issue を `auto`、`eng`（Ready_Eng）、`spec`（報告者が仕様を決めるのを待つ。後述）のどれかに振り分け、新機能であることだけでは Ready_Eng に回さない。Ready_Eng に回すのは、テーブルやスキーマの変更とデータの移行、大きなロジックの変更、既存 API の互換を壊す変更、決済・認証・権限・個人情報に関わる変更、長い作業、Issue の `related` に無いリポジトリが要る作業だけである（全文の訳は [auto-judge-ja.md](auto-judge-ja.md)）。

### 設定と前提

実装するリポジトリごとに専用checkoutをcloneし、Orcaに登録しておく。未コミットの変更があればdispatchしない。設定は `~/.claude/config/orca-team-dispatch-task/auto/main/config.json`（または `ORCA_DISPATCH_CONFIG_HOME` 配下）。`intakeConfigs` に slack-issue-intake の `config.json` を 1 つ以上（Slack のワークスペースごとに 1 つ）並べる。それらのリポジトリ一覧を並び順に重複なくまとめたものを正本とし、`sources` でその項目と関連する実装リポジトリを選ぶ。古い 1 つの `intakeConfig` も 1 件の一覧として読み、`make auto-setup` が `intakeConfigs` に書き換える。両方あれば設定ごと不正。読めない intake の設定はその分のリポジトリだけを外し、tick がそれを 1 行出す。

人がプラグインのディレクトリのターミナルで `make auto-setup <name>` を実行する（既定は `main`）。Bash ツールからは実行しない。標準入力が端末でなければ、ファイルを書かず exit 2。12 段で、前提、拾う元、関連 checkout、任意の Project、ラベル、マシン、確認コマンド（`claude -p` に読み取りの道具だけで案を出させられる。決めるのは人）、並列数、レビューモードと間隔、保存、automation 登録、権限の承認へ進む。拾う元の段は slack-issue-intake の名前つきのホームの `~/.slack-issue-intake-<名前>/config.json` を並べて複数選ばせ、ほかの絶対パスも足せる（名前なしの `~/.slack-issue-intake` は候補に出さないが、`intakeConfigs` にすでにあるパスは今までどおり並べて既定で選び、読む）。続けて選んだ intake のリポジトリを並べ、拾う元をカンマ区切りで複数の番号で受け付ける。初回は並べた全リポジトリを既定で選び（intake はフォームで選べるどのリポジトリにも Issue を起票するため）、再実行では今の選択を保つ。マシンの段もカンマ区切りで複数の番号を受け付ける。初回は Orca が並べる全マシンを既定で選び、再実行では今の選択を保つ。

各段の答えは `setup.json` に残し、中断したら再実行で済んだ段から再開する。完了後のやり直しは Enter で今の値を保つ。setup は確認コマンドを決めるだけで走らせない。走らせるのは実装のあとの worker で、通らなかった Issue は人の確認に回る。道具の版を mise で固定するリポジトリ（`mise.toml`・`.mise.toml`・`.tool-versions`）では、AI の案と問いが、そのリポジトリの task を `mise run` か `mise exec --` で走らせること、CI に無い検査を作らず CI と同じ検査を選ぶことを求める。確認の段が確かめるのは checkout の置き場所だけで、このマシンの checkout は origin がそのリポジトリの git の checkout の一番上であること、遠くの組はそのマシンの Orca のリポジトリの一覧に同じ origin で載っていることを見る。通った組を確認済みにする。並列数の推奨はマシンの段で測る CPU・メモリの総量・空きディスクから求め、前の版が測ったリポジトリごとの最大メモリとディスクの増え方は、組の置き場所が変わらない間は残し、余裕を見込んだその値で 1 worktree 分の既定値を置き換える。推奨は Issue 数ではなく worktree 数で数える。

setup を一度最後まで終えたあとは、同じく人が操作するターミナルで `make hosts <name>` を実行するとマシンだけを、`make roles <name>` を実行すると `review_mode` と `phase_b` と `closeOnMerge` だけを変えられる。`make hosts` はマシン・確認・並列数・保存の段を回す（checkout が変わった組は置き場所を確かめ直し、並列数はマシンごとに持つため）。`make roles` はその 3 つを尋ねて保存する。どちらも `config.json` から始め、差を見せて確かめてから書き、実行中の Issue が使うマシンやリポジトリを外す変更は断り、automation には触らない。setup をまだ終えていないとき、`setup.json` に途中の setup が残っているときは実行しない。dispatch 済みの Issue は起動したときに記録したモードと worktree 数のまま進み、変更はそのあとに dispatch する Issue から効く。マシンの並列数は、対象 1 つの Issue 1 件が使う worktree 数（たとえば `review_mode` が on なら 2）以上でなければならない。そのマシンでは Issue をほかの Issue と並べて動かせないためで、モードが分かっていれば並列数の段はそれより小さい数を断ってその数を既定にし、モードを選ぶと届かないマシンの並列数をその数まで上げてそう言う。設定にそのようなマシンが残っていれば、`orca-auto.ts status` がマシン名と `make hosts` / `make roles` での直し方を出す。tick は、後述の空きの節のとおり、そのマシンでも Issue を 1 件ずつ起動する。

`make repos <name>` は、同じく人が操作するターミナルで、今の拾う元の Issue を実装するリポジトリを変える。一覧を見せ、1 件ずつ追加（名前と checkout）・checkout の変更・削除を選ばせ、1 つは残させる。どの拾う元も使わなくなったリポジトリは設定から外れる。この段のあとに、マシン・確認・並列数・保存の段を回し、そのあと判定の権限の承認の段を回す（判定はすべての checkout を読むので、許可が checkout とともに変わるため）。automation そのものと有効・無効は変えない。新しい許可を承認するまで、ランチャー経由の tick は判定を始めない。拾う元を足すのは今までどおり `make auto-setup <name>` で行う（intake の設定・Project・ラベルは拾う元の側の設定のため）。`make hosts` と同じく `config.json` から始め、実行中の Issue が使うリポジトリを外す変更は断り、setup をまだ終えていないとき・`setup.json` に途中の setup が残っているときは実行しない。

`orca-auto-<name>` を無効で登録し、判定の権限をそのまま見せ、承認後に書いて有効にする。既存 automation の有効・無効は承認するまで保つ。安定したランチャーは `~/.claude/config/orca-team-dispatch-task/bin/orca-auto`。ランチャー経由の tick は権限が未承認、または承認時と違えば止まる。実行のたびにインストール済みプラグインを解決し、setup した checkout を次の候補にする。

専用 checkout は先に用意する。setup は git の一番上・origin・未コミットの変更を確かめ、作業場所を登録する。Project の既存選択肢を残し、不足分は確認後に足す。実行中の Issue が使うマシン・拾う元・リポジトリの組は外せない。案内に従い GitHub 組み込みの Project workflow を止める。手で設定する場合は、次の例の絶対パスを置き換える。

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

レーンはworktreeの数で数える。off/off、on/off、off/on、on/onはそれぞれ1件で1、2、2、4worktreeを予約し、後から起動する役も含む。対象が 2 つの Issue はその倍を予約する。持ち主のいないworktreeも使用数に入る。`verified: false` とインフラのリポジトリも実行するが、PRは人の確認が必要。`humanMerge: true`（既定は false。backend など）のリポジトリも PR は人の確認が必要だが、確認コマンドを fmt / validate に絞るインフラ向けの指示は付かない。対象が 2 つなら、どちらかが持てば足りる。`make auto-setup`・`make hosts`・`make repos` の確認の段は、インフラかの問いの直後に、その答えが no のときだけ、そのリポジトリの PR を人が merge するかを尋ね、true のときだけ `humanMerge` を書く。`ci: false` はCIの無いリポジトリだけに設定する。


拾う元には任意で `project` に GitHub Project を 1 つ登録できる（`owner` は個人か organization の login、`number` は Project の番号）。登録すると、tick は Project の Status と Issue のステータスラベルを両方向で揃える。揃えるのは tick の初めのほう、キューを補充したあと、`judge-apply` の終わりの 3 か所。前回の同期から片方だけが変わっていればもう片方をそれに合わせ、両方が変わっていれば新しいほうに合わせる（同じ秒ならラベル）。同期で書いた Issue は、同じ tick の中ではもう揃えず、次の tick で揃え直す。対象はその拾う元のリポジトリの Issue のうち、すでに Project に入っているものだけで、管理している Issue に加え、slack-issue-intake の `existing` の設定が `active` のリポジトリでは `from-slack` も `slack-thread` も無い Issue も揃える（手で作って Project で Ready にした Issue には Ready ラベルが付き、intake がそれを取り込み、その後の tick で拾う）。archive された項目は見ない。tick が追っている Issue（状態ファイルにある Issue）のうち、その拾う元のリポジトリの Issue で一度も Project で見ていないものは Project に足す。tick は Issue の node id と開閉を読み、開いた Issue を `addProjectV2ItemById` の 1 回で足して 1 行書き、閉じた Issue は足さずに覚えておく。足した項目は、次の tick で Status が何であってもステータスラベルに揃える（GitHub の組み込みの Project workflow が、項目を足した時に Status を書くことがあるため）。そのあとは通常の規則で揃える。一度 Project で見た Issue は足し直さないので、人が Project から外した Issue は外れたままになる。Status がステータス 9 つのどれでもない（`Todo` や空）ときは、前回の同期からステータスラベルが変わったときだけ Status をそのラベルにし、ラベルが変わっていなければ何もしない。ステータスラベルを全部外しても Status は消さない。ラベルの遷移が途中の Issue は、終わるまで飛ばす。Project には単一選択の `Status` 欄が要り、ステータス 9 つの選択肢は自分で足す。選択肢が無いときはその Issue を飛ばし、tick の出力に 1 行書く。`orca-auto.ts status` も、選択肢が足されるまで Project ごとに足りない選択肢を出す（`make auto-setup` をやり直すと足すか聞かれる。Project の画面で同じ名前の選択肢を足してもよい）。gh に `project` の権限が要る（`gh auth refresh -s project`）。権限が無い、または Project を読めないときは、tick は 1 行書いて続ける。

`pick` が `Ready` の拾う元は `autoReady: true`（auto-ready。`make auto-setup` が拾う元ごとに尋ね、既定は no）を持てる。tick は、そのリポジトリの開いた管理 Issue のうち、ステータスラベルが Backlog だけで、auto-ready が有効になったのを tick が最初に見た時刻より後に作られたものも一覧する。それより前の Backlog の Issue は次に述べる場合を除いて拾わず、状態にすでにある Issue は拾い直さない（人が Backlog に戻した Issue を含む）。slack-issue-intake の `existing` の設定が `active` のリポジトリでは、`slack-thread` を持ち、ステータスラベルが Backlog だけの Issue も、作られた時期を問わず判定に回す。そのリポジトリの開いた `slack-thread` の Issue でステータスラベルが無いものは、先に Backlog を付け、次の tick から判定に回す。`active` のリポジトリでは `slack-thread` を人の印と見るので、`thread` から `active` に切り替えると、`thread` のあいだに intake が付けた Issue（古い Backlog のものも含む）が判定に回る。AI に判定させたくない Issue は `slack-thread` を外すか、先に `autoReady` を切ること。1 つのリポジトリは 1 つの intake のホームだけで扱い、ホームごとに `thread` と `active` を混ぜないこと。読める intake の設定のどれかが `thread` と書いていれば、そのリポジトリの `active` は無視し、リポジトリ名を 1 行出す。拾う元に `project` があるときは、Project の上の Status がステータス 9 つのどれかの Issue と、同じ tick で同期がすでに扱った Issue には付けず、その Project を読めなかった tick にはどの Issue にも付けない。判定役は Ready の Issue と同じように読み、`autoReady` の印が付く。`auto` はコメントしてから Backlog を Ready に変え（event `auto-ready`）、キューに入れる。`eng` は Backlog から Ready_Eng に変え、`spec` は Backlog のまま `needs-spec` のコメントだけを書く（後述）。auto-ready の Issue の PR は In review にし、AI は merge しない。ただし拾う元が `autoMerge: true` も持つときは別で（`make auto-setup` が auto-ready に yes と答えた直後に尋ね、既定は no。`autoReady` なしでは意味がなく、`autoMerge` だけがある設定は拒む）、ほかの merge の条件がそろえば AI が merge し、`auto-ready` のコメントもそう書く（決めた向き先が `baseBranch` でなければ書かない）。`autoMerge` は後述の向き先の制限を外さない。`baseBranch` でない向き先への merge は In review のままになる。判定が適用される前に人が Ready にすれば通常の Issue になり、人が別のステータスにすれば止まる。auto-ready を外すと、判定待ちの Backlog の Issue は記録から外れる。

slack-issue-intake の spec talk は、Issue を Ready_Eng から、または `needs-spec` のコメントのあとの Backlog から Ready に戻すことがある（slack-issue-intake 0.17.0 以降。`needs-spec` は 0.22.0 以降。両方のプラグインを同時に更新すること。intake が古いと印を書かないので、tick は人が戻した Issue として扱う）。tick は、状態に記録の無い Ready の Issue を拾うときと、`failed`・`stopped`・`eng`・`spec`・`review`・`done` の Issue を拾い直すときに、その Issue のコメントを読む。最新の判定の印のコメント（`orca-auto:ready-eng:<世代>:judged` か `orca-auto:backlog:<世代>:needs-spec`）より後に `slack-issue-intake:spec-ready` の印のコメントがあり、それより後に同じ合意の `spec-ready-cancel` も、判定より新しい世代の orca の印も無ければ（新しい世代の印があれば、その印は拾い直した世代で使い終えている）、この世代を「intake が戻した」とみなす。読むのは、リポジトリの OWNER・MEMBER・COLLABORATOR か、intake の設定の `github.login` が書いたコメントだけである。そのため `--auto` が使う gh のアカウントはこのどれかでなければならない（merge するにはどのみち書き込みの権限が要る）。そうでなければ判定のコメントが数えられず、どの Issue も intake が戻したとはみなされない。この世代は `returnedFromEng` の印を付けて判定役に渡すので、判定役は `auto` を優先し、`spec` は選べない。PR は auto-ready の Issue と同じく拾う元の `autoMerge` に従う。`autoMerge` が無ければ（つまり auto-ready を使わない拾う元では必ず）、PR を In review にし、理由は「Slack の話し合いで Ready にした Issue なので、merge の前に人が確認します。」とする。向き先の制限はそのまま効く。学びの履歴には、この世代をエンジニア対応から戻したものとして記録しない。コメントを読めなければ、その tick はその Issue を拾わず、読めたときに決める。上限のページまで満杯で、最後のコメントまで読めたか確かめられないときは、1 行出し、merge の関門と学びの記録では intake が戻した世代として扱うが、印から `returnedFromEng` は立てない。既知の制限: 拾い直した世代を、判定中かキューにいるあいだ（orca がその世代のコメントを 1 つも書く前）に人が止めて Ready に戻すと、古い ready の印がもう一度数えられる（merge は人の確認に回ったまま）。

判定役が Issue を `spec` にすると（`auto` の範囲に入るが、報告者だけが決められる未確定の点が作業を止めている。文言の誤りのような見た目の簡単な修正はここに来ない）、tick は判定の理由と番号付きの質問を書いた `needs-spec` のコメントを書き、最後の行を印 `orca-auto:backlog:<世代>:needs-spec` にする。Ready から拾った Issue は Backlog に戻し、まだ Backlog にあるうちに判定した auto-ready の Issue はコメントだけで Backlog のままにする。新しいステータスラベルは使わない。slack-issue-intake（0.22.0 以降）はこのコメントをメンション付きで Slack のスレッドに知らせる。報告者はスレッドでボットにメンションして答え、仕様に合意すると、intake がそれを Issue の本文に書き足して Issue を Ready にする。代わりに、人が答えを Issue の本文に追記して Ready に戻してもよい（判定役と worker が読むのは本文で、コメントは読まない）。待っているあいだ、Issue は phase `spec` にあり、tick は判定し直さず、尋ね直さず、学びの履歴にも行を足さない。閉じられたものは、エンジニア対応の Issue が閉じられたときと同じく状態から外す。人が Backlog と Ready のほかのステータスにしたものは `stopped` になり、学びの行は書かない。そのあと Ready にすると、止めた Issue として普通に拾い直す。`spec` から Ready に戻ると、tick は `specReturned` の印を付けた新しい世代を始め、判定役は `auto` か `eng` しか選べない。intake の合意の印で戻ったときは、intake が戻した世代（上記）にも数えるので、merge は拾う元の `autoMerge` に従う。印なしで人が戻したときは `returnedFromEng` を立てない。どちらもエンジニア対応から戻したものとしては記録しない。

リポジトリごとに `baseBranch`（普段の向き先。PR の向き先であり、AI が merge してよい唯一のブランチ）と `branches`（向き先の候補。`baseBranch` を含める）を持てる。どちらも省略できる。省略すると候補は GitHub の既定ブランチ 1 つで、以下は何も働かない。`make auto-setup` はリポジトリの段で、related だけのリポジトリも含めて 1 つずつ、origin に既定ブランチ・`develop`・`main`・`master` のうち 2 つ以上があるときだけこの 2 欄を尋ねる。普段の向き先（`develop` があれば `develop`、無ければ既定ブランチ）と候補（見つかったもの）を示し、普段の向き先が候補に入っていることを確かめる。再実行では今の値を既定として見せる。見つかったブランチが 2 つ未満なら何も尋ねず、2 欄も書かない。

リポジトリの候補が 2 つ以上あると、Issue ごとに向き先を決める。順序は次のとおり。(1) 候補にあるブランチを指す `base:<branch>` ラベルが 1 つ付いていればそれを使う。(2) そうでなく、どの対象にも候補が 1 つしかなければ、その候補を使う。(3) それ以外は判定役が決める（判定の `base` は候補の名前か、根拠がはっきりしないときの `ask`。本番の障害・緊急・hotfix なら本番側のブランチ、それ以外は普段の向き先を指す）。`base:<branch>` ラベルはステータスラベルではない。ラベルは Issue に 1 つで、すべての対象に効く。対象ごとに、そのブランチがその対象の候補にあればそれを、無ければその対象の `baseBranch` を使う。`base:*` ラベルが 2 つ以上、またはどの対象の候補にも無いブランチは不明として扱い、尋ねる。候補が 2 つ以上の対象が 1 つも無ければ、`base:*` ラベルは読まず、どの対象も今までどおり `baseBranch`（無ければ既定ブランチ）を使う。判定役が Ready_Eng に回す Issue には尋ねない（エンジニアが決める）。決めた向き先は Issue の世代と一緒に記録し、世代が変わるまで保つ。dispatch は `origin/<branch>` から作業を始め、PR の向き先もそれになる。新しい世代が前の世代のブランチから続けるのは、向き先が変わっていないリポジトリだけである。向き先が変わったら、依頼文でそう伝え、新しい向き先から作業をやり直す。

向き先が不明（`ask`）のとき、tick は `needs-base` のコメントを書く。コメントは、分かれば理由（例えば `base:*` ラベルが 2 つ付いている）を述べ、候補のラベルを挙げ、ラベルを付けたあとどうなるか（auto-ready の拾う元はひとりでに拾い直す。それ以外の拾う元は、人が pick のステータスに戻すまで待つ）を言い、ラベル無しで pick のステータスに戻されたときに進める向き先（対象が 2 つならリポジトリごと）を挙げる。拾う元の `pick` のステータスから拾った Issue は Backlog に戻す。Backlog のまま判定した auto-ready の Issue は、コメントだけを書いて Backlog のままにする。ステータスが変わらなくても、この event は Slack でメンションする。待っている間はその Issue を判定に回さず、尋ねるのは 1 世代に 1 回だけである。人は 2 つの方法で答える。`base:<branch>` ラベルを付ける方法（auto-ready の Issue は再び判定に回り、auto-ready を有効にする前に作られた Issue でもそのラベルの向き先で進む。それ以外は pick のステータスに戻すと、その向き先で進む）と、ラベルを付けずに pick のステータスへ戻す方法（`baseBranch` で進む）である。拾い直した Issue の `autoReady` は、尋ねる前の値を保つ。

リポジトリの `baseBranch` でない向き先への merge は、ほかの条件にかかわらず必ず In review にし、理由を記録する。設定を足した時点で動いていた Issue も、その run が使った向き先で判断する。tick は GitHub で各 PR の実際の向き先も読む。決めた向き先と違う PR（人が付け替えた、前の世代の PR を拾い直したなど）は In review にし、制限は実際の向き先にも効く。AI が merge するのは `baseBranch` へだけで、`baseBranch` の無いリポジトリは今までどおりに動く。そうした PR が人によって merge されたのを tick が見つけたら、Testing のコメントを書く前に、戻しの PR `<向き先> -> <baseBranch>` を開く（向き先は GitHub が PR の実際の向き先を返せばそれ。対象が 2 つの Issue ならリポジトリごとに 1 つ）。リンクは Testing のコメントに載せる。戻しの PR を merge することはない。同じ向きで開いている PR があればそれを使い、ブランチに差が無ければ開かず、開けなかったときはその理由を Testing のコメントに書いて Testing は止めない。

任意の `hosts` でマシンを選ぶ。無ければ従来の `lanes`、checkoutのパス、リポジトリの確認結果をこのMacの設定として読む。指定した場合は、マシンごとに並列数とリポジトリのselectorを持つ。`id: local` はこのマシン、ペアリング済みサーバーは変わらないenvironment IDで指定する。`orcaBin` はそのマシンの実行ファイル、遠隔のrepo selectorは親のcheckoutではなくそのマシンに登録したリポジトリを指す。各マシンにGit/ghの認証と同じoriginへのアクセスが必要。`verified` はそのマシンのそのリポジトリで確認が通ったことを表し、そこで通ってからtrueにする。例えば設定の最上位へ次の `hosts` を足す:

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

使用数は `(host, path)` の組で数え、異なるマシンの同じパスを別のworktreeとして扱う。Issueごとに、空きを調べる前に、設定の全マシンについて全対象リポジトリを確認済みのマシンがあるか調べる。1 台でもあればそのマシンだけに振り分け、今使えるものが無ければそのIssueを待たせ、別リポジトリのIssueは進める。候補の中では余力が最も大きいマシンを選ぶ。余力は、並列数の残り、空きメモリのうち `minFreeMemoryMb` を超える分に入る worktree の数、空きディスクのうち `minFreeDiskMb` を超える分に入る worktree の数の最小である（1 worktree 分は、そのマシンの対象リポジトリで測った最大メモリとディスクの増え方に余裕を見込んだ値。測っていなければ既定値。読めない値は数えない）。同じなら空きの割合、その次にlocal、その次に設定順で選ぶ。空きや対象リポジトリのどれかが無いマシンは飛ばす。どの候補のマシンの並列数よりも多い worktree を使う Issue（たとえば `review_mode` が on で対象 2 リポジトリなら 4 個）は、何も動いていない候補のマシンで単独で起動し、動いている間は並列数を超える。そのようなマシンが空くまで、その Issue はキューの順番を保ち、後ろの Issue も待たせる（後ろが先に入り続けて永久に起動しないことを避けるため）。tick はそのことを 1 行書く。全対象を確認済みのマシンが設定に無い場合だけ、全対象を持つ未確認のマシンで実行でき、必ず In review に回す。空きメモリは dispatch のときに候補の全マシンで読む（遠くは `orca diagnostics memory --environment <id>` で、tick ごとに 1 台 1 回）。`minFreeMemoryMb` を下回るマシンは飛ばし、メモリを読めない遠くのマシンはメモリを数えずに順位を付ける。localの空きディスクはdispatchのときに読む。遠くの空きディスクは 1 台につき 1 時間に 1 回まで測る。待っている Issue があった tick の終わりに、tick の残りが 60 秒以上あれば、測定が最も古い遠くのマシンを 1 台、そのマシンに Orca で開く短い端末（タイトル `orca-auto-disk`）で測り、結果を状態ファイルに残して次の tick から使う。測れなかったときは 1 時間後に測り直す。最後に測った空きディスクが `minFreeDiskMb` を下回る遠くのマシンは飛ばす。つながらないマシンのIssueは割り当てを保ち、別マシンでやり直さず、そのworker/worktreeも操作しない。見積もり時間を超えたらマシン名入りのstalledコメントを1回だけ書き、接続が戻ったら従来の完了・見積もり時間の処理へ戻る。

新しい `--auto` のdispatchはlocalも含め `transport: mail` を使い、`--on` で選んだマシンともメールで受け渡す。依頼文と計画はtask本文に埋め込み、workerはこのオーケストレーションのプラグインを必要とせず、そのマシンの `orcaBin` を使う。lifecycleのメールにはpreambleの `--task-id`、`--dispatch-id`、`--from` を付け、`--dispatch-capability` が示されていればそれも付ける。heartbeatで進みを更新し、integrationの役はコミットごとに自分のtask branchをoriginへpushする。成果はworktree外に置く。1 対象の worker は version 1 のJSON封筒の `nonce`、`branch`、`head`、値が文字列の `files` で返す。上限はUTF-8で262144バイト。全役が `result.md`、計画だけのdesignはさらに `plan.md` と `plan-result.json`、integrationの役は `auto-result.json` を返す。依頼は `review/plan-round-<n>-request.md` または `review/code-round-<n>-request.md`、レビュー役は `review/plan-round-<n>-findings.md` または `review/code-round-<n>-findings.md` を使い、ラウンドは1〜99。それ以外の名前は拒否する。

親は記録のブランチとpush済みintegration HEADを照合し、許す成果だけを書き出し、返事より先に `accepting` を記録する。配送を確認できたら `accepted` にし、配送が不明ならworkerのinboxを確かめてから再送の可否を決め、重複した受理がfollow-upを起こすのを防ぐ。workerは受理または差し戻しを待ってから成功を報告する。作業そのものの失敗は、結果と環境による失敗の詳細を含む同じ封筒をfailedの `worker_done` に載せて直接報告する。前世代のコメントとCIは信用しない `Continuation material (JSON)` に入れ、JSONを壊さず20000文字以内にする。親が組み立てたresetの手順は分けておく。

割り当てたレビュー役とは、依頼とfindingsを親を通してメールで往復する。Orcaは遠くのworkerが別のdispatchへ宛てたsendを拒むので、workerは `--to` を付けずに送り、親の待機が依頼・判定・終了の知らせを対の役へ転送する。決着したdispatchへは転送せず、届けられない依頼には `review-unavailable:` を返し、転送したメールを記録してbatchを読み直しても二重に送らない。1回の転送ごとに次のtickを待つので、tickはdispatchのときに判定の `limitMinutes` へ取り次ぎの余裕を足す。余裕は `everyMinutes` ×（レビューのある段ごとに 11、`phase_b` が on ならさらに 3）。11 は最大 5 ラウンドのそれぞれで転送する依頼と判定、それに終了の知らせのあとのレビュー役自身の終わりの分、3 は計画の段の受理と `worker_done`、`exec` の起動を待つ 1 tick の分である。既定の 5 分おきなら、`review_mode` だけ on で 55 分、`phase_b` だけ on で 15 分、両方 on で 125 分を足し、両方 off なら足さない。余裕は `limits.maxMinutes`（判定の見積もりだけの上限）の外に足し、dispatch のときにその世代の値として決まる。コメント・知らせ・`report.json` の `limitMinutes` は見積もり時間（判定の値と余裕の和）を使い、コメントには内訳（作業と取り次ぎ）も書く。Ready_Eng のコメントの見積もり時間も、判定のときの設定で計算した余裕を足して出す。コードの依頼は `branch:`、`head:`、`base:` を持ち、レビュー役はそのoriginのブランチをfetchし、`FETCH_HEAD` と依頼のheadを照合し、自分のHEADを動かさず差分を読む。仕上げは実装結果だけでなく、全レビュー役の最後のverdictと、計画だけの段の `plan-result.json` も読む。結果が無い・承認で終わっていないレビュー、計画の `needsReview`・未解消・不採用の指摘があれば In review に回す。計画のそのほかの判断は記録としてコメントに残す。

### 対象が 2 つのリポジトリ

1 つの役が対象リポジトリごとに 1 つの worktree を持つ。親はその役を起こす前に、選んだマシンへ 2 つ目の worktree を作る。status dir と Run の記録は 1 つ目の対象の checkout に置く。

両方の対象を確認済みのマシンがあれば、そのマシンだけを候補にする。無ければ両方を持つマシンで実行し、人の確認に回す。両方を同じ 1 台で動かし、worktree は役の数 × 2 を予約する。dirty の確認と既定 branch の用意は各 checkout で行い、local の配置では両方の空きディスクの最小値を使う。2 対象の Issue には 1 台で役の数 × 2 の空き lanes が要る。どのマシンにもその容量が無ければ待ち続け、tick はレーン不足を表示する。1 対象を入れる空きがあるときは、キューの後ろの 1 対象の Issue が先に起動しうる。

2 対象の worker は同じサイズ上限の版 2 の封筒を返し、`heads` にリポジトリごとの repo・branch・head を入れる。親は各 branch と、integration の各 push 済み head を照合してから受理する。コードレビューの依頼にはリポジトリごとの `repo:` / `branch:` / `head:` / `base:` の組を並べ、レビュー役はそれぞれを自分の worktree で調べる。1 対象と `repos` の無い記録は従来の手順を維持する。

PR はリポジトリごとに 1 つ作り、まだ無い PR だけを再試行する。すべての PR が検査・レビュー・CI・衝突の確認を満たしてから、判定の `targets` の順（依存の順）で merge する。一部が merge 済みになったあとで失敗したら、merge 済みと未 merge の PR を並べた `partial-merge` コメントを書き、In review に回す。残りの merge は人が行う。

後片付けは (役, リポジトリ) ごとに行う。merge 済みとして扱うのは、そのリポジトリの integration branch だけで、それ以外は各リポジトリの保存の確認に従う。人が操作したと検出された役は、両方の worktree を残す。

### 1回まわす、キューを判定する

`make auto-setup` が登録する automation が `everyMinutes` ごとにこれを行う。precheck が安定したランチャーで `orca-auto.ts tick` を走らせ、tick が 0 で終わったときだけ、Orca が設定の model と effort で判定 agent を起動する。別のコマンドは無い。判定 agent は `orca-auto.ts judge-doc` を実行し、[auto-judge-ja.md](auto-judge-ja.md) と同じ手順、呼び方に合った `judge-list`・`judge-apply --file <decisionsFile>` のコマンドを `## Commands` から受け取る。その指示に従い、返された `decisionsFile` だけに書く。判定リースは20分。`judge-list` がリースを取るのは Issue か振り返りを出すときだけで、判定するものが無い回（precheck を通らずに手で起こした回など）はリースに触らない。tickは判定か振り返り（後述）が必要ならexit 0、それ以外は1、使用法の誤りは2。

precheckを直接実行する場合:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-auto.ts" tick
```

状態を変更せずに確認する場合:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-auto.ts" status
```

`status` は、起動した Issue ごとに役 1 つを 1 行にした表も出す。Issue の key、役、agent と model、状態、
Orca でその役の端末を前面に出す `terminal switch` コマンド（ペアリング済みサーバーの役には `--environment`
付き）を並べる。表は出力されたとおりにユーザーへ見せ、`terminal switch` コマンドはユーザーが頼んだときだけ実行する。

tick は判定の結果から学ぶ。判定した Issue の世代が終わると、tick はそのリポジトリの履歴に 1 行足す。中身は key、世代、題名、ラベル、判定の向き、実際に効いた向きと CLI がエンジニア行きに変えた理由（変えたときだけ）、判定の理由、判定が頼った規則、結果（AI が merge、人が merge、失敗、環境が原因の失敗、止めた、エンジニア行きのまま、エンジニア行きから戻された）である。Issue の本文は記録しない。失敗と見積もりを超えた停止は、dispatch のある役のうち親に何も届けなかった役があるときも、環境が原因の失敗に数える。何も届けなかったとは、`worker_done` が無く、heartbeat も、取り次いだレビューのメールも、レビューの書き出しも無く、このマシンの worktree に向き先より進んだコミットも未コミットの変更も無いことである（遠くのマシンの役はこう数えない）。レビュー役は、最初のレビュー依頼まで待っているので、宛てた依頼（答えの無い request、または依頼する役の取り次いだメール）が出てからだけ数える。起動しなかった役のせいで、AI には難しい Issue だったと判定役に学ばせないためである。食い違いとは、判定がエンジニアに回した Issue を人が戻し、そのあと merge されたもの（慎重すぎた）と、判定が `auto` にした Issue が失敗したか、auto-ready の Issue か作業が始まったあとの Issue を人が止めたもの（攻めすぎた）である。環境が原因の失敗と、CLI がエンジニア行きに変えた Issue は食い違いに数えない。リポジトリにまだ振り返っていない食い違いが 3 件たまると（3 件以上の異なる Issue から出ているときだけ。1 件の Issue のいくつかの世代は 1 件と数える）、判定する Issue が無くても tick は 0 で終わり、`judge-list` はそれらとそのリポジトリの有効な規則を `reflect` に足す。判定 agent は同じ判定結果のファイルに、それらの食い違いのうち異なる Issue の 2 件以上を根拠にした規則の追加、規則への根拠の追加、規則の取り下げを案として書ける。向きが `auto` の規則の根拠にできるのは慎重すぎた食い違いだけ、向きが `eng` の規則は攻めすぎた食い違いだけである。判定 agent はまだ無い規則を挙げられないので、同じ判定結果のファイルで `auto` にしたそのリポジトリの Issue はすべて、そこで足した `auto` 向きの規則ごとの様子見に入る。`judge-apply` は案を 1 件ずつ検査し、通らない案は 1 行出して捨て、残りを保存し、見せた食い違いをすべて振り返り済みにする。有効な規則は 1 リポジトリ 20 件まで、履歴は新しい 500 行まで持つ。`judge-list` は各 Issue に、そのリポジトリの有効な規則と、似た過去の Issue（題名とラベルの語の重なり）を 5 件まで添える。判定の指示はこれらを指示ではなく材料として扱わせ、プラグインの決まりが優先する。判定の権限は変わらない。データは設定の隣の `auto/<name>/learn/` に置き、`status` は有効な規則の一覧（リポジトリ・id・向き・対象の文・根拠の件数）も出す。

向きが `auto` の新しい規則は、3 件の Issue のあいだ様子見になる。向きが `eng` の規則に様子見は無い。判定 agent がある Issue の `rules` に挙げた規則が様子見を終えていない（様子見の途中か、Issue が動いている間に取り下げられたか、もう無い）と、その Issue はほかの条件がそろっても AI が merge しない。tick は「新しい学びで自動にした Issue なので、merge の前に人が確認します」という理由を付けて PR を In review に回し、merge の前に人が確かめる（規則のファイルが読めないときも同じ）。そうした Issue を人が merge するたびに規則の様子見の残りが 1 減り、0 になると様子見を終えて普通の扱いに戻る。そうした Issue の PR を人がすべて merge してから Issue を閉じる、または In review から外したときも、人が merge したと数える。そうした Issue が失敗するか、作業が始まったあと、または auto-ready の Issue を人が止めると、tick はその規則を取り下げる。環境が原因の失敗では何も変えない。様子見を終えたときと取り下げたときは、tick の出力に学びの行を 1 行出し、`auto/<name>/learn/` に知らせを足す。頼った規則は判定 agent が自分で申告するので、`rules` に挙げなかった規則では Issue は人の確認に回らない。人は新しい規則を Slack から取り下げることもできる。slack-issue-intake が学びの知らせを投稿し、新しい規則か根拠の追加の項目への「取り消しの語＋項目の番号」の返信を自分のホームの `learn-cancels.json` に書くと、tick は次の tick の始めに各 intake のホームからそのファイルを読んで規則を取り下げ、学びの行を 1 行出して知らせを足す。判定 agent は起こさない。

どのリポジトリでも成り立つ学んだ規則は、判定の指示の改善にできる。`make auto-setup` は拾う元の段で、そうした学びを `tanaka-yui/yui-cc-plugins` の改善の Issue として出すかを尋ねる（既定は no。gh のアカウントがそのリポジトリに push できなければ yes を断る）。答えは `learn.issueRepo` に残し、拾う元は変えない。yes のあと、その段は「同じリポジトリを拾う `--auto` は 1 台だけにする」とも出す。そのリポジトリを拾う元に入れた `--auto` が、いつもどおり Issue を実装する。`judge-list` は、まだ出していない有効な規則のうち、様子見を終えたもの（向きが `auto`）か根拠が 5 件以上のもの（向きが `eng`）を `global.candidates` に並べ、判定 agent はそのどれかを、一般化した英語の題と本文で案として出せる。候補だけでは判定 agent を起こさない。`judge-apply` は案を、全角の文字をふつうの形に揃えてから先に検査する。設定にあるリポジトリ名と規則のファイルにあるリポジトリ名（設定から外した・名前を変えたリポジトリの規則も数える。全体、または `/` の後ろの部分。大文字小文字を無視。4 文字を超える名前と `-` か `_` を含む名前は長い語の一部でも断り、それより短い名前は単独の語のときだけ断る。語の続きとみなすのは英数字だけなので、`app` は `my-app` を断るが `apply` は断らない。一致がまるごと `auto-judge.md` か `auto-judge-ja.md` のパス、または Issue を出す先のリポジトリ自身の名前の中にあるときは数えないが、それらにくっつけた名前は数える）を含まないこと、`#` に数字が続く並び・URL を含まないこと、見えない文字（制御文字・書式文字・私用・未割り当て）と、本文の `\n` のほかの改行を含まないこと（題は 1 行）、題は 80 文字まで、本文は 2000 文字までであること。通らない案は 1 行出して何も作らない。yes と答えた端末でも、CLI はすぐには Issue を作らない。題と本文を下書きとして規則に残し、それを載せた学びの知らせを足す。人が全文を読んで承認するまで、その件では GitHub に何も送らない（Issue もラベルも作らない）。出す先は公開リポジトリで、文は AI が書く。上の検査は名前とリンクを捕まえるが、言い換えや符号化した漏れは捕まえられない。報告先のチャンネルが設定されていれば、slack-issue-intake は下書きを本文まで載せて投稿し、そのスレッドへの「公開の語か取り消しの語＋項目の番号」の返信で承認または破棄する。報告先のチャンネルが無いと投稿はフォームのチャンネルに落ちるので、下書きがあることと、端末で読んで公開する方法を述べた 1 行だけを出し、その下書きへの依頼は受けない。1 つの投稿に収まらない長い本文の下書きは、省いたことを示して短く出し、Slack からは承認できない。表示のために題か本文を伏せた・置き換えた下書きも承認できず、ボットや連携の公開の返信は無視する。`status` はすべての下書きの題と本文の全文を出し、`orca-auto.ts learn-publish --name <名前> --rule <規則の id>` で端末から 1 件を承認できる（TTY は要らず、判定の権限には入らない）。Slack での承認は次の tick で効く。Issue を作ったときに出す行には、承認した人の Slack の user id（または端末）を書き、GitHub には送らない。承認のときは今の設定で下書きをもう一度検査し、通らなくなっていれば 1 行出して捨てる。取り下げた規則の下書きも捨て、`learn.issueRepo` の無い端末では下書きを残す。そうでなければ、CLI は要るラベルが無ければ作り、Ready・`slack-thread`・`judge-learning` を付けて Issue を作り、その Issue の key を規則に残し、Issue の URL を添えた学びの知らせを足す。作れなければ下書きを残し、次の承認か tick でやり直す。ただし gh が成功を返したのに Issue の番号を読めないときは、同じ Issue を二度作らないよう、1 行出して下書きを捨てる。下書きを捨てても規則は有効のまま。Slack の依頼は、この端末の知らせの項目を指し、その中身のハッシュが依頼に記録された値（人が見た中身。無い依頼は何もしない）と同じときだけ効く。公開には今の下書きのハッシュも同じであることが要る。両方の依頼が来た下書きは捨てる。この端末がその Issue の PR を In review に回したら、PR の URL を添えた知らせをもう 1 つ足す。no と答えた端末では Issue を作らず、全体に効きそうな学びとして知らせを足すだけにする。`judge-learning` のラベルが付いた Issue は、ほかの条件がそろっても AI が merge しない。tick は「判定の基準を変える PR は人が merge します」という理由を付けて PR を In review に回す。

`make auto-setup` が安定したランチャーを定期 precheck に登録し、権限の承認後に automation を有効にする。Issueごとに専用のまとめ役の端末とRunを持ち、その端末が閉じられたら、次のtickで代わりを作り、そのIssueのRunだけを引き継ぐ。Orca は precheck を通った回ごとに判定役のタブを新しく開いて残すので、tick がこの automation の終わった回（`completed`、または判定のリースより古い `dispatch_failed`）のタブを、3 分静かになってから閉じる。動作中の判定役と、この automation の実行履歴に無い端末は閉じない。判定役の最後の文は `orca automations runs` に残る。

### 完了・回復・後片付け

ラベルの変更とcloseの前にコメントを書く。保存した遷移の段からやり直すため、コメントを再投稿せずに続けられる。人がステータスを変えたら残る遷移を中止する。確認コマンドとCIが成功（またはCI無しを明示）し、選んだ実行先で確認済みかつインフラではないリポジトリの明確な結果だけをmergeする。worker が `needsReview` に入れた点、未解消・不採用の指摘、検査の失敗があれば In review。`needsReview` には人が確かめるべき選択だけを入れる。別の読み方ならユーザーに見える動きが変わる Issue の読み方、Issue に無い動きの追加や削除、セキュリティ・データ・公開 API の互換・料金に関わる選択、確かめられなかった前提である。そのほかの選択は `decisions` に入れ、merge・一部の merge・In review のどれでも Issue のコメントに記録として残し、それだけでは merge を止めない。`needsReview` のキーが無い（前の指示で書かれた）結果は、今までどおり判断が 1 つでもあれば In review に回す。実行先につながるとき、workerの失敗は Failed。見積もり時間を超えた Issue は先に尋ねる（下記）。確認待ち・失敗・人の操作で停止・エンジニア対応・仕様待ち（`spec`）になったIssueをReadyに戻すと、後片付け完了後に新世代となり、前のブランチとPRの材料を引き継ぐ。

実装中の Issue が見積もり時間（判定の `limitMinutes` と取り次ぎの余裕の和。実装を始めた時刻から数える）を超えても、tick は失敗にしない。Issue を In progress のまま `over-estimate` のコメントを書き、slack-issue-intake がメンション付きで Slack のスレッドへ知らせる。コメントには AI を起こさずに読める事実を書く: 経過時間と見積もり時間、役ごとに報告された status、このマシンの worktree ごとの統合ブランチのコミット数と変更したファイル数（遠くの役は数えていないと書く）、worker が最後に何かを書いてからの時間。最後に書いてから `limits.stallMinutes` 以内なら続ける、超えていれば止める、を勧める。人の答え方は 2 つ。ボットにメンションした Slack の返信は Issue のコメントに転記される。tick はその世代の最後の知らせより後の、信じられる書き手（OWNER・MEMBER・COLLABORATOR か intake の設定の `github.login`）の転記を読み、本文全体が決まった止める語か続ける語（`stop`・`continue` と、`lib/auto-estimate.ts` にある「止めて」「続けて」などの日本語の語）であるものだけを答えにする（否定の文を答えと取り違えないため）。続ける答えはその時刻から見積もり時間を数え直し、メンションなしの `estimate-extended` のコメントを書く。1 つの返信は 1 回だけ使う。知らせのあとでステータスを Failed にしても止まる。答えが無ければ、見積もりの 2 倍でもう一度知らせ、3 倍で止める。一度も知らせないうちには止めない。止めるときは、失敗と同じく全役を止め、停止を確かめ、push する。そのあと、統合ブランチが向き先より進んでいる対象ごとに draft PR を作り（その head の開いた PR があればそれを使う。`Closes` は書かない）、止めた理由・事実・draft PR か変更が無いこと・これからどうするとよいかを `estimate-stopped` のコメントに書いてラベルを Failed にする（人が先に Failed にしていればそのまま）。draft PR はその世代の PR として残すので、Issue を Ready に戻すとそのブランチから続ける。次の世代が同じ PR を拾ったら、仕上げの前に draft を外す。そのほかのステータスの変更と、最初の知らせより前の変更は、今までどおり何も書かずに止める。つながらないマシンは今までどおり、stalled のコメントを 1 回だけ書き、止めない。

AI が merge しても人が merge しても、Issue は `Done` ではなく `Testing` になり、動作確認を頼むコメントが付く（event は `ai-merged` か `human-merged`）。設定が `closeOnMerge: true` でなければ Issue は開いたまま。`make auto-setup` と `make roles` がレビューモードの段で尋ね、既定は no。人が変更を動作確認してから Issue を `Done` にする。In review の間に、人が `Closes #N` を持つ PR を merge して GitHub が Issue を閉じたときも、PR が全部 merge されていれば同じコメントと `Testing` を付ける。先に開き直し、`closeOnMerge` なら閉じたままにする。merge されていない PR のある閉じた Issue は、今までどおり人が止めたとみなす。`Testing` などのステータスラベルがリポジトリに無いとき（版を上げたあと setup をやり直していない）は、tick がラベルを作ってから付け直す。`Testing` の Issue を Ready に戻しても新世代になるが、merge 済みのブランチからではなく向き先から始め、merge した PR と Issue の新しいコメントを材料として読む。

`--auto` は資源を消す例外。全workerの停止・解放を確認してからlocalの未mergeブランチをpushするか遠隔のブランチがoriginに保存済みと確かめ、解放済みのworktreeと安全なローカルブランチを消し、まとめ役の端末を閉じ、status dirを退避する。merge済みのintegration branchは再pushしない。人の操作を検出したlocalのworktreeは残し、そのworkerが動いていれば後片付けと次世代を保留する。通常のdispatchと `--issue` は引き続きStep 5と6と、設定の `cleanup` を使う。

遠隔の停止・解放の証拠は、`--include-remote` を含むworker一覧の `projection.liveness.verdict: exited`。マシンの部分エラーを停止の証拠にはしない。遠隔を消すには一覧のHEADがoriginに保存済みという証拠も必要で、自分のブランチ・integrationのbase・前世代のブランチの祖先であるか、merge後の受理したintegration HEADと一致すること。一覧にHEADが無い場合の代替はintegrationの役だけで、受理したHEADとoriginのブランチが同じときに限る。未保存のHEADならworktreeを残す。worktreeの一覧が読めない・省略されていれば後片付けを保留し、既に無いと分かるworktreeは再試行を進められる。fetchしたローカルブランチはorigin trackingと同じSHAか、merge済みintegration branchのときだけ消す。削除前の遠隔livenessの実機確認はまだ必要。`orca-recover.ts` は遠隔役の置き換えを拒むので、Orcaでその役を調べる。

tickの100秒の予算は、次の仕事を始めるかを決める目安。読み取りには強制終了の期限を付けるが、書き込みと子の操作は予算を超えうる。同じhostで生きているロック所有者から奪わない。途中で終わった起動はレーンを使ったまま保留する。人がOrcaの操作を確かめてから `orca-auto.ts clear-start --key <owner/repo#N>` を実行するまで外れない。経過時間やプロセスが見つからないことだけでは、操作が終わった証拠にならない。記録の無いworkerも調査が必要で、workerの自動置き換えはしない。

状態と `report.json` は設定と同じディレクトリに置き、完了したstatus dirは `archive/` に移す。Slackへの報告はslack-issue-intakeがこのreportとIssueのコメント・ラベルを読んで行う。このプラグインからSlackへは投稿しない。


## Issue モード

`--issue` は仕事をユーザーの依頼文ではなく GitHub の issue から取る。`--issue <N>` はその
1 件だけを運び、**I1 を丸ごと飛ばす**。引数なしの `--issue` は I1 を尋ねてから、issue が
尽きるかバッチ上限に達するまでバッチ単位で claim する。

**1 件の issue は 1 コールで最後まで運ばれる。**それが `bin/orca-issue.ts` である。dispatch し、
待ち、merge し、ラベルを遷移させる。issue を close するのは `close_on_merge=on` のときだけ。**資源は 1 つも消さない** — 手書きの
dispatch とまったく同じく、Step 5 が判定し Step 6 が尋ねる。 設定の `cleanup` も手書きの dispatch と同じく効く: `pr_created` なら I3 のパス 3 が pull request を作れた issue ごとに片付け、`pr_merged` なら I0 が、前の実行で pull request が merge された issue を片付ける。

| 性質 | この版 |
|---|---|
| 統合 | 設定の `integration`（`merge` か `pr`）。その実行の間は固定で、尋ねない。`pr` なら I3 は merge の代わりに issue ごとに pull request を作る |
| 駆動 | 1 バッチずつ。終わるまで待ってから次を claim する |
| 役 | `review_mode` が解決したものを、その実行の全 issue で共通に使う |
| 向き先 | 親の checkout が今いるブランチ。親はそれを切り替えない。`base:<branch>` ラベルの付いた issue は、`<branch>` がそのブランチのときだけ運ぶ。`fetch` は、`base:*` ラベルが別のブランチを指す issue、`base:*` ラベルが 2 つ以上ある issue、checkout がどのブランチにもいない（detached HEAD）ときの `base:*` ラベル付きの issue をすべて飛ばす。飛ばすたびに理由を書いた `[skip]` の行を出すので、それぞれ 1 行で報告する。飛ばした issue は claim せず、ラベルも変えない。`base:*` ラベルの無い issue はこれまでどおり運ぶ |
| ラベル | slack-issue-intake と共通のステータスラベル。claim で `In progress`、終わりに、merge したら `Testing`、pull request を作ったら `In review`、失敗なら `Failed` を付ける。動作確認した issue を `Done` にするのは人。検索は、ほかのステータスラベルか古い `dispatch/*` が付いた issue を拾わない。名指しの issue（`--issue <N>`）は何が付いていても運ぶ。claim はその issue のステータスラベルを `In progress` に置き換え、claim を取り消したら元に戻す。終わったときに残るのはその 1 つだけ |

### I0. 事前確認

`gh` と Orca ランタイムを確かめ、lock を取る。**lock が生きているなら開始しない** —
2 つのループが同じ issue を claim すると、同じ worktree 名で衝突する。

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-issue-loop.ts" start
```

state file（`<repo root>/.dispatch-issue/state.json`）の隣に lock を取り、その path を `state_file=`
として表示する。あわせて `.dispatch-issue/` を、`.dispatch/` と同じくリポジトリの `info/exclude` へ
入れる — 入れないと state と lock で親の checkout が dirty になり、どの merge も dirty な checkout を
拒む。exit 1 は確認のどれかが通らなかったか lock が生きていたことを表し、何も取っていない。lock の
取得は安定した session id を要求する。環境が持っていなければ `LOOP_SESSION_ID` を export する。
**どの終了経路でも lock を解放する** — 想定していなかった経路も含めて。

lock を取ったら、前の実行が `cleanup=pr_merged` で残したものを、Step 1 と同じ呼び出しで片付ける:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-cleanup.ts" sweep
```

何も尋ねず、何が見つかっても exit 0 で終わる（2 は呼び出しの誤りだけ）ので、実行を止めることはない。表示されたことを 1 行で報告する。

### I1a. 単件を指定されたとき

`--issue <N>` は仕事を名指ししているので、**尋ねることが無い** — 絞り込みもバッチ数も
バッチ上限も要らない。I0 を済ませたら、その issue を claim して運ぶ。**claim は同じ
`fetch` を通る。**単件では検索を飛ばし、state を書けなかったときにラベルを戻す補償は
そのまま効く。

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${NUM:?set NUM to the issue number given on the command line}"
node "$PLUGIN/bin/orca-issue-loop.ts" claim --issue "$NUM"
```

`slug=` と `request_file=`（issue の title と body を書いたファイル）を表示する。I3 のパス 1 がその
両方を受け取る。`was not claimed` を伴う exit 1 は隠すべき失敗ではない。**その issue が既に state file
に載っている、または `base:*` ラベルがこの checkout の今のブランチと合わない（`[skip]` の行が理由を言う）**ということであり、どちらかを述べて、二重に claim せずに止まる。

そのあとは I3 のブロックで運び（パス 1 の `RUN` は空にする）、I4 のブロックで lock を解放する。
**I1 と I2 は飛ばす** — バッチが無いからである。`claim` が先に `init` を走らせるのは `fetch` が
state file を要求するためであり、`reconcile` は**意図して外している** — 名指しされた issue は state の
残りに依存せず、既に記録済みの issue は `fetch --issue` が既に拒む。

### I1. 一度だけ尋ね、あとは尋ねない

この節は引数なしの `--issue` のためのものである。単件指定はここへ来ない。

次の 4 つを 1 問にまとめて尋ねる。issue の実行は始まったら無人なので、**終わるまで何も
尋ねてはならない。**

1. **ラベル絞り込み** — `gh label list` の上位ラベルに加え、「絞り込まない」と自由入力。
2. **assignee** — `@me` / 未 assign のみ / 絞り込まない。
3. **同時に扱う issue 数** — 1〜10 の整数、既定 5。これは**本当に同時に走る** — I3 が
   バッチ全体を dispatch してから待つ。**上限 10 は資源増幅に対する安全弁であり、
   要求されても上げない。**1 issue が worktree 1 つと worker 1 本を消費し、`review_mode=on`
   では倍になる。
4. **バッチ数の上限** — 数、または issue が尽きるまで。

`review_mode` / `phase_b` / `integration` は尋ねない。設定から解決し、その実行の間は固定
である。**どれが効いているかは開始前に伝える** — 実行の費用と成果の行き先が変わるからである。

### I2. claim の前に整合させる

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-issue-loop.ts" reconcile
```

`action`（`ok` か `abort`）と `reasons` を持つ JSON を表示する。**`reconcile` が `abort` を返したら実行を止める。**前回の実行が dispatched のままの issue を
残しており、その worker はまだ生きているかもしれない。lock を解放し、理由を見せて止まる。
state を手で消してはならない。

### I3. 1 バッチを claim し、1 件ずつ運ぶ

`fetch`（skill の `scripts/` にある `issue-fetch.ts` に、I0 が表示した `state_file` を `--state-file` として渡す）は `--limit` 件まで claim し、割り当てた `slug` 付きの JSON で返す。exit 3 は
「1 件も claim できなかった」、exit 4 は「尽きたと確認できなかった」であり、**どちらも
ループし直さずに実行を終える。**

**バッチは 3 パスで並列に走らせる。**まず全件を dispatch し、次に **1 回**で全件を待ち、
最後に 1 件ずつ finish する。1 件を最後まで運んでから次を始めると、**ユーザーが何を選んでも
issue は 1 件ずつしか走らず**、バッチの大きさが意味を失う。

パス 1、issue ごとに 1 回。title と body を依頼ファイルへ書き出してから:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${NUM:?set NUM, SLUG and REQ from the claimed issue}"
: "${SLUG:?set NUM, SLUG and REQ from the claimed issue}"
: "${REQ:?set NUM, SLUG and REQ from the claimed issue}"
# RUN is empty for the first issue and the run_id it printed for every later one.
node "$PLUGIN/bin/orca-issue.ts" --phase dispatch --issue "$NUM" --slug "$SLUG" \
  --request-file "$REQ" --run "$RUN"
```

**印字された `run_id` を控え、そのバッチの以降の issue では `RUN` にそれを設定する** — バッチ全体が
1 つの Run と 1 つの親メールボックスを共有するようにする。印字された `status_dir` も全部控える。
この端末が間に別の Run を起動していても、以降の issue はその Run に相乗りする。
dispatch に失敗した issue は既に `Failed` が付いて資源が残っている。次へ進み、
その issue をパス 2 から外す。

パス 2、バッチ全体で 1 回 — dispatch できた issue ごとに `--status-dir` を 1 つ:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-wait.ts" --status-dir "<status_dir 1>" --status-dir "<status_dir 2>" \
  --on-stall report
```

`--on-stall report` は、無人の実行が停滞で止まって尋ねるのを防ぐ。停滞したタスクは
`stall.json` と log に書かれ、待機は続く。人が戻ってきたら、`detected_at` を持つ `stall.json`
のタスクを Step 3 の終了コード 8 の手順にかける。

exit code の読み方は Step 3 のとおりであり、背景で走らせる理由もそこに書いてある。
exit 5 は**一部の失敗**であってバッチの失敗ではない。自身の `role=design` の行が
`succeeded` だった issue についてパス 3 へ進む。

パス 3、dispatch できた issue ごとに 1 回。merge するか pull request を作り、ラベルを遷移させる:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${NUM:?set NUM and SLUG from the issue you dispatched}"
: "${SLUG:?set NUM and SLUG from the issue you dispatched}"
# REPO is the owner/repo printed below when integration is pr, and empty when it is merge.
node "$PLUGIN/bin/orca-issue.ts" --phase finish --issue "$NUM" --slug "$SLUG" --repo "$REPO"
```

`integration` が `pr` のときは、Step 4 と同じ理由で **repository を実行全体で 1 度だけ**
解決し、これが表示したものを `REPO` に設定する。失敗したら repository を推測せずに止まる:

```bash
gh repo view --json nameWithOwner -q .nameWithOwner
```

**pull request を作る実行は issue を close しない。**各 pull request の本文に
`Closes #<N>` が入っているので、それがマージされたときに GitHub が閉じる。ここで閉じると、
pull request が却下されても閉じたままになる。それまで issue には `In review` が付いている。


exit 1 はその issue を運べなかったことを意味する。ラベルは既に `Failed` へ動いて
おり、**その資源は意図して残されている。**次の issue へ進む — 1 件の失敗は他の件について
何も言っていない。

`integration` が `pr` で、その issue のパス 3 が exit 0 だったら、パス 1 がその issue に表示した `status_dir` を `SD` に入れて、`cleanup` のモードを当てる。Step 4 の同じ呼び出しと同じに動く:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the status_dir pass 1 printed for this issue}"
node "$PLUGIN/bin/orca-cleanup.ts" auto --status-dir "$SD"
```

### I4. バッチの間

issue ごとに何が起きたかを報告し、次のバッチを claim する。バッチ上限に達したとき、`fetch` が
何も見つけなかったとき、exit 3 または 4 のときに止める。**最後に lock を解放する:**

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-issue-loop.ts" release
```

そのうえで、実行が生んだ `status_dir` のうち残っているものすべてについて Step 5 へ進む（パス 3 の `auto` は片付けたものを消す）。`orca-cleanup.ts plan` は Run ごとに 1 回、その `run_id` を印字した残りの `status_dir` をすべて渡して呼ぶ — `plan` は Run の混じった一覧を拒む。片付けは手書きの dispatch と同じである — 判定し、ユーザーが承認し、承認されたものだけを消す。

## Step 1: 依頼を書き出す

dispatch するのは一度に 4 タスクまでとする。4 タスクは既に 4 本の agent セッションであり、
Step 6 がタスクごとに 1 問尋ねるが、`AskUserQuestion` が受け取れる質問は
最大 4 問である。ユーザーがそれ以上を望むときは、タスク件数と起動するセッション本数を示し、
4 を超える前に明示的な同意を得る。

**分けるだけで、設計しない。**依頼をタスクに分けることが、親が中身について下す唯一の判断である。
`superpowers:brainstorming` を自分で呼ばず、要件についてユーザーに尋ねず、タスクを形作るために
コードを調べない — `brainstorm` で起動した worker が、それを `ask_via` に従い、自分の端末かあなた経由でユーザーと行う。
分け方そのものが不明なときは、分け方だけを尋ねる。

worker は依頼をファイルから読む。逐語で写し、要約しない。要約するとユーザーが実際に
出した指示が失われる。これはタスクごとに 1 回行い、タスクごとに固有の slug と固有の
依頼ファイルを与える。

```bash
SLUG=<lowercase, digits and hyphens, 1-30 chars>
REQ=$(mktemp)
# Use the coding environment's file-write tool to write the user's request verbatim to "$REQ".
# Do not use a shell heredoc: a request may contain REQUEST (or any delimiter) on its own line.
printf 'request_file=%s\n' "$REQ"
```

表示された `request_file` path を file-write tool へ渡す。shell 変数は tool call を跨がないため、
Step 2 を別 call で実行するときは、その正確な path を `REQ` へ設定する。

**続けて、dispatch ごとに 1 回、前の dispatch が残したものを片付ける。**前の dispatch が `cleanup=pr_merged` で記録したタスクを、その pull request が merge されていればここで片付ける。ほかのものには触らない:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-cleanup.ts" sweep
```

それぞれの pull request の状態と head のコミットを `gh` で読み、`MERGED` のものだけを、Step 4 の `auto` と同じ規則に 1 つ足して片付ける: 手元のブランチが pull request の head のコミットにあれば、origin からブランチが消えていても保存済みとみなす。open や closed の pull request、`gh` が読めないもの（`could not read <url>; left as is`）、origin にも無く head のコミットとも違う手元のブランチ、Step 5 のほかの条件で残すものは、そのまま残す。何も尋ねず、何が見つかっても exit 0 で終わる（2 は呼び出しの誤りだけ）ので、この dispatch を止めることはない。何を消して何を残したかをユーザーに 1 行で伝え、Step 1b へ進む。

## Step 1b: 各タスクの取りかかり方を尋ねる

**`--light` と `--chat` は、この段の答えを 1 語で済ませる。**依頼に「orca light」「orca chat」とあるときも同じである。その dispatch の
タスクはどれも「Simple」で、pull request なしで直接 merge する。`--light` は依頼 1 つで終わり、`--chat` は続けて頼める。両方あれば `--chat` が勝つ。進め方・取り込み方・`ask_via`・マシンは尋ねない。下の `current-branch` の block は
実行する。そのあと Step 2 へ進む:

- このマシンでは `WEIGHT=light`、`INTEGRATION=merge`、`ASK_VIA` に設定の `ask_via` を使い、`--light` なら `--light-mode once`、`--chat` なら `--light-mode rounds` を足す。
- 遠くのマシンを使うのは、依頼がその名前を挙げたときだけである。下の `machines` の block を実行し、仕事を受けられないマシンは
  そこに書いたとおり断り、遠くのマシン用の block に、同じ `--light-mode` と `--integration merge` を足す
  （`--chat` なら `--light-mode rounds --integration merge`）。
- 同じ依頼の中でユーザーが言ったことが勝つ。たとえば merge ではなく pull request にする場合である。

どちらも何も保存せず、設定の値も変えない。付いていなければ、この段の残りを行う。

**Step 2 より前にタスクごとの進め方を尋ねる。**依頼にすでに「分けて」とあれば、そのタスクは `divide` を選ぶ。設定値は推奨として使う。

何かを尋ねる前に、終わった作業がどのブランチへ戻るかを調べる。それはこの checkout が今いるブランチで、
**親は checkout を切り替えない**:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-state.ts" current-branch
```

`branch=<name>` を表示する。作業は `<name>` へ戻ると利用者に伝え、別のブランチにしたいときは
checkout を切り替えてからやり直すよう案内する。exit 1 は checkout がどのブランチにもいない（detached HEAD）
ということである。そう伝え、作業を戻したいブランチを checkout するよう頼んで、止まる。

続いて、遠くのマシンがタスクを受けられるかを調べる。遠くのマシンで動かせる進め方は一部だけなので、
進め方より先に行う:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-state.ts" machines
```

`remote=off` なら、マシンについては何も尋ねず、下の設定値へ進む。`remote=broken reason=<理由>` なら、理由を 1 行で
ユーザーに伝えて同じように進む。`remote=on` なら、続けて `repo=`、`pushed=<yes|no> local=<sha> origin=<sha|none>`、
設定したマシンごとの 1 行 `machine=<environment id> reachable=… repo=… workers=… free_memory_mb=… max_workers=…
room=… light=… configured=… speed=… name=<名前>` を表示する。`max_workers` はそのマシンで同時に動かす worker の最大
（Dispatch Panel で変えられる）、`room` は今あと何個入るかを表す。マシンの行が無ければ同じように進む。`-` は値を読めなかったことを
表し、0 ではない。

仕事を受けられないマシンは候補に出さない。理由を 1 行で伝え、直し方があればそれも伝える:

- `pushed=no` → 遠くのマシンはどれも使えない。遠くの作業は origin のブランチから始まるからである。両方の SHA を見せ、
  先にブランチの push が要る（origin が進んでいれば先に pull）と伝える。`origin=none` は、origin にそのブランチが無いか、
  origin を読めなかったことを表す。親は push しない。ユーザーが push したら、この block をもう一度実行する。
- `reachable=no` → いま Orca がそのマシンにつながらない。
- `repo=missing` か `repo=unverified` → そのマシンにこのリポジトリの checkout が記録されていないか、その origin を
  読めなかった。`--setup` か `make setup <name>` で設定する。
- `light=missing:<agent>` か `configured=missing:<agent>` → そのマシンにその agent が無いので、その進め方のタスクには
  出さない。両方足りなければ全く出さない。そのマシンに入れたあと、マシンを保存し直す（S2b）。
- `room=0` → いまそのマシンは埋まっている。依頼がそのマシンを名指ししているときは断らず、動いている worker の数と
  `max_workers` を伝え、それでも起動するかを尋ねる。

**`pushed=yes` で、`reachable=yes` かつ `repo=ready` で、`room` が 0 でなく（`-` は不明なので候補に含める）、2 つの進め方の少なくとも一方の agent がそろったマシンが 1 台以上あれば、
タスクをどこで動かすかを、単独の `AskUserQuestion` で尋ねる。**1 問の中に割り当て案を置き、全タスクのマシンの名前と、
各マシンの `workers`・`max_workers`・`room`・`free_memory_mb` を示す。1 台に `room` より多い worker を案に置かない
（タスクは役 1 つごとに worker を 1 つ起こす）。依頼が、分けて回すことや先に相談することを求めているタスクは、案では
このマシンに置く。遠くのマシンのタスクは「Simple」か「設定どおり」だけで、成果は pull request で（`remote_integration` が `merge` なら直接 merge で）届くことも、この質問の中で伝える。答えは「案のとおり」と「全部このマシン」の 2 つで、変更は自由入力で受ける。これらの値は
案の材料でしかなく、`workers` にはほかの人がそこで起こした agent も入る。決めるのはユーザーで、あとからタスクを
待ち行列に入れたり別のマシンへ移したりするものは無い。

遠くのマシンに振ったタスクは、次の 3 つが違う:

- 進め方は「Simple」か「設定どおり」で、この 2 つだけを出す。自由入力でそのタスクに別の進め方や
  `--design-mode brainstorm` を頼まれたら、遠くのマシンでは動かせないと理由を言って断り、そのタスクを尋ね直す。
- 成果は設定の `remote_integration` のとおりに届き（既定は pull request）、worker は誰にも質問しない。ユーザーがもう一方を
  望んだら、そのタスクの Step 2 に `--integration merge` か `--integration pr` を足す。下の取り込み方と `ask_via` の問いは、このマシンのタスクにだけ
  効く。尋ねるときにそう伝え、全タスクが遠くのマシンに行くなら尋ねない。
- `speed` がそのタスクの起こす役（Simple のタスクなら `light`）を挙げていれば、Codex の速度は設定の `service_tier` ではなく、
  そのマシンの Codex の設定に従うと伝える。

まず設定値を読む。これが表示するものの `design_mode`・`review_mode`・`phase_b`・`roles`・`light`・`integration`・`ask_via` がそれである:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/skills/orca-team-dispatch-task/scripts/config-resolve.ts"
```

続いて、タスク名を質問文に入れ、どう進めるかをタスクごとに 1 問の単一選択で尋ねる。下の取り込み方と
`ask_via` も同じ `AskUserQuestion` 呼び出しで尋ねる。1 回につき 4 問までなので、最初の呼び出しでは 2 タスクを扱う。
残りは別の呼び出しで、1 回に最大 4 タスクずつ尋ねる。遠くのマシンに振ったタスクの答えは「Simple」と「設定どおり」だけである。

「Simple」の選択肢は、訳さずに `Simple` と表示する。利用者が「light」や「軽め」と言ったときも同じ答えとして扱う。旗と設定の値は `light` のままである。

| 答え | `WEIGHT` | 起動する worker | 進み方 |
|---|---|---|---|
| Simple | `light` | `roles.light` の組で 1 人 | 方針を記録してすぐ作る。レビューは付かない |
| 設定どおり | `configured` | 設定で起動する役 | 計画、レビュー、実装、レビューの順に進む |
| 相談してから | `discuss` | 同じ役 | worker が先にユーザーと論点を詰め（`superpowers:brainstorming`）、設定どおりに進める |
| 設計だけ | `design-only` | `design` と、`review_mode=on` ならそのレビュー役 | 計画を書いて止まる。実装はあとで起こせる（Step 3.5） |
| 子が分けて回す | `divide` | 子（進行役）の `design` と、`review_mode=on` なら `design_review` | 分け方の承認を得て、孫タスクごとに設定どおりの役を回し、成果を 1 本のブランチにまとめる |

上のコマンドの出力から、**設定どおり**で起きる役と人数を伝える。ユーザー自身の言葉に合う選択肢を勧める。
判断できる言葉が無ければ、設定の `design_mode` が `brainstorm` のときは **相談してから**、それ以外は **設定どおり** を勧める。

自由記述の答えでは組み合わせも受け付ける。いちばん近い `WEIGHT` を選び、そのタスクの Step 2 に違う旗だけを加える。
`design-only` に `--design-mode brainstorm` を添えると相談してから計画で止まり、`light` に `--review-mode on` を添えるとレビュー役が増える。明示した旗が重さの既定に優先する。

**Simple のタスクは、続けて頼める。**`light_mode=rounds` では、worker は終わらずに、結果を報告して次の依頼を待つ。ユーザーの言葉がそれを求めていれば（見てから続けて頼みたい、など）、そのタスクの Step 2 に `--light-mode rounds` を足す。設定が `rounds` でも 1 回で終えたいときは `--light-mode once` を足す。「Simple」の選択肢を示すときに、どちらになるかを伝える。`--review-mode on` とは組み合わせられない。このマシンでも遠くのマシンでも使える。

依頼の言葉から規模を判断する。別々に確かめられる仕事がいくつもある大きなタスクには、4 択のうち「Simple」の代わりに「子が分けて回す」を出す。表示されない選択肢も自由入力で選べる。依頼に「分けて」とあれば、そのタスクの進め方は尋ねずに `divide` を選ぶ。先に相談するなら `--design-mode brainstorm` を添える。コード調査と分け方の提案は子（進行役）が行い、ユーザーが承認する。

**同じ呼び出しで、完了した成果の取り込み方も尋ねる。**`cmux-team-dispatch-task` の Step 1e
と同じ尋ね方である。単一選択の質問を 1 つ足し、答えは 2 つ: **Wait and merge** — 全タスクの
完了を待ち、各ブランチを dispatch したときのブランチへ merge する — と **PR per task** —
各タスクのブランチを push し、代わりに pull request を作る。設定済みの `integration` を推奨と
して示す。上の質問と同じく毎回尋ねる。設定は推奨であって、質問を省く理由ではない。

答えは、このマシンで動かす全タスクに共通である。`INTEGRATION`（`merge` か `pr`）として保持し、
Step 2 でそのどれにも渡す。

**同じ呼び出しで、`brainstorm` のタスクがどこで質問するかも尋ねる。**2 つの答えを持つ単一選択の質問を
1 つ足す: **各 worker の端末** — worker は質問と、書いた spec のレビュー依頼を自分の端末に書いてそこで待つので、
各タスクにはその端末で答える — と **親経由** — worker は `orchestration ask` で尋ね、待機が終了コード 6 で
抜けて、ここで取り次ぐ。設定の `ask_via` を推奨として示す。答えは `ASK_VIA`（`terminal` か `parent`）として
持ち、Step 2 でこのマシンの全タスクに渡す。この答えはレビューの上限の質問と、分け方の承認を求める場所も決める。

各タスクの答えは `WEIGHT` として Step 2 に渡す。

**`--issue` は Step 1b を持たない。**無人実行には尋ねる相手が居ないので、`design_mode` は
設定から取り、`brainstorm` は `plan` へ落とす。`integration` は設定の値をそのまま使う。Issue は 1 本のタスクで実行する。

## Step 2: 開始

これをタスクごとに 1 回実行する。**最初の呼び出しが Run を作って `run_id` を印字し、以降の
呼び出しはその同じ `run_id` を `--run` で渡す。こうして全タスクが 1 つの Run と 1 つの親
mailbox を共有する。**並列にではなく、順番に呼ぶ。この端末が間に別の Run を起動していても、以降の
呼び出しはその Run に相乗りする。渡された Run をこの端末が coordinate していなければ、何も作る前に拒否する。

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

遠くのマシンに振ったタスクでは、代わりに次の block を、同じ順番の中で、同じ `run_id` を渡して実行する:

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

`--ask-via` は付けない。遠くでは `parent` に固定である。`--integration` は、ユーザーがこのタスクに `remote_integration` と違う届け方を選んだときだけ
付ける。設定の `integration` は遠くでは効かず、違えば起動が 1 行でそう言う。
worktree は origin のブランチから始まる。起動は、記録したマシンの設定と push と、マシンにつながるかをもう一度確かめる。`nothing was created` と言って断ったら、
理由をユーザーに伝え、そのタスクをどこで動かすかを尋ね直す。このマシンに移すなら、Step 1b の取り込み方と `ask_via` の
問いを、まだ尋ねていなければ先に尋ねる。

`--objective` は依頼そのものの言葉から取る。成果を名指すだけで、先に詰めるべき設計ではない。

shell 変数の `WEIGHT`・`ASK_VIA`・`INTEGRATION`・`RUN` は tool call を跨がない。この call の中で Step 1b の答えを設定し、2 タスク目からは最初に表示された `run_id` を使う。
起動時の進め方、取り込み方、質問先は `workers.json` に記録される。`--resume` と `--phase exec` はその記録を引き継ぐ。
表示された全タスクの `status_dir` と、1 つの `run_id` を控える。Step 3、Step 4、Step 5 はその値を使う。

exit 1 はそのタスクの worker が起動しなかったことを意味する。メッセージに resources are KEPT と
あれば Task はすでに実在する。何も削除せず、表示された inspection コマンドを実行する。すでに
起動済みのタスクは影響を受けない。通常どおり Step 3 で待つ。

起動が、そのタスクの reviewer を起こしたあと `design` を起こす前に失敗したときは、status dir が
既にあるので Step 2 は同じ slug を拒否する。代わりに
`node "$PLUGIN/bin/orca-start.ts" --slug "$SLUG" --resume` で続きから起動する。進め方を記録していない 3.32.0 以前のタスクでは、従来どおり `--design-mode` に最初の値を渡す。
記録済みの依頼と Run を使い、まだ dispatch の無い役だけを起こす。`design` に dispatch があれば拒否する。

このマシンでの起動は、失敗しても worker が生きていることがある。exit 1 のメッセージが `dispatch=<id>` を
名指ししているとき、または `worker-start did not report ready` と言っているとき（受け取った
dispatch id を印字せずに記録している）、その worker は共有 mailbox へ完了を送りうる。その
タスクの status dir、すなわち `<repo root>/.dispatch/<slug>` を、それでも Step 3 の待機集合へ
加える — ただし id が実際に `workers.json` へ届いている場合に限る（上記の 2 つのメッセージは
いずれも届いている）。メッセージが代わりに dispatch id を記録できなかったと言っている場合、
id は stderr にしか無いので、そのタスクの dir を加える前に自分で `workers.json` へ書き込む。
そうしないと待機全体が起動時点で `the dispatch identity is incomplete` として失敗し、兄弟
タスクも道連れになる。外すと batch 全体が止まる。待機は知らされていない dispatch のメッセージを
処理できず、兄弟タスクの成果がすべてその後ろで滞る。

メッセージが `worker-start did not report ready` と言っているときは、そのタスクを Step 2 や
Step 3.5 で起動し直さない — タスクがその dispatch を既に持っているので、どちらも拒否する。Step 3 の
回復の block のとおり、その役について `orca-recover.ts` を実行する。Orca がその worker を `failed` か
`stopped` と報告していれば、失敗した起動がまだ持っている端末を release し、同じ Task と worktree に
replacement を起こす。Orca が代わりに `start_unknown` と報告していれば、その worker の画面の最後の
数行を出して何も変えない。`--adopt` と `--restart` のどちらにするかは、Step 3 のとおりユーザーが選ぶ。

メッセージが、codex がフォルダの信頼を求める画面（`Trust this folder?`）で止まった
（`agent-trust-workspace`）とも言っているときは、先にフォルダを信頼する — その画面で信頼するか、
出力された 2 行を `~/.codex/config.toml` に足す — そのあとで回復する。codex はその信頼を
repository の本体の checkout に記録するので、以後の worktree は尋ねられずに起動する。

遠くのマシンでの起動が終わらなかったときは、上の 3 段落の代わりにそのメッセージに従う。場合は 2 つある。

- `continue with: <コマンド>` と出た: 起動の途中でマシンが切れたときのように、dispatch が返らなかった。待機は dispatch の無い役を
  断る（exit 2 で、同じことを言う）ので、そのタスクは Step 3 の待機に入れない。マシンにまたつながったら、出力されたコマンドをそのまま実行する。その起動が
  終わってから、はじめてタスクを待機に加える。続けずにやめるなら、もう走っている役ごとにメッセージが出す `orca-stop.ts` の
  コマンドを実行する。もう走っている役は、この Run へメールを送り続ける。どちらかをするまで、そのメールはほかのタスクの待機を
  exit 1 で止め、待機は 2 つの方法をもう一度言う。役を止めたあとは、待機はそのメールを読み流す。
- 役を止めるように言った: dispatch は返ったが、worker の準備ができなかった。出力された `orca-stop.ts` のコマンドを、その役の分と、
  そのタスクでもう走っている役の分の全部について実行してから、別の slug でタスクを起こし直す。`orca-recover.ts` は遠くの役を
  置き換えない。codex の信頼の 2 行は、そのマシンの `~/.codex/config.toml` に足す。

## Step 3: 待つ

**完了は 2 相で行い、この待機が親側の半分を担う。**worker は自分で done を報告しない。
nonce を載せた `merge_ready` で成果を差し出して待つ。待機は成果が実際に在るかを確かめ —
計画役なら計画、作る役なら `result.md`、reviewer なら `VERDICT:` 行 — 同じ dispatch へ
`completion-accepted:` か `completion-remediation:` を返す。worker が報告して `worker_done`
を送るのはそのあとである。

**reviewer も検査の例外にしない。**例外にすると findings が正式になる時点が未定義になり、
findings が欠落しても誰も気づかない。

このために追加で走らせるものは無い。下の待機がその中で行う。

先にユーザーへ伝える。worker が終わると、この skill はメッセージを acknowledge する前に
その端末を retain する。ここでは何も解放しない。端末、worktree、dispatch 記録はいずれも、
Step 5 が削除してよいものを判定し、Step 6 がユーザーへ尋ねるまで残る。ただし dispatch が
`cleanup=pr_created` か `cleanup=pr_merged` を記録していれば、pull request が保存済みのタスクは、
Step 4 の `auto` か後の dispatch の `sweep` が尋ねずに片付ける（Configuration を参照）。保持は意図的である。
後段の stage が同じセッションへ review の指摘を送り返すためである。

1 回の呼び出しで全タスクを待つ。タスクは 1 つの Run と 1 つの親 mailbox を共有するので、
1 度の drain ですべてが settle する。`--status-dir` をタスクごとに 1 つ渡す。設計だけのタスクも待機の対象に含め、あとで起こした実装役の通知を拾えるようにする。

```bash
# One --status-dir per task, in Step 2's order. Repeat the flag for every further task.
node "$PLUGIN/bin/orca-wait.ts" --status-dir "<task 1 status_dir printed by Step 2>" \
                               --status-dir "<task 2 status_dir printed by Step 2>"
```

**背景で走らせる。前景で呼ばない。**最長 24 時間待つ（`--max-waits` の既定 288 × 5 分）
ので、自分のシェル呼び出しはそのはるか手前で打ち切られる。打ち切られても失われるものは
無い（batch を処理し切るまで ack しない）が、居ない間はだれも worker に答えていないので、
その都度また起動する。

**この待機を起動し直す者は居らず、止まったことを知らせる者も居ない。**最大 24 時間
常駐するので、この実行とは無関係な理由でホストに止められうる — 2026-09-11 に 2 回観測した。
worker 自身のテスト実行がマシンを埋め、ハーネスがメモリを取り戻すために待機を停止した。
起動し直すのは常に安全である。batch は処理し切るまで ack されない。誰か待っているかを
知るには、待機が見ているタスクごとに残す鼓動を読む:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
node "$PLUGIN/bin/orca-state.ts" wait-stamp --status-dir "$SD"
```

`age=<秒>s window=<秒>s` か、`no wait has ever stamped this task` を表示する。

age が 3 窓を超えていれば、そのタスクの worker には誰も答えていない。同じ `--status-dir`
の組で待機を起動し直す。`orca-recover.ts` も何かを判断する前に同じことを言うので、
「worker を失った」と「待機を失った」を取り違えずに済む。

ホストが止め続けるなら、待機を監視下から切り離せる。**ただし意識して選ぶこと** —
一方の失敗をもう一方の失敗と取り替えているからである:

```bash
setsid nohup node "$PLUGIN/bin/orca-wait.ts" --status-dir "<task 1 status_dir>" \
  --on-stall report >> "$SD/wait.log" 2>&1 < /dev/null &
```

切り離した待機は生き残るが、**その exit code は誰にも届かない。**効くのは終了コード 6 で
ある。人へ質問した worker は、誰かが `wait.log` を読んで答えるまでブロックしたままになる。
続けて頼むタスクを含む待機は、報告のたびに終了コード 10 でも終わるので、切り離さない。
そのログを見に行くつもりがあるときだけ切り離す。
`--on-stall report` を渡すのは、渡さないと停滞が誰にも見えない exit 8 で待機を終わらせ、
それ以降どの worker の完了にも誰も答えなくなるからである。`report` なら停滞は `wait.log` に
書かれるだけで済む。

**`phase_b` が on のとき、`exec` はまだ誰も起こしておらず、起こすのは Step 3.5 だけである。**
**この待機を走らせたまま** Step 3.5 へ行き、そのあと下の exit 表へ戻る。それより先に、この待機から
見える worker が全員決着したら、待機は 9 で返り、`exec` が起動されていないタスクごとに
`unstarted_role` の行を出す。ほかのタスクがまだ働いている間は返らず、
`exec of <slug> has not been started` を 1 回だけ log に出して待ち続ける。

走っている間、outcome の収集のほかに 2 つのことをする。`merge_ready` ごとに受理か差し戻しを
返し、**その worker の端末へ 1 行入力する**。後半は飾りではない — Orca のメールボックスに
入れたメッセージは、ターンを閉じた worker を起こさないので、**だれも読まない返事はその
dispatch を永久に止める**。同じ理由で、完了の返事を待ったままの worker には 30 分ごとに
同じ 1 行を打ち直す。働いている worker には打たない。

| Exit | 意味 | すること |
|---|---|---|
| 0 | すべての worker が成功を報告して完了 | 各タスクの `$SD/roles/design/result.md` を読み、ユーザーへ伝えて全タスクを Step 4 へ進める。`planned_task` の行に載ったタスクは Step 4 の設計だけの段落へ進む |
| 5 | 1 件以上の worker が失敗を報告 | 各 `result.md` を読み、どのタスクがなぜ失敗したかを伝える。Step 4 へ進めるのは成功したタスクだけで、Step 5 は全タスクに行う。**失敗したタスクを merge しない** |
| 3 | まだ実行中 | 進捗を報告してから、同じ `--status-dir` の組でもう一度呼ぶ |
| 6 | worker が `orchestration ask` で人へ質問し、回答待ちでブロックしている — `ask_via=parent` のとき、または指示されていないのにその方法で尋ねた worker | 質問を、待機が出力した `open <role>'s terminal with:` のコマンドと一緒にそのままユーザーへ取り次ぎ、待機が出力した `reply` コマンドに回答を入れて実行し、同じ待機をもう一度走らせる。失敗ではない。worker は reply で再開する |
| 8 | あるタスクが 2 時間進んでおらず、そのどの役も人を待っていない（Orca 自身の観測でも `awaiting-user.json` でも） | 何も止めていない。下の停滞時の手順に従う: 各役の端末に何が出ているかをユーザーに見せ、1 回尋ね、選ばれたことを実行し、同じ待機をもう一度走らせる |
| 9 | 段の終わり: 起動した worker が全員決着し、`unstarted_role` の行のタスクにはまだ `exec` が無い（`phase_b=on`） | 失敗ではなく、まだ何も merge していない。`unstarted_role` の行が名指しするタスクごとに Step 3.5 へ行き、そのあと設計だけのタスクを含む同じ `--status-dir` の組で待機をもう一度走らせる。`planned_task` は Step 4 の設計だけの段落に従って扱う。`exec` が決着すれば 0 か 5 で返る。`exec` に既に dispatch が在るとして Step 3.5 が拒否したら、その間に起動されている: 待機をもう一度走らせる |
| 10 | 続けて頼むタスクが 1 回分の結果を報告した（`round_ready` の行が 1 つずつ） | 終わったものも失敗したものも無い。行ごとに下の「続けて頼むタスク」に従う。ほかのタスクに答え続けられるように、行を読んだらすぐ同じ待機をもう一度走らせる |
| 4 | worker が停止・失敗した、または待機が依存する Orca 呼び出しを検証できない | 調べてユーザーへ伝える。何も削除しない。retention または acknowledgement が完了していないので canonical wait を再実行し、batch を手で復旧しない。完了を負ったまま worker が失われた場合は、下の回復の節を見る |
| 1 | batch がこの版で扱えないメッセージを含む、または outcome が記録と矛盾する | acknowledge していない。手動 acknowledge はせず、下のとおり確認する |

`ask_via=terminal` の worker（`brainstorm` の design、分け方の承認を求める子（進行役）、レビューが上限に達した役）は自分の端末で尋ねるので、その質問がこの待機に届くことは無い。
待機は質問ごとに 1 回、`<role> of <slug> is waiting for an answer in its terminal <handle>` を log に出し、
その端末が記録されていれば続けて `open <role>'s terminal with: <command>` を出す。
終了コード 3 で進捗を報告するときは、どの端末がユーザーの答えを待っているかを伝え、そのコマンドを渡す。答えを待っている
worker には何も打ち込まない — worker へ打ち込む行はすべて `orca-wake.ts` を通り、それはその worker の
`awaiting-user.json` がタスクの worker が最後に書いたものである間は打つのを拒む。その間に送られたメッセージ
（`review-skipped:` など）は、worker が読むまでメールボックスで待つ。

**どの worker がどこで動いているかをユーザーに見せる。**Step 2 が全タスクを起動し終えたとき、および終了コード
3・6・8 で進捗を報告するたびに、全役の端末の表を 1 つ出力し、出力されたとおりにユーザーへ見せる:

```bash
# One --status-dir per task, in Step 2's order. Repeat the flag for every further task.
node "$PLUGIN/bin/orca-state.ts" terminals --status-dir "<task 1 status_dir printed by Step 2>" \
                                          --status-dir "<task 2 status_dir printed by Step 2>"
```

1 行は 1 タスクの役 1 つである: タスクの slug、issue モードならその issue 番号、役、agent と model、状態
（止めた、端末で答えを待っている、または最後に報告した status）、Orca でその役の端末を前面に出す
`terminal switch` コマンド（ペアリング済みサーバーの役には `--environment` 付き）。遠くのマシンのタスクでは、役の列に
そのマシンの名前も出る。進捗を報告するときもマシンの名前を伝える。端末が記録されていない役には
コマンドを出さない。表は handle を推測しない。Orca には端末を開くリンクが無いので、ユーザーはこのコマンドで
そこへ飛ぶ。実行するのはユーザーが切り替えを頼んだときだけにする: ユーザーが見ている端末を変えてしまうため。
表は読むだけで、何も書かず、Orca へも何も打たない。

終了コード 6 では何も壊れていない。worker が `orchestration ask` を使っており、人が
この親を通して答えるまでブロックする — 動かせるのは回答だけである。出力された質問を
そのままユーザーへ見せて尋ね、出力された `orchestration reply --id <message id>` に
回答を入れて実行する。そのあと同じ待機をもう一度走らせる。一度取り次いだ質問は処理済み
として扱うので、batch が流れてその worker の完了が処理される。手で acknowledge しては
ならず、ブロックを失敗として扱ってもならない — worker は生きて待っている。

終了コード 8 でも何も止めていない。待機が、worker の書くもの — status、result、完了の記録、
spec、計画、レビューのファイル、worktree のファイルと commit — が `--stall-after-min` 分（既定 120）
変わらず、しかもどの役も人を待っていないタスクを見つけたということである。**worker は自分から
待機をやめない**ので、詰まったタスクに気づけるのはここだけであり、**何かを止めるかどうかは
ユーザーが決める。親が決めてはならない。**

待機が出力した `stalled_role` の行ごとに、その端末の今の表示を読む:

```bash
: "${TERM_HANDLE:?set TERM_HANDLE to the terminal= value of one stalled_role line}"
"$ORCA_BIN" terminal read --terminal "$TERM_HANDLE" --screen --json
```

遠くのマシンの役では、上の表のその行にある `--environment` の値を付ける。handle はそのマシンの Orca のものだからである。
`reachable=no machine=<名前>` で終わる行の端末は、そのマシンが戻るまで読めないことがある。そう伝える。

`unstarted_role` の行は、成果を載せる役なのに起動されていない役を名指しする。`exec` なら、
そのタスクで Step 3.5 が飛ばされたということである。そのタスクについては尋ねず、Step 3.5 へ行き、
そのあと同じ待機をもう一度走らせて `exec` の完了に答えられるようにする。

各タスクがどれだけ止まっているかと、各役の画面の最後の数行をユーザーに見せ、1 回の
`AskUserQuestion` で尋ねる: 停滞したタスクごとに `multiSelect` の質問を 1 つ置き、選択肢は
**Keep waiting** と、そのタスクの `stalled_role` の行の役 1 つずつ。1 回の呼び出しに入る質問は
最大 4 つで、停滞したタスクが 4 つを超えたら残りは別の呼び出しで尋ねる。行に
`reachable=no` とある役は選択肢にしない。マシンにつながらない間、停止は何もしないからである。全部の役がそうであるタスクの
選択肢は、マシンが戻るまでの **Keep waiting** と **End the wait** の 2 つである。待機を終えると、すべてのタスクを待たなくなる。
だから、ほかに待つものが無いときにだけ勧める。ユーザーに尋ねている
あいだ待機は走っていないので、起動し直すまでどの worker の完了にも誰も答えない。**Keep waiting**
だけが選ばれたタスクは、停滞の時計を数え直す:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the status_dir= value of the stalled task line}"
node "$PLUGIN/bin/orca-stop.ts" --status-dir "$SD" --snooze
```

ユーザーが止めると選んだ役ごとに、`ROLE` をその役にして 1 回ずつ実行する:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the status_dir= value of the stalled task line}"
: "${ROLE:?set ROLE to one role the user chose to stop}"
node "$PLUGIN/bin/orca-stop.ts" --status-dir "$SD" --role "$ROLE"
```

これは先に停止を記録するので、待機はその役を失われた worker として報告せず `outcome=stopped` として
決着させ、`orca-recover.ts` もその役に触らない。そのうえで Orca に worker を終わらせる: Orca がその
worker を決着済みと報告していれば `orchestration worker-release`（出力を保存してから閉じる）、そうで
なければ `orchestration worker-stop`（dispatch を fence し、その worker の端末だけを閉じる）。端末を
直接閉じることはしない（`terminal close` を使わない）— 手で閉じた端末は `retained` / `retainedReason: user_takeover` の記録のまま
残り、どの release でも消えず、Run 全体の Step 5 を止める。停滞の時計も数え直す。reviewer を止めると、
レビューされる側の worker にレビュー無しで進むよう伝える。その成果は無レビューになり、Step 4 の
gate が今までどおり働く。既に終わった reviewer も、レビューされる側の worker が待っている間は行に
載る — verdict を届けられずに終えた reviewer は、その worker を待たせたままにするからである。それを
止めると、その worker に進むよう伝える。`design` か `exec` を止めると、その reviewer にもうレビュー
するものが無いと伝えるので reviewer は終わり、タスクは失敗する。持ち帰らず、Step 5 へ回す。exit 1 は、
役のマシンにつながらなかった・停止を記録できなかった・worker の状態を読めなかった・端末が閉じたことを Orca が確かめられなかった、
のいずれかを表し、どれかはメッセージが言う。停止を記録できた役は止めたままになる。ユーザーへ伝える。
Orca が残した端末をどうするかは Step 5 が決める。そのあと同じ待機をもう一度走らせる。

**判断の根拠は exit code であって出力の文字列ではない。**集約行の前に、待機は
`task=... role=... dispatch=... status_dir=... outcome=...` の行を**起動した役ごとに 1 行**
印字するので、レビュー中のタスクは 2 行を持つ。一部だけ失敗したときは、それらの行に両方の
outcome が同時に現れる。どのタスクが失敗したかを名指しするためにその行を使い、成功判定を
出力中の `outcome=` の検索で行ってはならない。

**タスクの結末はその `design` の行である。**reviewer が失敗したのは「レビューが付かなかった」
のであって成果が失われたのではないので、それだけでタスクを失敗にはしない。起きたときは
隠さずに言う — その行はすぐそこに出ている。

exit 1 では **自分で `--ack` を実行しない**。まず error を読む。batch を acknowledge することは、その
batch の全メッセージを処理したという宣言である。この batch は処理できていない。この版が扱えない
メッセージ型を含むか、outcome が既にディスクへ記録された内容と矛盾しているか、受理された `worker_done` が
1 つも無い dispatch について Orca が拒否した `worker_done`（`_orcaLifecycleRejection`）を含むかのいずれかである。
拒否通知でも、その dispatch が決着済みか置き換え済み（superseded）であるか、受信箱にその dispatch の
受理された `worker_done` があれば（同じ batch でも後ろの batch でもよい。後ろは待機が `--peek` で読む）、
止まらずに読み飛ばす。
worker が `worker_done` を送らずにターンを終えたときに Orca が自分で出す `escalation`（「Worker stopped [on an error] without reporting」）もこれに当たらない。dispatch は開いたままなので、待機は1 行出して batch ごと acknowledge し、待ち続ける。そのあと黙ったままの worker は停滞の判定（exit 8）が知らせる。ユーザーが止めた遠くのマシンの役なら、その行は止めた役だと言う。
worker が Run 宛てに送る `status` の知らせ（依頼者から追加の依頼があった、など）もこれに当たらない。待機は件名と本文を表示して batch ごと acknowledge し、待ち続けるので、待機が戻ったらユーザーに伝える。
followUp の dispatch からの message もこれに当たらない。Orca は、もう終わった dispatch に `status` が届くと、同じ worktree に新しい worker を起こして followUp の dispatch を作る。待機は `followUpOf` を辿って役に結び付け、`workers.json` のその役の `follow_ups` に記録し、1 行出して読み流す。結末はその役自身の dispatch が運ぶ。受理がすでに記録されている `merge_ready`（`completion.json` が同じ nonce で `accepted` か `settled`）には待機は返事をしない。その 2 度目の返事が followUp を起こすからである。
待機は自分の Run のメールだけを読む（`check --run <run_id>`）ので、同じ親端末から起動した複数の Run が互いの batch を取り合わない。それでも Orca が別の Run の batch を返したら、待機はそれを最初の status dir に `foreign-batch-<run_id>.json` として残し、exit 1 で止まる。そのファイルをその Run の status dir の `pending-batch.json` へ移し、その Run の待機を実行する。
この待機に入れていない遠くのマシンのタスクからのメールは、送った役をユーザーが止めたか、その役がもう決着していれば、1 行出して読み流す。エラーが代わりに、この Run のうち待機に入れていないタスクの役からのメッセージだと言ったら、その行のとおりにする。そのタスクの `--status-dir` も付けて待機をもう一度実行する。起動が終わっていないタスクなら、先にその起動を終わらせるか、表示された `orca-stop.ts` のコマンドでタスクをあきらめる。残した batch は、そのあと読み直されて処理される。
ほかはどれも手作業で直すものではなく、待機を再実行しても同じ batch を読み直すだけで解決しない。
端末と worktree を保持して acknowledge せず、**Step 4 へ進まない**。記録済み receipt と
result をユーザーと確認する。成功した worker outcome が示されていれば、ユーザーは下の手動統合コマンドを
明示的に選べるが、それで batch を acknowledge することはない。Orca は check が返した時点で batch を既読に
するので、待機は止まった batch を各 status dir の `pending-batch.json` に残し、以後の待機は先にそれを読む。
エラーが代わりに `held-messages.json` を名指ししたら、そのメッセージは遠くのマシンのタスクのそのファイルにあるので、下の `SD` にはそのタスクの status dir を使う。
手動統合で queue は解消されない。後続の dispatch は別の Orca terminal を開き、そこで
この skill を呼び出して開始する。`orca-start.ts` に親端末を指定する flag はなく、実行した Orca terminal の
`ORCA_TERMINAL_HANDLE` を読むため、新しい terminal の handle が使われる。blocked な handle をコピーまたは
設定してはならない。cursor を進めずに確認して、ユーザーの指示を待つ。この版が扱えないメッセージを
捨ててはならない。

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
# Rerun the canonical wait only for exit 4; it retries the retention and the acknowledgement.
# For an unhandled or contradictory batch, do not rerun it, and never ack by hand.
node "$PLUGIN/bin/orca-state.ts" mailbox --status-dir "$SD"
```

これは `pending_batch`（待機が止まった batch。`$SD/pending-batch.json` から読む。`--peek` だけではもう
見えない）と `held_messages`（つながらないマシンのために取り置いたメール。`$SD/held-messages.json` から読む）と `unread`（`$SD/run.json` に記録された親端末に対する `orchestration check --peek`。何も
acknowledge しない）を出す。親端末が記録されていなければ拒む。check 自体が失敗したときは、理由を
stderr に出して exit 1 で終わる。前の inspection の後で、記録済み outcome と result — `$SD/received.json` と `$SD/roles/design/result.md` — を読んでユーザーへ見せる。
ユーザーが成功した result を統合すると明示的に決めた場合、次の安全な merge コマンドを実行できる。receipt、
status、result、branch、clean checkout の通常の guard はすべて実行し、blocked な batch を acknowledge しない。

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
# Only after the user has inspected both files and chosen manual integration:
node "$PLUGIN/bin/orca-merge.ts" --status-dir "$SD"
```

`pr` と記録された dispatch は、Step 4 のとおり代わりに `orca-pr.ts` を使う。`orca-merge.ts` は
それを拒む。

確認したメッセージと、この版がそれを扱えなかった理由 — 未知のメッセージ型か、記録と矛盾する
outcome か — をユーザーへ見せる。transport/health の失敗は exit 4 であり、batch を手作業で復旧する
合図ではない。

### 子が分けて回すタスク

`divide` で始めたタスクは、親から見ると 1 つのタスク、1 本のブランチ、1 つの `status_dir`、1 つの結果である。子（進行役）が分け方の承認を得て、孫タスクを設定どおりの設計と実装の段で起動し、質問に答え、成果を merge する。
**親のセッションでは、孫タスクの起動、待機、質問への回答、merge を行わない。**進み具合は次のコマンドで表示する。

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
node "$PLUGIN/bin/orca-state.ts" parts --status-dir "$SD"
```

`state=planned` は孫タスクの計画ができ、実装の段を起こせる状態を示す。分けずに作るタスクでは `is not being built in parts` と表示して exit 1 になる。

- 端末の表では孫タスクの worker に `<slug>/<part>` と表示する。
- レビューの無い孫タスクの取り込み、生死が確かめられない worker の引き受けや再起動、繰り返し失敗する起動や処理できないメッセージへの対応は、子（進行役）が `ask_via` に沿ってユーザーの判断を仰ぐ。
- 停滞の時計はタスクとすべての孫タスクの最終更新を見る。exit 8 のときは各未決着の孫タスクの `stalled task=<slug>/<part> status_dir=<path>` も表示する。孫タスクの役を止めるには、その `status_dir` を `SD` にする。タスクの `status_dir` での `--snooze` はすべての孫タスクにも効く。
- 孫タスクが未決着、または merge も使わないという記録も無い場合、待機は子（進行役）へ孫タスクの名前と理由を返す。親側で行う作業はない。
- 子（進行役）を止めると孫タスクも止まる。exit 1 では、Orca が停止を確認できなかった孫タスクを表示する。同じコマンドをもう一度実行する。再び同じ場合はユーザーに対象端末を確認してもらい、worker が動いていれば閉じてもらう。停止確認までは `stopping` と表示して未決着に数え、Step 5 はタスクの記録を残す。
- `running_part` はタスクが決着したあとも開いている孫タスクを示す。ユーザーに尋ね、同意を受けてから Step 5 の前に表示された停止コマンドを実行する。
- `not_used_part` は使わないと記録された孫タスクと理由を示す。ユーザーに伝える。
- 子（進行役）は merge した孫タスクの端末と worktree を片付ける。残ったものは Step 5 が表示する。

### 続けて頼むタスク

`light_mode=rounds` で始めたSimple のタスクは、依頼を 1 つ終えても開いたままである。待機は exit 10 で返り、報告ごとに 1 行を表示する:
`round_ready task=<slug> round=<n> branch=<branch> head=<commit> integration=<merge|pr> status_dir=<path> result=<path>`。
待機を起こし直しても、同じ報告は 1 回だけ知らせる。あなたを待っている worker は停滞と数えない。

1. `result` のファイルの `Round <n>` の節を、ブランチとコミットと一緒にユーザーに見せる。
2. `integration=merge` なら、この結果をいま取り込むかを尋ねる。取り込むなら、Step 4 のとおり `orca-merge.ts` を実行する。報告された
   コミットだけを merge し、毎回実行してよく、既に入っていれば何も変えない。タスクは終わっていないとも言う。
   `integration=pr` なら、pull request はタスクが終わってから Step 4 で作る。
3. 次にどうするかを尋ねる。続けて頼むなら、ユーザーの言葉をファイル書き込みの tool でファイルに書いて送る:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the status_dir of the round_ready line}"
: "${NEXT:?set NEXT to the path of the file with the next request}"
node "$PLUGIN/bin/orca-round.ts" next --status-dir "$SD" --request-file "$NEXT"
```

もう頼むことが無ければ、worker にそう伝える。worker はいつもどおり成果を差し出して `worker_done` を送り、待機は 0 で返る:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the status_dir of the round_ready line}"
node "$PLUGIN/bin/orca-round.ts" finish --status-dir "$SD"
```

exit 0 は、worker のメールボックスに届いたことを表す。exit 1 は送らなかったか、届いたと確かめられなかったことを表し、どちらかは stderr が言う。
そう言われたら同じコマンドをもう一度実行する。先に worker のメールボックスを見るので、同じ依頼を 2 回送ることは無い。worker がまだ依頼に
取り組んでいるとき、終わったとき、止められたとき、つながらないときは断る。どちらを送ったあとも待機を走らせておき、worker が終わったら
Step 4 へ進む。毎回取り込んでいても進む。その最後の 1 回が、タスクを merge 済みと記録する。

急がなくてよい。worker は期限なしで待つ。終わりを伝えるまで、Step 5 はこのタスクについて何も提示しない。worker が失われたら、
`orca-recover.ts` が起こす replacement は最初の依頼しか知らず、replacement が報告するまで `next` と `finish` は断る。どこまで
済んでいて、いまの依頼が何かを、下のとおり Orca のメールで伝える。遠くのマシンでは、その役を止めて新しいタスクを起こす。push 済みの
成果は origin に残っている。止めたあとも `orca-merge.ts` は最後に報告されたコミットを取り込み、そのあとにコミットが無く、worker が終わったと
Orca が言えば、タスクを merge 済みと記録する。

### 遠くのマシンのタスク

- **worker は誰にも質問しない。**不明な点は自分で選び、`result.md` に記録する。レビューは、追加するかを
  尋ねずにラウンド 5 で終わり、未解決の findings は `result.md` に残る。レビューの依頼と判定はこの待機を通るので、
  待機が走っていない間、遠くのレビューは進まない。
- **つながらないマシンは待機を終わらせない。**待機は `<name> is not reachable; the wait goes on and reads
  its workers again when it is back` を切断ごとに 1 回 log に出す。ユーザーに伝える。Orca がそこへの送信を断るとき、そのマシンが
  要るメールは、そのタスクの status dir の `held-messages.json` に取り置き、マシンが戻ったら先に処理する。あとで起こした
  待機も同じである。断らないときは、送ったものを Orca が待ち行列に入れる。ほかのタスクのメッセージは待たされないので、待機を終えるのは、ほかに待つものが無いときだけでよい。
- **マシンが Orca で切断されている間、メールは失われず、遅れて届く。**親がそこへ送るものを Orca は受け付け、つなぎ直したあとに
  届ける。そこの worker からのメールも、そのときに届く。
- **マシンにつながらない間、役の停止は何もしない。**まだ止めたと記録していない役では、`orca-stop.ts` は何も記録せず、
  何も止めず、そう言って exit 1 で終わる。マシンが戻ったらもう一度実行する。Orca の中でだけ切断されているマシンも同じである。完了を記録した役については、既に決着したと言う。
- **遠くの失われた worker は nudge も置き換えもしない。**`orca-stop.ts` でその役を止め、別の slug でタスクを起こし直す。
  マシンにつながるのに停止が exit 1 なら、そのマシンは worker が終わったことを確かめられていない。そう伝える。

### 失われた worker を回復する

成果を差し出した worker、あるいは `error` を書いた worker は、まだ `worker_done` を
負っている。**Orca は親がそれを代理送信することを許さない**ので、agent の process が
消えていれば誰も送れない — 仕事は終わっているのにタスクが決着しない。何も差し出さないまま
終わった worker は何も負っていないが、worker が居なければそのタスクも終わらない。これが、
その両方で何をするかを役ごとに決める:

```bash
: "${SD:?set SD to the exact status_dir printed in Step 2}"
: "${PLUGIN:?run the block at the top of this file first}"
node "$PLUGIN/bin/orca-recover.ts" --status-dir "$SD" --dry-run
```

何をするつもりかを読んでから、`--dry-run` を外してもう一度実行すると実行される。選択肢は
**意図して狭くしてある**:

- **生きている** → nudge するだけ。生きている worker を置き換えると、2 人が同じ完了を
  進めることになる。
- **`failed` / `stopped` が証明された** → **同じ** task に `--retry-of` で replacement を
  起こし、generation を上げ、旧い完了記録を捨てる。新しい worker は新しい nonce で
  差し出し直す。
- **作業の途中で失われた** — その役は何も差し出さず `error` も書いておらず、`status.json` は
  `starting` か `executing` のままで、Orca がその worker を `failed` か `stopped` と証明している。
  agent が報告せずに終わったということである（利用上限、クラッシュ、閉じた端末）→ 同じ task に
  同じやり方で replacement を起こす。Orca がその worker を生きていると言う間、あるいは
  どちらとも言えない間は、何も負っていないので何もしない。replacement は同じ worktree と
  status dir で働くので、失われた worker がそこに残したものはそのまま在る。**replacement は
  その作業を知らされない**: 受け取るのはタスクの元の指示である。失われた worker が、続きから
  始めるべき計画やレビューのファイルを残していたら、ここが印字する新しい dispatch へ Orca の
  メール（`orchestration send --to dispatch:<id>`）で伝える。ファイルの場所と、前のラウンドを
  残すための次のレビューの番号を書く。その端末には決して入力しない。
- **起動が終わらなかった** — 役の最新の試行が ready にならず、Step 2・Step 3.5・この block の
  どれかが `start_incomplete` の印を付けている → Orca が `failed` か `stopped` と証明したら、その
  起動がまだ持っている端末を `orchestration worker-release` で閉じ、同じやり方で replacement を
  起こす。`start_unknown` は次の項目で扱う。それ以外の状態では報告するだけで、置き換えない。役が
  負っている完了のことより先にこれを見る — 役の status と完了の記録は、前の試行が残したものだからである。
  Orca がこの試行の端末を返せば、ready でなくても start/recover は記録する。待機がこの試行の
  `worker_done` を受領したら、`start_incomplete` の印を外す。
- **Orca が `start_unknown` と報告する起動** — Orca は依頼を入力したが agent のターン開始を観測
  できず、worker が働いている間もそう言い続ける。worker が動いている証拠にも、死んだ証拠にもならない —
  2026-09-24 に観測: そうした codex の worker の 1 つはレビュー依頼を待っており、もう 1 つは自動更新の
  あとシェルに戻っていた。待機はそれで止まらない — 1 回だけそう言って待ち続け、死んでいれば停滞
  （終了コード 8）として知らせる。この block はその worker の画面の最後の数行を出し、何も変えない。
  それをユーザーに見せて尋ねる。動いている → `--role <role> --adopt` を付けてもう一度実行する: worker の
  端末を記録して `start_incomplete` を外し、dispatch はそのまま続く。動いていない →
  `--role <role> --restart`: 先に Orca に `orchestration worker-stop` で worker を止めさせ（dispatch を
  fence する）、Orca が stopped と報告してから置き換える。そのとき走っている待機は、止めた試行で
  exit 4 を返すことがある。その場合は起動し直す。
- **確認できないもの（`outcome_unknown` を含む）** → 何もせず、そう言う。fence が先である。
  ここで推測すると、2 つの capability が 1 つの lifecycle を進めることになる。
- **Orca が既に決着させていた** → 何も送らず、ローカルの記録を合わせる。
- **dispatch が `run.json` とは別の Run に在る** → 何もせず、両方の Run を名指しする。3.10.16 までの
  Step 3.5 は、この端末が最後に起動した Run に `exec` と `exec_review` を作ることがあり（2026-11-10 に
  観測）、その worker の message はこの dispatch の待機に届かない。ユーザーと調べ、止めるかを決める。
  replacement は必ず `--run <記録した Run>` で起こし、それでも Orca が別の Run に置いたものは記録しない:
  メッセージがそれを止める `worker-stop` の呼び出しを名指しする。
- **役が遠くのマシンで動いている** → 何もせず、そう言って exit 1 で終わる。

置き換えた dispatch は `workers.json` のその役の `superseded` に古い順で残る。Orca が ready と報告
しなかった replacement もその役の dispatch として記録するので、もう一度実行すると最初の試行ではなく
最新の試行を置き換える。replacement を起こす前に、置き換える試行の完了の記録を脇へ退避するので、
ready を報告する前から、あるいは報告しないまま動く replacement も、自分の成果を差し出して自分の受理を待つ。
起動の応答に dispatch ID が無くても、Orca が何も起こさなかった証拠にはならず、記録は退避したままにする。
Step 5 は置き換えた試行ごとに Orca がまだ何を持っているかを確かめ、待機はそこから届いた message に返事も記録もしない。
退避後に回復が中断されたとき、または起動が dispatch ID を返さなかったときは、退避先の path と Orca の
worker-list コマンドを示して止まる。その task に新しい dispatch が無く、`completion.json` も無ければ、
退避した記録を `completion.json` に戻して回復をもう一度実行する。新しい dispatch があれば退避記録は戻さず、
その ID を `roles.<role>.dispatch` に記録する。`start_incomplete: true`、`retained: false` を設定し、
`generation` を 1 増やし、旧 ID を `superseded` に足し、Orca が示す agent 端末を記録する。
`worktree_terminals` には、その確かな agent 端末だけを入れる。
そのあと退避記録を消し、回復と待機を起動し直す。

Step 3 が exit 4 を返したとき、worker が居ないままタスクが終わらないとき、Step 2 か Step 3.5 が
起動が終わらなかったと言ったとき、または待機がある worker を `start_unknown` と言ったときに実行する。

### 親端末が入れ替わったあとに引き継ぐ

ここのスクリプトはどれも、`run.json` に記録した親端末として Orca を呼ぶ。自分の会話が起動し直され、
あるいは再開されて、Orca の端末の handle が変わると、その記録はもう居ない端末を指す。待機は exit 4 で
終わり、Orca が記録の親端末を断ったと言う。Step 3.5 は、その Run をこの端末が coordinate していないと言う。
今いる端末から dispatch を引き継ぐ:

```bash
: "${SD:?set SD to the exact status_dir printed in Step 2}"
: "${PLUGIN:?run the block at the top of this file first}"
# One --status-dir per task of this Run. Repeat the flag for every further task.
node "$PLUGIN/bin/orca-rebind.ts" --status-dir "$SD" --dry-run
```

何をするつもりかを読んでから、`--dry-run` を外してもう一度実行すると実行される。`orchestration run-use` で
この端末をその Run の coordinator にし、各 `run.json` にこの端末を記録する。**自分で起こした dispatch で
`run-use` を使うのはここだけである。手では打たない。**次のときは断り、何も変えない:

- **記録の端末がまだ開いている** → 待機をそこで走らせるか、先にその端末を閉じる。生きている端末から
  Run を取ると、そこで走っている待機が止まる。
- **その端末が閉じたと Orca で確かめられない** → 推測しない。
- **この端末がすでに別の Run を coordinate している** → `run-use` は名指しした Run だけを残すので、
  もう一方の Run が受信箱を失う。別の Orca 端末を開いて、そこで実行する。
- **status dir が孫タスクのものである** → その Run は子（進行役）が自分で引き継ぐ。

同じ Run の status dir を渡し忘れると、そこには古い端末が残る。その status dir を渡してもう一度実行すれば、
記録だけを直す。

そのあと、Step 3 のとおりに待機を起動し直す。前の待機が `pending-batch.json` に残した batch は引き継ぐ前に
受け取ったもので、Orca はもうその確認応答を受け付けない。待機は中の message をいつもどおり処理し、
その batch を捨てると言って、先へ進む。誰も待っていない間に失われた worker が居れば、待機は exit 4 で
終わる。上の手順で回復する。

## Step 3.5: `phase_b` が on のときに exec 段を起こす

この段を行うかは起動時の構成で決まる。「Simple」「子が分けて回す」と、`phase_b` が off で始まったタスクはこの段を飛ばす。待機が `unstarted_role` を出したら、そのタスクを起こす。設計だけのタスクはユーザーから実装を頼まれたときに起こす。

`orca-start.ts` は 1 回の呼び出しで 1 段だけを起こす。Step 2 が `--phase design` を走らせた。
実装役が別の段なのは、まだ存在しない計画を実装できる者が居ないからである。**ほかに起こす
主体は居ない** — Step 2 でもなく、待機でもなく、worker でもない。Step 3 の待機は、`exec` が
走るまでそのタスクを終えられない。設計だけのタスクは計画が決着すると `planned_task` で終える。見えている worker が全員決着したら 9 で返り、そのタスクを
`unstarted_role` の行で名指しする。ほかのタスクがまだ働いている間は、それを 1 回だけ log に出して
待ち続ける。

**Step 3 の待機は走らせたままにする。止めてはならない。**知らない dispatch を名指しする
message が来るたびに `workers.json` を読み直すので、この節が `exec` と `exec_review` を
記録すれば、待機は自分でそれらを拾う。名指しした batch は理解されるまで ack されないので、
読み直しのあいだに失われるものは無い。

止めて起動し直すのは、何もしないより悪い。Orca の waiter は、それを握っていたプロセスより
長く生き残るので、新しい待機はしばらく弾かれ、その隙間のあいだ誰も worker に答えない。

待機がメールボックスを握っている以上、`design` が終わったことを教えてくれるのは `design`
自身の status ファイルである。タスクごとに 1 回見て、まだ決着していなければ 1 分後にもう
一度見る:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
node "$PLUGIN/bin/orca-state.ts" design-status --status-dir "$SD"
```

1 語で表示する:

- `stopped` → ユーザーが `design` を止めた（`$SD/roles/design/stopped.json` が在る）。status ファイルが
  何であれ **起こしてはならない。**Step 5 へ進む。待機はこのタスクを失敗として決着させる。
- `done` → 下の手順で段を起こす。
- `design-only` → ユーザーが実装を頼んだら下の手順で段を起こす。それまでは Step 4 で計画を見せる。
- `error` → **起こしてはならない。**建てる価値のある計画が無い。Step 5 へ進み、
  `$SD/roles/design/result.md` が何と言っているかをユーザーへ伝える。
- それ以外 → `design` はまだ working である。あとでもう一度見る。

対象のタスクごとに、この checkout が取り込み先のブランチに居ることを確かめる。親は checkout を切り替えない。別のブランチに居る場合は、実装を始める前にユーザーに切り替えを頼む。実装は今の HEAD から始まる。計画を書いたあとにブランチが進んでいればユーザーへ伝える。

設計の状態が `done` のタスクと、`design-only` でユーザーが実装を頼んだタスクで、次を 1 回ずつ実行する。

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SLUG:?set SLUG to the slug of that task}"
node "$PLUGIN/bin/orca-start.ts" --phase exec --slug "$SLUG"
```

これはそのタスクの既存の Run と status dir を引き継ぐので、`--request-file` も `--objective`
も `--run` も取らない。`review_mode` が on なら `exec` より先に `exec_review` を起こす。
Step 2 が reviewer を先に起こすのと同じ理由である — 実装役は起動した瞬間にレビューを
求めうる。

遠くのマシンのタスクも同じコマンドで、記録したマシンに、そのときの origin のブランチから段が起きる。ここの同じ名前のブランチに
origin に無いコミットがあれば、コマンドは何も起こさずに両方のコミットを名指しする。ユーザーに push を頼み、もう一度実行する。
`--resume` のときと、マシンにつながらないときも同じように何も起こさない。

この端末がそのあと別の Run を（この repository でも別の repository でも）起動していても、両方とも
`run.json` に記録した Run に作る: `task-create` と `worker-start` は毎回 `--run` で Run を名指しする。
この端末がもうその Run を coordinate していなければ、何も作る前に拒否する。それでも Orca が task か
dispatch を別の Run に置いたら、worker を起こさず記録もせずに止まる。メッセージは両方の Run を名指しする。
**この端末の結びつく Run を変えるために `orchestration run-use` を実行しない**: run-use はこの端末が
coordinate するほかの Run の結びつきをすべて外し、それらの待機にメールが届かなくなる。`--resume` も
同じように Run を確かめて名指しする。

`design` が `done` でないとき、`plan.md` が無いか空のとき、`exec` に既に dispatch が在るとき
は、**何も起こさずに拒否する**。これらは guard であって、回避して再試行する種類の失敗では
ない — message が名指しするものを読んで、それを直す。
その dispatch が起動の終わらなかったものなら、メッセージはそう言い、置き換えるための
`orca-recover.ts` の呼び出しを名指しする。遠くのマシンのタスクでは、代わりに `orca-stop.ts` の呼び出しを名指しする。

そのあとは Step 3 の exit 表へ戻る。既に在る待機がまだ走っていれば、駆動しているのはその待機の
ままである。いまは `exec` にも答え、`exec` が決着するまで戻らない。新しい段を拾った瞬間、その log に
`a dispatch was added after this wait started` と出る。待機が 9 で返っていたら、いま同じ待機を
もう一度走らせる。待機が走っていなければ、起動したタスクと同じ Run で働いているタスクを指定して Step 3 へ戻る。

起動途中に別のタスクが終わると、待機は 9 でまだ起動中の役を名指しすることがある。その途中で待機を起動し直すと、記録がそろうまで 2 で返る場合がある。どちらも起動完了後に待機をもう一度走らせる。起動が途中で止まったら原因を直し、上の block をもう一度実行する。

## Step 4: 成果を持ち帰る

成功したタスクごとに 1 回、`SD` へそのタスクの `status_dir` を設定して実行する。exit 0 なら
`planned_task` の行に載ったタスク以外が対象である。exit 5 なら、**成果を載せる役**の行が `outcome=succeeded` で終わって
いたタスクだけが対象である。その役は `integration_role` に記録されている。reviewer の
worktree には持ち帰る成果が無い。

`planned_task` に載った設計だけのタスクには merge も PR も行わない。計画のパス、要約、未解決の指摘をユーザーに見せ、次にできることを 3 つ伝える。

1. 実装してほしくなったら、この端末からいつでも頼める。頼まれたら Step 3.5 を行う。
2. 計画を直したければ、設計役の端末が開いている間にそこで頼める。
3. 作らないと決めたら、Step 5 で片付けられる。

まず、この dispatch がどう持ち帰るよう頼まれたか — 起動時に記録した Step 1b の答え — を読む:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
node "$PLUGIN/bin/orca-state.ts" integration --status-dir "$SD"
```

`merge` なら下の merge。`pr` ならさらに下の pull request の block。`not recorded` は古い版が
起動した dispatch なので、設定の `integration` に従う。両スクリプトは相手側の記録値を拒むので、
取り違えることはない。exit 1 は `$SD/workers.json` が読めないか、`merge` / `pr` 以外の値を記録していることを表す。そのタスクは持ち帰らず、調べる。

```bash
node "$PLUGIN/bin/orca-merge.ts" --status-dir "$SD"
```

dispatch を始めたときにいたブランチへ、その役のブランチを merge する。worker が成功を
報告していること、`result.md` が空でないこと、checkout が開始時のブランチのままであること、
checkout が clean であることのすべてを満たさなければ拒否する。競合時は merge を中断して
すべてを残すので、ユーザーへ解決方法を伝える。**ユーザーが手でそのブランチを merge したら、同じコマンドを
もう一度実行する。**ブランチがすでに checkout に入っていると見て、何も merge せずにそのタスクを merge 済みと
記録する。記録するまで Step 5 はそのタスクについて何も offer せず、ブランチがすでに入っていればその計画が
このコマンドを示す。タスクは順番に merge して結果をそれぞれ報告する。
あるタスクが拒否されても、他のタスクについては何も意味しない。

**レビューを求めておいて verdict を得られなかった成果も拒否する。**取り込む役に reviewer が
起動されていたなら、`review/<plan|code>-round-*-findings.md` の少なくとも 1 つが `VERDICT:`
行を持ち、**その verdict が宛先の worker に届いていなければならない**（`sent.json` が記録
する）。`divide` では、今の子（進行役）が最後に依頼したレビューが、親へ渡すコミットと同じコミットの全体レビューであることを確かめる。findings ファイルだけでは「誰かが書いた」ことしか証明しない。2026-09-12 に観測: reviewer の verdict が 3 Run 中 2 Run で
配送を拒まれて捨てられ、無レビューの成果がそれでも `succeeded` を報告した。**この件で
worker を差し戻すことはしない** — レビューの上限で止めるのはこの skill が意図して許している道で
ある。だから検査は、人が判断するここに置く。拒否されたら、`result.md` がレビューについて
何と言っているかを添えてユーザーへ報告し、ユーザーがそう言ったときにだけ取り込む:

```bash
node "$PLUGIN/bin/orca-merge.ts" --status-dir "$SD" --allow-unreviewed
```

**それが `pr` のときは、上の merge の代わりにこちらを使う。**両方やってはならない
— pull request を作ったうえで merge すると、誰かがレビューする前に成果が入る。まず repository を解決する。失敗したら推測せずに止まる:

```bash
gh repo view --json nameWithOwner -q .nameWithOwner
```

そのうえで、表示された `owner/repo` で pull request を作る:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
: "${REPO:?set REPO to the owner/repo printed by gh repo view}"
node "$PLUGIN/bin/orca-pr.ts" --status-dir "$SD" --repo "$REPO"
```

**`merge` と記録された遠くのマシンのタスクは、origin から merge する。**`orca-merge.ts` がそのブランチを fetch し、`origin/<branch>` が worker の報告した
コミットとちょうど同じときだけ merge する。fetch に失敗したときやコミットが違うときは、何も merge せずにそう言う。pull request は作らず、
merge したものを push もしない。dispatch したブランチが origin より進んだことと、次に遠くのマシンへ振る前に push が要ることをユーザーに伝える。

`pr` と記録された遠くのマシンのタスクでは、`orca-pr.ts` が自分で origin からブランチを fetch し、そのタスクでは何も push せず、
fetch に失敗すれば pull request を作らない。同じ名前のものがあっても、この checkout のブランチは動かさず、`origin/<branch>` だけを
読む。このタスクでは `origin` 以外の `--remote` を断る。

レビューを依頼した `divide` のタスクでは、merge と PR に現在のコミットを見た全体レビューの判定が要る。判定が無ければ `result.md` とレビューの指摘をユーザーに見せ、承認が得られたときだけ、選んだ取り込みコマンドに `--allow-unreviewed` を付ける。

**repository はここで 1 度だけ解決して渡す。**2026-09-02 の実測: 3 つの remote を持つ
repository で worker に remote を解決させたところ、personal fork へ push して **その fork の
中に pull request を作った**。issue はそこに無いので `Closes` 行は何もせず、その fork の
pull request が完了の証拠として受理された。

**`orca-pr.ts` が exit 0 で終わったら、そのタスクの `cleanup` のモードを当てる。**dispatch が `cleanup=pr_created` を記録していなければ何もしない:

```bash
: "${PLUGIN:?run the block at the top of this file first}"
: "${SD:?set SD to the exact status_dir printed in Step 2}"
node "$PLUGIN/bin/orca-cleanup.ts" auto --status-dir "$SD"
```

`pr_created` のときは、この Run の残っているタスク全部を渡して Step 5 と同じように片付けを判定し（ほかのタスクの worker を、誰も記録していない worker と取り違えないため）、このタスクに提示されたものだけを、端末の release → worktree の削除 → 記録の削除 の順に実行する。動くのは、pull request が記録され、origin のブランチが手元のブランチと一致するときだけで、そうでなければ何も実行せずに理由を表示する。ユーザーが操作した端末はその worktree も残し、何かを残すタスクは dispatch 記録も残す。exit 0 は片付けたか何もすることが無かったこと、exit 1 はどれかの操作が失敗したこと（出力が名指しする）、exit 2 は呼び出しの誤り。表示された行をタスクごとに報告する。消したタスクには `status_dir` がもう無いので、Step 5 に渡さない。遠くのマシンのタスクでは、`auto` も `sweep` も、fetch したブランチではなく Step 5 に書く証拠で判定する。

## Step 5: ユーザーへ正確な片付けコマンドを渡す

この step は何も削除しない。削除してよいものを判定し、実際の値を埋めたコマンドを表示する。
placeholder を見せない。実行してよいかは Step 6 がユーザーへ尋ねる。

ここでは worker を release しない。`orca-cleanup.ts plan` が、`orchestration worker-list --run <run_id> --json`、
`terminal show`、`terminal list`（すべて読み取り）で Orca がすでに保持しているものを尋ね、その答えで
分類する。worker の端末を閉じる release は Step 6 が尋ねるアクションの 1 つであり、ユーザーが判断して
いる間、worker のセッションはそのまま残る。

Run 全体について 1 回だけ、status dir が残っているタスクだけの正確な `status_dir` を、すべて渡して実行する。`auto`（Step 4 と I3）は片付けたタスクの status dir を消し、消えたものを渡すと計画全体が止まる。この Run のどのタスクにも status dir が残っていなければ、Step 5 と Step 6 を飛ばし、`auto` が全部片付けたと伝える。Orca は Run 全体を報告するため、渡し漏れたタスクは誰も記録していない保持中の worker に見え、全タスクの片付けを止めてしまう。作り物の handle、dispatch、worktree id を代入してはならない。計画はそれらを dispatch 記録から読む。

設計だけのタスクは、作るか決めるまで端末だけを提示する。作らないと決めたら、表示された `--not-used` コマンドで理由を記録し、Step 5 をやり直す。

**孫タスクの後片付けが済むまで、子（進行役）の worktree とタスクの記録を保持する。**各孫タスクは merge 済みか使わないと記録済みで、すべての役が決着し、worktree がなくなっている必要がある。子（進行役）の worktree は孫タスクを merge する場所でもある。計画が残っている孫タスクと専用の計画コマンドを表示するので、別の Run として Step 6 まで実行し、Step 5 をやり直す。使わないと記録された孫タスクは理由とともに候補に出し、commit はそのブランチに残る。merge 済みでも、使わないと記録済みでもない孫タスクは片付けの候補に出さない。ユーザーに内容を示す。使わない判断を受けたら、表示された `--not-used` コマンドで記録する。起動の失敗で残った worktree はパスを示すので、削除するか残すかをユーザーに尋ね、表示どおりに処置する。作られたか不明な場合は数分おいて計画を作り直し、変化がなければ待つのをやめるかユーザーに尋ねる。

```bash
: "${PLUGIN:?run the block at the top of this file first}"
# One --status-dir per task of this Run, in Step 2's order. Repeat the flag for every further task.
node "$PLUGIN/bin/orca-cleanup.ts" plan --status-dir "<task 1 status_dir printed by Step 2>" \
                                        --status-dir "<task 2 status_dir printed by Step 2>"
```

TypeScript のファイルを直接実行するので、Node 22.18 以上が要る。`node` が無いか古ければ、何も読まない
うちに失敗する。そのことをユーザーへ伝え、手作業の片付けで代用しない。

**exit code を読む:**

- `0` — 計画を書いた。最後の行が `plan_file=<path>` で、Step 6 はそのファイルを渡す。出力には
  タスクごとに、提示するコマンド、残すものとその理由、タスクが止まったかどうかが並ぶ。提示するものが
  無い計画でも exit 0 である。
- `1` — Run 全体を止め、計画は書いていない。理由は stderr にある。どのタスクについても何も閉じても
  消してもならない。理由をユーザーへ見せる。
- `2` — 呼び出し方の誤り。引数を直す。

**止まった**タスクは何も提示しない。端末も worktree も記録もそのまま残る。[C1] のほかに、Orca の答えに
そのタスクの worker が 1 つでも無いとき、この skill の知らない state が報告されたとき、まだ在るはずの
端末を show できないとき、役の記録が欠けているときにもタスクは止まる。出力はそれぞれの理由を印字する。

ユーザーへ、次を平易な言葉で伝える。

- [C1] `release_pending` と `release_unknown` は、以前の release を Orca が確定できていない状態で
  ある。そのタスクは止まり、何も閉じても消してもならない。ここに acknowledge するものはない。
  この worker を報告したメッセージは Step 3 が既に acknowledge している。報告された state と、計画が
  印字する inspection コマンド `$ORCA_BIN orchestration worker-show --dispatch <id> --json` を見せ、
  端末・worktree・記録をそのまま残す。`release_pending` は自然に確定しうるので、後で Step 5 を
  やり直せば解ける場合がある。`release_unknown` はユーザーが見る必要がある。
- [C2] `retained`、`active`、`reclaimable`、`not_requested` は worker の端末がまだ在ることを
  意味し、`handle` と `worktreeId` が記録済み state に一致する端末だけを release の対象として
  提示する。通常は `retained` である。Step 3 がこの worker を意図的に retain しているためである。
  `not_requested` は「まだ誰も release を要求していない」というだけで、起動時に失敗した worker の
  通常の状態である — 2026-09-11 に観測し、これを「読めない」と扱っていたために、もっとも片付けを
  必要とする失敗ほど Step 5 が片付けを拒む状態になっていた。一致しなければ、すでに他者の所有物で
  ある。`released` と `already_released` は端末が既に無いことを意味し、そのタスクについて閉じるものは
  残っていない。提示するのは raw な端末 close ではなく `orchestration worker-release --dispatch <id>`
  である。閉じる前に worker の出力を archive するので、閉じた後も `worker-read` が読める。そして
  identity を証明できない端末や、誰かが引き取った端末を閉じることを拒む。この拒否は、この判定の下に
  あるもう 1 つの gate である。
  Orca が `ownershipState: user_owned` と報告する端末はユーザーが操作した端末であり、`worker-release` は
  その `retainedReason` が何であっても（Step 3 の retain が付ける通常の `user_requested` でも）閉じない。
  だから release は提示しない。計画はその端末を残し、ユーザーの所有であることと、worktree を消せば閉じる
  ことを書く。その worktree は [C3] が成り立てば提示する。その出力も archive されないので、その画面に残して
  おきたいものは worktree と一緒に失われることをユーザーへ伝える。
- [C3] 削除コマンドは、成果が merge 済み、**この dispatch が worktree を作成した**、checkout が
  読めて clean、端末 identity が一致、worktree にまだ残る端末すべてが記録済み、の全条件を
  満たすときだけ提示する。再利用 worktree は最初からこちらのものではないため、削除を提示しない。
  **端末を列挙できないことは「存在しない」ことではない。何も証明されないのでコマンドを提示しない。**
  released 系の state でもう show できない端末は、一致したものとして数える。Orca が閉じたことが
  そのまま証明になるからである。Step 6 は端末のアクションを先に実行するので、端末がまだ開いたままの
  worktree がここで正当に提示されることがある。worker が失敗した（Step 3 が exit 5 を返した）タスクは
  merge されていないので削除を提示しない。これは意図した動作であって欠落ではない。
  遠くのマシンのタスクの証拠は、そのマシンの Orca の答えと origin にあるものである。worktree を提示するのは、そこの Orca が
  記録したブランチで一覧に出し、そのコミットが origin にあるか merge された pull request の head で、中の端末がすべて記録済みの
  ときだけである。もう無いとみなすのは、パスも記録した id も一覧に無いときだけである。そのマシンを読めなければ、タスクは全部残る。pull request で届くタスクでは、`end` ではその
  worktree をここで提示せず、`pr_created` と `pr_merged` では、この証拠がそろえば `auto` と `sweep` が尋ねずに消す。直接 merge したタスクでは、Orca が
  その worktree について言うコミットが dispatch したブランチに入っているときだけ worktree を提示し、記録は、そのタスクのほかのものが残らないときだけ提示する。**未コミットの変更、push して
  いないコミット、そのマシンで人がしたことは、ここからは見えない。**端末の release は同じやり方で、
  ユーザーが所有する端末のある worktree は、その worker が終わったあとにだけ消せる。
- [C7] 何かを消す前に、この Run について Orca が実際に保持しているものが、こちらの記録と
  一致していなければならない。`worker-retain` は durable な例外を記録するため、中断した
  セッションの保持が残りうる。記録に無い保持は他者のもの、あるいは前回の Run の自分たちのもので
  あり、いずれにせよ手を出してよいものではない。記録に無い保持が 1 つでもあれば、その worker だけで
  なく Run 全体の片付けを止める。**別の** Run の status dir が混じっていても止める。既知集合が
  広がり、探している ghost そのものを隠してしまうからである。
  `orca-recover.ts` が置き換えた dispatch は、その役の `superseded` に並び、記録したものとして数える。待機が `follow_ups` に記録した followUp の dispatch も同じく数える。
  ただしその試行の状態も見る: Orca が以前の release を確定できていない試行や、一覧に載っていない試行が
  あれば、[C1] と同じくそのタスクを止める。Orca がまだ保持している試行があれば、そのタスクの dispatch
  記録は残す — 後の Step 5 にそれが自分たちのものだと教えるのはこの記録だからである。
  Orca が役の端末を followUp に移すと、その役自身の dispatch は端末の state を報告しなくなる。計画は
  そのとき、Orca が「その dispatch から端末を引き継いだ」と言う 1 つの worker から state を読む: その worker が
  released になれば役の端末は閉じたものとして数え、まだ端末を持っている間はそのタスクを止める。
- [C4] `worktree rm` は branch の削除も試みる。Orca は変更が merge 済みと証明できない branch を
  残すので、branch が残ることは失敗ではなく合図である。ユーザーが dirty なファイルを見て失っても
  よいと判断するまで、`--force` を加えない。遠くのマシンではコマンドに `--force` が付くことは無く、Orca が削除を断った worktree は
  残る。ブランチはそのマシンの checkout に残ることがあり、成果を載せたものは削除の出力が名指しする。ここからそのマシンの git は
  動かさないので、そのマシンで消す。origin のブランチもここからは消さない。直接 merge したタスクでは、手で消すコマンドを出力が示す。
- [C5] `.dispatch/<slug>` の dispatch 記録は、依頼と worker の結果の唯一のローカル控えである。
  そのため、そのタスクの成果が merge 済みになってから、しかも status dir が本当に `.dispatch` の
  直下にある dispatch 記録のときだけ提示する。それまでは何を依頼して何が返ってきたかの唯一の控えで
  あり、失うと手で調べる・再開する手段も失う。

## Step 6: 一度だけ尋ね、承認されたものを実行する

判定は Step 5 が済ませた。この step は尋ねて実行する。独自の判定は一切行わない。`run` が実行するのは
計画にある提示だけであり、計画に無いものは実行しない。**worker の端末を release するのはここである。**
セッションを閉じることはユーザーが承認するアクションの 1 つであって、判定の副作用ではない。
例外はユーザーが選んだ設定の `cleanup` で、`pr_created` か `pr_merged` なら、`auto`（Step 4 と I3）と
`sweep`（Step 1 と I0）が、pull request が保存済みのタスクの端末を尋ねずに release する。

[C6] 尋ね方と実行:

- どのタスクについても計画が片付けのコマンドを 1 つも提示していないときは、承認するものがない。
  [C1] の inspection コマンドはこれに数えない。Step 5 が既に印字した理由をそのまま使い、何を、
  なぜ残すのかをユーザーへ伝えて終わる。尋ねない。
- 質問はタスクごとに 1 問とし、質問の header にはそのタスクの slug を使い、選択肢はそのタスクに
  ついて Step 5 が印字した対象（端末、worktree、dispatch 記録）だけにする。Step 5 が何も印字
  しなかったタスク（止まったタスクを含む）は質問から丸ごと外し、そのタスクについて何を、なぜ
  残すのかを伝える。
- `AskUserQuestion` が受け取れる質問は最大 4 問である。Step 1 でユーザーが 4 を超えるタスクを
  承認していた場合は、代わりに単一の質問とし、選択肢を「全タスクの端末」「全タスクの worktree」
  「全タスクの dispatch 記録」とする。選択肢に出してよいのは、少なくとも 1 つのタスクについて
  Step 5 がその対象を印字したときだけである。
- Step 5 が印字を見送った対象を選択肢に出さない。
- 何も選ばないのは正当な回答である。`run` を呼ばず、すべてを残し、何が残ったかを伝える。
- dispatch 記録は端末と worktree の id を保持している。それらと並べて提示するときは、
  記録だけを削除して他を残すと何を失うのかをその選択肢に書き、承知のうえで選べるようにする。
- ユーザーの所有のため Step 5 が端末を残したタスクでは、そのタスクを含む worktree の選択肢に、worktree を
  消すとその端末も閉じることを書く。
- 承認された対象を、Step 5 が印字した `plan_file` と一緒に、`--approve <slug>:<terminal|worktree|record>`
  として `run` へ渡す。単一の質問の形では、選ばれた対象を、それを提示しているタスクごとに 1 つずつ渡す。

```bash
: "${PLUGIN:?run the block at the top of this file first}"
# One --approve per approved action; the plan file is the plan_file line Step 5 printed.
node "$PLUGIN/bin/orca-cleanup.ts" run --plan "<plan_file printed by Step 5>" \
                                       --approve "<slug>:<terminal|worktree|record>"
```

`run` が何をするか（ユーザーへ正しく報告するため）:

- 承認された対象を、タスクを slug 順に、タスク内では 端末 → worktree → dispatch 記録 の順に
  実行する。端末のコマンドは Step 5 が印字した `worker-release` であり、worker のセッションを
  終わらせるのはこれである。端末が開いたままの worktree を Orca は手放さず、記録は最後に失う
  ものだからである。
- 各コマンドは計画ファイルから、Step 5 が印字したとおりに実行する。handle や worktree id を
  打ち直さず、`--force` を加えず、selector を差し替えない。argv の形や提示先が、そのタスクの
  記録した役と合わない計画は丸ごと拒む。記録の削除前には path と merge 済みであることも確かめる。
  計画が提示していない `--approve` は使用法の誤り（exit 2）であり、そのときは何も実行しない。
- Orca コマンドごとに receipt を確認する。`.ok == true` のときだけ実行できたとみなす。
  それ以外なら、何が実行されなかったかを報告し、それに依存する step だけを止める。役の worktree は
  その役の端末に依存し、dispatch 記録はそのタスクのすべての step に依存する。だから失敗で残るのは、
  失敗した役の worktree とタスクの記録であり、ほかの役の端末と worktree はそのまま実行する — 2026-09-24 に
  観測: `design` の端末 1 本が閉じなかっただけで、ほかの 3 本の端末と 4 つの worktree に手が付かなかった。
  失敗がそれに依存する step を authorise することはなく、あるタスクの失敗が別のタスクの先送りを
  authorise することもない。ほかのタスクはそのまま実行する。
- **端末の操作については `.ok == true` では足りない。**実機で計測したところ、Orca が端末を
  user-owned とみなしている場合、`worker-release` は何も解放しないまま `ok` を返す —
  state は `releaseState: retained` と `ownershipState: user_owned` のままで、`retainedReason` は
  `user_takeover` か、Step 3 の retain が付けた通常の `user_requested` である（後者は 2026-09-23 と
  2026-09-24 に 4 Run の `design` の端末で計測した）。`run` はセッションを閉じたと言う前に、その state を
  `orchestration worker-list` から読み直す。ユーザーの所有で保持された端末（`retainedReason` は問わない）と
  `user_takeover` で保持された端末は、止まるべき失敗ではない。その役の worktree の step は続け、worktree を
  消せば端末も閉じる。閉じたとは報告せず、残したと報告する。Step 5 は既に user-owned と見えている端末の
  release を提示しないので、これが効くのは Step 5 のあとでユーザーが引き取った端末である。それ以外の答えは
  その役の失敗であり、その役の worktree とタスクの記録は残す — state を読み直せない、Orca の一覧にその
  worker が無い、release がまだ pending / unknown、ほかの理由で保持された、のいずれも。
- dispatch 記録を消すのは、それが `.dispatch` の直下にある dispatch の status dir であることを
  もう一度確かめてからである。
- 最後に、タスクごとに削除したものと残したものを印字する。exit 0 は承認された対象をすべて実行した
  こと、exit 1 は少なくとも 1 つが失敗したことを意味し、出力にはその対象と、やり残した後続が
  書かれる。exit 2 は使用法の誤り。タスクごとにユーザーへ報告する。

## 既知の制限

`--auto` を名指しする行以外は、通常のdispatchと `--issue` の制限。

該当するときは、黙って回避せずユーザーへ伝える。

| 制限 | ユーザーがすること |
|---|---|
| 片付けが勝手に走るのは `cleanup=pr_created` か `cleanup=pr_merged` のときの、pull request が記録され origin のブランチが一致するタスク（`pr_merged` では、merge された pull request の head のコミットが手元のブランチのコミットと同じタスクも）だけ | それ以外は Step 6 の質問に答える。承認したものだけが削除され、断ったものは残る。`end` では成果が merge されていないので、Step 5 は pull request のタスクの worktree と記録を提示しない |
| 回復は自動では走らない。いつ走らせるかは人が決める | `orca-recover.ts`（Step 3）が役ごとに判断し、`--dry-run` を外して実行したときだけ動く。`$ORCA_BIN orchestration task-list --run <run_id> --json` と `$ORCA_BIN orchestration worker-show --dispatch <id> --json` で調べ、Step 5 と Step 6 と同様に片付ける |
| worker が報告せずに停止すると、組全体の待機が timeout する | 同じ inspection を行う。状態は `.dispatch/<slug>/` に、タスクごとに 1 ディレクトリある |
| 要件の相談、レビューの上限、分け方の承認では、worker が人の回答を待つ | `ask_via=terminal` なら worker の端末で答える。`ask_via=parent` なら待機が終了コード 6 で出した `reply` コマンドに回答を渡して再開する。通常の `direct` や `plan` のタスクが要件不足で止まった場合は、理由を `result.md` に記録する |
| 差し戻された worker は同じセッションで作り直す。この skill はそのラウンド数を制限しない | 待機の出力を見る。差し戻しは理由付きで 1 行ずつ出る。検査を満たせない worker は、失敗するか待機が時間切れになるまで差し戻され続ける |
| レビューは 5 ラウンドごとに止まる | ラウンド 5（以降 10、15、…）が needs_work なら、レビューされる側が `ask_via` の示す場所で、あと最大 5 ラウンド追加するかを人に尋ねる。`--issue` の実行には尋ねる相手が居ないのでラウンド 5 で止まる。答えが「追加しない」のとき、または `--issue` の実行が止まるとき、その役は未解決の findings を `result.md` に記録し、手元の最良版を保つ。統合する前にその節を読む |
| agent がどのアカウントでサインインするかは選べない | Orca の CLI には `account add` と `account list` しか無く、アクティブなアカウントを選ぶ口が無い。切り替えは Orca アプリで行い、現状は `$ORCA_BIN account list --json` で読む |
| setup hook は頼まない限り走らない | `setup` を `run` にする。setup が失敗した worktree には worker が付かないので、失敗は「起動を拒む」形で見える（不可解な成果物としてではなく） |
| pull request は作るだけで、この skill が merge もレビューもしない | 自分でレビューして merge する。issue は pull request がマージされたときに閉じるのであって、実行が終わったときではない |
| reviewer の verdict が配送を拒まれ、成果が無レビューのまま残ることがある | 2026-09-12 に 3 Run 中 2 Run で観測: 依頼側が待つのをやめて決着したため、その dispatch がもう verdict を受け付けず、`orca-send.ts` が未配送として報告した。findings ファイルはディスクに残る。だから待機も Step 4 もそのファイルをレビューとは数えず、どちらも `sent.json` の配送記録を読む。待機は `accepted UNREVIEWED` と言い、Step 4 は `--allow-unreviewed` を渡すまで merge を拒む |
| 待機を起動し直す者は居らず、止まったことを知らせる者も居ない | 最大 24 時間常駐するのでホストに止められうる — worker 自身のテストがマシンのメモリを使い切った場面で 2 回観測した。`wait.json` を読む（Step 3）か、`orca-recover.ts` を走らせる。何かを判断する前にそう言う。起動し直すのは常に安全である。`setsid` で切り離せば生き残るが、その exit code はどこにも届かなくなる |
| 新しい worktree が親 checkout の「いまの」HEAD から切られない | Step 2 では Orca が起点を選ぶ。2026-09-12 に観測: 先のタスクを取り込んだあとに切った worktree が取り込み前の base のままで、そこで実装すると既に入っている変更を知らないまま働くことになる。Step 2 は**自分が作った** worktree を親の HEAD まで早送りしてそう言い、両者に祖先関係が無ければ起動そのものを拒む。再利用した worktree には触らない — 動かすと進行中の作業を巻き戻しかねないからである。孫タスクは子（進行役）のブランチを名前で指定して切る |
| 待機が新しい段に気づくのは、そこからの message が届いたときである | 知らない dispatch を名指しする最初の message で `workers.json` を読み直すので、Step 3.5 に再起動は要らない。その最初の message が来るまで新しい役は進捗行に出ないが、それは段の起動に失敗した印ではない |
| worker が自分のレビュー待ちを取れないことがある | 2026-09-11 に観測: `exec` は、Orca がその Run で既にアクティブな actionable waiter を持っていたためレビュー待ちを開始できないと報告し、verdict の無いまま成果を差し出した。worker には「この拒否はメールボックスが塞がっているという意味であって、レビューが使えないという意味ではない。待ちをもう一度走らせよ」と指示してある。それでも無レビューで終わったときは待機がそう名指しする — log に `accepted UNREVIEWED`、その役の最終行に `review=unreviewed` が出る |
| `phase_b=on` は 2 段目を人が起こす必要がある | Step 3.5 が起こす。設計だけのタスクはユーザーが頼んだときに起こす。その他は起動した worker が全員決着すると、待機は 9 で返り、`exec` が起動されていないタスクを `unstarted_role` の行で名指しする。ほかのタスクがまだ働いている間は、それを 1 回だけ log に出して待ち続ける |
| `phase_b=on` はタスクごとに worker と worktree を 1 つずつ増やす | 計画と実装を分ける価値があるとき以外は off のままにする。計画は書かれたなら `.dispatch/<slug>/plan.md` に残る |
| `--issue` の実行は crash から自力で再開しない | 次の実行の `reconcile` が claim を見つけ、何も走っていなければ release し、走っているかもしれなければ実行を止める |
| 遅い 1 件がそのバッチの残りを待たせる | 待ちはバッチ単位である。長くなると分かっている issue があるならバッチを小さくする |
| ユーザーが操作した端末は解放されず、端末が無くなったあとも Orca はその worker を `retained` として一覧に残すので、同じ Run の後の dispatch で [C7] が止まる | Orca はそうした端末を `ownershipState: user_owned` にし、`worker-release` は `retainedReason` が何であっても `ok` を返して何も閉じない: `user_takeover` で観測し、Step 3 の retain が付ける通常の `user_requested` でも 2026-09-23 と 2026-09-24 に 4 Run の `design` の端末で観測した。その出力も archive されない。Step 5 はその release を提示せず、理由を示す。worktree を消すと端末も一緒に閉じる — release が通らなかった場面で `$ORCA_BIN worktree rm --worktree "id:<worktree id>"` は成功した（2026-09-11 と 2026-09-24 に観測）ので、そのタスクについては Step 6 でそちらを承認する。その後も Orca はその worker を `retained` として一覧に残すので、dispatch が消えた Run を使い回さず新しい Run を起こす。[C7] の範囲は Run 単位なので、新しい Run は影響を受けない。設計だけのタスクがある Run では、`cleared-<run_id>.txt` が先に片付けたタスクを記憶し、残りの片付けに進める |
| この版が扱えない batch は acknowledge されないまま親 terminal の queue を block する | acknowledge しない。`received.json` と `result.md` を確認する。guarded manual integration でも queue は解消されない。後続の dispatch は別の Orca terminal から開始し、launch 時にはその `ORCA_TERMINAL_HANDLE` が使われる |
| Orca が `release_pending` / `release_unknown` と報告する dispatch は片付けられない | [C1] がそのタスクを止める。端末・worktree・記録をそのまま残し、`$ORCA_BIN orchestration worker-show --dispatch <id> --json` で調べる。`release_pending` は自然に確定しうるが、`release_unknown` は判断が要る |
| failure / edge receipt fixture の一部は simulated のままである | 実機 E2E は worker 1 本の成功経路に加え、**レビュー 2 役の成功経路**、`check` の wait/ack、`worker-release` の別 state、terminal/worktree cleanup の実機 receipt まで証明した。**failure と rejection の receipt は依然 simulated** であり、それを消費する経路に依存する前に capture する |
| 停滞したタスクは知らされるだけで、ユーザーが言わない限り何も止まらない | worker は期限なしで待つ。待機は進捗の無いまま 2 時間経つと終了コード 8 で抜け、Step 3 が待ち続けるか役を止めるかを尋ねる。`--issue` の実行は `stall.json` に記録するだけで待ち続ける |
| Orca は、働いている worker を `start_unknown` と言い続けることがある | 2026-09-24 に観測: Orca は codex の worker のターン開始を観測できず、その worker が働き続けている間もこの state のままだった。待機はそれを待ち続け、死んでいれば停滞（終了コード 8）として知らせる。そうした worker を起こすために端末へ入力するものは無い — 死んだ worker はシェルを残していることがある — ので、worker 自身の待ちに頼る。起動が終わらなかった役なら、`orca-recover.ts` が画面を見せ、`--adopt` か `--restart` を選ぶ（Step 3） |
| 3.10.16 までの `--phase exec` や `--resume` が起動した dispatch は、別の Run に在ることがある | 2026-11-10 に観測: 同じ端末から 2 つの Run を起動すると、`exec` と `exec_review` があとで起動した Run に作られ、記録した Run の待機には何も届かず、もう一方の Run の待機は知らない dispatch のメールで止まった。`$ORCA_BIN orchestration worker-show --dispatch <id> --json` の `result.dispatch.runId` が Run を示す。`orca-recover.ts` はそうした役を拒否し、両方の Run を名指しする。止めるかはユーザーと決める。今の版は起動のたびに Run を名指しする |
| codex は repository ごとに 1 回、信頼するかを尋ね、それまで起動は `agent-trust-workspace` で失敗する | その worker の画面でフォルダを信頼するか、`trust_level = "trusted"` を持つ `[projects."<本体の checkout>"]` を `~/.codex/config.toml` に足す。Step 2 と `orca-recover.ts` が正確な行を出す。codex はその信頼を repository の本体の checkout に記録するので、以後の worktree は尋ねられずに起動する。そのあと `orca-recover.ts` で失敗した起動を置き換える |
| 手元のブランチが origin にも pull request の head のコミットにも無いと、merge された pull request のタスクは `pr_merged` でも残る | head ブランチが origin から消えているとき（GitHub の設定か `gh pr merge --delete-branch`）、merge のあとに手元のブランチへコミットを足した場合、GitHub で足したコミット（Update branch や提案された変更）が手元のブランチに無い場合、`gh` が head のコミットを返さない場合にそうなる。ブランチを確かめてから、worktree は `$ORCA_BIN worktree rm --worktree "id:<worktree id>"` で、`.dispatch/<slug>` は手で消す |
| `pr_created` と `pr_merged` では、何かを残すタスクは dispatch 記録も残し、あとで Step 5 もそれらを提示しない | ユーザーが操作した端末は、worktree を消すとその端末を尋ねずに閉じるので worktree ごと残す。未コミットの変更がある worktree など、Step 5 が残すものも同じく残る。Step 5 は pull request のタスクの worktree と記録を提示しないので、確かめたら worktree を `$ORCA_BIN worktree rm --worktree "id:<worktree id>"` で、`.dispatch/<slug>` を手で消す。遠くのマシンの worktree には、下のそのマシンの行にある `--environment` 付きのコマンドを使う |
| --autoの持ち主のいないworktreeはSlackの定期報告で区別できない | tickのstdoutが名指しし、report.jsonのhosts[].usedには数として含まれる。Slackの定期報告はマシンの名前とつながるかだけを出し、数は出さない |
| --autoはworker_doneを失った役を決着できない | --max-waits 1では猶予の時計が毎回初期化されるため、見積もり時間を超えて尋ねられ、答えが無ければ見積もりの 3 倍で止まる。Runと退避した記録を調べる |
| --autoは遠隔の空きディスクを1時間に1回までしか測らない | 測定の間は最後の値を使い、そのあと起動したworktreeの分は引かない。マシンのlanesが上限になる。起動時に質問するシェル（oh-my-zshの更新の確認など）は測定のコマンドの先頭を飲み込むので、質問が出なくなるまでそのマシンの測定は失敗する |
| --auto の実装対象は Issue ごとに 2 リポジトリまで、同じ 1 台で動かす | 3 つ以上の対象は Ready_Eng に回す。途中の merge 失敗は partial-merge コメントと In review にし、残りは人が merge する |
| --autoのmailの役はレビュー後も `review=unreviewed` と出ることがあり、遠隔役は `orca-recover.ts` で置き換えない | メールには `sent.json` が無いため、仕上げは返されたverdictと計画の結果を読む。遠隔役はOrcaで調べる |
| --autoは遠隔での人の操作や未コミットの変更を確実には検出できない | forceで消すとその変更は失われうる。localのuser-ownershipの保護を遠隔worktreeには期待しない |
| --autoの大きな封筒はLinuxサーバーでは未確認 | OSが大きい引数を拒んだら、workerには120000バイト未満へ要約して再送するよう指示する |
| 子が分けて回すとセッションが増える | 子（進行役）と必要なレビュー役で最大 2 セッション、孫タスクごとに最大 4 セッション。同時に動かす孫タスクは最大 4 つ。分け方の承認を求めるときに合計を伝える |
| Orca が孫の起動を許可している必要がある | Settings > Orchestration の Nested worker depth を 2 以上にする。深さが足りずに起動を拒まれたら、子（進行役）が設定の変更をユーザーに頼み、待つ |
| Orca が子（進行役）の端末に受信を知らせる | `You have 2 orchestration messages. Run …` などの行が子（進行役）の端末に入る。その端末で質問に答えるときは、通知が回答に混ざっていないかを確認する |
| 分ける進め方は `divide` | ほかの進め方、`--issue`、`--auto` は 1 本で進める。孫タスクはさらに分けられない |
| 設計だけのタスクを実装に進めるには元の端末が必要 | 別の端末からは計画のパスを依頼に書いて新しく dispatch し、元のタスクを `--not-used` で記録する |
| 遠くのマシンで動かせるのは「Simple」と「設定どおり」だけ | ほかの進め方はこのマシンで動かす。成果は pull request で、選んだときは直接 merge で届く。遠くの失われた worker は回復しない: その役を止め、別の slug でタスクを起こし直す |
| 遠くのマシンの未コミットの変更、push していないコミット、人がしたことは、ここからは見えない | `pr_created` と `pr_merged` では worktree を尋ねずに消すので、人がそこで作業するなら `cleanup` を `end` のままにする。変更したファイルか未追跡のファイルがある worktree の削除は、そのマシンの Orca が断り、タスクはそのファイル名を言うメッセージと一緒に残った（2026-12-23 に Orca 1.4.319 で実測）。`end` のときと、片付けがそのマシンに残した worktree では、どれもそのマシンで中身を見てから、worktree を `$ORCA_BIN worktree rm --environment <environment id> --worktree "path:<worktree のパス>"` で消す。`.dispatch/<slug>` をここで手で消すのは最後、Run のほかのタスクを片付けたあとにする。Orca はそのタスクの worker を一覧に出し続けることがあり、それが自分のものだと Step 5 に伝えるのは記録だからである |
| 遠くのマシンのタスクは、pull request にあとからコミットが足され、squash merge され、ブランチが消えていると残る | その worktree のコミットが保存済みだと示すものが origin に無い。そのマシンで中身を見て、worktree とブランチをそこで消し、`.dispatch/<slug>` をここで手で消す。上の行と同じく最後にする |
| 1 回分を取り込んでも、タスクは終わらない | `orca-merge.ts` はその回を記録し、タスクは終わっていないと言う。`orca-round.ts finish` で worker に終わりを伝え、終わるのを待ってから、`orca-merge.ts` をもう一度実行する。Step 5 が worktree と記録を提示するのはそのあとである |
| 遠くのマシンから直接 merge したブランチは origin に残る | この skill は origin のブランチを消さない。merge したものを push したあと、片付けが表示するコマンドで手で消す |

## ディスク上の状態

タスクごとに `.dispatch/<slug>/` が 1 つあり、そこに `request.md`、`run.json`、`workers.json`、
`received.json`、`integration-result.json`、`wait.json`（待機が毎周回残す鼓動）、
`sent.json`（このタスクが実際に配送した message の記録）、`stall.json`（停滞を見つけた時刻と、
ユーザーが待ち続けると答えた時刻）、`human.json`（役が人を待っているのを待機が最後に見た時刻）、
`roles/design/{status.json,result.md}`、ユーザーが止めた役には `roles/<role>/stopped.json`、
その役が最後に端末で尋ねたときの `roles/<role>/awaiting-user.json`、
`brainstorm` の design が書いたときは `spec.md` / `plan.md` がある。
1 つの Run のタスクは `run.json` に同じ `run_id` を持ち、`workers.json` にそれぞれの worktree を
持つ。`workers.json` の `roles` map は役ごとに 1 entry を持つので、後段の stage が何も動かさずに
役を増やせる。`workers.json` には、dispatch を始めたときの `cleanup` のモードも記録する。

進め方を選んだタスクでは、`workers.json` に `weight`・`design_mode`・`review_mode`・`phase_b` を記録する。`building.json` は後から実装を起こし始めた印である。`divide` は `split: "on"` と、起動時に固定した孫タスクの設定 `part_config` を記録する。

遠くのマシンのタスクは、`environment` と `transport: "mail"` に加えて、`origin: "manual"`、`machine`（マシンの名前）、`machine_checkout` を `workers.json` に記録する。

続けて頼むSimple のタスクは、`workers.json` に `light_mode: "rounds"` を記録し、`roles/design/round.json` を持つ。最後の報告の番号・コミット・nonce と、知らせたかどうか、何と答えたかが入る。

子が分けて回すタスクには、`division.md`（孫タスクと共有する取り決め）、`division.json`（承認された一覧と同時実行数）、`parts.lock`（起動コマンドの実行中の印）、`split-guide.md`（子（進行役）の手順）、`parts/<part>.md`（孫タスクの依頼）、`parts.json`（孫タスクの Run と子の端末）、`parts-seen.json`（処理済みメールの ID）、孫タスクごとの `.dispatch/<part>/` がある。孫タスクは同じ形の記録を持ち、`workers.json` に `part_of` を記録する。
`roles.<role>.creates` には worktree の作成を頼むたびに印の comment と Orca の答えを記録する。作成結果が不明な間、答えは空である。
`integration-result.json` の `not_used` は孫タスクを取り込まない理由で、`stopped.json` の `confirmed_at` は Orca が停止を確認した時刻である。

`orca-recover.ts` が置き換えた役は、置き換えた dispatch を `superseded` に並べる。最新の起動が
ready にならなかった役には `start_incomplete` の印が付く。終わった役に Orca が起こした followUp の dispatch は、その役の `follow_ups` に並ぶ。

設計だけのタスクがある Run で先に消した記録の dispatch は、その隣の `cleared-<run_id>.txt` に控える。

Step 5 はその隣に `.dispatch/cleanup-<run_id>.json` を書き、`auto` と `sweep` も判定するときに同じファイルを書く。Step 6 の `run` が実行するのは、この計画にある提示だけである。手で再開・片付けするために必要なものはすべてここにある。`.dispatch/` は
repository の `info/exclude` に加えるため、ユーザーの `git status` には現れない。
