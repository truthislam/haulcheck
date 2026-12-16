-- =====================================================================
-- Haulcheck ops RPCs: manual loads and stop editing.
-- Load after books.sql. On Supabase, re-run harden.sql after this file.
--
-- Clients can't call next_number (service role only on live), so a load
-- typed by hand is made here. Stops are saved in one call so the
-- unique (load_id, seq) rule never trips while reordering, and stop ids
-- survive (stop_events and documents point at them).
--
-- p_data shape (same as the rate con result, plus customer_id):
-- { customer_id, customer_ref, po_numbers[], equipment_type, rate_basis,
--   rate_quantity, linehaul_cents, fuel_surcharge_cents, income_source,
--   commodity, weight_lbs, pieces, pallets, temp_min_f, temp_max_f, hazmat,
--   loaded_miles, empty_miles, notes, driver_notes, truck_id, trailer_id,
--   stops:[{id?, type, location_id, name, address, appt_start, appt_end,
--           ref_number, contact_name, contact_phone, instructions}],
--   charges:[{code, description, quantity, unit_rate_cents, amount_cents}] }
-- =====================================================================

create or replace function _check_stops(p_stops jsonb)
returns void language plpgsql immutable set search_path = public as $$
begin
  if jsonb_typeof(p_stops) is distinct from 'array'
     or not exists (select 1 from jsonb_array_elements(p_stops) x where x->>'type' = 'pickup')
     or not exists (select 1 from jsonb_array_elements(p_stops) x where x->>'type' = 'delivery') then
    raise exception 'need at least one pickup and one delivery stop';
  end if;
end $$;

create or replace function create_load(p_org uuid, p_data jsonb)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_member uuid; v_cust uuid; v_load uuid; s jsonb; c jsonb; i int := 0;
  v_qty numeric; v_unit numeric; v_amt bigint; v_ct uuid;
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  perform _check_stops(p_data->'stops');
  if coalesce((p_data->>'linehaul_cents')::bigint, -1) < 0 then
    raise exception 'linehaul_cents required';
  end if;

  if p_data->>'customer_id' is not null then
    select id into v_cust from customers where id = (p_data->>'customer_id')::uuid and org_id = p_org;
    if v_cust is null then raise exception 'customer not in org'; end if;
  end if;
  if p_data->>'truck_id' is not null and not exists
     (select 1 from assets where id = (p_data->>'truck_id')::uuid and org_id = p_org and kind = 'truck') then
    raise exception 'truck not in org';
  end if;
  if p_data->>'trailer_id' is not null and not exists
     (select 1 from assets where id = (p_data->>'trailer_id')::uuid and org_id = p_org and kind = 'trailer') then
    raise exception 'trailer not in org';
  end if;

  select id into v_member from members
   where org_id = p_org and user_id = auth.uid() and archived_at is null;

  insert into loads (org_id, load_number, customer_id, customer_ref, po_numbers, status,
                     equipment_type, rate_basis, rate_quantity, linehaul_cents, fuel_surcharge_cents,
                     income_source, commodity, weight_lbs, pieces, pallets, temp_min_f, temp_max_f,
                     hazmat, loaded_miles, empty_miles, notes, driver_notes, truck_id, trailer_id,
                     source, created_by, dispatcher_id)
  values (p_org, next_number(p_org, 'load', 'L-'), v_cust,
          nullif(p_data->>'customer_ref', ''),
          coalesce(array(select jsonb_array_elements_text(coalesce(p_data->'po_numbers', '[]'))), '{}'),
          'booked',
          nullif(p_data->>'equipment_type', '')::equipment_type,
          coalesce(nullif(p_data->>'rate_basis', '')::rate_basis, 'flat'),
          (p_data->>'rate_quantity')::numeric,
          (p_data->>'linehaul_cents')::bigint,
          coalesce((p_data->>'fuel_surcharge_cents')::bigint, 0),
          coalesce(nullif(p_data->>'income_source', '')::income_source, 'broker'),
          nullif(p_data->>'commodity', ''), (p_data->>'weight_lbs')::int,
          (p_data->>'pieces')::int, (p_data->>'pallets')::int,
          (p_data->>'temp_min_f')::numeric, (p_data->>'temp_max_f')::numeric,
          coalesce((p_data->>'hazmat')::boolean, false),
          (p_data->>'loaded_miles')::numeric, (p_data->>'empty_miles')::numeric,
          nullif(p_data->>'notes', ''), nullif(p_data->>'driver_notes', ''),
          (p_data->>'truck_id')::uuid, (p_data->>'trailer_id')::uuid,
          'manual', v_member, v_member)
  returning id into v_load;

  for s in select * from jsonb_array_elements(p_data->'stops') loop
    i := i + 1;
    insert into load_stops (org_id, load_id, seq, type, location_id, name, address, appt_start, appt_end,
                            ref_number, contact_name, contact_phone, instructions)
    values (p_org, v_load, i, (s->>'type')::stop_type,
            (select id from locations where id = (s->>'location_id')::uuid and org_id = p_org),
            s->>'name', s->'address',
            (s->>'appt_start')::timestamptz, (s->>'appt_end')::timestamptz,
            s->>'ref_number', s->>'contact_name', s->>'contact_phone', s->>'instructions');
  end loop;

  for c in select * from jsonb_array_elements(coalesce(p_data->'charges', '[]')) loop
    v_qty  := coalesce((c->>'quantity')::numeric, 1);
    v_amt  := coalesce((c->>'amount_cents')::bigint, round(v_qty * (c->>'unit_rate_cents')::numeric));
    v_unit := coalesce((c->>'unit_rate_cents')::numeric, v_amt / nullif(v_qty, 0));
    if v_amt is null then raise exception 'charge needs an amount'; end if;
    select id into v_ct from charge_types where org_id = p_org and code = upper(c->>'code');
    insert into load_charges (org_id, load_id, charge_type_id, party, quantity, unit_rate_cents,
                              amount_cents, note)
    values (p_org, v_load, v_ct, 'customer', v_qty, coalesce(v_unit, v_amt), v_amt, c->>'description');
  end loop;

  return v_load;
