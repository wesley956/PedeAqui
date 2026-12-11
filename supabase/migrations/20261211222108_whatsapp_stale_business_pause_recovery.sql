-- A fresh customer greeting/menu request may reopen an expired Business App pause.
-- No timer, outbound replay, bulk state update, or assigned/explicit human takeover.
create or replace function public.conversation_recover_unanswered_bot_internal(
  p_conversation_id uuid,
  p_inbound_message_id uuid
) returns boolean
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_conversation public.conversations%rowtype;
  v_message public.messages%rowtype;
  v_last_transition public.conversation_state_history%rowtype;
  v_contact public.contacts%rowtype;
  v_settings public.store_conversation_settings%rowtype;
  v_input text;
  v_business_pause boolean := false;
  v_idle interval;
begin
  select * into v_conversation from public.conversations
    where id = p_conversation_id for update;
  if v_conversation.id is null or v_conversation.status <> 'waiting_agent'
    or v_conversation.assigned_user_id is not null
    or v_conversation.human_attention_requested_at is not null
    or v_conversation.human_attention_reason_code is not null then
    return false;
  end if;

  select * into v_message from public.messages
    where id = p_inbound_message_id
      and conversation_id = v_conversation.id
      and organization_id = v_conversation.organization_id
      and store_id = v_conversation.store_id
      and direction = 'inbound' and sender_type = 'contact';
  if v_message.id is null or v_message.content_type not in ('text','interactive')
    or v_message.created_at < pg_catalog.now() - interval '5 minutes'
    or coalesce(v_message.provider_timestamp, v_message.created_at) < pg_catalog.now() - interval '5 minutes' then
    return false;
  end if;
  v_input := pg_catalog.btrim(pg_catalog.regexp_replace(
    pg_catalog.translate(pg_catalog.lower(coalesce(v_message.body,'')),
      'áàâãäéèêëíìîïóòôõöúùûüç', 'aaaaaeeeeiiiiooooouuuuc'),
    '[^a-z0-9]+', ' ', 'g'));
  if pg_catalog.length(v_input) > 300 or not (
    v_input in ('oi','ola','menu','bom dia','boa tarde','boa noite')
    or (v_input ~ '(^| )(cardapio|menu)( |$)'
      and v_input !~ '(atendente|humano|cancel|reclam|errad|problema|atras|(^| )nao( |$))')
  ) then return false; end if;

  if exists (select 1 from public.messages newer
    where newer.conversation_id = v_conversation.id
      and newer.direction = 'inbound' and newer.created_at > v_message.created_at) then
    return false;
  end if;
  select * into v_last_transition from public.conversation_state_history
    where conversation_id = v_conversation.id
    order by created_at desc, id desc limit 1;
  if v_last_transition.id is null or v_last_transition.to_state <> 'waiting_agent'
    or v_message.created_at <= v_last_transition.created_at then return false; end if;

  select * into v_settings from public.store_conversation_settings
    where organization_id = v_conversation.organization_id
      and store_id = v_conversation.store_id;
  if v_settings.store_id is null or v_settings.whatsapp_enabled is not true
    or v_settings.default_bot_enabled is not true then return false; end if;

  if v_last_transition.source = 'system'
    and v_last_transition.reason = 'Inbound sem resposta automática; encaminhado para atendimento' then
    if v_last_transition.created_at > pg_catalog.now() - interval '10 minutes' then return false; end if;
  elsif v_last_transition.source = 'webhook' and (
    v_last_transition.reason = 'Resposta enviada pelo WhatsApp Business'
    or (v_last_transition.from_state is null and v_last_transition.reason is null
      and exists (select 1 from public.messages echo
        where echo.conversation_id = v_conversation.id
          and echo.direction = 'outbound' and echo.sender_type = 'system'
          and echo.metadata->>'source' = 'whatsapp_business_app'
          and echo.created_at <= v_last_transition.created_at))
  ) then
    -- Reuse the merchant's inactivity policy; opting out keeps manual ownership.
    if v_settings.conversation_auto_close_enabled is not true
      or coalesce(v_settings.human_auto_close_minutes,60) <= 0 then return false; end if;
    v_business_pause := true;
    v_idle := pg_catalog.make_interval(mins => greatest(10,coalesce(v_settings.human_auto_close_minutes,60)));
    if v_last_transition.created_at > v_message.created_at - v_idle then return false; end if;
  else
    -- Panel queueing, explicit handoffs and unknown origins remain with the team.
    return false;
  end if;

  if exists (select 1 from public.messages m
    where m.conversation_id = v_conversation.id and m.direction = 'outbound'
      and (m.delivery_status = 'pending'
        or ((m.sender_type = 'agent'
          or (m.sender_type = 'system' and m.metadata->>'source' = 'whatsapp_business_app'))
          and m.created_at >= case when v_business_pause
            then v_message.created_at - v_idle else v_last_transition.created_at end))) then
    return false;
  end if;
  if exists (select 1 from public.automation_sessions a
    where a.conversation_id = v_conversation.id and a.state = 'active'
      and (a.expires_at is null or a.expires_at > pg_catalog.now())
      and a.context->>'channel' = 'whatsapp_order') then return false; end if;

  select * into v_contact from public.contacts
    where id = v_conversation.contact_id
      and organization_id = v_conversation.organization_id and store_id = v_conversation.store_id;
  if v_contact.id is null then return false; end if;
  if exists (select 1 from public.orders o
    where o.store_id = v_conversation.store_id
      and o.organization_id = v_conversation.organization_id
      and o.order_status not in ('completed','rejected','canceled')
      and ((v_contact.customer_id is not null and o.customer_id = v_contact.customer_id)
        or (v_contact.phone_normalized is not null
          and pg_catalog.regexp_replace(o.customer_phone_snapshot,'[^0-9]','','g') = v_contact.phone_normalized))) then
    return false;
  end if;
  perform public.conversation_transition_internal(
    v_conversation.id, 'bot', null,
    case when v_business_pause then 'Novo contato do cliente após inatividade do WhatsApp Business'
      else 'Recuperação após falha de resposta automática; cliente iniciou novo contato' end,
    null, 'system'
  );
  return true;
end;
$function$;

revoke all on function public.conversation_recover_unanswered_bot_internal(uuid,uuid)
  from public, anon, authenticated;
grant execute on function public.conversation_recover_unanswered_bot_internal(uuid,uuid) to service_role;
