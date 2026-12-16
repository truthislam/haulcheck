-- =====================================================================
-- Haulcheck Brokerage, Partner Carriers & Owner-Operator Onboarding
-- Loaded after copilot.sql.
-- Adds:
--   1. carriers table (partner carriers & independent owner-operators)
--   2. Brokerage dispatch + carrier pay/margin columns on loads
--   3. Updated load_profit & money_ledger views (backward-compatible)
--   4. Brokerage RPCs: assign_carrier_to_load, release_carrier_from_load,
--      record_carrier_payment, mark_carrier_ratecon_sent, brokerage_summary,
--      onboard_owner_operator
--   5. Updated action_required, report_by (+ 'carrier'), global_search (+ carriers)
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. PARTNER CARRIERS (SUB-CARRIERS & INDEPENDENT OWNER-OPERATORS)
-- ---------------------------------------------------------------------
create table if not exists carriers (
  id                         uuid primary key default gen_random_uuid(),
  org_id                     uuid not null references organizations(id) on delete cascade,
  name                       text not null,
  dba_name                   text,
  carrier_kind               text not null default 'carrier'
                             check (carrier_kind in ('carrier', 'owner_operator')),
  mc_number                  text,
  dot_number                 text,
  scac                       text,
  ein                        text,
  dispatch_name              text,
  dispatch_email             citext,
  dispatch_phone             text,
  billing_email              citext,
  phone                      text,
  address                    jsonb,
  payment_terms_days         int not null default 30 check (payment_terms_days >= 0),
  quickpay_enabled           boolean not null default false,
  quickpay_fee_pct           numeric(7,6)
                             check (quickpay_fee_pct is null or (quickpay_fee_pct >= 0 and quickpay_fee_pct <= 0.25)),
  factoring_company          text,
  factoring_email            citext,
  remit_to                   text,
  w9_on_file                 boolean not null default false,
  packet_signed_on           date,
  auto_liability_expires_on  date,
  cargo_insurance_expires_on date,
  cargo_limit_cents          bigint,
  authority_status           text,
  fmcsa_verified_at          timestamptz,
  fmcsa_data                 jsonb,
  onboarding_status          text not null default 'active'
                             check (onboarding_status in ('invited', 'pending_docs', 'active', 'suspended')),
  equipment_types            equipment_type[] not null default '{}',
  preferred_lanes            text,
  notes                      text,
  created_at                 timestamptz not null default now(),
  archived_at                timestamptz
);
create unique index if not exists carriers_org_mc_uq
  on carriers (org_id, mc_number) where mc_number is not null;
create index if not exists carriers_org_idx
  on carriers (org_id) where archived_at is null;

alter table carriers enable row level security;
drop policy if exists staff_rw on carriers;
create policy staff_rw on carriers for all
  using (has_role(org_id, 'owner', 'admin', 'dispatcher', 'accountant'))
  with check (has_role(org_id, 'owner', 'admin', 'dispatcher', 'accountant'));
drop policy if exists maint_r on carriers;
create policy maint_r on carriers for select
  using (has_role(org_id, 'maintenance'));

-- ---------------------------------------------------------------------
-- 2. BROKERAGE & CARRIER PAY COLUMNS ON LOADS
-- ---------------------------------------------------------------------
alter table loads add column if not exists dispatch_mode text not null default 'fleet'
  check (dispatch_mode in ('fleet', 'brokered'));
alter table loads add column if not exists carrier_id uuid references carriers(id) on delete restrict;
alter table loads add column if not exists carrier_rate_cents bigint not null default 0
  check (carrier_rate_cents >= 0);
alter table loads add column if not exists carrier_fsc_cents bigint not null default 0
  check (carrier_fsc_cents >= 0);
alter table loads add column if not exists carrier_accessorial_cents bigint not null default 0
  check (carrier_accessorial_cents >= 0);
alter table loads add column if not exists carrier_pay_status text not null default 'unpaid'
  check (carrier_pay_status in ('unpaid', 'ready', 'scheduled', 'paid', 'void'));
alter table loads add column if not exists carrier_paid_at timestamptz;
alter table loads add column if not exists carrier_pay_method payment_method;
alter table loads add column if not exists carrier_pay_ref text;
alter table loads add column if not exists carrier_invoice_number text;
alter table loads add column if not exists carrier_ratecon_sent_at timestamptz;

create index if not exists loads_org_carrier_idx
  on loads (org_id, carrier_id) where carrier_id is not null;
create index if not exists loads_org_brokerage_pay_idx
  on loads (org_id, dispatch_mode, carrier_pay_status);

-- ---------------------------------------------------------------------
-- 3. UPDATED VIEWS (load_profit & money_ledger)
--    Existing columns keep identical order/types; brokerage columns appended.
-- ---------------------------------------------------------------------
create or replace view load_profit with (security_invoker = true) as
select l.org_id,
       l.id as load_id,
       l.load_number,
       l.linehaul_cents + l.fuel_surcharge_cents
         + coalesce((select sum(amount_cents) from load_charges c
                      where c.load_id = l.id and c.party = 'customer'), 0) as revenue_cents,
       coalesce((select sum(sl.amount_cents) from settlement_lines sl
                  join settlements s on s.id = sl.settlement_id
                 where sl.load_id = l.id and sl.direction = 'earning'
                   and s.status <> 'void'), 0) as driver_pay_cents,
       coalesce((select sum(amount_cents) from expenses e where e.load_id = l.id), 0) as expense_cents,
       coalesce(l.loaded_miles, 0) + coalesce(l.empty_miles, 0) as total_miles,
       case when l.dispatch_mode = 'brokered'
            then (l.carrier_rate_cents + l.carrier_fsc_cents + l.carrier_accessorial_cents)::bigint
            else 0::bigint end as carrier_pay_cents,
       (l.linehaul_cents + l.fuel_surcharge_cents
         + coalesce((select sum(amount_cents) from load_charges c
                      where c.load_id = l.id and c.party = 'customer'), 0)
         - coalesce((select sum(sl.amount_cents) from settlement_lines sl
                      join settlements s on s.id = sl.settlement_id
                     where sl.load_id = l.id and sl.direction = 'earning'
                       and s.status <> 'void'), 0)
         - coalesce((select sum(amount_cents) from expenses e where e.load_id = l.id), 0)
         - case when l.dispatch_mode = 'brokered'
                then (l.carrier_rate_cents + l.carrier_fsc_cents + l.carrier_accessorial_cents)
                else 0 end) as margin_cents,
       l.dispatch_mode
  from loads l;

