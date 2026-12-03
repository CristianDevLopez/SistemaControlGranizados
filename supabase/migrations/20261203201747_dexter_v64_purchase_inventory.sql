-- Keep aggregate stock consistent with the domain ledger for corrections entered after an inventory baseline.
do $patch$
declare
  source text := pg_get_functiondef('public.dexter_branch_security_v5_base(uuid,text,jsonb)'::regprocedure);
  anchor text := $anchor$where not (exists(select 1 from baseline where baseline.data->'items' ? (movements.data->>'article'))$anchor$;
  replacement text := $replacement$
        where not (exists(select 1 from baseline where baseline.data->'items' ? (movements.data->>'article'))
          and not (coalesce(movements.data->>'reason','') = 'expense_purchase' and exists(
            select 1 from baseline b
            where coalesce(movements.data->>'recordedAt',movements.data->>'at')::timestamptz
              >= coalesce(b.data->>'receivedAt',b.data->>'at')::timestamptz
              and not (coalesce(b.data->'stockEventIds','[]'::jsonb) ? (movements.data->>'eventId'))
          ))$replacement$;
begin
  if strpos(source, anchor) = 0 then
    raise exception 'Inventory forecast baseline clause is missing';
  end if;
  execute replace(source, anchor, replacement);
end $patch$;
