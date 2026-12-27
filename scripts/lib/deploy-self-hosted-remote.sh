#!/usr/bin/env bash
# 由部署脚本经 SSH 送入 bash；所有数据均按参数传递，不执行 dotenv 内容。
set +x
set -euo pipefail
umask 077

[[ $# -ge 3 ]] || exit 1
action=$1 root=$2 job_name=$3
shift 3
[[ $job_name =~ ^pi-air-deploy\.[A-Za-z0-9]+$ ]] || exit 1
lock=$root/.deploy-lock
job=$lock/$job_name
state=$root/.env

check_directory() (
    # 检查已存在的父目录，避免通过符号链接在 Deck 目录中创建 Air 状态和锁。
    local ancestor=$root physical
    [[ $root == /* && $root != / ]] || return 1
    while [[ ! -e $ancestor && ! -L $ancestor ]]; do ancestor=${ancestor%/*}; ancestor=${ancestor:-/}; done
    physical=$(cd -- "$ancestor" && pwd -P) || return 1
    shopt -s nocasematch
    [[ ! $root =~ /pi-deck(-[^/]*)?(/|$) && ! $physical =~ /pi-deck(-[^/]*)?(/|$) ]]
)

prepare() {
    mkdir -p -- "$root"
    mkdir -- "$lock" || return 1
    if ! mkdir -- "$job"; then rmdir -- "$lock" || :; return 1; fi
}

cleanup() {
    # 绝不能清理其他发布持有的锁。
    if [[ -d $job ]]; then
        rm -rf -- "$job"
        rmdir -- "$lock"
    fi
}

configure() {
    environment=$1 namespace=$2 relay_version=$3 pwa_version=$4 relay_id=$5 pwa_id=$6
    case $environment in
        staging) project=pi-air-staging ;;
        production) project=pi-air ;;
        *) return 1 ;;
    esac
    local image_id='^sha256:[0-9a-f]{64}$'
    services=()
    if [[ $relay_id != - ]]; then
        [[ $relay_id =~ $image_id ]] || return 1
        services+=(relay)
    fi
    if [[ $pwa_id != - ]]; then
        [[ $pwa_id =~ $image_id ]] || return 1
        services+=(pwa)
    fi
    [[ ${#services[@]} -gt 0 ]]
}

repo_for() { printf '%s/pi-air-%s-%s' "$namespace" "$1" "$environment"; }

preserve_state() {
    local key value previous_env= previous_namespace= previous_relay= previous_pwa= previous_url=
    local compose_file=$root/docker-compose.yml history existing project_line
    [[ ! -L $state && ! -L $compose_file ]] || return 1
    for history in "$root/.relay-versions" "$root/.pwa-versions"; do
        [[ ! -L $history && ( ! -e $history || -f $history ) ]] || return 1
    done
    if [[ ! -e $state ]]; then
        # 首次切换必须有两张已固定 ID 的候选镜像，且不能认领残留状态或容器。
        [[ $relay_id != - && $pwa_id != - && ! -e $compose_file &&
           ! -e $root/.relay-versions && ! -e $root/.pwa-versions ]] || return 1
        existing=$(docker container ls -aq --filter "label=com.docker.compose.project=$project") || return 1
        [[ -z $existing ]] || return 1
        existing=$(docker container ls -aq --filter "name=^/$project-(relay|pwa)$") || return 1
        [[ -z $existing ]]
        return
    fi
    [[ -f $state && -f $compose_file ]] || return 1
    IFS= read -r project_line < "$compose_file" && [[ $project_line == "name: $project" ]] || return 1
    while IFS='=' read -r key value; do
        case $key in
            DEPLOY_ENVIRONMENT) previous_env=$value ;;
            IMAGE_NAMESPACE) previous_namespace=$value ;;
            RELAY_VERSION) previous_relay=$value ;;
            PWA_VERSION) previous_pwa=$value ;;
            PI_AIR_DEFAULT_RELAY_URL) previous_url=$value ;;
            *) return 1 ;;
        esac
    done < "$state"
    [[ $previous_env == "$environment" && $previous_namespace == "$namespace" ]] || return 1
    local tag='^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$' url='^wss://[][A-Za-z0-9.:/-]+$'
    [[ $previous_relay =~ $tag && $previous_pwa =~ $tag && $previous_url =~ $url ]] || return 1
    if [[ $relay_id == - ]]; then relay_version=$previous_relay; fi
    if [[ $pwa_id == - ]]; then pwa_version=$previous_pwa; default_relay=$previous_url; fi
    return 0
}

load_image() {
    local service=$1 version=$2 expected=$3 ref actual
    ref=$(repo_for "$service"):$version
    if actual=$(docker image inspect --format '{{.Id}}' "$ref" 2>/dev/null); then
        # 不覆盖目标机上的不可变版本；同一镜像已加载则跳过。
        [[ $actual == "$expected" ]]
        return
    fi
    gzip -dc "$job/$service.tar.gz" | docker load
    actual=$(docker image inspect --format '{{.Id}}' "$ref")
    [[ $actual == "$expected" ]]
}

compose() {
    unset DEPLOY_ENVIRONMENT IMAGE_NAMESPACE RELAY_VERSION PWA_VERSION PI_AIR_DEFAULT_RELAY_URL
    unset COMPOSE_FILE COMPOSE_ENV_FILES COMPOSE_PROJECT_NAME COMPOSE_PROFILES
    local env_file=$1 compose_file=$2
    shift 2
    local -a cli
    if docker compose version >/dev/null 2>&1; then cli=(docker compose); else cli=(docker-compose); fi
    "${cli[@]}" --project-directory "$root" --project-name "$project" \
        --env-file "$env_file" --file "$compose_file" "$@"
}

apply() {
    configure "$1" "$2" "$3" "$4" "$6" "$7"
    local default_relay=$5 service status
    preserve_state
    # 先装载并核对候选 ID，再写配置；预装载和激活持有同一把锁，激活会重新检查。
    if [[ $relay_id != - ]]; then load_image relay "$relay_version" "$relay_id"; fi
    if [[ $pwa_id != - ]]; then load_image pwa "$pwa_version" "$pwa_id"; fi
    printf 'DEPLOY_ENVIRONMENT=%s\nIMAGE_NAMESPACE=%s\nRELAY_VERSION=%s\nPWA_VERSION=%s\nPI_AIR_DEFAULT_RELAY_URL=%s\n' \
        "$environment" "$namespace" "$relay_version" "$pwa_version" "$default_relay" > "$job/.env"
    chmod 600 "$job/.env"
    (compose "$job/.env" "$job/docker-compose.yml" config --quiet)
    if [[ $action == preload ]]; then return 0; fi
    # 发布值是期望状态；保留本次配置可重新执行，避免容器已重建却继续沿用旧配置。
    mv -f -- "$job/docker-compose.yml" "$root/docker-compose.yml"
    mv -f -- "$job/.env" "$state"
    (compose "$state" "$root/docker-compose.yml" up -d --no-deps --pull never --wait --wait-timeout 120 "${services[@]}")
    for service in "${services[@]}"; do
        status=$(docker container inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$project-$service")
        [[ $status == healthy ]] || return 1
        local expected=$relay_id
        if [[ $service == pwa ]]; then expected=$pwa_id; fi
        [[ $(docker container inspect --format '{{.Image}}' "$project-$service") == "$expected" ]] || return 1
    done
}

referenced_images() {
    local ids container
    ids=$(docker container ls -aq --no-trunc)
    for container in $ids; do docker container inspect --format '{{.Image}}' "$container"; done
}

prune_repository() {
    local service=$1 version=$2 limit=$3 references=$4 repo listing name tag id kept=1
    local history=$root/.$service-versions tag_pattern='^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
    local keep=$job/$service-versions available=$job/$service-available
    [[ ! -L $history && ( ! -e $history || -f $history ) ]] || return 1
    repo=$(repo_for "$service")
    listing=$(docker image ls "$repo" --format '{{.Repository}} {{.Tag}} {{.ID}}' --no-trunc)
    : > "$available"
    while read -r name tag id; do
        [[ $name == "$repo" && $tag =~ $tag_pattern ]] || continue
        printf '%s\n' "$tag" >> "$available"
    done <<< "$listing"
    printf '%s\n' "$version" > "$keep"
    # 先按验收顺序保留；没有记录的旧镜像才用 Docker 的创建时间排序。
    while IFS= read -r tag; do
        if (( kept >= limit )); then break; fi
        if ! grep -Fxq -- "$tag" "$available" || grep -Fxq -- "$tag" "$keep"; then continue; fi
        kept=$((kept + 1))
        printf '%s\n' "$tag" >> "$keep"
    done < <(if [[ -f $history ]]; then cat -- "$history"; fi; cat -- "$available")
    mv -f -- "$keep" "$history"
    while read -r name tag id; do
        [[ $name == "$repo" && $tag =~ $tag_pattern ]] || continue
        if grep -Fxq -- "$tag" "$history" || grep -Fxq -- "$id" <<< "$references"; then continue; fi
        docker image rm "$repo:$tag"
    done <<< "$listing"
}

finish() {
    configure "$1" "$2" "$3" "$4" "$5" "$6"
    local keep_archive=$7 keep_versions=$8 references archive service
    references=$(referenced_images)
    if [[ $relay_id != - ]]; then prune_repository relay "$relay_version" "$keep_versions" "$references"; fi
    if [[ $pwa_id != - ]]; then prune_repository pwa "$pwa_version" "$keep_versions" "$references"; fi
    if [[ $keep_archive == 1 ]]; then
        archive=$root/archives/$job_name
        mkdir -p -- "$root/archives"
        mkdir -- "$archive"
        for service in "${services[@]}"; do mv -- "$job/$service.tar.gz" "$archive/"; done
    fi
}

check_directory
[[ ! -L $lock && ! -L $job ]] || exit 1
case $action in
    prepare) prepare ;;
    cleanup) cleanup ;;
    preload|apply) [[ -d $job && $# == 7 ]]; apply "$@" ;;
    finish) [[ -d $job && $# == 8 ]]; finish "$@" ;;
    *) exit 1 ;;
esac
