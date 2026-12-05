#!/bin/sh
# Opt-in local smoke: creates/removes ONLY its randomly named image, volume and container.
# Backend positive is skipped when the exact canonical volume root is inaccessible.
set -eu
D=/usr/bin/docker
id=$(cat /proc/sys/kernel/random/uuid)
volume="agent-hub-oci-fixture-$id"
container="agent-hub-oci-fixture-$id"
image="agent-hub-oci-fixture:$id"
base=${1:?pass an exact locally present sha256 image ID}
case "$base" in sha256:*) ;; *) echo 'base must be a local sha256 ID' >&2; exit 2;; esac
[ "${#base}" -eq 71 ] || exit 2
case "${base#sha256:}" in *[!0-9a-f]*) exit 2;; esac
config=$(mktemp -d "${TMPDIR:-/tmp}/team-thread-docker-config-XXXXXXXX")
docker() { env -i PATH=/usr/bin:/bin HOME="$config" DOCKER_CONFIG="$config" DOCKER_BUILDKIT=0 "$D" --host unix:///var/run/docker.sock --config "$config" "$@"; }
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || :
  docker volume rm "$volume" >/dev/null 2>&1 || :
  docker image rm "$image" >/dev/null 2>&1 || :
  rm -rf -- "$config"
}
trap cleanup EXIT HUP INT TERM
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
docker build --network=none --pull=false --build-arg "BASE=$base" -t "$image" "$here"
docker volume create --driver local --label agent-hub.team-id=fixture --label agent-hub.project-id=fixture --label agent-hub.workspace-id=fixture --label agent-hub.worker-id=fixture "$volume" >/dev/null
mountpoint=$(docker volume inspect --format '{{.Mountpoint}}' "$volume")
imageid=$(docker image inspect --format '{{.Id}}' "$image")
printf 'fixture mountpoint canonical access: '
if realpath "$mountpoint" >/dev/null 2>&1; then echo yes; else echo no; fi
node "$here/backend-check.ts" "$imageid" "$volume" "$mountpoint"
wire=$(printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}' '{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/workspace","mcpServers":[]}}' '{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"fixture","prompt":[]}}' '{"jsonrpc":"2.0","id":99,"result":{"outcome":{"outcome":"cancelled"}}}' |
  docker run --rm -i --name "$container" --pull=never --network=none --ipc=private --user=65532:65532 --read-only --security-opt=no-new-privileges --cap-drop=ALL --pids-limit=128 --memory=512m --cpus=1 --tmpfs /tmp:rw,nosuid,nodev,noexec,size=64m --tmpfs /home:rw,nosuid,nodev,noexec,size=16m --env HOME=/home --workdir /workspace --mount "type=volume,source=$volume,target=/workspace,volume-nocopy" --entrypoint /opt/agent-hub/team-thread-acp "$image")
printf '%s\n' "$wire"
printf '%s\n' "$wire" | grep -Fq '"id":1,"result":{"protocolVersion":1}'
printf '%s\n' "$wire" | grep -Fq '"id":2,"result":{"sessionId":"fixture"'
printf '%s\n' "$wire" | grep -Fq '"text":"fixture permission cancelled"'
printf '%s\n' "$wire" | grep -Fq '"id":3,"result":{"stopReason":"end_turn"}'
echo 'wire-only container smoke complete (not evidence of backend start)'
