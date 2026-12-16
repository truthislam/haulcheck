-- =====================================================================
-- Haulcheck Parity & Extended Fleet Workflows (loaded after search.sql)
-- Adds: layover/drop_hook stop types, expanded AI doc kinds, FMCSA &
-- customer contacts, self-service customer portal, load templates w/
-- repeat rules, deadhead calculation, round-trip cloning, check calls,
-- geofence candidates, staff hourly/daily/commission pay, -R1 settlement
-- reissues, driver disputes + pay tab, scorecards, odometer reconciliation.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. ENUM & COLUMN EXTENSIONS
-- ---------------------------------------------------------------------
alter type stop_type add value if not exists 'layover';
alter type stop_type add value if not exists 'drop_hook';

alter type doc_type add value if not exists 'fuel_statement';
alter type doc_type add value if not exists 'shop_invoice';
alter type doc_type add value if not exists 'compliance_doc';
alter type doc_type add value if not exists 'factoring_remittance';
alter type doc_type add value if not exists 'voided_check';
alter type doc_type add value if not exists 'packet';

alter table organizations
  add column if not exists void_check_document_id uuid references documents(id) on delete set null,
  add column if not exists fmcsa_data jsonb;

alter table customers
  add column if not exists required_docs doc_type[],
  add column if not exists fmcsa_status text,
  add column if not exists fmcsa_verified_at timestamptz,
  add column if not exists fmcsa_data jsonb,
  add column if not exists reminders_opt_out_at timestamptz;

alter table drivers
  add column if not exists paid_outside_payroll boolean not null default false,
  add column if not exists preferred_language text not null default 'en'
    check (preferred_language in ('en','es','so','am','om','sw'));

alter table load_drivers
  add column if not exists truck_id uuid references assets(id) on delete set null,
  add column if not exists trailer_id uuid references assets(id) on delete set null;

alter table loads
  add column if not exists check_call_emails citext[] not null default '{}',
  add column if not exists check_call_every_hours int,
  add column if not exists template_id uuid,
  add column if not exists round_trip_of_id uuid references loads(id) on delete set null;

alter table invoices
  add column if not exists last_reminder_at timestamptz,
  add column if not exists reminder_count int not null default 0;

alter table settlements
  add column if not exists replaces_id uuid references settlements(id) on delete set null;

alter table recurring_items
  add column if not exists per_mile_cents numeric(10,4) check (per_mile_cents is null or per_mile_cents >= 0);

alter table document_extractions
  drop constraint if exists document_extractions_kind_check;
alter table document_extractions
  add constraint document_extractions_kind_check
  check (kind in (
    'rate_con','relay_statement','fuel_receipt','fuel_statement',
    'expense_receipt','shop_invoice','compliance_doc','factoring_remittance'
  ));

-- ---------------------------------------------------------------------
-- 2. NEW TABLES & RLS
-- ---------------------------------------------------------------------
create table if not exists customer_contacts (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references organizations(id) on delete cascade,
  customer_id         uuid not null references customers(id) on delete cascade,
  name                text not null,
  role                text,
  email               citext,
  phone               text,
  is_primary          boolean not null default false,
  receive_invoices    boolean not null default true,
  receive_check_calls boolean not null default false,
  created_at          timestamptz not null default now()
);
create index if not exists customer_contacts_cust_idx on customer_contacts (org_id, customer_id);
alter table customer_contacts enable row level security;
drop policy if exists cc_staff_read on customer_contacts;
create policy cc_staff_read on customer_contacts for select
  using (has_role(org_id, 'owner','admin','dispatcher','accountant','maintenance'));
drop policy if exists cc_staff_write on customer_contacts;
create policy cc_staff_write on customer_contacts for all
  using (has_role(org_id, 'owner','admin','dispatcher','accountant'))
  with check (has_role(org_id, 'owner','admin','dispatcher','accountant'));

create table if not exists portal_links (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organizations(id) on delete cascade,
  customer_id uuid not null references customers(id) on delete cascade,
  token_hash  text not null unique,
  expires_at  timestamptz not null default (now() + interval '30 days'),
  revoked_at  timestamptz,
  created_by  uuid references members(id) on delete set null,
  created_at  timestamptz not null default now()
);
create index if not exists portal_links_cust_idx on portal_links (org_id, customer_id);
alter table portal_links enable row level security;
drop policy if exists portal_links_read on portal_links;
create policy portal_links_read on portal_links for select
  using (has_role(org_id, 'owner','admin','dispatcher','accountant'));
drop policy if exists portal_links_write on portal_links;
create policy portal_links_write on portal_links for all
  using (has_role(org_id, 'owner','admin','accountant'))
  with check (has_role(org_id, 'owner','admin','accountant'));

