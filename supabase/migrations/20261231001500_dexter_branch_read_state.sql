-- La versión anterior copiaba el historial acumulado al añadir cada colección con jsonb_set.
-- Construir el objeto una sola vez conserva la revisión y el orden de las 25 colecciones.
create or replace function public.dexter_branch_read_state(p_branch uuid)
returns jsonb
language sql stable security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'revision', (select revision from private.branch_runtime where branch_id = p_branch),
    'state', jsonb_build_object(
      'settings', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.settings where branch_id = p_branch),
      'flavors', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.flavors where branch_id = p_branch),
      'sizes', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.sizes where branch_id = p_branch),
      'orders', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.orders where branch_id = p_branch),
      'payments', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.payments where branch_id = p_branch),
      'deliveries', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.deliveries where branch_id = p_branch),
      'stock', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.stock where branch_id = p_branch),
      'shifts', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.shifts where branch_id = p_branch),
      'counts', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.counts where branch_id = p_branch),
      'shipments', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.shipments where branch_id = p_branch),
      'receipts', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.receipts where branch_id = p_branch),
      'expenses', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.expenses where branch_id = p_branch),
      'locations', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.locations where branch_id = p_branch),
      'transfers', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.transfers where branch_id = p_branch),
      'promotions', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.promotions where branch_id = p_branch),
      'coupons', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.coupons where branch_id = p_branch),
      'requests', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.requests where branch_id = p_branch),
      'goals', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.goals where branch_id = p_branch),
      'parameters', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.parameters where branch_id = p_branch),
      'audit', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.audit where branch_id = p_branch),
      'notifications', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.notifications where branch_id = p_branch),
      'packages', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.packages where branch_id = p_branch),
      'bags', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.bags where branch_id = p_branch),
      'attachments', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.attachments where branch_id = p_branch),
      'outages', (select coalesce(jsonb_agg(data order by updated_at, id), '[]'::jsonb) from public.outages where branch_id = p_branch)
    )
  )
$$;
