#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
root=/opt/pedeaqui/backups/pr1370
mkdir -p "$root"
# Repeated invocations preserve the original restore point.
if test -s "$root/COMPLETE"; then echo PR1370_BACKUP_ALREADY_COMPLETE; exit 0; fi
free_kb=$(df -Pk /opt/pedeaqui | awk 'NR==2 {print $4}')
((free_kb >= 5242880)) || { echo 'Insufficient disk for backup'; exit 1; }
cp -p /opt/pedeaqui/production.env "$root/production.env"
cp -p /etc/nginx/sites-available/pedeaqui "$root/nginx.conf"
cp -p /opt/pedeaqui/deployed-commit "$root/deployed-commit"
docker inspect pedeaqui-production-ready > "$root/container.json"
docker inspect -f '{{.Image}}' pedeaqui-production-ready > "$root/image-id"
docker exec -i pedeaqui-production-ready node --input-type=module < /opt/pedeaqui/incoming/pr1370-config-snapshot.mjs > "$root/restaurant-config.json"
cp /opt/pedeaqui/incoming/pr1370-rollback-function.sql "$root/rollback-function.sql"
docker save "$(cat "$root/image-id")" | gzip -1 > "$root/runtime-image.tar.gz"
(cd "$root" && sha256sum production.env nginx.conf deployed-commit container.json image-id restaurant-config.json rollback-function.sql runtime-image.tar.gz > SHA256SUMS && sha256sum -c SHA256SUMS)
date -u +%FT%TZ > "$root/COMPLETE"
echo "PR1370_BACKUP_OK path=$root previous_commit=$(cat "$root/deployed-commit")"
