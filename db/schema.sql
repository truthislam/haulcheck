-- =====================================================================
-- TMS core data model — v0.1 (2026-11-11)
-- Postgres 15+ (Supabase-compatible). Clean-room design: informed by the
-- feature set of the US small-carrier TMS market, written from scratch.
--
-- Conventions
--   * Every tenant table has org_id; Row Level Security lives in rls.sql.
--   * Money is BIGINT cents (amount_cents). Never floats, never mixed units.
--   * Per-unit rates (e.g. $0.625/mile) are NUMERIC(12,4) cents: 62.5000.
--   * Percentages are NUMERIC(7,6) fractions: 0.25 = 25%.
--   * Timestamps are TIMESTAMPTZ; "business dates" (pay periods) are DATE.
--   * Soft delete via archived_at where history matters (drivers, assets).
-- =====================================================================

create extension if not exists pgcrypto;   -- gen_random_uuid()
create extension if not exists citext;     -- case-insensitive emails

-- ---------------------------------------------------------------------
-- ENUMS
-- ---------------------------------------------------------------------
create type member_role       as enum ('owner','admin','dispatcher','accountant','maintenance','driver');
create type employment_type   as enum ('company_driver','owner_operator','lease_purchase');
create type asset_kind        as enum ('truck','trailer');
create type asset_status      as enum ('active','inactive','out_of_service');
create type equipment_type    as enum ('dry_van','reefer','flatbed','step_deck','lowboy','tanker',
                                       'power_only','hotshot','box_truck','sprinter_van','other');
create type load_status       as enum ('draft','booked','assigned','accepted','en_route_pickup','at_pickup',
                                       'in_transit','at_delivery','delivered','completed','cancelled','tonu');
create type billing_status    as enum ('not_ready','ready','invoiced','factored','paid','short_paid','written_off');
create type stop_type         as enum ('pickup','delivery','relay','fuel','yard');
create type driver_role       as enum ('primary','team','relay');
create type rate_basis        as enum ('flat','per_loaded_mile','per_cwt','per_ton');
create type doc_type          as enum ('rate_con','bol','pod','lumper_receipt','scale_ticket','fuel_receipt',
                                       'expense_receipt','invoice','photo','cdl','medical_card','insurance',
                                       'registration','relay_statement','fuel_card_export','other');
create type extraction_status as enum ('queued','processing','needs_review','accepted','rejected','failed');
create type charge_party      as enum ('customer','driver','dispatcher','owner');
create type pay_rule_kind     as enum ('per_loaded_mile','per_empty_mile','per_total_mile','revenue_pct',
                                       'flat_per_load','per_stop','detention_hourly','layover_flat',
                                       'per_day','per_hour','fsc_pct','commission_pct',
                                       'weekly_flat');   -- salary: one flat amount per pay week
create type pay_rule_basis    as enum ('gross','linehaul');   -- what a % is taken of
create type deduction_kind    as enum ('fuel','fuel_advance','cash_advance','insurance','occupational_acc',
                                       'eld','ifta','plates','truck_lease','trailer_rental','escrow',
                                       'maintenance_reserve','tolls','factoring_fee','dispatch_fee',
                                       'damage_claim','chargeback','other',
                                       -- owner-operator bookkeeping categories
                                       'repairs','tires','def','lumper','scale','parking','permits',
                                       'hvut','truck_payment','meals','phone','software',
                                       'professional_fees','truck_wash','supplies');
create type pay_frequency     as enum ('weekly','biweekly','semimonthly','monthly');
create type settlement_status as enum ('draft','approved','paid','void');
create type line_direction    as enum ('earning','reimbursement','deduction');
create type invoice_status    as enum ('draft','sent','partially_paid','paid','overdue','void');
create type payment_method    as enum ('ach','check','wire','factoring','cash','card','other');
create type miles_source      as enum ('calculated','eld','gps','manual');
create type income_source     as enum ('relay','broker','direct');   -- where the load came from
create type event_kind        as enum ('arrived','departed','checked_call');

-- ---------------------------------------------------------------------
-- TENANCY & PEOPLE
-- ---------------------------------------------------------------------
create table organizations (
  id               uuid primary key default gen_random_uuid(),
  name             text not null,
  legal_name       text,
  mc_number        text,
  dot_number       text,
  email            citext,
  phone            text,
  address          jsonb,                       -- {line1,line2,city,state,zip,country}
  timezone         text not null default 'America/Chicago',
  logo_path        text,
  -- billing for *our* SaaS
  plan             text not null default 'trial',
  stripe_customer_id text,
  trial_ends_at    timestamptz,
  settings         jsonb not null default '{}',
  -- share of profit the owner parks for taxes (a fraction; shown on Money Home)
  tax_set_aside_pct numeric(7,6) not null default 0.25
                   check (tax_set_aside_pct >= 0 and tax_set_aside_pct <= 1),
  created_at       timestamptz not null default now()
);

