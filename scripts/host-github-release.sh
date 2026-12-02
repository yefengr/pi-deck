#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
source "$ROOT/scripts/lib/host-release-common.sh"
cd "$ROOT"

HOST_MANIFEST=host/package.json
GITHUB_REPO=yefengr/pi-deck
MAIN_REF=refs/remotes/origin/main
NULL_SHA=0000000000000000000000000000000000000000

host_version_at() {
  git show "$1:$HOST_MANIFEST" | read_host_version
}

release_decision() {
  local version=$1 release=$2 message=$3
  printf '%s\n' "$message"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf 'version=%s\nrelease=%s\n' "$version" "$release" >> "$GITHUB_OUTPUT"
  fi
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '%s\n' "$message" >> "$GITHUB_STEP_SUMMARY"
  fi
}

host_decide() {
  local event=$1 before=${2:-} version previous manifest_path status
  version=$(read_host_version < "$HOST_MANIFEST")
  case "$event" in
    push)
      [[ "$before" =~ ^[0-9a-f]{40}$ ]] || release_error '缺少有效的 push before SHA。'
      if [[ "$before" != "$NULL_SHA" ]]; then
        git cat-file -e "$before^{commit}" || release_error '找不到 push 前的提交，无法比较 Host 版本。'
        manifest_path=$(git ls-tree --name-only "$before" -- "$HOST_MANIFEST")
        if [[ -n "$manifest_path" ]]; then
          previous=$(host_version_at "$before")
          if [[ "$previous" == "$version" ]]; then
            release_decision "$version" false "Host 版本仍为 $version，跳过。"
            return
          fi
        fi
      fi ;;
    workflow_dispatch) ;;
    *) release_error "不支持的发布事件：$event" ;;
  esac
  status=$(host_registry_status "$version")
  if [[ "$status" == 200 ]]; then
    release_decision "$version" false "$HOST_PACKAGE@$version 已在 npm 上，跳过。"
  else
    release_decision "$version" true "$HOST_PACKAGE@$version 尚未上线，可以提交待审。"
  fi
}

# 返回空串（无标签）、-（轻量标签）或解引用后的对象 SHA。
remote_host_tag_target() {
  local ref="refs/tags/$1" remote oid name object='' target='-'
  remote=$(git ls-remote origin "$ref" "$ref^{}") || release_error '无法检查远端 Host 标签。'
  while IFS=$'\t' read -r oid name; do
    case "$name" in
      "$ref") object=$oid ;;
      "$ref^{}") target=$oid ;;
    esac
  done <<< "$remote"
  if [[ -n "$object" ]]; then
    printf '%s\n' "$target"
  fi
}

host_tag() {
  local version=$1 sha=$2 tag ref remote_target
  validate_host_version "$version"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || release_error '无效的目标提交 SHA。'
  git merge-base --is-ancestor "$sha" "$MAIN_REF" || release_error '标签目标必须是 origin/main 上的提交。'
  [[ "$(host_version_at "$sha")" == "$version" ]] || release_error '标签版本与目标提交的 Host 版本不同。'

  tag="host-v$version"
  ref="refs/tags/$tag"
  remote_target=$(remote_host_tag_target "$tag")
  if [[ -n "$remote_target" ]]; then
    [[ "$remote_target" == "$sha" ]] || release_error "远端 $tag 不是指向 $sha 的注解标签；不会覆盖。"
    printf '%s 已指向 %s，跳过。\n' "$tag" "$sha"
    return
  fi
  if git show-ref --verify --quiet "$ref"; then
    [[ "$(git cat-file -t "$ref")" == tag && "$(git rev-parse "$ref^{commit}")" == "$sha" ]] \
      || release_error "本地 $tag 冲突；不会覆盖。"
  else
    git -c user.name=github-actions -c user.email=github-actions@users.noreply.github.com \
      tag -a "$tag" "$sha" -m "Pi Deck Host $version"
  fi
  git push origin "$ref"
}

host_release() {
  local current version status tag remote_target response api_exit=0 latest=--latest=false
  current=$(read_host_version < "$HOST_MANIFEST")
  version=${1:-$current}
  validate_host_version "$version"
  status=$(host_registry_status "$version")
  if [[ "$status" == 404 ]]; then
    printf '%s@%s 尚未在 npm 上线，等待下次检查。\n' "$HOST_PACKAGE" "$version"
    return
  fi

  tag="host-v$version"
  remote_target=$(remote_host_tag_target "$tag")
  [[ -n "$remote_target" ]] || release_error "$HOST_PACKAGE@$version 已上线但缺少远端 $tag；请核对发布提交并修复标签。"
  [[ "$remote_target" =~ ^[0-9a-f]{40}$ ]] || release_error "远端 $tag 必须是注解标签。"
  [[ "$(git cat-file -t "$remote_target")" == commit && "$(host_version_at "$remote_target")" == "$version" ]] \
    || release_error "远端 $tag 的目标提交不可用或 Host 版本不匹配。"

  response=$(gh api --include "repos/$GITHUB_REPO/releases/tags/$tag") || api_exit=$?
  local http_pattern='^HTTP/[0-9.]+ ([0-9]{3})([[:space:]]|$)'
  [[ "$response" =~ $http_pattern ]] || release_error "无法确认 $tag 的 GitHub Release 状态。"
  case "${BASH_REMATCH[1]}" in
    200)
      [[ "$api_exit" == 0 ]] || release_error "读取 $tag Release 失败。"
      printf '%s 的 Release 已存在，跳过。\n' "$tag"
      return ;;
    404) ;;
    *) release_error "无法确认 $tag 的 GitHub Release 状态（HTTP ${BASH_REMATCH[1]}）。" ;;
  esac
  [[ "$version" != "$current" ]] || latest=--latest
  gh release create "$tag" --repo "$GITHUB_REPO" --verify-tag "$latest" \
    --title "Pi Deck Host $version" \
    --notes "npm: https://www.npmjs.com/package/$HOST_PACKAGE/v/$version"
}

usage() {
  release_error '用法：bash scripts/host-github-release.sh decide <push|workflow_dispatch> [before] | tag <version> <sha> | release [version]'
}

case "${1:-}" in
  decide) [[ $# == 2 || $# == 3 ]] || usage; host_decide "${@:2}" ;;
  tag) [[ $# == 3 ]] || usage; host_tag "$2" "$3" ;;
  release) [[ $# -le 2 ]] || usage; host_release "${2:-}" ;;
  *) usage ;;
esac
