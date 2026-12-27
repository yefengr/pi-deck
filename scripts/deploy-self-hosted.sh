#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

usage() { printf '%s\n' 'Usage: deploy-self-hosted.sh {staging|production} [pwa|relay|both]' >&2; exit 2; }
fail() { printf 'Deployment failed: %s\n' "$1" >&2; exit 1; }

[[ $# -ge 1 && $# -le 3 ]] || usage
# 内部调用：只接收发布入口固定的镜像，远端装载完成后再请求切换。
prepared=0
if [[ $# == 3 ]]; then
    [[ $3 == --prepared && ${REUSE_STAGING_IMAGES-0} == 0 ]] || usage
    prepared=1
fi
environment=$1
case $environment in staging|production) ;; *) usage ;; esac
case ${2-both} in relay) services=(relay) ;; pwa) services=(pwa) ;; both) services=(relay pwa) ;; *) usage ;; esac
reuse=${REUSE_STAGING_IMAGES-0}
case $reuse in 0) ;; 1) [[ $environment == production ]] || usage ;; *) usage ;; esac
rc_previous=${RELEASE_RC_PREVIOUS-}
rc_tag='^1\.0\.0-rc\.([1-9][0-9]{0,15})-[0-9a-f]{40}$'
if [[ -n $rc_previous ]]; then
    [[ $prepared == 1 && $environment == production && ${2-} == both ]] || usage
    [[ $rc_previous =~ $rc_tag ]] || fail 'invalid previous RC tag'
    rc_previous_number=${BASH_REMATCH[1]}
fi

root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
config=$root/deploy.air.$environment.env
if [[ $prepared == 1 ]]; then
    [[ ${DEPLOY_CONFIG-} == /* && ${DEPLOY_CONFIG##*/} == "$environment.env" ]] || fail 'invalid prepared deployment config snapshot'
    config=$DEPLOY_CONFIG
elif [[ -n ${DEPLOY_CONFIG+x} ]]; then
    fail 'DEPLOY_CONFIG is only for prepared deployment snapshots'
fi
parser=$root/scripts/lib/deploy-self-hosted-config.mjs
remote_script=$root/scripts/lib/deploy-self-hosted-remote.sh
compose=$root/docker-compose.yml
if [[ $environment == staging ]]; then compose=$root/docker/staging/compose.yml; fi

for tool in node docker ssh scp gzip; do command -v "$tool" >/dev/null || fail 'missing a required local tool'; done
scratch=$(mktemp -d "${TMPDIR:-/tmp}/pi-air-deploy.XXXXXXXX" 2>/dev/null) || fail 'cannot create private local workspace'
job=${scratch##*/}
locked=
built=

remote() {
    local action=$1 arg command
    shift
    command="bash -s -- '$action' '$remote_dir' '$job'"
    # 配置语法与镜像 ID 白名单不允许单引号。
    for arg in "$@"; do command+=" '$arg'"; done
    ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "$target" "$command" < "$remote_script"
}
quiet() { "$@" >/dev/null 2>&1; }
cleanup() {
    local status=$?
    trap - EXIT
    if [[ -n $locked ]]; then quiet remote cleanup || printf '%s\n' 'Could not clean up the remote deployment workspace.' >&2; fi
    if [[ -n $built ]]; then quiet docker image rm "$built" || :; fi
    rm -rf -- "$scratch"
    exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

node "$parser" config "$config" "$environment" > "$scratch/config" || exit 1
{
    IFS= read -r alias; IFS= read -r user; IFS= read -r remote_dir; IFS= read -r namespace
    IFS= read -r relay_version; IFS= read -r pwa_version; IFS= read -r default_relay
    IFS= read -r relay_url; IFS= read -r pwa_url; IFS= read -r keep_archive; IFS= read -r keep_versions
} < "$scratch/config"
rm -f -- "$scratch/config"
if [[ -n $rc_previous ]]; then
    [[ $relay_version == "$pwa_version" && $relay_version =~ $rc_tag ]] || fail 'invalid candidate RC tag'
    rc_next_number=${BASH_REMATCH[1]}
    (( rc_next_number <= 9007199254740991 && rc_next_number == rc_previous_number + 1 && keep_versions >= 2 )) || fail 'invalid RC upgrade sequence or retention'
fi
if [[ -n $relay_url || -n $pwa_url ]]; then command -v curl >/dev/null || fail 'missing local curl'; fi

target=$user@$alias
architecture=$(ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "$target" 'uname -m' </dev/null 2>/dev/null) || fail 'SSH architecture probe'
case $architecture in x86_64) platform=linux/amd64 ;; aarch64|arm64) platform=linux/arm64 ;; *) fail 'unsupported server architecture' ;; esac

