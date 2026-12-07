-- Retain cup movements in the server cache so the staff projection can signal
-- depletion without returning quantities, unit costs, or raw stock to staff.
alter function public.dexter_branch_read_staff_view(uuid, boolean) rename to dexter_branch_read_staff_view_v64;
create function public.dexter_branch_read_staff_view(p_branch uuid, p_bootstrap boolean)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with staff as (
    select public.dexter_branch_read_staff_view_v64(p_branch, p_bootstrap) as document
  ), cups as materialized (
    select id, updated_at, jsonb_build_object(
      'id', data->'id', 'eventId', data->'eventId', 'article', data->'article',
      'quantity', data->'quantity', 'at', data->'at', 'recordedAt', data->'recordedAt',
      'reason', data->'reason', 'referenceId', data->'referenceId'
    ) as movement
    from public.stock where branch_id=p_branch and data->>'article' like 'cup:%'
  )
  select jsonb_set(document, '{state,stock}',
    coalesce((select jsonb_agg(movement order by updated_at,id) from cups), '[]') ||
    coalesce((select jsonb_agg(row) from jsonb_array_elements(document #> '{state,stock}') as row
      where not exists (select 1 from cups where cups.id::text = row->>'id')), '[]'))
  from staff
$$;
revoke all on function public.dexter_branch_read_staff_view(uuid, boolean) from public, anon, authenticated;
grant execute on function public.dexter_branch_read_staff_view(uuid, boolean) to service_role;
