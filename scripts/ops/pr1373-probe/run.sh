#!/usr/bin/env bash
set -Eeuo pipefail
expected=21acda45c875bad701d7940153ba8d806b0428fc
test "$(cat /opt/pedeaqui/deployed-commit)" = "$expected"
active=pedeaqui-production-ready
probe_dir=/tmp/pr1373-attention-probe
cleanup() {
  docker exec "$active" rm -rf "$probe_dir" || true
  rm -f /opt/pedeaqui/incoming/pr1373-normalizer.mjs /opt/pedeaqui/incoming/pr1373-policy.mjs /opt/pedeaqui/incoming/pr1373-probe.mjs
}
trap cleanup EXIT
docker exec "$active" mkdir -p "$probe_dir"
for file in pr1373-normalizer.mjs pr1373-policy.mjs pr1373-probe.mjs; do
  docker cp "/opt/pedeaqui/incoming/$file" "$active:$probe_dir/$file"
done
docker exec "$active" node "$probe_dir/pr1373-probe.mjs"
echo "PRODUCTION_ATTESTED commit=$expected"
