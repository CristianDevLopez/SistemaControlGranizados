-- Añadir primero las colecciones pequeñas. El historial de ventas, auditoría e inventario
-- entra al final para no volver a copiarlo al añadir cada catálogo. Cada agregado libera
-- su memoria antes de leer la siguiente colección. La revisión y los datos comparten la
-- misma instantánea de PostgreSQL.
create or replace function public.dexter_branch_read_state(p_branch uuid)
returns jsonb
language plpgsql stable security invoker set search_path = ''
as $$
declare
  kind text;
  items jsonb;
  result jsonb;
begin
  result := jsonb_build_object(
    'revision', (select revision from private.branch_runtime where branch_id = p_branch),
    'state', '{}'::jsonb
  );
  foreach kind in array array[
    'settings', 'flavors', 'sizes', 'locations', 'goals', 'parameters', 'shipments',
    'receipts', 'expenses', 'transfers', 'promotions', 'coupons', 'requests', 'packages',
    'attachments', 'outages', 'shifts', 'counts', 'bags', 'notifications', 'payments',
    'deliveries', 'orders', 'audit', 'stock'
  ] loop
    execute format(
      'select coalesce(jsonb_agg(data order by updated_at, id), ''[]''::jsonb)
       from public.%I where branch_id = $1', kind
    ) into items using p_branch;
    result := jsonb_set(result, array['state', kind], items);
  end loop;
  return result;
end
$$;
