create table private.order_edit_leases(
  branch_id uuid not null,order_id uuid not null,device_id uuid not null,actor_id uuid not null,
  expires_at timestamptz not null,primary key(branch_id,order_id)
);
create index order_edit_leases_expiry on private.order_edit_leases(branch_id,expires_at);
alter table private.order_edit_leases enable row level security;
revoke all on private.order_edit_leases from public,anon,authenticated;
grant all on private.order_edit_leases to service_role;
alter function public.dexter_branch_security(uuid,text,jsonb) set schema private;
alter function private.dexter_branch_security(uuid,text,jsonb) rename to branch_security_before_order_leases;
create function public.dexter_branch_security(p_branch uuid,p_action text,p_payload jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare device uuid; actor uuid; target uuid; action text; data jsonb; changed integer; owner text;
begin
  if p_action='sync_conflict_notice' then
    select r.data into data from public.requests r where r.branch_id=p_branch and r.id=(p_payload->>'id')::uuid and r.data->>'type'='sync';
    if data is null then return jsonb_build_object('ok',true); end if;
    return private.branch_security_before_order_leases(p_branch,'telegram_prepare',jsonb_build_object('notices',jsonb_build_array(jsonb_build_object(
      'id',p_payload->>'id','key','sync:'||(p_payload->>'id'),'type','sincronizacion','at',now(),'referenceId',p_payload->>'id',
      'text','Operación que no se guardó: '||case data#>>'{originalCommand,type}' when 'pay' then 'cobro' when 'update_order' then 'edición de pedido' when 'create_order' then 'pedido nuevo' when 'cancel_order' then 'cancelación' else 'operación de caja' end||
        coalesce(' · Monto $'||(data#>>'{originalCommand,payload,expectedTotal}'),'')||'. Revisar y conciliar en Dexter.'
    ))));
  end if;
  if p_action<>'order_lease' then return private.branch_security_before_order_leases(p_branch,p_action,p_payload); end if;
  device:=(p_payload->>'deviceId')::uuid;actor:=(p_payload->>'actorId')::uuid;target:=(p_payload->>'orderId')::uuid;
  action:=p_payload->>'action';
  if action='release' then
    delete from private.order_edit_leases where branch_id=p_branch and order_id=target and device_id=device;
    return jsonb_build_object('allowed',true);
  end if;
  if action='check' then
    return jsonb_build_object('allowed',not exists(select 1 from private.order_edit_leases
      where branch_id=p_branch and order_id=target and device_id<>device and expires_at>now()));
  end if;
  if action<>'acquire' or actor is null or device is null then raise exception 'Invalid order lease'; end if;
  select o.data into data from public.orders o where o.branch_id=p_branch and o.id=target;
  if data is not null and data->>'status'<>'open' then return jsonb_build_object('allowed',true); end if;
  if data->>'cashHandoff'='draft' and data->>'sellerId'<>actor::text then
    return jsonb_build_object('allowed',false,'owner','La persona que está tomando el pedido');
  end if;
  delete from private.order_edit_leases where branch_id=p_branch and expires_at<now() and order_id<>target;
  insert into private.order_edit_leases values(p_branch,target,device,actor,now()+interval '90 seconds')
    on conflict(branch_id,order_id) do update set actor_id=excluded.actor_id,device_id=excluded.device_id,expires_at=excluded.expires_at
    where private.order_edit_leases.expires_at<=now() or private.order_edit_leases.device_id=device;
  get diagnostics changed=row_count;
  select p.name into owner from private.order_edit_leases l join public.profiles p on p.id=l.actor_id
    where l.branch_id=p_branch and l.order_id=target;
  return jsonb_build_object('allowed',changed=1,'owner',coalesce(owner,'Otro equipo'));
end $$;
revoke all on function public.dexter_branch_security(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.dexter_branch_security(uuid,text,jsonb) to service_role;
