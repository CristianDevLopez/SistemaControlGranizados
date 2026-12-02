-- A cashier may trigger only a due audit already authorized by an administrator.
-- Keep all manual audit creation and every other administrator operation restricted.
do $migration$
declare
  definition text;
  guard text := $guard$and role_name<>'admin' then raise exception 'ADMIN_REQUIRED' using errcode='42501'; end if;$guard$;
  replacement text := $guard$and role_name<>'admin' then
    if p_command->>'type'<>'start_audit'
      or role_name<>'encargado'
      or p_command#>>'{payload,activateScheduled}' is distinct from 'true'
      or p_command#>>'{payload,offline}'='true'
      or not exists (
        select 1 from public.settings original
        cross join lateral jsonb_array_elements(p_state->'settings') candidate
        join public.shifts shift on shift.branch_id=p_branch
          and shift.data->>'status'='open' and shift.data->>'cashierId'=actor::text
        where original.branch_id=p_branch and candidate->>'id'=original.id::text
          and original.data#>>'{scheduledSurpriseAudit,id}'=p_command#>>'{payload,scheduleId}'
          and (original.data#>>'{scheduledSurpriseAudit,at}')::timestamptz<=statement_timestamp()
          and (original.data#>>'{scheduledSurpriseAudit,at}')::timestamptz<=(p_command->>'at')::timestamptz
          and private.branch_role(p_branch,(original.data#>>'{scheduledSurpriseAudit,by}')::uuid)='admin'
          and coalesce(original.data->>'auditId','')=''
          and not (candidate ? 'scheduledSurpriseAudit')
          and candidate->>'auditId'=candidate#>>'{auditRequest,id}'
          and candidate#>>'{auditRequest,shiftId}'=shift.id::text
          and candidate#>>'{auditRequest,by}'=original.data#>>'{scheduledSurpriseAudit,by}'
          and candidate#>>'{auditRequest,at}'=p_command->>'at'
          and candidate#>'{auditRequest,cash}'=original.data#>'{scheduledSurpriseAudit,selection,cash}'
          and candidate#>'{auditRequest,items}'=original.data#>'{scheduledSurpriseAudit,selection,items}'
          and candidate#>'{auditRequest,payments}'=original.data#>'{scheduledSurpriseAudit,selection,payments}'
          and (candidate-'scheduledSurpriseAudit'-'auditRequest'-'auditId')=
              (original.data-'scheduledSurpriseAudit'-'auditRequest'-'auditId')
      )
      or exists(select 1 from jsonb_array_elements(p_state->'stock') movement
        where movement->>'eventId'=p_command->>'id') then
      raise exception 'ADMIN_REQUIRED' using errcode='42501';
    end if;
  end if;$guard$;
begin
  select replace(pg_get_functiondef('private.branch_commit_validated_state(uuid,bigint,jsonb,jsonb,jsonb)'::regprocedure),chr(13),'') into definition;
  replacement:=replace(replacement,chr(13),'');
  if position(guard in definition)=0 then
    raise exception 'Unexpected audit authorization guard; inspect before applying v6.1';
  end if;
  execute replace(definition,guard,replacement);
end $migration$;
