-- El turno es de la persona, no del equipo. Con conexión, el cajero del turno cobra, responde el arqueo
-- y compra en efectivo desde cualquiera de sus equipos activos. Sin conexión, solo desde el equipo
-- donde se abrió el turno. Las demás comprobaciones de local, equipo activo, rol y turno se conservan.
do $migration$
declare
  definition text;
  payment_guard constant text := $old$or (role_name='admin' and (p_command#>>'{payload,offline}') is distinct from 'true')$old$;
  purchase_guard constant text := $old$and s.data->>'deviceId'=device::text and d.active
          and (d.is_primary or d.register_authorized_by is not null)$old$;
begin
  select replace(pg_get_functiondef('private.branch_commit_validated_state(uuid,bigint,jsonb,jsonb,jsonb)'::regprocedure),chr(13),'')
    into definition;
  if position(payment_guard in definition)=0 or position(purchase_guard in definition)=0 then
    raise exception 'Revisar la validación de caja antes de migrar';
  end if;
  definition := replace(definition, payment_guard, $new$or ((role_name='admin' or d.user_id=actor)
          and (p_command#>>'{payload,offline}') is distinct from 'true')
        or s.data->>'deviceId'=device::text$new$);
  definition := replace(definition, purchase_guard, $new$and d.active
          and (s.data->>'deviceId'=device::text or d.user_id=actor)$new$);
  execute definition;
end
$migration$;
