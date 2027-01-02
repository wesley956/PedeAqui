-- An existing schedule takes precedence over the legacy discount even when its
-- window is closed. Return only public product IDs, with no schedule details.
create or replace function public.get_public_superseded_promotion_product_ids(p_store_id uuid)
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(array_agg(p.id), '{}'::uuid[])
  from public.products p
  join public.stores s
    on s.id = p.store_id and s.organization_id = p.organization_id
  left join public.store_menu_settings ms on ms.store_id = s.id
  where s.id = p_store_id
    and s.status in ('active', 'temporarily_closed')
    and coalesce(ms.active, true)
    and p.active = true
    and p.deleted_at is null
    and p.promotional_price_cents is not null
    and (
      p.category_id is null
      or exists (
        select 1 from public.categories c
        where c.id = p.category_id
          and c.store_id = p.store_id
          and c.organization_id = p.organization_id
          and c.active = true
          and c.deleted_at is null
      )
    )
    and exists (
      select 1 from public.product_promotions pp
      where pp.product_id = p.id
        and pp.store_id = p.store_id
        and pp.organization_id = p.organization_id
    );
$$;

revoke all on function public.get_public_superseded_promotion_product_ids(uuid) from public;
grant execute on function public.get_public_superseded_promotion_product_ids(uuid) to anon, authenticated, service_role;
