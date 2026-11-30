-- Extend the existing aggregate implementation without loading the full business history.
do $patch$
declare source text; original text;
begin
  source:=pg_get_functiondef('public.dexter_branch_security_v5_base(uuid,text,jsonb)'::regprocedure);
  original:=source;
  source:=replace(source,
    $find$(data->>'at')::timestamptz <= (cfg#>>'{rehearsalBaseline,at}')::timestamptz$find$,
    $new$((data->>'at')::timestamptz <= (cfg#>>'{rehearsalBaseline,at}')::timestamptz
      and ((data->>'at')::timestamptz < (cfg#>>'{rehearsalBaseline,at}')::timestamptz
        or not exists(select 1 from baseline b where b.data->>'global'='true')
        or exists(select 1 from baseline b where coalesce(b.data->'stockEventIds','[]'::jsonb) ? (movements.data->>'eventId'))))$new$);
  source:=replace(source,
    $find$data->>'referenceId'=cfg#>>'{rehearsalBaseline,countId}'$find$,
    $new$(data->>'referenceId'=cfg#>>'{rehearsalBaseline,countId}'
      or exists(select 1 from baseline b where b.data->>'revisesId'=movements.data->>'referenceId'))$new$);
  source:=replace(source,
    $find$and data->>'reason' in('delivery','candy_sale','merma_served','closing_sale','open_supply','open_package','open_bag')$find$,
    $new$and (data->>'reason' in('delivery','candy_sale','merma_served','closing_sale','open_supply','open_package','open_bag')
      or (cfg#>>'{v5,activatedAt}' is not null and (data->>'reason'='open_candy'
        or (data->>'reason'='audit_adjustment' and data->>'article' like 'supply:%'
          and coalesce(data->>'referenceId','')<>coalesce(cfg#>>'{v5,referenceCountId}','')
          and coalesce(data->>'referenceId','')<>coalesce(cfg#>>'{rehearsalBaseline,countId}','')))))
      and (cfg#>>'{v5,activatedAt}' is null or (data->>'at')::timestamptz >= (cfg#>>'{v5,activatedAt}')::timestamptz)$new$);
  if source=original then raise exception 'The aggregate forecast function has changed; review migration'; end if;
  execute source;
end $patch$;
