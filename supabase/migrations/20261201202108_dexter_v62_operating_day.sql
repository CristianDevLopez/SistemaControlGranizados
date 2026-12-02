-- Add operational dates without changing any actual timestamp, amount or quantity.
create function private.v62_cutoff(cfg jsonb, stamp timestamptz) returns integer
language sql stable security invoker set search_path='' as $$
 select coalesce((select (c->>'minutes')::integer from jsonb_array_elements(coalesce(cfg->'operatingCutoffs','[]')) c
   where c->>'effectiveDate'<=(stamp at time zone 'America/Bogota')::date::text
   order by c->>'effectiveDate' desc,c->>'approvedAt' desc limit 1),360)
$$;
create function private.v62_operating_day(cfg jsonb, stamp timestamptz) returns text
language sql stable security invoker set search_path='' as $$
 select ((stamp-make_interval(mins=>private.v62_cutoff(cfg,stamp))) at time zone 'America/Bogota')::date::text
$$;
create function private.v62_summary_time(cfg jsonb, stamp timestamptz) returns text
language sql stable security invoker set search_path='' as $$
 select case when cfg#>>'{v4,telegram,summaryFollowsCutoff}'='false' then coalesce(cfg#>>'{v4,telegram,dailyTime}','06:00')
   when cfg#>>'{v4,telegram,summaryFollowsCutoff}'='true' or coalesce(cfg#>>'{v4,telegram,dailyTime}','22:00')='22:00'
   then to_char(time '00:00'+make_interval(mins=>private.v62_cutoff(cfg,stamp)),'HH24:MI')
   else cfg#>>'{v4,telegram,dailyTime}' end
