-- Revisioned deletion journal; private and service-only, like business state RPCs.
create table private.sync_deletions (
  branch_id uuid not null,
  collection text not null,
  entity_id uuid not null,
  revision bigint not null,
  primary key (branch_id, collection, entity_id)
);
alter table private.sync_deletions enable row level security;
revoke all on private.sync_deletions from public, anon, authenticated;
grant all on private.sync_deletions to service_role;
create index sync_deletions_revision on private.sync_deletions(branch_id, revision);
create function private.track_sync_deletion() returns trigger language plpgsql security invoker set search_path='' as $$
declare rev bigint;
begin
  update private.branch_runtime set revision=revision+1 where branch_id=old.branch_id returning revision into rev;
  insert into private.sync_deletions values(old.branch_id,tg_table_name,old.id,rev)
  on conflict(branch_id,collection,entity_id) do update set revision=excluded.revision;
  return old;
end $$;
revoke all on function private.track_sync_deletion() from public,anon,authenticated;
grant execute on function private.track_sync_deletion() to service_role;
do $$
declare tab text;
begin
 foreach tab in array array['settings','flavors','sizes','orders','payments','deliveries','stock','shifts','counts','shipments','receipts','expenses','locations','transfers','promotions','coupons','requests','goals','parameters','audit','notifications','packages','bags','attachments','outages'] loop
  execute format('create trigger sync_deletion after delete on public.%I for each row execute function private.track_sync_deletion()',tab);
 end loop;
end $$;
create function public.dexter_branch_read_sync(p_branch uuid,p_since bigint) returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare tab text; ids jsonb; changes jsonb:='{}'; result jsonb;
begin
 result:=public.dexter_branch_read_state(p_branch);
 foreach tab in array array['settings','flavors','sizes','orders','payments','deliveries','stock','shifts','counts','shipments','receipts','expenses','locations','transfers','promotions','coupons','requests','goals','parameters','audit','notifications','packages','bags','attachments','outages'] loop
  execute format('select coalesce(jsonb_agg(id),''[]'') from public.%I where branch_id=$1 and revision>$2',tab) into ids using p_branch,p_since;
  changes:=jsonb_set(changes,array[tab],ids);
 end loop;
 return result || jsonb_build_object('changedIds',changes,'deleted',coalesce((select jsonb_agg(jsonb_build_object('collection',collection,'id',entity_id)) from private.sync_deletions where branch_id=p_branch and revision>p_since),'[]'));
end $$;
revoke all on function public.dexter_branch_read_sync(uuid,bigint) from public,anon,authenticated;
grant execute on function public.dexter_branch_read_sync(uuid,bigint) to service_role;

-- Incremental raw rows for the process-local backend cache. Unlike read_sync,
-- this function never calls read_state; projections are enriched by the backend.
create function public.dexter_branch_read_delta(p_branch uuid,p_since bigint) returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare tab text; rows jsonb; changes jsonb:='{}'; rev bigint; deleted jsonb;
begin
 select revision into rev from private.branch_runtime where branch_id=p_branch;
 foreach tab in array array['settings','flavors','sizes','orders','payments','deliveries','stock','shifts','counts','shipments','receipts','expenses','locations','transfers','promotions','coupons','requests','goals','parameters','audit','notifications','packages','bags','attachments','outages'] loop
  execute format('select coalesce(jsonb_agg(data order by revision,id),''[]''::jsonb) from public.%I where branch_id=$1 and revision>$2',tab) into rows using p_branch,p_since;
  changes:=jsonb_set(changes,array[tab],rows);
 end loop;
 select coalesce(jsonb_agg(jsonb_build_object('collection',collection,'id',entity_id) order by revision,collection,entity_id),'[]'::jsonb)
   into deleted from private.sync_deletions where branch_id=p_branch and revision>p_since;
 return jsonb_build_object('revision',coalesce(rev,0),'changes',changes,'deleted',deleted);
end $$;
create function public.dexter_read_delta(p_since bigint) returns jsonb language sql stable security invoker set search_path='' as $$
  select public.dexter_branch_read_delta(private.legacy_branch(),p_since)
