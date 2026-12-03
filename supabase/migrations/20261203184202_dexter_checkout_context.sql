-- The old counter RPC and all browser contracts stay callable during rollback.
-- Use one MVCC snapshot for the revision, the sale and the v4 side effects.
create function public.dexter_branch_read_checkout(p_branch uuid, p_scope jsonb)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  result jsonb := public.dexter_branch_read_counter(p_branch, p_scope);
  settings jsonb := result #> '{state,settings,0}';
  target jsonb;
  extra jsonb;
begin
  select value into target from jsonb_array_elements(result #> '{state,orders}')
    where value->>'id' = p_scope->>'orderId';
  -- Reconciliation, replacements, scheduled catalogue activation and weekly
  -- historical reports run the original reducer with its complete inputs.
  if settings->'v4Enabled' is distinct from 'true'::jsonb
    or target->>'status' is distinct from 'open'
    or target ?| array['paymentCredit','replacesId','carriedCouponFromId','paymentTransferFromId','inventoryTransferred']
    or coalesce(nullif(settings #> '{v5,scheduledCatalog}','null'::jsonb),'[]'::jsonb) <> '[]'::jsonb
    or coalesce(settings #> '{v5,unexplainedThresholds}','{}'::jsonb) <> '{}'::jsonb
  then return result; end if;

  -- Keep ordering identical to read_state, including equal costing timestamps.
  -- finishV4 can resolve prior notices while applying an unrelated sale.
  with notices as (
    select id, data, updated_at from public.notifications
    where branch_id = p_branch and data->>'referenceId' is not null and data->>'resolved' is null
  ), dispatch as (
    select value from jsonb_array_elements(case when exists(select from notices)
      then public.dexter_branch_security(p_branch,'notification_status','{}') else '[]'::jsonb end)
  ), counts as (
    select id,data,updated_at from public.counts where branch_id = p_branch
      and (data->'global' = 'true'::jsonb or id::text = settings #>> '{rehearsalBaseline,countId}')
  )
  select jsonb_build_object(
    'shipments', coalesce((select jsonb_agg(data order by updated_at,id) from public.shipments where branch_id = p_branch),'[]'),
    'bags', coalesce((select jsonb_agg(data order by updated_at,id) from public.bags where branch_id = p_branch),'[]'),
    'counts', coalesce((select jsonb_agg(data order by updated_at,id) from counts),'[]'),
    'stock', coalesce((select jsonb_agg(data order by updated_at,id) from public.stock where branch_id = p_branch
      and settings #>> '{v5,activatedAt}' is not null and data->>'article' like 'liquid:%'),'[]'),
    'notifications', coalesce((select jsonb_agg(n.data || coalesce(d.value,'{}') order by n.updated_at,n.id)
      from notices n left join dispatch d on d.value->>'id'=n.id::text),'[]'),
    'requests', coalesce((select jsonb_agg(data order by updated_at,id) from public.requests where branch_id = p_branch and (
      id::text = p_scope->>'commandId' or data->>'referenceId' = p_scope->>'orderId'
      or data ? 'liquidAlert' or data->>'referenceId' in (select id::text from counts)
      or id::text in (select data->>'referenceId' from notices))),'[]'),
    'shifts', coalesce((select jsonb_agg(data order by updated_at,id) from public.shifts where branch_id = p_branch and (
      id::text in (select value->>'id' from jsonb_array_elements(result #> '{state,shifts}'))
      or id::text in (select data->>'referenceId' from notices))),'[]'),
    'transfers', coalesce((select jsonb_agg(data order by updated_at,id) from public.transfers where branch_id = p_branch and (
      id::text in (select value->>'id' from jsonb_array_elements(result #> '{state,transfers}'))
      or id::text in (select data->>'referenceId' from notices))),'[]')
  ) into extra;
  return jsonb_set(result,'{state}',(result->'state') || extra) || '{"checkoutContext":true}'::jsonb;
end $$;
revoke all on function public.dexter_branch_read_checkout(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.dexter_branch_read_checkout(uuid,jsonb) to service_role;
