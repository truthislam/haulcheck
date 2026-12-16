-- =====================================================================
-- Module 11: tracking map, broker tracking link, messages and alerts.
-- Run AFTER driver.sql.
--   * drivers send GPS pings in batches (offline-safe) through driver_ping()
--   * the office sees the latest position per driver, next stop and a rough ETA
--   * a broker gets a public link (#/track?t=...) that shows status, stops and
--     the truck's position: no money, no contacts, no driver name, and the
--     position goes dark once the load is delivered
--   * one chat thread per driver; alerts go to many drivers at once
-- =====================================================================

-- ---------- schema additions
alter table messages add column if not exists kind text not null default 'chat';
do $$ begin
  alter table messages add constraint messages_kind_chk check (kind in ('chat','alert'));
exception when duplicate_object then null; end $$;

create table if not exists tracking_links (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organizations(id) on delete cascade,
  load_id     uuid not null references loads(id) on delete cascade,
  token_hash  text not null unique,
  expires_at  timestamptz not null,
  revoked_at  timestamptz,
  created_by  uuid references members(id) on delete set null,
  created_at  timestamptz not null default now()
);
create index if not exists tracking_links_load_idx on tracking_links (load_id);
create index if not exists tracking_links_org_idx on tracking_links (org_id);
create index if not exists tracking_links_created_by_idx on tracking_links (created_by);

create table if not exists message_templates (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organizations(id) on delete cascade,
  name        text not null,
  body        text not null check (length(body) between 1 and 2000),
  created_at  timestamptz not null default now(),
  unique (org_id, name)
);

alter table tracking_links enable row level security;
alter table message_templates enable row level security;

drop policy if exists links_read on tracking_links;
create policy links_read on tracking_links for select
  using (has_role(org_id, 'owner','admin','dispatcher','accountant'));
-- no write policies: links change only through the functions below.

drop policy if exists tpl_rw on message_templates;
create policy tpl_rw on message_templates for all
  using (has_role(org_id, 'owner','admin','dispatcher','accountant'))
  with check (has_role(org_id, 'owner','admin','dispatcher','accountant'));

-- drivers read their thread; they write only through driver_send_message() and
-- mark_thread_read(), so they can't edit office messages or fake read receipts.
drop policy if exists drv_msgs on messages;
drop policy if exists drv_msgs_r on messages;
create policy drv_msgs_r on messages for select
  using (has_role(org_id,'driver') and driver_id in (select my_driver_ids()));

-- pings go through driver_ping() too (it fills load and truck from the trip)
drop policy if exists drv_pings on location_pings;

create index if not exists location_pings_load_idx on location_pings (load_id, recorded_at);
create index if not exists location_pings_truck_idx on location_pings (truck_id);
create index if not exists location_pings_driver_idx on location_pings (driver_id);
create index if not exists messages_load_idx on messages (load_id);
create index if not exists messages_sender_idx on messages (sender_member_id);
create index if not exists messages_document_idx on messages (document_id);

-- ---------- helpers
-- great-circle miles
create or replace function _miles_between(a_lat double precision, a_lng double precision,
                                          b_lat double precision, b_lng double precision)
returns double precision language sql immutable set search_path = public as $$
  select case when a_lat is null or a_lng is null or b_lat is null or b_lng is null then null else
    3958.8 * 2 * asin(sqrt(power(sin(radians(b_lat - a_lat) / 2), 2)
      + cos(radians(a_lat)) * cos(radians(b_lat)) * power(sin(radians(b_lng - a_lng) / 2), 2)))
  end
$$;

-- the trip a driver is on now: a started trip first, else the next one booked
create or replace function _active_load(p_driver uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select l.id from loads l join load_drivers ld on ld.load_id = l.id
   where ld.driver_id = p_driver and ld.rejected_at is null
     and l.status in ('booked','assigned','accepted','en_route_pickup','at_pickup','in_transit','at_delivery')
   order by (l.status in ('en_route_pickup','at_pickup','in_transit','at_delivery')) desc,
            (select min(appt_start) from load_stops s where s.load_id = l.id) nulls last, l.created_at
   limit 1
$$;

-- next stop not yet reached, straight-line miles x 1.2 for roads, 50 mph average
create or replace function _next_stop_eta(p_load uuid, p_lat double precision, p_lng double precision,
                                          p_at timestamptz)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
      'stop_id', s.id, 'seq', s.seq, 'type', s.type, 'name', s.name,
      'city', s.address->>'city', 'state', s.address->>'state',
      'appt_start', s.appt_start, 'appt_end', s.appt_end, 'arrived_at', s.arrived_at,
      'miles', round((_miles_between(p_lat, p_lng, coalesce(s.lat, lo.lat), coalesce(s.lng, lo.lng)) * 1.2)::numeric),
      'eta', case when s.arrived_at is not null then null
                  else p_at + make_interval(secs => _miles_between(p_lat, p_lng, coalesce(s.lat, lo.lat), coalesce(s.lng, lo.lng)) * 1.2 / 50 * 3600) end)
    from load_stops s left join locations lo on lo.id = s.location_id
   where s.load_id = p_load and s.departed_at is null
   order by s.seq limit 1
$$;

-- ---------- driver: send GPS points
-- p_points: [{lat, lng, recorded_at, speed_mph?, heading?, accuracy_m?}, ...] (max 500)
create or replace function driver_ping(p_org uuid, p_points jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare v_drv uuid; v_load uuid; v_truck uuid; v_n int;
begin
  if not has_role(p_org, 'driver') then raise exception 'not allowed' using errcode = '42501'; end if;
  select id into v_drv from drivers where org_id = p_org and id in (select my_driver_ids()) limit 1;
  if v_drv is null then raise exception 'no driver profile is linked to your login; ask dispatch'; end if;
  if jsonb_typeof(p_points) <> 'array' then raise exception 'points must be a list'; end if;
  if jsonb_array_length(p_points) > 500 then raise exception 'too many points in one batch (max 500)'; end if;

  v_load := _active_load(v_drv);
  select truck_id into v_truck from loads where id = v_load;
  if v_truck is null then
    select truck_id into v_truck from asset_assignments
     where org_id = p_org and driver_id = v_drv and starts_on <= current_date
       and (ends_on is null or ends_on >= current_date)
     order by starts_on desc limit 1;
  end if;

  insert into location_pings (org_id, driver_id, truck_id, load_id, lat, lng, speed_mph, heading, accuracy_m, source, recorded_at)
  select p_org, v_drv, v_truck, v_load, (p->>'lat')::float8, (p->>'lng')::float8,
         nullif(p->>'speed_mph','')::real, (nullif(p->>'heading','')::numeric % 360)::smallint,
         nullif(p->>'accuracy_m','')::real, 'gps', (p->>'recorded_at')::timestamptz
    from jsonb_array_elements(p_points) p
   where (p->>'lat')::float8 between -90 and 90
     and (p->>'lng')::float8 between -180 and 180
     and not ((p->>'lat')::float8 = 0 and (p->>'lng')::float8 = 0)
     and (p->>'recorded_at')::timestamptz between now() - interval '7 days' and now() + interval '5 minutes';
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- ---------- office: the map
-- one row per active driver: last position, trip, next stop with ETA
create or replace function fleet_positions(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v jsonb;
begin
  if not has_role(p_org, 'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(row order by (row->>'recorded_at') desc nulls last, row->>'driver_name'), '[]') into v from (
    select jsonb_build_object(
      'driver_id', d.id, 'driver_name', trim(d.first_name || ' ' || coalesce(d.last_name, '')), 'phone', d.phone,
      'lat', p.lat, 'lng', p.lng, 'speed_mph', p.speed_mph, 'heading', p.heading, 'recorded_at', p.recorded_at,
      'stale', p.recorded_at is null or p.recorded_at < now() - interval '30 minutes',
      'truck', (select unit_number from assets where id = coalesce(l.truck_id, p.truck_id)),
      'load', case when l.id is null then null else jsonb_build_object(
         'id', l.id, 'load_number', l.load_number, 'status', l.status) end,
      'next_stop', case when l.id is null then null
                        else _next_stop_eta(l.id, p.lat, p.lng, coalesce(p.recorded_at, now())) end) row
      from drivers d
      left join lateral (select * from location_pings lp where lp.org_id = p_org and lp.driver_id = d.id
                          order by lp.recorded_at desc limit 1) p on true
      left join loads l on l.id = _active_load(d.id)
     where d.org_id = p_org and d.archived_at is null
  ) q;
  return v;
end $$;

-- breadcrumb for one load: stops plus pings in time order
create or replace function load_track(p_load uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_org uuid;
begin
  select org_id into v_org from loads where id = p_load;
  if v_org is null or not has_role(v_org, 'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'stops', (select coalesce(jsonb_agg(jsonb_build_object(
                'seq', s.seq, 'type', s.type, 'name', s.name,
                'city', s.address->>'city', 'state', s.address->>'state',
                'lat', coalesce(s.lat, lo.lat), 'lng', coalesce(s.lng, lo.lng),
                'appt_start', s.appt_start, 'arrived_at', s.arrived_at, 'departed_at', s.departed_at)
                order by s.seq), '[]')
                from load_stops s left join locations lo on lo.id = s.location_id where s.load_id = p_load),
    'pings', (select coalesce(jsonb_agg(jsonb_build_array(lat, lng, recorded_at) order by recorded_at), '[]')
                from (select lat, lng, recorded_at from location_pings
                       where load_id = p_load order by recorded_at desc limit 2000) x));
