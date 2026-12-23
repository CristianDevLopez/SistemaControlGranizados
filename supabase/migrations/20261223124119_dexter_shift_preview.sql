-- Solo para las vistas previas del turno actual. No usar este subconjunto para confirmar
-- operaciones, reconstruir un cierre histórico ni alimentar la caché de estado del local.
create function public.dexter_branch_shift_preview(p_branch uuid, p_shift uuid, p_closing boolean)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with recursive
  target as (
    select data from public.shifts where branch_id = p_branch and id = p_shift
  ), config as (
    select data, updated_at, id from public.settings where branch_id = p_branch
  ), tickets(id) as (
    -- salePayments sigue créditos y pagos trasladados, incluso entre turnos. UNION corta ciclos.
    select id from public.orders where p_closing and branch_id = p_branch and data->>'shiftId' = p_shift::text
    union
    select prior.id from tickets t
      join public.orders o on o.branch_id = p_branch and o.id = t.id
      join public.orders prior on prior.branch_id = p_branch and prior.id::text =
        coalesce(o.data->>'paymentTransferFromId', o.data->>'replacesId')
  ), payments as (
    select id, updated_at, data from public.payments where p_closing and branch_id = p_branch
      and (data->>'shiftId' = p_shift::text or data->>'orderId' in (select id::text from tickets))
  )
  select jsonb_build_object(
    'settings', coalesce((select jsonb_agg(data order by updated_at,id) from config),'[]'),
    'shifts', coalesce((select jsonb_agg(data) from target),'[]'),
    'flavors', coalesce((select jsonb_agg(data order by updated_at,id) from public.flavors where branch_id = p_branch),'[]'),
    'sizes', coalesce((select jsonb_agg(data order by updated_at,id) from public.sizes where branch_id = p_branch),'[]'),
    -- stockBalances aplica la referencia, las correcciones retroactivas y la hora del corte.
    'stock', coalesce((select jsonb_agg(data order by updated_at,id) from public.stock where branch_id = p_branch),'[]'),
    'counts', coalesce((select jsonb_agg(data order by updated_at,id) from public.counts where branch_id = p_branch and (
      id::text in (select data #>> '{rehearsalBaseline,countId}' from config)
      or data->>'shiftId' = p_shift::text
      or id::text in (select data->>'openingCountId' from target)
      or id::text in (select data #>> '{blindClosing,countIds,0}' from target)
    )),'[]'),
    'orders', coalesce((select jsonb_agg(data order by updated_at,id) from public.orders
      where branch_id = p_branch and id in (select id from tickets)),'[]'),
    -- currentPayments también descuenta reversos registrados desde otro turno.
    'payments', coalesce((select jsonb_agg(data order by updated_at,id) from public.payments
      where p_closing and branch_id = p_branch and
      (id in (select id from payments) or data->>'reversesId' in (select id::text from payments))),'[]'),
    'locations', coalesce((select jsonb_agg(data order by updated_at,id) from public.locations where p_closing and branch_id = p_branch),'[]'),
    'expenses', coalesce((select jsonb_agg(data order by updated_at,id) from public.expenses
      where p_closing and branch_id = p_branch and data->>'shiftId' = p_shift::text),'[]'),
    'transfers', coalesce((select jsonb_agg(data order by updated_at,id) from public.transfers
      where p_closing and branch_id = p_branch and (
        data->>'shiftId' = p_shift::text or data->>'executionShiftId' = p_shift::text
        or data->>'from' = 'cash:' || p_shift::text or data->>'to' = 'cash:' || p_shift::text
      )),'[]'),
    'packages', coalesce((select jsonb_agg(data order by updated_at,id) from public.packages
      where p_closing and branch_id = p_branch and data->>'shiftId' = p_shift::text),'[]'),
    'bags', coalesce((select jsonb_agg(data order by updated_at,id) from public.bags
      where p_closing and branch_id = p_branch and data->>'shiftId' = p_shift::text),'[]')
  )
$$;
revoke all on function public.dexter_branch_shift_preview(uuid,uuid,boolean) from public,anon,authenticated;
grant execute on function public.dexter_branch_shift_preview(uuid,uuid,boolean) to service_role;
