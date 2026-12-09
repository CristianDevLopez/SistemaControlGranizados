-- La transición es compatible con la web anterior. El plazo se activa después de publicar.
do $backfill$
declare
  local record;
  rev bigint;
begin
  perform 1 from private.branch_runtime order by branch_id for update;
  for local in
    select s.branch_id
      from public.settings s
      where exists (
          select 1 from public.transfers t
          where t.branch_id = s.branch_id
            and t.data->>'type' = 'profit'
            and t.data->>'status' = 'in_transit'
            and t.data->>'executedAt' is not null
            and jsonb_typeof(t.data->'profitShare') = 'object'
        )
  loop
    update private.branch_runtime
      set revision = revision + 1
      where branch_id = local.branch_id
      returning revision into rev;

    update public.transfers
      set data = jsonb_set(
        data || '{"status":"confirmed"}'::jsonb,
        '{profitShare,legacyClaim}',
        'true'::jsonb
      ), revision = rev
      where branch_id = local.branch_id
        and data->>'type' = 'profit'
        and data->>'status' = 'in_transit'
        and data->>'executedAt' is not null
        and jsonb_typeof(data->'profitShare') = 'object';
  end loop;
end $backfill$;

create or replace function private.activate_v65_profit_claims()
returns timestamptz
language plpgsql
set search_path = ''
as $activate$
declare
  published_at timestamptz;
  local record;
  rev bigint;
begin
  perform 1 from private.branch_runtime order by branch_id for update;
  select min((s.data->>'profitClaimsPublishedAt')::timestamptz)
    into published_at from public.settings s;
  published_at := coalesce(published_at, date_trunc('milliseconds', clock_timestamp()));

  for local in
    select s.branch_id
      from public.settings s
      where not (s.data ? 'profitClaimsPublishedAt')
  loop
    update private.branch_runtime
      set revision = revision + 1
      where branch_id = local.branch_id
      returning revision into rev;

    update public.settings
      set data = data || jsonb_build_object(
        'profitClaimsPublishedAt', to_char(published_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ), revision = rev
      where branch_id = local.branch_id;
  end loop;
  return published_at;
end $activate$;

revoke all on function private.activate_v65_profit_claims() from public, anon, authenticated;

-- La proyección resumida aplica las mismas excepciones de corte que el saldo del motor.
do $forecast$
declare
  source text := pg_get_functiondef('public.dexter_branch_security_v5_base(uuid,text,jsonb)'::regprocedure);
  anchor text := $old$coalesce(movements.data->>'reason','') = 'expense_purchase'$old$;
  replacement text := $new$(coalesce(movements.data->>'reason','') in (
            'expense_purchase', 'purchase_reversal', 'purchase_count_compensation',
            'supply_count_resolution', 'supply_count_resolution_offset'
          ) or (
            coalesce(movements.data->>'reason','') in ('receipt', 'receipt_correction')
            and (movements.data->>'recordedAt')::timestamptz > (movements.data->>'at')::timestamptz
          ))$new$;
begin
  if strpos(source, anchor) > 0 then
    execute replace(source, anchor, replacement);
  elsif strpos(source, replacement) = 0 then
    raise exception 'Inventory forecast baseline clause is missing';
  end if;
end $forecast$;
