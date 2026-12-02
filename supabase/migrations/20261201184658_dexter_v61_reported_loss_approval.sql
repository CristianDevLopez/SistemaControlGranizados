-- A structured report is already a proposal by its reporter. One independent
-- administrator approves it; legacy damage requests retain their existing path.
-- No business rows are rewritten by this compatible migration.
do $migration$
declare
  definition text;
  original_guard text := $guard$and data->>'type'='damage'
    )) then$guard$;
  independent_guard text := $guard$and data->>'type'='damage'
        and jsonb_typeof(data->'reportedLoss') is distinct from 'object'
    )) then$guard$;
  anchor text := $anchor$  if revision_now is distinct from p_revision then raise exception 'REVISION_CONFLICT' using errcode='40001'; end if;$anchor$;
  validation text := $validation$
  if operation='resolve_request' then
    select data into pending from public.requests
      where branch_id=p_branch and id=(payload->>'requestId')::uuid;
    if jsonb_typeof(pending->'reportedLoss')='object' then
      if private.branch_role(p_branch,actor) is distinct from 'admin'
        or pending->>'by'=actor::text or payload->'offline'='true'::jsonb then
        raise exception 'La pérdida requiere otro administrador con conexión' using errcode='42501';
      end if;
      select request into resolved from jsonb_array_elements(p_state->'requests') request
        where request->>'id'=pending->>'id';
      if pending->>'status' is distinct from 'pending'
        or jsonb_typeof(payload->'approve') is distinct from 'boolean'
        or resolved is null
        or resolved->>'status' is distinct from (case when payload->'approve'='true'::jsonb then 'approved' else 'rejected' end)
        or resolved->>'reviewedBy' is distinct from actor::text
        or resolved->>'reviewedAt' is null
        or (resolved-'status'-'reviewedBy'-'reviewedAt') is distinct from (pending-'status'-'reviewedBy'-'reviewedAt') then
        raise exception 'El reporte original debe conservarse y resolverse una sola vez' using errcode='42501';
      end if;
      if jsonb_typeof(pending#>'{reportedLoss,components}') is distinct from 'object'
        or pending#>'{reportedLoss,components}'='{}'::jsonb then
        raise exception 'La pérdida no tiene componentes válidos' using errcode='42501';
      end if;
      if payload->'approve'='true'::jsonb then
        if exists(select 1 from jsonb_each(pending#>'{reportedLoss,components}') component
          where (component.value#>>'{}')::numeric<=0
            or (select count(*) from jsonb_array_elements(p_state->'stock') movement
                where movement->>'eventId'=p_command->>'id' and movement->>'article'=component.key
                  and movement->>'referenceId'=pending->>'id' and movement->>'reason'='reported_loss'
                  and (movement->>'quantity')::numeric=-(component.value#>>'{}')::numeric)<>1)
          or exists(select 1 from jsonb_array_elements(p_state->'stock') movement
            where movement->>'eventId'=p_command->>'id' and
              (movement->>'reason' is distinct from 'reported_loss'
               or movement->>'referenceId' is distinct from pending->>'id'
               or not (pending#>'{reportedLoss,components}' ? (movement->>'article'))
               or movement->>'by' is distinct from actor::text
               or (movement->>'quantity')::numeric is distinct from -((pending#>'{reportedLoss,components}')->>(movement->>'article'))::numeric)) then
          raise exception 'Los movimientos deben coincidir con los componentes aprobados' using errcode='42501';
        end if;
      elsif exists(select 1 from jsonb_array_elements(p_state->'stock') movement where movement->>'eventId'=p_command->>'id') then
        raise exception 'Rechazar una pérdida no mueve inventario' using errcode='42501';
      end if;
    end if;
  end if;
$validation$;
begin
  select replace(pg_get_functiondef('public.dexter_branch_commit(uuid,bigint,jsonb,jsonb,jsonb)'::regprocedure),chr(13),'') into definition;
  original_guard:=replace(original_guard,chr(13),'');
  independent_guard:=replace(independent_guard,chr(13),'');
  anchor:=replace(anchor,chr(13),'');
  validation:=replace(validation,chr(13),'');
  if position(original_guard in definition)=0 or position(anchor in definition)=0 then
    raise exception 'Unexpected commit approval definition; inspect before applying v6.1';
  end if;
  definition:=replace(definition,original_guard,independent_guard);
  definition:=replace(definition,anchor,anchor||validation);
  execute definition;
end $migration$;
