-- =====================================================================
-- Rate-con pipeline — run AFTER schema.sql and rls.sql.
--
--   1. client uploads PDF to storage, inserts documents (type rate_con)
--      and document_extractions (status queued)            [RLS: staff]
--   2. worker (service role) claim_extraction_jobs() -> calls Claude ->
--      complete_extraction() / fail_extraction()          -> needs_review
--   3. human edits the result on the review screen, then
--      create_load_from_extraction() or reject_extraction()
--
-- Result JSON (also the shape the review screen edits):
-- { customer:{name,mc_number,dot_number,billing_email,phone,address},
--   customer_ref, po_numbers[], equipment_type, rate_basis, rate_quantity,
--   linehaul_cents, fuel_surcharge_cents, total_rate_cents,
--   commodity, weight_lbs, pieces, pallets, temp_min_f, temp_max_f, hazmat,
--   loaded_miles, notes, driver_notes,
--   stops:[{type,name,address{line1,city,state,zip},appt_start,appt_end,
--           ref_number,contact_name,contact_phone,instructions}],
--   charges:[{code,description,quantity,unit_rate_cents,amount_cents}] }
-- =====================================================================

-- ---------- worker side (service role only)

-- Claim up to p_limit jobs; also reclaims jobs stuck in processing > 10 min.
create or replace function claim_extraction_jobs(p_limit int default 5)
returns setof document_extractions
language plpgsql security definer set search_path = public as $$
begin
  return query
  update document_extractions e
     set status = 'processing', started_at = now(), attempts = e.attempts + 1, error = null
   where e.id in (
     select id from document_extractions
      where (status = 'queued'
             or (status = 'processing' and started_at < now() - interval '10 minutes'))
        and attempts < 3
      order by created_at
      limit p_limit
      for update skip locked)
  returning e.*;
end $$;

create or replace function complete_extraction(
  p_id uuid, p_result jsonb, p_confidence jsonb, p_warnings text[],
  p_model text, p_prompt_version text, p_cost_usd_micros bigint)
