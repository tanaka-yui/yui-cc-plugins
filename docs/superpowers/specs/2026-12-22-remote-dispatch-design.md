# 普段の dispatch を遠くのマシンへ振る

2026-12-22。ユーザーとの対話で決めた設計。関わるのは orca-team-dispatch-task だけ（`--auto` の挙動は変えない）。2026-12-21 の spike（このMac = 親、Mac 2 = 遠く、Orca 1.4.316 の両方）の結果を前提にする。

## 1. 目的と背景

`--auto` は 3.x の C2b から、ペアリング済みの Orca サーバー（遠くのマシン）へ Issue を振れる。普段の dispatch（`/orca-team-dispatch-task` で人が依頼を分けて起こすもの）は、親のマシンでしか worker を起こせない。手元のマシンが埋まっているときに、空いている別のマシンへタスクを振りたい。

普段の dispatch の divide（`--weight divide`）は、子（進行役）が孫タスクをいくつ起こすかが事前に分からない。機械的に空きを数えて自動で割り振ると、起こし方によってはマシンの限界を超える。そこで**振り先は人が Step 1b でタスクごとに選び**、キューや空きの管理はしない。遠くで divide を回すときは、**子を遠くで起こし、孫も同じマシンで起こす**。孫の数の上限はマシンごとに設定に持ち、親が子に渡す。

**成功の形:** Step 1b で「このタスクは Mac 2」と選べば、そのタスクの役（divide なら子と孫まで）が全部 Mac 2 で動き、親は今までどおり待機・質問の取り次ぎ・PR までを手元の端末で受け持つ。成果は PR として手元の親ブランチへ向けて出る。

## 2. 目標・目標外・失敗条件

目標

- 遠くのマシンの定義を global 設定に持つ（`--auto` の `hosts` とは別）。`make setup` とスキルの `--setup` の両方で、マシンごとに次を記録できる: Orca の environment、表示名、orca の実行ファイル、プラグインの版、使える agent、リポジトリごとの checkout（selector）と Orca への登録の有無、孫の上限。
- Step 1b で、遠くの dispatch が有効で使えるマシンがあるとき、タスクごとに振り先（このマシン / 遠くのマシン）を尋ねる。マシンごとの動いている worker の数と空きメモリを見せる。
- 遠くに振ったタスクは、重さ（weight）を light / configured / discuss / design-only / divide のどれでも選べる。
- 遠くのタスクの取り込みは PR だけ。
- 遠くの divide では、子（進行役）が遠くのプラグインで孫を同じマシンに起こす。孫の上限はマシン全体の値で、親が 1 回の dispatch の中で divide のタスクに分けて渡し、コードが守る（6.7）。
- 遠くのタスクの後片付けを Step 5 / Step 6 で扱う。

目標外

- 別の親の会話（別の Run）や `--auto` から同じマシンに振った分まで合わせて孫の上限を守ること（ユーザーの決定。README と SKILL.md に書く）。
- 空きに応じた自動の割り振り、キュー、マシンをまたぐ再配置（`--auto` だけの機能のまま）。
- 遠くのタスクの質問を遠くの端末で直接答える形（`ask_via=terminal`）。最初の版は親への取り次ぎ（`ask_via=parent`）に固定する（6.4）。
- 遠くの worker の回復（`orca-recover.ts` の nudge / adopt / restart / replace）。今の RC52 と同じく遠くの役には何もしない。止めて起こし直すのは人。
- 遠くのマシンへのプラグインのインストール・更新。入っている前提にし、setup が置き場所と版を確かめるだけ。
- 1 タスクで 2 リポジトリ（`--auto` の C2b2）の普段の dispatch 版。
- `--auto` の挙動・設定・状態の変更。

失敗条件（動いても失敗とみなすもの）

- 遠くのタスクが、親の未 push のコミットを知らずに古い向き先から始まる（6.2 で止める）。
- 遠くのタスクの成果が、親から origin 上で確かめられないまま「取り込んだ」「保存済み」と表示される。
- 1 回の dispatch（1 つの Run）で同じマシンに振った divide の孫が、合わせてそのマシンの上限を超えて同時に動く。
- 遠くの worktree を、成果が origin に保存されている証拠なしに消す。
- 遠くのマシンを選ばなかった dispatch の挙動・指示文・記録が変わる（既存の file transport の bash の期待値は変えない）。

