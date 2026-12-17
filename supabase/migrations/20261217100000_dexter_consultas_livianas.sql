-- Lecturas puntuales para cada solicitud del gateway. Antes, cada sondeo de cada equipo traía el
-- equipo completo del local para validar a una sola persona, y cada sync con cambios traía todas las
-- fotos subidas del local para completar las pocas que cambiaron.
-- Las dos funciones devuelven exactamente la misma forma que dexter_branch_profiles y media_list.
-- Las comprobaciones detienen la migración si esas definiciones cambiaron desde que se copiaron.
do $migration$
declare
  profiles_definition text;
begin
  select replace(pg_get_functiondef('public.dexter_branch_profiles(uuid)'::regprocedure),chr(13),'')
    into profiles_definition;
  if position($old$jsonb_build_object('id',p.id,'name',p.name,'username',p.username,$old$ in profiles_definition)=0
    or position($old$'role',coalesce(private.branch_role(p_branch,p.id),m.role),'active',p.active and coalesce(m.active,true),$old$ in profiles_definition)=0
    or position($old$'permissions',coalesce(m.permissions,p.permissions,'{}'::jsonb))$old$ in profiles_definition)=0
    or position($old$from public.profiles p left join private.branch_members m on m.user_id=p.id and m.branch_id=p_branch$old$ in profiles_definition)=0
    or position($old$where m.user_id is not null or private.branch_role(p_branch,p.id) is not null$old$ in profiles_definition)=0 then
    raise exception 'Revisar dexter_branch_profiles antes de migrar';
  end if;
  if not exists (
    select 1 from pg_proc f join pg_namespace n on n.oid=f.pronamespace
    where n.nspname in ('public','private')
      and position($old$when 'media_list' then select coalesce(jsonb_agg(jsonb_build_object('id',attachment_id,'path',path,'sha256',sha256,'size',size,'mime',mime,'status','uploaded')),'[]'::jsonb) into result from private.media_uploads where attachment_id in(select id from public.attachments where branch_id=p_branch);$old$
        in replace(f.prosrc,chr(13),''))>0
  ) then
    raise exception 'Revisar media_list antes de migrar';
  end if;

  -- Una persona del local: el mismo elemento que devolvería dexter_branch_profiles, o null.
  create function public.dexter_branch_profile(p_branch uuid,p_user uuid) returns jsonb
  language sql stable security invoker set search_path='' as $fn$
    select jsonb_build_object('id',p.id,'name',p.name,'username',p.username,
      'role',coalesce(private.branch_role(p_branch,p.id),m.role),'active',p.active and coalesce(m.active,true),
      'permissions',coalesce(m.permissions,p.permissions,'{}'::jsonb))
    from public.profiles p left join private.branch_members m on m.user_id=p.id and m.branch_id=p_branch
    where p.id=p_user and (m.user_id is not null or private.branch_role(p_branch,p.id) is not null)
  $fn$;

  -- Estado de subida de algunas fotos del local: los mismos elementos que media_list.
  create function public.dexter_branch_media(p_branch uuid,p_ids uuid[]) returns jsonb
  language sql stable security invoker set search_path='' as $fn$
    select coalesce(jsonb_agg(jsonb_build_object('id',attachment_id,'path',path,'sha256',sha256,'size',size,'mime',mime,'status','uploaded')),'[]'::jsonb)
    from private.media_uploads
    where attachment_id=any(p_ids)
      and attachment_id in(select id from public.attachments where branch_id=p_branch and id=any(p_ids))
  $fn$;

  revoke all on function public.dexter_branch_profile(uuid,uuid),public.dexter_branch_media(uuid,uuid[])
    from public,anon,authenticated;
  grant execute on function public.dexter_branch_profile(uuid,uuid),public.dexter_branch_media(uuid,uuid[])
    to service_role;
end
$migration$;