-- One row per (auth user, org). user_id = auth.users.id in Supabase.
create table members (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organizations(id) on delete cascade,
  user_id     uuid not null,
  role        member_role not null,
  first_name  text,
  last_name   text,
  phone       text,
  -- office-staff pay (dispatcher commission etc.) lives in pay_profiles
  invited_at  timestamptz,
  joined_at   timestamptz,
  archived_at timestamptz,
  unique (org_id, user_id)
);

-- Drivers exist before they ever log in, so the app login is optional.
create table drivers (
  id                 uuid primary key default gen_random_uuid(),
  org_id             uuid not null references organizations(id) on delete cascade,
  member_id          uuid references members(id) on delete set null,
  first_name         text not null,
  last_name          text not null,
  email              citext,
  phone              text,
  employment_type    employment_type not null default 'company_driver',
  driver_code        text,
  address            jsonb,
  hire_date          date,
  termination_date   date,
  cdl_number         text,
  cdl_state          char(2),
  cdl_class          text,
  cdl_endorsements   text[],
  cdl_expires_on     date,
  medical_expires_on date,
  mvr_reviewed_on    date,
  drug_test_on       date,
  emergency_contact  jsonb,                     -- {name,relation,phone,email}
  pay_profile_id     uuid,                      -- FK added below (circular)
  dispatcher_id      uuid references members(id) on delete set null,
  ytd_gross_opening_cents bigint not null default 0,   -- when migrating mid-year
  ytd_opening_year   int,
  labels             text[] not null default '{}',
  notes              text,
  created_at         timestamptz not null default now(),
  archived_at        timestamptz
);
create index on drivers (org_id) where archived_at is null;

-- ---------------------------------------------------------------------
-- EQUIPMENT (one table for trucks and trailers)
-- ---------------------------------------------------------------------
create table assets (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references organizations(id) on delete cascade,
  kind                asset_kind not null,
  unit_number         text not null,
  equipment_type      equipment_type,            -- trailers (and box trucks)
  status              asset_status not null default 'active',
  vin                 text,
  make                text,
  model               text,
  year                int,
  plate               text,
  plate_state         char(2),
  registration_expires_on date,
  insurance_policy    text,
  insurance_expires_on date,
  odometer_miles      int,
  -- owner-operator / leased-on truck: who owns it and how they get paid
  owner_driver_id     uuid references drivers(id) on delete set null,
  owner_pay_profile_id uuid,                     -- FK added below
  eld_provider        text,                      -- 'samsara' | 'motive' | 'geotab' | null
  eld_external_id     text,
  notes               text,
  created_at          timestamptz not null default now(),
  archived_at         timestamptz,
  unique (org_id, kind, unit_number)
);

-- Who drives what, over time (so history and IFTA stay correct).
create table asset_assignments (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references organizations(id) on delete cascade,
  truck_id   uuid not null references assets(id) on delete cascade,
  trailer_id uuid references assets(id) on delete set null,
  driver_id  uuid not null references drivers(id) on delete cascade,
  role       driver_role not null default 'primary',
  starts_on  date not null,
  ends_on    date,
  check (ends_on is null or ends_on >= starts_on)
);
create index on asset_assignments (org_id, truck_id, starts_on);

-- ---------------------------------------------------------------------
-- CUSTOMERS & LOCATIONS
-- ---------------------------------------------------------------------
-- Bill-to parties: brokers, shippers who pay directly, factoring companies.
create table customers (
  id                 uuid primary key default gen_random_uuid(),
  org_id             uuid not null references organizations(id) on delete cascade,
  name               text not null,
  is_broker          boolean not null default true,
  is_factoring_company boolean not null default false,
  mc_number          text,
  dot_number         text,
  billing_email      citext,
  ap_emails          citext[] not null default '{}',     -- invoice recipients
  check_call_emails  citext[] not null default '{}',
  phone              text,
  address            jsonb,
  payment_terms_days int not null default 30,
  factoring_fee_pct  numeric(7,6),                         -- when is_factoring_company
  credit_note        text,                                 -- e.g. FMCSA/credit check result
  qb_customer_id     text,
  xero_contact_id    text,
  notes              text,
  created_at         timestamptz not null default now(),
  archived_at        timestamptz
);
create unique index on customers (org_id, mc_number) where mc_number is not null;