## 3. 前提と制約（コードと spike から）

- **普段の dispatch（file transport）は親のディスクに頼る。**worker は spec / plan / status / completion / review を親の status dir に絶対パスで書き、`completion.ts` などを親のプラグインのパスで呼ぶ（`bin/orca-start.ts` の `qNode` と status dir のパス）。遠くからはどちらも見えない。
- **`--auto` の mail transport（`lib/mail-spec.ts`）はそれを避けている。**受け渡しは全部 Orca のメール、成果は封筒（`lib/mail-artifacts.ts`）、レビューは親の待機の取り次ぎ（`orca-wait.ts` の `relayReview`）。ただし無人向けで、指示文に「人に質問しない」とあり、`orca-start.ts` は `--weight` と `--transport mail` の組み合わせを断る（1942 行）。役の形は design（planOnly か integration）/ design_review / exec / exec_review だけ。`orca-cleanup.ts` は mail の記録を「--auto のもの」として扱わない（1199 行）。
- **spike（2026-12-21）で確かめたこと**（記録は付録 A）:
  - 遠くの子の端末から `run-create` / `task-create` / `worker-start` が通り、孫の worktree が遠くにできる。子の Run は遠くのサーバーにだけある。
  - 孫の `worker_done`（ids 付き）は子の Run に届く。子の `ask --wait` は親の `run:<親の Run>` に question で届き、親の `reply` が子に返る。子の `merge_ready` / `worker_done` は自分の Run を作ったあとでも親に届く。
  - 親の `worker-stop` は遠くの子から孫まで連鎖して止める。
  - 親から子への `send --to dispatch:<子>` は子の Run へ振り替えられ、子の `check --terminal <自分> --peek --wait` で読める。
  - Orca 1.4.316 の worker → 親の `--type status` は `--thread-id` が無いと届かない（3.35.1 で mail の指示文を直した）。
- **遠くの worktree は `origin/<向き先>` からしか作れない。**遠くのマシンは親の手元のコミットを見られない。

## 4. 作り方の候補と選んだもの

| 案 | 中身 | 良い点 | 弱い点 |
|---|---|---|---|
| **1. mail transport を広げる（採用）** | 親が status dir と workers.json を持ち続け、遠くの役を `worker-start --on` で 1 つずつ起こす。受け渡しは mail transport に重さ・質問・spec/plan の封筒を足して使う。divide の子だけが遠くのプラグインで孫を回す | 親の待機・停止・PR が既に mail の役を扱える。2 台での通し（2026-11-16）が済んだ経路に乗る。状態が親の 1 か所 | 無人向けの指示文が大きくなる。レビュー往復は親の取り次ぎを 1 回ずつ挟む。遠くの片付けの規則を `--auto` 専用の作りから手動の Step 5/6 へ移す |
| 2. 遠くのまとめ役に任せる | 遠くのタスクごとにまとめ役を 1 人起こし、まとめ役が遠くのプラグインで file transport のまま役を回す。親とは質問と最後の成果だけ | 遠くの役は実績のある file transport のまま。A/B/C が 1 つの仕組み | タスクごとに agent が 1 人増える。親の Step 2〜4 を LLM がやるので単純なタスクにも判断の層が挟まる。親から各役が見えにくい |

外した案: 親が遠くの端末でプラグインのコマンドを走らせて読む形（1 回数秒〜30 秒、oh-my-zsh の確認で落ちる実例あり）。共有ファイルシステム（Orca の外の仕組みでマシンを選ぶ）。

**ユーザーは案 1 を選んだ。**状態を親が 1 か所で持ち、遠くでプラグインを走らせるのは divide の子に限られ、単純なタスクに余計な agent を挟まないため。

## 5. 段階

1 本の spec で、出す単位は 3 つに分ける。それぞれ単独で使える。

| 段 | 遠くで使える重さ | 主な中身 |
|---|---|---|
| A | light、configured（`design_mode` が brainstorm でも遠くでは plan に落とす） | 設定と setup、Step 1b の振り先、mail での起動（重さ付き。`phase_b=on` なら計画のあとの遠くの exec も）、待機、PR、後片付け |
| B | A ＋ discuss、design-only、configured の brainstorm | 親への質問の取り次ぎ、spec / plan の封筒、design-only のあとの Step 3.5（遠くの exec） |
| C | B ＋ divide | 遠くの子の指示文（mail で上へ、遠くのプラグインで下へ）、遠くの status dir の作成、孫の上限 |

