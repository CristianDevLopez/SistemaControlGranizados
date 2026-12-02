-- Temporary staff PINs must be replaced by the employee at first login.
alter table private.staff_credentials
  add column if not exists requires_pin_change boolean not null default false;

alter function public.dexter_branch_security(uuid,text,jsonb) set schema private;
alter function private.dexter_branch_security(uuid,text,jsonb) rename to branch_security_before_pin_change;

create function public.dexter_branch_security(p_branch uuid,p_action text,p_payload jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare result jsonb;
begin
  if p_action='staff_pin_status' then
    return jsonb_build_object(
      'requiresPinChange',
      coalesce((select s.requires_pin_change from private.staff_credentials s where s.user_id=(p_payload->>'userId')::uuid),false)
    );
  end if;
  if p_action='staff_get' then
    result:=private.branch_security_before_pin_change(p_branch,p_action,p_payload);
    if result is null or result='null'::jsonb then return result; end if;
    return result || jsonb_build_object(
      'requiresPinChange',
      coalesce((select s.requires_pin_change from private.staff_credentials s where s.user_id=(result->>'userId')::uuid),false)
    );
  end if;
  if p_action='staff_set' then
    result:=private.branch_security_before_pin_change(p_branch,p_action,p_payload);
    update private.staff_credentials s
      set requires_pin_change=coalesce((p_payload->>'requiresPinChange')::boolean,false)
      where s.user_id=(p_payload->>'userId')::uuid;
    return result;
  end if;
  return private.branch_security_before_pin_change(p_branch,p_action,p_payload);
end $$;
revoke all on function public.dexter_branch_security(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.dexter_branch_security(uuid,text,jsonb) to service_role;
