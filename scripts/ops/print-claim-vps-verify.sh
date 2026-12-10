#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
expected=${1:?Expected commit required}
root=/opt/pedeaqui/backups/print-claim-timeout-20261210
test -s "$root/COMPLETE"
test "$(cat /opt/pedeaqui/deployed-commit)" = "$expected"
test "$(docker inspect -f '{{.Config.Image}}' pedeaqui-production-ready)" = "pedeaqui-production:$expected"
test "$(docker inspect -f '{{.State.Running}}' pedeaqui-production-ready)" = true
cmp /opt/pedeaqui/production.env "$root/production.env"
docker exec -i pedeaqui-production-ready node --input-type=module < /opt/pedeaqui/incoming/print-claim-config-snapshot.mjs > "$root/restaurant-config-after.json"
python3 - "$root" <<'PY'
import json,sys
from pathlib import Path
root=Path(sys.argv[1])
def canonical(data):
    for table,rows in data.items():
        if table=='printers':
            for row in rows:
                for key in ['status','last_seen_at','last_error','updated_at']:
                    row.pop(key,None)
        data[table]=sorted(rows,key=lambda row:json.dumps(row,sort_keys=True))
    return data
before=canonical(json.loads((root/'restaurant-config.json').read_text()))
after=canonical(json.loads((root/'restaurant-config-after.json').read_text()))
changed=[table for table in before if before[table]!=after.get(table)]
assert not changed,f'Restaurant configuration changed: {changed}'
print('PRINT_CLAIM_TIMEOUT_RESTAURANT_CONFIG_UNCHANGED tables='+str(len(before)))
PY
for domain in pedeaqui.pp.ua www.pedeaqui.pp.ua; do
  for path in /api/health /login /m/jack-cones; do
    code=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' "https://$domain$path")
    test "$code" = 200
    echo "PRINT_CLAIM_TIMEOUT_HTTP_OK $domain$path $code"
  done
done
code=$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' https://www.pedeaqui.pp.ua/pdv)
[[ "$code" = 307 || "$code" = 302 ]]
echo "PRINT_CLAIM_TIMEOUT_PDV_AUTH_GUARD_OK $code"
nginx -t
# Application-only errors from this release; no credentials or payloads are printed.
if docker logs --since 10m pedeaqui-production-ready 2>&1 | grep -Eq 'TypeError|UnhandledPromiseRejection|duplicate modifier|column .* does not exist|function .* does not exist'; then
  echo 'PRINT_CLAIM_TIMEOUT_RUNTIME_ERROR_DETECTED'; exit 1
fi
rollback=$(docker ps -a --filter status=exited --format '{{.Names}}' | awk '/^pedeaqui-previous-[0-9]+$/' | sort -r | head -1)
test -n "$rollback"
test "$(docker inspect -f '{{.Image}}' "$rollback")" = "$(cat "$root/image-id")"
printf '%s\n' "$rollback" > "$root/rollback-container"
(cd "$root" && sha256sum -c SHA256SUMS >/dev/null)
code=$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' --data '{"limit":5}' https://www.pedeaqui.pp.ua/api/print-agent/claim)
test "$code" = 401
echo "PRINT_CLAIM_TIMEOUT_API_AUTH_OK $code"
echo "PRINT_CLAIM_TIMEOUT_PRODUCTION_VERIFIED commit=$expected rollback_container=$rollback backup=$root"
