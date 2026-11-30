-- Only the seven approved rehearsal voids identified with the client.
create table private.v5_void_cleanup_backup (id uuid primary key, branch_id uuid not null, data jsonb not null);
revoke all on private.v5_void_cleanup_backup from public, anon, authenticated;
grant all on private.v5_void_cleanup_backup to service_role;
do $$
declare branch uuid := private.legacy_branch(); next_revision bigint; affected integer; total numeric;
begin
  insert into private.v5_void_cleanup_backup
  select id,branch_id,data from public.orders where branch_id=branch and id in (
    '0bc23796-f47b-40bb-b7f3-0c96b1fba885','13ef1e1b-3e40-42c5-ac3d-66efb1494e2c',
    '3c354e26-d71f-4cdd-a96d-e0adcebad8b2','4d0ee675-0d8e-4cff-ad0e-25854f0b2d70',
    '736a7c15-2dbd-4c32-80c0-68f8b10dabb4','c18eba96-66dc-48f6-9de8-a8172a3265a7',
    'f869bf2d-a309-4f4c-8c29-cee2630309b9')
    and data->>'status'='voided' and data->>'resolvedAt' is null
    and data->>'voidInventoryRestoredAt' is not null
    and exists (select 1 from public.requests r where r.branch_id=branch and r.data->>'type'='void'
      and r.data->>'status'='approved' and r.data->>'referenceId'=orders.id::text);
  select count(*),sum((data->>'total')::numeric) into affected,total from private.v5_void_cleanup_backup;
  if affected=0 then return; end if;
  if affected<>7 or total<>236000 then raise exception 'Unexpected rehearsal void set'; end if;
  update private.branch_runtime set revision=revision+1 where branch_id=branch returning revision into next_revision;
  update public.orders o set data=o.data||jsonb_build_object('resolvedAt',now(),
    'resolutionNote','Cerrada en la limpieza del período de ensayo, sin movimiento de plata'),
    revision=next_revision,updated_at=now()
  where o.id in (select id from private.v5_void_cleanup_backup) and o.branch_id=branch;
end $$;
