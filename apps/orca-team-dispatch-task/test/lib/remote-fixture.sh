#!/usr/bin/env bash
# 手で振る遠くのタスクの土台。source して使う（ネットワークには出ない）。
#   remote_origin <repo>  … origin を git@github.com:o/r.git と名乗らせ、中身は一時 bare（$REMOTE_BARE）にして今のブランチを push する
#   remote_config [json]  … global 設定に env-1（Mac 2。o/r は verified）を書く。json は設定の一番上に足す
#   remote_edit <filter>  … 書いた global 設定を jq で変える
#   remote_teardown       … remote_origin の後片付け
REMOTE_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# このマシンに無い path。手元で開こうとすれば失敗する
REMOTE_CHECKOUT=/nonexistent-remote/checkouts/r
remote_origin() {
  REMOTE_BARE=$(mktemp -d)/origin.git
  export GIT_SSH_STUB_BARE="$REMOTE_BARE" GIT_SSH_COMMAND="bash '$REMOTE_LIB/git-ssh-stub.sh'" GIT_SSH_VARIANT=simple
  # 利用者の insteadOf や sshCommand を読ませない
  export GIT_CONFIG_GLOBAL=/dev/null
  git init -q --bare -b main "$REMOTE_BARE" \
    && git -C "$1" remote add origin git@github.com:o/r.git \
    && git -C "$1" push -q origin HEAD
}
remote_config() {
  local extra=${1:-'{}'}
  mkdir -p "$ORCA_DISPATCH_CONFIG_HOME"
  jq -n --argjson extra "$extra" --arg checkout "$REMOTE_CHECKOUT" '$extra + {remote:{enabled:true,machines:[{
    environment:"env-1",name:"Mac 2",orcaBin:"/remote/bin/orca",pluginVersion:"3.36.0",
    agents:["claude","codex"],maxParts:1,
    repos:{"o/r":{selector:"id:R",checkout:$checkout,verified:true}}}]}}' > "$ORCA_DISPATCH_CONFIG_HOME/config.json"
}
remote_edit() {
  jq "$1" "$ORCA_DISPATCH_CONFIG_HOME/config.json" > "$ORCA_DISPATCH_CONFIG_HOME/config.tmp" \
    && mv "$ORCA_DISPATCH_CONFIG_HOME/config.tmp" "$ORCA_DISPATCH_CONFIG_HOME/config.json"
}
remote_teardown() {
  rm -rf "$(dirname "$REMOTE_BARE")"
  unset REMOTE_BARE GIT_SSH_STUB_BARE GIT_SSH_COMMAND GIT_SSH_VARIANT GIT_CONFIG_GLOBAL
}
