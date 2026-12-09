-- Actual JackCone catalog and production RPCs; all changes are rolled back.
-- The inner exception rolls back orders, payments, stock, sequence updates and print jobs
-- before the success notice. External delivery and print workers cannot observe them.
begin;
set local lock_timeout='5s';
set local statement_timeout='20s';
do $qa$
declare
 s public.stores%rowtype;
 p public.products%rowtype;
 g uuid;
 f uuid;
 m uuid;
 b uuid;
 e uuid:=gen_random_uuid();
 r jsonb;
 items jsonb;
 key text;
 mode integer;
 q integer;
 checks integer:=0;
begin
 select * into strict s from public.stores where slug='jack-cones';
 select * into strict p from public.products where store_id=s.id and name='Combo 1' and active and deleted_at is null;
 select mg.id into strict g from public.modifier_groups mg join public.product_modifier_groups pmg on pmg.modifier_group_id=mg.id where pmg.product_id=p.id and mg.selection_mode='quantity_per_option' and mg.active;
 select id into strict f from public.modifiers where modifier_group_id=g and name='Frango Catupiry' and active and deleted_at is null;
 select id into strict m from public.modifiers where modifier_group_id=g and name='Especial do Mês Peperoni' and active and deleted_at is null;
 select mo.id into strict b from public.modifiers mo join public.modifier_groups mg on mg.id=mo.modifier_group_id join public.product_modifier_groups pmg on pmg.modifier_group_id=mg.id where pmg.product_id=p.id and mg.name='Escolha a bebida' and mo.name='Guaraná lata' and mo.active and mo.deleted_at is null;
 begin
  perform public.pdv_event_manage_internal(s.organization_id,s.id,e,'create',jsonb_build_object('name','QA PR1370 TRANSACAO REVERTIDA','starts_at',now()-interval '1 minute','ends_at',now()+interval '1 hour','close_store',false,'items',jsonb_build_array(jsonb_build_object('product_id',p.id,'quantity',10))),'qa1370-create-'||e,null);
  perform public.pdv_event_manage_internal(s.organization_id,s.id,e,'activate','{}','qa1370-activate-'||e,null);
  for mode in 0..3 loop
   q:=case when mode<2 then 1 else 2 end;
   key:='qa1370-'||gen_random_uuid();
   items:=jsonb_build_array(jsonb_build_object('product_id',p.id,'quantity',q,'modifier_ids',jsonb_build_array(f,case when mode%2=0 then f else m end,b)));
   if mode<2 then
    r:=public.pdv_create_order_growth_internal(s.id,items,jsonb_build_array(jsonb_build_object('method','pix','amount_cents',4750*q)),null,'{}',key,null);
   else
    r:=public.pdv_event_sale_internal(s.organization_id,s.id,e,items,jsonb_build_array(jsonb_build_object('method','pix','amount_cents',4750*q)),null,'{}',key,null);
   end if;
   if (r->>'total_cents')::integer<>4750*q then raise exception 'QA price mismatch'; end if;
   if (select count(*) from public.payments where order_id=(r->>'order_id')::uuid)<>1 then raise exception 'QA payment mismatch'; end if;
   if (select sum(oim.quantity) from public.order_item_modifiers oim join public.order_items oi on oi.id=oim.order_item_id where oi.order_id=(r->>'order_id')::uuid and oim.modifier_group_id=g)<>2 then raise exception 'QA flavor snapshot mismatch'; end if;
   if not exists(select 1 from jsonb_array_elements(private.print_order_items_payload((r->>'order_id')::uuid,null,false)->0->'modifiers') x where x->>'name'='Frango Catupiry' and (x->>'quantity')::integer=case when mode%2=0 then 2 else 1 end) then raise exception 'QA print payload mismatch'; end if;
   if not exists(select 1 from public.print_jobs where order_id=(r->>'order_id')::uuid) then raise exception 'QA automatic print queue missing'; end if;
   checks:=checks+1;
  end loop;
  raise exception using errcode='ZX001',message='ROLLBACK_QA1370';
 exception when sqlstate 'ZX001' then null;
 end;
 if checks<>4 then raise exception 'QA scenarios incomplete'; end if;
 if exists(select 1 from public.pdv_events where id=e) then raise exception 'QA rollback failed'; end if;
 raise notice 'PR1370: four production RPC scenarios passed; all writes rolled back';
end;
$qa$;
rollback;
