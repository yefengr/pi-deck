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
  # 让 timeout 和 apt-get 同属提权后的进程组。放在 pnpm 外层只会停掉调用者，
  # Playwright 经 sudo 启动的 apt-get 可能仍持有索引锁，导致换源立即失败。
  sudo timeout --kill-after=15s "$download_timeout" "$(command -v node)" \
    "$PWD/pwa/node_modules/playwright/cli.js" install-deps chromium
}

# 依赖清单始终由锁定的 Playwright 提供。只给下载限时，避免中断 dpkg 写入。
config=$(sudo mktemp /etc/apt/apt.conf.d/99pi-air-XXXXXX)
trap 'sudo rm -f -- "$config"' EXIT
printf '%s\n' 'APT::Get::Download-Only "true";' | sudo tee "$config" >/dev/null
if ! download_from "$primary"; then
  echo '::warning::Chromium 系统依赖下载失败或过慢，改用 Ubuntu 官方源重试一次。'
  download_from "$alternate"
fi
sudo rm -f -- "$config"
trap - EXIT
"${install_deps[@]}"
