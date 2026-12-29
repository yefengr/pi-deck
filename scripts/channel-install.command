#!/bin/sh
set -eu
umask 077
cd -P -- "$(/usr/bin/dirname -- "$0")"
if [ "${NODE_OPTIONS+x}${NODE_PATH+x}" != '' ]; then
  printf '%s\n' '请在没有自定义 Node 选项或模块路径的独立终端安装。' >&2
  exit 1
fi
exec ./app/runtime/bin/node --no-warnings ./channel-install.mjs "$@"
