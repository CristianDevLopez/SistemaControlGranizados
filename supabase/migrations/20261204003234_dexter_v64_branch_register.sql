-- El equipo pertenece al local. Los celulares y equipos principales anteriores conservan su titular.
alter table public.devices alter column user_id drop not null;
alter table public.devices add column register_authorized_by uuid references public.profiles(id);
alter table public.devices add constraint dexter_device_registration_kind check (
  (register_authorized_by is null and user_id is not null) or
  (register_authorized_by is not null and user_id is null and not is_primary)
);

create table private.register_sessions (
  device_id uuid primary key references public.devices(id) on delete cascade,
  user_id uuid not null references public.profiles(id),
  session_id uuid not null,
  pin_hash text not null
);
alter table private.register_sessions enable row level security;
revoke all on private.register_sessions from public,anon,authenticated;
grant select,insert,update,delete on private.register_sessions to service_role;

create function private.register_session_active(p_branch uuid,p_device uuid,p_user uuid,p_session text)
returns boolean language sql stable security invoker set search_path='' as $$
  select exists (
    select 1 from private.register_sessions s
    join public.devices d on d.id=s.device_id
    join private.staff_credentials c on c.user_id=s.user_id and c.pin_hash=s.pin_hash
    join private.branches b on b.id=d.branch_id and b.status='active'
    where d.id=p_device and d.branch_id=p_branch and d.active
      and d.register_authorized_by is not null and s.user_id=p_user and s.session_id::text=p_session
      and private.branch_role(p_branch,p_user)='encargado'
      and not exists (
        select 1 from private.branch_members m
        where m.branch_id=p_branch and m.user_id=p_user and m.permissions->'shifts'='false'::jsonb
      )
  )
$$;
revoke all on function private.register_session_active(uuid,uuid,uuid,text) from public,anon,authenticated;
grant execute on function private.register_session_active(uuid,uuid,uuid,text) to service_role;

alter function public.dexter_branch_security(uuid,text,jsonb) set schema private;
alter function private.dexter_branch_security(uuid,text,jsonb) rename to branch_security_before_register;
revoke all on function private.branch_security_before_register(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function private.branch_security_before_register(uuid,text,jsonb) to service_role;

create function public.dexter_branch_security(p_branch uuid,p_action text,p_payload jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  actor uuid;
  device uuid;
  auth_session uuid;
  hash text;
  equipment public.devices;
begin
  if p_action not in ('register_enroll','register_bind','register_verify','register_release') then
    return private.branch_security_before_register(p_branch,p_action,p_payload);
  end if;

  actor := (p_payload->>'userId')::uuid;
  device := (p_payload->>'deviceId')::uuid;
  if p_action='register_verify' then
    return jsonb_build_object(
      'ok',private.register_session_active(p_branch,device,actor,p_payload->>'sessionId'),
      'requiresPinChange',coalesce((select requires_pin_change from private.staff_credentials where user_id=actor),false)
    );
  end if;

  -- El cambio de sesión y la apertura/cierre se ordenan con el mismo bloqueo del local.
  perform 1 from private.branch_runtime where branch_id=p_branch for update;
  select * into equipment from public.devices where id=device and branch_id=p_branch;
  if p_action='register_release' then
    delete from private.register_sessions where device_id=equipment.id and user_id=actor
      and session_id=(p_payload->>'sessionId')::uuid;
    return '{"ok":true}';
  end if;
  if not exists(select 1 from private.branches where id=p_branch and status='active') then
    return '{"ok":false}';
  end if;
  if p_action='register_enroll' then
    if private.branch_role(p_branch,actor) is distinct from 'admin' then return '{"ok":false}'; end if;
    if equipment.id is not null then
      return jsonb_build_object('ok',equipment.register_authorized_by is not null and
        equipment.active and equipment.token_hash=p_payload->>'tokenHash');
    end if;
    if exists(select 1 from public.shifts where branch_id=p_branch and data->>'status' in ('open','provisional')) then
      return '{"ok":false,"shiftOpen":true}';
    end if;
    insert into public.devices(id,branch_id,register_authorized_by,name,token_hash,last_seen)
      values(device,p_branch,actor,'Caja del local',p_payload->>'tokenHash',now())
      on conflict(id) do nothing;
    if found then
      perform public.dexter_branch_audit(p_branch,actor,device,'register_local_cash','Caja del local');
      return '{"ok":true}';
    end if;
    return '{"ok":false}';
  end if;

  auth_session := (p_payload->>'sessionId')::uuid;
  if equipment.register_authorized_by is null or not equipment.active or
     equipment.token_hash is distinct from p_payload->>'tokenHash' or auth_session is null or
     private.branch_role(p_branch,actor) is distinct from 'encargado' or exists (
       select 1 from private.branch_members
       where branch_id=p_branch and user_id=actor and permissions->'shifts'='false'::jsonb
     ) then
    return '{"ok":false}';
  end if;
  select c.pin_hash into hash from private.staff_credentials c
    where c.user_id=actor and c.pin_hash=p_payload->>'pinHash' for share;
  if hash is null then return '{"ok":false}'; end if;
  if exists (
    select 1 from public.shifts where branch_id=p_branch and data->>'deviceId'=device::text
      and data->>'status' in ('open','provisional') and data->>'cashierId'<>actor::text
  ) then
    return '{"ok":false,"shiftOpen":true}';
  end if;
  insert into private.register_sessions(device_id,user_id,session_id,pin_hash)
    values(device,actor,auth_session,hash)
    on conflict(device_id) do update set user_id=excluded.user_id,session_id=excluded.session_id,
      pin_hash=excluded.pin_hash;
  update public.devices set last_seen=now() where id=device;
  return '{"ok":true}';
end
$$;
revoke all on function public.dexter_branch_security(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.dexter_branch_security(uuid,text,jsonb) to service_role;

create function private.revoke_register_session() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  delete from private.register_sessions where device_id=new.id;
  return new;
end
$$;
revoke all on function private.revoke_register_session() from public,anon,authenticated;
grant execute on function private.revoke_register_session() to service_role;
create trigger dexter_revoke_register_session after update of active on public.devices
for each row when (old.active and not new.active and new.register_authorized_by is not null)
execute function private.revoke_register_session();

-- Validación dentro de la transacción de cada comando, incluso si hubo relevo después de la validación HTTP.
-- El identificador de sesión queda fuera de los recibos y de las operaciones de negocio.
do $migration$
declare
  definition text;
  access_guard text := '(user_id=actor or role_name=''admin'')';
  payment_guard text := '(d.is_primary and s.data->>''deviceId''=device::text)';
  receipt_command text := ',actor,device,p_command,p_result,rev,p_branch)';
begin
  select pg_get_functiondef('private.branch_commit_validated_state(uuid,bigint,jsonb,jsonb,jsonb)'::regprocedure)
    into definition;
  if position(access_guard in definition)=0 or position(payment_guard in definition)=0 or
     position(receipt_command in definition)=0 then
    raise exception 'Cambió la validación de caja. Revisar la migración de Caja del local.';
  end if;
  definition := replace(definition,access_guard,$access$
    (case when register_authorized_by is null then user_id=actor or role_name='admin'
      else private.register_session_active(p_branch,device,actor,p_command->>'_registerSession') end)
  $access$);
  definition := replace(definition,payment_guard,$pay$
    ((d.is_primary or d.register_authorized_by is not null) and s.data->>'deviceId'=device::text)
  $pay$);
  definition := replace(definition,receipt_command,',actor,device,p_command-''_registerSession'',p_result,rev,p_branch)');
  execute definition;
end
$migration$;
