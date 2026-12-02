#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != Darwin ]]; then
  printf '%s\n' '请在 macOS 上运行 pnpm verify:macos。' >&2
  exit 1
fi

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT"

require_clean_checkout() {
  local status
  # 交接便签不是提交内容，不应阻止对同一 SHA 的验收。
  status=$(git status --porcelain=v1 --untracked-files=normal -- . ':(top,exclude).task-context.md')
  if [[ -n "$status" ]]; then
    printf '%s\n%s\n' '请先在本地提交改动，再验证拟推送的干净检出。' "$status" >&2
    exit 1
  fi
}

require_clean_checkout
commit=$(git rev-parse HEAD)
printf '开始 macOS 验证：%s (%s)\n' "$commit" "$(uname -m)"

# 与原 GitHub macOS 作业使用相同的测试模式，预览 E2E 保持单 worker。
export CI=true
pnpm install --frozen-lockfile
pnpm --filter pwa exec playwright install chromium
pnpm typecheck
pnpm lint
# 根 test 会先构建，再运行各包测试，包含串行的 PWA 浏览器测试。
pnpm test
PLAYWRIGHT_E2E_PREBUILT=1 pnpm --filter pwa test:e2e
node host/test/manual/packed-host-smoke.mjs --prefetch
git diff --check

require_clean_checkout
if [[ "$(git rev-parse HEAD)" != "$commit" ]]; then
  printf '%s\n' '验证期间 HEAD 已变化；请在目标提交上重新验证。' >&2
  exit 1
fi
printf 'macOS 验证通过：%s\n' "$commit"
