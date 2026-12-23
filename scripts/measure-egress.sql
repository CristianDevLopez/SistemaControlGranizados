-- Comparar solo con estadísticas continuas y el mismo arranque de PostgreSQL.
-- packed_reads ya forma parte de full_reads, que conserva la serie histórica.
select jsonb_build_object(
  'at',now(),
  'server_started_at',pg_postmaster_start_time(),
  'stats_reset',(select stats_reset from pg_stat_statements_info),
  'full_reads',(select coalesce(sum(calls),0) from extensions.pg_stat_statements
    where query like 'WITH pgrst_source%' and query like '%dexter_branch_read_state%'),
  'packed_reads',(select coalesce(sum(calls),0) from extensions.pg_stat_statements
    where query like 'WITH pgrst_source%' and query like '%dexter_branch_read_state_packed%'),
  'counter_reads',(select coalesce(sum(calls),0) from extensions.pg_stat_statements
    where query like 'WITH pgrst_source%' and query like '%dexter_branch_read_counter%'),
  'checkout_reads',(select coalesce(sum(calls),0) from extensions.pg_stat_statements
    where query like 'WITH pgrst_source%' and query like '%dexter_branch_read_checkout%'),
  'staff_view_reads',(select coalesce(sum(calls),0) from extensions.pg_stat_statements
    where query like 'WITH pgrst_source%' and query like '%dexter_branch_read_staff_view%'),
  'delta_reads',(select coalesce(sum(calls),0) from extensions.pg_stat_statements
    where query like 'WITH pgrst_source%' and query like '%dexter_branch_read_delta%'),
  'orders',(select count(*) from public.orders),
  'orders_today',(select count(*) from public.orders
    where ((data->>'createdAt')::timestamptz at time zone 'America/Bogota')::date=(now() at time zone 'America/Bogota')::date),
  'database_bytes',pg_database_size(current_database()),
  'evidence_objects',(select count(*) from storage.objects where bucket_id='evidence'),
  'evidence_bytes',(select coalesce(sum((metadata->>'size')::bigint),0) from storage.objects where bucket_id='evidence'),
  'telegram_job_active',(select bool_or(active) from cron.job where jobname='dexter-v4-minute'),
  'scheduler',(select jsonb_agg(t) from (
    select status_code,count(*) as responses,max(created) as last_response
    from net._http_response where created>now()-interval '10 minutes' group by status_code
  )t)
) as measurement;
