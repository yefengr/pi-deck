#!/bin/bash -p
set -eu
umask 077

install_host() {
  if ! cd -P -- "$(/usr/bin/dirname -- "$0")" 2>/dev/null; then
    printf '%s\n' '无法进入安装目录，请重新解压到空目录后重试。' >&2
    return 1
  fi
  if [ "${NODE_OPTIONS+x}${NODE_PATH+x}" != '' ]; then
    printf '%s\n' '请在没有自定义 Node 选项或模块路径的独立终端安装。' >&2
    return 1
  fi
  if [ ! -x ./app/runtime/bin/node ] || [ ! -f ./channel-install.mjs ]; then
    printf '%s\n' '安装入口不完整，请核对下载来源和芯片类型，重新解压后重试。' >&2
    return 1
  fi
  ./app/runtime/bin/node --no-warnings ./channel-install.mjs "$@"
}

result=0
install_host "$@" || result=$?
# 只在交互安装结束后等一个键。Node 退出时安装锁和临时目录已经收尾。
if [ "$#" -eq 0 ] && [ -t 0 ] && [ -t 1 ]; then
  mode=$(/bin/stty -g 2>/dev/null) || exit "$result"
  trap '/bin/stty "$mode" 2>/dev/null || :; printf "\n" || :' EXIT
  trap 'exit "$result"' HUP INT TERM
  /bin/stty -echo -icanon min 1 time 0 2>/dev/null || exit "$result"
  printf '按任意键退出…'
  IFS= read -r -n 1 key 2>/dev/null || :
fi
exit "$result"
