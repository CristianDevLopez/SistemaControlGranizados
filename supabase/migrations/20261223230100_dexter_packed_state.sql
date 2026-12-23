-- Solo transporte PostgreSQL → función. La RPC anterior sigue disponible para servidores en transición.
-- p_history NULL: estado íntegro. Con {ids,versions}: solo el arranque administrativo del protocolo 6.
create function public.dexter_branch_read_state_packed(p_branch uuid, p_history jsonb)
returns json language plpgsql stable security invoker set search_path = '' as $$
declare
  kind text;
  items json;
  names text[] := '{}';
  collections json[] := '{}';
  costs json;
  rev bigint;
begin
  select revision into rev from private.branch_runtime where branch_id = p_branch;
  if p_history is not null and (
    jsonb_typeof(p_history->'ids') is distinct from 'array' or
    jsonb_typeof(p_history->'versions') is distinct from 'array'
  ) then
    raise exception 'Historial de inicio inválido' using errcode = '22023';
  end if;

  -- Mismo orden y mismas colecciones que dexter_branch_read_state. No se modifican las tablas.
  foreach kind in array array[
    'settings','flavors','sizes','payments','deliveries','stock','shifts','counts','shipments',
    'receipts','expenses','locations','transfers','promotions','coupons','requests','goals',
    'notifications','packages','bags','attachments','outages','parameters','audit'
  ] loop
    if p_history is not null and kind in ('audit','parameters') then continue; end if;
    execute format('select coalesce(json_agg(data order by updated_at,id),''[]''::json)
                    from public.%I where branch_id=$1',kind) into items using p_branch;
    names := array_append(names,kind);
    collections := array_append(collections,items);
  end loop;

  if p_history is not null then
    -- operationalHistory en el servidor mantiene el último filtro. Incluir también las versiones
    -- de la cola del dispositivo. Una vista de inicio nunca alimenta la caché de escritura.
    with versions as (
      select data->'version' v from public.settings where branch_id=p_branch
      union select jsonb_array_elements(p_history->'versions')
    )
    select coalesce(json_agg(data order by updated_at,id),'[]'::json) into items
      from public.parameters where branch_id=p_branch and data->>'kind'='catalog'
        and data->'version' in (select v from versions);
    names := array_append(names,'parameters');
    collections := array_append(collections,items);

    with needed as (
      select jsonb_array_elements_text(p_history->'ids') ev
      union select data->>'eventId' from public.stock where branch_id=p_branch
      union select data->>'eventId' from public.payments where branch_id=p_branch
      union select data->>'eventId' from public.deliveries where branch_id=p_branch
    ), clocks as (
      -- Para fechas antiguas, ambiguas o con zona distinta, dejar que Date.parse resuelva
      -- el grupo completo del dispositivo. Conservar empates y el orden original de desempate.
      select id, data->>'at' as stamp,
        max((data->>'at') collate "C") over device as latest,
        bool_and(coalesce(
          (data->>'at') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$'
          and pg_input_is_valid(data->>'at','timestamp with time zone'),false)) over device as canonical
      from public.audit
      where branch_id=p_branch and data->'eventId' is distinct from data->'id'
      window device as (partition by data->'deviceId')
    )
    select coalesce(json_agg(data order by updated_at,id),'[]'::json) into items
      from public.audit where branch_id=p_branch and (
        data->>'eventId' is null or data->>'eventId' in (select ev from needed)
        or id in (select id from clocks where not canonical or stamp=latest)
        or data ?| array['inventoryAdjustment','receiptReview','purchaseDownloads']
      );
    names := array_append(names,'audit');
    collections := array_append(collections,items);
  end if;

  -- Un diccionario por respuesta y local. Indexar también el null JSON para distinguirlo
  -- de un pedido histórico sin la propiedad. La función reconstruye los costos antes de usarlos.
  with tickets as materialized (
    select id,updated_at,data,data->'componentCosts' as prices from public.orders where branch_id=p_branch
  ), dictionary as materialized (
    select prices, row_number() over (order by prices)-1 as pos
    from tickets where prices is not null group by prices
  )
  select coalesce(json_agg(
      case when d.pos is null then t.data else jsonb_set(t.data,'{componentCosts}',to_jsonb(d.pos)) end
      order by t.updated_at,t.id),'[]'::json),
    (select coalesce(json_agg(prices order by pos),'[]'::json) from dictionary)
  into items,costs from tickets t left join dictionary d on t.prices=d.prices;

  -- Armar el objeto una sola vez, sin reconstruir un jsonb creciente por cada tabla.
  names := array_append(names,'orders');
  collections := array_append(collections,items);
  return json_build_object('revision',rev,'costs',costs,'state',
    (select json_object_agg(k,v) from unnest(names,collections) as pairs(k,v)));
end $$;

revoke all on function public.dexter_branch_read_state_packed(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.dexter_branch_read_state_packed(uuid,jsonb) to service_role;
