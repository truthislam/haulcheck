-- =====================================================================
-- ELD sync (HANDOFF item 4) — Motive first, Samsara later through the same door.
-- Run after events.sql, before harden.sql.
--
-- The edge function (integrations-sync) pulls the provider API, maps it to ONE
-- normalized payload and calls eld_ingest() as the service role. Everything
-- else (matching, pings, odometer, HOS clocks, DVIRs, faults, events) is here,
-- so it is tested in PGlite and the same for every provider.
--
-- We never build our own ELD: the ELD owns HOS. We only mirror its clocks.
--
-- Payload (all arrays optional):
-- {
--   "vehicles": [{external_id, number, vin, lat, lng, speed_mph, heading, located_at,
--                 odometer_miles, driver_external_id}],
--   "drivers":  [{external_id, first_name, last_name, email, duty_status,
--                 drive_left_min, shift_left_min, cycle_left_min, break_left_min, recorded_at}],
--   "dvirs":    [{external_id, vehicle_external_id, driver_external_id, inspected_at, kind,
--                 location, odometer_miles, safe_to_drive, defects:[{area, note, critical}]}],
--   "alerts":   [{external_id, kind, vehicle_external_id, driver_external_id, code,
--                 description, severity, occurred_at, lat, lng}]
-- }
-- =====================================================================

alter table drivers add column if not exists eld_provider text;
alter table drivers add column if not exists eld_external_id text;
create index if not exists drivers_eld on drivers (org_id, eld_provider, eld_external_id);
create index if not exists assets_eld on assets (org_id, eld_provider, eld_external_id);

-- One row per driver: the latest clocks from the ELD.
create table if not exists hos_clocks (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organizations(id) on delete cascade,
  driver_id       uuid not null unique references drivers(id) on delete cascade,
  provider        text not null,
  duty_status     text not null check (duty_status in
                    ('off_duty','sleeper','driving','on_duty','yard_move','personal_conveyance')),
  drive_left_min  int,
  shift_left_min  int,
  cycle_left_min  int,
  break_left_min  int,
  recorded_at     timestamptz not null,
  synced_at       timestamptz not null default now()
);

create table if not exists dvirs (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organizations(id) on delete cascade,
  asset_id        uuid references assets(id) on delete set null,
  driver_id       uuid references drivers(id) on delete set null,
  provider        text not null,
  external_id     text not null,
  inspected_at    timestamptz not null,
  kind            text not null default 'other' check (kind in ('pre_trip','post_trip','other')),
  location        text,
  odometer_miles  int check (odometer_miles >= 0),
  defects         jsonb not null default '[]',    -- [{area, note, critical}]
  has_defects     boolean generated always as (jsonb_array_length(defects) > 0) stored,
  safe_to_drive   boolean,
  work_order_id   uuid references work_orders(id) on delete set null,
  created_at      timestamptz not null default now(),
  unique (org_id, provider, external_id)
);
create index if not exists dvirs_asset on dvirs (org_id, asset_id, inspected_at desc);

create table if not exists eld_alerts (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organizations(id) on delete cascade,
  asset_id        uuid references assets(id) on delete set null,
  driver_id       uuid references drivers(id) on delete set null,
  provider        text not null,
  external_id     text not null,
  kind            text not null check (kind in
                    ('fault_code','harsh_brake','harsh_accel','harsh_turn','crash','speeding')),
  code            text,
  description     text,
  severity        text not null default 'normal' check (severity in ('low','normal','critical')),
  occurred_at     timestamptz not null,
  lat             double precision,
  lng             double precision,
  created_at      timestamptz not null default now(),
  unique (org_id, provider, external_id)
);
create index if not exists eld_alerts_asset on eld_alerts (org_id, asset_id, occurred_at desc);

alter table hos_clocks enable row level security;
alter table dvirs      enable row level security;
alter table eld_alerts enable row level security;

-- Written only by eld_ingest (service role). Staff read; a driver reads their own clocks/DVIRs.
drop policy if exists hos_staff_r on hos_clocks;
create policy hos_staff_r on hos_clocks for select
  using (has_role(org_id,'owner','admin','dispatcher','accountant','maintenance'));
drop policy if exists hos_driver_r on hos_clocks;
create policy hos_driver_r on hos_clocks for select
  using (driver_id in (select my_driver_ids()));
drop policy if exists dvir_staff_r on dvirs;
create policy dvir_staff_r on dvirs for select
  using (has_role(org_id,'owner','admin','dispatcher','accountant','maintenance'));