A の段で遠くを選べない重さは、Step 1b で遠くのマシンを選んだときに選択肢に出さない（自由入力で来たら理由を言って断る）。

## 6. 設計

### 6.1 設定

global 設定（`~/.claude/config/orca-team-dispatch-task/config.json`）に `remote` を足す。project 層には置かない（マシンは端末の持ち物で、プロジェクトに commit されると困る）。

```json
{
  "remote": {
    "enabled": true,
    "machines": [
      {
        "environment": "<Orca の environment id>",
        "name": "Mac 2",
        "orcaBin": "/Applications/Orca.app/Contents/Resources/bin/orca",
        "pluginVersion": "3.38.0",
        "agents": ["claude", "codex"],
        "maxParts": 2,
        "repos": {
          "tanaka-yui/yui-cc-plugins": { "selector": "id:<repo id>", "checkout": "/Users/.../yui-cc-plugins", "verified": true }
        }
      }
    ]
  }
}
```

- `enabled` が false か `machines` が空なら、Step 1b は今までと何も変わらない（問いを足さない）。
- リポジトリの鍵は origin の `owner/repo`（`--auto` と同じ `canonicalKey`）。global 設定なので、親の checkout の origin で引く。
- `verified` は setup が「selector がそのリポジトリの checkout を指し、origin が一致する」ことを確かめたときだけ true（`lib/setup-host.ts` の `listRemoteRepos` / `checkRemoteRepo` と同じ確かめ方）。
- `maxParts` は**そのマシン全体で**同時に動かす孫タスクの数の上限（ユーザーの決定）。1〜`MAX_RUNNING_PARTS`（4）。省略時は 1（大きいマシンだけ人が上げる）。4 より大きい値は許さない（今の `parts.ts` の検査が 4 を超える承認を無効と読むため）。孫タスク 1 つは設定の役の数だけ worker を持つ（最大 4）ので、setup の問いにそう書く。
- 形の検査は `lib/config.ts` 側に置き、壊れた `remote` は Step 1b で 1 行言って遠くを出さない（dispatch 全体は止めない）。

### 6.2 setup（`make setup` とスキルの `--setup`）

部品は 1 つ（新しい `lib/remote-setup.ts`）にまとめ、入口を 2 つ用意する。

- **`make setup`**（`lib/settings-setup.ts` の対話）に 4 段目「遠くのマシン」を足す。今の 3 段は変えない。
- **スキルの `--setup`**（SKILL.md の S0〜S4）は Claude の中で動き TTY が無いので、対話の入口は使えない。非対話の入口（例: `node bin/orca-remote.ts list | probe --environment <id> | save --environment <id> ... | remove --environment <id>`）を作り、SKILL.md は AskUserQuestion で尋ねてからそれを 1 行で呼ぶ（bash block に判定を書かない規則のとおり）。

4 段目 / `--setup` で尋ねること:

1. 遠くの dispatch を使うか（`enabled`）。
2. マシン: `orca environment list` の一覧（`listHostChoices`）から選ぶ。
3. マシンごとに確かめる（`probeRemote` の端末を使う。1 回数秒〜30 秒かかると先に言う）: orca の実行ファイル、Node の版（22.18 以上）、`claude` / `codex` があるか、プラグインが入っているかとその版。**プラグインの版が親と違えば知らせる**（setup では止めない）。`claude` / `codex` の有無は `agents` として記録する。

**プラグインの置き場所は設定に保存しない**（設計の判断。builder check で指摘）。`installed_plugins.json` の `installPath` は版を含むので、保存すると更新のたびに古くなる。遠くの子（進行役）が遠くで `installed_plugins.json` の user scope の `installPath` を読んで解く（`bin/orca-auto-launch.ts` の `resolvePluginRoot` と同じ選び方）。ファイルは `$CLAUDE_CONFIG_DIR/plugins/`、無ければ `~/.claude/plugins/` の順に探す（Orca のプロファイルで動く claude は前者、codex は環境変数を shell に渡さないので後者になりうる）。設定には、setup で確かめたときの版だけを `pluginVersion` として残す。
4. 今のリポジトリ（親の checkout の origin）について、そのマシンの checkout: `repo list --environment` から origin が一致するものを既定にし、無ければパスを聞いて `repo add --environment`（`addRepo`）で Orca に登録する。登録したかを記録する。
5. 孫の上限（`maxParts`）。