create table if not exists load_templates (
  id                   uuid primary key default gen_random_uuid(),
  org_id               uuid not null references organizations(id) on delete cascade,
  name                 text not null,
  customer_id          uuid references customers(id) on delete set null,
  equipment_type       equipment_type,
  income_source        income_source not null default 'broker',
  rate_basis           rate_basis not null default 'flat',
  linehaul_cents       bigint not null default 0 check (linehaul_cents >= 0),
  fuel_surcharge_cents bigint not null default 0 check (fuel_surcharge_cents >= 0),
  loaded_miles         numeric(10,1),
  empty_miles          numeric(10,1),
  commodity            text,
  weight_lbs           int,
  driver_id            uuid references drivers(id) on delete set null,
  truck_id             uuid references assets(id) on delete set null,
  trailer_id           uuid references assets(id) on delete set null,
  stops                jsonb not null default '[]',
  repeat_rule          text not null default 'none'
                       check (repeat_rule in ('none','daily','weekdays','weekly','biweekly','monthly')),
  repeat_days          int[] not null default '{}',
  next_run_on          date,
  end_on               date,
  active               boolean not null default true,
  notes                text,
  driver_notes         text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists load_templates_org_idx on load_templates (org_id, active, next_run_on);
drop trigger if exists load_templates_touch on load_templates;
create trigger load_templates_touch before update on load_templates
  for each row execute function touch_updated_at();
alter table load_templates enable row level security;
drop policy if exists lt_read on load_templates;
create policy lt_read on load_templates for select
  using (has_role(org_id, 'owner','admin','dispatcher','accountant'));
drop policy if exists lt_write on load_templates;
create policy lt_write on load_templates for all
  using (has_role(org_id, 'owner','admin','dispatcher'))
  with check (has_role(org_id, 'owner','admin','dispatcher'));

do $$ begin
  if not exists (
    select 1 from information_schema.table_constraints
     where table_name = 'loads' and constraint_name = 'loads_template_id_fkey'
  ) then
    alter table loads add constraint loads_template_id_fkey
      foreign key (template_id) references load_templates(id) on delete set null;
  end if;
end $$;

create table if not exists settlement_disputes (
  id                 uuid primary key default gen_random_uuid(),
  org_id             uuid not null references organizations(id) on delete cascade,
  settlement_id      uuid not null references settlements(id) on delete cascade,
  settlement_line_id uuid not null references settlement_lines(id) on delete cascade,
  driver_id          uuid references drivers(id) on delete set null,
  reason             text not null,
  status             text not null default 'open' check (status in ('open','resolved','dismissed')),
  resolution_note    text,
  resolved_by        uuid references members(id) on delete set null,
  created_at         timestamptz not null default now(),
  resolved_at        timestamptz
);
create index if not exists settlement_disputes_org_idx on settlement_disputes (org_id, status);
alter table settlement_disputes enable row level security;
drop policy if exists sd_read on settlement_disputes;
create policy sd_read on settlement_disputes for select
  using (has_role(org_id, 'owner','admin','accountant','dispatcher')
         or (has_role(org_id, 'driver') and driver_id in (select my_driver_ids())));
drop policy if exists sd_office_write on settlement_disputes;
create policy sd_office_write on settlement_disputes for all
  using (has_role(org_id, 'owner','admin','accountant'))
  with check (has_role(org_id, 'owner','admin','accountant'));

-- ---------------------------------------------------------------------
-- 3. EXPANDED AI QUEUE & REVIEW ACCEPTORS
-- ---------------------------------------------------------------------
create or replace function queue_document(
  p_org uuid, p_kind text, p_storage_path text, p_file_name text, p_mime text, p_size bigint, p_sha256 text)
returns uuid
language plpgsql security definer set search_path = public as $$
declare v_doc uuid; v_ex uuid; v_member uuid; v_dtype doc_type;
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher', 'accountant', 'maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_kind not in (
    'rate_con','relay_statement','fuel_receipt','fuel_statement',
    'expense_receipt','shop_invoice','compliance_doc','factoring_remittance'
  ) then
    raise exception 'unknown document kind %', p_kind;
  end if;
  if split_part(p_storage_path, '/', 1) <> p_org::text then
    raise exception 'storage path must start with org id';
  end if;
  v_dtype := case p_kind
    when 'fuel_statement' then 'fuel_statement'::doc_type
    when 'shop_invoice' then 'shop_invoice'::doc_type
    when 'compliance_doc' then 'compliance_doc'::doc_type
    when 'factoring_remittance' then 'factoring_remittance'::doc_type
    else p_kind::doc_type
  end;
  if p_sha256 is not null then
    select d.id into v_doc from documents d where d.org_id = p_org and d.sha256 = p_sha256;
    if v_doc is not null then
      select id into v_ex from document_extractions
       where document_id = v_doc order by created_at desc limit 1;
      if v_ex is not null then return v_ex; end if;
    end if;
  end if;
  v_member := _my_member(p_org);
  if v_doc is null then
    insert into documents (org_id, type, storage_path, file_name, mime_type, size_bytes, sha256,
                           visible_to_driver, source, uploaded_by)
    values (p_org, v_dtype, p_storage_path, p_file_name, p_mime, p_size, p_sha256,
            false, 'upload', v_member)
    returning id into v_doc;
  end if;
  insert into document_extractions (org_id, document_id, kind)
  values (p_org, v_doc, p_kind) returning id into v_ex;
  return v_ex;
end $$;

-- Mobile driver self-queue for fuel/expense receipts and compliance card renewals.
create or replace function driver_queue_receipt(
  p_org uuid, p_kind text, p_storage_path text, p_file_name text, p_mime text, p_size bigint, p_sha256 text)
returns uuid
language plpgsql security definer set search_path = public as $$
declare v_doc uuid; v_ex uuid; v_drv uuid;
begin
  if not has_role(p_org, 'driver') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_kind not in ('fuel_receipt', 'expense_receipt', 'compliance_doc') then
    raise exception 'unknown document kind %', p_kind;
  end if;
  if split_part(p_storage_path, '/', 1) <> p_org::text then
    raise exception 'storage path must start with org id';
  end if;
  select id into v_drv from drivers where org_id = p_org and id in (select my_driver_ids()) limit 1;
  if v_drv is null then raise exception 'no driver profile linked'; end if;
  if p_sha256 is not null then
    select d.id into v_doc from documents d where d.org_id = p_org and d.sha256 = p_sha256;
    if v_doc is not null then
      select id into v_ex from document_extractions where document_id = v_doc order by created_at desc limit 1;
      if v_ex is not null then return v_ex; end if;
    end if;
  end if;
  insert into documents (org_id, type, storage_path, file_name, mime_type, size_bytes, sha256,
                         driver_id, visible_to_driver, source, uploaded_by)
  values (p_org, p_kind::doc_type, p_storage_path, p_file_name, p_mime, p_size, p_sha256,
          v_drv, true, 'driver_app', _my_member(p_org))
  returning id into v_doc;
  insert into document_extractions (org_id, document_id, kind)
  values (p_org, v_doc, p_kind) returning id into v_ex;
  return v_ex;
end $$;

create or replace function accept_fuel_extraction(p_extraction uuid, p_result jsonb)
returns int language plpgsql security definer set search_path = public as $$
declare
  e document_extractions;
  v_member uuid;
  v_truck uuid;
  v_count int := 0;
  v_rows jsonb;
  r jsonb;
  v_st char(2);
  v_odo int;
begin
  select * into e from document_extractions where id = p_extraction for update;
  if e.id is null or not has_role(e.org_id, 'owner','admin','dispatcher','accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if e.kind not in ('fuel_receipt','fuel_statement') then raise exception 'not a fuel extraction'; end if;
  if e.status <> 'needs_review' then raise exception 'extraction is %, expected needs_review', e.status; end if;

  v_member := _my_member(e.org_id);
  v_rows := case when jsonb_typeof(p_result->'rows') = 'array' then p_result->'rows'
                 else jsonb_build_array(p_result) end;
  for r in select * from jsonb_array_elements(v_rows) loop
    v_truck := coalesce(nullif(r->>'truck_id','')::uuid, nullif(p_result->>'truck_id','')::uuid, sole_truck(e.org_id));
    if v_truck is null or not exists (select 1 from assets where id = v_truck and org_id = e.org_id and kind = 'truck') then
      raise exception 'select a truck for every fuel row';
    end if;
    v_st := upper(left(coalesce(nullif(trim(r->>'state'), ''), 'TX'), 2));
    v_odo := nullif(r->>'odometer','')::int;
    insert into fuel_purchases (
      org_id, truck_id, driver_id, load_id, purchased_at, state, city, vendor,
      gallons, reefer_gallons, def_gallons, total_cents, discount_cents, odometer,
      source, card_provider, card_txn_id, receipt_document_id
    ) values (
      e.org_id, v_truck, coalesce(nullif(r->>'driver_id','')::uuid, nullif(p_result->>'driver_id','')::uuid),
      nullif(r->>'load_id','')::uuid,
      coalesce((r->>'purchased_at')::timestamptz, now()),
      v_st, nullif(trim(r->>'city'),''), nullif(trim(r->>'vendor'),''),
      greatest(coalesce((r->>'gallons')::numeric, 0), 0.001),
      coalesce((r->>'reefer_gallons')::numeric, 0),
      coalesce((r->>'def_gallons')::numeric, 0),
      greatest(coalesce((r->>'total_cents')::bigint, 0), 0),
      greatest(coalesce((r->>'discount_cents')::bigint, 0), 0),
      v_odo, 'scan', nullif(trim(r->>'card_provider'),''), nullif(trim(r->>'card_txn_id'),''),
      e.document_id
    );
    if v_odo is not null then
      update assets set odometer_miles = greatest(coalesce(odometer_miles, 0), v_odo) where id = v_truck;
    end if;
    v_count := v_count + 1;
  end loop;
  update document_extractions set status = 'accepted', reviewed_by = v_member, reviewed_at = now(),
    corrections = jsonb_build_object('original', e.result, 'final', p_result)
   where id = p_extraction;
  return v_count;
end $$;

create or replace function accept_expense_extraction(p_extraction uuid, p_result jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  e document_extractions;
  v_member uuid;
  v_id uuid;
  v_asset uuid;
  v_amt bigint;
  v_labor bigint; v_parts bigint; v_other bigint;
  v_odo int;
begin
  select * into e from document_extractions where id = p_extraction for update;
  if e.id is null or not has_role(e.org_id, 'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if e.kind not in ('expense_receipt','shop_invoice') then raise exception 'not an expense or shop invoice'; end if;
  if e.status <> 'needs_review' then raise exception 'extraction is %, expected needs_review', e.status; end if;
  v_member := _my_member(e.org_id);
  v_asset := nullif(p_result->>'asset_id','')::uuid;
  v_odo := nullif(p_result->>'odometer_miles','')::int;

  if e.kind = 'shop_invoice' then
    if v_asset is null or not exists (select 1 from assets where id = v_asset and org_id = e.org_id) then
      v_asset := sole_truck(e.org_id);
    end if;
    if v_asset is null then raise exception 'pick the truck or trailer on this shop invoice'; end if;
    v_labor := greatest(coalesce((p_result->>'labor_cents')::bigint, 0), 0);
    v_parts := greatest(coalesce((p_result->>'parts_cents')::bigint, 0), 0);
    v_other := greatest(coalesce((p_result->>'other_cents')::bigint,
                                 coalesce((p_result->>'total_cents')::bigint, 0) - v_labor - v_parts, 0), 0);
    v_amt := v_labor + v_parts + v_other;
    insert into work_orders (
      org_id, number, asset_id, status, opened_on, closed_on, odometer_miles,
      vendor, description, labor_cents, parts_cents, other_cents, document_id, created_by
    ) values (
      e.org_id, next_number(e.org_id, 'work_order', 'WO-'), v_asset,
      case when coalesce((p_result->>'close_now')::boolean, true) then 'closed' else 'open' end,
      coalesce((p_result->>'date')::date, current_date),
      case when coalesce((p_result->>'close_now')::boolean, true) then coalesce((p_result->>'date')::date, current_date) else null end,
      v_odo, nullif(trim(p_result->>'vendor'),''),
      coalesce(nullif(trim(p_result->>'description'),''), 'Shop repair from invoice'),
      v_labor, v_parts, v_other, e.document_id, v_member
    ) returning id into v_id;
    if v_amt > 0 and coalesce((p_result->>'record_expense')::boolean, true) then
      insert into expenses (org_id, category, description, vendor, amount_cents, spent_on,
                            asset_id, receipt_document_id, created_by)
      values (e.org_id, 'repairs', coalesce(nullif(trim(p_result->>'description'),''), 'Shop repair'),
              nullif(trim(p_result->>'vendor'),''), v_amt, coalesce((p_result->>'date')::date, current_date),
              v_asset, e.document_id, v_member);
    end if;
    if v_odo is not null then
      update assets set odometer_miles = greatest(coalesce(odometer_miles, 0), v_odo) where id = v_asset;
    end if;
  else
    v_amt := coalesce((p_result->>'amount_cents')::bigint, (p_result->>'total_cents')::bigint, 0);
    if v_amt <= 0 then raise exception 'amount must be above zero'; end if;
    insert into expenses (
      org_id, category, description, vendor, amount_cents, spent_on, payment_method,
      load_id, asset_id, driver_id, receipt_document_id, driver_paid, charge_to_driver, created_by
    ) values (
      e.org_id,
      coalesce(nullif(p_result->>'category','')::deduction_kind, 'other'),
      nullif(trim(p_result->>'description'),''),
      nullif(trim(p_result->>'vendor'),''),
      v_amt,
      coalesce((p_result->>'spent_on')::date, (p_result->>'date')::date, current_date),
      coalesce(nullif(p_result->>'payment_method','')::payment_method, 'card'),
      nullif(p_result->>'load_id','')::uuid,
      v_asset,
      nullif(p_result->>'driver_id','')::uuid,
      e.document_id,
      coalesce((p_result->>'driver_paid')::boolean, false),
      coalesce((p_result->>'charge_to_driver')::boolean, false),
      v_member
    ) returning id into v_id;
  end if;
  update documents set asset_id = v_asset where id = e.document_id and asset_id is null;
  update document_extractions set status = 'accepted', reviewed_by = v_member, reviewed_at = now(),
    corrections = jsonb_build_object('original', e.result, 'final', p_result)
   where id = p_extraction;
  return v_id;
end $$;

create or replace function accept_compliance_extraction(p_extraction uuid, p_result jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  e document_extractions;
  v_member uuid;
  v_drv uuid;
  v_asset uuid;
  v_kind text;
  v_exp date;
  v_item uuid;
begin
  select * into e from document_extractions where id = p_extraction for update;
  if e.id is null or not has_role(e.org_id, 'owner','admin','dispatcher','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if e.kind <> 'compliance_doc' then raise exception 'not a compliance extraction'; end if;
  if e.status <> 'needs_review' then raise exception 'extraction is %, expected needs_review', e.status; end if;

  v_member := _my_member(e.org_id);
  v_drv := nullif(p_result->>'driver_id','')::uuid;
  v_asset := nullif(p_result->>'asset_id','')::uuid;
  v_kind := lower(coalesce(p_result->>'doc_kind', 'custom'));
  v_exp := nullif(p_result->>'expires_on','')::date;

  if v_drv is not null then
    if not exists (select 1 from drivers where id = v_drv and org_id = e.org_id) then
      raise exception 'driver not in org';
    end if;
    if v_kind = 'cdl' and v_exp is not null then
      update drivers set cdl_expires_on = v_exp,
        cdl_number = coalesce(nullif(trim(p_result->>'identifier'),''), cdl_number),
        cdl_state = coalesce(upper(left(nullif(trim(p_result->>'state'),''),2)), cdl_state)
       where id = v_drv;
    elsif v_kind = 'medical_card' and v_exp is not null then
      update drivers set medical_expires_on = v_exp where id = v_drv;
    elsif v_kind = 'twic' and v_exp is not null then
      update drivers set twic_expires_on = v_exp where id = v_drv;
    elsif v_kind = 'hazmat' and v_exp is not null then
      update drivers set hazmat_expires_on = v_exp where id = v_drv;
    end if;
    update documents set driver_id = v_drv where id = e.document_id;
  elsif v_asset is not null then
    if not exists (select 1 from assets where id = v_asset and org_id = e.org_id) then
      raise exception 'asset not in org';
    end if;
    if v_kind = 'registration' and v_exp is not null then
      update assets set registration_expires_on = v_exp where id = v_asset;
    elsif v_kind = 'insurance' and v_exp is not null then
      update assets set insurance_expires_on = v_exp,
        insurance_policy = coalesce(nullif(trim(p_result->>'identifier'),''), insurance_policy)
       where id = v_asset;
    elsif v_kind = 'annual_inspection' and v_exp is not null then
      update assets set annual_inspection_on = v_exp where id = v_asset;
    end if;
    update documents set asset_id = v_asset where id = e.document_id;
  end if;

  if v_exp is not null and v_kind not in ('cdl','medical_card','twic','hazmat','registration','insurance','annual_inspection') then
    insert into compliance_items (org_id, driver_id, asset_id, name, expires_on, document_id, notes)
    values (e.org_id, v_drv, v_asset, coalesce(nullif(trim(p_result->>'name'),''), initcap(replace(v_kind,'_',' '))),
            v_exp, e.document_id, nullif(trim(p_result->>'notes'),''))
    returning id into v_item;
  end if;

  update document_extractions set status = 'accepted', reviewed_by = v_member, reviewed_at = now(),
    corrections = jsonb_build_object('original', e.result, 'final', p_result)
   where id = p_extraction;
  return coalesce(v_item, e.document_id);
end $$;

create or replace function accept_remittance_extraction(p_extraction uuid, p_result jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  e document_extractions;
  v_cust uuid;
  v_pay uuid;
begin
  select * into e from document_extractions where id = p_extraction for update;
  if e.id is null or not has_role(e.org_id, 'owner','admin','accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if e.kind <> 'factoring_remittance' then raise exception 'not a factoring remittance'; end if;
  if e.status <> 'needs_review' then raise exception 'extraction is %, expected needs_review', e.status; end if;

  v_cust := coalesce(nullif(p_result->>'customer_id','')::uuid, e.matched_customer_id);
  if v_cust is null then
    select id into v_cust from customers where org_id = e.org_id and is_factoring_company and archived_at is null limit 1;
  end if;
  if v_cust is null then raise exception 'pick a factoring company / customer'; end if;

  v_pay := record_payment(
    e.org_id, v_cust,
    coalesce((p_result->>'received_on')::date, current_date),
    'factoring'::payment_method,
    nullif(trim(p_result->>'reference'),''),
    coalesce((p_result->>'gross_cents')::bigint, 0),
    coalesce((p_result->>'fee_cents')::bigint, 0),
    coalesce((p_result->>'reserve_cents')::bigint, 0),
    coalesce(p_result->'applications', '[]'::jsonb),
    nullif(trim(p_result->>'notes'),'')
  );
  update document_extractions set status = 'accepted', reviewed_by = _my_member(e.org_id), reviewed_at = now(),
    corrections = jsonb_build_object('original', e.result, 'final', p_result)
   where id = p_extraction;
  return v_pay;
end $$;

-- ---------------------------------------------------------------------
-- 4. CUSTOMER PORTAL & REMINDER OPT-OUT
-- ---------------------------------------------------------------------
create or replace function create_portal_link(p_org uuid, p_customer uuid, p_days int default 30)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_tok text; v_exp timestamptz; v_id uuid;
begin
  if not has_role(p_org, 'owner','admin','dispatcher','accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if not exists (select 1 from customers where id = p_customer and org_id = p_org) then
    raise exception 'customer not in org';
  end if;
  if coalesce(p_days, 30) not between 1 and 180 then
    raise exception 'portal link must last 1 to 180 days';
  end if;
  v_tok := encode(gen_random_bytes(32), 'hex');
  v_exp := now() + make_interval(days => coalesce(p_days, 30));
  insert into portal_links (org_id, customer_id, token_hash, expires_at, created_by)
  values (p_org, p_customer, _token_hash(v_tok), v_exp, _my_member(p_org))
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'token', v_tok, 'expires_at', v_exp);
end $$;

create or replace function revoke_portal_link(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid;
begin
  select org_id into v_org from portal_links where id = p_id;
  if v_org is null or not has_role(v_org, 'owner','admin','accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update portal_links set revoked_at = now() where id = p_id and revoked_at is null;
end $$;

create or replace function public_portal(p_token text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare k portal_links; o organizations; c customers; v_invs jsonb; v_loads jsonb;
begin
  if nullif(trim(p_token), '') is null or length(trim(p_token)) < 32 then
    raise exception 'this portal link is not valid';
  end if;
  select * into k from portal_links where token_hash = _token_hash(trim(p_token));
  if k.id is null then raise exception 'this portal link is not valid'; end if;
  if k.revoked_at is not null then raise exception 'this portal link was turned off'; end if;
  if k.expires_at < now() then raise exception 'this portal link has expired'; end if;

  select * into o from organizations where id = k.org_id;
  select * into c from customers where id = k.customer_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', i.id, 'number', i.number, 'status', i.status, 'issued_on', i.issued_on, 'due_on', i.due_on,
    'total_cents', i.total_cents, 'paid_cents', i.paid_cents,
    'balance_cents', greatest(i.total_cents - i.paid_cents, 0),
    'factored', i.factored_with_id is not null,
    'notes', i.notes,
    'lines', (select coalesce(jsonb_agg(jsonb_build_object(
      'description', il.description, 'quantity', il.quantity, 'unit_cents', il.unit_cents, 'amount_cents', il.amount_cents
    )), '[]') from invoice_lines il where il.invoice_id = i.id)
  ) order by i.issued_on desc, i.created_at desc), '[]') into v_invs
  from invoices i
  where i.org_id = k.org_id and i.customer_id = k.customer_id and i.status <> 'void';

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', l.id, 'load_number', l.load_number, 'customer_ref', l.customer_ref, 'status', l.status,
    'billing_status', l.billing_status, 'earned_on', l.earned_on,
    'docs_on_file', (select coalesce(jsonb_agg(distinct d.type), '[]') from documents d
                     where d.load_id = l.id and d.type in ('rate_con','bol','pod','lumper_receipt','scale_ticket')),
    'stops', (select coalesce(jsonb_agg(jsonb_build_object(
      'seq', s.seq, 'type', s.type, 'city', s.address->>'city', 'state', s.address->>'state',
      'appt_start', s.appt_start, 'arrived_at', s.arrived_at, 'departed_at', s.departed_at
    ) order by s.seq), '[]') from load_stops s where s.load_id = l.id)
  ) order by l.created_at desc), '[]') into v_loads
  from loads l
  where l.org_id = k.org_id and l.customer_id = k.customer_id and l.status <> 'cancelled';

  return jsonb_build_object(
    'expires_at', k.expires_at,
    'carrier', jsonb_build_object('name', o.name, 'legal_name', o.legal_name, 'mc_number', o.mc_number,
                                  'dot_number', o.dot_number, 'email', o.email, 'phone', o.phone,
                                  'remit_to', o.settings->'branding'->>'remit_to'),
    'customer', jsonb_build_object('id', c.id, 'name', c.name, 'mc_number', c.mc_number,
                                   'payment_terms_days', c.payment_terms_days,
                                   'reminders_opted_out', c.reminders_opt_out_at is not null),
    'invoices', v_invs,
    'loads', v_loads
  );
end $$;

create or replace function public_opt_out_reminders(p_token text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k portal_links; v_name text;
begin
  if nullif(trim(p_token), '') is null or length(trim(p_token)) < 32 then
    raise exception 'this link is not valid';
  end if;
  select * into k from portal_links where token_hash = _token_hash(trim(p_token));
  if k.id is null or k.revoked_at is not null or k.expires_at < now() then
    raise exception 'this link is not valid or expired';
  end if;
  update customers set reminders_opt_out_at = now() where id = k.customer_id returning name into v_name;
  return jsonb_build_object('ok', true, 'customer_name', v_name, 'opted_out_at', now());
end $$;

create or replace function invoice_reminder_candidates(p_org uuid)
returns table (
  invoice_id uuid, number text, customer_id uuid, customer_name text, due_on date,
  days_overdue int, balance_cents bigint, reminder_count int, last_reminder_at timestamptz,
  emails citext[]
)
language sql stable security definer set search_path = public as $$
  select i.id, i.number, i.customer_id, c.name, i.due_on,
         (current_date - i.due_on)::int,
         greatest(i.total_cents - i.paid_cents, 0),
         i.reminder_count, i.last_reminder_at,
         array_remove(array_cat(
           case when c.billing_email is not null then array[c.billing_email] else '{}'::citext[] end,
           coalesce(c.ap_emails, '{}'::citext[])
         ), null)
    from invoices i
    join customers c on c.id = i.customer_id
   where i.org_id = p_org
     and has_role(p_org, 'owner','admin','accountant')
     and i.status in ('sent','partially_paid','overdue')
     and i.total_cents > i.paid_cents
     and not i.reminders_paused
     and c.reminders_opt_out_at is null
     and i.due_on < current_date
   order by i.due_on asc
$$;

create or replace function mark_invoice_reminded(p_invoice uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid;
begin
  select org_id into v_org from invoices where id = p_invoice;
  if v_org is null or not has_role(v_org, 'owner','admin','accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update invoices set last_reminder_at = now(), reminder_count = reminder_count + 1 where id = p_invoice;
end $$;

-- ---------------------------------------------------------------------
-- 5. DISPATCH: STOP COORDS, DEADHEAD, ROUND-TRIP, TEMPLATES, CHECK CALLS
-- ---------------------------------------------------------------------
create or replace function set_load_stop_coords(p_load uuid, p_coords jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid; c jsonb;
begin
  select org_id into v_org from loads where id = p_load;
  if v_org is null or not has_role(v_org, 'owner','admin','dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if jsonb_typeof(p_coords) <> 'array' then return; end if;
  for c in select * from jsonb_array_elements(p_coords) loop
    update load_stops set
      lat = coalesce((c->>'lat')::double precision, lat),
      lng = coalesce((c->>'lng')::double precision, lng),
      free_time_min = coalesce((c->>'free_time_min')::int, free_time_min)
     where load_id = p_load
       and ((c->>'id' is not null and id = (c->>'id')::uuid)
            or (c->>'seq' is not null and seq = (c->>'seq')::int));
  end loop;
end $$;

create or replace function compute_deadhead(
  p_org uuid, p_load uuid, p_prev_load uuid default null, p_write_state_miles boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  l loads;
  prev_l loads;
  s_from load_stops;
  s_to load_stops;
  v_first_start timestamptz;
  v_miles numeric(10,1);
  v_st char(2);
begin
  if not has_role(p_org, 'owner','admin','dispatcher','accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into l from loads where id = p_load and org_id = p_org;
  if l.id is null then raise exception 'load not in org'; end if;

  select * into s_to from load_stops where load_id = p_load order by seq asc limit 1;
  select coalesce(s_to.appt_start, l.created_at) into v_first_start;

  if p_prev_load is not null then
    select * into prev_l from loads where id = p_prev_load and org_id = p_org and id <> p_load;
  else
    select x.* into prev_l
      from loads x
      left join load_drivers ld on ld.load_id = x.id and ld.rejected_at is null
     where x.org_id = p_org and x.id <> p_load
       and x.status in ('delivered','completed','in_transit','at_delivery')
       and (
         (l.truck_id is not null and x.truck_id = l.truck_id)
         or exists (select 1 from load_drivers my where my.load_id = p_load and my.driver_id = ld.driver_id and my.rejected_at is null)
       )
       and coalesce((select max(coalesce(departed_at, appt_end, appt_start)) from load_stops where load_id = x.id), x.created_at) <= v_first_start
     order by coalesce((select max(coalesce(departed_at, appt_end, appt_start)) from load_stops where load_id = x.id), x.created_at) desc
     limit 1;
  end if;

  if prev_l.id is null then
    return jsonb_build_object('previous_load_id', null, 'empty_miles', coalesce(l.empty_miles, 0), 'note', 'no earlier load found for same truck or driver');
  end if;

  select * into s_from from load_stops where load_id = prev_l.id order by seq desc limit 1;
  if s_from.lat is not null and s_from.lng is not null and s_to.lat is not null and s_to.lng is not null then
    v_miles := round((_miles_between(s_from.lat, s_from.lng, s_to.lat, s_to.lng) * 1.18)::numeric, 1);
  else
    v_miles := coalesce(l.empty_miles, 0);
  end if;

  update loads set previous_load_id = prev_l.id, empty_miles = v_miles where id = p_load;

  if p_write_state_miles and v_miles > 0 and l.truck_id is not null then
    v_st := upper(left(coalesce(s_to.address->>'state', s_from.address->>'state', ''), 2));
    if v_st ~ '^[A-Z]{2}$' and not exists (
      select 1 from load_state_miles where load_id = p_load and loaded = false and state = v_st
    ) then
      insert into load_state_miles (org_id, load_id, truck_id, state, miles, loaded, source, traveled_on)
      values (p_org, p_load, l.truck_id, v_st, v_miles, false, 'calculated'::miles_source,
              coalesce(s_to.appt_start::date, current_date));
    end if;
  end if;

  return jsonb_build_object(
    'previous_load_id', prev_l.id,
    'previous_load_number', prev_l.load_number,
    'empty_miles', v_miles,
    'from_city', coalesce(s_from.address->>'city', s_from.name),
    'to_city', coalesce(s_to.address->>'city', s_to.name)
  );
end $$;

create or replace function create_round_trip(p_org uuid, p_load uuid, p_rate_cents bigint default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  src loads;
  v_stops jsonb;
  v_new uuid;
  v_shift interval := interval '1 day';
begin
  if not has_role(p_org, 'owner','admin','dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into src from loads where id = p_load and org_id = p_org;
  if src.id is null then raise exception 'load not in org'; end if;

  select jsonb_agg(jsonb_build_object(
    'type', case when s.type = 'pickup' then 'delivery'
                 when s.type = 'delivery' then 'pickup'
                 else s.type::text end,
    'location_id', s.location_id,
    'name', s.name,
    'address', s.address,
    'appt_start', case when s.appt_start is not null then s.appt_start + v_shift else null end,
    'appt_end', case when s.appt_end is not null then s.appt_end + v_shift else null end,
    'contact_name', s.contact_name,
    'contact_phone', s.contact_phone,
    'instructions', s.instructions
  ) order by s.seq desc) into v_stops
  from load_stops s where s.load_id = p_load;

  v_new := create_load(p_org, jsonb_build_object(
    'customer_id', src.customer_id,
    'dispatcher_id', src.dispatcher_id,
    'truck_id', src.truck_id,
    'trailer_id', src.trailer_id,
    'equipment_type', src.equipment_type,
    'income_source', src.income_source,
    'rate_basis', src.rate_basis,
    'linehaul_cents', coalesce(p_rate_cents, src.linehaul_cents),
    'fuel_surcharge_cents', src.fuel_surcharge_cents,
    'loaded_miles', src.loaded_miles,
    'commodity', src.commodity,
    'weight_lbs', src.weight_lbs,
    'notes', src.notes,
    'driver_notes', src.driver_notes,
    'stops', v_stops
  ));
  update loads set round_trip_of_id = p_load, previous_load_id = p_load where id = v_new;
  perform set_load_stop_coords(v_new, (
    select jsonb_agg(jsonb_build_object('seq', rn, 'lat', s.lat, 'lng', s.lng, 'free_time_min', s.free_time_min))
    from (select row_number() over (order by seq desc) rn, lat, lng, free_time_min
            from load_stops where load_id = p_load) s
  ));
  return v_new;
end $$;

create or replace function instantiate_load_template(
  p_template uuid, p_start_date date default null, p_count int default 1)
returns uuid[] language plpgsql security definer set search_path = public as $$
declare
  t load_templates;
  v_cur date;
  v_ids uuid[] := '{}';
  v_new uuid;
  v_stops jsonb;
  i int;
  v_days_off int;
begin
  select * into t from load_templates where id = p_template;
  if t.id is null or not has_role(t.org_id, 'owner','admin','dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if coalesce(p_count, 1) not between 1 and 30 then
    raise exception 'generate 1 to 30 loads at a time';
  end if;
  v_cur := coalesce(p_start_date, t.next_run_on, current_date);

  for i in 1..coalesce(p_count, 1) loop
    v_days_off := v_cur - coalesce(t.next_run_on, v_cur);
    select coalesce(jsonb_agg(jsonb_build_object(
      'type', s->>'type',
      'location_id', s->'location_id',
      'name', s->>'name',
      'address', s->'address',
      'appt_start', case when nullif(s->>'time','') is not null
                         then (v_cur::text || ' ' || (s->>'time') || ':00')::timestamp at time zone 'America/Chicago'
                         else (v_cur + coalesce((s->>'day_offset')::int, 0))::timestamptz end,
      'appt_end', null,
      'ref_number', s->>'ref_number',
      'contact_name', s->>'contact_name',
      'contact_phone', s->>'contact_phone',
      'instructions', s->>'instructions'
    )), '[]'::jsonb) into v_stops
    from jsonb_array_elements(t.stops) s;

    v_new := create_load(t.org_id, jsonb_build_object(
      'customer_id', t.customer_id,
      'equipment_type', t.equipment_type,
      'income_source', t.income_source,
      'rate_basis', t.rate_basis,
      'linehaul_cents', t.linehaul_cents,
      'fuel_surcharge_cents', t.fuel_surcharge_cents,
      'loaded_miles', t.loaded_miles,
      'empty_miles', t.empty_miles,
      'commodity', t.commodity,
      'weight_lbs', t.weight_lbs,
      'truck_id', t.truck_id,
      'trailer_id', t.trailer_id,
      'notes', t.notes,
      'driver_notes', t.driver_notes,
      'stops', v_stops
    ));
    update loads set template_id = t.id, source = 'template',
      status = case when t.driver_id is not null then 'assigned'::load_status else status end
     where id = v_new;

    if t.driver_id is not null then
      insert into load_drivers (org_id, load_id, driver_id, role, truck_id, trailer_id)
      values (t.org_id, v_new, t.driver_id, 'primary', t.truck_id, t.trailer_id)
      on conflict do nothing;
    end if;

    v_ids := array_append(v_ids, v_new);
    v_cur := case t.repeat_rule
      when 'daily' then v_cur + 1
      when 'weekdays' then case when extract(dow from v_cur) = 5 then v_cur + 3
                                when extract(dow from v_cur) = 6 then v_cur + 2 else v_cur + 1 end
      when 'weekly' then v_cur + 7
      when 'biweekly' then v_cur + 14
      when 'monthly' then (v_cur + interval '1 month')::date
      else v_cur + 7
    end;
  end loop;

  update load_templates set next_run_on = v_cur where id = t.id;
  return v_ids;
end $$;

create or replace function truck_conflicts(
  p_org uuid, p_truck uuid, p_start timestamptz, p_end timestamptz, p_exclude uuid default null)
returns table (load_id uuid, load_number text, status load_status, starts timestamptz, ends timestamptz)
language sql stable security definer set search_path = public as $$
  select l.id, l.load_number, l.status, min(s.appt_start), max(coalesce(s.appt_end, s.appt_start))
    from loads l
    join load_stops s on s.load_id = l.id
   where l.org_id = p_org and l.truck_id = p_truck and has_role(p_org, 'owner','admin','dispatcher')
     and l.status not in ('delivered','completed','cancelled','tonu')
     and (p_exclude is null or l.id <> p_exclude)
   group by l.id
  having tstzrange(min(s.appt_start), max(coalesce(s.appt_end, s.appt_start)) + interval '1 hour', '[]')
      && tstzrange(p_start, coalesce(p_end, p_start) + interval '1 hour', '[]')
$$;

create or replace function log_check_call(
  p_org uuid, p_load uuid, p_stop uuid default null, p_note text default null,
  p_lat double precision default null, p_lng double precision default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  if not has_role(p_org, 'owner','admin','dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if not exists (select 1 from loads where id = p_load and org_id = p_org) then
    raise exception 'load not in org';
  end if;
  insert into stop_events (org_id, load_id, stop_id, kind, occurred_at, source, lat, lng, note, created_by)
  values (p_org, p_load, p_stop, 'checked_call', now(), 'manual', p_lat, p_lng, nullif(trim(p_note),''), _my_member(p_org))
  returning id into v_id;
  return v_id;
end $$;

create or replace function search_locations_autocomplete(p_org uuid, p_q text, p_limit int default 10)
returns jsonb language sql stable security definer set search_path = public as $$
  with terms as (select '%' || replace(replace(replace(btrim(coalesce(p_q,'')), E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_') || '%' pat),
  saved as (
    select l.id location_id, l.name, l.address, l.lat, l.lng, l.geofence_m, l.contact_name, l.contact_phone, l.hours, 1 prio
      from locations l, terms
     where l.org_id = p_org and has_role(p_org, 'owner','admin','dispatcher','accountant')
       and (l.name ilike pat escape E'\\' or l.address->>'city' ilike pat escape E'\\' or l.address->>'line1' ilike pat escape E'\\')
  ),
  past as (
    select distinct on (lower(coalesce(s.name,'')), lower(coalesce(s.address->>'city','')))
           null::uuid location_id, s.name, s.address, s.lat, s.lng, 300 geofence_m, s.contact_name, s.contact_phone, null::text hours, 2 prio
      from load_stops s, terms
     where s.org_id = p_org and has_role(p_org, 'owner','admin','dispatcher','accountant')
       and s.name is not null
       and (s.name ilike pat escape E'\\' or s.address->>'city' ilike pat escape E'\\' or s.address->>'line1' ilike pat escape E'\\')
  )
  select coalesce(jsonb_agg(to_jsonb(r)), '[]') from (
    select * from (select * from saved union all select * from past) u
     order by u.prio, u.name limit greatest(1, least(coalesce(p_limit, 10), 25))
  ) r
$$;

create or replace function geofence_check(p_org uuid, p_driver uuid, p_lat double precision, p_lng double precision)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_res jsonb;
begin
  if not (has_role(p_org, 'owner','admin','dispatcher')
          or (has_role(p_org, 'driver') and p_driver in (select my_driver_ids()))) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'load_id', l.id, 'load_number', l.load_number, 'stop_id', s.id, 'seq', s.seq, 'type', s.type,
    'name', s.name, 'city', s.address->>'city', 'state', s.address->>'state',
    'distance_m', round((_miles_between(p_lat, p_lng, s.lat, s.lng) * 1609.344)::numeric),
    'geofence_m', coalesce(loc.geofence_m, 300),
    'suggested_action', case when s.arrived_at is null then 'arrive' else 'depart' end
  )), '[]') into v_res
  from loads l
  join load_drivers ld on ld.load_id = l.id and ld.driver_id = p_driver and ld.rejected_at is null
  join load_stops s on s.load_id = l.id
  left join locations loc on loc.id = s.location_id
  where l.org_id = p_org
    and l.status in ('accepted','en_route_pickup','at_pickup','in_transit','at_delivery')
    and s.departed_at is null
    and s.lat is not null and s.lng is not null
    and _miles_between(p_lat, p_lng, s.lat, s.lng) * 1609.344 <= coalesce(loc.geofence_m, 300);
  return v_res;
end $$;

-- ---------------------------------------------------------------------
-- 6. SETTLEMENTS: -R1 REISSUE, STAFF HOURLY/DAILY, STARTERS, DISPUTES,
--    DRIVER PAY TAB, IFTA ODOMETER RECONCILIATION & SCORECARDS
-- ---------------------------------------------------------------------
create or replace function void_settlement(p_id uuid, p_reissue boolean default false, p_reason text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  s record;
  v_new uuid;
  v_base text;
  v_rev int;
begin
  select * into s from settlements where id = p_id;
  if s.id is null or not has_role(s.org_id, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if s.status = 'draft' then raise exception 'a draft can just be deleted'; end if;
  if s.status = 'void' then raise exception 'already void'; end if;

  update recurring_items ri set balance_cents = ri.balance_cents - x.amt
    from (select recurring_item_id, sum(amount_cents) amt from settlement_lines
           where settlement_id = p_id and recurring_item_id is not null group by recurring_item_id) x
   where ri.id = x.recurring_item_id;
  update expenses set settled_line_id = null where settled_line_id in (select id from settlement_lines where settlement_id = p_id);
  update fuel_purchases set settled_line_id = null where settled_line_id in (select id from settlement_lines where settlement_id = p_id);
  update settlements set status = 'void',
         internal_notes = concat_ws(E'\n', internal_notes, 'Voided ' || to_char(now(), 'YYYY-MM-DD') || coalesce(': ' || nullif(trim(p_reason), ''), ''))
   where id = p_id;

  if not p_reissue then return null; end if;

  if s.driver_id is not null then
    v_new := build_settlement(s.org_id, s.driver_id, s.period_start, s.period_end, s.notes, p_id);
  else
    v_new := build_commission_settlement(s.org_id, s.member_id, s.period_start, s.period_end, s.notes, p_id);
  end if;

  v_base := regexp_replace(s.number, '-R\d+$', '');
  select coalesce(max(coalesce((regexp_match(number, '-R(\d+)$'))[1]::int, 0)), 0) + 1 into v_rev
    from settlements where org_id = s.org_id and (number = v_base or number like v_base || '-R%');

  update settlements set number = v_base || '-R' || v_rev, replaces_id = p_id where id = v_new;
  return v_new;
end $$;

create or replace function build_staff_settlement(
  p_org uuid, p_member uuid, p_start date, p_end date,
  p_hours numeric default null, p_days numeric default null, p_notes text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  m members;
  r record;
  v_set uuid;
  v_amt bigint;
begin
  if not has_role(p_org, 'owner','admin','accountant') then raise exception 'not allowed' using errcode = '42501'; end if;
  select * into m from members where id = p_member and org_id = p_org and archived_at is null;
  if m.id is null or m.pay_profile_id is null then raise exception 'give them a pay profile first'; end if;

  v_set := build_commission_settlement(p_org, p_member, p_start, p_end, p_notes, null);

  for r in select * from pay_rules
           where pay_profile_id = m.pay_profile_id and kind in ('per_hour','per_day')
             and effective_from <= p_end and (effective_to is null or effective_to >= p_start) loop
    if r.kind = 'per_hour' and coalesce(p_hours, 0) > 0 then
      v_amt := round(p_hours * r.rate_cents)::bigint;
      insert into settlement_lines (org_id, settlement_id, direction, description, pay_rule_id, quantity, unit_rate_cents, amount_cents, calc_trace)
      values (p_org, v_set, 'earning', 'Hourly pay', r.id, p_hours, r.rate_cents, v_amt,
              jsonb_build_object('text', _num(p_hours) || ' hrs × ' || _usd(r.rate_cents)));
    elsif r.kind = 'per_day' and coalesce(p_days, 0) > 0 then
      v_amt := round(p_days * r.rate_cents)::bigint;
      insert into settlement_lines (org_id, settlement_id, direction, description, pay_rule_id, quantity, unit_rate_cents, amount_cents, calc_trace)
      values (p_org, v_set, 'earning', 'Day rate', r.id, p_days, r.rate_cents, v_amt,
              jsonb_build_object('text', _num(p_days) || ' days × ' || _usd(r.rate_cents)));
    end if;
  end loop;
  perform _recalc_settlement(v_set);
  return v_set;
end $$;

create or replace function seed_starter_deductions(
  p_org uuid, p_driver uuid, p_package text default 'owner_op_standard')
returns int language plpgsql security definer set search_path = public as $$
declare v_cnt int := 0;
begin
  if not has_role(p_org, 'owner','admin','accountant') then raise exception 'not allowed' using errcode = '42501'; end if;
  if not exists (select 1 from drivers where id = p_driver and org_id = p_org) then
    raise exception 'driver not in org';
  end if;
  if p_package = 'owner_op_standard' then
    insert into recurring_items (org_id, driver_id, kind, direction, description, amount_cents, frequency, balance_target_cents, starts_on)
    values
      (p_org, p_driver, 'escrow', 'deduction', 'Escrow reserve ($2,500 cap)', 10000, 'weekly', 250000, current_date),
      (p_org, p_driver, 'insurance', 'deduction', 'Physical damage & bobtail insurance', 9500, 'weekly', null, current_date),
      (p_org, p_driver, 'eld', 'deduction', 'ELD & tablet subscription', 3500, 'weekly', null, current_date),
      (p_org, p_driver, 'maintenance_reserve', 'deduction', 'Maintenance reserve ($0.08/mi)', 0, 'weekly', null, current_date);
    update recurring_items set per_mile_cents = 8.0
     where org_id = p_org and driver_id = p_driver and kind = 'maintenance_reserve' and per_mile_cents is null;
    v_cnt := 4;
  elsif p_package = 'company_driver_standard' then
    insert into recurring_items (org_id, driver_id, kind, direction, description, amount_cents, frequency, starts_on)
    values (p_org, p_driver, 'occupational_acc', 'deduction', 'Occupational accident coverage', 3500, 'weekly', current_date);
    v_cnt := 1;
  end if;
  return v_cnt;
end $$;

create or replace function driver_pay_statements(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_drv uuid; v_stmts jsonb; v_ytd bigint;
begin
  if not has_role(p_org, 'driver') then raise exception 'not allowed' using errcode = '42501'; end if;
  select id into v_drv from drivers where org_id = p_org and id in (select my_driver_ids()) limit 1;
  if v_drv is null then raise exception 'driver profile not linked'; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', s.id, 'number', s.number, 'status', s.status,
    'period_start', s.period_start, 'period_end', s.period_end,
    'gross_cents', s.gross_cents, 'reimbursement_cents', s.reimbursement_cents,
    'deduction_cents', s.deduction_cents, 'net_cents', s.net_cents,
    'approved_at', s.approved_at, 'paid_at', s.paid_at,
    'payment_method', s.payment_method, 'payment_ref', s.payment_ref, 'notes', s.notes,
    'lines', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', sl.id, 'direction', sl.direction, 'description', sl.description,
      'amount_cents', sl.amount_cents, 'calc_trace', sl.calc_trace,
      'disputed', sl.disputed, 'dispute_note', sl.dispute_note
    ) order by sl.direction, sl.description), '[]') from settlement_lines sl where sl.settlement_id = s.id)
  ) order by s.period_end desc), '[]') into v_stmts
  from settlements s
  where s.org_id = p_org and s.driver_id = v_drv and s.status in ('approved','paid');

  select coalesce(sum(net_cents), 0)::bigint into v_ytd
    from settlements where org_id = p_org and driver_id = v_drv and status = 'paid'
     and extract(year from period_end) = extract(year from current_date);

  return jsonb_build_object('driver_id', v_drv, 'ytd_net_cents', v_ytd, 'statements', v_stmts);
end $$;

create or replace function driver_dispute_line(p_line uuid, p_note text)
returns uuid language plpgsql security definer set search_path = public as $$
declare sl settlement_lines; s settlements; v_id uuid;
begin
  select * into sl from settlement_lines where id = p_line;
  if sl.id is null then raise exception 'line not found'; end if;
  select * into s from settlements where id = sl.settlement_id;
  if not has_role(s.org_id, 'driver') or s.driver_id not in (select my_driver_ids()) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if s.status not in ('approved','paid') then raise exception 'statement cannot be disputed right now'; end if;
  if nullif(trim(p_note), '') is null then raise exception 'explain what looks wrong'; end if;

  perform set_line_dispute(p_line, true, trim(p_note));
  insert into settlement_disputes (org_id, settlement_id, settlement_line_id, driver_id, reason)
  values (s.org_id, s.id, p_line, s.driver_id, trim(p_note))
  returning id into v_id;
  return v_id;
end $$;

create or replace function resolve_settlement_dispute(p_id uuid, p_status text, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare d settlement_disputes;
begin
  select * into d from settlement_disputes where id = p_id;
  if d.id is null or not has_role(d.org_id, 'owner','admin','accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_status not in ('resolved','dismissed') then raise exception 'status must be resolved or dismissed'; end if;
  update settlement_disputes set status = p_status, resolution_note = nullif(trim(p_note),''),
         resolved_by = _my_member(d.org_id), resolved_at = now()
   where id = p_id;
  if exists (select 1 from settlements where id = d.settlement_id and status <> 'void') then
    update settlement_lines set disputed = false where id = d.settlement_line_id;
  end if;
end $$;

create or replace function driver_set_language(p_org uuid, p_lang text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not has_role(p_org, 'driver') then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_lang not in ('en','es','so','am','om','sw') then raise exception 'unsupported language'; end if;
  update drivers set preferred_language = p_lang where org_id = p_org and id in (select my_driver_ids());
end $$;

create or replace function driver_scorecards(p_org uuid, p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_res jsonb;
begin
  if not has_role(p_org, 'owner','admin','dispatcher','accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  with drv_loads as (
    select ld.driver_id,
           count(distinct l.id)::int loads_count,
           coalesce(sum(coalesce(ld.leg_miles, l.loaded_miles, 0)), 0)::numeric(10,1) loaded_miles,
           coalesce(sum(coalesce(l.empty_miles, 0)), 0)::numeric(10,1) empty_miles,
           coalesce(sum(lp.revenue_cents), 0)::bigint revenue_cents,
           coalesce(sum(coalesce(lp.revenue_cents,0) - coalesce(lp.driver_pay_cents,0) - coalesce(lp.expense_cents,0)), 0)::bigint profit_cents
      from load_drivers ld
      join loads l on l.id = ld.load_id
      left join load_profit lp on lp.load_id = l.id
     where l.org_id = p_org and ld.rejected_at is null and l.status <> 'cancelled'
       and coalesce(l.earned_on, l.created_at::date) between p_from and p_to
     group by ld.driver_id
  ),
  stop_perf as (
    select ld.driver_id,
           count(*) filter (where s.arrived_at is not null and s.appt_start is not null)::int timed_stops,
           count(*) filter (where s.arrived_at is not null and s.appt_start is not null
                              and s.arrived_at <= coalesce(s.appt_end, s.appt_start) + interval '15 minutes')::int on_time_stops,
           round(avg(stop_detention_min(s.arrived_at, s.departed_at, s.appt_start, s.free_time_min))::numeric, 0) avg_det_min
      from load_drivers ld
      join loads l on l.id = ld.load_id
      join load_stops s on s.load_id = l.id
     where l.org_id = p_org and ld.rejected_at is null
       and coalesce(l.earned_on, l.created_at::date) between p_from and p_to
     group by ld.driver_id
  ),
  fuel_stats as (
    select driver_id, sum(gallons)::numeric gallons
      from fuel_purchases
     where org_id = p_org and driver_id is not null and purchased_at::date between p_from and p_to
     group by driver_id
  ),
  comp as (
    select subject_id driver_id,
           count(*) filter (where status = 'overdue')::int overdue_cnt,
           count(*) filter (where status = 'due_soon')::int soon_cnt
      from compliance_due(p_org, 30)
     where subject_kind = 'driver'
     group by subject_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'driver_id', d.id,
    'driver_name', trim(d.first_name || ' ' || coalesce(d.last_name,'')),
    'employment_type', d.employment_type,
    'paid_outside_payroll', d.paid_outside_payroll,
    'loads_count', coalesce(dl.loads_count, 0),
    'loaded_miles', coalesce(dl.loaded_miles, 0),
    'empty_miles', coalesce(dl.empty_miles, 0),
    'total_miles', coalesce(dl.loaded_miles, 0) + coalesce(dl.empty_miles, 0),
    'revenue_cents', coalesce(dl.revenue_cents, 0),
    'profit_cents', coalesce(dl.profit_cents, 0),
    'rpm_cents', case when coalesce(dl.loaded_miles, 0) + coalesce(dl.empty_miles, 0) > 0
                      then round(coalesce(dl.revenue_cents, 0) / (dl.loaded_miles + dl.empty_miles)) else 0 end,
    'on_time_pct', case when coalesce(sp.timed_stops, 0) > 0
                        then round((sp.on_time_stops::numeric / sp.timed_stops::numeric) * 100)::int else null end,
    'avg_detention_min', coalesce(sp.avg_det_min, 0),
    'mpg', case when coalesce(fs.gallons, 0) > 0 and coalesce(dl.loaded_miles, 0) > 0
                then round(((dl.loaded_miles + dl.empty_miles) / fs.gallons)::numeric, 2) else null end,
    'compliance_overdue', coalesce(cp.overdue_cnt, 0),
    'compliance_due_soon', coalesce(cp.soon_cnt, 0),
    'score', greatest(0, least(100,
      coalesce(case when coalesce(sp.timed_stops, 0) > 0 then round((sp.on_time_stops::numeric / sp.timed_stops::numeric) * 60) else 50 end, 50)::int
      + case when coalesce(cp.overdue_cnt, 0) = 0 then 25 else 5 end
      + case when coalesce(dl.loads_count, 0) > 0 then 15 else 0 end
    ))
  ) order by coalesce(dl.revenue_cents, 0) desc, d.first_name), '[]') into v_res
  from drivers d
  left join drv_loads dl on dl.driver_id = d.id
  left join stop_perf sp on sp.driver_id = d.id
  left join fuel_stats fs on fs.driver_id = d.id
  left join comp cp on cp.driver_id = d.id
  where d.org_id = p_org and d.archived_at is null;
  return v_res;
end $$;

create or replace function odometer_reconciliation(
  p_org uuid, p_quarter date, p_truck uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_qs date := date_trunc('quarter', coalesce(p_quarter, current_date))::date;
  v_qe date := (date_trunc('quarter', coalesce(p_quarter, current_date)) + interval '3 months - 1 day')::date;
  v_res jsonb;
begin
  if not has_role(p_org, 'owner','admin','accountant','dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  with odo_pts as (
    select asset_id truck_id, read_on dt, miles from odometer_readings
     where org_id = p_org and read_on between v_qs and v_qe
    union all
    select truck_id, purchased_at::date dt, odometer miles from fuel_purchases
     where org_id = p_org and odometer is not null and purchased_at::date between v_qs and v_qe
  ),
  odo_agg as (
    select truck_id, min(miles) odo_start, max(miles) odo_end, (max(miles) - min(miles)) odo_miles
      from odo_pts group by truck_id
  ),
  state_agg as (
    select truck_id, coalesce(sum(miles), 0)::numeric(10,1) state_miles
      from load_state_miles
     where org_id = p_org and traveled_on between v_qs and v_qe
     group by truck_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'truck_id', a.id, 'unit_number', a.unit_number,
    'odo_start', oa.odo_start, 'odo_end', oa.odo_end,
    'odometer_miles', coalesce(oa.odo_miles, 0),
    'recorded_state_miles', coalesce(sa.state_miles, 0),
    'variance_miles', coalesce(oa.odo_miles, 0) - coalesce(sa.state_miles, 0),
    'needs_reconciliation', coalesce(oa.odo_miles, 0) - coalesce(sa.state_miles, 0) > 15
  ) order by a.unit_number), '[]') into v_res
  from assets a
  left join odo_agg oa on oa.truck_id = a.id
  left join state_agg sa on sa.truck_id = a.id
  where a.org_id = p_org and a.kind = 'truck' and a.archived_at is null
    and (p_truck is null or a.id = p_truck);
  return v_res;
end $$;

create or replace function build_settlement_full(
  p_org uuid, p_driver uuid, p_start date, p_end date,
  p_include_fuel boolean default true, p_notes text default null, p_supersedes uuid default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_set uuid;
  v_drv drivers;
  v_miles numeric := 0;
  v_amt bigint;
  v_line uuid;
  ri record;
  fp record;
begin
  v_set := build_settlement(p_org, p_driver, p_start, p_end, p_notes, p_supersedes);
  select * into v_drv from drivers where id = p_driver;

  select coalesce(sum(coalesce(l.loaded_miles,0) + coalesce(l.empty_miles,0)), 0) into v_miles
    from (select distinct sl.load_id from settlement_lines sl where sl.settlement_id = v_set and sl.load_id is not null) x
    join loads l on l.id = x.load_id;

  if v_miles > 0 then
    for ri in select * from recurring_items
              where org_id = p_org and driver_id = p_driver and active and per_mile_cents > 0
                and starts_on <= p_end and (ends_on is null or ends_on >= p_start) loop
      v_amt := round(v_miles * ri.per_mile_cents)::bigint;
      if ri.balance_target_cents is not null then
        v_amt := least(v_amt, greatest(ri.balance_target_cents - ri.balance_cents, 0));
      end if;
      if v_amt > 0 then
        insert into settlement_lines (org_id, settlement_id, direction, description, recurring_item_id,
                                      deduction_kind, quantity, unit_rate_cents, amount_cents, calc_trace)
        values (p_org, v_set, ri.direction, ri.description, ri.id, ri.kind,
                v_miles, ri.per_mile_cents, v_amt,
                jsonb_build_object('text', _num(v_miles) || ' mi × ' || _usd(ri.per_mile_cents)));
        update recurring_items set balance_cents = balance_cents + v_amt where id = ri.id;
      end if;
    end loop;
  end if;

  if p_include_fuel and v_drv.employment_type in ('owner_operator','lease_purchase') then
    for fp in select * from fuel_purchases
              where org_id = p_org and driver_id = p_driver and settled_line_id is null
                and purchased_at::date <= p_end
              order by purchased_at loop
      v_amt := greatest(fp.total_cents - fp.discount_cents, 0);
      continue when v_amt <= 0;
      insert into settlement_lines (org_id, settlement_id, direction, description, load_id,
                                    deduction_kind, amount_cents, calc_trace)
      values (p_org, v_set, 'deduction',
              concat_ws(' · ', 'Fuel', fp.vendor, fp.city || coalesce(', ' || fp.state, '')),
              fp.load_id, 'fuel', v_amt,
              jsonb_build_object('text', to_char(fp.purchased_at, 'YYYY-MM-DD') || ' · ' || _num(fp.gallons) || ' gal'))
      returning id into v_line;
      update fuel_purchases set settled_line_id = v_line where id = fp.id;
    end loop;
  end if;

  perform _recalc_settlement(v_set);
  return v_set;
end $$;

create or replace function ops_map_details(p_org uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_res jsonb;
begin
  if not has_role(p_org, 'owner','admin','dispatcher','accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select jsonb_build_object(
    'stops', coalesce((
      select jsonb_agg(jsonb_build_object(
        'load_id', l.id, 'load_number', l.load_number, 'load_status', l.status,
        'stop_id', s.id, 'seq', s.seq, 'type', s.type, 'name', s.name,
        'city', s.address->>'city', 'state', s.address->>'state',
        'lat', s.lat, 'lng', s.lng,
        'appt_start', s.appt_start, 'appt_end', s.appt_end,
        'arrived_at', s.arrived_at, 'departed_at', s.departed_at,
        'free_time_min', s.free_time_min,
        'detention_min', stop_detention_min(s.arrived_at, s.departed_at, s.appt_start, s.free_time_min),
        'geofence_m', coalesce(loc.geofence_m, 300),
        'hours', loc.hours
      ) order by l.load_number, s.seq)
      from loads l
      join load_stops s on s.load_id = l.id
      left join locations loc on loc.id = s.location_id
      where l.org_id = p_org and l.status in ('accepted','en_route_pickup','at_pickup','in_transit','at_delivery')
    ), '[]'),
    'recent_events', coalesce((
      select jsonb_agg(jsonb_build_object(
        'load_id', se.load_id, 'kind', se.kind, 'occurred_at', se.occurred_at, 'note', se.note
      ) order by se.occurred_at desc)
      from (select * from stop_events where org_id = p_org order by occurred_at desc limit 20) se
    ), '[]')
  ) into v_res;
  return v_res;
end $$;

-- Grants / Revokes ----------------------------------------------------
do $$
declare fn text;
begin
  for fn in select unnest(array[
    'queue_document(uuid,text,text,text,text,bigint,text)',
    'driver_queue_receipt(uuid,text,text,text,text,bigint,text)',
    'accept_fuel_extraction(uuid,jsonb)',
    'accept_expense_extraction(uuid,jsonb)',
    'accept_compliance_extraction(uuid,jsonb)',
    'accept_remittance_extraction(uuid,jsonb)',
    'create_portal_link(uuid,uuid,int)',
    'revoke_portal_link(uuid)',
    'public_portal(text)',
    'public_opt_out_reminders(text)',
    'invoice_reminder_candidates(uuid)',
    'mark_invoice_reminded(uuid)',
    'set_load_stop_coords(uuid,jsonb)',
    'compute_deadhead(uuid,uuid,uuid,boolean)',
    'create_round_trip(uuid,uuid,bigint)',
    'instantiate_load_template(uuid,date,int)',
    'truck_conflicts(uuid,uuid,timestamptz,timestamptz,uuid)',
    'log_check_call(uuid,uuid,uuid,text,double precision,double precision)',
    'search_locations_autocomplete(uuid,text,int)',
    'geofence_check(uuid,uuid,double precision,double precision)',
    'void_settlement(uuid,boolean,text)',
    'build_settlement_full(uuid,uuid,date,date,boolean,text,uuid)',
    'build_staff_settlement(uuid,uuid,date,date,numeric,numeric,text)',
    'seed_starter_deductions(uuid,uuid,text)',
    'driver_pay_statements(uuid)',
    'driver_dispute_line(uuid,text)',
    'resolve_settlement_dispute(uuid,text,text)',
    'driver_set_language(uuid,text)',
    'driver_scorecards(uuid,date,date)',
    'odometer_reconciliation(uuid,date,uuid)',
    'ops_map_details(uuid)'
  ]) loop
    execute 'revoke execute on function ' || fn || ' from public';
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute 'grant execute on function ' || fn || ' to authenticated';
    end if;
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute 'revoke execute on function ' || fn || ' from anon';
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    grant execute on function public_portal(text) to anon;
    grant execute on function public_opt_out_reminders(text) to anon;
  end if;
end $$;
