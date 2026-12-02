#!/usr/bin/env bash
set -euo pipefail

readonly sources_file=/etc/apt/sources.list.d/ubuntu.sources
readonly mirror=https://azure.archive.ubuntu.com/ubuntu/

if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_OS:-}" != Linux ]]; then
  printf '%s\n' '仅在 GitHub Actions 的 Linux runner 上固定 apt 下载源。' >&2
  exit 1
fi

if [[ ! -r "$sources_file" ]] || ! grep -q '^URIs:' "$sources_file"; then
  printf '找不到 Ubuntu deb822 软件源配置：%s\n' "$sources_file" >&2
  exit 1
fi

# 只替换 Ubuntu 的 URIs；保留 Suites、Components、Signed-By 及其他仓库配置。
sudo sed -i -E "s|^URIs:.*$|URIs: ${mirror}|" "$sources_file"
printf 'Ubuntu apt 下载源：%s\n' "$mirror"
