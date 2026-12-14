#!/usr/bin/env bash
set -euo pipefail

mode=${1:-full}
if [[ $# -gt 1 || ( "$mode" != full && "$mode" != pr ) ]]; then
  printf '%s\n' '用法：bash scripts/verify-macos.sh [full|pr]' >&2
  exit 1
fi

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

run_pr_browser_tests() (
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/pi-deck-macos-pr.XXXXXX")
  trap 'rm -rf -- "$scratch"' EXIT
  report="$scratch/browser.json"

  pnpm --filter pwa test:component:workspace:layout --tagsFilter=macos-pr \
    --reporter=default --reporter=json --outputFile.json="$report"
  # 结果报告必须包含已通过的重点回归，测试即使改名也不会绕过门禁。
  node --input-type=module - "$report" <<'NODE'
import { readFileSync } from 'node:fs';

const { testResults } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const selected = testResults.flatMap(file => file.assertionResults)
  .filter(test => test.tags.includes('macos-pr'));
const required = selected.filter(test => test.tags.includes('macos-pr-settings-transition'));
if (required.length !== 1 || selected.some(test => test.status !== 'passed')) {
  throw new Error('macOS PR 浏览器验证缺少设置转场回归，或存在未通过的选中用例。');
}
console.log(`macOS PR 浏览器验证：${selected.length} 项通过，包含设置转场快捷键回归。`);
NODE
)

require_clean_checkout
commit=$(git rev-parse HEAD)
started=$SECONDS
if [[ "$mode" == pr && "$(node scripts/lib/verify-changes.mjs "$commit")" == docs ]]; then
  mode=docs
fi
printf '开始 macOS 验证：%s (%s, %s)\n' "$commit" "$(uname -m)" "$mode"

node scripts/lib/verify-doc-links.mjs
if [[ "$mode" != docs ]]; then
  # 纯文档不安装工作区依赖、Chromium，也不做仓库外安装冒烟。
  export CI=true
  pnpm install --frozen-lockfile
  pnpm --filter pwa exec playwright install chromium
fi
if [[ "$mode" == pr ]]; then
  # 一次构建为浏览器回归、Host 测试和真实 Host E2E 准备产物。
  pnpm build
  run_pr_browser_tests
  pnpm --filter @yefengr/pi-deck test
  pnpm --filter pwa test:e2e:host
elif [[ "$mode" == full ]]; then
  pnpm typecheck
  pnpm lint
  pnpm build
  # Host 测试会并发拉起 SDK Worker，避免与多组 Chromium 争抢限时文件读取的执行窗口。
  pnpm -r --filter '!pwa' --filter '!pi-deck-workspace' test
  # 打包冒烟会重建 dist，必须等所有使用本次构建的测试退出。
  node scripts/lib/verify-macos-tests.mjs
fi
if [[ "$mode" != docs ]]; then
  node host/test/manual/packed-host-smoke.mjs --prefetch
fi
git diff --check

require_clean_checkout
if [[ "$(git rev-parse HEAD)" != "$commit" ]]; then
  printf '%s\n' '验证期间 HEAD 已变化；请在目标提交上重新验证。' >&2
  exit 1
fi
printf 'macOS 验证模式：%s，耗时：%s 秒\n' "$mode" "$((SECONDS - started))"
printf 'macOS 验证通过：%s\n' "$commit"
