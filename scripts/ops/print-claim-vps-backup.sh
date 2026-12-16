#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
root=/opt/pedeaqui/backups/print-claim-timeout-20261210
mkdir -p "$root"
# Repeated invocations preserve the original restore point.
if test -s "$root/COMPLETE"; then echo PRINT_CLAIM_TIMEOUT_BACKUP_ALREADY_COMPLETE; exit 0; fi
free_kb=$(df -Pk /opt/pedeaqui | awk 'NR==2 {print $4}')
((free_kb >= 5242880)) || { echo 'Insufficient disk for backup'; exit 1; }
cp -p /opt/pedeaqui/production.env "$root/production.env"
cp -p /etc/nginx/sites-available/pedeaqui "$root/nginx.conf"
cp -p /opt/pedeaqui/deployed-commit "$root/deployed-commit"
docker inspect pedeaqui-production-ready > "$root/container.json"
docker inspect -f '{{.Image}}' pedeaqui-production-ready > "$root/image-id"
docker exec -i pedeaqui-production-ready node --input-type=module < /opt/pedeaqui/incoming/print-claim-config-snapshot.mjs > "$root/restaurant-config.json"
docker save "$(cat "$root/image-id")" | gzip -1 > "$root/runtime-image.tar.gz"
(cd "$root" && sha256sum production.env nginx.conf deployed-commit container.json image-id restaurant-config.json runtime-image.tar.gz > SHA256SUMS && sha256sum -c SHA256SUMS)
date -u +%FT%TZ > "$root/COMPLETE"
echo "PRINT_CLAIM_TIMEOUT_BACKUP_OK path=$root previous_commit=$(cat "$root/deployed-commit")"
