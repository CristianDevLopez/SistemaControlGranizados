-- Lectura de una sola foto para las rutas de fotos del gateway (subir, completar y ver). Antes cada
-- una leía el estado completo del local y el estado de subida de todas sus fotos para revisar una.
-- La foto sale igual que en el estado completo: la fila de public.attachments con su estado de
-- subida encima, como media_list. flavorImage indica si algún sabor del local la usa como imagen.
-- Las comprobaciones detienen la migración si esas lecturas cambiaron desde que se copiaron.
do $migration$
declare
  state_definition text;
begin
  select replace(pg_get_functiondef('public.dexter_branch_read_state(uuid)'::regprocedure),chr(13),'')
    into state_definition;
  if position($old$execute format('select coalesce(jsonb_agg(data order by updated_at,id),''[]''::jsonb) from public.%I where branch_id=$1',kind) into value using p_branch;$old$ in state_definition)=0
    or position($old$'flavors'$old$ in state_definition)=0
    or position($old$'attachments'$old$ in state_definition)=0 then
    raise exception 'Revisar dexter_branch_read_state antes de migrar';
  end if;
  if not exists (
    select 1 from pg_proc f join pg_namespace n on n.oid=f.pronamespace
    where n.nspname in ('public','private')
      and position($old$when 'media_list' then select coalesce(jsonb_agg(jsonb_build_object('id',attachment_id,'path',path,'sha256',sha256,'size',size,'mime',mime,'status','uploaded')),'[]'::jsonb) into result from private.media_uploads where attachment_id in(select id from public.attachments where branch_id=p_branch);$old$
        in replace(f.prosrc,chr(13),''))>0
  ) then
    raise exception 'Revisar media_list antes de migrar';
  end if;

  create function public.dexter_branch_attachment(p_branch uuid,p_id uuid) returns jsonb
  language sql stable security invoker set search_path='' as $fn$
    select jsonb_build_object(
      'attachment',a.data||coalesce((
        select jsonb_build_object('id',u.attachment_id,'path',u.path,'sha256',u.sha256,'size',u.size,'mime',u.mime,'status','uploaded')
        from private.media_uploads u where u.attachment_id=a.id),'{}'::jsonb),
      'flavorImage',exists(select 1 from public.flavors f where f.branch_id=p_branch and f.data->>'imageId'=a.id::text))
    from public.attachments a
    where a.branch_id=p_branch and a.id=p_id
  $fn$;

  revoke all on function public.dexter_branch_attachment(uuid,uuid) from public,anon,authenticated;
  grant execute on function public.dexter_branch_attachment(uuid,uuid) to service_role;
end
$migration$;
