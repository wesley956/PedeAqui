create or replace function private.apply_gas_container_order_transition()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  item record;
  dispatched boolean;
  movement text;
  full_change integer;
  empty_change integer;
  route_change integer;
begin
  if old.fulfillment_status is not distinct from new.fulfillment_status then
    return new;
  end if;

  for item in
    select oi.id as order_item_id, oi.quantity, g.container_type_id, g.sale_mode
    from public.order_items oi
    join public.order_item_gas_options g on g.order_item_id = oi.id
    where oi.organization_id = new.organization_id
      and oi.store_id = new.store_id
      and oi.order_id = new.id
      and g.container_type_id is not null
  loop
    select exists (
      select 1 from public.gas_container_movements previous
      where previous.organization_id = new.organization_id
        and previous.store_id = new.store_id
        and previous.order_id = new.id
        and previous.order_item_id = item.order_item_id
        and previous.movement_kind = 'dispatch'
    ) into dispatched;

    -- Manual delivery starts at out_for_delivery. For deliveries already in
    -- route when this migration runs, record any missing dispatch on completion.
    if not dispatched and new.fulfillment_type = 'delivery'
      and new.fulfillment_status in ('picked_up', 'out_for_delivery', 'delivered') then
      insert into public.gas_container_movements (
        organization_id, store_id, container_type_id, order_id, order_item_id,
        movement_kind, full_delta, empty_delta, in_route_delta, idempotency_key, metadata
      ) values (
        new.organization_id, new.store_id, item.container_type_id, new.id, item.order_item_id,
        'dispatch', -item.quantity, 0, item.quantity,
        new.id::text || ':' || item.order_item_id::text || ':dispatch',
        jsonb_build_object('from', old.fulfillment_status, 'to', new.fulfillment_status, 'sale_mode', item.sale_mode)
      )
      on conflict (store_id, idempotency_key) do nothing;
    end if;

    movement := null;
    full_change := 0;
    empty_change := 0;
    route_change := 0;

    if new.fulfillment_status = 'delivered' then
      movement := case when item.sale_mode = 'exchange' then 'delivery_exchange' else 'delivery_with_container' end;
      route_change := -item.quantity;
      empty_change := case when item.sale_mode = 'exchange' then item.quantity else 0 end;
    elsif new.fulfillment_status = 'picked_up_by_customer' then
      movement := case when item.sale_mode = 'exchange' then 'pickup_exchange' else 'pickup_with_container' end;
      full_change := -item.quantity;
      empty_change := case when item.sale_mode = 'exchange' then item.quantity else 0 end;
    elsif new.fulfillment_status = 'canceled' and dispatched
      and old.fulfillment_status in ('picked_up', 'out_for_delivery') then
      movement := 'route_return';
      full_change := item.quantity;
      route_change := -item.quantity;
    end if;

    if movement is not null then
      insert into public.gas_container_movements (
        organization_id, store_id, container_type_id, order_id, order_item_id,
        movement_kind, full_delta, empty_delta, in_route_delta, idempotency_key, metadata
      ) values (
        new.organization_id, new.store_id, item.container_type_id, new.id, item.order_item_id,
        movement, full_change, empty_change, route_change,
        new.id::text || ':' || item.order_item_id::text || ':' || old.fulfillment_status || '->' || new.fulfillment_status,
        jsonb_build_object('from', old.fulfillment_status, 'to', new.fulfillment_status, 'sale_mode', item.sale_mode)
      )
      on conflict (store_id, idempotency_key) do nothing;
    end if;
  end loop;

  return new;
end;
$$;

revoke all on function private.apply_gas_container_order_transition() from public, anon, authenticated;
