#!/usr/bin/env bash
set -Eeuo pipefail

script="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/scripts/infra/deploy-vps.sh"
bash -n "$script"
function_body="$(sed -n '/^rollback() {/,/^}/p' "$script")"
[[ -n "$function_body" ]] || { echo "Missing rollback function" >&2; exit 1; }

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT
config="$workdir/nginx"
backup="$workdir/nginx.backup"
printf 'healthy nginx configuration\n' > "$backup"
printf 'broken nginx configuration\n' > "$config"
calls="$workdir/calls"
emergency_config="$workdir/nginx-emergency"
emergency_backup="$workdir/nginx-emergency.backup"
printf 'healthy emergency nginx configuration\n' > "$emergency_backup"
printf 'broken emergency nginx configuration\n' > "$emergency_config"

docker() {
  printf 'docker %s\n' "$*" >> "$calls"
}
systemctl() {
  printf 'systemctl %s\n' "$*" >> "$calls"
}
nginx() {
  printf 'nginx %s\n' "$*" >> "$calls"
}

active=pedeaqui-production-ready
candidate=pedeaqui-candidate-test
previous=pedeaqui-previous-300
changed=1
renamed=2
timer_was_active=1
eval "$function_body"

set +e
( false; rollback ) > "$workdir/rollback-output" 2>&1
result=$?
set -e
[[ "$result" -eq 1 ]] || { echo "Expected original failure status, got $result" >&2; exit 1; }
cmp -s "$config" "$backup" || { echo "Nginx backup was not restored" >&2; exit 1; }
cmp -s "$emergency_config" "$emergency_backup" || { echo "Emergency Nginx backup was not restored" >&2; exit 1; }
for expected in \
  "nginx -t" \
  "systemctl reload nginx" \
  "docker stop pedeaqui-production-ready" \
  "docker rename pedeaqui-production-ready pedeaqui-candidate-test" \
  "docker rename pedeaqui-previous-300 pedeaqui-production-ready" \
  "docker start pedeaqui-production-ready" \
  "docker rm -f pedeaqui-candidate-test" \
  "systemctl start pedeaqui-notifications.timer"; do
  grep -Fxq "$expected" "$calls" || { echo "Missing rollback call: $expected" >&2; exit 1; }
done
echo "PASS: rollback restores Nginx, stable container name and notification timer"

# Failure immediately after old container was renamed, before candidate took the stable name.
: > "$calls"
printf 'broken nginx configuration\n' > "$config"
renamed=1
set +e
( false; rollback ) > "$workdir/rollback-mid-output" 2>&1
result=$?
set -e
[[ "$result" -eq 1 ]] || { echo "Expected failure status at intermediate rename" >&2; exit 1; }
cmp -s "$config" "$backup" || { echo "Nginx backup not restored during intermediate rename" >&2; exit 1; }
for expected in "docker rename pedeaqui-previous-300 pedeaqui-production-ready" "docker start pedeaqui-production-ready" "docker rm -f pedeaqui-candidate-test"; do
  grep -Fxq "$expected" "$calls" || { echo "Missing intermediate rollback call: $expected" >&2; exit 1; }
done
if grep -Fxq "docker stop pedeaqui-production-ready" "$calls"; then
  echo "Rollback tried stopping nonexistent stable container during intermediate rename" >&2
  exit 1
fi
echo "PASS: intermediate-rename rollback does not act on nonexistent stable container"

# Apply the exact production switcher to disposable Nginx files.
eval "$(sed -n '/^switch_nginx_upstreams() {/,/^}/p' "$script")"
port=3012
target=3011
printf 'proxy_pass http://127.0.0.1:3012;\n' > "$config"
printf 'server_name 192.0.2.20;\nproxy_pass http://127.0.0.1:3011;\n' > "$emergency_config"
[[ "$(switch_nginx_upstreams "$emergency_config")" == 192.0.2.20 ]]
grep -Fxq 'proxy_pass http://127.0.0.1:3011;' "$config"
grep -Fxq 'proxy_pass http://127.0.0.1:3011;' "$emergency_config"
port=3011
target=3012
[[ "$(switch_nginx_upstreams "$emergency_config")" == 192.0.2.20 ]]
grep -Fxq 'proxy_pass http://127.0.0.1:3012;' "$config"
grep -Fxq 'proxy_pass http://127.0.0.1:3012;' "$emergency_config"
printf 'server_name 192.0.2.20;\nproxy_pass http://127.0.0.1:7777;\n' > "$emergency_config"
port=3012
target=3011
if switch_nginx_upstreams "$emergency_config"; then
  echo "Unexpected emergency config was accepted" >&2
  exit 1
fi
grep -Fxq 'proxy_pass http://127.0.0.1:3012;' "$config"
grep -Fxq 'proxy_pass http://127.0.0.1:7777;' "$emergency_config"
echo "PASS: main and emergency upstreams switch together or both remain intact"
