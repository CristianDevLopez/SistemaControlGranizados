-- Una revisión obsoleta necesita otra lectura del local. El SQLSTATE 40001 provoca que
-- PostgREST reintente el mismo comando con la revisión antigua sin volver al gateway.
-- PT409 devuelve el conflicto al gateway, que vuelve a leer y recalcula hasta cinco veces.
-- Se conservan los errores de serialización reales y la comprobación previa del recibo.
do $migration$
declare
  target regprocedure;
  definition text;
  previous constant text := $old$raise exception 'REVISION_CONFLICT' using errcode='40001';$old$;
  replacement constant text := $new$raise exception 'REVISION_CONFLICT' using errcode='PT409';$new$;
begin
  foreach target in array array[
    'public.dexter_branch_commit(uuid,bigint,jsonb,jsonb,jsonb)'::regprocedure,
    'private.branch_commit_validated_state(uuid,bigint,jsonb,jsonb,jsonb)'::regprocedure
  ] loop
    definition := pg_get_functiondef(target);
    if cardinality(string_to_array(definition, previous)) <> 2 then
      raise exception 'Revisar el control de revisión de % antes de migrar', target;
    end if;
    execute replace(definition, previous, replacement);
  end loop;
end
$migration$;
