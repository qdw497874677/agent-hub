#!/usr/bin/env bash
# Opt-in: TEST_REPO=/absolute/integrated/tree PROBE_ROOT=/empty/owned/directory [PROBE_STEER=1] bash e2e/probes/run-thread-native-handoff.sh
set -euo pipefail
: "${TEST_REPO:?Set TEST_REPO to the integrated application tree}"
: "${PROBE_ROOT:?Set PROBE_ROOT to an existing empty directory for this run}"
[[ "${PROBE_STEER:-0}" == 0 || "${PROBE_STEER:-0}" == 1 ]] || { echo 'PROBE_STEER must be 0 or 1' >&2; exit 2; }
repo=$(realpath -e -- "$TEST_REPO")
root=$(realpath -e -- "$PROBE_ROOT")
probe=$(realpath -e -- "$(dirname -- "${BASH_SOURCE[0]}")/thread-native-handoff.py")
[[ -d "$root" && -w "$root" && -z $(find "$root" -mindepth 1 -maxdepth 1 -print -quit) ]] || { echo 'PROBE_ROOT must be an empty writable directory' >&2; exit 2; }
[[ "$root/" != "$repo/"* && "$repo/" != "$root/"* ]] || { echo 'PROBE_ROOT and TEST_REPO must be disjoint' >&2; exit 2; }
node=/home/qdw/.local/share/mise/installs/node/26.8.2/bin/node
opencode=/home/qdw/.opencode/bin/opencode
codex=/home/qdw/.local/share/mise/installs/codex/0.168.0/bin/codex
for f in "$node" "$opencode" "$codex" "$probe"; do [[ -f "$f" ]] || { echo "missing $f" >&2; exit 2; }; done
host_net=$(stat -Lc '%i' /proc/self/ns/net)
exec bwrap --unshare-user --uid 1000 --gid 1000 --unshare-net --unshare-pid --die-with-parent \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group --proc /proc --dev /dev \
  --symlink /work/tmp /tmp --dir /opt --dir /opt/probe --ro-bind "$node" /opt/probe/node --ro-bind "$opencode" /opt/probe/opencode \
  --ro-bind "$codex" /opt/probe/codex --ro-bind "$probe" /opt/probe/probe.py --ro-bind "$repo" /repo --bind "$root" /work --chdir /repo \
  --clearenv --setenv PATH /opt/probe:/usr/bin:/bin --setenv HOME /work/home \
  --setenv PROBE_HOST_NET_INODE "$host_net" --setenv PROBE_STEER "${PROBE_STEER:-0}" \
  python3 /opt/probe/probe.py