ほかのリポジトリの checkout は、そのリポジトリで setup を走らせたときに足す（global 設定にマシンごとの `repos` として溜まる）。

### 6.3 Step 1b の振り先

- 遠くの dispatch が有効で、このリポジトリを `verified` で持つマシンが 1 台以上あるときだけ、振り先の問いを足す。持たないマシンは「このリポジトリの checkout が未設定」と 1 行で示し、setup の呼び方を言う。
- 問いの前に、新しい読み取りの入口（例: `orca-state.ts machines`）がマシンごとの状態を印字する: つながるか、動いている worker の数、空きメモリ（`orca diagnostics memory --environment <id> --json` の `hostAvailableMemoryMb`。`--auto` と同じ読み方）。worker の数の読み方（`worker-list --include-remote` か `agent list --environment` か）は作る人が実機で確かめて決める。
- 問いの形は**作る人の判断**でよいが、AskUserQuestion の 1 回 4 問の上限と今の問い（重さ・取り込み方・質問先）を圧迫しないこと。案: 1 問で「振り先の割り当て案（タスク → マシン）」を推奨として示し、選択肢は「この割り当て」「全部このマシン」、細かい変更は自由入力。
- **divide の孫の上限の分け方**（ユーザーの決定）: 同じマシンに divide を k 個振るときは、マシンの `maxParts` を k で割って配る（余りは先のタスクから 1 ずつ）。分けた数を振り先と一緒に見せる（「Mac 2: A に 2、B に 2（上限 4）」）。k が `maxParts` より多ければ、超えた分の divide はそのマシンに振れないと言い、選び直してもらう。計算は入口がして印字する。
- **役の agent がそのマシンに無いとき**（設計の判断。builder check で指摘）: そのタスクの重さが起こす役の agent（設定の組。light なら `roles.light`）のうち、マシンの `agents` に無いものがあれば、そのタスクの振り先にそのマシンを出さず、理由（「Mac 2 に codex がありません」）を 1 行言う。マシンごとの役の上書きは最初の版では作らない。divide は孫の役（`part_config` の組）も含めて確かめる。
- **遠くのタスクの取り込み方は PR に固定**し、取り込み方の問いは「このマシンのタスク」にだけ効くと書く。全部が遠くなら取り込み方の問いを出さない。
- **遠くのタスクの質問先は親に固定**（6.4）。全部が遠くなら質問先の問いを出さない。
- **向き先の確かめ**: 遠くのタスクがあるとき、親の今のブランチが origin にあり、手元の HEAD と origin の SHA が一致することを確かめる（入口が印字する）。違えば遠くを選べない理由（「push してから」）を言い、遠くのタスクを起こさない。親が勝手に push はしない。

### 6.4 起動（Step 2）

