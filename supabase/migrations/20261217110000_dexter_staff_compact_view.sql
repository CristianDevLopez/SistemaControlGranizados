-- Vista compacta para encargado y apoyo. dexter_branch_read_staff_view devuelve todos los pedidos,
-- pagos, conteos, solicitudes y movimientos de vasos del local, y crece con cada semana de
-- historial. Esta lectura envía filas completas solo de lo que employeeView recorre fila por fila
-- y entrega el historial liquidado ya sumado en state.staffHistory:
--   cups: vasos de los movimientos que stockBalances suma siempre (posteriores a la línea base de
--     ensayo con un día de margen y que no son ajustes de arqueo).
--   saleCups: vasos vendidos por día operativo y hora de los pedidos que no viajan (todayData).
--   shiftPayments: pagos vigentes por medio y cuenta de cada turno liquidado (paymentsByMethod),
--     lo único que «Mis turnos» muestra de un turno cerrado y aprobado sin trámites.
--   horizon: inicio del turno abierto (o del último turno); desde un día antes viajan los conteos
--     que pueden bloquear la anulación de una apertura.
-- Un turno liquidado es el que settledShift() reconoce, en su versión más estricta, o uno cerrado
-- y archivado. Toda fila con datos fuera del formato esperado viaja completa para que el JS decida
-- igual que con la lectura completa. La función anterior queda intacta para el Edge Function ya
-- desplegado; el nuevo backend vuelve a ella si esta aún no existe.

