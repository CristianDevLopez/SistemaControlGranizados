-- AC-10 · retirar una solicitud. Quien la hizo la retira mientras está pendiente: se guarda como
-- rechazada con `withdrawnAt` y el mismo efecto que un rechazo. No se reescribe ninguna fila.

-- PostgreSQL confirma lo mismo que el servidor: solo quien la pidió, con conexión, una de los cuatro
-- tipos, todavía pendiente, y la solicitud se conserva igual salvo el estado y quién la cerró.
create function private.dexter_validate_withdraw_request(p_branch uuid, p_command jsonb, p_state jsonb) returns void
language plpgsql security invoker set search_path='' as $$
declare
  payload jsonb:=p_command->'payload'; actor text:=p_command->>'actorId'; pending jsonb; resolved jsonb;
begin
  if p_command->>'type' is distinct from 'withdraw_request' then return; end if;
  select data into pending from public.requests where branch_id=p_branch and id::text=payload->>'requestId';
  if pending is null or pending->>'status' is distinct from 'pending' or pending->>'by' is distinct from actor
    or coalesce(pending->>'type','') not in('damage','void','payment_change','opening_void')
    or payload->'offline'='true'::jsonb then
    raise exception 'Solo quien hizo la solicitud puede retirarla, con conexión y mientras esté pendiente' using errcode='42501';
  end if;
  select x into resolved from jsonb_array_elements(p_state->'requests') x where x->>'id'=pending->>'id';
  if resolved is null or resolved->>'status' is distinct from 'rejected'
    or resolved->>'reviewedBy' is distinct from actor or resolved->>'reviewedAt' is null
    or resolved->>'withdrawnAt' is null
    or (resolved-'status'-'reviewedBy'-'reviewedAt'-'resolutionNotes'-'withdrawnAt')
      is distinct from (pending-'status'-'reviewedBy'-'reviewedAt'-'resolutionNotes') then
    raise exception 'La solicitud original debe conservarse y retirarse una sola vez' using errcode='42501';
  end if;
end $$;
revoke all on function private.dexter_validate_withdraw_request(uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function private.dexter_validate_withdraw_request(uuid,jsonb,jsonb) to service_role;

do $migration$
declare definition text;
  anchor text:='  perform private.v63_validate_opening_void(p_branch,p_command,p_state);';
begin
  select replace(pg_get_functiondef('public.dexter_branch_commit(uuid,bigint,jsonb,jsonb,jsonb)'::regprocedure),chr(13),'') into definition;
  if position(anchor in definition)=0 then raise exception 'Inspect the current command guard before applying AC-10'; end if;
  execute replace(definition,anchor,anchor||E'\n  perform private.dexter_validate_withdraw_request(p_branch,p_command,p_state);');
end $migration$;

-- El encargado ve la solicitud como «Retirada». La vista compacta solo envía de cada solicitud los
-- campos que employeeView lee, así que se agrega `withdrawnAt` a esa lista.
do $migration$
declare
  definition text;
  original_keys text := $keys$where e.key in ('id', 'type', 'by', 'status', 'referenceId', 'liquidAlert')$keys$;
  withdraw_keys text := $keys$where e.key in ('id', 'type', 'by', 'status', 'referenceId', 'liquidAlert', 'withdrawnAt')$keys$;
begin
  select replace(pg_get_functiondef('public.dexter_branch_read_staff_compact(uuid,boolean)'::regprocedure),chr(13),'')
    into definition;
  -- Si otra migración ya la dejó con `withdrawnAt` (por ejemplo la de nómina), no hay nada que hacer.
  if position(withdraw_keys in definition)>0 then return; end if;
  if position(original_keys in definition)=0 then
    raise exception 'Unexpected staff compact view definition; inspect before applying AC-10';
  end if;
  execute replace(definition,original_keys,withdraw_keys);
end $migration$;
