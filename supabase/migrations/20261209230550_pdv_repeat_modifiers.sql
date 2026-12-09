-- Preserve the deployed function, changing only the duplicate guard and modifier snapshot insert.
-- Fail closed if the expected canonical implementation has changed.
do $migration$
declare
  v_definition text;
  v_before text;
  v_after text;
begin
  select pg_get_functiondef('public.pdv_create_order_growth_internal(uuid,jsonb,jsonb,jsonb,jsonb,text,uuid)'::regprocedure) into v_definition;
  v_before := '    if v_requested_modifiers<>v_distinct_modifiers then raise exception ''duplicate modifier''; end if;';
  if length(v_definition)-length(replace(v_definition,v_before,'')) <> length(v_before) then
    raise exception 'Unexpected PDV duplicate guard; review migration';
  end if;
  v_definition := replace(v_definition,v_before,'');
  v_before := $old$    insert into public.order_item_modifiers(organization_id,store_id,order_item_id,modifier_group_id,modifier_id,group_name_snapshot,modifier_name_snapshot,unit_price_cents)
    select v_store.organization_id,v_store.id,v_order_item_id,(m->>'modifier_group_id')::uuid,(m->>'modifier_id')::uuid,m->>'group_name',m->>'modifier_name',(m->>'unit_price_cents')::integer
    from jsonb_array_elements(v_snapshot->'modifiers') m;$old$;
  v_after := $new$    insert into public.order_item_modifiers(organization_id,store_id,order_item_id,modifier_group_id,modifier_id,group_name_snapshot,modifier_name_snapshot,unit_price_cents,quantity)
    select v_store.organization_id,v_store.id,v_order_item_id,(m->>'modifier_group_id')::uuid,(m->>'modifier_id')::uuid,m->>'group_name',m->>'modifier_name',(m->>'unit_price_cents')::integer,count(*)::integer
    from jsonb_array_elements(v_snapshot->'modifiers') m
    group by m;$new$;
  if length(v_definition)-length(replace(v_definition,v_before,'')) <> length(v_before) then
    raise exception 'Unexpected PDV modifier insert; review migration';
  end if;
  v_definition := replace(v_definition,v_before,v_after);
  v_before := '      if v_group_selected<v_group.min_selection or v_group_selected>v_group.max_selection then';
  v_after := $guard$      if coalesce(v_group.selection_mode,'distinct_choices') <> 'quantity_per_option' and exists (
        select 1 from jsonb_array_elements_text(v_modifier_ids) x
        join public.modifiers m on m.id=x.value::uuid
        where m.modifier_group_id=v_group.id and m.organization_id=v_store.organization_id and m.store_id=v_store.id
        group by m.id having count(*)>1
      ) then raise exception 'duplicate modifier'; end if;
      if v_group_selected<v_group.min_selection or v_group_selected>v_group.max_selection then$guard$;
  if length(v_definition)-length(replace(v_definition,v_before,'')) <> length(v_before) then
    raise exception 'Unexpected PDV group guard; review migration';
  end if;
  execute replace(v_definition,v_before,v_after);
end;
$migration$;
