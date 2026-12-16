-- Preserve the request projection while forcing an indexed lookup per queued
-- conversation. OFFSET 0 keeps PostgreSQL from flattening the lateral lookup
-- into a regex scan across every message belonging to the store.
create or replace function public.conversation_customer_attention_candidates_internal(
  p_organization_id uuid,
  p_store_id uuid
) returns jsonb
language sql
stable
security invoker
set search_path = ''
as $function$
  select coalesce(pg_catalog.jsonb_agg(
    pg_catalog.jsonb_build_object('id', c.id, 'request_body', pending.request_body)
    order by pending.requested_at, pending.message_id
  ), '[]'::jsonb)
  from public.conversations c
  join lateral (
    select m.id message_id, m.created_at requested_at, m.body request_body
    from public.messages m
    where m.organization_id = c.organization_id
      and m.store_id = c.store_id and m.conversation_id = c.id
      and m.direction = 'inbound' and m.sender_type = 'contact'
      and m.content_type in ('text','interactive')
      and (m.body ilike any (array['%atend%','%human%','%pessoa%','%alguém%','%alguem%','%restaurante%','%equipe%','%responsável%','%responsavel%'])
        or (m.body ~ '^[[:space:]]*3[[:space:]]*$'
          and c.human_attention_reason_code = 'explicit_handoff'
          and c.human_attention_requested_at is not null
          and m.id = (select original.id from public.messages original
            where original.conversation_id = c.id and original.organization_id = c.organization_id
              and original.store_id = c.store_id and original.direction = 'inbound'
              and original.sender_type = 'contact'
              and original.created_at <= c.human_attention_requested_at
            order by original.created_at desc, original.id desc limit 1)))
      and not exists (
        select 1 from public.messages reply
        where reply.organization_id = c.organization_id and reply.store_id = c.store_id
          and reply.conversation_id = c.id and reply.direction = 'outbound'
          and reply.created_at >= m.created_at
          and reply.delivery_status in ('sent','delivered','read')
          and (reply.sender_type = 'agent' or (reply.sender_type = 'system'
            and reply.metadata->>'source' = 'whatsapp_business_app'))
      )
    offset 0
  ) pending on true
  where c.organization_id = p_organization_id and c.store_id = p_store_id
    and c.status = 'waiting_agent' and c.assigned_user_id is null;
$function$;

revoke all on function public.conversation_customer_attention_candidates_internal(uuid,uuid)
  from public, anon, authenticated;
grant execute on function public.conversation_customer_attention_candidates_internal(uuid,uuid) to service_role;