-- Shipper / receiver facilities, reused across loads.
create table locations (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references organizations(id) on delete cascade,
  name          text not null,
  address       jsonb not null,
  lat           double precision,
  lng           double precision,
  geofence_m    int not null default 300,       -- auto arrive/depart radius
  contact_name  text,
  contact_phone text,
  hours         text,
  notes         text,                            -- "check in at gate 3"
  created_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- LOADS
-- ---------------------------------------------------------------------
create table org_counters (
  org_id   uuid not null references organizations(id) on delete cascade,
  name     text not null,                         -- 'load', 'invoice', 'settlement'
  value    bigint not null default 0,
  primary key (org_id, name)
);

create table loads (
  id                 uuid primary key default gen_random_uuid(),
  org_id             uuid not null references organizations(id) on delete cascade,
  load_number        text not null,                       -- ours, from org_counters
  customer_id        uuid references customers(id) on delete restrict,
  customer_ref       text,                                -- broker's load / PRO number
  po_numbers         text[] not null default '{}',
  status             load_status not null default 'draft',
  billing_status     billing_status not null default 'not_ready',
  dispatcher_id      uuid references members(id) on delete set null,
  truck_id           uuid references assets(id) on delete set null,
  trailer_id         uuid references assets(id) on delete set null,
  equipment_type     equipment_type,
  -- revenue
  income_source      income_source not null default 'broker',
  earned_on          date,                                -- day the money counts in the books; null = day created
  rate_basis         rate_basis not null default 'flat',
  rate_quantity      numeric(12,3),                       -- miles / cwt / tons when not flat
  linehaul_cents     bigint not null default 0,
  fuel_surcharge_cents bigint not null default 0,
  -- accessorials live in load_charges (party = customer)
  -- freight
  commodity          text,
  weight_lbs         int,
  pieces             int,
  pallets            int,
  seal_number        text,
  temp_min_f         numeric(5,1),
  temp_max_f         numeric(5,1),
  hazmat             boolean not null default false,
  -- miles (cached; per-state breakdown in load_state_miles)
  loaded_miles       numeric(9,1),
  empty_miles        numeric(9,1),
  miles_source       miles_source,
  previous_load_id   uuid references loads(id) on delete set null,  -- for deadhead calc
  -- paperwork
  required_docs      doc_type[] not null default '{rate_con,bol,pod}',
  tracking_token     text unique,                          -- public customer tracking link
  source             text not null default 'manual',       -- manual | ratecon_ai | email_inbox | import | api
  notes              text,                                 -- internal
  driver_notes       text,                                 -- shown in driver app
  created_by         uuid references members(id) on delete set null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  cancelled_at       timestamptz,
  unique (org_id, load_number)
);
create index on loads (org_id, status);
create index on loads (org_id, customer_id);
create index on loads (org_id, created_at desc);
create index on loads (org_id, earned_on);
create unique index loads_relay_trip_uniq on loads (org_id, customer_ref)
  where income_source = 'relay' and customer_ref is not null;   -- re-importing a statement never doubles income

-- All pickups/deliveries are stops. No duplicated pickup_*/delivery_* columns.
create table load_stops (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references organizations(id) on delete cascade,
  load_id        uuid not null references loads(id) on delete cascade,
  seq            int not null,
  type           stop_type not null,
  location_id    uuid references locations(id) on delete set null,
  name           text,                       -- snapshot (location may change later)
  address        jsonb,
  lat            double precision,
  lng            double precision,
  appt_start     timestamptz,
  appt_end       timestamptz,                -- null = fixed appointment, set = window
  ref_number     text,                       -- PU# / delivery #
  contact_name   text,
  contact_phone  text,
  instructions   text,
  arrived_at     timestamptz,
  departed_at    timestamptz,
  free_time_min  int not null default 120,   -- detention starts after this
  unique (load_id, seq)
);

-- Arrival / departure / check-call events (from app, geofence, ELD or manual).
create table stop_events (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organizations(id) on delete cascade,
  load_id     uuid not null references loads(id) on delete cascade,
  stop_id     uuid references load_stops(id) on delete cascade,
  kind        event_kind not null,
  occurred_at timestamptz not null,
  source      miles_source not null default 'manual',
  lat         double precision,
  lng         double precision,
  note        text,
  created_by  uuid references members(id) on delete set null
);

-- Drivers on a load. Relay legs use start/end stop.
create table load_drivers (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references organizations(id) on delete cascade,
  load_id        uuid not null references loads(id) on delete cascade,
  driver_id      uuid not null references drivers(id) on delete restrict,
  role           driver_role not null default 'primary',
  start_stop_id  uuid references load_stops(id) on delete set null,
  end_stop_id    uuid references load_stops(id) on delete set null,
  leg_miles      numeric(9,1),
  pay_profile_id uuid,                          -- override; FK added below
  accepted_at    timestamptz,
  rejected_at    timestamptz,
  assigned_at    timestamptz not null default now(),
  unique (load_id, driver_id, start_stop_id)
);
create index on load_drivers (org_id, driver_id);

create table load_status_history (
  id         bigserial primary key,
  org_id     uuid not null references organizations(id) on delete cascade,
  load_id    uuid not null references loads(id) on delete cascade,
  from_status load_status,
  to_status  load_status not null,
  changed_by uuid references members(id) on delete set null,
  lat        double precision,
  lng        double precision,
  changed_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- DOCUMENTS & AI EXTRACTION  (the wedge)
-- ---------------------------------------------------------------------
create table documents (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organizations(id) on delete cascade,
  type            doc_type not null,
  storage_path    text not null,             -- bucket key, never a public URL
  file_name       text,
  mime_type       text,
  size_bytes      bigint,
  sha256          text,                      -- dedupe the same ratecon uploaded twice
  -- what it belongs to (any may be null; e.g. an unmatched inbox ratecon)
  load_id         uuid references loads(id) on delete set null,
  stop_id         uuid references load_stops(id) on delete set null,
  driver_id       uuid references drivers(id) on delete set null,
  asset_id        uuid references assets(id) on delete set null,
  visible_to_driver boolean not null default true,
  source          text not null default 'upload',   -- upload | driver_app | email_inbox | scan
  inbound_email   jsonb,                     -- {from,subject,received_at} when emailed in
  uploaded_by     uuid references members(id) on delete set null,
  created_at      timestamptz not null default now()
);
create index on documents (org_id, load_id);
create unique index on documents (org_id, sha256) where sha256 is not null;

create table document_extractions (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references organizations(id) on delete cascade,
  document_id   uuid not null references documents(id) on delete cascade,
  kind          text not null default 'rate_con'
                check (kind in ('rate_con','relay_statement')),
  status        extraction_status not null default 'queued',
  model         text,                        -- which LLM + prompt version produced it
  prompt_version text,
  result        jsonb,                       -- normalized fields (customer, stops, rate, refs…)
  field_confidence jsonb,                    -- {"linehaul_cents":0.98,"stops[1].appt_start":0.71}
  warnings      text[] not null default '{}',-- "rate differs from email", "duplicate ref #"
  matched_customer_id uuid references customers(id) on delete set null,
  created_load_id uuid references loads(id) on delete set null,
  reviewed_by   uuid references members(id) on delete set null,
  reviewed_at   timestamptz,
  corrections   jsonb,                       -- diff human vs model: training/eval data
  cost_usd_micros bigint,                    -- track AI spend per org
  error         text,
  attempts      int not null default 0,          -- worker retries
  started_at    timestamptz,                     -- worker claim time (stale -> reclaim)
  created_at    timestamptz not null default now()
);
create index on document_extractions (org_id, status);

-- ---------------------------------------------------------------------
-- CHARGES (accessorials & per-load pay adjustments)
-- ---------------------------------------------------------------------
create table charge_types (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references organizations(id) on delete cascade,
  code             text not null,            -- DETENTION, LAYOVER, LUMPER, STOP_OFF, TONU…
  name             text not null,
  driver_treatment text not null default 'passthrough'
                   check (driver_treatment in ('passthrough','fixed','none')),
  driver_rate_cents bigint,                   -- when treatment = fixed
  commissionable   boolean not null default true,
  gl_code          text,
  sort_order       int not null default 100,
  unique (org_id, code)
);

-- One line per money movement tied to a load, by party:
--   customer -> billed on the invoice; driver/owner/dispatcher -> lands on a settlement.
create table load_charges (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references organizations(id) on delete cascade,
  load_id          uuid not null references loads(id) on delete cascade,
  charge_type_id   uuid references charge_types(id) on delete restrict,
  party            charge_party not null,
  payee_driver_id  uuid references drivers(id) on delete set null,
  payee_member_id  uuid references members(id) on delete set null,
  quantity         numeric(12,3) not null default 1,
  unit_rate_cents  numeric(12,4) not null,
  amount_cents     bigint not null,                      -- quantity * unit, rounded once
  from_document_id uuid references documents(id) on delete set null,
  note             text,
  created_at       timestamptz not null default now(),
  check (party = 'customer' or payee_driver_id is not null or payee_member_id is not null)
);
create index on load_charges (org_id, load_id);

-- ---------------------------------------------------------------------
-- DRIVER PAY ENGINE
-- ---------------------------------------------------------------------
-- A reusable pay plan ("Company solo 62c", "O/O 88% of gross").
create table pay_profiles (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organizations(id) on delete cascade,
  name        text not null,
  applies_to  text not null default 'driver' check (applies_to in ('driver','owner','dispatcher')),
  team_split  numeric(7,6),                  -- team loads: share per driver (0.5)
  is_default  boolean not null default false,
  archived_at timestamptz
);

-- Rules stack: a profile can pay per-loaded-mile + per-empty-mile + per-stop + FSC%.
create table pay_rules (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references organizations(id) on delete cascade,
  pay_profile_id uuid not null references pay_profiles(id) on delete cascade,
  kind          pay_rule_kind not null,
  rate_cents    numeric(12,4),               -- per mile/stop/day/hour, or flat
  pct           numeric(7,6),                -- for *_pct kinds
  pct_basis     pay_rule_basis,              -- gross vs linehaul-only
  min_cents     bigint,                      -- e.g. guaranteed minimum per load
  free_units    numeric(9,2),                -- e.g. first stop unpaid, 2h detention free
  effective_from date not null default current_date,
  effective_to  date,
  check ((kind::text like '%pct') = (pct is not null))
);

alter table drivers   add foreign key (pay_profile_id)       references pay_profiles(id) on delete set null;
alter table assets    add foreign key (owner_pay_profile_id) references pay_profiles(id) on delete set null;
alter table load_drivers add foreign key (pay_profile_id)    references pay_profiles(id) on delete set null;

-- Standing deductions & reimbursements (truck lease, insurance, escrow build-up).
create table recurring_items (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organizations(id) on delete cascade,
  driver_id       uuid references drivers(id) on delete cascade,
  asset_id        uuid references assets(id) on delete cascade,
  kind            deduction_kind not null,
  direction       line_direction not null default 'deduction',
  description     text not null,
  amount_cents    bigint,
  pct             numeric(7,6),               -- e.g. factoring fee 3% of gross
  frequency       pay_frequency not null default 'weekly',
  balance_target_cents bigint,                -- escrow: stop at $2,500; advance: repay total
  balance_cents   bigint not null default 0,
  starts_on       date not null,
  ends_on         date,
  active          boolean not null default true
);

create table pay_schedules (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organizations(id) on delete cascade,
  name        text not null,
  frequency   pay_frequency not null,
  anchor_date date not null,                 -- a known period start
  cutoff_basis text not null default 'delivered_at'
              check (cutoff_basis in ('delivered_at','pickup_at','pod_received_at','invoiced_at')),
  is_default  boolean not null default false
);

-- A settlement = one payee's statement for one period. Immutable once approved:
-- fixing it means void + reissue (supersedes_id), never editing in place.
create table settlements (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organizations(id) on delete cascade,
  number          text not null,
  pay_schedule_id uuid references pay_schedules(id) on delete set null,
  period_start    date not null,
  period_end      date not null,
  driver_id       uuid references drivers(id) on delete restrict,
  member_id       uuid references members(id) on delete restrict,   -- dispatcher commission
  status          settlement_status not null default 'draft',
  gross_cents     bigint not null default 0,
  reimbursement_cents bigint not null default 0,
  deduction_cents bigint not null default 0,
  net_cents       bigint generated always as (gross_cents + reimbursement_cents - deduction_cents) stored,
  supersedes_id   uuid references settlements(id) on delete set null,
  approved_by     uuid references members(id) on delete set null,
  approved_at     timestamptz,
  paid_at         timestamptz,
  payment_method  payment_method,
  payment_ref     text,
  pdf_path        text,
  notes           text,                       -- shown to driver
  internal_notes  text,
  created_at      timestamptz not null default now(),
  unique (org_id, number),
  check ((driver_id is null) <> (member_id is null)),
  check (period_end >= period_start)
);
create index on settlements (org_id, driver_id, period_start);

create table settlement_lines (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references organizations(id) on delete cascade,
  settlement_id    uuid not null references settlements(id) on delete cascade,
  direction        line_direction not null,
  description      text not null,
  load_id          uuid references loads(id) on delete set null,
  load_charge_id   uuid references load_charges(id) on delete set null,
  pay_rule_id      uuid references pay_rules(id) on delete set null,
  recurring_item_id uuid references recurring_items(id) on delete set null,
  expense_id       uuid,                      -- FK added below
  deduction_kind   deduction_kind,
  quantity         numeric(12,3),
  unit_rate_cents  numeric(12,4),
  amount_cents     bigint not null check (amount_cents >= 0),
  calc_trace       jsonb,                     -- "1,042 loaded mi x 62.5c" — shown on statement
  disputed         boolean not null default false,
  dispute_note     text
);
create index on settlement_lines (settlement_id);
-- A load's pay can sit on only one live settlement per payee (enforced in app + this):
create index on settlement_lines (org_id, load_id) where load_id is not null;

-- ---------------------------------------------------------------------
-- EXPENSES & FUEL
-- ---------------------------------------------------------------------
create table expenses (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organizations(id) on delete cascade,
  category        deduction_kind not null default 'other',
  description     text,
  vendor          text,
  amount_cents    bigint not null,
  spent_on        date not null,
  payment_method  payment_method,
  load_id         uuid references loads(id) on delete set null,
  asset_id        uuid references assets(id) on delete set null,
  driver_id       uuid references drivers(id) on delete set null,
  receipt_document_id uuid references documents(id) on delete set null,
  driver_paid     boolean not null default false,   -- driver paid out of pocket -> reimburse
  charge_to_driver boolean not null default false,  -- company paid, driver owes -> deduct
  settled_line_id uuid references settlement_lines(id) on delete set null,
  created_by      uuid references members(id) on delete set null,
  created_at      timestamptz not null default now()
);
alter table settlement_lines add foreign key (expense_id) references expenses(id) on delete set null;

create table fuel_purchases (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organizations(id) on delete cascade,
  truck_id        uuid not null references assets(id) on delete restrict,
  driver_id       uuid references drivers(id) on delete set null,
  load_id         uuid references loads(id) on delete set null,
  purchased_at    timestamptz not null,
  state           char(2) not null,           -- IFTA jurisdiction (incl. Canadian provinces)
  city            text,
  vendor          text,
  gallons         numeric(9,3) not null,
  reefer_gallons  numeric(9,3) not null default 0,   -- not IFTA-taxable for the truck
  def_gallons     numeric(9,3) not null default 0,
  total_cents     bigint not null,
  discount_cents  bigint not null default 0,
  odometer        int,
  source          text not null default 'manual',     -- manual | receipt_ai | fuel_card_import
  card_provider   text,                               -- efs | comdata | wex
  card_txn_id     text,
  receipt_document_id uuid references documents(id) on delete set null,
  expense_id      uuid references expenses(id) on delete set null,
  unique (org_id, card_provider, card_txn_id)
);
create index on fuel_purchases (org_id, truck_id, purchased_at);

-- Miles per state per load per truck = the IFTA input.
create table load_state_miles (
  id        uuid primary key default gen_random_uuid(),
  org_id    uuid not null references organizations(id) on delete cascade,
  load_id   uuid references loads(id) on delete cascade,
  truck_id  uuid not null references assets(id) on delete restrict,
  state     char(2) not null,
  miles     numeric(9,1) not null check (miles >= 0),
  loaded    boolean not null default true,
  source    miles_source not null,
  traveled_on date,
  created_at timestamptz not null default now()
);
create index on load_state_miles (org_id, truck_id, traveled_on);

-- ---------------------------------------------------------------------
-- BILLING: INVOICES & PAYMENTS RECEIVED
-- ---------------------------------------------------------------------
create table invoices (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references organizations(id) on delete cascade,
  number           text not null,
  customer_id      uuid not null references customers(id) on delete restrict,
  status           invoice_status not null default 'draft',
  issued_on        date,
  due_on           date,
  subtotal_cents   bigint not null default 0,
  tax_cents        bigint not null default 0,
  total_cents      bigint generated always as (subtotal_cents + tax_cents) stored,
  paid_cents       bigint not null default 0,
  factored_with_id uuid references customers(id) on delete set null,  -- factoring company
  packet_document_id uuid references documents(id) on delete set null, -- invoice+ratecon+BOL/POD PDF
  sent_to          citext[] not null default '{}',
  sent_at          timestamptz,
  delivery_status  text,                        -- delivered | bounced | complained
  reminders_paused boolean not null default false,
  qb_invoice_id    text,
  xero_invoice_id  text,
  notes            text,
  created_at       timestamptz not null default now(),
  unique (org_id, number)
);
create index on invoices (org_id, status, due_on);

create table invoice_lines (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references organizations(id) on delete cascade,
  invoice_id     uuid not null references invoices(id) on delete cascade,
  load_id        uuid references loads(id) on delete restrict,
  load_charge_id uuid references load_charges(id) on delete restrict,
  description    text not null,
  quantity       numeric(12,3) not null default 1,
  unit_cents     numeric(12,4) not null,
  amount_cents   bigint not null
);
create index on invoice_lines (org_id, load_id);

create table payments_received (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organizations(id) on delete cascade,
  customer_id     uuid references customers(id) on delete set null,   -- broker or factor
  received_on     date not null,
  method          payment_method not null,
  reference       text,
  gross_cents     bigint not null,             -- before factoring fee
  fee_cents       bigint not null default 0,   -- factoring/processing fees
  reserve_cents   bigint not null default 0,   -- factor holdback
  net_cents       bigint generated always as (gross_cents - fee_cents - reserve_cents) stored,
  notes           text,
  created_at      timestamptz not null default now()
);

create table payment_applications (
  payment_id  uuid not null references payments_received(id) on delete cascade,
  invoice_id  uuid not null references invoices(id) on delete restrict,
  org_id      uuid not null references organizations(id) on delete cascade,
  amount_cents bigint not null check (amount_cents > 0),
  short_pay_reason text,
  primary key (payment_id, invoice_id)
);

-- ---------------------------------------------------------------------
-- TRACKING, MESSAGING, AUDIT
-- ---------------------------------------------------------------------
-- High-volume: partition by month or move to a time-series store past ~50M rows.
create table location_pings (
  id          bigserial primary key,
  org_id      uuid not null references organizations(id) on delete cascade,
  driver_id   uuid references drivers(id) on delete cascade,
  truck_id    uuid references assets(id) on delete cascade,
  load_id     uuid references loads(id) on delete set null,
  lat         double precision not null,
  lng         double precision not null,
  speed_mph   real,
  heading     smallint,
  accuracy_m  real,
  source      miles_source not null default 'gps',
  recorded_at timestamptz not null
);
create index on location_pings (org_id, driver_id, recorded_at desc);

create table messages (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organizations(id) on delete cascade,
  driver_id   uuid not null references drivers(id) on delete cascade,  -- thread = driver
  load_id     uuid references loads(id) on delete set null,
  sender_member_id uuid references members(id) on delete set null,
  body        text not null,
  document_id uuid references documents(id) on delete set null,
  read_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index on messages (org_id, driver_id, created_at desc);

create table audit_log (
  id         bigserial primary key,
  org_id     uuid not null references organizations(id) on delete cascade,
  actor_id   uuid,                              -- member id, or null for system/AI
  entity     text not null,                     -- 'load', 'settlement', …
  entity_id  uuid not null,
  action     text not null,                     -- create | update | void | approve …
  diff       jsonb,
  at         timestamptz not null default now()
);
create index on audit_log (org_id, entity, entity_id);

-- ---------------------------------------------------------------------
-- HELPERS
-- ---------------------------------------------------------------------
-- Gap-free per-org numbering (L-1001, INV-1001, ST-1001). Row lock = no duplicates.
create or replace function next_number(p_org uuid, p_name text, p_prefix text)
returns text language plpgsql as $$
declare v bigint;
begin
  insert into org_counters(org_id, name, value) values (p_org, p_name, 1000)
  on conflict (org_id, name) do nothing;
  update org_counters set value = value + 1
   where org_id = p_org and name = p_name
  returning value into v;
  return p_prefix || v;
end $$;

create or replace function touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
create trigger loads_touch before update on loads
  for each row execute function touch_updated_at();

-- Log every load status change automatically.
create or replace function log_load_status() returns trigger language plpgsql as $$
begin
  if new.status is distinct from old.status then
    insert into load_status_history(org_id, load_id, from_status, to_status)
    values (new.org_id, new.id, old.status, new.status);
  end if;
  return new;
end $$;
create trigger loads_status_log after update of status on loads
  for each row execute function log_load_status();

-- Approved/paid settlements are frozen.
create or replace function freeze_settlement_lines() returns trigger language plpgsql as $$
declare s settlement_status;
begin
  select status into s from settlements
   where id = coalesce(new.settlement_id, old.settlement_id);
  if s in ('approved','paid','void') then
    raise exception 'settlement is %; void and reissue instead of editing', s;
  end if;
  return coalesce(new, old);
end $$;
create trigger settlement_lines_frozen before insert or update or delete on settlement_lines
  for each row execute function freeze_settlement_lines();

create or replace function freeze_settlement_header() returns trigger language plpgsql as $$
begin
  if old.status in ('approved','paid','void') then
    if old.status = 'void'
       or (new.gross_cents, new.reimbursement_cents, new.deduction_cents,
           new.driver_id, new.member_id, new.period_start, new.period_end)
          is distinct from
          (old.gross_cents, old.reimbursement_cents, old.deduction_cents,
           old.driver_id, old.member_id, old.period_start, old.period_end)
       or (old.status = 'paid' and new.status not in ('paid','void'))
       or (old.status = 'approved' and new.status not in ('approved','paid','void')) then
      raise exception 'settlement is %; void and reissue instead of editing', old.status;
    end if;
  end if;
  return new;
end $$;
create trigger settlements_frozen before update on settlements
  for each row execute function freeze_settlement_header();

-- Convenience view: what a load earned vs. what it cost in driver pay.
create view load_profit as
select l.org_id, l.id as load_id, l.load_number,
       l.linehaul_cents + l.fuel_surcharge_cents
         + coalesce((select sum(amount_cents) from load_charges c
                      where c.load_id = l.id and c.party = 'customer'), 0) as revenue_cents,
       coalesce((select sum(sl.amount_cents) from settlement_lines sl
                  join settlements s on s.id = sl.settlement_id
                 where sl.load_id = l.id and sl.direction = 'earning'
                   and s.status <> 'void'), 0) as driver_pay_cents,
       coalesce((select sum(amount_cents) from expenses e where e.load_id = l.id), 0) as expense_cents,
       coalesce(l.loaded_miles, 0) + coalesce(l.empty_miles, 0) as total_miles
from loads l;

-- ---------------------------------------------------------------------
-- BOOKS THAT DO THEMSELVES
-- ---------------------------------------------------------------------
-- One row per dollar moved. Money Home, profit per load and cost per mile
-- all read this, so every screen agrees on the numbers.
--   in  : load revenue (category = relay | broker | direct)
--   out : fuel purchases, expenses, driver pay
-- An expense linked to a fuel purchase is counted once (as fuel).
-- Driver reimbursements are not counted: the expense already is.
create view money_ledger as
select l.org_id,
       coalesce(l.earned_on, (l.created_at at time zone o.timezone)::date) as day,
       'in'::text as direction,
       l.income_source::text as category,
       l.linehaul_cents + l.fuel_surcharge_cents
         + coalesce((select sum(c.amount_cents) from load_charges c
                      where c.load_id = l.id and c.party = 'customer'), 0) as amount_cents,
       l.truck_id, l.id as load_id, 'load'::text as source, l.id as source_id
  from loads l join organizations o on o.id = l.org_id
 where l.status not in ('draft','cancelled')
union all
select e.org_id, e.spent_on, 'out', e.category::text, e.amount_cents,
       e.asset_id, e.load_id, 'expense', e.id
  from expenses e
 where not exists (select 1 from fuel_purchases f where f.expense_id = e.id)
union all
select f.org_id, (f.purchased_at at time zone o.timezone)::date, 'out', 'fuel',
       f.total_cents - f.discount_cents, f.truck_id, f.load_id, 'fuel', f.id
  from fuel_purchases f join organizations o on o.id = f.org_id
union all
select s.org_id, s.period_end, 'out', 'driver_pay',
       s.gross_cents - s.deduction_cents, null::uuid, null::uuid, 'settlement', s.id
  from settlements s
 where s.status <> 'void' and s.gross_cents - s.deduction_cents <> 0;

-- IFTA worksheet: miles and gallons per truck, state and quarter.
-- `gallons` is tractor fuel only; reefer and DEF gallons are kept in their
-- own columns on fuel_purchases and are never taxable here.
create view ifta_quarterly as
with m as (
  select org_id, truck_id, date_trunc('quarter', traveled_on)::date as quarter,
         upper(state) as state, sum(miles) as miles
    from load_state_miles where traveled_on is not null
   group by 1, 2, 3, 4),
g as (
  select f.org_id, f.truck_id,
         date_trunc('quarter', (f.purchased_at at time zone o.timezone))::date as quarter,
         upper(f.state) as state, sum(f.gallons) as gallons
    from fuel_purchases f join organizations o on o.id = f.org_id
   group by 1, 2, 3, 4)
select coalesce(m.org_id, g.org_id) as org_id,
       coalesce(m.truck_id, g.truck_id) as truck_id,
       coalesce(m.quarter, g.quarter) as quarter,
       coalesce(m.state, g.state) as state,
       coalesce(m.miles, 0) as miles,
       coalesce(g.gallons, 0) as gallons
  from m full outer join g
    on g.org_id = m.org_id and g.truck_id = m.truck_id
   and g.quarter = m.quarter and g.state = m.state;
