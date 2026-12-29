#!/usr/bin/env bash
# Run inside a disposable AppleHV Podman machine with the official LiveKit
# Linux arm64 release in a private scratch directory, once after each boot.
set -euo pipefail
umask 077
[[ ${LINGXI_TEST_LIVEKIT:-} == 1 && $EUID != 0 && $(systemd-detect-virt) == apple ]]
[[ $# == 1 || ( $# == 2 && $2 == --pressure ) ]]
[[ $1 == /var/tmp/* && -O $1 && ! -L $1 ]]
# The impairment proxy needs one deterministic endpoint. Keep profiling
# the full fan-out on a separate set of ports, one per guest CPU.
profile=ui
ports=(38962)
udp=38962
if [[ ${2:-} == --pressure ]]; then
  profile=pressure
  ports=({38980..38983})
  udp=38980-38983
fi
cd -P "$1"
[[ $PWD == /var/tmp/* && -O livekit-server && ! -L livekit-server ]]
echo '70ab04adab4edfa7dadf62a269eddcde7e5dd288d71f971f560fe0433c49ea66  livekit-server' | sha256sum -c -

# Restrict the development server to the VM's private uplink. The loopback
# address is the advertised ICE address on the Mac, never the guest socket.
gateway=192.168.127.1
guest=192.168.127.2
nic=$(ip -j route get "$gateway" | jq -er --arg ip "$guest" '.[0] | select(.prefsrc==$ip) | .dev')
[[ $nic =~ ^en[a-z0-9]+$ ]]
base="http://$gateway/services/forwarder"
request() {
  curl -fsS --noproxy '*' --max-time 4 "$@"
}
# The host proxy forgets mappings on VM restart. Never claim an occupied
# port or accept a listener on all host interfaces.
expose() {
  local proto=$1 port=$2 desired matches
  desired=$(jq -cn --arg bind "127.0.0.1:$port" --arg remote "$guest:$port" --arg protocol "$proto" \
    '{local:$bind, remote:$remote, protocol:$protocol}')
  matches=$(request "$base/all" | jq -c --arg suffix ":$port" '[.[] | select(.local | endswith($suffix))]')
  if [[ $matches == '[]' ]]; then
    request "$base/expose" -X POST -d "$desired"
  fi
  request "$base/all" | jq -e --argjson expected "$desired" --arg suffix ":$port" \
    '[.[] | select(.local | endswith($suffix))] == [$expected]' >/dev/null
}
# Never publish diagnostics on the Mac. This endpoint is guest-only.
request "$base/all" | jq -e '[.[] | select(.remote | endswith(":38963"))] | length == 0' >/dev/null
name=lingxi-livekit-qa
if podman container exists "$name"; then
  [[ $(podman inspect "$name" --format '{{index .Config.Labels "lingxi.qa.dir"}}') == "$PWD" ]]
  [[ $(podman inspect "$name" --format '{{index .Config.Labels "lingxi.qa.profile"}}') == "$profile" ]] || {
    echo 'Use the matching VM profile or a fresh test VM.' >&2
    exit 1
  }
fi
expose tcp 38960
for port in "${ports[@]}"; do expose udp "$port"; done
if podman container exists "$name"; then
  if [[ $(podman inspect "$name" --format '{{.State.Running}}') != true ]]; then
    podman start "$name"
  fi
else
  cfg=$(mktemp "$PWD/livekit.XXXXXX")
  cat >"$cfg" <<EOF
port: 38960
prometheus:
  port: 38963
bind_addresses: ["$guest"]
rtc:
  node_ip: "127.0.0.1"
  use_external_ip: false
  enable_loopback_candidate: false
  interfaces:
    includes: ["$nic"]
  tcp_port: 0
  udp_port: "$udp"
  stun_servers: ["127.0.0.1:9"]
token_revocation:
  enabled: true
  ttl: 20m
room:
  auto_create: false
  empty_timeout: 12
logging:
  level: warn
EOF
  podman run -d --pull=never --network=host --cap-drop=all --read-only \
    --security-opt=no-new-privileges --name "$name" --label "lingxi.qa.dir=$PWD" --label "lingxi.qa.profile=$profile" \
    -v "$PWD/livekit-server:/qa/livekit-server:ro,Z" -v "$cfg:/qa/livekit.yaml:ro,Z" \
    docker.io/library/busybox:latest /qa/livekit-server --dev --config /qa/livekit.yaml
fi
request --retry 5 --retry-connrefused --retry-delay 1 "http://$guest:38960/" | grep -q OK
request "http://$guest:38963/metrics" | grep "^livekit_forward_latency_ns_count" >/dev/null
for port in "${ports[@]}"; do
  socket=$(ss -H -unam "sport = :$port")
  [[ $socket == *"$guest:$port"* ]]
  echo "$socket"
done
echo 'LiveKit signaling ready. Verify ICE from the host with the SDK integration test.'
