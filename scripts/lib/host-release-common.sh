# Host 发版入口共用版本格式和 npm registry 查询，避免两条流水线判定不一致。
HOST_PACKAGE='@yefengr/pi-air'
HOST_REGISTRY='https://registry.npmjs.org'
HOST_VERSION_PATTERN='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'

release_error() {
  printf '%s\n' "$*" >&2
  exit 1
}

validate_host_version() {
  [[ "$1" =~ $HOST_VERSION_PATTERN ]] || release_error 'Host 版本必须是 X.Y.Z 格式的正式版本。'
}

read_host_version() {
  local version
  version=$(node -e 'const {version} = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    if (typeof version !== "string" || version.trim() !== version) process.exit(1);
    process.stdout.write(version);') || release_error '无法读取 Host package.json 的 version。'
  validate_host_version "$version"
  printf '%s\n' "$version"
}

host_registry_status() {
  local status output=${2:-/dev/null}
  status=$(curl --disable --silent --show-error --connect-timeout 10 --max-time 30 \
    --header 'Cache-Control: no-cache' --output "$output" --write-out '%{http_code}' "$HOST_REGISTRY/${HOST_PACKAGE/\//%2f}/$1") \
    || release_error '查询 npm registry 失败。'
  case "$status" in
    200|404) printf '%s\n' "$status" ;;
    *) release_error "无法确认 $HOST_PACKAGE@$1 的 npm 状态（HTTP $status）。" ;;
  esac
}
