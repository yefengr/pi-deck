#!/usr/bin/env bash
set -euo pipefail

# 即使调用方用 bash -x，也不要跟踪包含认证环境的阶段。
set +x
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
source "$ROOT/scripts/lib/host-release-common.sh"
cd "$ROOT"

stage=false
dry_run=false
prefetch=false
for arg in "$@"; do
  case "$arg" in
    --stage) stage=true ;;
    --dry-run) dry_run=true ;;
    --prefetch) prefetch=true ;;
    *) release_error '用法：bash host/scripts/publish-npm.sh [--stage] [--dry-run] [--prefetch]' ;;
  esac
done

[[ "$(git rev-parse --show-toplevel)" -ef "$ROOT" ]] || release_error '必须从 Pi Deck 的 Git 工作树发包。'
if ! $dry_run; then
  worktree_status=$(git status --porcelain --untracked-files=normal) || release_error '无法检查 Git 工作树状态。'
  [[ -z "$worktree_status" ]] || release_error '工作树不干净；请提交发版改动后再发布，或使用 --dry-run。'
fi
node -e 'const [major, minor] = process.versions.node.split(".").map(Number);
  if (major !== 24 || minor < 20) process.exit(1);' || release_error 'Host 发布需要 Node >=24.20.0 <25。'
npm_version=$(npm --version) || release_error '无法读取 npm 版本。'
mode='npm publish'
if $stage; then
  node -e 'const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(process.argv[1]);
    if (!version || !(+version[1] > 11 || (+version[1] === 11 && +version[2] >= 15))) process.exit(1);' "$npm_version" \
    || release_error "--stage 需要 npm >= 11.15.0，当前版本为 $npm_version。"
  mode='npm stage publish'
fi

version=$(read_host_version < host/package.json)
if [[ "${SKIP_REGISTRY_CHECK:-0}" == 1 ]]; then
  $dry_run || release_error 'SKIP_REGISTRY_CHECK=1 只能用于 --dry-run。'
  printf '离线干跑：跳过 npm registry 查询。\n'
else
  status=$(host_registry_status "$version")
  [[ "$status" == 404 ]] || release_error "$HOST_PACKAGE@$version 已在 npm 上；不能复用已发布版本。"
fi

scratch=$(mktemp -d "${TMPDIR:-/tmp}/pi-deck-npm.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
archive="$scratch/pi-deck-$version.tgz"
archive_sha() {
  local checksum
  checksum=$(shasum -a 256 "$archive") || return
  printf '%s\n' "${checksum%% *}"
}

# 不把发布凭据直接传给构建、依赖脚本或仓库外安装。
clear_publish_auth_env() {
  unset NPM_TOKEN NPM_ID_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN
}
(
  clear_publish_auth_env
  pnpm --filter @pi-deck/protocol build
  pnpm --filter @pi-deck/relay build
  pnpm --filter "$HOST_PACKAGE" typecheck
  pnpm --filter "$HOST_PACKAGE" build
  pnpm --filter "$HOST_PACKAGE" test
  pnpm --filter "$HOST_PACKAGE" pack --out "$archive"
)
sha256=$(archive_sha)
(
  clear_publish_auth_env
  smoke_args=("$archive")
  $prefetch && smoke_args+=(--prefetch)
  # 安装前由同一冒烟入口检查 tar 文件清单、manifest 和 bundle。
  node host/test/manual/packed-host-smoke.mjs "${smoke_args[@]}"
)
# 在上传前从已冒烟的文件计算 npm 的 SRI；下游核对 registry，不能用远端自报的值当预期。
integrity=$(
  clear_publish_auth_env
  node -e 'const hash = require("node:crypto").createHash("sha512");
    console.log("sha512-" + hash.update(require("node:fs").readFileSync(process.argv[1])).digest("base64"));' "$archive"
)
[[ "$(archive_sha)" == "$sha256" ]] || release_error 'tarball 在冒烟期间发生变化；拒绝上传。'
printf 'package=%s\nversion=%s\ntarball=%s\nsha256=%s\nmode=%s\n' \
  "$HOST_PACKAGE" "$version" "${archive##*/}" "$sha256" "$mode"
if $dry_run; then
  printf '干跑完成：不会上传，临时 tarball 将清理。\n'
  exit 0
fi

# 本地 token 只经环境传给 npm；npmrc 保留变量引用，不写入值。
cd "$scratch"
if [[ -n "${NPM_TOKEN:-}" ]]; then
  umask 077
  printf '%s\n' '//registry.npmjs.org/:_authToken=${NPM_TOKEN}' > "$scratch/npmrc"
  export NPM_CONFIG_USERCONFIG="$scratch/npmrc"
fi
if $stage; then
  npm stage publish "$archive" --access public --registry "$HOST_REGISTRY"
else
  npm publish "$archive" --access public --registry "$HOST_REGISTRY"
  printf '已上传 %s@%s，等待核对 npm registry：%s\n' "$HOST_PACKAGE" "$version" "$integrity"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf 'integrity=%s\n' "$integrity" >> "$GITHUB_OUTPUT"
  fi
fi