drop policy if exists dvir_driver_r on dvirs;
create policy dvir_driver_r on dvirs for select
  using (driver_id in (select my_driver_ids()));
drop policy if exists alerts_staff_r on eld_alerts;
create policy alerts_staff_r on eld_alerts for select
  using (has_role(org_id,'owner','admin','dispatcher','maintenance'));

-- ---------------------------------------------------------------------
-- ELD events live outside sync_attention_events: that sync auto-resolves every
-- 'action_required' key it did not see. We flip ours to source 'system' (the
-- upsert never touches source) and eld_ingest resolves its own keys.
-- ---------------------------------------------------------------------
create or replace function _eld_event(p_org uuid, p_no int, p_kind text, p_id uuid, p_urg text,
                                      p_detail text, p_route text, p_key text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if _raise_event(p_org, p_no, p_kind, p_id, p_urg, p_detail, p_route, null, p_key) then
    update events set source = 'system'
     where org_id = p_org and dedupe_key = p_key and status in ('open','snoozed') and source <> 'system';
  end if;
end $$;

create or replace function _eld_clear(p_org uuid, p_key text) returns void
language sql security definer set search_path = public as $$
  update events set status = 'resolved', resolution = 'auto', resolved_at = now(), snoozed_until = null
   where org_id = p_org and dedupe_key = p_key and status in ('open','snoozed');
$$;

create or replace function _eld_driver(p_org uuid, p_provider text, p_ext text) returns uuid
language sql stable security definer set search_path = public as $$
  select id from drivers where org_id = p_org and eld_provider = p_provider
     and eld_external_id = p_ext and p_ext is not null limit 1
$$;

create or replace function _eld_asset(p_org uuid, p_provider text, p_ext text) returns uuid
language sql stable security definer set search_path = public as $$
  select id from assets where org_id = p_org and eld_provider = p_provider
     and eld_external_id = p_ext and p_ext is not null limit 1
$$;

-- ---------------------------------------------------------------------
-- eld_ingest: service role only (the edge function). Returns counts + what did not match.
-- ---------------------------------------------------------------------
create or replace function eld_ingest(p_org uuid, p_provider text, p_payload jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v jsonb; d jsonb; x jsonb;
  v_asset uuid; v_drv uuid; v_load uuid; v_wo uuid; v_dvir uuid;
  v_at timestamptz; v_odo int; v_last timestamptz; v_eta jsonb; v_min int;
  v_today date := _org_today(p_org);
  v_crit boolean; v_urg text; v_label text; v_name text;
  n_veh int := 0; n_ping int := 0; n_drv int := 0; n_dvir int := 0; n_alert int := 0;
  un_veh jsonb := '[]'; un_drv jsonb := '[]';
begin
  if auth.uid() is not null then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_provider not in ('motive','samsara') then raise exception 'unknown ELD provider %', p_provider; end if;
  if not exists (select 1 from organizations where id = p_org) then raise exception 'unknown org'; end if;

  -- Drivers first, so vehicles can find their driver by ELD id.
  for d in select * from jsonb_array_elements(coalesce(p_payload->'drivers', '[]')) loop
    v_drv := _eld_driver(p_org, p_provider, d->>'external_id');
    if v_drv is null then
      select id into v_drv from drivers
       where org_id = p_org and archived_at is null and eld_external_id is null
         and ((d->>'email' is not null and email = (d->>'email')::citext)
              or (lower(first_name) = lower(d->>'first_name') and lower(last_name) = lower(d->>'last_name')))
       order by (email = (d->>'email')::citext) desc nulls last limit 1;
      if v_drv is null then
        un_drv := un_drv || jsonb_build_object('external_id', d->>'external_id',
                    'name', trim(coalesce(d->>'first_name','') || ' ' || coalesce(d->>'last_name','')));
        continue;
      end if;
      update drivers set eld_provider = p_provider, eld_external_id = d->>'external_id' where id = v_drv;
    end if;
    n_drv := n_drv + 1;
    continue when d->>'duty_status' is null;

    insert into hos_clocks (org_id, driver_id, provider, duty_status, drive_left_min, shift_left_min,
                            cycle_left_min, break_left_min, recorded_at, synced_at)
    values (p_org, v_drv, p_provider, d->>'duty_status', (d->>'drive_left_min')::int, (d->>'shift_left_min')::int,
            (d->>'cycle_left_min')::int, (d->>'break_left_min')::int,
            coalesce((d->>'recorded_at')::timestamptz, now()), now())
    on conflict (driver_id) do update set provider = excluded.provider, duty_status = excluded.duty_status,
      drive_left_min = excluded.drive_left_min, shift_left_min = excluded.shift_left_min,
      cycle_left_min = excluded.cycle_left_min, break_left_min = excluded.break_left_min,
      recorded_at = excluded.recorded_at, synced_at = now()
    where hos_clocks.recorded_at <= excluded.recorded_at;

  end loop;

  -- Vehicles: link, odometer, position.
  for v in select * from jsonb_array_elements(coalesce(p_payload->'vehicles', '[]')) loop
    v_asset := _eld_asset(p_org, p_provider, v->>'external_id');
    if v_asset is null then
      select id into v_asset from assets
       where org_id = p_org and kind = 'truck' and archived_at is null and eld_external_id is null
         and ((v->>'number' is not null and lower(unit_number) = lower(v->>'number'))
              or (v->>'vin' is not null and upper(vin) = upper(v->>'vin')))
       order by (lower(unit_number) = lower(v->>'number')) desc nulls last limit 1;
      if v_asset is null then
        un_veh := un_veh || jsonb_build_object('external_id', v->>'external_id', 'number', v->>'number', 'vin', v->>'vin');
        continue;
      end if;
      update assets set eld_provider = p_provider, eld_external_id = v->>'external_id' where id = v_asset;
    end if;
    n_veh := n_veh + 1;

    v_odo := round((v->>'odometer_miles')::numeric);
    if v_odo is not null and v_odo >= 0 then
      update assets set odometer_miles = greatest(coalesce(odometer_miles, 0), v_odo) where id = v_asset;
      -- one ELD reading per truck per day, keeping the highest
      update odometer_readings set miles = greatest(miles, v_odo)
       where org_id = p_org and asset_id = v_asset and read_on = v_today and source = 'eld';
      if not found then
        insert into odometer_readings (org_id, asset_id, read_on, miles, source, note)
        values (p_org, v_asset, v_today, v_odo, 'eld', p_provider || ' sync');
      end if;
    end if;

    v_drv := _eld_driver(p_org, p_provider, v->>'driver_external_id');
    if v_drv is null then
      select driver_id into v_drv from asset_assignments
       where truck_id = v_asset and starts_on <= v_today and (ends_on is null or ends_on >= v_today)
       order by (role = 'primary') desc, starts_on desc limit 1;
    end if;
    if v_drv is null then  -- no ELD login or assignment: the driver on this truck's moving load
      select ld.driver_id into v_drv from loads l join load_drivers ld on ld.load_id = l.id
       where l.org_id = p_org and l.truck_id = v_asset and l.status in ('en_route_pickup','in_transit')
       order by l.updated_at desc limit 1;
    end if;
    v_load := case when v_drv is null then null else _active_load(v_drv) end;
    v_at := (v->>'located_at')::timestamptz;

    if v_at is not null and v->>'lat' is not null and v->>'lng' is not null then
      select max(recorded_at) into v_last from location_pings
       where org_id = p_org and truck_id = v_asset and source = 'eld';
      if v_last is null or v_at > v_last then
        insert into location_pings (org_id, driver_id, truck_id, load_id, lat, lng, speed_mph, heading, source, recorded_at)
        values (p_org, v_drv, v_asset, v_load, (v->>'lat')::float8, (v->>'lng')::float8,
                (v->>'speed_mph')::real, round((v->>'heading')::numeric)::smallint, 'eld', v_at);
        n_ping := n_ping + 1;
      end if;
    end if;

    -- #25: a truck on a moving load whose ELD position is missing or older than 30 minutes.
    if v_drv is not null and exists (select 1 from loads where id = v_load
                                      and status in ('en_route_pickup','in_transit'))
       and (v_at is null or v_at < now() - interval '30 minutes') then
      select unit_number into v_label from assets where id = v_asset;
      perform _eld_event(p_org, 25, 'driver', v_drv, 'today',
        'Truck ' || coalesce(v_label, '?') || coalesce(' · last ELD position ' || to_char(v_at, 'Mon DD HH24:MI'), ' · no ELD position'),
        '#/loads/' || v_load, 'eld:dark:' || v_asset);
    else
      perform _eld_clear(p_org, 'eld:dark:' || v_asset);
    end if;
  end loop;

  -- HOS events, after vehicles so #21 sees this sync's position.
  for d in select * from jsonb_array_elements(coalesce(p_payload->'drivers', '[]')) loop
    v_drv := _eld_driver(p_org, p_provider, d->>'external_id');
    continue when v_drv is null or d->>'duty_status' is null;
    select trim(first_name || ' ' || last_name) into v_name from drivers where id = v_drv;

    -- #22: 30-minute break or end of the 11-hour drive coming up, while driving.
    v_min := least((d->>'drive_left_min')::int, (d->>'break_left_min')::int);
    if d->>'duty_status' = 'driving' and v_min is not null and v_min <= 30 then
      perform _eld_event(p_org, 22, 'driver', v_drv, 'now',
        v_name || ' · ' || case when (d->>'break_left_min')::int <= coalesce((d->>'drive_left_min')::int, 9999)
                                 then 'break due in ' else 'drive time ends in ' end || greatest(v_min, 0) || ' min',
        '#/drivers/' || v_drv, 'eld:hos:' || v_drv);
    else
      perform _eld_clear(p_org, 'eld:hos:' || v_drv);
    end if;

    -- #21: the next stop is further away than the drive time left.
    v_load := _active_load(v_drv);
    v_eta := null;
    if v_load is not null and (d->>'drive_left_min') is not null then
      select _next_stop_eta(v_load, lp.lat, lp.lng, now()) into v_eta
        from location_pings lp where lp.org_id = p_org and lp.driver_id = v_drv
       order by lp.recorded_at desc limit 1;
    end if;
    if v_eta is not null and v_eta->>'eta' is not null
       and extract(epoch from ((v_eta->>'eta')::timestamptz - now())) / 60 > (d->>'drive_left_min')::int then
      perform _eld_event(p_org, 21, 'driver', v_drv, 'now',
        v_name || ' · ' || round((v_eta->>'miles')::numeric) || ' mi to next stop, '
          || (d->>'drive_left_min')::int || ' min of drive time left',
        '#/loads/' || v_load, 'eld:hours:' || v_drv);
    else
      perform _eld_clear(p_org, 'eld:hours:' || v_drv);
    end if;
  end loop;

  -- DVIRs: store; defects raise #68; a critical defect takes the truck out of service and opens a work order.
  for x in select * from jsonb_array_elements(coalesce(p_payload->'dvirs', '[]')) loop
    continue when exists (select 1 from dvirs where org_id = p_org and provider = p_provider and external_id = x->>'external_id');
    v_asset := _eld_asset(p_org, p_provider, x->>'vehicle_external_id');
    v_drv := _eld_driver(p_org, p_provider, x->>'driver_external_id');
    insert into dvirs (org_id, asset_id, driver_id, provider, external_id, inspected_at, kind, location,
                       odometer_miles, defects, safe_to_drive)
    values (p_org, v_asset, v_drv, p_provider, x->>'external_id', (x->>'inspected_at')::timestamptz,
            coalesce(x->>'kind', 'other'), x->>'location', round((x->>'odometer_miles')::numeric),
            coalesce(x->'defects', '[]'), (x->>'safe_to_drive')::boolean)
    returning id into v_dvir;
    n_dvir := n_dvir + 1;
    continue when jsonb_array_length(coalesce(x->'defects', '[]')) = 0;

    v_crit := coalesce((x->>'safe_to_drive')::boolean = false, false)
              or exists (select 1 from jsonb_array_elements(x->'defects') e where (e->>'critical')::boolean);
    select unit_number into v_label from assets where id = v_asset;
    v_label := coalesce('Truck ' || v_label, 'Unknown unit ' || coalesce(x->>'vehicle_external_id', '?'));
    perform _eld_event(p_org, 68, 'asset', v_asset, case when v_crit then 'now' else 'today' end,
      v_label || ' · ' || (select string_agg(coalesce(e->>'area','defect') || coalesce(': ' || (e->>'note'), ''), '; ')
                             from jsonb_array_elements(x->'defects') e),
      '#/maintenance', 'eld:dvir:' || v_dvir);

    if v_crit and v_asset is not null then
      insert into work_orders (org_id, number, asset_id, opened_on, odometer_miles, description)
      values (p_org, next_number(p_org, 'work_order', 'WO-'), v_asset, v_today,
              round((x->>'odometer_miles')::numeric),
              'DVIR defect: ' || (select string_agg(coalesce(e->>'area','defect') || coalesce(': ' || (e->>'note'), ''), '; ')
                                    from jsonb_array_elements(x->'defects') e))
      returning id into v_wo;
      update dvirs set work_order_id = v_wo where id = v_dvir;
      update assets set status = 'out_of_service' where id = v_asset and status <> 'out_of_service';
      perform log_ai_receipt(p_org, 68, 'asset', v_asset,
        'Took ' || v_label || ' out of service and opened a work order',
        'Critical defect on the ' || coalesce(x->>'kind', '') || ' DVIR', p_provider || ' DVIR ' || (x->>'external_id'),
        jsonb_build_object('action', 'undo_dvir_oos', 'asset_id', v_asset, 'work_order_id', v_wo));
    end if;
  end loop;

  -- Alerts: store all; faults raise #74; only a crash or a critical harsh event raises #27.
  for x in select * from jsonb_array_elements(coalesce(p_payload->'alerts', '[]')) loop
    continue when exists (select 1 from eld_alerts where org_id = p_org and provider = p_provider and external_id = x->>'external_id');
    v_asset := _eld_asset(p_org, p_provider, x->>'vehicle_external_id');
    v_drv := _eld_driver(p_org, p_provider, x->>'driver_external_id');
    insert into eld_alerts (org_id, asset_id, driver_id, provider, external_id, kind, code, description, severity,
                            occurred_at, lat, lng)
    values (p_org, v_asset, v_drv, p_provider, x->>'external_id', x->>'kind', x->>'code', x->>'description',
            coalesce(x->>'severity', 'normal'), (x->>'occurred_at')::timestamptz,
            (x->>'lat')::float8, (x->>'lng')::float8);
    n_alert := n_alert + 1;
    select unit_number into v_label from assets where id = v_asset;
    v_label := coalesce('Truck ' || v_label, 'Unknown unit');
    if x->>'kind' = 'fault_code' then
      perform _eld_event(p_org, 74, 'asset', v_asset,
        case when x->>'severity' = 'critical' then 'now' else 'today' end,
        v_label || ' · ' || coalesce(x->>'code', 'fault') || coalesce(' · ' || (x->>'description'), ''),
        '#/maintenance', 'eld:fault:' || coalesce(v_asset::text, '?') || ':' || coalesce(x->>'code', x->>'external_id'));
    elsif x->>'kind' = 'crash' or x->>'severity' = 'critical' then
      perform _eld_event(p_org, 27, case when v_drv is null then 'asset' else 'driver' end, coalesce(v_drv, v_asset), 'now',
        v_label || ' · ' || replace(x->>'kind', '_', ' ') || coalesce(' · ' || (x->>'description'), ''),
        coalesce('#/drivers/' || v_drv, '#/fleet'), 'eld:safety:' || (x->>'external_id'));
    end if;
  end loop;

  update org_integrations set last_sync_at = now(), last_error = null
   where org_id = p_org and provider = p_provider;
  insert into integration_sync_logs (org_id, provider, direction, entity_type, records_synced, status, detail)
  values (p_org, p_provider, 'pull', 'eld', n_veh + n_drv + n_dvir + n_alert,
          case when jsonb_array_length(un_veh) + jsonb_array_length(un_drv) > 0 then 'partial' else 'ok' end,
          jsonb_build_object('unmatched_vehicles', un_veh, 'unmatched_drivers', un_drv)::text);

  return jsonb_build_object('vehicles', n_veh, 'pings', n_ping, 'drivers', n_drv, 'dvirs', n_dvir,
                            'alerts', n_alert, 'unmatched_vehicles', un_veh, 'unmatched_drivers', un_drv);
end $$;

-- ---------------------------------------------------------------------
-- Driver + dispatcher read: HOS clocks for the status bar.
-- ---------------------------------------------------------------------
create or replace function hos_board(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v jsonb;
begin
  if not has_role(p_org, 'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'driver_id', d.id, 'driver_name', trim(d.first_name || ' ' || d.last_name),
           'duty_status', h.duty_status, 'drive_left_min', h.drive_left_min, 'shift_left_min', h.shift_left_min,
           'cycle_left_min', h.cycle_left_min, 'break_left_min', h.break_left_min, 'recorded_at', h.recorded_at,
           'stale', h.recorded_at < now() - interval '30 minutes')
         order by h.drive_left_min nulls last), '[]') into v
    from hos_clocks h join drivers d on d.id = h.driver_id
   where h.org_id = p_org and d.archived_at is null;
  return v;
end $$;

revoke execute on function _eld_event(uuid,int,text,uuid,text,text,text,text) from public;
revoke execute on function _eld_clear(uuid,text) from public;
revoke execute on function _eld_driver(uuid,text,text) from public;
revoke execute on function _eld_asset(uuid,text,text) from public;
revoke execute on function eld_ingest(uuid,text,jsonb) from public;
revoke execute on function hos_board(uuid) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on hos_clocks, dvirs, eld_alerts from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke insert, update, delete on hos_clocks, dvirs, eld_alerts from authenticated;
    grant execute on function hos_board(uuid) to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function eld_ingest(uuid,text,jsonb) to service_role;
  end if;
end $$;
