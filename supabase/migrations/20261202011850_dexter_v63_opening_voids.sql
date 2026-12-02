-- Compatible additive command validation. No business rows are rewritten.
create function private.v63_opening_components(opening jsonb, kind text) returns jsonb
language sql immutable set search_path='' as $$
  select case
    when kind='package' then jsonb_build_object('package:'||(opening->>'sizeId'),-1,'cup:'||(opening->>'sizeId'),(opening->>'units')::numeric)
    when kind='candy' then jsonb_build_object('candy_pack:'||(opening#>>'{candyLot,presentationId}'),-1,opening#>>'{candyLot,candyId}',(opening->>'ounces')::numeric)
    else jsonb_build_object('sealed_bag:'||(opening->>'flavorId'),-1,'liquid:'||(opening->>'flavorId'),(opening->>'ounces')::numeric) end;
$$;

create function private.v63_opening_blocked(p_branch uuid, opening jsonb, kind text) returns boolean
language sql stable set search_path='' as $$
 select exists(
   select 1 from public.counts c left join public.shifts s on s.branch_id=c.branch_id and s.id::text=c.data->>'shiftId'
   cross join lateral jsonb_object_keys(private.v63_opening_components(opening,kind)) article
   where c.branch_id=p_branch and c.data->>'kind'<>'receipt' and c.data->>'revisesId' is null and c.data->'items' ? article
   and ((c.data->>'global'='true' and exists(select 1 from public.requests r where r.branch_id=p_branch and r.data->>'referenceId'=c.id::text and r.data->>'status'='approved' and not r.data ? 'liquidAlert'))
     or (c.data->>'global' is distinct from 'true' and (
       c.data->>'approvedAt' is not null
       or exists(select 1 from public.requests r where r.branch_id=p_branch and r.data->>'type'='difference' and r.data->>'referenceId'=c.id::text and r.data->>'status'='approved' and not r.data ? 'liquidAlert')
       or exists(select 1 from public.settings cfg where cfg.branch_id=p_branch and c.id::text in(cfg.data#>>'{v5,referenceCountId}',cfg.data#>>'{rehearsalBaseline,countId}'))
       or exists(select 1 from public.audit a where a.branch_id=p_branch and a.data->>'referenceId'=c.id::text and (a.data ? 'inventoryAdjustment' or a.data->>'action'='resolve_count'))
       or (s.data#>>'{closingReview,status}'='approved' and c.id::text in(s.data->>'closingCountId',s.data#>>'{closingReview,countId}'))
       or (s.data#>>'{blindOpening,status}' in('reviewed','matched') and c.id::text in(s.data->>'openingCountId',s.data#>>'{blindOpening,auditCountIds,-1}'))
     )))
   and ((opening->>'openedAt')::timestamptz < coalesce(c.data->>'cutoffAt',c.data->>'at')::timestamptz
     or ((opening->>'openedAt')::timestamptz = coalesce(c.data->>'cutoffAt',c.data->>'at')::timestamptz
       and (opening#>>'{openingEffect,eventId}' is null or not c.data ? 'stockEventIds' or c.data->'stockEventIds' ? (opening#>>'{openingEffect,eventId}'))))
 );
$$;

create unique index v63_one_pending_opening_void on public.requests(branch_id,(data#>>'{openingVoid,openingId}'))
where data->>'type'='opening_void' and data->>'status'='pending';

create function private.v63_validate_opening_void(p_branch uuid, p_command jsonb, p_state jsonb) returns void
language plpgsql security invoker set search_path='' as $$
declare
  action text:=p_command#>>'{payload,action}'; payload jsonb:=p_command->'payload';
  actor text:=p_command->>'actorId'; kind text; opening jsonb; candidate jsonb; pending jsonb; resolved jsonb;
  components jsonb; component record; row_entry jsonb; field record; expected_reason text; approval boolean; restored_at text;
begin
  if p_command->>'type'<>'v4' or action not in('request_opening_void','review_opening_void') then return; end if;
  if action='request_opening_void' then
    kind:=payload->>'kind';
    if kind not in('bag','candy','package') or kind is null then raise exception 'Selecciona una apertura' using errcode='42501'; end if;
    select x into resolved from jsonb_array_elements(p_state->'requests') x where x->>'type'='opening_void' and x#>>'{openingVoid,openingId}'=payload->>'openingId';
    if resolved is null or resolved->>'status'<>'pending' or resolved->>'by'<>actor
      or resolved->>'referenceId' is distinct from payload->>'openingId'
      or resolved#>>'{openingVoid,kind}' is distinct from kind
      or resolved#>>'{openingVoid,reason}' is distinct from payload->>'reason'
      or payload->>'reason' not in('Se tocó sin querer','Se registró dos veces','Sabor o tamaño equivocado','Otro')
      or (payload->>'reason'='Otro' and (nullif(btrim(payload->>'notes'),'') is null or resolved#>>'{openingVoid,notes}' is distinct from btrim(payload->>'notes')))
      or exists(select 1 from public.requests where branch_id=p_branch and data->>'type'='opening_void' and data->>'status'='pending' and data#>>'{openingVoid,openingId}'=payload->>'openingId') then
      raise exception 'La apertura ya tiene una solicitud pendiente o el motivo es inválido' using errcode='42501';
    end if;
  else
    select data into pending from public.requests where branch_id=p_branch and id::text=payload->>'requestId';
    if pending->>'type' is distinct from 'opening_void' or pending->>'status' is distinct from 'pending'
      or private.branch_role(p_branch,actor::uuid) is distinct from 'admin' or pending->>'by'=actor
      or payload->'offline'='true'::jsonb or jsonb_typeof(payload->'approve') is distinct from 'boolean' then
      raise exception 'La solicitud requiere otro administrador con conexión' using errcode='42501';
    end if;
    kind:=pending#>>'{openingVoid,kind}'; approval:=(payload->>'approve')::boolean;
    select x into resolved from jsonb_array_elements(p_state->'requests') x where x->>'id'=pending->>'id';
    if resolved is null or resolved->>'status' is distinct from (case when approval then 'approved' else 'rejected' end)
      or resolved->>'reviewedBy' is distinct from actor or resolved->>'reviewedAt' is null
      or (resolved-'status'-'reviewedBy'-'reviewedAt'-'resolutionNotes') is distinct from (pending-'status'-'reviewedBy'-'reviewedAt'-'resolutionNotes') then
      raise exception 'La solicitud original debe conservarse y resolverse una sola vez' using errcode='42501';
    end if;
  end if;
  if kind='package' then
    select data into opening from public.packages where branch_id=p_branch and id::text=coalesce(payload->>'openingId',pending#>>'{openingVoid,openingId}');
  else
    select data into opening from public.bags where branch_id=p_branch and id::text=coalesce(payload->>'openingId',pending#>>'{openingVoid,openingId}');
  end if;
  if opening is null or (kind='candy') is distinct from (opening ? 'candyLot') then raise exception 'Apertura no disponible' using errcode='42501'; end if;
  if action='request_opening_void' then
    if private.branch_role(p_branch,actor::uuid) is distinct from 'admin' and (
      private.branch_role(p_branch,actor::uuid) is distinct from 'encargado'
      or exists(select 1 from private.branch_members where branch_id=p_branch and user_id=actor::uuid and permissions->'inventory'='false'::jsonb)
      or not exists(select 1 from public.shifts where branch_id=p_branch and id::text=opening->>'shiftId' and data->>'status'='open' and data->>'cashierId'=actor)
    ) then raise exception 'Solo puedes pedirlo para aperturas de tu turno abierto' using errcode='42501'; end if;
  end if;
  if action='request_opening_void' or approval then
    if opening->>'voidedAt' is not null then raise exception 'Esta apertura ya está anulada' using errcode='42501'; end if;
    if private.v63_opening_blocked(p_branch,opening,kind) then raise exception 'Ya hubo un conteo después de esta apertura. Se corrige con el próximo conteo.' using errcode='42501'; end if;
  end if;
  for field in select key,value from jsonb_each(p_state) loop
    if field.key not in('audit','notifications','requests','stock','bags','packages') and jsonb_array_length(field.value)>0 then
      raise exception 'La anulación no modifica otros registros del negocio' using errcode='42501';
    end if;
  end loop;
  if action='request_opening_void' or not approval then
    if jsonb_array_length(coalesce(p_state->'stock','[]'))>0 or jsonb_array_length(coalesce(p_state->'bags','[]'))>0 or jsonb_array_length(coalesce(p_state->'packages','[]'))>0 then
      raise exception 'Solicitar o rechazar no mueve inventario' using errcode='42501';
    end if;
    return;
  end if;
  select x into candidate from jsonb_array_elements(p_state->(case when kind='package' then 'packages' else 'bags' end)) x where x->>'id'=opening->>'id';
  if candidate is null or candidate->>'voidedAt' is distinct from resolved->>'reviewedAt'
    or (candidate-'voidedAt'-'openingVoid') is distinct from (opening-'voidedAt'-'openingVoid')
    or candidate#>>'{openingVoid,requestId}' is distinct from pending->>'id'
    or candidate#>>'{openingVoid,reason}' is distinct from pending#>>'{openingVoid,reason}'
    or candidate#>'{openingVoid,notes}' is distinct from pending#>'{openingVoid,notes}'
    or candidate#>>'{openingVoid,countId}' is not null
    or candidate#>>'{openingVoid,requestedBy}' is distinct from pending->>'by'
    or candidate#>>'{openingVoid,requestedAt}' is distinct from pending->>'at'
    or candidate#>>'{openingVoid,approvedBy}' is distinct from actor
    or candidate#>>'{openingVoid,approvedAt}' is distinct from resolved->>'reviewedAt'
    or candidate#>>'{openingVoid,effectiveAt}' is distinct from opening->>'openedAt' then
    raise exception 'La apertura original y sus responsables deben conservarse' using errcode='42501';
  end if;
  components:=private.v63_opening_components(opening,kind);
  expected_reason:=case kind when 'bag' then 'open_bag_void' when 'candy' then 'open_candy_void' else 'open_package_void' end;
  if jsonb_array_length(coalesce(p_state->'stock','[]'))<>(select count(*) from jsonb_each(components)) then
    raise exception 'La reversión debe coincidir con la apertura original' using errcode='42501';
  end if;
  for component in select key,value from jsonb_each(components) loop
    if (component.value#>>'{}')::numeric=0 or (
      select count(*) from jsonb_array_elements(p_state->'stock') m where m->>'eventId'=p_command->>'id'
        and m->>'reason'=expected_reason and m->>'referenceId'=opening->>'id' and m->>'openingId'=opening->>'id'
        and m->>'article'=component.key and (m->>'quantity')::numeric=-(component.value#>>'{}')::numeric
        and m->>'at'=opening->>'openedAt' and m->>'recordedAt'=resolved->>'reviewedAt' and m->>'by'=actor
    )<>1 then raise exception 'Los movimientos deben revertir exactamente la apertura original' using errcode='42501'; end if;
  end loop;
  for row_entry in select x from jsonb_array_elements(coalesce(p_state->'bags','[]')) x where x->>'id'<>opening->>'id' loop
    select data into candidate from public.bags where branch_id=p_branch and id::text=row_entry->>'id';
    if kind<>'bag' or candidate is null or candidate->>'flavorId' is distinct from opening->>'flavorId'
      or candidate->>'voidedAt' is not null or (candidate->>'openedAt')::timestamptz>(opening->>'openedAt')::timestamptz
      or candidate->>'exhaustedAt' is distinct from opening->>'openedAt'
      or (row_entry-'exhaustedAt') is distinct from (candidate-'exhaustedAt') then
      raise exception 'Solo se restaura la bolsa anterior del mismo sabor' using errcode='42501';
    end if;
    select x->>'exhaustedAt' into restored_at from jsonb_array_elements(coalesce(opening#>'{openingEffect,priorBags}','[]')) x where x->>'id'=candidate->>'id';
    if restored_at is null or restored_at=opening->>'openedAt' then
      select data->>'openedAt' into restored_at from public.bags
        where branch_id=p_branch and data->>'flavorId'=opening->>'flavorId' and data->>'voidedAt' is null
          and (data->>'openedAt')::timestamptz>(opening->>'openedAt')::timestamptz
        order by (data->>'openedAt')::timestamptz limit 1;
    end if;
    if row_entry->>'exhaustedAt' is distinct from restored_at then raise exception 'La bolsa anterior debe recuperar su cierre original' using errcode='42501'; end if;
  end loop;
  if exists(select 1 from jsonb_array_elements(coalesce(p_state->'packages','[]')) x where x->>'id'<>opening->>'id') then
    raise exception 'Solo se anula el paquete seleccionado' using errcode='42501';
  end if;
end $$;
revoke all on function private.v63_opening_components(jsonb,text),private.v63_opening_blocked(uuid,jsonb,text),private.v63_validate_opening_void(uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function private.v63_opening_components(jsonb,text),private.v63_opening_blocked(uuid,jsonb,text),private.v63_validate_opening_void(uuid,jsonb,jsonb) to service_role;

do $migration$
declare definition text;
  anchor text:='  if revision_now is distinct from p_revision then raise exception ''REVISION_CONFLICT'' using errcode=''40001''; end if;';
begin
  select replace(pg_get_functiondef('public.dexter_branch_commit(uuid,bigint,jsonb,jsonb,jsonb)'::regprocedure),chr(13),'') into definition;
  if position(anchor in definition)=0 then raise exception 'Inspect the current command guard before applying v6.3'; end if;
  execute replace(definition,anchor,anchor||E'\n  perform private.v63_validate_opening_void(p_branch,p_command,p_state);');
end $migration$;

-- Net consumption includes compensations, without loading full history or enabling Telegram.
do $forecast$
declare definition text; anchor text := $find$from movements where (data->>'quantity')::numeric<0$find$;
begin
  select pg_get_functiondef('public.dexter_branch_security_v5_base(uuid,text,jsonb)'::regprocedure) into definition;
  if position(anchor in definition)=0 then raise exception 'Inspect the aggregate forecast before v6.3'; end if;
  definition:=replace(definition,anchor,$replace$from movements where (((data->>'quantity')::numeric<0 and data->>'reason' not in('open_bag_void','open_candy_void','open_package_void')) or ((data->>'quantity')::numeric>0 and data->>'reason' in('open_bag_void','open_candy_void','open_package_void')))$replace$);
  definition:=replace(definition,$find$'open_supply','open_package','open_bag')$find$,$replace$'open_supply','open_package','open_bag','open_bag_void','open_candy_void','open_package_void')$replace$);
  execute definition;
end $forecast$;
