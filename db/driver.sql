-- Module 10: driver app. Loads after team.sql.
-- Drivers no longer UPDATE loads / load_stops / load_drivers directly (that let them
-- change rates). Everything a driver does goes through these RPCs, which only touch
-- the columns the action needs and enforce stop order.

drop policy if exists drv_loads_status on loads;
drop policy if exists drv_stops_upd on load_stops;
drop policy if exists drv_load_drivers_accept on load_drivers;
-- stop_events are written by stop_arrive / stop_depart; drivers read them.
drop policy if exists drv_events on stop_events;
create policy drv_events on stop_events for select
  using (has_role(org_id,'driver') and driver_on_load(load_id));

-- Detention clock: starts at the later of arrival and appointment (arriving early
-- earns nothing), runs past free time until departure (or now while still there).
create or replace function stop_detention_min(p_arrived timestamptz, p_departed timestamptz,
                                              p_appt timestamptz, p_free_min int, p_now timestamptz default now())
returns int language sql immutable set search_path = public as $$
  select case when p_arrived is null then 0 else
    greatest(floor(extract(epoch from coalesce(p_departed, p_now) - greatest(p_arrived, p_appt)) / 60)
             - coalesce(p_free_min, 0), 0)::int end
$$;

-- The caller's active assignment on a load (null if none). Staff get null too.
create or replace function _my_assignment(p_load uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select ld.id from load_drivers ld
   where ld.load_id = p_load and ld.driver_id in (select my_driver_ids()) and ld.rejected_at is null
   order by ld.assigned_at limit 1
$$;

create or replace function _my_member(p_org uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select id from members where org_id = p_org and user_id = auth.uid() and archived_at is null limit 1
$$;

-- ---------- accept / reject
create or replace function driver_accept_load(p_load uuid) returns load_status
language plpgsql security definer set search_path = public as $$
declare l record; v_ld uuid := _my_assignment(p_load);
begin
  select id, org_id, status into l from loads where id = p_load;
  if l.id is null or v_ld is null or not has_role(l.org_id,'driver') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if l.status not in ('booked','assigned','accepted') and
     not exists (select 1 from load_drivers where id = v_ld and accepted_at is not null) then
    raise exception 'this load is already %', l.status;
  end if;
  update load_drivers set accepted_at = coalesce(accepted_at, now()) where id = v_ld;
  if l.status in ('booked','assigned') then
    update loads set status = 'accepted' where id = p_load;
    return 'accepted';
  end if;
  return l.status;
end $$;

create or replace function driver_reject_load(p_load uuid, p_reason text default null) returns load_status
language plpgsql security definer set search_path = public as $$
declare l record; v_ld uuid := _my_assignment(p_load); v_drv uuid; v_new load_status;
begin
  select id, org_id, status, load_number into l from loads where id = p_load;
  if l.id is null or v_ld is null or not has_role(l.org_id,'driver') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if l.status not in ('booked','assigned','accepted')
     or exists (select 1 from load_stops where load_id = p_load and arrived_at is not null) then
    raise exception 'the trip has started; call dispatch to drop this load';
  end if;
  update load_drivers set rejected_at = now(), accepted_at = null where id = v_ld returning driver_id into v_drv;
  v_new := l.status;
  if not exists (select 1 from load_drivers where load_id = p_load and rejected_at is null) then
    v_new := 'booked';
    update loads set status = v_new where id = p_load;
  end if;
  insert into messages(org_id, driver_id, load_id, sender_member_id, body)
  values (l.org_id, v_drv, p_load, _my_member(l.org_id),
          'Turned down load ' || l.load_number || coalesce(': ' || nullif(trim(p_reason), ''), '.'));
  return v_new;
end $$;

-- ---------- arrive / depart
-- p_at lets the offline queue send the time the button was pressed. A retry with
-- the same time is a no-op, so queued actions can be replayed safely.
create or replace function _stop_guard(p_stop uuid, p_at timestamptz, out s load_stops, out l loads)
language plpgsql security definer set search_path = public as $$
begin
  select * into s from load_stops where id = p_stop;
  if s.id is null then raise exception 'not allowed' using errcode = '42501'; end if;
  select * into l from loads where id = s.load_id;
  if not (has_role(l.org_id,'owner','admin','dispatcher')
          or (has_role(l.org_id,'driver') and _my_assignment(l.id) is not null)) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_at > now() + interval '5 minutes' then raise exception 'that time is in the future'; end if;
  if p_at < now() - interval '7 days' then raise exception 'that time is more than 7 days ago'; end if;
end $$;

create or replace function stop_arrive(p_stop uuid, p_at timestamptz default null,
                                       p_lat double precision default null, p_lng double precision default null)
returns load_status language plpgsql security definer set search_path = public as $$
declare g record; v_at timestamptz := coalesce(p_at, now()); v_prev timestamptz; v_new load_status;
begin
  select * into g from _stop_guard(p_stop, v_at);
  if (g.s).arrived_at is not null then
    if (g.s).arrived_at = v_at then return (g.l).status; end if;
    raise exception 'already checked in at this stop';
  end if;
  if (g.l).status not in ('booked','assigned','accepted','en_route_pickup','at_pickup','in_transit','at_delivery') then
    raise exception 'this load is %', (g.l).status;
  end if;
  if exists (select 1 from load_stops where load_id = (g.l).id and seq < (g.s).seq and departed_at is null) then
    raise exception 'check out of the earlier stop first';
  end if;
  select max(departed_at) into v_prev from load_stops where load_id = (g.l).id and seq < (g.s).seq;
  if v_at < v_prev then raise exception 'arrival is before you left the last stop'; end if;

  update load_stops set arrived_at = v_at where id = p_stop;
  insert into stop_events(org_id, load_id, stop_id, kind, occurred_at, source, lat, lng, created_by)
  values ((g.l).org_id, (g.l).id, p_stop, 'arrived', v_at,
          case when p_lat is null then 'manual' else 'gps' end::miles_source, p_lat, p_lng, _my_member((g.l).org_id));
  -- Checking in counts as accepting.
  update load_drivers set accepted_at = coalesce(accepted_at, v_at) where id = _my_assignment((g.l).id);
  v_new := case (g.s).type when 'pickup' then 'at_pickup' when 'delivery' then 'at_delivery' else 'in_transit' end;
  update loads set status = v_new where id = (g.l).id and status <> v_new;
  return v_new;
end $$;

create or replace function stop_depart(p_stop uuid, p_at timestamptz default null,
                                       p_lat double precision default null, p_lng double precision default null)
returns load_status language plpgsql security definer set search_path = public as $$
declare g record; v_at timestamptz := coalesce(p_at, now()); v_new load_status;
begin
  select * into g from _stop_guard(p_stop, v_at);
  if (g.s).departed_at is not null then
    if (g.s).departed_at = v_at then return (g.l).status; end if;
    raise exception 'already checked out of this stop';
  end if;
  if (g.s).arrived_at is null then raise exception 'check in at this stop first'; end if;
  if v_at < (g.s).arrived_at then raise exception 'departure is before arrival'; end if;

  update load_stops set departed_at = v_at where id = p_stop;
  insert into stop_events(org_id, load_id, stop_id, kind, occurred_at, source, lat, lng, created_by)
  values ((g.l).org_id, (g.l).id, p_stop, 'departed', v_at,
          case when p_lat is null then 'manual' else 'gps' end::miles_source, p_lat, p_lng, _my_member((g.l).org_id));
  v_new := case when exists (select 1 from load_stops where load_id = (g.l).id and seq > (g.s).seq)
                then 'in_transit' else 'delivered' end;
  update loads set status = v_new where id = (g.l).id and status <> v_new;
  return v_new;
end $$;

-- ---------- the driver's board: everything the app shows, in one call (cached offline)
create or replace function driver_board(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_drv record; v_loads jsonb; v_due jsonb;
begin
  if not has_role(p_org,'driver') then raise exception 'not allowed' using errcode = '42501'; end if;
  select d.id, trim(d.first_name || ' ' || coalesce(d.last_name,'')) nm into v_drv
    from drivers d where d.org_id = p_org and d.id in (select my_driver_ids()) limit 1;
  if v_drv.id is null then raise exception 'no driver profile is linked to your login; ask dispatch'; end if;

  select coalesce(jsonb_agg(x order by x->>'first_appt' nulls last), '[]') into v_loads from (
    select jsonb_build_object(
      'id', l.id, 'load_number', l.load_number, 'status', l.status, 'driver_notes', l.driver_notes,
      'required_docs', l.required_docs, 'accepted_at', ld.accepted_at, 'assigned_at', ld.assigned_at,
      'loaded_miles', l.loaded_miles, 'equipment_type', l.equipment_type,
      'first_appt', (select min(appt_start) from load_stops where load_id = l.id),
      'docs', (select coalesce(jsonb_agg(distinct d.type), '[]') from documents d where d.load_id = l.id and d.org_id = p_org),
      'stops', (select jsonb_agg(jsonb_build_object(
          'id', s.id, 'seq', s.seq, 'type', s.type, 'name', s.name, 'address', s.address,
          'appt_start', s.appt_start, 'appt_end', s.appt_end, 'ref_number', s.ref_number,
          'contact_name', s.contact_name, 'contact_phone', s.contact_phone, 'instructions', s.instructions,
          'arrived_at', s.arrived_at, 'departed_at', s.departed_at, 'free_time_min', s.free_time_min,
          'detention_min', stop_detention_min(s.arrived_at, s.departed_at, s.appt_start, s.free_time_min))
          order by s.seq) from load_stops s where s.load_id = l.id)) x
      from loads l join load_drivers ld on ld.load_id = l.id
     where l.org_id = p_org and ld.driver_id = v_drv.id and ld.rejected_at is null
       and (l.status in ('booked','assigned','accepted','en_route_pickup','at_pickup','in_transit','at_delivery')
            or (l.status = 'delivered' and l.updated_at > now() - interval '3 days'))
  ) q;

  select coalesce(jsonb_agg(to_jsonb(c) order by c.due_on nulls first), '[]') into v_due
    from compliance_due(p_org, 30) c where c.subject_kind = 'driver' and c.subject_id = v_drv.id;

  return jsonb_build_object('driver_id', v_drv.id, 'driver_name', v_drv.nm, 'loads', v_loads, 'due', v_due);
end $$;

revoke execute on function _my_assignment(uuid) from public;
revoke execute on function _my_member(uuid) from public;
revoke execute on function _stop_guard(uuid, timestamptz) from public;
revoke execute on function driver_accept_load(uuid) from public;
revoke execute on function driver_reject_load(uuid, text) from public;
revoke execute on function stop_arrive(uuid, timestamptz, double precision, double precision) from public;
revoke execute on function stop_depart(uuid, timestamptz, double precision, double precision) from public;
revoke execute on function driver_board(uuid) from public;
grant execute on function driver_accept_load(uuid) to authenticated;
grant execute on function driver_reject_load(uuid, text) to authenticated;
grant execute on function stop_arrive(uuid, timestamptz, double precision, double precision) to authenticated;
grant execute on function stop_depart(uuid, timestamptz, double precision, double precision) to authenticated;
grant execute on function driver_board(uuid) to authenticated;
grant execute on function stop_detention_min(timestamptz, timestamptz, timestamptz, int, timestamptz) to authenticated;

-- driver RLS looks up drivers by member and assignments by driver on every request
create index if not exists drivers_member_id_idx on drivers (member_id);
create index if not exists load_drivers_driver_id_idx on load_drivers (driver_id);