$$;
create function private.v62_record_day(branch uuid, row_data jsonb, cfg jsonb) returns text
language plpgsql stable security invoker set search_path='' as $$
declare linked jsonb; shift_id text; ref text; stamp text;
begin
 if coalesce(row_data->>'businessDate','')<>'' then return row_data->>'businessDate'; end if;
 stamp:=coalesce(row_data->>'paidAt',row_data->>'at',row_data->>'openedAt',row_data->>'createdAt',row_data->>'requestedAt',row_data->>'issuedAt');
 if row_data->>'source' in ('treasury','personal') then return private.v62_operating_day(cfg,stamp::timestamptz); end if;
 ref:=coalesce(row_data->>'referenceId',row_data#>>'{merma,sourceId}');
 shift_id:=coalesce(row_data->>'shiftId',row_data#>>'{merma,shiftId}');
 if shift_id is null then
  select data into linked from public.orders where branch_id=branch and id::text=coalesce(row_data->>'orderId',row_data#>>'{merma,orderId}',ref);
  if linked is null then select data into linked from public.counts where branch_id=branch and id::text=ref; end if;
  if linked->>'businessDate' is not null then return linked->>'businessDate'; end if;
  shift_id:=coalesce(linked->>'shiftId',ref);
 end if;
 select data into linked from public.shifts where branch_id=branch and id::text=shift_id;
 if linked is not null then
  return coalesce(linked->>'businessDate',private.v62_operating_day(cfg,coalesce(linked->>'openedAt',linked->>'requestedAt')::timestamptz));
 end if;
 return case when stamp is not null then private.v62_operating_day(cfg,stamp::timestamptz) else '' end;
end $$;
revoke all on function private.v62_cutoff(jsonb,timestamptz),private.v62_operating_day(jsonb,timestamptz),private.v62_summary_time(jsonb,timestamptz),private.v62_record_day(uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function private.v62_cutoff(jsonb,timestamptz),private.v62_operating_day(jsonb,timestamptz),private.v62_summary_time(jsonb,timestamptz),private.v62_record_day(uuid,jsonb,jsonb) to service_role;

create table private.v62_business_date_backup(collection text not null,id uuid not null,branch_id uuid not null,data jsonb not null,revision bigint not null,recorded_at timestamptz not null default now(),primary key(collection,id));
alter table private.v62_business_date_backup enable row level security;
revoke all on private.v62_business_date_backup from public,anon,authenticated;
grant all on private.v62_business_date_backup to service_role;

do $backfill$
declare local record; table_name text; rev bigint; cfg jsonb;
begin
 -- Take the same branch locks as command commits before locking event tables.
 perform 1 from private.branch_runtime order by branch_id for update;
 -- The table locks and trigger restoration are transactional; only the date metadata is mutable here.
 alter table public.payments disable trigger immutable_event;
 alter table public.counts disable trigger immutable_event;
 for local in select branch_id,data from public.settings loop
  update private.branch_runtime set revision=revision+1 where branch_id=local.branch_id returning revision into rev;
  cfg:=local.data;
  insert into private.v62_business_date_backup select 'settings',id,branch_id,data,revision,now() from public.settings where branch_id=local.branch_id;
  insert into private.v62_business_date_backup select 'shifts',id,branch_id,data,revision,now() from public.shifts where branch_id=local.branch_id and not (data ? 'businessDate');
  update public.shifts set data=data||jsonb_build_object(
    'businessDate',(((coalesce(data->>'openedAt',data->>'requestedAt'))::timestamptz-interval '6 hours') at time zone 'America/Bogota')::date::text,
    'operationalCutoffMinutes',360,
    'operationalExpiresAt',(((((coalesce(data->>'openedAt',data->>'requestedAt'))::timestamptz-interval '6 hours') at time zone 'America/Bogota')::date+1)::text||'T06:00:00-05:00')::timestamptz),revision=rev
    where branch_id=local.branch_id and not (data ? 'businessDate');
  foreach table_name in array array['orders','payments','expenses','counts','requests','coupons','bags','packages'] loop
   execute format('insert into private.v62_business_date_backup select %L,id,branch_id,data,revision,now() from public.%I where branch_id=$1 and not (data ? ''businessDate'')',table_name,table_name) using local.branch_id;
   execute format('update public.%I set data=data||jsonb_build_object(''businessDate'',private.v62_record_day($1,data,$2)),revision=$3 where branch_id=$1 and not (data ? ''businessDate'')',table_name) using local.branch_id,cfg,rev;
  end loop;
  update public.orders set data=jsonb_set(data,'{tastings}',(select coalesce(jsonb_agg(t||jsonb_build_object('businessDate',orders.data->>'businessDate')),'[]') from jsonb_array_elements(data->'tastings') t)),revision=rev
    where branch_id=local.branch_id and jsonb_array_length(coalesce(data->'tastings','[]'))>0;
  if jsonb_typeof(cfg#>'{v4,telegram}')='object' then
   update public.settings set data=jsonb_set(data,'{v4,telegram}',(data#>'{v4,telegram}')||
    -- The owner explicitly selected 06:00 for the existing principal branch (previously 12:00).
    case when local.branch_id=private.legacy_branch() or coalesce(data#>>'{v4,telegram,dailyTime}','22:00')='22:00'
     then jsonb_build_object('dailyTime','06:00','summaryFollowsCutoff',true)
     else jsonb_build_object('summaryFollowsCutoff',false) end),revision=rev where branch_id=local.branch_id;
  end if;
 end loop;
 if exists(select 1 from private.v62_business_date_backup b join public.payments p on p.id=b.id where b.collection='payments' and (p.data-'businessDate') is distinct from b.data)
   or exists(select 1 from private.v62_business_date_backup b join public.counts c on c.id=b.id where b.collection='counts' and (c.data-'businessDate') is distinct from b.data) then
   raise exception 'The operational date migration must preserve every original event field';
 end if;
 alter table public.payments enable trigger immutable_event;
 alter table public.counts enable trigger immutable_event;
end $backfill$;

-- Reuse the existing scheduler and forecast cache; only the daily summary projection changes.
do $context$
declare fn record; definition text; from_pos integer; to_pos integer; tail text; changed integer:=0;
 replacement text := $body$    summary_day:=(private.v62_operating_day(cfg,stamp)::date-1)::text;
    summary:=to_char(stamp at time zone 'America/Bogota','HH24:MI')>=private.v62_summary_time(cfg,stamp)
      and not exists(select 1 from private.telegram_once where branch_id=p_branch and dedup_key='resumen-operativo:'||summary_day);
    if summary then
      state:=state||jsonb_build_object(
        'orders',(select coalesce(jsonb_agg(data),'[]') from public.orders where branch_id=p_branch and data->>'status'='paid' and private.v62_record_day(p_branch,data,cfg)=summary_day),
        'payments',(select coalesce(jsonb_agg(data),'[]') from public.payments where branch_id=p_branch and private.v62_record_day(p_branch,data,cfg)=summary_day),
        'expenses',(select coalesce(jsonb_agg(data),'[]') from public.expenses where branch_id=p_branch and (data->>'status'='pending' or (data->>'status'='approved' and private.v62_record_day(p_branch,data,cfg)=summary_day))),
        'requests',(select coalesce(jsonb_agg(jsonb_build_object('status','pending')),'[]') from public.requests where branch_id=p_branch and data->>'status'='pending'),
        'shifts',(select coalesce(jsonb_agg(data),'[]') from public.shifts where branch_id=p_branch and private.v62_record_day(p_branch,data,cfg)=summary_day),
        'counts',(select coalesce(jsonb_agg(data),'[]') from public.counts where branch_id=p_branch and private.v62_record_day(p_branch,data,cfg)=summary_day),
        'locations',(select coalesce(jsonb_agg(data),'[]') from public.locations where branch_id=p_branch));
    end if;
    select coalesce(jsonb_agg(jsonb_build_object('id',id,'businessDate',private.v62_record_day(p_branch,data,cfg))),'[]') into overdue
      from public.shifts where branch_id=p_branch and (data->>'status'='open' or (data->>'status'='provisional' and coalesce(data->>'closedAt','')=''))
      and coalesce((data->>'operationalExpiresAt')::timestamptz,
        ((private.v62_record_day(p_branch,data,cfg)::date+1)::text||'T'||to_char(time '00:00'+make_interval(mins=>coalesce((data->>'operationalCutoffMinutes')::integer,360)),'HH24:MI')||':00-05:00')::timestamptz)<=stamp
      and not exists(select 1 from private.telegram_once where branch_id=p_branch and dedup_key='turno-vencido:'||shifts.id::text);
    return jsonb_build_object('state',state,'forecast',forecast,'forecastKey',case when forecast is not null then forecast_key end,'summary',summary,'summaryDay',summary_day,'overdueShifts',overdue);
$body$;
begin
 for fn in select p.oid from pg_proc p join pg_namespace n on n.oid=p.pronamespace
   where n.nspname in ('private','public') and p.proname like '%branch_security%' and p.prokind='f' loop
  definition:=replace(pg_get_functiondef(fn.oid),chr(13),'');
  if position('elsif p_action=''telegram_context'' then' in definition)=0 then continue; end if;
  from_pos:=position('    summary:=' in definition);
  to_pos:=position('  elsif p_action=''telegram_branches'' then' in definition);
  if from_pos=0 or to_pos<=from_pos then raise exception 'Unexpected Telegram context definition'; end if;
  definition:=replace(definition,'state jsonb;','state jsonb; summary_day text; overdue jsonb;');
  from_pos:=position('    summary:=' in definition); to_pos:=position('  elsif p_action=''telegram_branches'' then' in definition);
  execute substring(definition from 1 for from_pos-1)||replace(replacement,chr(13),'')||substring(definition from to_pos);
  changed:=changed+1;
 end loop;
 if changed<>1 then raise exception 'Expected one Telegram projection, got %',changed; end if;
end $context$;

create function private.v62_stamp_commit(branch uuid, incoming jsonb) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare cfg jsonb; table_name text; rows jsonb; day text; item jsonb; minutes integer; stored jsonb;
begin
 cfg:=coalesce(incoming#>'{settings,0}',(select data from public.settings where branch_id=branch limit 1));
 if incoming ? 'shifts' then
  rows:='[]';
  for item in select value from jsonb_array_elements(incoming->'shifts') loop
   select data into stored from public.shifts where branch_id=branch and id::text=item->>'id';
   if stored->>'status'='requested' and stored->>'openedAt' is null and item->>'openedAt' is not null then
    item:=item-'businessDate'-'operationalCutoffMinutes'-'operationalExpiresAt';
   end if;
   if not (item ? 'businessDate') and stored ? 'businessDate' and not (stored->>'status'='requested' and stored->>'openedAt' is null and item->>'openedAt' is not null) then
    item:=item||jsonb_strip_nulls(jsonb_build_object('businessDate',stored->'businessDate','operationalCutoffMinutes',stored->'operationalCutoffMinutes','operationalExpiresAt',stored->'operationalExpiresAt'));
   end if;
   if not (item ? 'businessDate') and item->>'openedAt' is not null then
    day:=private.v62_operating_day(cfg,(item->>'openedAt')::timestamptz);
    minutes:=private.v62_cutoff(cfg,(item->>'openedAt')::timestamptz);
    item:=item||jsonb_build_object('businessDate',day,'operationalCutoffMinutes',minutes,
      'operationalExpiresAt',((day::date+1)::text||'T'||to_char(time '00:00'+make_interval(mins=>minutes),'HH24:MI')||':00-05:00')::timestamptz);
   end if;
   rows:=rows||jsonb_build_array(item);
  end loop;
  incoming:=jsonb_set(incoming,'{shifts}',rows);
 end if;
 foreach table_name in array array['orders','payments','expenses','counts','requests','coupons','bags','packages'] loop
  if incoming ? table_name then
   execute format($sql$select coalesce(jsonb_agg(case when entry.value ? 'businessDate' or exists(select 1 from public.%I existing where existing.branch_id=$1 and existing.id::text=entry.value->>'id') then entry.value else entry.value||jsonb_build_object('businessDate',private.v62_record_day($1,entry.value,$3)) end),'[]') from jsonb_array_elements($2->%L) entry(value)$sql$,table_name,table_name) into rows using branch,incoming,cfg;
   if table_name='orders' then
    select coalesce(jsonb_agg(case when jsonb_typeof(entry.value->'tastings')='array' then jsonb_set(entry.value,'{tastings}',(select coalesce(jsonb_agg(tasting.value||jsonb_build_object('businessDate',coalesce(entry.value->>'businessDate',private.v62_record_day(branch,entry.value,cfg)))),'[]') from jsonb_array_elements(entry.value->'tastings') tasting(value))) else entry.value end),'[]') into rows from jsonb_array_elements(rows) entry(value);
   end if;
   incoming:=jsonb_set(incoming,array[table_name],rows);
  end if;
 end loop;
 return incoming;
end $$;
revoke all on function private.v62_stamp_commit(uuid,jsonb) from public,anon,authenticated;
grant execute on function private.v62_stamp_commit(uuid,jsonb) to service_role;

-- Preserve the operational date of an existing shift even for older clients.
do $guard$
declare definition text; anchor text := $anchor$  if revision_now is distinct from p_revision then raise exception 'REVISION_CONFLICT' using errcode='40001'; end if;$anchor$;
 checks text := $checks$
  p_state:=private.v62_stamp_commit(p_branch,p_state);
  if (operation in ('create_order','record_paper') or (operation='taste' and not exists(select 1 from public.orders where branch_id=p_branch and id::text=payload->>'orderId')))
    and exists(select 1 from public.shifts shift join public.settings cfg on cfg.branch_id=shift.branch_id
      where shift.branch_id=p_branch and shift.id::text=coalesce(payload->>'shiftId',p_command->>'shiftId')
        and coalesce((shift.data->>'operationalExpiresAt')::timestamptz,
          ((private.v62_record_day(p_branch,shift.data,cfg.data)::date+1)::text||'T'||to_char(time '00:00'+make_interval(mins=>private.v62_cutoff(cfg.data,coalesce(shift.data->>'openedAt',shift.data->>'requestedAt')::timestamptz)),'HH24:MI')||':00-05:00')::timestamptz)
          <=coalesce(case when operation='record_paper' or payload->>'origin'='paper' then (payload->>'originalAt')::timestamptz end,(p_command->>'at')::timestamptz)) then
    raise exception 'El turno está vencido. Ciérralo y abre uno nuevo para seguir vendiendo.' using errcode='P0062';
  end if;
  if exists(select 1 from public.shifts old cross join lateral jsonb_array_elements(p_state->'shifts') proposed
    where old.branch_id=p_branch and old.id::text=proposed->>'id' and old.data ? 'businessDate'
      and not (old.data->>'status'='requested' and old.data->>'openedAt' is null and proposed->>'openedAt' is not null)
      and (old.data->>'businessDate' is distinct from proposed->>'businessDate'
        or (old.data->>'operationalExpiresAt')::timestamptz is distinct from (proposed->>'operationalExpiresAt')::timestamptz
        or old.data->'operationalCutoffMinutes' is distinct from proposed->'operationalCutoffMinutes')) then
    raise exception 'La fecha operativa y el vencimiento del turno se conservan' using errcode='42501';
  end if;
  if operation<>'resolve_change' and exists(select 1 from public.settings old cross join lateral jsonb_array_elements(p_state->'settings') proposed
    where old.branch_id=p_branch and old.id::text=proposed->>'id' and coalesce(old.data->'operatingCutoffs','[]') is distinct from coalesce(proposed->'operatingCutoffs','[]')) then
    raise exception 'El corte requiere aprobación independiente' using errcode='42501';
  end if;
$checks$;
begin
 select replace(pg_get_functiondef('public.dexter_branch_commit(uuid,bigint,jsonb,jsonb,jsonb)'::regprocedure),chr(13),'') into definition;
 if position(anchor in definition)=0 then raise exception 'Unexpected commit definition for operational day'; end if;
 execute replace(definition,anchor,anchor||replace(checks,chr(13),''));
end $guard$;
