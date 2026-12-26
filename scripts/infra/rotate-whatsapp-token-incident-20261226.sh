#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
IFS= read -r replacement
[[ "$replacement" =~ ^[A-Za-z0-9_-]{50,4096}$ ]] || { echo 'TOKEN_FORMAT_INVALID'; exit 2; }
exec 9>/run/lock/pedeaqui-deploy.lock
flock -n 9 || { echo 'Another deployment is running'; exit 1; }
active=pedeaqui-production-ready
config=/etc/nginx/sites-available/pedeaqui
envfile=/opt/pedeaqui/production.env
test -s "$envfile"
port=$(docker inspect "$active" --format '{{(index (index .HostConfig.PortBindings "3000/tcp") 0).HostPort}}')
case "$port" in 3011) target=3012;; 3012) target=3011;; *) echo UNEXPECTED_PORT; exit 2;; esac
image=$(docker inspect "$active" --format '{{.Image}}')
test -n "$image"
# Read token only from stdin, never command line, logs or source.
printf '%s' "$replacement" | docker exec -i "$active" node -e '
const fs=require("node:fs");
const token=fs.readFileSync(0,"utf8").trim(); const e=process.env;
const version=e.WHATSAPP_GRAPH_API_VERSION; const app=e.META_APP_ID; const key=e.SUPABASE_SERVICE_ROLE_KEY;
const safe=(label,v)=>console.log(label+": "+JSON.stringify(v));
const timeout=()=>AbortSignal.timeout(10000);
async function db(table,q){const u=new URL("/rest/v1/"+table,e.NEXT_PUBLIC_SUPABASE_URL);u.search=new URLSearchParams(q).toString();const r=await fetch(u,{headers:{apikey:key,Authorization:"Bearer "+key},signal:timeout()});if(!r.ok)throw Error("db");return r.json()}
async function graph(label,path,method="GET"){const r=await fetch("https://graph.facebook.com/"+version+"/"+path,{method,headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},...(method==="POST"?{body:"{}"}:{}),signal:timeout()});const p=await r.json().catch(()=>null);safe(label,{http:r.status,code:Number.isInteger(p?.error?.code)?p.error.code:null,subcode:Number.isInteger(p?.error?.error_subcode)?p.error.error_subcode:null});return {ok:r.ok&&!!p&&!p.error,p}}
(async()=>{
 if(!/^v\d+\.\d+$/.test(version??"")||!app||!key||!e.META_SYSTEM_USER_ID)process.exit(2);
 const me=await graph("NEW_TOKEN_IDENTITY","me?fields=id");
 if(!me.ok)process.exit(3);
 const same=me.p.id===e.META_SYSTEM_USER_ID;
 safe("SYSTEM_USER_MATCH",{verified:same});
 if(!same){
  const secret=e.META_APP_SECRET||e.WHATSAPP_APP_SECRET;
  if(secret){
   const u=new URL("https://graph.facebook.com/"+version+"/debug_token");
   u.searchParams.set("input_token",token);
   const r=await fetch(u,{headers:{Authorization:"Bearer "+app+"|"+secret},signal:timeout()});
   const x=await r.json().catch(()=>null);const d=x?.data;
   safe("NEW_TOKEN_DEBUG",{http:r.status,valid:d?.is_valid===true,appMatches:String(d?.app_id??"")===String(app),type:["USER","SYSTEM_USER","PAGE","APP","BUSINESS_INTEGRATION_SYSTEM_USER"].includes(d?.type)?d.type:"OTHER_OR_UNAVAILABLE",hasMessaging:d?.scopes?.includes("whatsapp_business_messaging")===true,hasManagement:d?.scopes?.includes("whatsapp_business_management")===true,expiry:d?.expires_at===0?"NO_EXPIRY":Number.isFinite(d?.expires_at)?"DATED":"UNKNOWN"});
     const allowed=Boolean(r.ok&&d?.is_valid===true&&String(d.app_id)===String(app)&&d.type==="SYSTEM_USER"&&d.scopes?.includes("whatsapp_business_messaging")&&d.scopes?.includes("whatsapp_business_management"));
   if(!allowed)process.exit(3);
   safe("NEW_SYSTEM_USER_CERTIFIED",{verified:true});
  }else{safe("NEW_TOKEN_DEBUG",{available:false});process.exit(3)}
 }
 const rows=await db("stores",{select:"id",slug:"eq.jack-cones",status:"eq.active"});
 if(rows.length!==1)process.exit(4);
 const cfg=await db("store_conversation_settings",{select:"whatsapp_phone_number_id,whatsapp_business_account_id,access_token_secret_ref,connection_mode",store_id:"eq."+rows[0].id});
 if(cfg.length!==1||cfg[0].access_token_secret_ref!=="META_SYSTEM_USER_ACCESS_TOKEN"||cfg[0].connection_mode!=="coexistence")process.exit(4);
 const phone=cfg[0].whatsapp_phone_number_id,waba=cfg[0].whatsapp_business_account_id;
 if(!/^\d{3,40}$/.test(phone)||!/^\d{3,40}$/.test(waba))process.exit(4);
 const p=await graph("PHONE_INSPECTION",phone+"?fields=id,quality_rating");
 const w=await graph("WABA_MEMBERSHIP",waba+"/phone_numbers?fields=id&limit=200");
 const assetsOk=!!(p.ok&&p.p.id===phone&&w.ok&&w.p.data?.some(x=>x.id===phone));
 safe("NEW_TOKEN_ASSET_ACCESS",{verified:assetsOk});
 if(!assetsOk)process.exit(5);
 const owns=p=>Array.isArray(p?.data)&&p.data.some(x=>String(x.whatsapp_business_api_data?.id??x.id??"")===app);
 let a=await graph("SUBSCRIPTION_READ",waba+"/subscribed_apps");
 if(!a.ok)process.exit(6);
 if(!owns(a.p)){const sub=await graph("SUBSCRIPTION_REVALIDATE",waba+"/subscribed_apps","POST");if(!sub.ok)process.exit(7);a=await graph("SUBSCRIPTION_CONFIRM",waba+"/subscribed_apps")}
 if(!a.ok||!owns(a.p))process.exit(8);
 safe("META_CERTIFIED",{phone:true,waba:true,appSubscribed:true});
})().catch(()=>{console.error("VALIDATION_NETWORK_OR_RUNTIME_ERROR");process.exit(9)})
'
# Resolve the newly certified identity into a shell variable without printing it.
new_system_id=$(printf '%s' "$replacement" | docker exec -i "$active" node -e 'const e=process.env;const token=require("node:fs").readFileSync(0,"utf8").trim();fetch("https://graph.facebook.com/"+e.WHATSAPP_GRAPH_API_VERSION+"/me?fields=id",{headers:{Authorization:"Bearer "+token},signal:AbortSignal.timeout(10000)}).then(async r=>{const p=await r.json();if(!r.ok||!/^\d{3,40}$/.test(p.id))process.exit(1);process.stdout.write(p.id)}).catch(()=>process.exit(1))')
[[ "$new_system_id" =~ ^[0-9]{3,40}$ ]] || { echo "INVALID_SYSTEM_USER_ID"; exit 3; }
# Recreate the exact running image and retain the original for rollback.
candidate="pedeaqui-token-candidate-$(date +%s)"
previous="pedeaqui-previous-$(date +%s)"
newenv=$(mktemp /opt/pedeaqui/production.env.rotate.XXXXXX)
backup=$(mktemp /opt/pedeaqui/production.env.rollback.XXXXXX)
nginxbackup=$(mktemp /etc/nginx/sites-available/pedeaqui-token-rollback.XXXXXX)
renamed=0
changed=0
envchanged=0
timer_was_active=0
systemctl is-active --quiet pedeaqui-notifications.timer && timer_was_active=1
rollback(){
  result=$?
  trap - ERR
  set +e
  if (( changed )); then cp -p "$nginxbackup" "$config"; nginx -t && systemctl reload nginx; fi
  if (( renamed == 2 )); then docker stop "$active" >/dev/null; docker rename "$active" "$candidate"; fi
  if (( renamed >= 1 )); then docker rename "$previous" "$active"; docker start "$active" >/dev/null; fi
  if (( envchanged )); then cp -p "$backup" "$envfile"; chmod 600 "$envfile"; fi
  docker rm -f "$candidate" >/dev/null 2>&1
  rm -f "$newenv"
  if (( timer_was_active )); then systemctl start pedeaqui-notifications.timer; fi
  echo "ROTATION_FAILED_ROLLBACK_ATTEMPTED"
  exit "$result"
}
trap rollback ERR
cp -p "$envfile" "$backup"
chmod 600 "$backup"
cp -p "$config" "$nginxbackup"
printf '%s' "$replacement" | python3 -c 'import pathlib,sys,re
src=pathlib.Path(sys.argv[1]); dst=pathlib.Path(sys.argv[2]); token=sys.stdin.read()
text=src.read_text(); pattern=r"(?m)^META_SYSTEM_USER_ACCESS_TOKEN=.*$"; idpattern=r"(?m)^META_SYSTEM_USER_ID=.*$"
if len(re.findall(pattern,text))!=1 or len(re.findall(idpattern,text))!=1: raise SystemExit("EXPECTED_SINGLE_TOKEN_AND_ID_LINES")
text=re.sub(pattern,lambda _: "META_SYSTEM_USER_ACCESS_TOKEN="+token,text)
dst.write_text(re.sub(idpattern,lambda _: "META_SYSTEM_USER_ID="+sys.argv[3],text))
' "$envfile" "$newenv" "$new_system_id"
unset replacement
chmod 600 "$newenv"
docker run -d --name "$candidate" --restart unless-stopped \
  -p "127.0.0.1:$target:3000" --memory 1536m --cpus 1.8 \
  --log-opt max-size=10m --log-opt max-file=3 --env-file "$newenv" "$image" >/dev/null
