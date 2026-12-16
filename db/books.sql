-- =====================================================================
-- Books RPCs: statement import, fuel card import, Money Home numbers.
-- Run AFTER app.sql.  Views they read (money_ledger, ifta_quarterly) live in schema.sql.
-- =====================================================================

-- ---------- upload any AI-read document (rate con or Amazon Relay payment statement)
create or replace function queue_document(
  p_org uuid, p_kind text, p_storage_path text, p_file_name text, p_mime text, p_size bigint, p_sha256 text)
returns uuid  -- extraction id (existing one if the same file was already uploaded)
language plpgsql security definer set search_path = public as $$
declare v_doc uuid; v_ex uuid; v_member uuid;
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_kind not in ('rate_con', 'relay_statement') then
    raise exception 'unknown document kind %', p_kind;
  end if;
  if split_part(p_storage_path, '/', 1) <> p_org::text then
    raise exception 'storage path must start with org id';
  end if;
  if p_sha256 is not null then
    select d.id into v_doc from documents d where d.org_id = p_org and d.sha256 = p_sha256;
    if v_doc is not null then
      select id into v_ex from document_extractions
       where document_id = v_doc order by created_at desc limit 1;
      if v_ex is not null then return v_ex; end if;
    end if;
  end if;
  select id into v_member from members
   where org_id = p_org and user_id = auth.uid() and archived_at is null;
  if v_doc is null then
    insert into documents (org_id, type, storage_path, file_name, mime_type, size_bytes, sha256,
                           visible_to_driver, source, uploaded_by)
    values (p_org, p_kind::doc_type, p_storage_path, p_file_name, p_mime, p_size, p_sha256,
            false, 'upload', v_member)
    returning id into v_doc;
  end if;
  insert into document_extractions (org_id, document_id, kind)
  values (p_org, v_doc, p_kind) returning id into v_ex;
  return v_ex;
end $$;

