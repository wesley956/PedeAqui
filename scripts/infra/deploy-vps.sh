#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
exec 9>/run/lock/pedeaqui-deploy.lock
flock -n 9 || { echo 'Another deployment is running'; exit 1; }
sha=${1:?Commit SHA required}
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 2
archive="/opt/pedeaqui/incoming/$sha.tar.gz"
image="pedeaqui-production:$sha"
active=pedeaqui-production-ready
candidate="pedeaqui-candidate-${sha:0:12}"
previous="pedeaqui-previous-$(date +%s)"
config=/etc/nginx/sites-available/pedeaqui
backup=$(mktemp /etc/nginx/sites-available/pedeaqui-deploy.XXXXXX)
cp -p "$config" "$backup"
emergency_config=/etc/nginx/sites-enabled/pedeaqui-emergency-ip
emergency_backup=
emergency_ip=
if [[ -f "$emergency_config" ]]; then
  emergency_backup=$(mktemp /etc/nginx/sites-available/pedeaqui-emergency-deploy.XXXXXX)
  cp -p "$emergency_config" "$emergency_backup"
fi
renamed=0
changed=0
timer_was_active=0
systemctl is-active --quiet pedeaqui-notifications.timer && timer_was_active=1
rollback() {
  result=$?
  trap - ERR
  set +e
  if (( changed )); then
    cp -p "$backup" "$config"
    if [[ -n "$emergency_backup" ]]; then cp -p "$emergency_backup" "$emergency_config"; fi
    nginx -t && systemctl reload nginx
  fi
  if (( renamed == 2 )); then
    docker stop "$active"
    docker rename "$active" "$candidate"
  fi
  if (( renamed >= 1 )); then
    docker rename "$previous" "$active"
    docker start "$active"
  fi
  docker rm -f "$candidate" >/dev/null 2>&1
  if (( timer_was_active )); then systemctl start pedeaqui-notifications.timer; fi
  echo "DEPLOY_FAILED: previous configuration restored; backup=$backup"
  exit "$result"
}
switch_nginx_upstreams() {
  python3 - "$config" "$port" "$target" "${1:-}" <<'PY'
from ipaddress import IPv4Address
from pathlib import Path
import re
import sys

primary_path = Path(sys.argv[1])
primary = primary_path.read_text()
old = f"proxy_pass http://127.0.0.1:{sys.argv[2]};"
new = f"proxy_pass http://127.0.0.1:{sys.argv[3]};"
if primary.count(old) != 1:
    raise SystemExit("Unexpected main Nginx upstream")
updates = [(primary_path, primary.replace(old, new))]

if sys.argv[4]:
    emergency_path = Path(sys.argv[4])
    emergency = emergency_path.read_text()
    names = set(re.findall(r"(?m)^\s*server_name\s+([0-9.]+)\s*;", emergency))
    if len(names) != 1:
        raise SystemExit("Expected one Nginx emergency IPv4 address")
    ip = IPv4Address(names.pop())
    emergency, count = re.subn(r"proxy_pass http://127\.0\.0\.1:301[12];", new, emergency)
    if count != 1:
        raise SystemExit("Unexpected emergency Nginx upstream")
    updates.append((emergency_path, emergency))
    print(ip)

for path, content in updates:
    path.write_text(content)
PY
}
trap rollback ERR
test -s "$archive"
test -s /opt/pedeaqui/production.env
port=$(docker inspect "$active" --format '{{(index (index .HostConfig.PortBindings "3000/tcp") 0).HostPort}}')
case "$port" in
  3011) target=3012 ;;
  3012) target=3011 ;;
  *) echo 'Unexpected active port'; exit 2 ;;
esac
docker image load -i "$archive"
docker image inspect "$image" >/dev/null
docker run -d --name "$candidate" --restart unless-stopped \
  -p "127.0.0.1:$target:3000" --memory 1536m --cpus 1.8 \
  --log-opt max-size=10m --log-opt max-file=3 \
  --env-file /opt/pedeaqui/production.env "$image"
ready=0
for attempt in $(seq 1 30); do
  if curl -fsS --max-time 5 -o /dev/null "http://127.0.0.1:$target/login"; then ready=1; break; fi
  sleep 2
done
test "$ready" = 1
# Check application health independently of any restaurant tenant.
for path in /api/health /login; do
  curl -fsS --max-time 30 -o /dev/null "http://127.0.0.1:$target$path"
done
systemctl stop pedeaqui-notifications.timer
# Wait for an in-flight notification batch before changing the stable name.
for attempt in $(seq 1 90); do
  state=$(systemctl show -p ActiveState --value pedeaqui-notifications.service)
  [[ "$state" != activating && "$state" != active ]] && break
  sleep 3
done
state=$(systemctl show -p ActiveState --value pedeaqui-notifications.service)
[[ "$state" != activating && "$state" != active ]]
docker rename "$active" "$previous"
renamed=1
docker rename "$candidate" "$active"
renamed=2
changed=1
if [[ -n "$emergency_backup" ]]; then
  emergency_ip=$(switch_nginx_upstreams "$emergency_config") || rollback
else
  switch_nginx_upstreams
fi
nginx -t
systemctl reload nginx
for domain in pedeaqui.pp.ua www.pedeaqui.pp.ua; do
  curl -fsS --resolve "$domain:443:127.0.0.1" --max-time 30 \
    -o /dev/null "https://$domain/login"
done
if [[ -n "$emergency_ip" ]]; then
  for path in /api/health /login; do
    curl -fsS --connect-to "$emergency_ip:443:127.0.0.1:443" --max-time 30 \
      -o /dev/null "https://$emergency_ip$path"
  done
fi
if (( timer_was_active )); then systemctl start pedeaqui-notifications.timer; fi
docker stop "$previous"
printf '%s\n' "$sha" > /opt/pedeaqui/deployed-commit
rm -f "$archive"
trap - ERR
echo "DEPLOY_OK commit=$sha rollback_container=$previous nginx_backup=$backup"

# Post-success maintenance: preserve current production, legacy service and latest rollback.
# Cleanup is best-effort and never touches volumes or running containers.
cleanup_old_releases() {
  local old_container old_image old_list
  old_list=$(docker ps -a --filter status=exited --format '{{.Names}}') || return 1
  while IFS= read -r old_container; do
    [[ -n "$old_container" ]] || continue
    [[ "$old_container" != "$previous" ]] || continue
    old_image=$(docker inspect --format '{{.Image}}' "$old_container") || return 1
    docker rm "$old_container" || return 1
    docker image rm "$old_image" >/dev/null 2>&1 || true
    echo "DEPLOY_CLEANUP_REMOVED container=$old_container"
  done < <(printf '%s\n' "$old_list" | awk 'match($0, /^pedeaqui-previous-[0-9]+$/) {print}' | sort -r | tail -n +2 || true)
}
cleanup_old_releases || echo "DEPLOY_CLEANUP_WARNING: manual inspection required" >&2
