-- Aggregate diagnostics only. Compare counters only while stats_reset is unchanged.
select jsonb_build_object(
  'at',now(),
  'stats_reset',(select stats_reset from pg_stat_statements_info),
  'full_reads',(select coalesce(sum(calls),0) from extensions.pg_stat_statements
    where query like 'WITH pgrst_source%' and query like '%dexter_branch_read_state%'),
  'counter_reads',(select coalesce(sum(calls),0) from extensions.pg_stat_statements
    where query like 'WITH pgrst_source%' and query like '%dexter_branch_read_counter%'),
  'orders',(select count(*) from public.orders),
  'orders_today',(select count(*) from public.orders
    where ((data->>'createdAt')::timestamptz at time zone 'America/Bogota')::date=(now() at time zone 'America/Bogota')::date),
  'database_bytes',pg_database_size(current_database()),
  'scheduler',(select jsonb_agg(t) from (
    select status_code,count(*) as responses,max(created) as last_response
    from net._http_response where created>now()-interval '10 minutes' group by status_code
  )t)
) as measurement;