create or replace view money_ledger with (security_invoker = true) as
select l.org_id,
       coalesce(l.earned_on, (l.created_at at time zone o.timezone)::date) as day,
       'in'::text as direction,
       l.income_source::text as category,
       l.linehaul_cents + l.fuel_surcharge_cents
         + coalesce((select sum(c.amount_cents) from load_charges c
                      where c.load_id = l.id and c.party = 'customer'), 0) as amount_cents,
       l.truck_id, l.id as load_id, 'load'::text as source, l.id as source_id
  from loads l join organizations o on o.id = l.org_id
 where l.status not in ('draft', 'cancelled')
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
 where s.status <> 'void' and s.gross_cents - s.deduction_cents <> 0
union all
select l.org_id,
       coalesce(l.earned_on, (l.created_at at time zone o.timezone)::date),
       'out'::text,
       'carrier_pay'::text,
       (l.carrier_rate_cents + l.carrier_fsc_cents + l.carrier_accessorial_cents)::bigint,
       null::uuid,
       l.id,
       'carrier_pay'::text,
       l.id
  from loads l join organizations o on o.id = l.org_id
 where l.dispatch_mode = 'brokered'
   and l.status not in ('draft', 'cancelled')
   and (l.carrier_rate_cents + l.carrier_fsc_cents + l.carrier_accessorial_cents) > 0;

