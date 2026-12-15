#!/bin/bash
set -euo pipefail
umask 077
work=/var/lib/lingxi-stage-render
install -d -m 0700 "$work"
cd "$work"
meta=http://metadata.google.internal/computeMetadata/v1/instance
emit(){ curl -fsS -H 'Metadata-Flavor: Google' -X PUT --data-binary "$2" "$meta/guest-attributes/render/$1" >/dev/null; }
attr(){ curl -fsS -H 'Metadata-Flavor: Google' "$meta/attributes/$1"; }
trap 'emit failure "$phase on line $LINENO"' ERR
phase=source
emit phase "$phase"
attr render-source |base64 -d > source.tgz
printf '%s  source.tgz\n' "$(attr render-digest)"|sha256sum -c -
tar --no-same-owner -xzf source.tgz
export DEBIAN_FRONTEND=noninteractive
phase=packages
emit phase "$phase"
apt-get -o Acquire::Retries=3 update -qq
apt-get -o Acquire::Retries=3 install --no-install-recommends -y -qq docker.io gnupg curl ca-certificates openssl
curl -fsSL --retry 3 https://gvisor.dev/archive.key -o archive.key
gpg --batch --yes --dearmor --output /usr/share/keyrings/lingxi-gvisor.gpg archive.key
echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/lingxi-gvisor.gpg] https://storage.googleapis.com/gvisor/releases release main' >/etc/apt/sources.list.d/lingxi-gvisor.list
chmod 644 /usr/share/keyrings/lingxi-gvisor.gpg /etc/apt/sources.list.d/lingxi-gvisor.list
apt-get -o Acquire::Retries=3 update -qq
apt-get -o Acquire::Retries=3 install -y -qq runsc
printf '{"runtimes":{"runsc":{"path":"%s","runtimeArgs":["--platform=systrap","--network=none"]}}}\n' "$(command -v runsc)" >/etc/docker/daemon.json
systemctl restart docker
phase=browser
emit phase "$phase"
docker build -t stage-worker:local ./worker
image=$(docker inspect --format '{{.Id}}' stage-worker:local)
phase=node
emit phase "$phase"
nodeimage='node:22-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee'
docker run --rm -v "$work:/workspace" -w /workspace "$nodeimage" sh -c 'npm ci --omit=dev --ignore-scripts --no-audit --no-fund && cp /usr/local/bin/node /workspace/node'
ip=$(curl -fsS -H 'Metadata-Flavor: Google' "$meta/network-interfaces/0/ip")
if ! test -f server.crt;then
 openssl req -x509 -newkey rsa:3072 -nodes -days 365 -subj '/CN=LingXi Stage Renderer' -addext "subjectAltName=IP:$ip" -keyout server.key -out server.crt
fi
emit cert "$(base64 -w0 server.crt)"
phase=service
emit phase "$phase"
cat >/etc/systemd/system/lingxi-render.service <<UNIT
[Unit]
After=docker.service network-online.target
Requires=docker.service
[Service]
WorkingDirectory=$work
ExecStart=$work/node $work/supervisor.mjs
Environment=LINGXI_RENDER_IMAGE=$image
Environment=LINGXI_RENDER_CALLER=lxi-https-stage-runtime@lxi-data-https-stg-261119-e3d7.iam.gserviceaccount.com
Environment=LINGXI_RENDER_AUDIENCE=https://$ip:18444
Environment=LINGXI_RENDER_TLS_CERT=$work/server.crt
Environment=LINGXI_RENDER_TLS_KEY=$work/server.key
Environment=LINGXI_RENDER_BIND=$ip
Restart=on-failure
RestartSec=3
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable lingxi-render
systemctl restart lingxi-render
sleep 3
test "$(curl --cacert server.crt -s -o /dev/null -w '%{http_code}' -X POST https://$ip:18444/open)" = 403
emit phase ready