- `orca-start.ts` に遠くの起動を足す。今の `--transport mail` の旗の組（`--on` / `--host-repo` / `--base-branch` / `--worker-orca`）を Step 2 の 1 行で渡すのではなく、**`--machine <environment>` の 1 つで、設定から selector・orca・向き先（`origin/<親の今のブランチ>`）を入口が引く**（SKILL.md の block に値を運ばせない）。記録（workers.json の `transport` / `environment` / `host_repo` / `base_branch` / `worker_orca`）は `--auto` と同じ形にし、待機・停止が今の分岐で読めるようにする。workers.json に `machine` 名と `origin: 'manual'`（`--auto` の mail と区別する印。名前は作る人が決める）を足す。
- `--weight` と mail の組み合わせを、`--machine` のときだけ許す（`--auto` の `--transport mail` の直接の呼び出しは今までどおり `--weight` を断る）。
- `integration` は `pr` に固定し、`ask_via` は `parent` に固定する（渡された値が違えば断るのではなく、固定したことを 1 行言う）。`cleanup` は今の PR の規則に従う（`end` / `pr_created` / `pr_merged`）。
- **Sol 6.2 の速度（`service_tier`。3.35.2 で入った）は、親が遠くに直接起こす役には効かない。**`worker-start` に速度の旗が無く、手元の役には worktree の `.codex/config.toml` を起動の間だけ書き換えて渡しているが（`lib/codex-tier.ts`）、親は遠くのファイルを書けない。遠くの役はそのマシンの Codex の設定で動く（今の `--auto` と同じ）。黙って落とさず、遠くに振るタスクの役に `service_tier` があれば「速度は Mac 2 の Codex の設定に従う」と Step 1b で 1 行言う。遠くの divide の孫は、遠くのプラグインが自分のマシンで起こすので、`part_config` の組の `service_tier` がそのまま効く。
- 指示文は `renderMailSpec` を広げる。重さごとの差:
  - light: `roles.light` の組の 1 人。計画を result.md に書いてすぐ作る。レビューなし。
  - configured: 今の mail の design（＋設定どおり design_review / exec / exec_review）と同じ。
  - discuss / configured の brainstorm（段 B）: 質問は `orchestration ask --wait`（6.5）。superpowers:brainstorming の spec は封筒の `spec.md`、writing-plans の plan は `plan.md` に入れる。保存先と commit の上書きは file transport の指示文（ST94-99）と同じ方針。
  - design-only（段 B）: planOnly の design。`plan.md` / `plan-result.json` を封筒で返す（今の `allowedTarget` の planOnly と同じ）。Step 3.5 の `--phase exec` は記録した同じマシンで exec を起こす。
  - divide（段 C）: 6.7。
- `--auto` 専用の中身（`auto-result.json`、`needsReview` の規則、Issue 本文の囲み）は普段の遠くのタスクに出さない。成果の報告は file transport と同じ result.md を封筒で返す。
- **spec.md と plan.md は要約しない**（設計の判断。builder check で指摘）。親はそれを遠くの exec の指示文に全文で埋めるので、要約は作るものを黙って変える。今の mail の指示文の「封筒が大きすぎれば要約する」「Argument list too long なら 120 KB 未満に縮める」は result.md などに限り、spec.md / plan.md には効かせない。封筒が上限（256 KB）に収まらないときは、worker が失敗として報告し（`worker_done failed`、理由に大きさ）、親は Step 3 の失敗として扱う。ブランチに commit して origin 経由で渡す形は、計画役が commit しない今の約束（ST94）を崩すので採らない。
- `mail-artifacts.ts` の許すファイル名に、段 B の `spec.md` と段 C の `division.md` / `division.json`（親が表示と記録に使う分だけ）を足す。名前を全件検査してから書く今の規則は変えない。

### 6.5 質問（段 B）

- 遠くの役は `orchestration ask --question ... --wait` で尋ねる（spike Q3 で、遠くの子の ask が親の Run に届き、`reply` が返ることを確かめた）。親の `orca-wait.ts` の `openQuestions` → exit 6 → 親が `orchestration reply --id` で答える、という今の `ask_via=parent` の経路をそのまま使う。
- `ask --wait` の待ち時間の上限と、上限で戻ったときに尋ね直す指示は、file transport の `ask_via=parent` の指示文と揃える。
- 停滞の時計: 遠くの役は人を待っている間も heartbeat を送り続けさせる（3.35.1 で heartbeat が届くようになった）。質問の取り次ぎ中に時計を戻すのは今の `human.json` の仕組みのまま。

### 6.6 待機・PR・停止・後片付け

