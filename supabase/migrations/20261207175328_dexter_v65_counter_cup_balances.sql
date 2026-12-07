-- Send balances for loose cups, without sending stock movements to staff.
create index if not exists dexter_stock_loose_cups
  on public.stock(branch_id, (data->>'article')) where data->>'article' like 'cup:%';

create function private.dexter_staff_cup_balances(p_branch uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with baseline as (
    select c.data, (s.data#>>'{rehearsalBaseline,at}')::timestamptz as cutoff
    from public.settings s
    join public.counts c on c.branch_id = s.branch_id
      and c.id::text = s.data#>>'{rehearsalBaseline,countId}'
    where s.branch_id = p_branch
    order by s.updated_at desc, s.id
    limit 1
  ), components as (
    select article, value::numeric as quantity
    from baseline b cross join lateral jsonb_each_text(b.data->'items') as items(article, value)
    where article like 'cup:%'
    union all
    select m.data->>'article', (m.data->>'quantity')::numeric
    from public.stock m
    where m.branch_id = p_branch and m.data->>'article' like 'cup:%'
      and not exists (
        select 1 from baseline b
        where (b.data->'items') ? (m.data->>'article')
          and not (
            m.data->>'reason' = 'expense_purchase'
            and coalesce(m.data->>'recordedAt', m.data->>'at')::timestamptz
              >= coalesce(b.data->>'receivedAt', b.data->>'at')::timestamptz
            and not coalesce((b.data->'stockEventIds') ? (m.data->>'eventId'), false)
          )
          and (
            case when b.data->>'global' = 'true' and jsonb_typeof(b.data->'stockEventIds') = 'array'
              then (m.data->>'at')::timestamptz < b.cutoff
                or ((m.data->>'at')::timestamptz = b.cutoff and (b.data->'stockEventIds') ? (m.data->>'eventId'))
              else (m.data->>'at')::timestamptz <= b.cutoff
            end
            or (
              m.data->>'reason' = 'audit_adjustment'
              and m.data->>'referenceId' in (b.data->>'id', b.data->>'revisesId')
            )
          )
      )
  ), totals as (
    select article, sum(quantity) as quantity from components group by article
  )
  select coalesce(jsonb_object_agg(article, quantity), '{}'::jsonb) from totals
$$;
revoke all on function private.dexter_staff_cup_balances(uuid) from public, anon, authenticated;
grant execute on function private.dexter_staff_cup_balances(uuid) to service_role;

alter function public.dexter_branch_read_staff_view(uuid, boolean) set schema private;
create function public.dexter_branch_read_staff_view(p_branch uuid, p_bootstrap boolean)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_set(
    private.dexter_branch_read_staff_view(p_branch, p_bootstrap),
    '{state,cupBalances}',
    private.dexter_staff_cup_balances(p_branch)
  )
$$;
revoke all on function public.dexter_branch_read_staff_view(uuid, boolean) from public, anon, authenticated;
grant execute on function public.dexter_branch_read_staff_view(uuid, boolean) to service_role;

create function public.dexter_branch_read_staff_delta(p_branch uuid, p_since bigint)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select d.result || case
    when jsonb_array_length(d.result#>'{changes,stock}') > 0
      or jsonb_array_length(d.result#>'{changes,counts}') > 0
      or jsonb_array_length(d.result#>'{changes,settings}') > 0
      or exists (
        select 1 from jsonb_array_elements(d.result->'deleted') as row_data
        where row_data->>'collection' in ('stock', 'counts', 'settings')
      )
    then jsonb_build_object('cupBalances', private.dexter_staff_cup_balances(p_branch))
    else '{}'::jsonb end
  from (select public.dexter_branch_read_delta(p_branch, p_since) as result) d
$$;
revoke all on function public.dexter_branch_read_staff_delta(uuid, bigint) from public, anon, authenticated;
grant execute on function public.dexter_branch_read_staff_delta(uuid, bigint) to service_role;
