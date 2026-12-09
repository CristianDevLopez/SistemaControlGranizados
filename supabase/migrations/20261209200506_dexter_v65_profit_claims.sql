-- El mismo instante inicia el plazo de todas las entregas antiguas al activar esta versión.
do $backfill$
declare
  published_at text := to_char(statement_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  local record;
  rev bigint;
begin
  perform 1 from private.branch_runtime order by branch_id for update;
  for local in
    select s.branch_id
      from public.settings s
      where not (s.data ? 'profitClaimsPublishedAt')
        and exists (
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

    update public.settings
      set data = data || jsonb_build_object('profitClaimsPublishedAt', published_at), revision = rev
      where branch_id = local.branch_id;

    update public.transfers
      set data = jsonb_set(
        data || '{"status":"confirmed"}'::jsonb,
        '{profitShare,claimFrom}',
        to_jsonb(published_at)
      ), revision = rev
      where branch_id = local.branch_id
        and data->>'type' = 'profit'
        and data->>'status' = 'in_transit'
        and data->>'executedAt' is not null
        and jsonb_typeof(data->'profitShare') = 'object';
  end loop;
end $backfill$;
