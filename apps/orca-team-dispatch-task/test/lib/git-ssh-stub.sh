#!/usr/bin/env bash
# ssh の代わり（GIT_SSH_COMMAND から呼ばれる）。どの宛先でも、$GIT_SSH_STUB_BARE の bare repository を相手にする。
# ★ url.<base>.insteadOf では代わりにならない — `git remote get-url` が置き換えた後の URL を返し、owner/repo が読めない
set -uo pipefail
: "${GIT_SSH_STUB_BARE:?git-ssh-stub: GIT_SSH_STUB_BARE is required}"
command="${*: -1}"
case "$command" in
  git-upload-pack*) exec git upload-pack "$GIT_SSH_STUB_BARE" ;;
  git-receive-pack*) exec git receive-pack "$GIT_SSH_STUB_BARE" ;;
esac
echo "git-ssh-stub: unexpected command: $command" >&2; exit 1
