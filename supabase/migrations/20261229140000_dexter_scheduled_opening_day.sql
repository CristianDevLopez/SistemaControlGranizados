-- PR #73 · apertura programada: abrir antes del corte para un turno publicado del día siguiente
-- (p. ej. a las 5:30 am para el de 6 am) deja la caja en el día programado, también cuando pasa de
-- solicitada a abierta (el titular o un reemplazo que autoriza un admin). Antes, al pasar de
-- solicitada a abierta, v62_stamp_commit recalculaba el día con openedAt y lo dejaba en el anterior.
--
-- El día que manda el motor no se cree tal cual: se acepta solo si la programación publicada tiene ese
-- día abierto con un turno de esa persona (o de la persona que se cubre, si lo autorizó un admin) y la
-- apertura cae desde 1 hora antes de que empiece hasta que termina. Si no, queda como antes.

create function private.v73_scheduled_day(cfg jsonb, item jsonb, day text) returns text
language plpgsql stable security invoker set search_path='' as $$
declare candidate text; opened timestamptz;
begin
 opened:=(item->>'openedAt')::timestamptz;
 candidate:=coalesce(item#>>'{scheduledOpening,date}',
  (select min(p->>'date') from jsonb_array_elements(coalesce(item#>'{unscheduledApproval,planned}','[]')) p
    having count(distinct p->>'date')=1));
 -- Solo el día siguiente al operativo: lo demás no cambia.
 if opened is null or candidate is null or candidate<>(day::date+1)::text then return day; end if;
 if exists(
  select 1
  from jsonb_array_elements(coalesce(cfg#>'{payroll,weeks}','[]')) w(value)
  cross join lateral jsonb_array_elements(coalesce(w.value->'days','[]')) d(value)
  cross join lateral jsonb_array_elements(coalesce(d.value->'shifts','[]')) s(value)
  cross join lateral (select (candidate||'T'||(s.value->>'start')||':00-05:00')::timestamptz as starts,
    (candidate||'T'||(s.value->>'end')||':00-05:00')::timestamptz as ends) t
  where d.value->>'date'=candidate
   and coalesce((d.value->>'closed')::boolean,false)=false
   and case when item ? 'scheduledOpening' then s.value->>'personId'=item->>'cashierId'
    else exists(select 1 from jsonb_array_elements(item#>'{unscheduledApproval,planned}') p
      where p->>'personId'=s.value->>'personId' and p->>'date'=candidate) end
   and opened>=t.starts-interval '1 hour'
   and opened<case when t.ends<=t.starts then t.ends+interval '1 day' else t.ends end)
 then return candidate; end if;
 return day;
end $$;
revoke all on function private.v73_scheduled_day(jsonb,jsonb,text) from public,anon,authenticated;
grant execute on function private.v73_scheduled_day(jsonb,jsonb,text) to service_role;

-- Igual que en 20261201202108_dexter_v62_operating_day.sql; solo cambia el cálculo del día (v73_scheduled_day).
create or replace function private.v62_stamp_commit(branch uuid, incoming jsonb) returns jsonb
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
    day:=private.v73_scheduled_day(cfg,item,day);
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
