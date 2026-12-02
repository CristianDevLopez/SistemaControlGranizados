-- pg_cron's catalog is read-only to postgres on hosted Supabase. Use the
-- supported owner-checked API instead of UPDATE on cron.job. No business data changes.
create or replace function private.dexter_telegram_scheduler_switch() returns trigger
language plpgsql security definer set search_path='' as $$
declare enabled boolean; job_id bigint;
begin
  if to_regclass('cron.job') is null then return new; end if;
  perform pg_advisory_xact_lock(639257001);
  select exists(select 1 from public.settings where data->>'v4Enabled'='true'
    and coalesce(data#>>'{v4,telegram,enabled}','true')='true') into enabled;
  for job_id in execute 'select jobid from cron.job where jobname=''dexter-v4-minute'' and active is distinct from $1' using enabled loop
    execute 'select cron.alter_job($1, active := $2)' using job_id, enabled;
  end loop;
  return new;
end $$;
revoke all on function private.dexter_telegram_scheduler_switch() from public,anon,authenticated;
