-- Mantiene los permisos de las demás operaciones y habilita la compra local del turno.
do $migration$
declare
  definition text;
  anchor constant text := '  -- The gateway validates the administrator''s MFA before calling this service-only RPC.';
  purchase_guard constant text := $guard$
  if p_command->>'type'='create_shipment' and role_name<>'admin' then
    if role_name is distinct from 'encargado'
      or p_command#>>'{payload,from}' is distinct from 'Tarazá'
      or p_command#>'{payload,alreadyHere}' is distinct from 'true'::jsonb
      or p_command#>>'{payload,paidWith}' is distinct from 'cash'
      or p_command#>>'{payload,offline}'='true'
      or exists (
        select 1 from private.branch_members m
        where m.branch_id=p_branch and m.user_id=actor and m.permissions->'expenses'='false'::jsonb
      )
      or not exists (
        select 1 from public.shifts s
        join public.devices d on d.branch_id=s.branch_id and d.id=device
        where s.branch_id=p_branch and s.id::text=p_command->>'shiftId'
          and s.data->>'status'='open' and s.data->>'cashierId'=actor::text
          and s.data->>'deviceId'=device::text and d.active
          and (d.is_primary or d.register_authorized_by is not null)
      )
    then
      raise exception 'CASHIER_PURCHASE_REQUIRED' using errcode='42501';
    end if;
    if jsonb_typeof(p_command#>'{payload,items}') is distinct from 'array' then
      raise exception 'INVALID_PURCHASE_ITEMS' using errcode='22023';
    end if;
    if jsonb_array_length(p_command#>'{payload,items}') not between 1 and 100 or exists (
      select 1 from jsonb_array_elements(p_command#>'{payload,items}') as purchase_line(value)
      where coalesce(value->>'article','') !~ '^(sealed_bag|package|candy_pack|supply):'
        or coalesce(value->>'quantity','') !~ '^[1-9][0-9]*$'
        or coalesce(value->>'unitCost','') !~ '^[0-9]+$'
    ) then
      raise exception 'INVALID_PURCHASE_ITEMS' using errcode='22023';
    end if;
    if not exists (
      select 1 from public.settings s where s.branch_id=p_branch
        and (s.data->>'expenseLimit')::numeric >= (
          select sum((value->>'quantity')::numeric * (value->>'unitCost')::numeric)
          from jsonb_array_elements(p_command#>'{payload,items}') as purchase_line(value)
        )
    ) then
      raise exception 'CASHIER_PURCHASE_LIMIT' using errcode='42501';
    end if;
  end if;
$guard$;
begin
  select pg_get_functiondef('private.branch_commit_validated_state(uuid,bigint,jsonb,jsonb,jsonb)'::regprocedure)
    into definition;
  if position(anchor in definition)=0 or position(',''create_shipment'',''start_audit''' in definition)=0 then
    raise exception 'No se encontró la autorización anterior de compras';
  end if;
  definition := replace(definition, ',' || quote_literal('create_shipment') || ',' || quote_literal('start_audit'),
    ',' || quote_literal('start_audit'));
  execute replace(definition, anchor, purchase_guard || anchor);
end
$migration$;