end $$;

-- ---------- broker tracking link
create or replace function create_tracking_link(p_load uuid, p_days int default 7) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_org uuid; v_token text; v_id uuid; v_exp timestamptz;
begin
  select org_id into v_org from loads where id = p_load;
  if v_org is null or not has_role(v_org, 'owner','admin','dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_days is null or p_days not between 1 and 30 then raise exception 'link must last 1 to 30 days'; end if;
  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_exp := now() + make_interval(days => p_days);
  insert into tracking_links (org_id, load_id, token_hash, expires_at, created_by)
  values (v_org, p_load, _token_hash(v_token), v_exp, _my_member(v_org))
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'token', v_token, 'expires_at', v_exp);
end $$;

create or replace function revoke_tracking_link(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_org uuid;
begin
  select org_id into v_org from tracking_links where id = p_id;
  if v_org is null or not has_role(v_org, 'owner','admin','dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update tracking_links set revoked_at = coalesce(revoked_at, now()) where id = p_id;
end $$;

-- what the broker sees. Callable signed-out.
create or replace function public_tracking(p_token text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare k record; l record; v_lat float8; v_lng float8; v_at timestamptz; v_live boolean;
begin
  if p_token is null or length(p_token) < 32 then
    raise exception 'this tracking link is not valid' using errcode = 'P0002';
  end if;
  select * into k from tracking_links where token_hash = _token_hash(p_token);
  if k.id is null or k.revoked_at is not null or k.expires_at < now() then
    raise exception 'this tracking link has expired or was turned off' using errcode = 'P0002';
  end if;
  select l2.*, o.name org_name, o.mc_number, o.dot_number into l
    from loads l2 join organizations o on o.id = l2.org_id where l2.id = k.load_id;
  v_live := l.status in ('accepted','en_route_pickup','at_pickup','in_transit','at_delivery');
  if v_live then
    select lat, lng, recorded_at into v_lat, v_lng, v_at from location_pings
     where load_id = l.id and recorded_at > now() - interval '24 hours'
     order by recorded_at desc limit 1;
  end if;
  return jsonb_build_object(
    'load_number', l.load_number, 'customer_ref', l.customer_ref, 'status', l.status,
    'carrier', jsonb_build_object('name', l.org_name, 'mc_number', l.mc_number, 'dot_number', l.dot_number),
    'expires_at', k.expires_at,
    'stops', (select coalesce(jsonb_agg(jsonb_build_object(
                'seq', s.seq, 'type', s.type, 'city', s.address->>'city', 'state', s.address->>'state',
                'appt_start', s.appt_start, 'appt_end', s.appt_end,
                'arrived_at', s.arrived_at, 'departed_at', s.departed_at) order by s.seq), '[]')
                from load_stops s where s.load_id = l.id and s.type in ('pickup','delivery')),
    'position', case when v_lat is null then null
                     else jsonb_build_object('lat', round(v_lat::numeric, 3), 'lng', round(v_lng::numeric, 3),
                                             'recorded_at', v_at) end,
    'next_stop', case when v_lat is null then null else
                   (select jsonb_build_object('seq', e->'seq', 'city', e->'city', 'state', e->'state', 'eta', e->'eta')
                      from _next_stop_eta(l.id, v_lat, v_lng, v_at) e) end);
end $$;

-- ---------- messages
create or replace function _clean_body(p_body text) returns text
language plpgsql immutable set search_path = public as $$
declare v text := trim(coalesce(p_body, ''));
begin
  if v = '' then raise exception 'message is empty'; end if;
  if length(v) > 2000 then raise exception 'message is too long (2000 characters max)'; end if;
  return v;
end $$;

create or replace function send_message(p_org uuid, p_driver uuid, p_body text, p_load uuid default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if not has_role(p_org, 'owner','admin','dispatcher','accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if not exists (select 1 from drivers where id = p_driver and org_id = p_org) then raise exception 'driver not in org'; end if;
  if p_load is not null and not exists (select 1 from loads where id = p_load and org_id = p_org) then
    raise exception 'load not in org';
  end if;
  insert into messages (org_id, driver_id, load_id, sender_member_id, body, kind)
  values (p_org, p_driver, p_load, _my_member(p_org), _clean_body(p_body), 'chat')
  returning id into v_id;
  return v_id;
end $$;

-- one alert to many drivers (weather, road closure, "call in"). Returns how many got it.
create or replace function send_alert(p_org uuid, p_drivers uuid[], p_body text, p_load uuid default null)
returns int language plpgsql security definer set search_path = public as $$
declare v_body text := _clean_body(p_body); v_n int;
begin
  if not has_role(p_org, 'owner','admin','dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_load is not null and not exists (select 1 from loads where id = p_load and org_id = p_org) then
    raise exception 'load not in org';
  end if;
  insert into messages (org_id, driver_id, load_id, sender_member_id, body, kind)
  select p_org, d.id, p_load, _my_member(p_org), v_body, 'alert'
    from drivers d
   where d.org_id = p_org and d.archived_at is null
     and (p_drivers is null or d.id = any(p_drivers));
  get diagnostics v_n = row_count;
  return v_n;
end $$;

create or replace function driver_send_message(p_org uuid, p_body text, p_load uuid default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_drv uuid; v_id uuid;
begin
  if not has_role(p_org, 'driver') then raise exception 'not allowed' using errcode = '42501'; end if;
  select id into v_drv from drivers where org_id = p_org and id in (select my_driver_ids()) limit 1;
  if v_drv is null then raise exception 'no driver profile is linked to your login; ask dispatch'; end if;
  if p_load is not null and _my_assignment(p_load) is null then raise exception 'not allowed' using errcode = '42501'; end if;
  insert into messages (org_id, driver_id, load_id, sender_member_id, body, kind)
  values (p_org, v_drv, p_load, _my_member(p_org), _clean_body(p_body), 'chat')
  returning id into v_id;
  return v_id;
end $$;

-- resolve whose thread: the office names a driver, a driver always gets their own
create or replace function _thread_driver(p_org uuid, p_driver uuid) returns uuid
language plpgsql stable security definer set search_path = public as $$
declare v uuid;
begin
  if has_role(p_org, 'driver') then
    select id into v from drivers where org_id = p_org and id in (select my_driver_ids()) limit 1;
  elsif has_role(p_org, 'owner','admin','dispatcher','accountant') then
    select id into v from drivers where org_id = p_org and id = p_driver;
  end if;
  if v is null then raise exception 'not allowed' using errcode = '42501'; end if;
  return v;
end $$;

-- newest first; from_driver tells which side of the chat a line sits on
create or replace function message_thread(p_org uuid, p_driver uuid default null, p_limit int default 100)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_drv uuid := _thread_driver(p_org, p_driver); v_dm uuid;
begin
  select member_id into v_dm from drivers where id = v_drv;
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id, 'body', m.body, 'kind', m.kind, 'created_at', m.created_at, 'read_at', m.read_at,
      'load_id', m.load_id, 'load_number', l.load_number, 'document_id', m.document_id,
      'from_driver', m.sender_member_id is not null and m.sender_member_id = v_dm,
      'sender', case when m.sender_member_id is not null and m.sender_member_id = v_dm then null
                     else coalesce(nullif(trim(concat_ws(' ', mb.first_name, mb.last_name)), ''), 'Dispatch') end)
      order by m.created_at desc), '[]')
    from (select * from messages where org_id = p_org and driver_id = v_drv
           order by created_at desc limit least(greatest(coalesce(p_limit, 100), 1), 500)) m
    left join loads l on l.id = m.load_id
    left join members mb on mb.id = m.sender_member_id);
end $$;

-- read receipts: the office marks the driver's lines read, the driver marks the office's
create or replace function mark_thread_read(p_org uuid, p_driver uuid default null) returns int
language plpgsql security definer set search_path = public as $$
declare v_drv uuid := _thread_driver(p_org, p_driver); v_dm uuid; v_me_driver boolean := has_role(p_org, 'driver'); v_n int;
begin
  select member_id into v_dm from drivers where id = v_drv;
  update messages set read_at = now()
   where org_id = p_org and driver_id = v_drv and read_at is null
     and (coalesce(sender_member_id = v_dm, false) <> v_me_driver);
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- office inbox: one row per driver, newest conversation first
create or replace function message_threads(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not has_role(p_org, 'owner','admin','dispatcher','accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return (select coalesce(jsonb_agg(r order by (r->>'last_at') desc nulls last, r->>'driver_name'), '[]') from (
    select jsonb_build_object(
      'driver_id', d.id, 'driver_name', trim(d.first_name || ' ' || coalesce(d.last_name, '')),
      'last_body', lm.body, 'last_at', lm.created_at, 'last_from_driver', lm.sender_member_id = d.member_id,
      'unread', (select count(*) from messages m where m.org_id = p_org and m.driver_id = d.id
                   and m.read_at is null and m.sender_member_id = d.member_id)) r
      from drivers d
      left join lateral (select body, created_at, sender_member_id from messages m
                          where m.org_id = p_org and m.driver_id = d.id
                          order by created_at desc limit 1) lm on true
     where d.org_id = p_org and d.archived_at is null) q);
end $$;

-- ---------- grants
revoke execute on function _miles_between(double precision, double precision, double precision, double precision) from public;
revoke execute on function _active_load(uuid) from public;
revoke execute on function _next_stop_eta(uuid, double precision, double precision, timestamptz) from public;
revoke execute on function _clean_body(text) from public;
revoke execute on function _thread_driver(uuid, uuid) from public;
revoke execute on function driver_ping(uuid, jsonb) from public;
revoke execute on function fleet_positions(uuid) from public;
revoke execute on function load_track(uuid) from public;
revoke execute on function create_tracking_link(uuid, int) from public;
revoke execute on function revoke_tracking_link(uuid) from public;
revoke execute on function public_tracking(text) from public;
revoke execute on function send_message(uuid, uuid, text, uuid) from public;
revoke execute on function send_alert(uuid, uuid[], text, uuid) from public;
revoke execute on function driver_send_message(uuid, text, uuid) from public;
revoke execute on function message_thread(uuid, uuid, int) from public;
revoke execute on function mark_thread_read(uuid, uuid) from public;
revoke execute on function message_threads(uuid) from public;

grant execute on function driver_ping(uuid, jsonb) to authenticated;
grant execute on function fleet_positions(uuid) to authenticated;
grant execute on function load_track(uuid) to authenticated;
grant execute on function create_tracking_link(uuid, int) to authenticated;
grant execute on function revoke_tracking_link(uuid) to authenticated;
grant execute on function public_tracking(text) to authenticated;
grant execute on function send_message(uuid, uuid, text, uuid) to authenticated;
grant execute on function send_alert(uuid, uuid[], text, uuid) to authenticated;
grant execute on function driver_send_message(uuid, text, uuid) to authenticated;
grant execute on function message_thread(uuid, uuid, int) to authenticated;
grant execute on function mark_thread_read(uuid, uuid) to authenticated;
grant execute on function message_threads(uuid) to authenticated;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    grant execute on function public_tracking(text) to anon;
  end if;
end $$;
