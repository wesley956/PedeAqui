#!/usr/bin/env bash
set -Eeuo pipefail

# CI-only fixture stack. Never links to, reads, or migrates a hosted project.
[[ "${GITHUB_ACTIONS:-}" == true && -n "${RUNNER_TEMP:-}" && -n "${GITHUB_ENV:-}" ]] || {
  echo 'This fixture requires a disposable GitHub Actions runner.' >&2; exit 1;
}
readonly project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly fixture_root="$RUNNER_TEMP/pedeaqui-browser-supabase"
readonly fixture_db='postgresql://postgres:postgres@127.0.0.1:54322/postgres'
mkdir -p "$fixture_root"
supabase init --workdir "$fixture_root"
python3 - "$fixture_root/supabase/config.toml" <<'PY'
import pathlib, re, sys, tomllib
config = pathlib.Path(sys.argv[1])
contents = config.read_text()
settings = {
    "auth": {
        "site_url": '"http://127.0.0.1:3000"',
        "additional_redirect_urls": '["http://127.0.0.1:3000/**", "https://127.0.0.1:3443/**"]',
    },
    "auth.email": {"enable_confirmations": "true"},
}
for section, values in settings.items():
    # A setting can contain brackets, so delimit sections by a header at line start.
    pattern = rf"(?ms)^(\[{re.escape(section)}\]\n)(.*?)(?=^\[|\Z)"
    match = re.search(pattern, contents)
    assert match, section
    body = match[2]
    for key, value in values.items():
        body, changed = re.subn(rf"(?m)^{key}\s*=.*$", f"{key} = {value}", body)
        assert changed == 1, key
    contents = contents[:match.start(2)] + body + contents[match.end(2):]
tomllib.loads(contents)
config.write_text(contents)
PY
# Keep generated local credentials out of build logs/artifacts.
if ! supabase start --workdir "$fixture_root" -x studio,imgproxy,edge-runtime,logflare,vector,supavisor > "$fixture_root/start.log" 2>&1; then
  echo 'Disposable Supabase did not start; no hosted fallback is permitted.' >&2; exit 1;
fi
psql "$fixture_db" -X -v ON_ERROR_STOP=1 -c 'create extension if not exists pg_cron with schema extensions' >/dev/null
while IFS= read -r schema_name; do
  if [[ "$schema_name" == 223_conversation_customer_attention.sql ]]; then
    # Install the message paginator before the canonical file updates the inbox paginator.
    psql "$fixture_db" -X -v ON_ERROR_STOP=1 -f "$project_root/supabase/migrations/20260916150000_wpp04_inbox_pagination.sql" >/dev/null
  fi
  echo "BROWSER_SCHEMA_APPLY=$schema_name"
  psql "$fixture_db" -X -v ON_ERROR_STOP=1 -f "$project_root/supabase/sql/$schema_name" >/dev/null
done < <(find "$project_root/supabase/sql" -maxdepth 1 -type f -name '*.sql' -printf '%f\n' | LC_ALL=C sort -t_ -k1,1n -k2,2)
# This existing public-product delta is in production but not folded into the
# canonical files. Replay its exact definition; do not invent a fixture column.
psql "$fixture_db" -X -v ON_ERROR_STOP=1 -f "$project_root/supabase/migrations/20261111224213_public_item_notes_setting.sql" >/dev/null
# The checkout calls the production overload with p_channel. The same delta
# is replayed by the disposable concurrency workflow.
psql "$fixture_db" -X -v ON_ERROR_STOP=1 -f "$project_root/supabase/migrations/20260915155500_int11_order_creation_channel.sql" >/dev/null
# Manual dispatch runs as service_role and calls the private module resolver.
psql "$fixture_db" -X -v ON_ERROR_STOP=1 -f "$project_root/supabase/migrations/20260903013000_manual_delivery_private_execution_grant.sql" >/dev/null
# Replay the public attachment schema used when rendering conversation messages.
python3 - "$project_root/supabase/migrations/20260917224308_wpp10_conversation_media.sql" <<'PY' | psql "$fixture_db" -X -v ON_ERROR_STOP=1 >/dev/null
import pathlib, sys
source = pathlib.Path(sys.argv[1]).read_text()
marker = "create unique index if not exists messages_scope_id_unique"
if source.count(marker) != 1:
    raise SystemExit("WPP10 public schema marker unavailable")
print(marker + source.split(marker, 1)[1])
PY
# Replay the promotion table, campaign schema and public projection in dependency order.
for promotion_migration in \
  20260910162000_scheduled_product_promotions.sql \
  20260911180613_promotion_campaigns_v2.sql \
  20260924064200_saas_06_private_promotion_schedule_rpc.sql \
  20261214221346_suppress_legacy_prices_for_scheduled_promotions.sql; do
  psql "$fixture_db" -X -v ON_ERROR_STOP=1 -f "$project_root/supabase/migrations/$promotion_migration" >/dev/null
done
psql "$fixture_db" -X -v ON_ERROR_STOP=1 -f "$project_root/supabase/tests/browser_public_fixture.sql" >/dev/null
psql "$fixture_db" -X -v ON_ERROR_STOP=1 -f "$project_root/supabase/tests/browser_subscription_activation.sql" >/dev/null
# Notify PostgREST after replaying the schema through SQL rather than the CLI.
psql "$fixture_db" -X -v ON_ERROR_STOP=1 -c "notify pgrst, 'reload schema'" >/dev/null
supabase status --workdir "$fixture_root" --output json > "$fixture_root/status.json"
chmod 600 "$fixture_root/status.json"
python3 - "$fixture_root/status.json" "$GITHUB_ENV" <<'PY'
import json, sys
from urllib.parse import urlparse
values = json.load(open(sys.argv[1]))
assert urlparse(values['API_URL']).hostname == '127.0.0.1', 'Non-local Supabase forbidden'
with open(sys.argv[2], 'a') as env:
    for target, source in [('NEXT_PUBLIC_SUPABASE_URL', 'API_URL'), ('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', 'ANON_KEY'), ('SUPABASE_SERVICE_ROLE_KEY', 'SERVICE_ROLE_KEY')]:
        value = values[source]
        assert value and '\n' not in value and '\r' not in value
        print('::add-mask::' + value)
        env.write(target + '=' + value + '\n')
print('BROWSER_DATABASE=disposable-loopback')
PY
