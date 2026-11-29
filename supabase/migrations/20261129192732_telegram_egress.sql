create table private.telegram_forecast_cache(branch_id uuid primary key, fingerprint text not null);
revoke all on private.telegram_forecast_cache from public,anon,authenticated;
grant all on private.telegram_forecast_cache to service_role;

create or replace function public.dexter_branch_security(p_branch uuid,p_action text,p_payload jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare result jsonb; item record; scheduled timestamptz; changed boolean:=false; affected integer; cfg jsonb; stamp timestamptz; day text; forecast_key text; forecast jsonb; summary boolean; state jsonb;
begin
  if p_action='telegram_settings' then
    return (select data from public.settings where branch_id=p_branch limit 1);
  elsif p_action='telegram_context' then
    stamp:=coalesce((p_payload->>'at')::timestamptz,now());
    day:=(stamp at time zone 'America/Bogota')::date::text;
    select data into cfg from public.settings where branch_id=p_branch limit 1;
    -- The key tracks only forecast inputs, independent of notification delivery revisions.
    select md5(day||cfg::text||coalesce(string_agg(source||id::text||data::text,',' order by source,id),''))
      into forecast_key from (
        select 'stock' as source,id,data from public.stock where branch_id=p_branch
        union all select 'counts',id,data from public.counts where branch_id=p_branch
        union all select 'flavors',id,data from public.flavors where branch_id=p_branch
        union all select 'sizes',id,data from public.sizes where branch_id=p_branch
      ) inputs;
    state:=jsonb_build_object('settings',jsonb_build_array(cfg));
    if not exists(select 1 from private.telegram_forecast_cache where branch_id=p_branch and telegram_forecast_cache.fingerprint=forecast_key) then
      state:=state||jsonb_build_object(
        'flavors',(select coalesce(jsonb_agg(data order by updated_at,id),'[]') from public.flavors where branch_id=p_branch),
        'sizes',(select coalesce(jsonb_agg(data order by updated_at,id),'[]') from public.sizes where branch_id=p_branch));
      with baseline as materialized (
        select data from public.counts where branch_id=p_branch and id::text=cfg#>>'{rehearsalBaseline,countId}'
      ), movements as materialized (
        select data from public.stock where branch_id=p_branch
      ), balances as (
        select key as article,value::text::numeric as quantity from baseline cross join lateral jsonb_each(data->'items')
        union all
        select data->>'article',(data->>'quantity')::numeric from movements
        where not (exists(select 1 from baseline where baseline.data->'items' ? (movements.data->>'article'))
          and ((data->>'at')::timestamptz <= (cfg#>>'{rehearsalBaseline,at}')::timestamptz
            or (data->>'referenceId'=cfg#>>'{rehearsalBaseline,countId}' and data->>'reason'='audit_adjustment')))
      ), totals as (
        select article,sum(quantity) as quantity from balances group by article
      ), consumption as (
        select data->>'article' as article,data->>'reason' as reason,min(data->>'at') as at,sum((data->>'quantity')::numeric) as quantity
        from movements where (data->>'quantity')::numeric<0
          and data->>'reason' in('delivery','candy_sale','merma_served','closing_sale','open_supply','open_package','open_bag')
          and (data->>'at')::timestamptz >= (day||'T12:00:00Z')::timestamptz-interval '28 days'
        group by data->>'article',data->>'reason',((data->>'at')::timestamptz at time zone 'America/Bogota')::date
      ) select jsonb_build_object(
        'balances',(select coalesce(jsonb_object_agg(article,quantity),'{}') from totals),
        'consumption',(select coalesce(jsonb_agg(jsonb_build_object('article',article,'reason',reason,'at',at,'quantity',quantity)),'[]') from consumption)) into forecast;
    end if;
    summary:=to_char(stamp at time zone 'America/Bogota','HH24:MI')>=coalesce(cfg#>>'{v4,telegram,dailyTime}','22:00')
      and not exists(select 1 from private.telegram_once where branch_id=p_branch and dedup_key='resumen:'||day);
    if summary then
      state:=state||jsonb_build_object(
        'orders',(select coalesce(jsonb_agg(data),'[]') from public.orders where branch_id=p_branch and data->>'status'='paid'
          and (coalesce(data->>'paidAt',data->>'createdAt')::timestamptz at time zone 'America/Bogota')::date=day::date),
        'payments',(select coalesce(jsonb_agg(p.data),'[]') from public.payments p join public.orders o on o.id::text=p.data->>'orderId' and o.branch_id=p.branch_id
          where p.branch_id=p_branch and o.data->>'status'='paid'
          and (coalesce(o.data->>'paidAt',o.data->>'createdAt')::timestamptz at time zone 'America/Bogota')::date=day::date),
        'expenses',(select coalesce(jsonb_agg(data),'[]') from public.expenses where branch_id=p_branch and (data->>'status'='pending'
          or (data->>'status'='approved' and ((data->>'at')::timestamptz at time zone 'America/Bogota')::date=day::date))),
        'requests',(select coalesce(jsonb_agg(jsonb_build_object('status','pending')),'[]') from public.requests where branch_id=p_branch and data->>'status'='pending'),
        'shifts',(select coalesce(jsonb_agg(data),'[]') from public.shifts where branch_id=p_branch and ((data->>'closedAt')::timestamptz at time zone 'America/Bogota')::date=day::date),
        'counts',(select coalesce(jsonb_agg(c.data),'[]') from public.counts c where c.branch_id=p_branch and exists(select 1 from public.shifts s where s.branch_id=p_branch
          and ((s.data->>'closedAt')::timestamptz at time zone 'America/Bogota')::date=day::date and c.id::text=coalesce(s.data#>>'{closingReview,countId}',s.data->>'closingCountId'))),
        'locations',(select coalesce(jsonb_agg(data),'[]') from public.locations where branch_id=p_branch));
    end if;
    return jsonb_build_object('state',state,'forecast',forecast,'forecastKey',case when forecast is not null then forecast_key end,'summary',summary);
  elsif p_action='telegram_branches' then
    return (select coalesce(jsonb_agg(jsonb_build_object('id',branch_id,'legacy',branch_id=private.legacy_branch())),'[]') from public.settings where (data->>'v4Enabled')::boolean=true);
  elsif p_action='notifications_claim' then
    insert into private.notification_dispatch(id)
      select id from public.notifications where branch_id=p_branch on conflict do nothing;
    update private.notification_dispatch d set status='failed',last_error=coalesce(last_error,'Se agotaron los cinco intentos.')
      where d.id in(select id from public.notifications where branch_id=p_branch)
        and d.status='pending' and d.attempts>=5 and d.lease_until<now();
    with candidates as (
      select d.id, coalesce(n.data#>>'{resolved,eventId}','') as event_id from private.notification_dispatch d join public.notifications n on n.id=d.id
      where n.branch_id=p_branch and d.status='pending' and d.attempts<5
        and (n.data->>'at')::timestamptz >= coalesce((select (data#>>'{rehearsalBaseline,at}')::timestamptz from public.settings where branch_id=p_branch limit 1),'-infinity'::timestamptz)
        and (d.lease_until is null or d.lease_until<now())
      order by n.data->>'at',d.id limit 10 for update of d skip locked
    ), claimed as (
      update private.notification_dispatch d set lease_until=now()+interval '3 minutes',attempts=d.attempts+1
      from candidates c where d.id=c.id returning d.id,d.attempts
    ) select coalesce(jsonb_agg(n.data||jsonb_build_object('attempts',c.attempts)),'[]') into result
      from claimed c join public.notifications n on n.id=c.id;
    return result;
  elsif p_action='notification_finish' then
    update private.notification_dispatch d set
      status=case when (p_payload->>'ok')::boolean then 'sent' when d.attempts>=5 then 'failed' else 'pending' end,
      last_error=p_payload->>'error',
      lease_until=case when (p_payload->>'ok')::boolean then null else now()+make_interval(secs=>greatest(coalesce((p_payload->>'retryAfter')::integer,0),least(3600,30*power(2,d.attempts)::integer))) end,
      message_id=coalesce((p_payload->>'messageId')::bigint,d.message_id),chat_id=coalesce(p_payload->>'chatId',d.chat_id),
      sent_at=case when (p_payload->>'ok')::boolean then now() else d.sent_at end
      where d.id=(p_payload->>'id')::uuid and exists(select 1 from public.notifications n where n.id=d.id and n.branch_id=p_branch);
    if found then update private.branch_runtime set revision=revision+1 where branch_id=p_branch; end if;
    return '{}';
  elsif p_action='notification_defer' then
    update private.notification_dispatch d set attempts=greatest(0,attempts-1),lease_until=now()+interval '1 minute'
      where d.id=(p_payload->>'id')::uuid and d.id in(select id from public.notifications where branch_id=p_branch);
    return '{}';
  elsif p_action='notification_retry' then
    update private.notification_dispatch d set status=case when d.status='failed' then 'pending' else d.status end,attempts=case when d.status='failed' then 0 else d.attempts end,resolution_attempts=0,lease_until=null,last_error=null
      where (d.status='failed' or (d.status='sent' and not d.resolution_updated and d.resolution_attempts>=5)) and (p_payload->>'id' is null or d.id=(p_payload->>'id')::uuid)
        and d.id in(select id from public.notifications where branch_id=p_branch);
    if found then update private.branch_runtime set revision=revision+1 where branch_id=p_branch; end if;
    return '{}';
  elsif p_action='notification_status' then
    return (select coalesce(jsonb_agg(jsonb_build_object('id',d.id,'status',case when d.status='sent' and not d.resolution_updated and d.resolution_attempts>=5 then 'failed' else d.status end,'attempts',d.attempts,'lastError',d.last_error,'messageId',d.message_id,'chatId',d.chat_id)),'[]')
      from private.notification_dispatch d join public.notifications n on n.id=d.id where n.branch_id=p_branch);
  elsif p_action='telegram_slot' then
    insert into private.telegram_rate(chat_id) values(p_payload->>'chatId') on conflict do nothing;
    select greatest(next_at,now()) into scheduled from private.telegram_rate where chat_id=p_payload->>'chatId' for update;
    if scheduled>now()+interval '30 seconds' then return jsonb_build_object('allowed',false); end if;
    update private.telegram_rate set next_at=scheduled+interval '3100 milliseconds' where chat_id=p_payload->>'chatId';
    return jsonb_build_object('allowed',true,'delayMs',greatest(0,extract(epoch from scheduled-now())*1000)::integer);
  elsif p_action='telegram_prepare' then
    for item in select value from jsonb_array_elements(coalesce(p_payload->'notices','[]')) loop
      insert into private.telegram_once(branch_id,dedup_key) values(p_branch,item.value->>'key') on conflict do nothing;
      if found then
        changed:=true;
        insert into public.notifications(id,branch_id,data)
        values((item.value->>'id')::uuid,p_branch,(item.value-'key')||jsonb_build_object('status','pending','attempts',0,'channel','mermas'));
      end if;
    end loop;
    update public.requests r set data=jsonb_set(jsonb_set(r.data,'{merma,state}','"lost"'),'{merma,history}',
      coalesce(r.data#>'{merma,history}','[]')||jsonb_build_array(jsonb_build_object('by','system','at',now(),'notes','Cerrada automáticamente por plazo vencido')))
      where branch_id=p_branch and data#>>'{merma,state}' in('open','partial') and not coalesce((data#>>'{merma,superseded}')::boolean,false)
        and (data->>'at')::timestamptz < now()-make_interval(days=>coalesce((select (data#>>'{v4,lossDays}')::integer from public.settings where branch_id=p_branch limit 1),30));
    get diagnostics affected=row_count; changed:=changed or affected>0;
    delete from public.notifications n using private.notification_dispatch d where n.id=d.id and n.branch_id=p_branch and d.status='sent' and d.sent_at<now()-interval '90 days';
    get diagnostics affected=row_count; changed:=changed or affected>0;
    delete from private.notification_dispatch d where not exists(select 1 from public.notifications n where n.id=d.id);
    if changed then update private.branch_runtime set revision=revision+1 where branch_id=p_branch; end if;
    if p_payload->>'forecastKey' is not null then
      insert into private.telegram_forecast_cache(branch_id,fingerprint) values(p_branch,p_payload->>'forecastKey')
      on conflict(branch_id) do update set fingerprint=excluded.fingerprint;
    end if;
    return '{}';
  elsif p_action='telegram_expired_photos' then
    return (select coalesce(jsonb_agg(jsonb_build_object('id',u.attachment_id,'path',u.path)),'[]') from private.media_uploads u
      join public.attachments a on a.id=u.attachment_id and a.branch_id=p_branch
      where not exists(select 1 from public.expenses e where e.branch_id=p_branch and e.data->>'evidenceId'=u.attachment_id::text)
        and not exists(select 1 from public.shipments s where s.branch_id=p_branch and s.data->>'evidenceId'=u.attachment_id::text)
        and not exists(select 1 from public.transfers t where t.branch_id=p_branch and t.data->>'evidenceId'=u.attachment_id::text)
        and (
          exists(select 1 from public.requests r where r.branch_id=p_branch and r.data->>'type'='damage' and r.data->>'evidenceId'=u.attachment_id::text and (r.data->>'reviewedAt')::timestamptz<now()-interval '90 days')
          or exists(select 1 from public.receipts r cross join lateral jsonb_each(coalesce(r.data->'photos','{}')) ph
            where r.branch_id=p_branch and ph.value ? u.attachment_id::text and (r.data#>>array['reviewed',ph.key,'at'])::timestamptz<now()-interval '90 days')
        ));
  elsif p_action='telegram_photo_deleted' then
    delete from private.media_uploads where attachment_id=(p_payload->>'id')::uuid and attachment_id in(select id from public.attachments where branch_id=p_branch);
    update public.attachments set data=(data-'path')||jsonb_build_object('expiredAt',now(),'status','expired') where id=(p_payload->>'id')::uuid and branch_id=p_branch;
    if found then update private.branch_runtime set revision=revision+1 where branch_id=p_branch; end if;
    return '{}';
  elsif p_action='telegram_resolutions' then
    with candidates as (
      select d.id, coalesce(n.data#>>'{resolved,eventId}','') as event_id from private.notification_dispatch d join public.notifications n on n.id=d.id
      where n.branch_id=p_branch and d.status='sent' and n.data?'resolved' and d.message_id is not null
        and (not d.resolution_updated or coalesce(d.resolution_event_id,'')<>coalesce(n.data#>>'{resolved,eventId}','')) and (d.resolution_attempts<5 or coalesce(d.resolution_event_id,'')<>coalesce(n.data#>>'{resolved,eventId}','')) and (d.lease_until is null or d.lease_until<now())
      limit 5 for update of d skip locked
    ), claimed as (
      update private.notification_dispatch d set lease_until=now()+interval '3 minutes',
        resolution_attempts=case when coalesce(d.resolution_event_id,'')<>c.event_id then 1 else d.resolution_attempts+1 end,
        resolution_updated=false,
        resolution_reply_id=case when coalesce(d.resolution_event_id,'')<>c.event_id then null else d.resolution_reply_id end,
        resolution_event_id=c.event_id
        from candidates c where d.id=c.id returning d.*
    ) select coalesce(jsonb_agg(n.data||jsonb_build_object('messageId',d.message_id,'chatId',d.chat_id,'replyId',case when coalesce(d.resolution_event_id,'')=coalesce(n.data#>>'{resolved,eventId}','') then d.resolution_reply_id else null end)),'[]') into result
      from claimed d join public.notifications n on n.id=d.id;
    return result;
  elsif p_action='telegram_resolution_finish' then
    update private.notification_dispatch d set resolution_updated=coalesce((p_payload->>'ok')::boolean,false),
      resolution_reply_id=coalesce((p_payload->>'replyId')::bigint,d.resolution_reply_id),
      resolution_event_id=case when (p_payload->>'ok')::boolean then p_payload->>'eventId' else d.resolution_event_id end,
      lease_until=case when (p_payload->>'ok')::boolean then null else now()+interval '5 minutes' end,
      last_error=p_payload->>'error'
      where d.id=(p_payload->>'id')::uuid and d.id in(select id from public.notifications where branch_id=p_branch);
    if found then update private.branch_runtime set revision=revision+1 where branch_id=p_branch; end if;
    return '{}';
  end if;
  return private.branch_security_before_v4(p_branch,p_action,p_payload);
end $$;
revoke all on function public.dexter_branch_security(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.dexter_branch_security(uuid,text,jsonb) to service_role;
revoke all on function private.branch_security_before_v4(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function private.branch_security_before_v4(uuid,text,jsonb) to service_role;
