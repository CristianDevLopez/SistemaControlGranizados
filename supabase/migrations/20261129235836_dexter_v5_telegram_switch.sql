-- Keep the aggregate egress implementation and intercept only disabled Telegram work.
alter function public.dexter_branch_security(uuid,text,jsonb) rename to dexter_branch_security_v5_base;
create function public.dexter_branch_security(p_branch uuid,p_action text,p_payload jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
begin
  if p_action='telegram_branches' then
    return (select coalesce(jsonb_agg(jsonb_build_object('id',branch_id,'legacy',branch_id=private.legacy_branch())),'[]')
      from public.settings where data->>'v4Enabled'='true' and coalesce(data#>>'{v4,telegram,enabled}','true')='true');
  end if;
  if p_action in ('notifications_claim','telegram_resolutions','notification_retry','telegram_prepare','telegram_context')
    and exists(select 1 from public.settings where branch_id=p_branch and data#>>'{v4,telegram,enabled}'='false') then
    if p_action in ('notifications_claim','telegram_resolutions') then return '[]'::jsonb; end if;
    if p_action in ('notification_retry','telegram_prepare') then return jsonb_build_object('ok',true,'disabled',true); end if;
    if p_action='telegram_context' then return jsonb_build_object('disabled',true); end if;
  end if;
  return public.dexter_branch_security_v5_base(p_branch,p_action,p_payload);
end $$;
revoke all on function public.dexter_branch_security(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.dexter_branch_security(uuid,text,jsonb) to service_role;
-- This private trigger needs the database owner's access to the scheduler table.
-- Settings can only be written through the authorized server gateway.
create function private.dexter_telegram_scheduler_switch() returns trigger
language plpgsql security definer set search_path='' as $$
declare enabled boolean;
begin
  if to_regclass('cron.job') is null then return new; end if;
  perform pg_advisory_xact_lock(639257001);
  select exists(select 1 from public.settings where data->>'v4Enabled'='true'
    and coalesce(data#>>'{v4,telegram,enabled}','true')='true') into enabled;
  execute 'update cron.job set active=$1 where jobname=''dexter-v4-minute'' and active is distinct from $1' using enabled;
  return new;
end $$;
revoke all on function private.dexter_telegram_scheduler_switch() from public,anon,authenticated;
create trigger dexter_telegram_scheduler_switch after update of data on public.settings
for each row when ((old.data#>>'{v4,telegram,enabled}') is distinct from (new.data#>>'{v4,telegram,enabled}'))
execute function private.dexter_telegram_scheduler_switch();
