-- Los clientes anteriores siguen proponiendo. Solo la asignación explícita de un
-- dispositivo individual ya activo puede saltar la votación, nunca la activación.
do $migration$
declare
  definition text;
  approval_guard text := $old$elsif operation='change_access' and payload->'active'='false'::jsonb then$old$;
  device_guard text := $old$if operation='change_access' and (access_after->'active' is distinct from 'false'::jsonb
        or access_after->'primary' is distinct from 'false'::jsonb) then$old$;
begin
  select pg_get_functiondef('public.dexter_branch_commit(uuid,bigint,jsonb,jsonb,jsonb)'::regprocedure)
    into definition;
  if position(approval_guard in definition)=0 or position(device_guard in definition)=0 then
    raise exception 'Revisar la validación de cambios de acceso antes de migrar';
  end if;
  definition := replace(definition, approval_guard, $new$
    elsif operation='change_access' and payload @> '{"kind":"device","primary":true,"assignNow":true}'::jsonb then
      if payload ?| array['active','role','permissions']
        or registered_change->>'kind' is distinct from 'change_access'
        or registered_change->>'access' is distinct from 'device'
        or registered_change#>>'{proposedBy,by}' is distinct from actor::text
        or registered_change#>>'{after,primaryDevice,id}' is distinct from payload->>'targetId'
        or registered_change->'votes' is distinct from '[]'::jsonb
        or not exists (select 1 from public.devices d where d.branch_id=p_branch
          and d.id=(payload->>'targetId')::uuid and d.active and not d.is_primary
          and d.register_authorized_by is null and not private.is_developer(d.user_id)) then
        raise exception 'Asignación de equipo principal inválida' using errcode='42501';
      end if;
    elsif operation='change_access' and payload->'active'='false'::jsonb then$new$);
  definition := replace(definition, device_guard, $new$
      if operation='change_access' and payload @> '{"kind":"device","primary":true,"assignNow":true}'::jsonb then
        if (access_after-'primaryDevice') is distinct from '{"active":true,"primary":true}'::jsonb then
          raise exception 'Solo se permite asignar el equipo principal' using errcode='42501';
        end if;
      elsif operation='change_access' and (access_after->'active' is distinct from 'false'::jsonb
        or access_after->'primary' is distinct from 'false'::jsonb) then$new$);
  -- Se conservan las comprobaciones de admin, local, revisión, principal anterior y turnos.
  execute definition;
end
$migration$;