-- Valor entero de un número JSON (como lo suma JS sin redondeos), o null.
create function private.json_integer(value jsonb) returns numeric
language sql immutable set search_path = '' as $$
  select case when jsonb_typeof(value) = 'number' then
    case when (value #>> '{}')::numeric % 1 = 0 and abs((value #>> '{}')::numeric) < 1e15
      then (value #>> '{}')::numeric end end
$$;
-- Instante de un texto ISO en UTC con milisegundos (el formato de toISOString), o null.
create function private.json_instant(value text) returns timestamptz
language sql immutable set search_path = '' as $$
  select case when value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
    and pg_input_is_valid(value, 'timestamptz') then value::timestamptz end
$$;
-- Veracidad de un valor JSON según JavaScript (!!valor).
create function private.json_truthy(value jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select case jsonb_typeof(value)
    when 'boolean' then value = 'true'::jsonb
    when 'number' then (value #>> '{}')::numeric <> 0
    when 'string' then value <> '""'::jsonb
    when 'object' then true
    when 'array' then true
    else false end
$$;
revoke all on function private.json_integer(jsonb), private.json_instant(text), private.json_truthy(jsonb)
  from public, anon, authenticated;
grant execute on function private.json_integer(jsonb), private.json_instant(text), private.json_truthy(jsonb)
  to service_role;

create function public.dexter_branch_read_staff_compact(p_branch uuid, p_bootstrap boolean)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  rev bigint;
  value jsonb;
  result jsonb;
begin
  select revision into rev from private.branch_runtime where branch_id = p_branch;
  with recursive
  cfg as (
    select data from public.settings where branch_id = p_branch order by updated_at, id limit 1
  ), shift_rows as materialized (
    select id, updated_at, data, data->>'id' as sid from public.shifts where branch_id = p_branch
  ), payment_rows as materialized (
    select id, updated_at, data from public.payments where branch_id = p_branch
  ), order_rows as materialized (
    select id, updated_at, data, data->>'id' as oid, data->>'shiftId' as shift
    from public.orders where branch_id = p_branch
  ), request_rows as materialized (
    select id, updated_at, data from public.requests where branch_id = p_branch
  ), candidate as materialized (
    -- settledShift(): cerrado, aprobado, sin devolución ni revisión pendiente. Un cierre archivado
    -- no aparece en la vista del empleado, así que su detalle tampoco hace falta.
    select sid from shift_rows
    where data->>'status' = 'closed' and ((
        data #>> '{closingReview,status}' = 'approved'
        and not coalesce(data->'closingFlow' ? 'returned', false)
        and coalesce(jsonb_typeof(data->'v4Reviews'), 'array') = 'array'
        and coalesce(data->'v4Reviews'->-1->>'status', '') <> 'pending'
        and coalesce(data #>> '{blindClosing,status}', '') <> 'recount'
        and coalesce(data #>> '{blindOpening,status}', '') not in ('review', 'audit', 'authorized', 'recount')
      ) or (jsonb_typeof(data->'closingArchive') = 'object'))
  ), settled as materialized (
    -- Solo se suman en SQL pagos con importe entero, medio conocido y reverso claro.
    select c.sid from candidate c
    where not exists (
      select 1 from payment_rows p
      where p.data->>'shiftId' = c.sid and not (
        private.json_integer(p.data->'amount') is not null
        and coalesce(jsonb_typeof(p.data->'method'), 'null') in ('null', 'string')
        and (coalesce(p.data->>'method', 'cash') = 'cash' or jsonb_typeof(p.data->'accountId') = 'string')
        and (coalesce(jsonb_typeof(p.data->'reversesId'), 'null') = 'null'
          or (jsonb_typeof(p.data->'reversesId') = 'string' and p.data->>'reversesId' <> ''))
      )
    )
  ), detail as materialized (
    select sid from shift_rows s where not exists (select 1 from settled t where t.sid = s.sid)
  ), open_shift as materialized (
    select sid, data->>'openedAt' as opened from shift_rows where data->>'status' = 'open'
  ), package_rows as materialized (
    -- Aperturas del turno abierto, con el mismo criterio que onShift() en employeeView.
    select id, updated_at, data from public.packages p
    where p.branch_id = p_branch and (p.data->>'shiftId' in (select sid from open_shift)
      or ((jsonb_typeof(p.data->'shiftId') is distinct from 'string' or p.data->>'shiftId' = '')
        and (jsonb_typeof(p.data->'openedAt') is distinct from 'string'
          or exists (select 1 from open_shift o where p.data->>'openedAt' collate "C" >= o.opened collate "C"))))
  ), bag_rows as materialized (
    select id, updated_at, data from public.bags b
    where b.branch_id = p_branch and (b.data->>'shiftId' in (select sid from open_shift)
      or ((jsonb_typeof(b.data->'shiftId') is distinct from 'string' or b.data->>'shiftId' = '')
        and (jsonb_typeof(b.data->'openedAt') is distinct from 'string'
          or exists (select 1 from open_shift o where b.data->>'openedAt' collate "C" >= o.opened collate "C"))))
  ), opening_times as (
    select opened as at from open_shift
    union all select data->>'openedAt' from package_rows where exists (select 1 from open_shift)
    union all select data->>'openedAt' from bag_rows where exists (select 1 from open_shift)
  ), horizon as materialized (
    select case
      when exists (select 1 from open_shift) then
        case when exists (select 1 from opening_times where not coalesce(pg_input_is_valid(at, 'timestamptz'), false))
          then null else (select min(at::timestamptz) from opening_times) end
      else (select max(private.json_instant(data->>'openedAt')) from shift_rows)
    end as at
  ), count_refs as materialized (
    -- Conteos que employeeView muestra: cierres visibles, aperturas y conteos globales de cada turno.
    select ref from shift_rows s
    cross join lateral (select coalesce(private.json_truthy(s.data #> '{blindOpening,depth}'), false)
      or coalesce(private.json_truthy(s.data->'visibleClosing'), false) as visible) v
    cross join lateral (
      select jsonb_array_elements_text(s.data #> '{blindClosing,countIds}')
        where v.visible and jsonb_typeof(s.data #> '{blindClosing,countIds}') = 'array'
      union all select s.data #>> '{closingReview,countId}' where v.visible
      union all select version->>'countId'
        from jsonb_array_elements(case when v.visible and jsonb_typeof(s.data #> '{closingFlow,versions}') = 'array'
          then s.data #> '{closingFlow,versions}' else '[]' end) version
      union all select jsonb_array_elements_text(s.data #> '{blindOpening,countIds}')
        where jsonb_typeof(s.data #> '{blindOpening,countIds}') = 'array'
      union all select jsonb_array_elements_text(s.data->'v5GlobalCountIds')
        where jsonb_typeof(s.data->'v5GlobalCountIds') = 'array'
    ) r(ref)
    union all select data #>> '{rehearsalBaseline,countId}' from cfg
    union all select data->>'referenceId' from request_rows
      where data->>'type' = 'difference' and data->>'status' = 'pending'
  ), chain(oid) as (
    -- Pedidos de turnos con detalle o sin turno conocido, los citados por un cambio de medio de pago
    -- y, por pagoTransferido o reemplazo, los pedidos de los que heredan sus pagos.
    select oid from order_rows o
    where coalesce(o.shift, '') = '' or not exists (select 1 from settled s where s.sid = o.shift)
    union
    select data->>'referenceId' from request_rows where data->>'type' = 'payment_change'
    union
    select v.source from chain c
    join order_rows o on o.oid = c.oid
    cross join lateral (values (o.data->>'paymentTransferFromId'), (o.data->>'replacesId')) v(source)
    where v.source is not null
  ), sale_rows as materialized (
    select o.oid, o.data from order_rows o
    where not exists (select 1 from chain c where c.oid = o.oid)
      and o.data->>'status' in ('paid', 'void_requested') and coalesce(o.data->>'paidAt', '') <> ''
  ), sale_cups as materialized (
    -- Mismo cálculo que saleCups(): cantidad por vasos de la receta o, si falta, del tamaño actual.
    select o.oid, o.data->>'businessDate' as day, jsonb_typeof(o.data->'businessDate') as day_type,
      private.json_instant(o.data->>'paidAt') as paid, l.ok, l.cups
    from sale_rows o
    cross join lateral (
      select jsonb_typeof(o.data->'lines') = 'array'
          and coalesce(bool_and(x.quantity is not null and (x.cups is not null or x.cups_missing)), true) as ok,
        coalesce(sum(x.quantity * coalesce(x.cups, 0)), 0) as cups
      from (
        select private.json_integer(line->'quantity') as quantity, private.json_integer(cv.value) as cups,
          coalesce(jsonb_typeof(cv.value), 'null') = 'null' as cups_missing
        from jsonb_array_elements(case when jsonb_typeof(o.data->'lines') = 'array' then o.data->'lines' else '[]' end) line
        cross join lateral (
          select case when coalesce(jsonb_typeof(line #> '{recipe,cups}'), 'null') = 'null'
            then (select sz.data->'cups' from public.sizes sz
              where sz.branch_id = p_branch and sz.data->>'id' = line->>'sizeId'
              order by sz.updated_at desc, sz.id desc limit 1)
            else line #> '{recipe,cups}' end as value
        ) cv
      ) x
    ) l
  ), folded_sales as materialized (
    select oid, day, extract(hour from paid at time zone 'America/Bogota')::int as hour, cups
    from sale_cups
    where ok and day_type = 'string' and day <> '' and paid is not null and paid <= now()
  ), full_orders as materialized (
    select oid from chain
    union select oid from sale_rows s where not exists (select 1 from folded_sales f where f.oid = s.oid)
  ), payment_keep as materialized (
    select data->>'id' as pid from payment_rows p
    where coalesce(p.data->>'shiftId', '') = ''
      or not exists (select 1 from settled s where s.sid = p.data->>'shiftId')
      or p.data->>'orderId' in (select oid from full_orders)
      -- operationalHistory conserva las aprobaciones de conteo cuyo evento sigue en el estado.
      or (p_bootstrap and p.data->>'eventId' in (select data->>'eventId' from public.audit
        where branch_id = p_branch and data->>'action' = 'resolve_count'))
  ), reversed as materialized (
    select distinct data->>'reversesId' as pid from payment_rows
    where jsonb_typeof(data->'reversesId') = 'string' and data->>'reversesId' <> ''
  ), settled_payments as materialized (
    -- currentPayments() + paymentTotals() de cada turno liquidado, en el orden de la lectura completa.
    select p.data->>'shiftId' as sid, coalesce(p.data->>'method', 'cash') = 'cash' as cash,
      p.data->>'accountId' as account, private.json_integer(p.data->'amount') as amount,
      row_number() over (order by p.updated_at, p.id) as seq
    from payment_rows p
    where p.data->>'shiftId' in (select sid from settled)
      and coalesce(p.data->>'reversesId', '') = ''
      and not exists (select 1 from reversed r where r.pid = p.data->>'id')
  ), shift_payments as (
    select s.sid, jsonb_build_object(
      'cash', coalesce(sum(p.amount) filter (where p.cash), 0),
      'transfer', coalesce(sum(p.amount) filter (where not p.cash), 0),
      'accounts', coalesce((select jsonb_agg(jsonb_build_array(a.account, a.total) order by a.first)
        from (select x.account, sum(x.amount) as total, min(x.seq) as first from settled_payments x
          where x.sid = s.sid and not x.cash group by x.account) a), '[]')
    ) as totals
    from settled s left join settled_payments p on p.sid = s.sid
    group by s.sid
  ), sale_hours as (
    select day, hour, sum(cups) as cups from folded_sales group by day, hour
  ), sale_days as (
    select d.day, jsonb_agg(coalesce(h.cups, 0) order by g.hour) as hours
    from (select distinct day from folded_sales) d
    cross join generate_series(0, 23) as g(hour)
    left join sale_hours h on h.day = d.day and h.hour = g.hour
    group by d.day
  ), cup_rows as materialized (
    select id, updated_at, data from public.stock
    where branch_id = p_branch and data->>'article' like 'cup:%'
  ), baseline as (
    select coalesce(jsonb_typeof((select data->'rehearsalBaseline' from cfg)), 'null') <> 'null' as present,
      case when coalesce(pg_input_is_valid((select data #>> '{rehearsalBaseline,at}' from cfg), 'timestamptz'), false)
        then (select data #>> '{rehearsalBaseline,at}' from cfg)::timestamptz end as at
  ), cup_folded as materialized (
    -- stockBalances() suma estos movimientos sin condiciones: no hay línea base de ensayo, o son
    -- posteriores a ella (con margen) y no son ajustes de arqueo. Los demás viajan como filas.
    select c.id, c.data->>'article' as article, private.json_integer(c.data->'quantity') as quantity
    from cup_rows c, baseline b
    where c.data->>'article' <> 'cup:00000000-0000-4000-8000-000000003000'
      and private.json_integer(c.data->'quantity') is not null
      and (not b.present or (
        b.at is not null
        and private.json_instant(c.data->>'at') > b.at + interval '1 day'
        and coalesce(c.data->>'reason', '') <> 'audit_adjustment'))
  ), receipt_floor as (
    -- Cota inferior del último cierre que usa merchandiseArrivals (ignora los turnos abiertos).
    select case when exists (select 1 from shift_rows where private.json_truthy(data->'closedAt')
        and (jsonb_typeof(data->'closedAt') <> 'string' or data->>'closedAt' !~ '^[ -~]*$')) then null
      else (select max(data->>'closedAt' collate "C") from shift_rows
        where data->>'status' <> 'open' and jsonb_typeof(data->'closedAt') = 'string' and data->>'closedAt' <> '')
    end as at
  ), receipt_rows as materialized (
    -- merchandiseArrivals(): recepciones posteriores al último cierre, más las de envíos abiertos.
    select r.id, r.updated_at, r.data from public.receipts r, receipt_floor f
    where r.branch_id = p_branch and (
      f.at is null
      or jsonb_typeof(coalesce(nullif(r.data->'recordedAt', 'null'::jsonb), r.data->'at')) is distinct from 'string'
      or coalesce(r.data->>'recordedAt', r.data->>'at') !~ '^[ -~]*$'
      or coalesce(r.data->>'recordedAt', r.data->>'at') collate "C" > f.at collate "C"
      or r.data->>'shipmentId' in (select data->>'id' from public.shipments
        where branch_id = p_branch and data->>'status' in ('in_transit', 'partial'))
      or exists (select 1 from open_shift o where r.data->>'at' collate "C" >= o.opened collate "C"))
  ), transfer_rows as materialized (
    select id, updated_at, data from public.transfers where branch_id = p_branch
  ), transfer_keep as materialized (
    select data from transfer_rows t
    where t.data->>'from' in (select 'cash:' || sid from detail)
      or t.data->>'to' in (select 'cash:' || sid from detail)
      or t.data->>'executionShiftId' in (select sid from detail)
  )
  select jsonb_build_object(
    'settings', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from public.settings where branch_id = p_branch),
    'flavors', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from public.flavors where branch_id = p_branch),
    'sizes', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from public.sizes where branch_id = p_branch),
    'locations', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from public.locations where branch_id = p_branch),
    'promotions', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from public.promotions where branch_id = p_branch),
    'goals', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from public.goals where branch_id = p_branch),
    'attachments', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from public.attachments where branch_id = p_branch),
    'shifts', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from shift_rows),
    'orders', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from order_rows
      where oid in (select oid from full_orders)),
    'payments', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from payment_rows p
      where p.data->>'id' in (select pid from payment_keep) or p.data->>'reversesId' in (select pid from payment_keep)),
    'expenses', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from public.expenses
      where branch_id = p_branch and data->>'shiftId' in (select sid from detail)),
    'transfers', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from transfer_rows t
      where t.data->>'id' in (select data->>'id' from transfer_keep)
        or t.data->>'id' in (select data #>> '{profitShare,correctsId}' from transfer_keep)),
    'counts', (select coalesce(jsonb_agg(c.data order by c.updated_at, c.id), '[]') from public.counts c, horizon h
      where c.branch_id = p_branch and (
        c.data->>'id' in (select ref from count_refs where ref is not null)
        or h.at is null
        or case when coalesce(pg_input_is_valid(coalesce(c.data->>'cutoffAt', c.data->>'at'), 'timestamptz'), false)
          then coalesce(c.data->>'cutoffAt', c.data->>'at')::timestamptz >= h.at - interval '1 day' else true end)),
    -- Solicitudes: las anulaciones de apertura completas; del resto, los campos que employeeView
    -- lee (de las de sincronización y cambios de configuración solo cuenta su estado).
    'requests', (select coalesce(jsonb_agg(case when r.data->>'type' = 'opening_void' then r.data
        else (select jsonb_object_agg(e.key, e.value) from jsonb_each(r.data) e
          where e.key in ('id', 'type', 'by', 'status', 'referenceId', 'liquidAlert')
            or (e.key in ('at', 'notes', 'resolutionNotes') and coalesce(r.data->>'type', '') not in ('sync', 'change')))
        end order by r.updated_at, r.id), '[]')
      from request_rows r where jsonb_typeof(r.data->'liquidAlert') is distinct from 'object'),
    'shipments', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from public.shipments
      where branch_id = p_branch and (data->>'status' in ('in_transit', 'partial')
        or data->>'id' in (select data->>'shipmentId' from receipt_rows))),
    'receipts', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from receipt_rows),
    'packages', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from package_rows),
    'bags', (select coalesce(jsonb_agg(data order by updated_at, id), '[]') from bag_rows),
    'stock', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', data->'id', 'eventId', data->'eventId', 'article', data->'article',
        'quantity', data->'quantity', 'at', data->'at', 'recordedAt', data->'recordedAt',
        'reason', data->'reason', 'referenceId', data->'referenceId') order by updated_at, id), '[]')
      from cup_rows c where not exists (select 1 from cup_folded f where f.id = c.id)),
    'staffHistory', jsonb_build_object(
      'cups', (select coalesce(jsonb_object_agg(article, total), '{}') from (
        select article, sum(quantity) as total from cup_folded group by article) t),
      'saleCups', (select coalesce(jsonb_agg(jsonb_build_object('day', day, 'hours', hours) order by day), '[]') from sale_days),
      'shiftPayments', (select coalesce(jsonb_object_agg(sid, totals), '{}') from shift_payments),
      'horizon', (select to_jsonb(at) from horizon))
  ) into result;

  -- Igual que dexter_branch_read_staff_view: aprobaciones de conteo y relojes de cada equipo.
  with clocks as materialized (
    select distinct coalesce(data->>'deviceId','') as device from public.audit
    where p_bootstrap and branch_id = p_branch and data->>'action' = 'resolve_count'
  ), events as materialized (
    select id,updated_at,coalesce(data->>'deviceId','') as device,data->>'at' as stamp from public.audit
    where branch_id = p_branch and coalesce(data->>'deviceId','') in (select device from clocks)
      and data->'eventId' is distinct from data->'id'
  ), legacy_devices as materialized (
    select distinct device from events where stamp is null
      or stamp !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
      or not pg_input_is_valid(stamp,'timestamp with time zone')
  ), latest_utc as (
    select distinct on (device) id from events where device not in (select device from legacy_devices)
    order by device,stamp collate "C" desc,updated_at,id
  ), required_clocks as (
    select id from latest_utc union all select id from events where device in (select device from legacy_devices)
  )
  select coalesce(jsonb_agg(case when a.data ? 'inventoryAdjustment' or a.data->>'action' = 'resolve_count'
    then a.data else jsonb_strip_nulls(jsonb_build_object('id',a.data->'id','eventId',a.data->'eventId',
      'deviceId',a.data->'deviceId','at',a.data->'at')) end order by a.updated_at,a.id),'[]') into value
  from public.audit a where a.branch_id = p_branch and (a.data ? 'inventoryAdjustment'
    or a.data->>'action' = 'resolve_count' or a.id in (select id from required_clocks));
  result := jsonb_set(result, '{audit}', value);
  result := jsonb_set(result, '{deliveries}', '[]');
  if p_bootstrap then
    -- Mismos identificadores de evento que la vista anterior entrega en el arranque.
    select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'eventId', s.data->'eventId') order by s.updated_at, s.id), '[]')
      into value from public.stock s
    where s.branch_id = p_branch
      and s.data->>'eventId' in (select data->>'eventId' from public.audit where branch_id = p_branch and data->>'action' = 'resolve_count')
      and s.data->>'id' not in (select row->>'id' from jsonb_array_elements(result #> '{stock}') row);
    result := jsonb_set(result, '{stock}', (result->'stock') || value);
    select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'eventId', d.data->'eventId') order by d.updated_at, d.id), '[]')
      into value from public.deliveries d
    where d.branch_id = p_branch
      and d.data->>'eventId' in (select data->>'eventId' from public.audit where branch_id = p_branch and data->>'action' = 'resolve_count');
    result := jsonb_set(result, '{deliveries}', value);
  end if;
  return jsonb_build_object('revision', rev, 'state', result);
end $$;
revoke all on function public.dexter_branch_read_staff_compact(uuid, boolean) from public, anon, authenticated;
grant execute on function public.dexter_branch_read_staff_compact(uuid, boolean) to service_role;
