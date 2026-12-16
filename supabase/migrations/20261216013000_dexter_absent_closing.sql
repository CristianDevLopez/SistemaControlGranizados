-- Cierre en ausencia: el admin que tomó el cierre del turno de un cajero ausente puede enviarlo,
-- pero no puede aprobarlo él mismo. El resto de comprobaciones del cierre se conservan.
do $migration$
declare
  definition text;
  submit_guard text := $old$    elsif shift_before->>'cashierId' is distinct from actor::text then
      raise exception 'CASHIER_REQUIRED' using errcode='42501';$old$;
  approve_guard text := $old$  if operation='approve_closing' and shift_before->>'cashierId'=actor::text then$old$;
begin
  select replace(pg_get_functiondef('public.dexter_branch_commit(uuid,bigint,jsonb,jsonb,jsonb)'::regprocedure),chr(13),'')
    into definition;
  if position(submit_guard in definition)=0 or position(approve_guard in definition)=0 then
    raise exception 'Revisar la validación del cierre antes de migrar';
  end if;
  definition := replace(definition, submit_guard, $new$    elsif shift_before->>'cashierId' is distinct from actor::text and not (
        private.branch_role(p_branch,actor)='admin'
        and shift_before#>>'{absentClosing,by}'=actor::text
      ) then
      raise exception 'CASHIER_REQUIRED' using errcode='42501';$new$);
  definition := replace(definition, approve_guard, $new$  if operation='approve_closing' and (shift_before->>'cashierId'=actor::text
      or shift_before#>>'{absentClosing,by}'=actor::text) then$new$);
  execute definition;
end
$migration$;