returns void
language plpgsql security definer set search_path = public as $$
declare v_org uuid; v_cust uuid; v_dup text;
begin
  select org_id into v_org from document_extractions
   where id = p_id and status = 'processing' for update;
  if v_org is null then raise exception 'extraction % not processing', p_id; end if;

  select id into v_cust from customers
   where org_id = v_org and archived_at is null
     and mc_number = regexp_replace(coalesce(p_result #>> '{customer,mc_number}', ''), '\D', '', 'g');

  -- same broker ref already booked? flag, don't block
  select load_number into v_dup from loads
   where org_id = v_org and cancelled_at is null
     and customer_ref = p_result->>'customer_ref'
     and (v_cust is null or customer_id = v_cust)
   limit 1;

  update document_extractions
     set status = 'needs_review', result = p_result, field_confidence = p_confidence,
         warnings = coalesce(p_warnings, '{}')
                    || case when v_dup is not null
                            then array['customer_ref already on load ' || v_dup] else '{}' end,
         model = p_model, prompt_version = p_prompt_version,
         cost_usd_micros = p_cost_usd_micros, matched_customer_id = v_cust
   where id = p_id;
end $$;

create or replace function fail_extraction(p_id uuid, p_error text, p_retry boolean default true)
returns void
language sql security definer set search_path = public as $$
  update document_extractions
     set status = case when p_retry and attempts < 3 then 'queued' else 'failed' end::extraction_status,
         error = left(p_error, 2000)
   where id = p_id and status = 'processing'
$$;

-- ---------- reviewer side (owner / admin / dispatcher)

create or replace function create_load_from_extraction(p_extraction uuid, p_result jsonb)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  e document_extractions;
  d documents;
  v_member uuid; v_cust uuid; v_load uuid; v_mc text; s jsonb; c jsonb; i int := 0;
  v_qty numeric; v_unit numeric; v_amt bigint;
begin
  select * into e from document_extractions where id = p_extraction for update;
  if e.id is null or not has_role(e.org_id, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if e.kind <> 'rate_con' then raise exception 'not a rate con'; end if;
  if e.status <> 'needs_review' then
    raise exception 'extraction is %, expected needs_review', e.status;
  end if;
  select * into d from documents where id = e.document_id;

  -- validate the reviewed result
  if jsonb_typeof(p_result->'stops') <> 'array'
     or not exists (select 1 from jsonb_array_elements(p_result->'stops') x where x->>'type' = 'pickup')
     or not exists (select 1 from jsonb_array_elements(p_result->'stops') x where x->>'type' = 'delivery') then
    raise exception 'need at least one pickup and one delivery stop';
  end if;
  if coalesce((p_result->>'linehaul_cents')::bigint, -1) < 0 then
    raise exception 'linehaul_cents required';
  end if;

  select id into v_member from members
   where org_id = e.org_id and user_id = auth.uid() and archived_at is null;

  -- customer: explicit id > MC match > create
  v_mc := nullif(regexp_replace(coalesce(p_result #>> '{customer,mc_number}', ''), '\D', '', 'g'), '');
  if p_result #>> '{customer,id}' is not null then
    select id into v_cust from customers
     where id = (p_result #>> '{customer,id}')::uuid and org_id = e.org_id;
    if v_cust is null then raise exception 'customer not in org'; end if;
  elsif v_mc is not null then
    select id into v_cust from customers where org_id = e.org_id and mc_number = v_mc;
  end if;
  if v_cust is null then
    if coalesce(p_result #>> '{customer,name}', '') = '' then
      raise exception 'customer name required';
    end if;
    insert into customers (org_id, name, mc_number, dot_number, billing_email, phone, address)
    values (e.org_id, p_result #>> '{customer,name}', v_mc,
            nullif(p_result #>> '{customer,dot_number}', ''),
            nullif(p_result #>> '{customer,billing_email}', ''),
            nullif(p_result #>> '{customer,phone}', ''),
            p_result #> '{customer,address}')
    returning id into v_cust;
  end if;

  insert into loads (org_id, load_number, customer_id, customer_ref, po_numbers, status,
                     equipment_type, rate_basis, rate_quantity, linehaul_cents, fuel_surcharge_cents,
                     commodity, weight_lbs, pieces, pallets, temp_min_f, temp_max_f, hazmat,
                     loaded_miles, notes, driver_notes, source, created_by)
  values (e.org_id, next_number(e.org_id, 'load', 'L-'), v_cust,
          nullif(p_result->>'customer_ref', ''),
          coalesce(array(select jsonb_array_elements_text(coalesce(p_result->'po_numbers', '[]'))), '{}'),
          'booked',
          (p_result->>'equipment_type')::equipment_type,
          coalesce((p_result->>'rate_basis')::rate_basis, 'flat'),
          (p_result->>'rate_quantity')::numeric,
          (p_result->>'linehaul_cents')::bigint,
          coalesce((p_result->>'fuel_surcharge_cents')::bigint, 0),
          p_result->>'commodity', (p_result->>'weight_lbs')::int,
          (p_result->>'pieces')::int, (p_result->>'pallets')::int,
          (p_result->>'temp_min_f')::numeric, (p_result->>'temp_max_f')::numeric,
          coalesce((p_result->>'hazmat')::boolean, false),
          (p_result->>'loaded_miles')::numeric,
          p_result->>'notes', p_result->>'driver_notes', 'ratecon_ai', v_member)
  returning id into v_load;

  for s in select * from jsonb_array_elements(p_result->'stops') loop
    i := i + 1;
    insert into load_stops (org_id, load_id, seq, type, name, address, appt_start, appt_end,
                            ref_number, contact_name, contact_phone, instructions)
    values (e.org_id, v_load, i, (s->>'type')::stop_type, s->>'name', s->'address',
            (s->>'appt_start')::timestamptz, (s->>'appt_end')::timestamptz,
            s->>'ref_number', s->>'contact_name', s->>'contact_phone', s->>'instructions');
  end loop;

  for c in select * from jsonb_array_elements(coalesce(p_result->'charges', '[]')) loop
    v_qty  := coalesce((c->>'quantity')::numeric, 1);
    v_amt  := coalesce((c->>'amount_cents')::bigint, round(v_qty * (c->>'unit_rate_cents')::numeric));
    v_unit := coalesce((c->>'unit_rate_cents')::numeric, v_amt / nullif(v_qty, 0));
    insert into load_charges (org_id, load_id, charge_type_id, party, quantity, unit_rate_cents,
                              amount_cents, from_document_id, note)
    values (e.org_id, v_load,
            (select id from charge_types where org_id = e.org_id and code = upper(c->>'code')),
            'customer', v_qty, v_unit, v_amt, d.id,
            coalesce(c->>'description', c->>'code'));
  end loop;

  update documents set load_id = v_load, type = 'rate_con' where id = d.id;

  update document_extractions
     set status = 'accepted', created_load_id = v_load, matched_customer_id = v_cust,
         reviewed_by = v_member, reviewed_at = now(),
         corrections = (select jsonb_object_agg(k, jsonb_build_object('ai', e.result->k, 'human', p_result->k))
                          from (select jsonb_object_keys(coalesce(e.result, '{}')) k
                                union select jsonb_object_keys(p_result)) keys
                         where e.result->k is distinct from p_result->k)
   where id = e.id;

  return v_load;
end $$;

create or replace function reject_extraction(p_extraction uuid, p_reason text default null)
returns void
language plpgsql security definer set search_path = public as $$
declare e document_extractions;
begin
  select * into e from document_extractions where id = p_extraction for update;
  if e.id is null or not has_role(e.org_id, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if e.status not in ('needs_review', 'failed') then
    raise exception 'extraction is %, cannot reject', e.status;
  end if;
  update document_extractions
     set status = 'rejected', error = p_reason, reviewed_at = now(),
         reviewed_by = (select id from members where org_id = e.org_id and user_id = auth.uid())
   where id = e.id;
end $$;

-- ---------- privileges: worker functions are service-role only
revoke execute on function claim_extraction_jobs(int) from public;
revoke execute on function complete_extraction(uuid, jsonb, jsonb, text[], text, text, bigint) from public;
revoke execute on function fail_extraction(uuid, text, boolean) from public;
do $$ begin
  -- Supabase grants functions to anon/authenticated explicitly, not only via public
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function claim_extraction_jobs(int) from anon;
    revoke execute on function complete_extraction(uuid, jsonb, jsonb, text[], text, text, bigint) from anon;
    revoke execute on function fail_extraction(uuid, text, boolean) from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke execute on function claim_extraction_jobs(int) from authenticated;
    revoke execute on function complete_extraction(uuid, jsonb, jsonb, text[], text, text, bigint) from authenticated;
    revoke execute on function fail_extraction(uuid, text, boolean) from authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function claim_extraction_jobs(int) to service_role;
    grant execute on function complete_extraction(uuid, jsonb, jsonb, text[], text, text, bigint) to service_role;
    grant execute on function fail_extraction(uuid, text, boolean) to service_role;
  end if;
end $$;
