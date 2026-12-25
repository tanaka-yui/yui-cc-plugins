import {
  BASE_ANY,
  CLI_COMMAND,
  EMPTY_LONG_VALUE,
  FIELD_LABELS,
  FORM_KINDS,
  PRIORITIES,
  SLACK_APP_NAME,
  SLACK_APP_NAME_MAX,
  SLACK_BOT_SCOPES,
  TEMPLATE_REPORTER_HINT,
  TOKEN_DIALOG_TITLE,
} from './defaults.ts'
import { REPORTER_SLOT, renderKindMessage } from './form-message.ts'
import { nameOfHome } from './paths.ts'

import type { JsonObject } from './json.ts'
import type { FormKind } from './types.ts'
// アプリとボットの名前。同じワークスペースに別のホームのアプリがあっても招く・選ぶときに見分けられるよう、
// ホームの名前を付ける（名前の無い古いホームは今までどおり）。長い名前は Slack の上限に収まるよう末尾を切る
export const slackAppName = (name: string | null): string => {
  if (name === null) return SLACK_APP_NAME
  const room = SLACK_APP_NAME_MAX - `${SLACK_APP_NAME} ()`.length
  return `${SLACK_APP_NAME} (${name.length > room ? `${name.slice(0, room - 1)}…` : name})`
}
export const appNameOf = (home: string): string => slackAppName(nameOfHome(home))
// ワークフローとボタンの名前。アプリの名前と同じく、別のホームのものと見分けられるようホームの名前を付ける
// （フォームの題は Slack の上限が 24 文字と短いので付けない）
export const withHomeName = (title: string, name: string | null): string =>
  name === null ? title : `${title} (${name})`
export const manifestObject = (app: string): JsonObject => ({
  display_information: { name: app },
  features: { bot_user: { display_name: app, always_online: false } },
  oauth_config: { scopes: { bot: [...SLACK_BOT_SCOPES] } },
  settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
})
export const renderManifest = (app: string): string => JSON.stringify(manifestObject(app), null, 2)
// 手で作るワークフローの「チャンネルへメッセージを送信」に入れるテンプレート。{…} にフォームの変数を差し込む
export const renderTemplate = (kind: FormKind): string =>
  renderKindMessage(
    kind,
    (name) => {
      if (name === REPORTER_SLOT) return `{${TEMPLATE_REPORTER_HINT}}`
      if (name === 'title') return `{${FIELD_LABELS.title}}`
      if (name === 'priority') return `{${FIELD_LABELS.priority}}`
      return `{${kind.items.find((i) => i.name === name)?.label ?? name}}`
    },
    false,
  )
const formSteps = (kind: FormKind): string =>
  [
    `「${kind.title}」`,
    ...(kind.titled
      ? [
          `- ${FIELD_LABELS.title}: 短い回答、必須`,
          `- ${FIELD_LABELS.priority}: リスト選択、必須（${PRIORITIES.join(' / ')}）`,
        ]
      : []),
    `- ${FIELD_LABELS.repo}: リスト選択、任意（受け付けるリポジトリが 2 つ以上のときだけ。選択肢は受け付けるリポジトリ。テンプレートの「${kind.titled ? FIELD_LABELS.priority : FIELD_LABELS.category}」の行の次に「*${FIELD_LABELS.repo}:* {${FIELD_LABELS.repo}}」の行を足します）`,
    ...(kind.titled
      ? [
          `- ${FIELD_LABELS.base}: リスト選択、任意（向き先の候補が 2 つ以上のリポジトリがあるときだけ。選択肢は ${BASE_ANY} と候補のブランチ。テンプレートの「${FIELD_LABELS.repo}」の行（無ければ「${FIELD_LABELS.priority}」の行）の次に「*${FIELD_LABELS.base}:* {${FIELD_LABELS.base}}」の行を足します）`,
        ]
      : []),
    ...kind.items.map(
      (i) =>
        `- ${i.label}: ${i.options ? `リスト選択、${i.required ? '必須' : '任意'}（${i.options.join(' / ')}）` : `${i.long ? '長い回答' : '短い回答'}、${i.required ? '必須' : '任意'}${i.long && !i.required ? `（既定値に「${EMPTY_LONG_VALUE}」を入れます）` : ''}`}`,
    ),
    `- 添付ファイル: アップロード、任意、複数可。1ファイルだけなら任意のアップロードの質問を3つ並べます。`,
    `「チャンネルへメッセージを送信」のテンプレート:`,
    `\n~~~text\n${renderTemplate(kind)}\n~~~`,
  ].join('\n')