- **待機**: `orca-wait.ts` は今も mail の役（`transport: mail`）の merge_ready の封筒・heartbeat・レビューの取り次ぎを扱える。普段の dispatch で使うときに足りないもの（`--auto` の tick を前提にした分岐、`auto-result.json` を探す箇所）を洗い出して直す。受理の条件は今の mail と同じ（封筒の branch が記録と一致、head が origin と一致）。
- **PR（Step 4）**: 遠くのタスクは `orca-merge.ts` を使わない（記録が `pr` なので今も断る）。`orca-pr.ts` の前に、成果のブランチを親の checkout へ fetch する（`lib/remote-branch.ts` の `fetchBranch`。`--auto` の `auto-tick.ts` 1188 / 1219 行と同じ）。PR の向き先は親の今のブランチ。
- **停止**: `orca-stop.ts` は今も worker-stop を打てる。親の `worker-stop` が遠くの子から孫まで連鎖することは spike Q5 で確かめた。
- **後片付け（Step 5 / Step 6）**: `orca-cleanup.ts` が `transport: mail` を一律に「--auto のもの」として扱う箇所を、`origin: 'manual'` の記録では片付けの対象にする。判定は `lib/auto-cleanup.ts` の遠くの規則（A5-2〜4）と同じ証拠を使う:
  - 停止の証拠は `worker-show --dispatch <id> --environment <env>` の liveness `exited`（遠くの行に projection が無いため）。
  - worktree を消すのは、一覧の HEAD が自分 / 向き先の origin 上の祖先か、受理した integration の HEAD と一致するときだけ。
  - 遠くの未 push のコミットと人の操作は親から見えないので、守れるとは書かない。
  - 遠くの checkout に残る実装役の task branch（Orca の `--delete-branch` は取り込まれていないコミットのブランチを残す）は、消す手順を案内するだけ（親は遠くの git を打たない）。
  - 規則の共有のしかた（`auto-cleanup.ts` から取り出すか、写すか）は作る人に任せる。ただし判定の根拠は 1 か所に置く。

### 6.7 遠くの divide（段 C）

- 親は子（進行役）を遠くで mail の design として起こす（review_mode=on なら design_review も同じマシンに起こし、レビューは親の取り次ぎ）。
- **子の指示文は 2 つの面を持つ**:
  - 上（親）へ: mail の約束。分け方の承認の質問は `orchestration ask`、heartbeat、最後に merge 済みの 1 本のブランチを push して封筒の merge_ready。
  - 下（孫）へ: 今の split-guide（`lib/split-guide.ts`）と同じ手順を、**遠くのプラグインの置き場所と遠くの status dir** で書く。置き場所は子が遠くで解く（6.2）。
- **遠くの status dir**: 子が最初に、遠くのプラグインの新しい入口（例: `node <遠くの置き場所>/bin/orca-remote-task.ts init ...`）で `<遠くの checkout>/.dispatch/<slug>/` を作り、workers.json に `part_config`・`split: on`・子の Run・孫の上限を書く。値は親が指示文に埋める。`parts.ts` は、上限の読み方（下の「孫の上限」）のほかは今のまま、この task dir を読む。
- **遠くのプラグインが古いときは止める**（設計の判断。builder check で指摘）。親は指示文に必要な版（段 C を入れた版）を埋め、`init` はその版より古ければ（入口が無いときも）子に失敗を報告させる（`worker_done failed`、理由に遠くの版）。古い `parts.ts` は `max_running_parts` を読まずに 4 に落ちるので、警告だけでは孫の上限の失敗条件を守れない。Step 1b では setup が記録した版（`pluginVersion`）が古いマシンに divide を出さない（記録は古くなりうるので、最後の守りは `init`）。
- **孫の上限**: 値は、設定の `maxParts` を Step 1b で分けた、このタスクの取り分（6.3）。
  - 親の側: Step 2 で `--max-parts <n>` として渡す。`orca-start.ts` は、同じ Run の同じマシンにある決着していない divide の取り分と合わせて `maxParts` を超えるなら、何も作る前に断る。取り分は親の workers.json にも記録する。
  - 遠くの側: `part_config` の `max_running_parts` に入れる。同時に動く数を止めているのは `orca-start.ts --part-of` の `running >= agreed.atOnce`（1730 行）で、`atOnce` は承認の記録から来る。そこで `lib/parts.ts` の `approval`（`atOnce` の検査）、`record-division.ts` の `--at-once` の検査と既定（今は `MAX_RUNNING_PARTS`）、split-guide の表示（135 行）の 3 か所を、定数ではなく `max_running_parts`（無ければ 4）で読む 1 つの関数に揃える。手元の divide の既定（4）は変えない。
- 孫の取り込みは今の divide と同じく子のブランチへ merge。子は最後にそのブランチを origin へ push する。親はそれを PR にする（遠くで孫を merge したあと、1 本のブランチを 1 つの PR にする。ユーザーの決定）。
- 親の後片付けが見えるのは子（と子の design_review）の worktree まで。孫の worktree と記録は遠くの子の status dir にあるので、子の指示文で「merge 済みの孫は片付けてから merge_ready」とさせ、残ったものは親が場所を案内する（親は遠くのファイルを読めない）。**作る人はこの範囲を実機で確かめ、無理なら「遠くの孫の後片付けは遠くのマシンで `orca-cleanup.ts` を走らせる」案内に落としてよい。**