-- the one truck of a one-truck outfit (null when there are none or several)
create or replace function sole_truck(p_org uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select case when count(*) = 1 then (array_agg(id))[1] end
    from assets where org_id = p_org and kind = 'truck' and archived_at is null
$$;

-- ---------- reviewer accepts a statement: one finished, paid load per trip
-- p_result: { period_start, period_end,
--             trips: [{ trip_id, date, origin, destination, miles,
--                       linehaul_cents, fuel_surcharge_cents, other_cents, other_description }] }
-- Trips already in the books (same trip id) are skipped, so re-uploading a statement is safe.
create or replace function create_loads_from_statement(p_extraction uuid, p_result jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  e document_extractions;
  v_member uuid; v_cust uuid; v_truck uuid; v_load uuid; v_other uuid;
  t jsonb; v_ref text; v_day date; v_extra bigint;
  v_created int := 0; v_skipped int := 0; v_total bigint := 0;
begin
  select * into e from document_extractions where id = p_extraction for update;
  if e.id is null or not has_role(e.org_id, 'owner', 'admin', 'dispatcher', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if e.kind <> 'relay_statement' then raise exception 'not a statement'; end if;
  if e.status <> 'needs_review' then
    raise exception 'extraction is %, expected needs_review', e.status;
  end if;
  if jsonb_typeof(p_result->'trips') <> 'array' or jsonb_array_length(p_result->'trips') = 0 then
    raise exception 'statement has no trips';
  end if;

  select id into v_member from members
   where org_id = e.org_id and user_id = auth.uid() and archived_at is null;
  select id into v_cust from customers
   where org_id = e.org_id and lower(name) = 'amazon relay' and archived_at is null limit 1;
  if v_cust is null then
    insert into customers (org_id, name, is_broker, payment_terms_days)
    values (e.org_id, 'Amazon Relay', false, 7) returning id into v_cust;
  end if;
  v_truck := sole_truck(e.org_id);
  select id into v_other from charge_types where org_id = e.org_id and code = 'OTHER';

  for t in select * from jsonb_array_elements(p_result->'trips') loop
    v_ref := nullif(btrim(t->>'trip_id'), '');
    v_day := coalesce((t->>'date')::date, (p_result->>'period_end')::date);
    if v_ref is null then raise exception 'every trip needs a trip id'; end if;
    if v_day is null then raise exception 'trip % needs a date', v_ref; end if;
    if coalesce((t->>'linehaul_cents')::bigint, -1) < 0 then
      raise exception 'trip % needs a pay amount', v_ref;
    end if;
    if exists (select 1 from loads where org_id = e.org_id and income_source = 'relay'
                                     and customer_ref = v_ref) then
      v_skipped := v_skipped + 1;
      continue;
    end if;

    insert into loads (org_id, load_number, customer_id, customer_ref, status, billing_status,
                       truck_id, income_source, earned_on, linehaul_cents, fuel_surcharge_cents,
                       loaded_miles, miles_source, required_docs, source, created_by)
    values (e.org_id, next_number(e.org_id, 'load', 'L-'), v_cust, v_ref, 'completed', 'paid',
            v_truck, 'relay', v_day, (t->>'linehaul_cents')::bigint,
            coalesce((t->>'fuel_surcharge_cents')::bigint, 0),
            (t->>'miles')::numeric, case when t->>'miles' is not null then 'manual'::miles_source end,
            '{}', 'import', v_member)
    returning id into v_load;

    if nullif(t->>'origin', '') is not null then
      insert into load_stops (org_id, load_id, seq, type, name) values (e.org_id, v_load, 1, 'pickup', t->>'origin');
    end if;
    if nullif(t->>'destination', '') is not null then
      insert into load_stops (org_id, load_id, seq, type, name) values (e.org_id, v_load, 2, 'delivery', t->>'destination');
    end if;

    v_extra := coalesce((t->>'other_cents')::bigint, 0);
    if v_extra <> 0 then
      insert into load_charges (org_id, load_id, charge_type_id, party, quantity, unit_rate_cents,
                                amount_cents, from_document_id, note)
      values (e.org_id, v_load, v_other, 'customer', 1, v_extra, v_extra, e.document_id,
              coalesce(nullif(t->>'other_description', ''), 'Statement adjustment'));
    end if;

    v_created := v_created + 1;
    v_total := v_total + (t->>'linehaul_cents')::bigint
             + coalesce((t->>'fuel_surcharge_cents')::bigint, 0) + v_extra;
  end loop;

  update document_extractions
     set status = 'accepted', matched_customer_id = v_cust, reviewed_by = v_member, reviewed_at = now(),
         corrections = case when e.result is distinct from p_result
                            then jsonb_build_object('ai', e.result, 'human', p_result) end
   where id = e.id;

  return jsonb_build_object('created', v_created, 'skipped', v_skipped, 'money_in_cents', v_total);
end $$;

-- ---------- fuel card rows (the browser parses the CSV; this validates, de-dupes and stores)
-- p_rows: [{ txn_id, purchased_at, state, city, vendor, unit, gallons, def_gallons, reefer_gallons,
--            total_cents, discount_cents, odometer }]
-- Truck per row: matching unit number > p_truck > the org's only truck.
-- Same card transaction twice = stored once, so overlapping exports are safe.
create or replace function import_fuel_rows(p_org uuid, p_truck uuid, p_provider text, p_rows jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r jsonb; i int := 0; v_truck uuid; v_default uuid; v_state text; v_at timestamptz;
  v_gal numeric; v_total bigint; v_txn text; v_hit int;
  v_in int := 0; v_dup int := 0; v_bad jsonb := '[]'; v_spent bigint := 0;
  v_provider text := lower(nullif(btrim(p_provider), ''));
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_provider is null then raise exception 'card provider required'; end if;
  if jsonb_typeof(p_rows) <> 'array' then raise exception 'rows must be a list'; end if;
  if jsonb_array_length(p_rows) > 5000 then raise exception 'too many rows (max 5000 per import)'; end if;
  if p_truck is not null then
    select id into v_default from assets where id = p_truck and org_id = p_org and kind = 'truck';
    if v_default is null then raise exception 'truck not in org'; end if;
  else
    v_default := sole_truck(p_org);
  end if;

  for r in select * from jsonb_array_elements(p_rows) loop
    i := i + 1;
    begin
      v_state := upper(btrim(coalesce(r->>'state', '')));
      v_at    := (r->>'purchased_at')::timestamptz;
      v_gal   := coalesce((r->>'gallons')::numeric, 0);
      v_total := (r->>'total_cents')::bigint;
      if v_state !~ '^[A-Z]{2}$' then raise exception 'state must be 2 letters'; end if;
      if v_at is null then raise exception 'date missing'; end if;
      if v_gal < 0 or v_gal > 1000 then raise exception 'gallons out of range'; end if;
      if v_total is null or v_total < 0 then raise exception 'amount missing'; end if;

      v_truck := null;
      if nullif(btrim(r->>'unit'), '') is not null then
        select id into v_truck from assets
         where org_id = p_org and kind = 'truck' and archived_at is null
           and lower(unit_number) = lower(btrim(r->>'unit'));
      end if;
      v_truck := coalesce(v_truck, v_default);
      if v_truck is null then raise exception 'no truck matches this row'; end if;

      v_txn := coalesce(nullif(btrim(r->>'txn_id'), ''),
                        'auto-' || md5(v_at::text || v_state || v_gal::text || v_total::text || v_truck::text));
      insert into fuel_purchases (org_id, truck_id, purchased_at, state, city, vendor, gallons,
                                  def_gallons, reefer_gallons, total_cents, discount_cents, odometer,
                                  source, card_provider, card_txn_id)
      values (p_org, v_truck, v_at, v_state, nullif(r->>'city', ''), nullif(r->>'vendor', ''), v_gal,
              coalesce((r->>'def_gallons')::numeric, 0), coalesce((r->>'reefer_gallons')::numeric, 0),
              v_total, coalesce((r->>'discount_cents')::bigint, 0), (r->>'odometer')::int,
              'fuel_card_import', v_provider, v_txn)
      on conflict (org_id, card_provider, card_txn_id) do nothing;
      get diagnostics v_hit = row_count;
      if v_hit = 1 then
        v_in := v_in + 1;
        v_spent := v_spent + v_total - coalesce((r->>'discount_cents')::bigint, 0);
      else
        v_dup := v_dup + 1;
      end if;
    exception when others then
      -- one bad line never sinks the whole file; the owner sees which lines and why
      if sqlstate = '42501' then raise; end if;
      v_bad := v_bad || jsonb_build_object('row', i, 'reason', sqlerrm);
    end;
  end loop;

  return jsonb_build_object('inserted', v_in, 'duplicates', v_dup, 'invalid', v_bad,
                            'spent_cents', v_spent);
end $$;

-- ---------- Money Home: one call, every number on the screen
-- Runs as the caller, so row-level security still decides what they can see.
create or replace function money_summary(p_org uuid, p_from date, p_to date)
returns jsonb
language plpgsql stable set search_path = public as $$
declare
  v_in bigint; v_out bigint; v_miles numeric; v_loads int; v_pct numeric; v_cats jsonb; v_days jsonb;
begin
  if not has_role(p_org, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'bad date range'; end if;

  select coalesce(sum(amount_cents) filter (where direction = 'in'), 0),
         coalesce(sum(amount_cents) filter (where direction = 'out'), 0)
    into v_in, v_out
    from money_ledger where org_id = p_org and day between p_from and p_to;

  select coalesce(sum(coalesce(l.loaded_miles, 0) + coalesce(l.empty_miles, 0)), 0), count(*)
    into v_miles, v_loads
    from loads l join organizations o on o.id = l.org_id
   where l.org_id = p_org and l.status not in ('draft', 'cancelled')
     and coalesce(l.earned_on, (l.created_at at time zone o.timezone)::date) between p_from and p_to;

  select coalesce(jsonb_agg(jsonb_build_object('direction', direction, 'category', category,
                                               'amount_cents', amt) order by direction, amt desc), '[]')
    into v_cats
    from (select direction, category, sum(amount_cents) amt from money_ledger
           where org_id = p_org and day between p_from and p_to group by 1, 2) c;

  select coalesce(jsonb_agg(jsonb_build_object('day', day, 'in_cents', i, 'out_cents', o) order by day), '[]')
    into v_days
    from (select day, coalesce(sum(amount_cents) filter (where direction = 'in'), 0) i,
                 coalesce(sum(amount_cents) filter (where direction = 'out'), 0) o
            from money_ledger where org_id = p_org and day between p_from and p_to group by 1) d;

  select tax_set_aside_pct into v_pct from organizations where id = p_org;

  return jsonb_build_object(
    'from', p_from, 'to', p_to,
    'money_in_cents', v_in, 'money_out_cents', v_out, 'profit_cents', v_in - v_out,
    'miles', v_miles, 'loads', v_loads,
    'cost_per_mile_cents',   case when v_miles > 0 then round(v_out / v_miles, 1) end,
    'income_per_mile_cents', case when v_miles > 0 then round(v_in / v_miles, 1) end,
    'profit_per_load_cents', case when v_loads > 0 then round((v_in - v_out)::numeric / v_loads) end,
    'tax_set_aside_pct', v_pct,
    'tax_set_aside_cents', round(greatest(v_in - v_out, 0) * v_pct),
    'by_category', v_cats, 'by_day', v_days);
end $$;

create or replace function set_tax_set_aside(p_org uuid, p_pct numeric) returns numeric
language plpgsql security definer set search_path = public as $$
begin
  if not has_role(p_org, 'owner', 'admin') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_pct is null or p_pct < 0 or p_pct > 1 then raise exception 'percentage must be between 0 and 1'; end if;
  update organizations set tax_set_aside_pct = p_pct where id = p_org;
  return p_pct;
end $$;

-- signed-in users only (each function checks the caller's role itself)
revoke execute on function queue_document(uuid, text, text, text, text, bigint, text) from public;
revoke execute on function create_loads_from_statement(uuid, jsonb) from public;
revoke execute on function import_fuel_rows(uuid, uuid, text, jsonb) from public;
revoke execute on function money_summary(uuid, date, date) from public;
revoke execute on function set_tax_set_aside(uuid, numeric) from public;
revoke execute on function sole_truck(uuid) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function queue_document(uuid, text, text, text, text, bigint, text) from anon;
    revoke execute on function create_loads_from_statement(uuid, jsonb) from anon;
    revoke execute on function import_fuel_rows(uuid, uuid, text, jsonb) from anon;
    revoke execute on function money_summary(uuid, date, date) from anon;
    revoke execute on function set_tax_set_aside(uuid, numeric) from anon;
    revoke execute on function sole_truck(uuid) from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function queue_document(uuid, text, text, text, text, bigint, text) to authenticated;
    grant execute on function create_loads_from_statement(uuid, jsonb) to authenticated;
    grant execute on function import_fuel_rows(uuid, uuid, text, jsonb) to authenticated;
    grant execute on function money_summary(uuid, date, date) to authenticated;
    grant execute on function set_tax_set_aside(uuid, numeric) to authenticated;
  end if;
end $$;