ready=0
for attempt in $(seq 1 30); do
  if curl -fsS --max-time 5 -o /dev/null "http://127.0.0.1:$target/login";then ready=1;break;fi
  sleep 2
done
test "$ready" = 1
for path in /api/health /login; do curl -fsS --max-time 30 -o /dev/null "http://127.0.0.1:$target$path"; done
docker exec "$candidate" node -e 'const e=process.env;fetch("https://graph.facebook.com/"+e.WHATSAPP_GRAPH_API_VERSION+"/me?fields=id",{headers:{Authorization:"Bearer "+e.META_SYSTEM_USER_ACCESS_TOKEN},signal:AbortSignal.timeout(10000)}).then(async r=>{const p=await r.json();if(!r.ok||p.id!==e.META_SYSTEM_USER_ID)process.exit(1);console.log("CANDIDATE_TOKEN_VERIFIED")}).catch(()=>process.exit(1))'
systemctl stop pedeaqui-notifications.timer
for attempt in $(seq 1 90); do
  state=$(systemctl show -p ActiveState --value pedeaqui-notifications.service)
  [[ "$state" != activating && "$state" != active ]] && break
  sleep 3
done
state=$(systemctl show -p ActiveState --value pedeaqui-notifications.service)
[[ "$state" != activating && "$state" != active ]]
envchanged=1
mv -f "$newenv" "$envfile"
chmod 600 "$envfile"
docker rename "$active" "$previous"
renamed=1
docker rename "$candidate" "$active"
renamed=2
changed=1
python3 - "$config" "$port" "$target" <<'PY'
from pathlib import Path
import sys
p=Path(sys.argv[1]); s=p.read_text()
old=f"proxy_pass http://127.0.0.1:{sys.argv[2]};"
if s.count(old)!=1: raise SystemExit("Unexpected nginx configuration")
p.write_text(s.replace(old,f"proxy_pass http://127.0.0.1:{sys.argv[3]};"))
PY
nginx -t
systemctl reload nginx
for domain in pedeaqui.pp.ua www.pedeaqui.pp.ua; do
  for path in /api/health /login; do curl -fsS --resolve "$domain:443:127.0.0.1" --max-time 30 -o /dev/null "https://$domain$path"; done
done
if (( timer_was_active )); then systemctl start pedeaqui-notifications.timer; fi
docker stop "$previous" >/dev/null
trap - ERR
echo "ROTATION_OK SAME_IMAGE=true META_CERTIFIED=true PUBLIC_HEALTH_OK=true"
echo "Rollback container retained and protected configuration backup created."
