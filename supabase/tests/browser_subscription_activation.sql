-- Disposable fixture: exercise the real confirmation RPC without a provider or a charge.
begin;

do $fixture$
declare
  v_actor uuid := gen_random_uuid();
  v_org uuid := gen_random_uuid();
  v_sub uuid := gen_random_uuid();
  v_invoice uuid := gen_random_uuid();
  v_charge uuid := gen_random_uuid();
  v_due timestamptz := date_trunc('day', now());
  v_provider_order text := 'fixture-order-' || v_charge;
  v_result jsonb;
begin
  insert into auth.users(id,email) values(v_actor,'subscription-activation@example.invalid');
  insert into public.platform_admins(user_id,role,active) values(v_actor,'super_admin',true);
  insert into public.organizations(id,name,created_by) values(v_org,'Subscription activation fixture',v_actor);
  insert into public.organization_subscriptions(
    id,organization_id,plan_id,status,billing_interval,trial_ends_at,next_due_at,idempotency_key
  )
  values(
    v_sub,v_org,(select id from public.plans where key='essential'),'trialing','month',
    v_due,v_due,'subscription-activation-fixture'
  );
  insert into public.subscription_invoices(
    id,organization_id,subscription_id,reference_month,base_amount_cents,due_at,reason,protocol,idempotency_key,created_by
  )
  values(
    v_invoice,v_org,v_sub,date_trunc('month',v_due)::date,5900,v_due,
    'Disposable subscription activation fixture','FIXTURE','subscription-invoice-fixture',v_actor
  );
  insert into public.subscription_pix_charges(
    id,organization_id,subscription_id,invoice_id,provider_order_id,external_reference,idempotency_key,amount_cents
  )
  values(
    v_charge,v_org,v_sub,v_invoice,v_provider_order,'subscription-pix-fixture','subscription-pix-fixture',5900
  );

  if has_function_privilege('authenticated',
    'public.subscription_pix_charge_confirm_internal(uuid,text,text,text,timestamptz,uuid)','execute') then
    raise exception 'browser role can confirm SaaS Pix';
  end if;

  begin
    perform public.subscription_pix_charge_confirm_internal(
      v_charge,'unrelated-fixture-order',null,'approved',now(),v_actor
    );
    raise exception 'unrelated provider order was accepted';
  exception when others then
    if sqlerrm <> 'subscription pix provider order mismatch' then raise; end if;
  end;

  v_result := public.subscription_pix_charge_confirm_internal(
    v_charge,v_provider_order,'fixture-payment','approved',now(),v_actor
  );
  if v_result->>'status' is distinct from 'paid' or v_result->>'idempotent' is distinct from 'false' then
    raise exception 'first confirmation did not mark the charge paid';
  end if;
  if not exists (
    select 1 from public.organization_subscriptions
    where id=v_sub and organization_id=v_org and status='active' and payment_status='paid'
      and next_due_at=v_due+interval '1 month'
  ) then raise exception 'trial did not activate with the correct next due date'; end if;
  if not exists (
    select 1 from public.subscription_invoices
    where id=v_invoice and organization_id=v_org and status='paid'
  ) then raise exception 'invoice did not become paid'; end if;
  if not exists (
    select 1 from public.subscription_history
    where subscription_id=v_sub and organization_id=v_org
      and from_status='trialing' and to_status='active' and event_type='payment_reactivated'
  ) then raise exception 'trial activation was not recorded in history'; end if;

  v_result := public.subscription_pix_charge_confirm_internal(
    v_charge,v_provider_order,'fixture-payment','approved',now(),v_actor
  );
  if v_result->>'idempotent' is distinct from 'true' then raise exception 'confirmation replay was not idempotent'; end if;
  if (select count(*) from public.subscription_payments where organization_id=v_org and invoice_id=v_invoice) <> 1 then
    raise exception 'confirmation created more than one payment';
  end if;
  if (select next_due_at from public.organization_subscriptions where id=v_sub) is distinct from v_due+interval '1 month' then
    raise exception 'confirmation replay changed the next due date';
  end if;
  raise notice 'SUBSCRIPTION_TRIAL_ACTIVATION_OK';
end;
$fixture$;

rollback;