end $$;

-- Replace a load's stops in one go. Stops sent with an id are kept (and
-- reordered/edited); stops left out are deleted; stops without an id are new.
create or replace function save_load_stops(p_load uuid, p_stops jsonb)
returns void
language plpgsql security definer set search_path = public as $$
declare v_org uuid; s jsonb; i int := 0; v_id uuid;
begin
  select org_id into v_org from loads where id = p_load for update;
  if v_org is null or not has_role(v_org, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  perform _check_stops(p_stops);

  delete from load_stops
   where load_id = p_load
     and id not in (select (x->>'id')::uuid from jsonb_array_elements(p_stops) x where x->>'id' is not null);
  update load_stops set seq = -seq - 1000 where load_id = p_load;   -- park seqs out of the way

  for s in select * from jsonb_array_elements(p_stops) loop
    i := i + 1;
    v_id := (s->>'id')::uuid;
    if v_id is not null then
      update load_stops
         set seq = i, type = (s->>'type')::stop_type,
             location_id = (select id from locations where id = (s->>'location_id')::uuid and org_id = v_org),
             name = s->>'name', address = s->'address',
             appt_start = (s->>'appt_start')::timestamptz, appt_end = (s->>'appt_end')::timestamptz,
             ref_number = s->>'ref_number', contact_name = s->>'contact_name',
             contact_phone = s->>'contact_phone', instructions = s->>'instructions'
       where id = v_id and load_id = p_load;
      if not found then raise exception 'stop not on this load'; end if;
    else
      insert into load_stops (org_id, load_id, seq, type, location_id, name, address, appt_start, appt_end,
                              ref_number, contact_name, contact_phone, instructions)
      values (v_org, p_load, i, (s->>'type')::stop_type,
              (select id from locations where id = (s->>'location_id')::uuid and org_id = v_org),
              s->>'name', s->'address',
              (s->>'appt_start')::timestamptz, (s->>'appt_end')::timestamptz,
              s->>'ref_number', s->>'contact_name', s->>'contact_phone', s->>'instructions');
    end if;
  end loop;
  update loads set updated_at = now() where id = p_load;
end $$;

-- Double-booking check for the dispatch board: other live loads for this
-- driver whose stop window overlaps this load's window.
create or replace function driver_conflicts(p_load uuid, p_driver uuid)
returns table (load_id uuid, load_number text, first_appt timestamptz, last_appt timestamptz)
language sql stable security invoker set search_path = public as $$
  with w as (
    select min(coalesce(appt_start, appt_end)) a, max(coalesce(appt_end, appt_start)) b
      from load_stops where load_id = p_load
  )
  select l.id, l.load_number, min(coalesce(s.appt_start, s.appt_end)), max(coalesce(s.appt_end, s.appt_start))
    from load_drivers ld
    join loads l on l.id = ld.load_id
    join load_stops s on s.load_id = l.id
   where ld.driver_id = p_driver and l.id <> p_load
     and l.status not in ('delivered', 'completed', 'cancelled', 'tonu')
   group by l.id, l.load_number
  having (select a from w) is not null
     and min(coalesce(s.appt_start, s.appt_end)) <= (select b from w)
     and max(coalesce(s.appt_end, s.appt_start)) >= (select a from w)
$$;
