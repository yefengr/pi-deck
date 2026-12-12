#!/usr/bin/env bash
set -euo pipefail

readonly sources_file=/etc/apt/sources.list.d/ubuntu.sources
readonly primary=https://azure.archive.ubuntu.com/ubuntu/
readonly alternate=https://archive.ubuntu.com/ubuntu/
readonly download_timeout=90s
readonly -a install_deps=(pnpm --filter pwa exec playwright install-deps chromium)

if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_OS:-}" != Linux ]]; then
  printf '%s\n' '仅在 GitHub Actions 的 Linux runner 上安装系统依赖。' >&2
  exit 1
fi

if ! grep -q '^URIs:' "$sources_file"; then
  printf '找不到 Ubuntu deb822 软件源配置：%s\n' "$sources_file" >&2
  exit 1
fi

download_from() {
  # 仅切换 Ubuntu 下载地址，保留 Suites、Components、Signed-By 等配置。
  sudo sed -i -E "s|^URIs:.*$|URIs: $1|" "$sources_file" || return 1
  printf 'Ubuntu apt 下载源：%s\n' "$1"
  # 连接不断但吞吐极低时，APT 的连接超时不会生效。
  timeout --kill-after=15s "$download_timeout" "${install_deps[@]}"
}

# 依赖清单始终由锁定的 Playwright 提供。只给下载限时，避免中断 dpkg 写入。
config=$(sudo mktemp /etc/apt/apt.conf.d/99pi-deck-XXXXXX)
trap 'sudo rm -f -- "$config"' EXIT
printf '%s\n' 'APT::Get::Download-Only "true";' | sudo tee "$config" >/dev/null
if ! download_from "$primary"; then
  echo '::warning::Chromium 系统依赖下载失败或过慢，改用 Ubuntu 官方源重试一次。'
  download_from "$alternate"
fi
sudo rm -f -- "$config"
trap - EXIT
"${install_deps[@]}"
