// Read-only backup; stdout is redirected to a root-only file on the VPS.
const tables=['organizations','stores','store_hours','store_menu_settings','store_operational_settings','store_payment_methods','store_custom_payment_methods','store_print_preferences','store_conversation_settings','store_delivery_settings','store_growth_settings','store_modules','organization_branding','organization_domains','categories','products','modifier_groups','modifiers','product_modifier_groups','product_production_stations','production_stations','printers','station_printers','delivery_neighborhoods','order_payment_provider_configs','store_complement_categories','store_complement_category_rules'];
const url=process.env.NEXT_PUBLIC_SUPABASE_URL,key=process.env.SUPABASE_SERVICE_ROLE_KEY;
if(!url||!key)throw Error('Missing production database credentials');
const snapshot={};
for(const table of tables){
 const rows=[];
 for(let offset=0;;offset+=500){
  const r=await fetch(`${url}/rest/v1/${table}?select=*&offset=${offset}&limit=500`,{headers:{apikey:key,Authorization:`Bearer ${key}`}});
  if(!r.ok)throw Error(`Backup failed for ${table}: HTTP ${r.status}`);
  const page=await r.json();rows.push(...page);if(page.length<500)break;
 }
 snapshot[table]=rows;
}
process.stdout.write(JSON.stringify(snapshot));