-- ---------------------------------------------------------------------
-- 4. EXTEND create_load WITH OPTIONAL BROKERAGE FIELDS
-- ---------------------------------------------------------------------
create or replace function create_load(p_org uuid, p_data jsonb)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_member uuid; v_cust uuid; v_carrier uuid; v_load uuid; s jsonb; c jsonb; i int := 0;
  v_qty numeric; v_unit numeric; v_amt bigint; v_ct uuid;
  v_mode text; v_status load_status;
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  perform _check_stops(p_data->'stops');
  if coalesce((p_data->>'linehaul_cents')::bigint, -1) < 0 then
    raise exception 'linehaul_cents required';
  end if;

  if nullif(p_data->>'customer_id', '') is not null then
    select id into v_cust from customers where id = (p_data->>'customer_id')::uuid and org_id = p_org;
    if v_cust is null then raise exception 'customer not in org'; end if;
  end if;
  v_mode := coalesce(nullif(p_data->>'dispatch_mode', ''), 'fleet');
  if v_mode not in ('fleet', 'brokered') then
    raise exception 'invalid dispatch_mode';
  end if;
  if nullif(p_data->>'carrier_id', '') is not null then
    select id into v_carrier from carriers
     where id = (p_data->>'carrier_id')::uuid and org_id = p_org and archived_at is null;
    if v_carrier is null then raise exception 'carrier not in org'; end if;
    if exists (select 1 from carriers where id = v_carrier
                and (authority_status = 'out_of_service' or onboarding_status = 'suspended')) then
      raise exception 'carrier is suspended or out of service';
    end if;
    v_mode := 'brokered';
  end if;
  if nullif(p_data->>'truck_id', '') is not null and not exists
     (select 1 from assets where id = (p_data->>'truck_id')::uuid and org_id = p_org and kind = 'truck') then
    raise exception 'truck not in org';
  end if;
  if nullif(p_data->>'trailer_id', '') is not null and not exists
     (select 1 from assets where id = (p_data->>'trailer_id')::uuid and org_id = p_org and kind = 'trailer') then
    raise exception 'trailer not in org';
  end if;

  select id into v_member from members
   where org_id = p_org and user_id = auth.uid() and archived_at is null;
  v_status := case when v_carrier is not null then 'assigned'::load_status else 'booked'::load_status end;

  insert into loads (org_id, load_number, customer_id, customer_ref, po_numbers, status,
                     equipment_type, rate_basis, rate_quantity, linehaul_cents, fuel_surcharge_cents,
                     income_source, commodity, weight_lbs, pieces, pallets, temp_min_f, temp_max_f,
                     hazmat, loaded_miles, empty_miles, notes, driver_notes, truck_id, trailer_id,
                     dispatch_mode, carrier_id, carrier_rate_cents, carrier_fsc_cents, carrier_accessorial_cents,
                     source, created_by, dispatcher_id)
  values (p_org, next_number(p_org, 'load', 'L-'), v_cust,
          nullif(p_data->>'customer_ref', ''),
          coalesce(array(select jsonb_array_elements_text(coalesce(p_data->'po_numbers', '[]'))), '{}'),
          v_status,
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
          nullif(p_data->>'truck_id', '')::uuid, nullif(p_data->>'trailer_id', '')::uuid,
          v_mode, v_carrier,
          greatest(0, coalesce((p_data->>'carrier_rate_cents')::bigint, 0)),
          greatest(0, coalesce((p_data->>'carrier_fsc_cents')::bigint, 0)),
          greatest(0, coalesce((p_data->>'carrier_accessorial_cents')::bigint, 0)),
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

-- ---------------------------------------------------------------------
-- 5. BROKERAGE WORKFLOW RPCS
-- ---------------------------------------------------------------------
create or replace function assign_carrier_to_load(
  p_org uuid, p_load uuid, p_carrier uuid,
  p_rate_cents bigint, p_fsc_cents bigint default 0, p_acc_cents bigint default 0)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_load loads;
  v_car carriers;
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into v_load from loads where id = p_load and org_id = p_org for update;
  if v_load.id is null then raise exception 'load not in org'; end if;
  select * into v_car from carriers where id = p_carrier and org_id = p_org and archived_at is null;
  if v_car.id is null then raise exception 'carrier not in org'; end if;
  if v_car.authority_status = 'out_of_service' or v_car.onboarding_status = 'suspended' then
    raise exception 'carrier % is suspended or out of service', v_car.name;
  end if;
  if coalesce(p_rate_cents, -1) < 0 or coalesce(p_fsc_cents, 0) < 0 or coalesce(p_acc_cents, 0) < 0 then
    raise exception 'carrier pay amounts cannot be negative';
  end if;
  if exists (select 1 from load_drivers where load_id = p_load and rejected_at is null) then
    raise exception 'unassign fleet driver before brokering load to a carrier';
  end if;

  update loads set
    dispatch_mode = 'brokered',
    carrier_id = p_carrier,
    carrier_rate_cents = p_rate_cents,
    carrier_fsc_cents = coalesce(p_fsc_cents, 0),
    carrier_accessorial_cents = coalesce(p_acc_cents, 0),
    truck_id = null,
    trailer_id = null,
    status = case when status in ('draft', 'booked') then 'assigned'::load_status else status end,
    carrier_pay_status = case when carrier_pay_status = 'paid' then 'paid'
                              when status in ('delivered', 'completed') then 'ready'
                              else 'unpaid' end,
    updated_at = now()
   where id = p_load;

  insert into audit_log (org_id, actor_id, entity, entity_id, action, diff)
  values (p_org, auth.uid(), 'load', p_load, 'assign_carrier',
          jsonb_build_object('carrier_id', p_carrier, 'carrier_name', v_car.name,
                             'carrier_total_cents', p_rate_cents + coalesce(p_fsc_cents, 0) + coalesce(p_acc_cents, 0)));

  return jsonb_build_object('load_id', p_load, 'carrier_id', p_carrier,
                            'carrier_total_cents', p_rate_cents + coalesce(p_fsc_cents, 0) + coalesce(p_acc_cents, 0));
end $$;

create or replace function release_carrier_from_load(p_org uuid, p_load uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare v_load loads;
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into v_load from loads where id = p_load and org_id = p_org for update;
  if v_load.id is null then raise exception 'load not in org'; end if;
  if v_load.carrier_pay_status = 'paid' then
    raise exception 'cannot remove carrier after carrier payment is recorded';
  end if;

  update loads set
    dispatch_mode = 'fleet',
    carrier_id = null,
    carrier_rate_cents = 0,
    carrier_fsc_cents = 0,
    carrier_accessorial_cents = 0,
    carrier_pay_status = 'unpaid',
    carrier_ratecon_sent_at = null,
    status = case when status = 'assigned' then 'booked'::load_status else status end,
    updated_at = now()
   where id = p_load;
end $$;

create or replace function mark_carrier_ratecon_sent(p_org uuid, p_load uuid)
returns timestamptz
language plpgsql security definer set search_path = public as $$
declare v_at timestamptz := now();
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update loads set carrier_ratecon_sent_at = v_at, updated_at = v_at
   where id = p_load and org_id = p_org and dispatch_mode = 'brokered' and carrier_id is not null;
  if not found then raise exception 'brokered load with carrier not found'; end if;
  return v_at;
end $$;

create or replace function record_carrier_payment(
  p_org uuid, p_load uuid, p_method payment_method default 'ach',
  p_ref text default null, p_invoice_number text default null, p_quickpay boolean default false)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_load loads;
  v_car carriers;
  v_gross bigint;
  v_fee bigint := 0;
  v_net bigint;
begin
  if not has_role(p_org, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into v_load from loads where id = p_load and org_id = p_org for update;
  if v_load.id is null or v_load.dispatch_mode <> 'brokered' or v_load.carrier_id is null then
    raise exception 'brokered load with carrier not found';
  end if;
  if v_load.carrier_pay_status = 'paid' then
    raise exception 'carrier already paid for this load';
  end if;
  select * into v_car from carriers where id = v_load.carrier_id;

  v_gross := v_load.carrier_rate_cents + v_load.carrier_fsc_cents + v_load.carrier_accessorial_cents;
  if p_quickpay and coalesce(v_car.quickpay_fee_pct, 0) > 0 then
    v_fee := round(v_gross * v_car.quickpay_fee_pct)::bigint;
  end if;
  v_net := v_gross - v_fee;

  update loads set
    carrier_pay_status = 'paid',
    carrier_paid_at = now(),
    carrier_pay_method = coalesce(p_method, 'ach'),
    carrier_pay_ref = nullif(trim(p_ref), ''),
    carrier_invoice_number = coalesce(nullif(trim(p_invoice_number), ''), carrier_invoice_number),
    updated_at = now()
   where id = p_load;

  insert into audit_log (org_id, actor_id, entity, entity_id, action, diff)
  values (p_org, auth.uid(), 'load', p_load, 'carrier_payment',
          jsonb_build_object('carrier_id', v_load.carrier_id, 'gross_cents', v_gross,
                             'quickpay_fee_cents', v_fee, 'net_cents', v_net, 'method', p_method));

  return jsonb_build_object('load_id', p_load, 'gross_cents', v_gross, 'fee_cents', v_fee, 'net_cents', v_net);
end $$;

create or replace function brokerage_summary(p_org uuid, p_from date, p_to date)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_totals jsonb;
  v_top_carriers jsonb;
  v_unpaid jsonb;
begin
  if not has_role(p_org, 'owner', 'admin', 'accountant', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  with base as (
    select l.id, l.load_number, l.status, l.dispatch_mode, l.carrier_id, l.carrier_pay_status,
           lp.revenue_cents::bigint as rev,
           lp.carrier_pay_cents::bigint as car_pay,
           (lp.revenue_cents - lp.carrier_pay_cents)::bigint as spread
      from loads l
      join organizations o on o.id = l.org_id
      join load_profit lp on lp.load_id = l.id
     where l.org_id = p_org
       and l.status not in ('draft', 'cancelled')
       and coalesce(l.earned_on, (l.created_at at time zone o.timezone)::date) between p_from and p_to
  )
  select jsonb_build_object(
    'total_loads', count(*)::int,
    'brokered_loads', count(*) filter (where dispatch_mode = 'brokered')::int,
    'fleet_loads', count(*) filter (where dispatch_mode = 'fleet')::int,
    'brokered_revenue_cents', coalesce(sum(rev) filter (where dispatch_mode = 'brokered'), 0)::bigint,
    'carrier_pay_cents', coalesce(sum(car_pay) filter (where dispatch_mode = 'brokered'), 0)::bigint,
    'margin_cents', coalesce(sum(spread) filter (where dispatch_mode = 'brokered'), 0)::bigint,
    'margin_pct', case
      when coalesce(sum(rev) filter (where dispatch_mode = 'brokered'), 0) > 0
      then round((sum(spread) filter (where dispatch_mode = 'brokered'))::numeric
                 / (sum(rev) filter (where dispatch_mode = 'brokered'))::numeric, 4)
      else null end
  ) into v_totals from base;

  select coalesce(jsonb_agg(jsonb_build_object(
    'carrier_id', c.id, 'name', c.name, 'mc_number', c.mc_number,
    'loads', x.cnt, 'carrier_pay_cents', x.pay, 'revenue_cents', x.rev, 'margin_cents', x.rev - x.pay
  ) order by x.rev - x.pay desc), '[]'::jsonb) into v_top_carriers
  from (
    select l.carrier_id, count(*)::int cnt,
           sum(lp.carrier_pay_cents)::bigint pay,
           sum(lp.revenue_cents)::bigint rev
      from loads l
      join organizations o on o.id = l.org_id
      join load_profit lp on lp.load_id = l.id
     where l.org_id = p_org and l.dispatch_mode = 'brokered' and l.carrier_id is not null
       and l.status not in ('draft', 'cancelled')
       and coalesce(l.earned_on, (l.created_at at time zone o.timezone)::date) between p_from and p_to
     group by l.carrier_id
     limit 10
  ) x join carriers c on c.id = x.carrier_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'load_id', l.id, 'load_number', l.load_number, 'status', l.status,
    'carrier_id', c.id, 'carrier_name', c.name, 'quickpay_enabled', c.quickpay_enabled,
    'quickpay_fee_pct', c.quickpay_fee_pct, 'carrier_pay_status', l.carrier_pay_status,
    'carrier_total_cents', (l.carrier_rate_cents + l.carrier_fsc_cents + l.carrier_accessorial_cents)::bigint,
    'customer_total_cents', lp.revenue_cents::bigint
  ) order by l.created_at desc), '[]'::jsonb) into v_unpaid
  from loads l
  join carriers c on c.id = l.carrier_id
  join load_profit lp on lp.load_id = l.id
  where l.org_id = p_org and l.dispatch_mode = 'brokered'
    and l.status in ('delivered', 'completed', 'tonu')
    and l.carrier_pay_status in ('unpaid', 'ready', 'scheduled');

  return v_totals || jsonb_build_object('top_carriers', v_top_carriers, 'unpaid_carrier_loads', v_unpaid);
end $$;

-- ---------------------------------------------------------------------
-- 6. OWNER-OPERATOR ONE-SCREEN SIGN-ON / ONBOARDING
-- ---------------------------------------------------------------------
create or replace function onboard_owner_operator(p_org uuid, p_data jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_first text := trim(coalesce(p_data->>'first_name', ''));
  v_last text := trim(coalesce(p_data->>'last_name', ''));
  v_emp employment_type := coalesce(nullif(p_data->>'employment_type', '')::employment_type, 'owner_operator');
  v_email text := nullif(trim(p_data->>'email'), '');
  v_split numeric := coalesce((p_data->>'split_pct')::numeric, 0.88);
  v_basis pay_rule_basis := coalesce(nullif(p_data->>'pct_basis', '')::pay_rule_basis, 'gross');
  v_pp uuid := nullif(p_data->>'pay_profile_id', '')::uuid;
  v_drv uuid;
  v_truck uuid;
  v_trk jsonb := p_data->'truck';
  v_unit text := trim(coalesce(v_trk->>'unit_number', ''));
  v_inv jsonb := null;
  v_create_invite boolean := coalesce((p_data->>'create_invite')::boolean, false);
  v_seed boolean := coalesce((p_data->>'seed_deductions')::boolean, true);
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_create_invite and not has_role(p_org, 'owner', 'admin') then
    raise exception 'only owner or admin can create login invites' using errcode = '42501';
  end if;
  if v_first = '' or v_last = '' then
    raise exception 'first and last name are required';
  end if;
  if v_split <= 0 or v_split > 1 then
    raise exception 'split_pct must be between 0 and 1';
  end if;

  if v_pp is not null then
    if not exists (select 1 from pay_profiles where id = v_pp and org_id = p_org and archived_at is null) then
      raise exception 'pay profile not in org';
    end if;
  else
    select pp.id into v_pp
      from pay_profiles pp
      join pay_rules pr on pr.pay_profile_id = pp.id
     where pp.org_id = p_org and pp.archived_at is null and pp.applies_to = 'owner'
       and pr.kind = 'revenue_pct' and abs(pr.pct - v_split) < 0.0001
     limit 1;
    if v_pp is null then
      insert into pay_profiles (org_id, name, applies_to)
      values (p_org, 'Owner-operator ' || round(v_split * 100)::int || '%', 'owner')
      returning id into v_pp;
      insert into pay_rules (org_id, pay_profile_id, kind, pct, pct_basis, effective_from)
      values (p_org, v_pp, 'revenue_pct', v_split, v_basis, current_date);
    end if;
  end if;

  insert into drivers (
    org_id, first_name, last_name, email, phone, employment_type,
    cdl_number, cdl_state, cdl_class, cdl_expires_on, medical_expires_on,
    pay_profile_id, preferred_language, hire_date, notes
  ) values (
    p_org, v_first, v_last, v_email::citext, nullif(trim(p_data->>'phone'), ''), v_emp,
    nullif(upper(trim(p_data->>'cdl_number')), ''),
    nullif(upper(trim(p_data->>'cdl_state')), ''),
    coalesce(nullif(upper(trim(p_data->>'cdl_class')), ''), 'A'),
    nullif(p_data->>'cdl_expires_on', '')::date,
    nullif(p_data->>'medical_expires_on', '')::date,
    v_pp,
    coalesce(nullif(p_data->>'preferred_language', ''), 'en'),
    coalesce(nullif(p_data->>'hire_date', '')::date, current_date),
    nullif(trim(p_data->>'notes'), '')
  ) returning id into v_drv;

  if v_unit <> '' then
    insert into assets (
      org_id, kind, unit_number, make, model, year, vin, plate, plate_state,
      insurance_policy, insurance_expires_on, registration_expires_on,
      owner_driver_id, owner_pay_profile_id
    ) values (
      p_org, 'truck', v_unit,
      nullif(trim(v_trk->>'make'), ''),
      nullif(trim(v_trk->>'model'), ''),
      nullif(v_trk->>'year', '')::int,
      nullif(upper(trim(v_trk->>'vin')), ''),
      nullif(upper(trim(v_trk->>'plate')), ''),
      nullif(upper(trim(v_trk->>'plate_state')), ''),
      nullif(trim(v_trk->>'insurance_policy'), ''),
      nullif(v_trk->>'insurance_expires_on', '')::date,
      nullif(v_trk->>'registration_expires_on', '')::date,
      v_drv, v_pp
    ) returning id into v_truck;

    insert into asset_assignments (org_id, truck_id, driver_id, role, starts_on)
    values (p_org, v_truck, v_drv, 'primary', current_date);
  end if;

  if v_seed and has_role(p_org, 'owner', 'admin', 'accountant') then
    perform seed_starter_deductions(
      p_org, v_drv,
      case when v_emp = 'company_driver' then 'company_driver_standard' else 'owner_op_standard' end
    );
  end if;

  if v_create_invite then
    v_inv := create_invite(p_org, v_email, 'driver', v_drv);
  end if;

  return jsonb_build_object(
    'driver_id', v_drv,
    'truck_id', v_truck,
    'pay_profile_id', v_pp,
    'invite', v_inv
  );
end $$;

-- ---------------------------------------------------------------------
-- 7. UPDATED REPORTING, ACTION REQUIRED & GLOBAL SEARCH
-- ---------------------------------------------------------------------
create or replace function report_by(p_org uuid, p_dim text, p_from date, p_to date)
returns table (key_id uuid, label text, loads numeric, miles numeric, revenue_cents bigint,
               driver_pay_cents bigint, expense_cents bigint, profit_cents bigint, rate_per_mile numeric)
language plpgsql stable security definer set search_path = public as $$
begin
  if not has_role(p_org, 'owner', 'admin', 'accountant', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_dim not in ('driver', 'truck', 'trailer', 'customer', 'dispatcher', 'lane', 'carrier') then
    raise exception 'unknown report: %', p_dim using errcode = '22023';
  end if;
  return query
  with base as (
    select l.id, l.truck_id, l.trailer_id, l.customer_id, l.dispatcher_id, l.carrier_id,
           p.revenue_cents::numeric as rev,
           (p.driver_pay_cents + p.carrier_pay_cents)::numeric as pay,
           p.expense_cents::numeric as exp,
           p.total_miles::numeric as mi
      from loads l
      join organizations o on o.id = l.org_id
      join load_profit p on p.load_id = l.id
     where l.org_id = p_org and l.status not in ('draft', 'cancelled')
       and coalesce(l.earned_on, (l.created_at at time zone o.timezone)::date) between p_from and p_to
  ), share as (
    select b.id, b.truck_id as k, null::text as lbl, 1::numeric as s from base b where p_dim = 'truck'
    union all
    select b.id, b.trailer_id, null, 1 from base b where p_dim = 'trailer'
    union all
    select b.id, b.customer_id, null, 1 from base b where p_dim = 'customer'
    union all
    select b.id, b.dispatcher_id, null, 1 from base b where p_dim = 'dispatcher'
    union all
    select b.id, b.carrier_id, null, 1 from base b where p_dim = 'carrier' and b.carrier_id is not null
    union all
    select b.id, ld.driver_id, null,
           case when bool_and(ld.leg_miles > 0) over w then ld.leg_miles::numeric / sum(ld.leg_miles) over w
                else 1::numeric / count(*) over w end
      from base b join load_drivers ld on ld.load_id = b.id
     where p_dim = 'driver' and ld.rejected_at is null
    window w as (partition by b.id)
    union all
    select b.id, null, coalesce(f.lane, 'No stops'), 1
      from base b
      left join lateral (
        select concat_ws(', ', fs.address->>'city', fs.address->>'state') || ' → ' ||
               concat_ws(', ', ls.address->>'city', ls.address->>'state') as lane
          from (select address from load_stops where load_id = b.id order by seq limit 1) fs,
               (select address from load_stops where load_id = b.id order by seq desc limit 1) ls
      ) f on true
     where p_dim = 'lane'
  ), agg as (
    select sh.k, sh.lbl, sum(sh.s) as n, sum(b.mi * sh.s) as mi,
           round(sum(b.rev * sh.s))::bigint as rev, round(sum(b.pay * sh.s))::bigint as pay,
           round(sum(b.exp * sh.s))::bigint as exp
      from share sh join base b on b.id = sh.id
     group by sh.k, sh.lbl
  )
  select a.k,
         coalesce(a.lbl,
           case p_dim
             when 'driver' then (select d.first_name || ' ' || d.last_name from drivers d where d.id = a.k)
             when 'truck' then (select 'Truck ' || x.unit_number from assets x where x.id = a.k)
             when 'trailer' then (select 'Trailer ' || x.unit_number from assets x where x.id = a.k)
             when 'customer' then (select c.name from customers c where c.id = a.k)
             when 'carrier' then (select c.name from carriers c where c.id = a.k)
             when 'dispatcher' then (select nullif(trim(coalesce(m.first_name, '') || ' ' || coalesce(m.last_name, '')), '')
                                       from members m where m.id = a.k)
           end,
           case p_dim when 'driver' then 'No driver' when 'truck' then 'No truck' when 'trailer' then 'No trailer'
                      when 'customer' then 'No customer' when 'carrier' then 'No carrier' else 'No dispatcher' end),
         round(a.n, 2), round(a.mi, 1), a.rev, a.pay, a.exp, a.rev - a.pay - a.exp,
         case when a.mi > 0 then round(a.rev / a.mi, 2) end
    from agg a
   order by a.rev - a.pay - a.exp desc;
end $$;

create or replace function action_required(p_org uuid, p_today date default null)
returns table (kind text, severity text, label text, detail text, ref_id uuid, route text, due_on date)
language plpgsql stable security definer set search_path = public as $$
declare
  v_today date;
  v_now timestamptz := now();
begin
  if not has_role(p_org, 'owner', 'admin', 'accountant', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  v_today := coalesce(p_today, _org_today(p_org));
  if p_today is not null then
    v_now := (p_today::timestamp + time '12:00') at time zone (select timezone from organizations where id = p_org);
  end if;

  return query
  select * from (
    select 'late_stop'::text, 'high'::text,
           'Load ' || l.load_number || ': late to ' || s.type::text,
           coalesce(s.name, concat_ws(', ', s.address->>'city', s.address->>'state')) ||
             ' · appointment ' || to_char(coalesce(s.appt_end, s.appt_start) at time zone o.timezone, 'Mon DD HH24:MI'),
           l.id, '#/load?id=' || l.id, (coalesce(s.appt_end, s.appt_start) at time zone o.timezone)::date
      from load_stops s
      join loads l on l.id = s.load_id
      join organizations o on o.id = l.org_id
     where s.org_id = p_org and s.arrived_at is null and s.type in ('pickup', 'delivery', 'relay')
       and coalesce(s.appt_end, s.appt_start) < v_now
       and l.status not in ('draft', 'delivered', 'completed', 'cancelled', 'tonu')
    union all
    select 'no_driver', 'high', 'Load ' || l.load_number || ': no driver',
           'Booked with no driver or partner carrier assigned', l.id, '#/dispatch',
           (select (min(s.appt_start) at time zone o.timezone)::date from load_stops s where s.load_id = l.id)
      from loads l join organizations o on o.id = l.org_id
     where l.org_id = p_org and l.status in ('booked', 'assigned')
       and l.carrier_id is null
       and not exists (select 1 from load_drivers ld where ld.load_id = l.id and ld.rejected_at is null)
    union all
    select 'carrier_pay', 'medium', 'Load ' || l.load_number || ': carrier pay due',
           coalesce(c.name, 'Partner carrier') || ' owed $' ||
             to_char((l.carrier_rate_cents + l.carrier_fsc_cents + l.carrier_accessorial_cents) / 100.0, 'FM999,999,990.00'),
           l.id, '#/brokerage', l.earned_on
      from loads l left join carriers c on c.id = l.carrier_id
     where l.org_id = p_org and l.dispatch_mode = 'brokered'
       and l.status in ('delivered', 'completed', 'tonu')
       and l.carrier_pay_status in ('unpaid', 'ready', 'scheduled')
       and (l.carrier_rate_cents + l.carrier_fsc_cents + l.carrier_accessorial_cents) > 0
    union all
    select 'carrier_compliance', case when least(c.auto_liability_expires_on, c.cargo_insurance_expires_on) < v_today then 'high' else 'medium' end,
           c.name || ': carrier COI expiring',
           'Insurance expires ' || to_char(least(coalesce(c.auto_liability_expires_on, date '9999-12-31'), coalesce(c.cargo_insurance_expires_on, date '9999-12-31')), 'Mon DD'),
           c.id, '#/rec?kind=carrier&id=' || c.id,
           least(coalesce(c.auto_liability_expires_on, date '9999-12-31'), coalesce(c.cargo_insurance_expires_on, date '9999-12-31'))
      from carriers c
     where c.org_id = p_org and c.archived_at is null
       and least(coalesce(c.auto_liability_expires_on, date '9999-12-31'), coalesce(c.cargo_insurance_expires_on, date '9999-12-31')) <= v_today + 30
    union all
    select 'missing_docs', 'medium', 'Load ' || l.load_number || ': paperwork missing',
           'Missing ' || array_to_string(array(
             select replace(t::text, '_', ' ') from unnest(l.required_docs) t
              where not exists (select 1 from documents d where d.load_id = l.id and d.type = t)), ', '),
           l.id, '#/load?id=' || l.id, null::date
      from loads l
     where l.org_id = p_org and l.status in ('delivered', 'completed')
       and exists (select 1 from unnest(l.required_docs) t
                    where not exists (select 1 from documents d where d.load_id = l.id and d.type = t))
    union all
    select 'overdue_invoice', 'high', 'Invoice ' || i.number || ' is overdue',
           coalesce(c.name, 'Customer') || ' owes $' || to_char((i.total_cents - i.paid_cents) / 100.0, 'FM999,999,990.00') ||
             ' · ' || (v_today - i.due_on) || ' days late',
           i.id, '#/invoice?id=' || i.id, i.due_on
      from invoices i left join customers c on c.id = i.customer_id
     where i.org_id = p_org and i.due_on < v_today and i.total_cents - i.paid_cents > 0
       and i.status not in ('paid', 'void', 'draft')
    union all
    select 'compliance', case when cd.status = 'due_soon' then 'medium' else 'high' end,
           cd.subject_label || ': ' || cd.item,
           case cd.status when 'overdue' then 'Expired ' || abs(cd.days_left) || ' days ago'
                          when 'missing' then 'Not on file'
                          else 'Expires in ' || cd.days_left || ' days' end,
           coalesce(cd.item_id, cd.subject_id), '#/compliance', cd.due_on
      from compliance_due(p_org, 30, v_today) cd
     where cd.status in ('overdue', 'missing', 'due_soon')
    union all
    select 'maintenance', case when md.status = 'overdue' then 'high' else 'medium' end,
           md.unit || ': ' || md.name,
           case when md.status = 'overdue' then 'Overdue' else 'Due soon' end ||
             coalesce(' · ' || md.days_left || ' days', '') || coalesce(' · ' || md.miles_left || ' mi', ''),
           md.schedule_id, '#/compliance', null::date
      from maintenance_due(p_org, null, v_today) md
     where md.status in ('overdue', 'due_soon')
  ) x(kind, severity, label, detail, ref_id, route, due_on)
  order by case x.severity when 'high' then 0 else 1 end, x.due_on nulls last, x.label;
end $$;

create or replace function global_search(p_org uuid, p_q text, p_limit int default 5)
returns jsonb language plpgsql stable security invoker set search_path = public as $$
declare
  q     text := btrim(coalesce(p_q, ''));
  pat   text;
  pre   text;
  dig   text := regexp_replace(coalesce(p_q, ''), '\D', '', 'g');
  n     int  := least(greatest(coalesce(p_limit, 5), 1), 20);
  money boolean;
  out   jsonb := '[]'::jsonb;
begin
  if app_role(p_org) is null or app_role(p_org) = 'driver' then
    raise exception 'not allowed';
  end if;
  if length(q) < 2 then return out; end if;
  q   := left(q, 80);
  pat := '%' || replace(replace(replace(q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  pre := substr(pat, 2);
  money := has_role(p_org, 'owner', 'admin', 'accountant');

  out := out || coalesce((select jsonb_agg(x) from (
    select jsonb_build_object('kind', 'load', 'id', l.id, 'title', l.load_number,
             'sub', concat_ws(' · ', c.name, nullif(l.customer_ref, ''),
                    (select concat_ws(' → ', min(s.address->>'city') filter (where s.seq = f.lo),
                                              min(s.address->>'city') filter (where s.seq = f.hi))
                       from load_stops s,
                            (select min(seq) lo, max(seq) hi from load_stops where load_id = l.id) f
                      where s.load_id = l.id),
                    replace(l.status::text, '_', ' '))) x
      from loads l left join customers c on c.id = l.customer_id
     where l.org_id = p_org
       and (l.load_number ilike pat or l.customer_ref ilike pat or c.name ilike pat
            or exists (select 1 from unnest(l.po_numbers) po where po ilike pat)
            or exists (select 1 from load_stops s where s.load_id = l.id
                        and (s.name ilike pat or s.address->>'city' ilike pat or s.ref_number ilike pat)))
     order by (l.load_number ilike pre or l.customer_ref ilike pre) desc, l.created_at desc
     limit n) t), '[]'::jsonb);

  out := out || coalesce((select jsonb_agg(x) from (
    select jsonb_build_object('kind', 'carrier', 'id', c.id, 'title', c.name,
             'sub', concat_ws(' · ', 'MC ' || nullif(c.mc_number, ''), nullif(c.phone, ''),
                    case when c.archived_at is not null then 'archived' else c.onboarding_status end)) x
      from carriers c
     where c.org_id = p_org
       and (c.name ilike pat or c.dba_name ilike pat or c.mc_number ilike pat or c.dot_number ilike pat)
     order by (c.archived_at is null) desc, (c.name ilike pre) desc, c.name
     limit n) t), '[]'::jsonb);

  out := out || coalesce((select jsonb_agg(x) from (
    select jsonb_build_object('kind', 'driver', 'id', d.id, 'title', d.first_name || ' ' || d.last_name,
             'sub', concat_ws(' · ', nullif(d.phone, ''), d.email::text,
                    case when d.archived_at is not null then 'archived' end)) x
      from drivers d
     where d.org_id = p_org
       and ((d.first_name || ' ' || d.last_name) ilike pat or d.email::text ilike pat
            or d.driver_code ilike pat or d.cdl_number ilike pat
            or (length(dig) >= 3 and regexp_replace(coalesce(d.phone, ''), '\D', '', 'g') like '%' || dig || '%'))
     order by (d.archived_at is null) desc, (d.first_name ilike pre or d.last_name ilike pre) desc, d.first_name
     limit n) t), '[]'::jsonb);

  out := out || coalesce((select jsonb_agg(x) from (
    select jsonb_build_object('kind', a.kind::text, 'id', a.id,
             'title', initcap(a.kind::text) || ' ' || a.unit_number,
             'sub', concat_ws(' · ', nullif(concat_ws(' ', a.year::text, a.make, a.model), ''), a.plate,
                    case when a.status::text <> 'active' then replace(a.status::text, '_', ' ') end,
                    case when a.archived_at is not null then 'archived' end)) x
      from assets a
     where a.org_id = p_org
       and (a.unit_number ilike pat or a.vin ilike pat or a.plate ilike pat
            or concat_ws(' ', a.make, a.model) ilike pat)
     order by (a.archived_at is null) desc, (a.unit_number ilike pre) desc, a.unit_number
     limit n) t), '[]'::jsonb);

  out := out || coalesce((select jsonb_agg(x) from (
    select jsonb_build_object('kind', 'customer', 'id', c.id, 'title', c.name,
             'sub', concat_ws(' · ', 'MC ' || nullif(c.mc_number, ''), nullif(c.phone, ''),
                    case when c.archived_at is not null then 'archived' end)) x
      from customers c
     where c.org_id = p_org
       and (c.name ilike pat or c.mc_number ilike pat or c.dot_number ilike pat or c.billing_email::text ilike pat)
     order by (c.archived_at is null) desc, (c.name ilike pre) desc, c.name
     limit n) t), '[]'::jsonb);

  out := out || coalesce((select jsonb_agg(x) from (
    select jsonb_build_object('kind', 'location', 'id', lo.id, 'title', lo.name,
             'sub', concat_ws(', ', lo.address->>'city', lo.address->>'state')) x
      from locations lo
     where lo.org_id = p_org
       and (lo.name ilike pat or lo.address->>'city' ilike pat or lo.address->>'line1' ilike pat)
     order by (lo.name ilike pre) desc, lo.name
     limit n) t), '[]'::jsonb);

  if money then
    out := out || coalesce((select jsonb_agg(x) from (
      select jsonb_build_object('kind', 'invoice', 'id', i.id, 'title', 'Invoice ' || i.number,
               'sub', concat_ws(' · ', c.name, i.status::text, i.total_cents)) x
        from invoices i join customers c on c.id = i.customer_id
       where i.org_id = p_org and (i.number ilike pat or c.name ilike pat)
       order by (i.number ilike pre) desc, i.created_at desc
       limit n) t), '[]'::jsonb);

    out := out || coalesce((select jsonb_agg(x) from (
      select jsonb_build_object('kind', 'settlement', 'id', s.id, 'title', 'Pay ' || s.number,
               'sub', concat_ws(' · ', d.first_name || ' ' || d.last_name,
                      to_char(s.period_start, 'Mon DD') || '–' || to_char(s.period_end, 'Mon DD'),
                      s.status::text)) x
        from settlements s left join drivers d on d.id = s.driver_id
       where s.org_id = p_org
         and (s.number ilike pat or (d.first_name || ' ' || d.last_name) ilike pat)
       order by (s.number ilike pre) desc, s.period_end desc
       limit n) t), '[]'::jsonb);
  end if;

  return out;
end $$;

-- ---------------------------------------------------------------------
-- 8. UPDATED COPILOT SNAPSHOT (INCLUDES CARRIER-BROKERED LOADS)
-- ---------------------------------------------------------------------
create or replace function copilot_org_snapshot(
  p_org uuid, p_route text default null, p_entity_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_role text;
  v_can_money boolean;
  v_org jsonb;
  v_counts jsonb;
  v_action jsonb;
  v_overdue jsonb := '[]'::jsonb;
  v_ready_bill jsonb := '[]'::jsonb;
  v_expiring jsonb;
  v_active_loads jsonb;
  v_focus jsonb := null;
  v_cpm numeric := null;
begin
  select role::text into v_role from members
   where org_id = p_org and user_id = auth.uid() and archived_at is null;
  if v_role is null or v_role = 'driver' then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  v_can_money := v_role in ('owner','admin','accountant');

  select jsonb_build_object(
    'id', o.id, 'name', o.name, 'legal_name', o.legal_name,
    'mc_number', o.mc_number, 'dot_number', o.dot_number,
    'trucks', (select count(*)::int from assets where org_id = p_org and kind = 'truck' and archived_at is null),
    'drivers', (select count(*)::int from drivers where org_id = p_org and archived_at is null),
    'carriers', (select count(*)::int from carriers where org_id = p_org and archived_at is null),
    'loads_total', (select count(*)::int from loads where org_id = p_org),
    'inbox_pending', (select count(*)::int from document_extractions where org_id = p_org and status in ('needs_review','failed'))
  ) into v_org from organizations o where o.id = p_org;

  select coalesce(jsonb_agg(jsonb_build_object(
    'kind', kind, 'severity', severity, 'label', label, 'detail', detail, 'route', route, 'due_on', due_on
  )), '[]') into v_action
  from (select * from action_required(p_org, current_date) limit 12) a;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', l.id, 'load_number', l.load_number, 'status', l.status,
    'customer', c.name, 'loaded_miles', l.loaded_miles,
    'first_pickup', (select min(appt_start) from load_stops where load_id = l.id and type = 'pickup'),
    'next_stop', (select s.name || ' (' || coalesce(s.address->>'city','') || ', ' || coalesce(s.address->>'state','') || ')'
                    from load_stops s where s.load_id = l.id and s.departed_at is null order by s.seq limit 1),
    'drivers', case when l.carrier_id is not null
                    then jsonb_build_array('Carrier: ' || coalesce((select car.name from carriers car where car.id = l.carrier_id), 'Partner'))
                    else (select coalesce(jsonb_agg(trim(d.first_name || ' ' || coalesce(d.last_name,''))), '[]')
                            from load_drivers ld join drivers d on d.id = ld.driver_id
                           where ld.load_id = l.id and ld.rejected_at is null) end
  ) order by l.created_at desc), '[]') into v_active_loads
  from loads l
  left join customers c on c.id = l.customer_id
  where l.org_id = p_org and l.status in ('booked','assigned','accepted','en_route_pickup','at_pickup','in_transit','at_delivery');

  select coalesce(jsonb_agg(jsonb_build_object(
    'subject', c.subject_label, 'item', c.item, 'due_on', c.due_on, 'days_left', c.days_left, 'status', c.status
  )), '[]') into v_expiring
  from (select * from compliance_due(p_org, 30, current_date) where status <> 'ok' limit 10) c;

  if v_can_money then
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', r.invoice_id, 'number', r.number, 'customer', r.customer_name,
      'due_on', r.due_on, 'days_overdue', r.days_overdue, 'balance_cents', r.balance_cents,
      'emails', r.emails
    )), '[]') into v_overdue
    from (select * from invoice_reminder_candidates(p_org) limit 10) r;

    select coalesce(jsonb_agg(jsonb_build_object(
      'id', l.id, 'load_number', l.load_number, 'customer', c.name,
      'total_cents', l.linehaul_cents + l.fuel_surcharge_cents
    )), '[]') into v_ready_bill
    from loads l left join customers c on c.id = l.customer_id
    where l.org_id = p_org and l.status in ('delivered','completed','tonu')
      and l.billing_status in ('not_ready','ready') limit 10;

    select case when sum(mi) > 0 then round((sum(cost) / 100.0) / sum(mi), 2) else null end into v_cpm
    from (
      select coalesce(sum(loaded_miles + coalesce(empty_miles,0)), 0) mi, 0::bigint cost
        from loads where org_id = p_org and status <> 'cancelled' and created_at > now() - interval '60 days'
      union all
      select 0, coalesce(sum(amount_cents), 0)::bigint
        from money_ledger where org_id = p_org and direction = 'out' and day > current_date - 60
    ) x;
  end if;

  if p_entity_id is not null then
    select coalesce(
      (select jsonb_build_object(
        'entity', 'load', 'id', l.id, 'load_number', l.load_number, 'status', l.status,
        'billing_status', l.billing_status, 'dispatch_mode', l.dispatch_mode,
        'customer_id', l.customer_id, 'customer_name', c.name, 'customer_ref', l.customer_ref,
        'carrier_id', l.carrier_id,
        'loaded_miles', l.loaded_miles, 'empty_miles', l.empty_miles,
        'equipment_type', l.equipment_type,
        'linehaul_cents', case when v_can_money then l.linehaul_cents else null end,
        'fuel_surcharge_cents', case when v_can_money then l.fuel_surcharge_cents else null end,
        'carrier_rate_cents', case when v_can_money then l.carrier_rate_cents else null end,
        'stops', (select coalesce(jsonb_agg(jsonb_build_object(
          'id', s.id, 'seq', s.seq, 'type', s.type, 'name', s.name, 'address', s.address,
          'appt_start', s.appt_start, 'appt_end', s.appt_end,
          'arrived_at', s.arrived_at, 'departed_at', s.departed_at
        ) order by s.seq), '[]') from load_stops s where s.load_id = l.id)
      ) from loads l left join customers c on c.id = l.customer_id where l.id = p_entity_id and l.org_id = p_org),
      case when v_can_money then
        (select jsonb_build_object(
          'entity', 'invoice', 'id', i.id, 'number', i.number, 'status', i.status,
          'customer_id', i.customer_id, 'customer_name', c.name,
          'billing_email', c.billing_email, 'due_on', i.due_on,
          'total_cents', i.total_cents, 'paid_cents', i.paid_cents
        ) from invoices i join customers c on c.id = i.customer_id where i.id = p_entity_id and i.org_id = p_org)
      else null end
    ) into v_focus;
  end if;

  v_counts := jsonb_build_object(
    'action_required', jsonb_array_length(v_action),
    'active_loads', jsonb_array_length(v_active_loads),
    'overdue_invoices', jsonb_array_length(v_overdue),
    'ready_to_invoice', jsonb_array_length(v_ready_bill),
    'expiring_items', jsonb_array_length(v_expiring)
  );

  return jsonb_build_object(
    'role', v_role,
    'route', p_route,
    'org', v_org,
    'counts', v_counts,
    'trailing_cpm_usd', v_cpm,
    'action_required', v_action,
    'active_loads', v_active_loads,
    'overdue_invoices', v_overdue,
    'ready_to_invoice', v_ready_bill,
    'expiring_items', v_expiring,
    'focus', v_focus
  );
end $$;

-- ---------------------------------------------------------------------
-- 9. GRANTS & HARDENING
-- ---------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'assign_carrier_to_load(uuid,uuid,uuid,bigint,bigint,bigint)',
    'release_carrier_from_load(uuid,uuid)',
    'mark_carrier_ratecon_sent(uuid,uuid)',
    'record_carrier_payment(uuid,uuid,payment_method,text,text,boolean)',
    'brokerage_summary(uuid,date,date)',
    'onboard_owner_operator(uuid,jsonb)'
  ] loop
    execute 'revoke execute on function ' || f || ' from public';
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute 'revoke execute on function ' || f || ' from anon';
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute 'grant execute on function ' || f || ' to authenticated';
    end if;
  end loop;
end $$;