image_id() { docker image inspect --format '{{.Id}}' "$1" 2>/dev/null; }
prepare_image() {
    local service=$1 version=$2 ref origin existing id os_arch
    ref=$namespace/pi-air-$service-$environment:$version
    if [[ $prepared == 1 ]]; then
        if [[ $service == pwa ]]; then origin=${RELEASE_PWA_ID-}; else origin=${RELEASE_RELAY_ID-}; fi
        [[ $origin =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'missing release image ID'
        os_arch=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$origin" 2>/dev/null) || fail 'release image unavailable'
        [[ $os_arch == "$platform" ]] || fail 'release image platform mismatch'
    elif [[ $reuse == 1 ]]; then
        origin=$namespace/pi-air-$service-staging:$version
        os_arch=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$origin" 2>/dev/null) || fail 'staging image is not available locally'
        [[ $os_arch == "$platform" ]] || fail 'staging image platform does not match the production server'
    else
        built=$namespace/pi-air-$service-$environment:$job
        quiet docker buildx build --platform "$platform" --load -f "$root/$service/Dockerfile" -t "$built" "$root" || fail "build $service image"
        origin=$built
    fi
    id=$(image_id "$origin") && [[ $id =~ ^sha256:[0-9a-f]{64}$ ]] || fail "inspect $service image"
    if existing=$(image_id "$ref"); then
        [[ $id == "$existing" ]] || fail 'a local version tag already refers to a different image; use a new version'
    else
        quiet docker image tag "$origin" "$ref" || fail "tag $service image"
    fi
    if [[ -n $built ]]; then quiet docker image rm "$built" || fail 'remove local build tag'; built=; fi
    printf '%s\n' "$id" > "$scratch/$service.id"
}

version_for() { if [[ $1 == relay ]]; then printf '%s' "$relay_version"; else printf '%s' "$pwa_version"; fi; }
relay_id=-
pwa_id=-
for service in "${services[@]}"; do
    prepare_image "$service" "$(version_for "$service")"
    IFS= read -r id < "$scratch/$service.id"
    if [[ $service == relay ]]; then relay_id=$id; else pwa_id=$id; fi
done
selection=("$environment" "$namespace" "$relay_version" "$pwa_version" "$default_relay" "$relay_id" "$pwa_id")
prepare_selection=(prepare)
if [[ -n $rc_previous ]]; then
    selection+=("$rc_previous")
    prepare_selection+=("${selection[@]}")
fi

# 锁覆盖上传、切换、探活及清理，避免并发发布混用版本或删除候选镜像。
locked=1
quiet remote "${prepare_selection[@]}" || fail 'prepare remote workspace (check directory permissions or another deployment)'
quiet scp -q -o BatchMode=yes -o StrictHostKeyChecking=yes -- "$compose" "$target:$remote_dir/.deploy-lock/$job/docker-compose.yml" || fail 'upload Compose file'
for service in "${services[@]}"; do
    ref=$namespace/pi-air-$service-$environment:$(version_for "$service")
    if ! { docker save "$ref" | gzip -c | ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes "$target" \
        "umask 077; cat > $remote_dir/.deploy-lock/$job/$service.tar.gz"; } >/dev/null 2>&1; then
        fail "transfer $service image"
    fi
done

if [[ $prepared == 1 ]]; then
    quiet remote preload "${selection[@]}" || fail 'preload release images'
    printf '%s\n' 'release-ready'
    IFS= read -r decision && [[ $decision == activate ]] || fail 'release cancelled before activation'
fi
quiet remote apply "${selection[@]}" || fail 'apply selected services or wait for container health'
printf '%s\n' 'Selected containers are healthy.'

check_public() {
    local url=$1 body=$2 status
    status=$(curl --disable --silent --proto '=https' --max-time 20 --max-filesize 1048576 \
        --output "$body" --write-out '%{http_code}' -- "$url" 2>/dev/null) && [[ $status == 200 ]]
}
if [[ $relay_id != - && -n $relay_url ]]; then
    check_public "${relay_url%/}/health" "$scratch/relay.response" || fail 'Relay public HTTPS health check'
fi
if [[ $pwa_id != - && -n $pwa_url ]]; then
    check_public "$pwa_url" "$scratch/pwa.response" || fail 'PWA public HTTPS response check'
    quiet node "$parser" check-html "$scratch/pwa.response" "$default_relay" || fail 'PWA public Relay metadata does not match'
fi

quiet remote finish "$environment" "$namespace" "$relay_version" "$pwa_version" "$relay_id" "$pwa_id" "$keep_archive" "$keep_versions" || fail 'finish image retention or archive maintenance'
printf '%s\n' 'Deployment complete.'
