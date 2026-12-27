#!/bin/bash
# Finder 不读取终端的 shell 配置。nvm 的初始化脚本不适用 set -eu。
cd -P -- "$(dirname -- "$0")" || exit 1
export NVM_DIR="$HOME/.nvm"
if [[ -s "$NVM_DIR/nvm.sh" ]] && . "$NVM_DIR/nvm.sh" --no-use && nvm use --silent default; then
  exec "$NVM_BIN/node" ./install-air.mjs
fi
printf '%s\n' '未能加载默认 nvm。请在独立终端切换到安装 Pi Air 的 Node 24.20+（小于 25），进入解压目录执行 node install-air.mjs。' >&2
exit 1