### 6.8 表示

- Step 2 のあとの端末の表（`lib/terminals.ts`）は、遠くの役に `--environment` を付けて今も出せる。マシン名を行に出す。
- 進捗の報告に、タスクごとのマシン名を出す。

## 7. 版と文書

- 段ごとに minor を上げる（3.36.0 / 3.37.0 / 3.38.0 の見込み）。plugin.json 2 つと marketplace.json を揃える。
- SKILL.md（正本）・`references/guide-ja.md`（完全な写し）・README（要約）・CLAUDE.md（開発の記録）を同じ commit で更新する。SKILL.md の bash block に判定を書かない規則と、`test-docs.sh` の SK 系を守る。
- 既存の file transport の bash の期待値と、`--auto` の mail の指示文の sha256（MS16）は変えない。普段の遠くの指示文は別のパターンとして足す。

## 8. 実装のあとに実機で確かめること

stub のテストのあと、このMac（親）と Mac 2（遠く）で使い捨てのリポジトリを使って通す。spike で確かめていない点:

1. 遠くで `orca-start.ts --part-of` と `lib/parts.ts` が動く（遠くの status dir、`identity:` の selector、`parts.lock`）。
2. 自分の Run を作った子（進行役）が送る `--thread-id` 付きの status（heartbeat・レビューの取り次ぎ）が親に届く。
3. 孫の worktree の `--base-branch refs/heads/<子のブランチ>` が守られる（spike では子にコミットが無く確かめられなかった）。
4. codex が遠くの子（進行役）になったとき。
5. 遠くの discuss で、brainstorming の質問が `ask` で親に届き、spec / plan が封筒で返る。
6. design-only のあとの遠くの exec（Step 3.5）。
7. 遠くの後片付けで、子と孫の worktree が基準の数に戻る。
8. 同じマシンに divide を 2 つ振り、孫が合わせて `maxParts` を超えて動かない。
9. 遠くのマシンの Orca が古い版のときの `--thread-id`（setup で版を記録して知らせる案もある）。
10. 遠くの divide の孫に、`part_config` の `service_tier`（ultrafast）が効く。

## 9. 作る人に任せること

- 入口とファイルの名前（`orca-remote.ts`、`orca-remote-task.ts`、`orca-state.ts machines`、`origin: 'manual'` の鍵の名前）。
- Step 1b の振り先の問いの具体的な形（6.3 の制約の中で）。
- worker の数の読み方（6.3）。
- 遠くの片付けの規則の共有のしかた（6.6）。
- 段の切り方の細部（段 A に入れるテストの範囲など）。

## 付録 A: spike の記録（2026-12-21、Orca 1.4.316、このMac = 親、Mac 2 = 遠く）

- Q1 PASS: federated な子の端末から run-create / task-create / worker-start が通る。子の Run は Mac 2 にだけある（手元の run-show は run_not_found、`--environment` で読める）。孫の worktree は `--base-branch refs/heads/<子のブランチ>` と Mac 2 の repo id で Mac 2 にできた。
- Q2 PASS: 孫の worker_done が子の Run に届いた（1 回目は ids 無しで `missing_task_id` で拒まれ、ids 付きの再送が届いた）。
- Q3 PASS: 子の `ask --wait`（自分の Run を作ったあと）が親の `run:<親の Run>` に question で届き、親の `reply --id` に子が答えを受けた。
- Q4: worker → 親の `--type status` は、ids の有無・自分の Run の有無にかかわらず `--thread-id` が無ければ受け手 0 のメモになる。`merge_ready` と `worker_done` は ids 付きで届く。`--thread-id` 付きなら届く（このMac と Mac 2 の両方で確認。3.35.1 で直した。自分の Run を作った子では未確認）。
- Q5 PASS: 親の `worker-stop --dispatch <子>` が孫へ連鎖した（B は stopped、liveness exited）。
- Q7: 親の `send --to dispatch:<子>` は `recipient_run_bound_redirect` で子の Run へ振り替えられ、子の `check --terminal <自分> --peek --wait` で読めた。dispatch の inbox は空。
- 未確認: 付録の前の 8 章。