export const renderGuide = (name: string): string => {
  const CLI = `${CLI_COMMAND} --name ${name}`
  const app = slackAppName(name)
  return `Slack CLI にログインしているなら、この手順の代わりに \`make setup ${name}\` を使えます。
1. https://api.slack.com/apps の Create New App → From a manifest で社内向けカスタムアプリを作り、ワークスペースにインストールします。配布しません。有料プランが必要です。
\nマニフェスト:\n\`\`\`json\n${renderManifest(app)}\n\`\`\`
2. アプリの設定の OAuth & Permissions を開き、Bot User OAuth Token（xoxb- で始まる文字列）をコピーします。続けて \`${CLI} set-token\` を実行します（skill で進めているときは Claude が実行します）。
「${TOKEN_DIALOG_TITLE}」という題の入力ウィンドウが開くので、⌘V で貼り付けて OK を押します。入力欄はパスワード用と同じで、貼った文字は見えません。「saved token=」で始まる行が出れば登録できています。
トークンは Claude との会話やコマンドの引数に書かないでください。会話に貼るとモデルに送られて記録にも残り、引数に書くとシェルの履歴に残ります。ウィンドウが開かず fallback=clipboard と出たときは、トークンをコピーした状態で \`${CLI} set-token --from-clipboard\` を実行します。
3. 対象チャンネルで /invite @${app} を実行します。
4. Workflow Builder で、チャンネルのボタンから開始するワークフローを、次の${FORM_KINDS.length}つ作ります。それぞれ「フォームで情報を収集」と「チャンネルへメッセージを送信」を追加し、テンプレートの {…} にフォームの変数を差し込みます。添付ファイルの変数も付けます。カテゴリはワークフローごとに決まっているので、フォームでは聞きません。
\n${FORM_KINDS.map(formSteps).join('\n\n')}
\n公開したら、チャンネルの「ワークフロー」タブ →「ワークフローを目立たせる」で${FORM_KINDS.length}つすべてを選び、「注目」を押します。メンバーには入力欄の所にボタンが出ます。
5. チャンネル名 → 詳細の最下部からチャンネルIDを控えます。
6. \`${CLI} init --channel <ID> --repo <owner/name> --every 5\` を実行します。automation は無効で登録されます。受け付けるリポジトリが 2 つ以上なら \`--repo\` を並べ、\`--default-repo <owner/name>\` で既定の起票先を決めます。Slack から作っていない Issue の扱いはリポジトリごとに \`--existing <owner/name>=<thread|active|skip>\` で決めます（skip は対象外、thread は管理用の投稿を立てる、active は人が印を付けた Issue も取り込む。既定は skip）。フォームで向き先（作業を始めるブランチ）を選ばせるなら \`--branches <owner/name>=develop,main\` を付けます。続けて \`${CLI} knowledge\` で、「質問する」に答えるための仕様の索引を作ります（claude コマンドと git を使います）。
7. \`${CLI} permissions --show\` で内容を確認し、承認してから \`${CLI} permissions --apply\` を実行します。
8. \`${CLI} enable\` を実行します。受け継ぐ許可があれば内容を確認し、承認したときだけ \`--accept-inherited\` を付けます。
Orca の Claude 起動引数へ --permission-mode や --allowedTools など許可を広げるものを入れないでください。
最初の実行で bypass モードになっていないことを確認してください。bypass なら automation を無効にし、既定引数の --dangerously-skip-permissions を外してください。`
}