$$;
revoke all on function public.dexter_branch_read_delta(uuid,bigint),public.dexter_read_delta(bigint) from public,anon,authenticated;
grant execute on function public.dexter_branch_read_delta(uuid,bigint),public.dexter_read_delta(bigint) to service_role;

-- Delivery/media metadata is stored privately, but it must still advance the
-- branch revision so a RAW cache can discover it without projecting every row.
-- These trigger functions are service-only and never expose the private tables.
create function private.track_notification_dispatch_revision() returns trigger
language plpgsql security invoker set search_path='' as $$
declare branch uuid; rev bigint; target uuid;
begin
 target:=coalesce(new.id,old.id);
 select branch_id into branch from public.notifications where id=target;
 if branch is null then return coalesce(new,old); end if;
 update private.branch_runtime set revision=revision+1 where branch_id=branch returning revision into rev;
 update public.notifications set revision=rev,updated_at=now() where id=target and branch_id=branch;
 return coalesce(new,old);
end $$;
revoke all on function private.track_notification_dispatch_revision() from public,anon,authenticated;
grant execute on function private.track_notification_dispatch_revision() to service_role;
create trigger notification_dispatch_revision
after insert or update or delete on private.notification_dispatch
for each row execute function private.track_notification_dispatch_revision();

create function private.track_media_upload_revision() returns trigger
language plpgsql security invoker set search_path='' as $$
declare branch uuid; rev bigint; target uuid;
begin
 target:=coalesce(new.attachment_id,old.attachment_id);
 select branch_id into branch from public.attachments where id=target;
 if branch is null then return coalesce(new,old); end if;
 update private.branch_runtime set revision=revision+1 where branch_id=branch returning revision into rev;
 update public.attachments set revision=rev,updated_at=now() where id=target and branch_id=branch;
 return coalesce(new,old);
end $$;
revoke all on function private.track_media_upload_revision() from public,anon,authenticated;
grant execute on function private.track_media_upload_revision() to service_role;
create trigger media_upload_revision
after insert or update or delete on private.media_uploads
for each row execute function private.track_media_upload_revision();

-- Historical audit and parameter rows are admin-only and loaded by cursor.
-- Operational snapshots keep their existing shape; this endpoint lets history
-- screens fetch old rows without making a separate full-state read necessary.
create function public.dexter_branch_read_history(
  p_branch uuid,
  p_before bigint default null,
  p_limit integer default 100
) returns jsonb language sql stable security invoker set search_path='' as $$
with page_revisions as (
  select distinct revision from (
    select revision from public.audit
    where branch_id=p_branch and (p_before is null or revision<p_before)
    union all
    select revision from public.parameters
    where branch_id=p_branch and (p_before is null or revision<p_before)
  ) revisions
  order by revision desc
  limit greatest(1,least(coalesce(p_limit,100),500))
), audit_page as (
  select id,data,revision from public.audit
  where branch_id=p_branch and revision in (select revision from page_revisions)
), parameter_page as (
  select id,data,revision from public.parameters
  where branch_id=p_branch and revision in (select revision from page_revisions)
)
select jsonb_build_object(
  'audit',coalesce((select jsonb_agg(data order by revision desc,id desc) from audit_page),'[]'::jsonb),
  'parameters',coalesce((select jsonb_agg(data order by revision desc,id desc) from parameter_page),'[]'::jsonb),
  'nextBefore',(select min(revision) from page_revisions)
)
$$;
create function public.dexter_read_history(
  p_before bigint default null,
  p_limit integer default 100
) returns jsonb language sql stable security invoker set search_path='' as $$
  select public.dexter_branch_read_history(private.legacy_branch(),p_before,p_limit)
$$;
revoke all on function public.dexter_branch_read_history(uuid,bigint,integer),public.dexter_read_history(bigint,integer) from public,anon,authenticated;
grant execute on function public.dexter_branch_read_history(uuid,bigint,integer),public.dexter_read_history(bigint,integer) to service_role;
