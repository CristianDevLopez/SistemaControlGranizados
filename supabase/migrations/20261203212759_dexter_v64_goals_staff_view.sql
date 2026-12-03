-- Inputs to employeeView only. Authorization and final projection stay in the gateway.
create or replace function public.dexter_branch_read_staff_view(p_branch uuid, p_bootstrap boolean)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  kind text;
  value jsonb;
  result jsonb := '{}';
  rev bigint;
begin
  select revision into rev from private.branch_runtime where branch_id = p_branch;
  foreach kind in array array['settings','flavors','sizes','orders','payments','shifts','counts',
    'shipments','receipts','expenses','locations','transfers','promotions','requests','goals','packages','bags','attachments']
  loop
    execute format('select coalesce(jsonb_agg(data order by updated_at,id),''[]''::jsonb)
      from public.%I where branch_id=$1',kind) into value using p_branch;
    result := jsonb_set(result,array[kind],value);
  end loop;
  -- Opening reversals can depend on historical approvals. During bootstrap the
  -- JS also needs the latest business event on each device with a resolution.
  -- UTC milliseconds sort chronologically. Preserve all clocks on devices with
  -- older timestamp formats so Date.parse and its original tie order still apply.
  with clocks as materialized (
    select distinct coalesce(data->>'deviceId','') as device from public.audit
    where p_bootstrap and branch_id = p_branch and data->>'action' = 'resolve_count'
  ), events as materialized (
    select id,updated_at,coalesce(data->>'deviceId','') as device,data->>'at' as stamp from public.audit
    where branch_id = p_branch and coalesce(data->>'deviceId','') in (select device from clocks)
      and data->'eventId' is distinct from data->'id'
  ), legacy_devices as materialized (
    select distinct device from events where stamp is null
      or stamp !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
      or not pg_input_is_valid(stamp,'timestamp with time zone')
  ), latest_utc as (
    select distinct on (device) id from events where device not in (select device from legacy_devices)
    order by device,stamp collate "C" desc,updated_at,id
  ), required_clocks as (
    select id from latest_utc union all select id from events where device in (select device from legacy_devices)
  )
  select coalesce(jsonb_agg(case when a.data ? 'inventoryAdjustment' or a.data->>'action' = 'resolve_count'
    then a.data else jsonb_strip_nulls(jsonb_build_object('id',a.data->'id','eventId',a.data->'eventId',
      'deviceId',a.data->'deviceId','at',a.data->'at')) end order by a.updated_at,a.id),'[]') into value
  from public.audit a where a.branch_id = p_branch and (a.data ? 'inventoryAdjustment'
    or a.data->>'action' = 'resolve_count' or a.id in (select id from required_clocks));
  result := jsonb_set(result,'{audit}',value);
  if p_bootstrap then
    foreach kind in array array['stock','deliveries'] loop
      execute format('select coalesce(jsonb_agg(jsonb_build_object(''id'',id,''eventId'',data->''eventId'')
        order by updated_at,id),''[]''::jsonb) from public.%I where branch_id=$1 and data->>''eventId'' in
        (select data->>''eventId'' from public.audit where branch_id=$1 and data->>''action''=''resolve_count'')',
        kind) into value using p_branch;
      result := jsonb_set(result,array[kind],value);
    end loop;
  end if;
  return jsonb_build_object('revision',rev,'state',result);
end $$;
revoke all on function public.dexter_branch_read_staff_view(uuid,boolean) from public,anon,authenticated;
grant execute on function public.dexter_branch_read_staff_view(uuid,boolean) to service_role;
