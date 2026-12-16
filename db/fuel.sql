-- Haulcheck module 6: expenses, fuel, IFTA quarter, per diem.
-- Loads after settlements.sql. Adds 3 tables (33 -> 36) and the RPCs the Expenses and Fuel pages use.
-- Reuses: expenses, fuel_purchases, load_state_miles, ifta_quarterly, import_fuel_rows, money_summary.
-- Settings live in organizations.settings:
--   settings.fuel.default_discount_cpg   cents per gallon taken off when a fuel buy has no discount typed in
--   settings.per_diem.rate_cents         per diem per full day (default 8000 = $80)

-- ---------------------------------------------------------------------
-- TABLES
-- ---------------------------------------------------------------------

-- IFTA tax rates per quarter, published by IFTA Inc. Global (same for every carrier), so no org_id.
-- Loaded by the service role with load_ifta_rates(); nobody seeds them by hand.
create table if not exists ifta_rates (
  quarter                 date not null check (quarter = date_trunc('quarter', quarter)::date),
  jurisdiction            char(2) not null,
  rate_cents_per_gal      numeric(9,4) not null check (rate_cents_per_gal >= 0),
  surcharge_cents_per_gal numeric(9,4) not null default 0 check (surcharge_cents_per_gal >= 0),
  primary key (quarter, jurisdiction)
);

-- Odometer at a point in time. Start and end of quarter readings check the miles on file.
create table if not exists odometer_readings (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organizations(id) on delete cascade,
  asset_id    uuid not null references assets(id) on delete cascade,
  driver_id   uuid references drivers(id) on delete set null,
  read_on     date not null,
  miles       int not null check (miles >= 0),
  source      text not null default 'manual',          -- manual | eld | photo
  note        text,
  created_by  uuid references members(id) on delete set null,
  created_at  timestamptz not null default now()
);
create index if not exists odometer_readings_asset on odometer_readings (org_id, asset_id, read_on);

-- Bills that come every week/month/quarter/year: truck payment, insurance, ELD, phone.
create table if not exists recurring_expenses (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references organizations(id) on delete cascade,
  category      deduction_kind not null default 'other',
  description   text,
  vendor        text,
  amount_cents  bigint not null check (amount_cents > 0),
  asset_id      uuid references assets(id) on delete set null,
  driver_id     uuid references drivers(id) on delete set null,
  frequency     text not null check (frequency in ('weekly','monthly','quarterly','yearly')),
  next_due_on   date not null,
  remind_days   int not null default 3 check (remind_days between 0 and 60),
  active        boolean not null default true,
  created_at    timestamptz not null default now()
);
create index if not exists recurring_expenses_due on recurring_expenses (org_id, active, next_due_on);

-- ---------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------
alter table ifta_rates enable row level security;
alter table odometer_readings enable row level security;
alter table recurring_expenses enable row level security;

drop policy if exists read_all on ifta_rates;
create policy read_all on ifta_rates for select using (true);

drop policy if exists staff_rw on odometer_readings;
create policy staff_rw on odometer_readings for all
  using (has_role(org_id,'owner','admin','dispatcher','accountant','maintenance'))
  with check (has_role(org_id,'owner','admin','dispatcher','accountant','maintenance'));
drop policy if exists drv_odo on odometer_readings;
create policy drv_odo on odometer_readings for all
  using (has_role(org_id,'driver') and driver_id in (select my_driver_ids()))
  with check (has_role(org_id,'driver') and driver_id in (select my_driver_ids()));

drop policy if exists money_rw on recurring_expenses;
create policy money_rw on recurring_expenses for all
  using (has_role(org_id,'owner','admin','accountant'))
  with check (has_role(org_id,'owner','admin','accountant'));
drop policy if exists money_r on recurring_expenses;
create policy money_r on recurring_expenses for select using (has_role(org_id,'dispatcher','maintenance'));

-- ---------------------------------------------------------------------
-- HELPERS (internal; harden.sql revokes them from authenticated)
-- ---------------------------------------------------------------------

-- Every linked truck, driver and load must belong to the same company.
create or replace function _check_refs(p_org uuid, p_asset uuid, p_driver uuid, p_load uuid) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if p_asset is not null and not exists (select 1 from assets where id = p_asset and org_id = p_org) then
    raise exception 'truck or trailer not in org';
  end if;
  if p_driver is not null and not exists (select 1 from drivers where id = p_driver and org_id = p_org) then
    raise exception 'driver not in org';
  end if;
  if p_load is not null and not exists (select 1 from loads where id = p_load and org_id = p_org) then
    raise exception 'load not in org';
  end if;
end $$;

-- A typed-in day ("2026-07-14") means noon that day in the company's time zone, so it never slides a day.
create or replace function _org_ts(p_org uuid, p text) returns timestamptz
language sql stable security definer set search_path = public as $$
  select case when p is null or p = '' then null
              when length(p) = 10 then (p::date + time '12:00') at time zone (select timezone from organizations where id = p_org)
              else p::timestamptz end
$$;

-- States and territories that are not IFTA members: miles there carry no IFTA tax.
create or replace function _ifta_exempt(p_st text) returns boolean
language sql immutable set search_path = public as $$
  select upper(p_st) in ('AK','HI','DC','NT','NU','YT')
$$;

-- ---------------------------------------------------------------------
-- EXPENSES
-- ---------------------------------------------------------------------
create or replace function save_expense(p_org uuid, p_id uuid, p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_staff boolean := has_role(p_org,'owner','admin','dispatcher','accountant','maintenance');
  v_drv   uuid := nullif(p->>'driver_id','')::uuid;
  v_old   expenses;
  v_id    uuid;
  v_amt   bigint := nullif(p->>'amount_cents','')::bigint;
  v_on    date := nullif(p->>'spent_on','')::date;
begin
  if not v_staff then
    if not has_role(p_org,'driver') then raise exception 'not allowed' using errcode = '42501'; end if;
    v_drv := coalesce(v_drv, (select id from my_driver_ids() id limit 1));
    if v_drv is null or v_drv not in (select my_driver_ids()) then raise exception 'not allowed' using errcode = '42501'; end if;
  end if;
  if p_id is not null then
    select * into v_old from expenses where id = p_id and org_id = p_org;
    if not found then raise exception 'expense not found'; end if;
    if not v_staff and (v_old.driver_id is null or v_old.driver_id not in (select my_driver_ids())) then
      raise exception 'not allowed' using errcode = '42501';
    end if;
    if v_old.settled_line_id is not null then raise exception 'already on a driver settlement; void the settlement to change it'; end if;
  end if;
  if v_amt is null or v_amt <= 0 then raise exception 'amount must be more than zero'; end if;
  if v_on is null then raise exception 'pick the day it was spent'; end if;
  perform _check_refs(p_org, nullif(p->>'asset_id','')::uuid, v_drv, nullif(p->>'load_id','')::uuid);

  if p_id is null then
    insert into expenses (org_id, category, description, vendor, amount_cents, spent_on, payment_method,
                          load_id, asset_id, driver_id, receipt_document_id, driver_paid, charge_to_driver, created_by)
    values (p_org, coalesce(nullif(p->>'category',''), 'other')::deduction_kind, nullif(p->>'description',''),
            nullif(p->>'vendor',''), v_amt, v_on, nullif(p->>'payment_method','')::payment_method,
            nullif(p->>'load_id','')::uuid, nullif(p->>'asset_id','')::uuid, v_drv,
            nullif(p->>'receipt_document_id','')::uuid,
            coalesce((p->>'driver_paid')::boolean, false),
            case when v_staff then coalesce((p->>'charge_to_driver')::boolean, false) else false end,
            _my_member(p_org))
    returning id into v_id;
  else
    update expenses set
      category = coalesce(nullif(p->>'category',''), 'other')::deduction_kind,
      description = nullif(p->>'description',''), vendor = nullif(p->>'vendor',''),
      amount_cents = v_amt, spent_on = v_on, payment_method = nullif(p->>'payment_method','')::payment_method,
      load_id = nullif(p->>'load_id','')::uuid, asset_id = nullif(p->>'asset_id','')::uuid, driver_id = v_drv,
      receipt_document_id = nullif(p->>'receipt_document_id','')::uuid,
      driver_paid = coalesce((p->>'driver_paid')::boolean, false),
      charge_to_driver = case when v_staff then coalesce((p->>'charge_to_driver')::boolean, false) else v_old.charge_to_driver end
    where id = p_id
    returning id into v_id;
  end if;
  return v_id;
end $$;

create or replace function delete_expense(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare e expenses;
begin
  select * into e from expenses where id = p_id;
  if not found then raise exception 'expense not found'; end if;
  if not (has_role(e.org_id,'owner','admin','dispatcher','accountant','maintenance')
          or (has_role(e.org_id,'driver') and e.driver_id in (select my_driver_ids()))) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if e.settled_line_id is not null then raise exception 'already on a driver settlement; void the settlement to change it'; end if;
  delete from expenses where id = p_id;
end $$;

-- Recurring bills due by p_on, counting each bill's reminder days.
create or replace function recurring_due(p_org uuid, p_on date default current_date) returns setof recurring_expenses
language plpgsql stable security definer set search_path = public as $$
begin
  if not has_role(p_org,'owner','admin','accountant','dispatcher','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return query select * from recurring_expenses
                where org_id = p_org and active and next_due_on - remind_days <= p_on
                order by next_due_on, description;
end $$;

-- Turn one due bill into an expense and move it to the next due day.
create or replace function log_recurring_expense(p_id uuid, p_on date default null, p_amount bigint default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare r recurring_expenses; v_id uuid;
begin
  select * into r from recurring_expenses where id = p_id for update;
  if not found then raise exception 'bill not found'; end if;
  if not has_role(r.org_id,'owner','admin','accountant') then raise exception 'not allowed' using errcode = '42501'; end if;
  if not r.active then raise exception 'bill is turned off'; end if;
  if p_amount is not null and p_amount <= 0 then raise exception 'amount must be more than zero'; end if;
  insert into expenses (org_id, category, description, vendor, amount_cents, spent_on, asset_id, driver_id, created_by)
  values (r.org_id, r.category, r.description, r.vendor, coalesce(p_amount, r.amount_cents),
          coalesce(p_on, r.next_due_on), r.asset_id, r.driver_id, _my_member(r.org_id))
  returning id into v_id;
  update recurring_expenses set next_due_on = (next_due_on + case frequency
      when 'weekly' then interval '7 days' when 'monthly' then interval '1 month'
      when 'quarterly' then interval '3 months' else interval '1 year' end)::date
   where id = p_id;
  return v_id;
end $$;

-- ---------------------------------------------------------------------
-- FUEL
-- ---------------------------------------------------------------------
create or replace function save_fuel_purchase(p_org uuid, p_id uuid, p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_staff boolean := has_role(p_org,'owner','admin','dispatcher','accountant','maintenance');
  v_drv   uuid := nullif(p->>'driver_id','')::uuid;
  v_truck uuid := nullif(p->>'truck_id','')::uuid;
  v_old   fuel_purchases;
  v_id    uuid;
  v_gal   numeric := nullif(p->>'gallons','')::numeric;
  v_tot   bigint := nullif(p->>'total_cents','')::bigint;
  v_at    timestamptz := _org_ts(p_org, p->>'purchased_at');
  v_st    text := upper(trim(coalesce(p->>'state','')));
  v_disc  bigint;
  v_cpg   numeric;
begin
  if not v_staff then
    if not has_role(p_org,'driver') then raise exception 'not allowed' using errcode = '42501'; end if;
    v_drv := coalesce(v_drv, (select id from my_driver_ids() id limit 1));
    if v_drv is null or v_drv not in (select my_driver_ids()) then raise exception 'not allowed' using errcode = '42501'; end if;
  end if;
  if p_id is not null then
    select * into v_old from fuel_purchases where id = p_id and org_id = p_org;
    if not found then raise exception 'fuel buy not found'; end if;
    if not v_staff and (v_old.driver_id is null or v_old.driver_id not in (select my_driver_ids())) then
      raise exception 'not allowed' using errcode = '42501';
    end if;
    if v_old.settled_line_id is not null then raise exception 'already on a driver settlement; void the settlement to change it'; end if;
  end if;
  if v_truck is null or not exists (select 1 from assets where id = v_truck and org_id = p_org and kind = 'truck') then
    raise exception 'pick a truck';
  end if;
  if v_st !~ '^[A-Z]{2}$' then raise exception 'state must be 2 letters'; end if;
  if v_gal is null or v_gal <= 0 then raise exception 'gallons must be more than zero'; end if;
  if v_tot is null or v_tot < 0 then raise exception 'enter the total paid'; end if;
  if v_at is null then raise exception 'pick the day of the fuel buy'; end if;
  perform _check_refs(p_org, null, v_drv, nullif(p->>'load_id','')::uuid);

  if p ? 'discount_cents' and nullif(p->>'discount_cents','') is not null then
    v_disc := (p->>'discount_cents')::bigint;
  else
    select nullif(settings->'fuel'->>'default_discount_cpg','')::numeric into v_cpg from organizations where id = p_org;
    v_disc := coalesce(round(v_cpg * v_gal), 0);
  end if;
  if v_disc < 0 or v_disc > v_tot then raise exception 'discount must be between zero and the total'; end if;

  if p_id is null then
    insert into fuel_purchases (org_id, truck_id, driver_id, load_id, purchased_at, state, city, vendor, gallons,
                                reefer_gallons, def_gallons, total_cents, discount_cents, odometer, source,
                                card_provider, card_txn_id, receipt_document_id)
    values (p_org, v_truck, v_drv, nullif(p->>'load_id','')::uuid, v_at, v_st, nullif(p->>'city',''), nullif(p->>'vendor',''),
            v_gal, coalesce(nullif(p->>'reefer_gallons','')::numeric, 0), coalesce(nullif(p->>'def_gallons','')::numeric, 0),
            v_tot, v_disc, nullif(p->>'odometer','')::int, coalesce(nullif(p->>'source',''), 'manual'),
            nullif(p->>'card_provider',''), nullif(p->>'card_txn_id',''), nullif(p->>'receipt_document_id','')::uuid)
    returning id into v_id;
  else
    update fuel_purchases set
      truck_id = v_truck, driver_id = v_drv, load_id = nullif(p->>'load_id','')::uuid, purchased_at = v_at,
      state = v_st, city = nullif(p->>'city',''), vendor = nullif(p->>'vendor',''), gallons = v_gal,
      reefer_gallons = coalesce(nullif(p->>'reefer_gallons','')::numeric, 0),
      def_gallons = coalesce(nullif(p->>'def_gallons','')::numeric, 0),
      total_cents = v_tot, discount_cents = v_disc, odometer = nullif(p->>'odometer','')::int,
      receipt_document_id = nullif(p->>'receipt_document_id','')::uuid
    where id = p_id
    returning id into v_id;
  end if;
  return v_id;
end $$;

create or replace function delete_fuel_purchase(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare f fuel_purchases;
begin
  select * into f from fuel_purchases where id = p_id;
  if not found then raise exception 'fuel buy not found'; end if;
  if not (has_role(f.org_id,'owner','admin','dispatcher','accountant','maintenance')
          or (has_role(f.org_id,'driver') and f.driver_id in (select my_driver_ids()))) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if f.settled_line_id is not null then raise exception 'already on a driver settlement; void the settlement to change it'; end if;
  delete from fuel_purchases where id = p_id;
end $$;

-- Miles typed in by hand: deadhead, a trip with no load, or a state the router missed.
create or replace function log_state_miles(p_org uuid, p_truck uuid, p_state text, p_miles numeric, p_on date,
                                           p_loaded boolean default false, p_load uuid default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_st text := upper(trim(coalesce(p_state,'')));
begin
  if not has_role(p_org,'owner','admin','dispatcher','accountant') then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_truck is null or not exists (select 1 from assets where id = p_truck and org_id = p_org and kind = 'truck') then
    raise exception 'pick a truck';
  end if;
  if v_st !~ '^[A-Z]{2}$' then raise exception 'state must be 2 letters'; end if;
  if p_miles is null or p_miles <= 0 then raise exception 'miles must be more than zero'; end if;
  if p_on is null then raise exception 'pick the day driven'; end if;
  perform _check_refs(p_org, null, null, p_load);
  insert into load_state_miles (org_id, load_id, truck_id, state, miles, loaded, source, traveled_on)
  values (p_org, p_load, p_truck, v_st, p_miles, coalesce(p_loaded, false), 'manual', p_on)
  returning id into v_id;
  return v_id;
end $$;

-- ---------------------------------------------------------------------
-- IFTA QUARTER
-- ---------------------------------------------------------------------
-- One quarter's return, fleet-wide or for one truck. The browser turns it into the CSV.
--   MPG = all miles / all gallons (2 decimals)
--   per state: taxable gal = taxable miles / MPG; net gal = taxable gal - gallons bought there;
--              tax = net gal x rate + taxable gal x surcharge (negative = credit)
create or replace function ifta_report(p_org uuid, p_quarter date, p_truck uuid default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_q    date := date_trunc('quarter', p_quarter)::date;
  v_end  date := (date_trunc('quarter', p_quarter) + interval '3 months')::date - 1;
  v_tz   text;
  v_mi   numeric; v_gal numeric; v_mpg numeric;
  v_rows jsonb := '[]'; v_warn jsonb := '[]';
  v_tmi  numeric := 0; v_tax bigint := 0; v_tax_ok boolean := true;
  r record; t record;
  v_start int; v_stop int; v_odo int;
begin
  if not has_role(p_org,'owner','admin','accountant') then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_truck is not null and not exists (select 1 from assets where id = p_truck and org_id = p_org and kind = 'truck') then
    raise exception 'truck not in org';
  end if;
  select timezone into v_tz from organizations where id = p_org;

  select coalesce(sum(miles), 0) into v_mi from load_state_miles
   where org_id = p_org and (p_truck is null or truck_id = p_truck)
     and coalesce(traveled_on, (created_at at time zone v_tz)::date) between v_q and v_end;
  select coalesce(sum(gallons), 0) into v_gal from fuel_purchases
   where org_id = p_org and (p_truck is null or truck_id = p_truck)
     and (purchased_at at time zone v_tz)::date between v_q and v_end;
  v_mpg := case when v_mi > 0 and v_gal > 0 then round(v_mi / v_gal, 2) end;

  if v_mi > 0 and v_gal = 0 then
    v_warn := v_warn || to_jsonb('Miles are on file but no fuel buys. Add the fuel receipts or fuel card file.'::text);
  elsif v_gal > 0 and v_mi = 0 then
    v_warn := v_warn || to_jsonb('Fuel buys are on file but no miles. Add the state miles for your loads.'::text);
  end if;

  for r in
    with m as (select upper(state) st, sum(miles) mi from load_state_miles
                where org_id = p_org and (p_truck is null or truck_id = p_truck)
                  and coalesce(traveled_on, (created_at at time zone v_tz)::date) between v_q and v_end group by 1),
         f as (select upper(state) st, sum(gallons) gal from fuel_purchases
                where org_id = p_org and (p_truck is null or truck_id = p_truck)
                  and (purchased_at at time zone v_tz)::date between v_q and v_end group by 1)
    select coalesce(m.st, f.st) st, coalesce(m.mi, 0) mi, coalesce(f.gal, 0) gal,
           ir.rate_cents_per_gal rate, ir.surcharge_cents_per_gal sur
      from m full join f on f.st = m.st
      left join ifta_rates ir on ir.quarter = v_q and ir.jurisdiction = coalesce(m.st, f.st)
     order by 1
  loop
    declare
      x_exempt boolean := _ifta_exempt(r.st);
      x_tmi numeric := case when _ifta_exempt(r.st) then 0 else r.mi end;
      x_tgal numeric := case when v_mpg > 0 then round((case when _ifta_exempt(r.st) then 0 else r.mi end) / v_mpg, 3) else 0 end;
      x_net numeric; x_tax bigint;
    begin
      x_net := case when x_exempt then 0 else x_tgal - r.gal end;
      x_tax := case when x_exempt then 0 when r.rate is null or v_mpg is null then null
                    else round(x_net * r.rate + x_tgal * coalesce(r.sur, 0)) end;
      if not x_exempt and r.rate is null then
        v_warn := v_warn || to_jsonb(format('No %s tax rate on file for this quarter. Tax for %s is left blank.', r.st, r.st));
      end if;
      if r.gal > 0 and r.mi = 0 then
        v_warn := v_warn || to_jsonb(format('Fuel bought in %s but no miles in %s. Check the state or add the miles.', r.st, r.st));
      end if;
      v_tmi := v_tmi + x_tmi;
      if x_tax is null then v_tax_ok := false; else v_tax := v_tax + x_tax; end if;
      v_rows := v_rows || jsonb_build_object('state', r.st, 'ifta_member', not x_exempt,
        'miles', r.mi, 'taxable_miles', x_tmi, 'taxable_gallons', x_tgal, 'paid_gallons', r.gal,
        'net_gallons', x_net, 'rate_cents_per_gal', r.rate, 'surcharge_cents_per_gal', coalesce(r.sur, 0),
        'tax_cents', x_tax);
    end;
  end loop;

  -- Odometer check per truck: start and end of quarter vs miles on file.
  for t in
    select a.id, a.unit_number from assets a
     where a.org_id = p_org and a.kind = 'truck' and (p_truck is null or a.id = p_truck)
       and (p_truck is not null
            or exists (select 1 from load_state_miles s where s.truck_id = a.id
                        and coalesce(s.traveled_on, (s.created_at at time zone v_tz)::date) between v_q and v_end)
            or exists (select 1 from fuel_purchases f where f.truck_id = a.id
                        and (f.purchased_at at time zone v_tz)::date between v_q and v_end))
     order by a.unit_number
  loop
    with rd as (select read_on d, miles from odometer_readings where asset_id = t.id
                union all
                select (purchased_at at time zone v_tz)::date, odometer from fuel_purchases
                 where truck_id = t.id and odometer is not null)
    select (select miles from rd where d between v_q - 7 and v_q + 7 order by abs(d - v_q), miles limit 1),
           (select miles from rd where d between v_end - 7 and v_end + 7 order by abs(d - v_end), miles desc limit 1)
      into v_start, v_stop;
    if v_start is null then
      v_warn := v_warn || to_jsonb(format('Unit %s: no odometer reading near %s.', t.unit_number, to_char(v_q, 'Mon FMDD')));
    end if;
    if v_stop is null then
      v_warn := v_warn || to_jsonb(format('Unit %s: no odometer reading near %s.', t.unit_number, to_char(v_end, 'Mon FMDD')));
    end if;
    if v_start is not null and v_stop is not null then
      select coalesce(sum(miles), 0)::int into v_odo from load_state_miles
       where truck_id = t.id and coalesce(traveled_on, (created_at at time zone v_tz)::date) between v_q and v_end;
      if abs((v_stop - v_start) - v_odo) > greatest(50, 0.05 * (v_stop - v_start)) then
        v_warn := v_warn || to_jsonb(format('Unit %s: odometer shows %s mi but state miles add up to %s mi. Missing trips or deadhead?',
                                            t.unit_number, to_char(v_stop - v_start, 'FM999,999,990'), to_char(v_odo, 'FM999,999,990')));
      end if;
    end if;
  end loop;

  return jsonb_build_object(
    'quarter', v_q, 'quarter_end', v_end, 'truck_id', p_truck, 'mpg', v_mpg,
    'states', v_rows,
    'totals', jsonb_build_object('miles', v_mi, 'taxable_miles', v_tmi, 'gallons', v_gal,
                                 'tax_cents', case when v_tax_ok then v_tax end, 'tax_cents_known', v_tax),
    'warnings', v_warn);
end $$;

-- Service role only: load one quarter's published rates.
-- p_rows: [{"jurisdiction":"TX","rate_cents_per_gal":20,"surcharge_cents_per_gal":0}, ...]
create or replace function load_ifta_rates(p_quarter date, p_rows jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare v_q date := date_trunc('quarter', p_quarter)::date; n int;
begin
  insert into ifta_rates (quarter, jurisdiction, rate_cents_per_gal, surcharge_cents_per_gal)
  select v_q, upper(x->>'jurisdiction'), (x->>'rate_cents_per_gal')::numeric, coalesce((x->>'surcharge_cents_per_gal')::numeric, 0)
    from jsonb_array_elements(p_rows) x
  on conflict (quarter, jurisdiction) do update
     set rate_cents_per_gal = excluded.rate_cents_per_gal, surcharge_cents_per_gal = excluded.surcharge_cents_per_gal;
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------------------------------------------------------------------
-- PER DIEM
-- ---------------------------------------------------------------------
-- Days away = every day the driver is on a load (first stop to last stop), joined into trips.
-- A 1-day trip counts 0. An n-day trip counts n-2 full days + first and last day at 75%.
-- Deductible share is 80% (DOT hours-of-service rule). Trips that end inside the range count in full.
create or replace function per_diem_summary(p_org uuid, p_driver uuid, p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_tz   text;
  v_rate bigint;
  v_trips jsonb := '[]';
  v_days int := 0; v_amt bigint := 0;
  r record; x bigint;
begin
  if not (has_role(p_org,'owner','admin','accountant')
          or (has_role(p_org,'driver') and p_driver in (select my_driver_ids()))) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if not exists (select 1 from drivers where id = p_driver and org_id = p_org) then raise exception 'driver not in org'; end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'pick a date range'; end if;
  select timezone, coalesce(nullif(settings->'per_diem'->>'rate_cents','')::bigint, 8000) into v_tz, v_rate
    from organizations where id = p_org;

  for r in
    with spans as (
      select ld.load_id,
             min(coalesce(s.arrived_at, s.appt_start)) a,
             max(coalesce(s.departed_at, s.arrived_at, s.appt_end, s.appt_start)) b
        from load_drivers ld
        join loads l on l.id = ld.load_id and l.status not in ('draft','cancelled','tonu')
        join load_stops s on s.load_id = ld.load_id
       where ld.org_id = p_org and ld.driver_id = p_driver
       group by ld.load_id),
    days as (
      select distinct g::date d from spans,
             generate_series((a at time zone v_tz)::date, (b at time zone v_tz)::date, interval '1 day') g
       where a is not null and b is not null and b >= a),
    runs as (select d, d - (row_number() over (order by d))::int grp from days)
    select min(d) s, max(d) e, count(*)::int n from runs group by grp
    having max(d) between p_from and p_to
    order by 1
  loop
    x := case when r.n < 2 then 0 else round(v_rate * (r.n - 2) + v_rate * 0.75 * 2) end;
    v_days := v_days + r.n;
    v_amt := v_amt + x;
    v_trips := v_trips || jsonb_build_object('start', r.s, 'end', r.e, 'days', r.n,
      'full_days', greatest(r.n - 2, 0), 'partial_days', case when r.n < 2 then 0 else 2 end, 'amount_cents', x);
  end loop;

  return jsonb_build_object('rate_cents', v_rate, 'deductible_pct', 0.8, 'trips', v_trips,
    'days_away', v_days, 'amount_cents', v_amt, 'deductible_cents', round(v_amt * 0.8)::bigint);
end $$;

-- ---------------------------------------------------------------------
-- SETTINGS
-- ---------------------------------------------------------------------
-- p: {"default_discount_cpg": 15, "per_diem_rate_cents": 8000}; a key left out stays as it is, null clears it.
create or replace function set_fuel_settings(p_org uuid, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v jsonb;
begin
  if not has_role(p_org,'owner','admin') then raise exception 'not allowed' using errcode = '42501'; end if;
  if p ? 'default_discount_cpg' and nullif(p->>'default_discount_cpg','') is not null
     and ((p->>'default_discount_cpg')::numeric < 0 or (p->>'default_discount_cpg')::numeric > 200) then
    raise exception 'fuel discount must be 0 to 200 cents a gallon';
  end if;
  if p ? 'per_diem_rate_cents' and nullif(p->>'per_diem_rate_cents','') is not null
     and ((p->>'per_diem_rate_cents')::bigint <= 0 or (p->>'per_diem_rate_cents')::bigint > 50000) then
    raise exception 'per diem must be between $0 and $500 a day';
  end if;
  select settings into v from organizations where id = p_org;
  if p ? 'default_discount_cpg' then
    v := jsonb_set(v, '{fuel}', coalesce(v->'fuel', '{}') || jsonb_build_object('default_discount_cpg', nullif(p->>'default_discount_cpg','')::numeric));
  end if;
  if p ? 'per_diem_rate_cents' then
    v := jsonb_set(v, '{per_diem}', coalesce(v->'per_diem', '{}') || jsonb_build_object('rate_cents', nullif(p->>'per_diem_rate_cents','')::bigint));
  end if;
  update organizations set settings = v where id = p_org;
  return v;
end $$;

-- ---------------------------------------------------------------------
-- GRANTS: signed-in users only (each function checks the caller's role itself)
-- ---------------------------------------------------------------------
revoke execute on function _check_refs(uuid, uuid, uuid, uuid) from public;
revoke execute on function _org_ts(uuid, text) from public;
revoke execute on function save_expense(uuid, uuid, jsonb) from public;
revoke execute on function delete_expense(uuid) from public;
revoke execute on function recurring_due(uuid, date) from public;
revoke execute on function log_recurring_expense(uuid, date, bigint) from public;
revoke execute on function save_fuel_purchase(uuid, uuid, jsonb) from public;
revoke execute on function delete_fuel_purchase(uuid) from public;
revoke execute on function log_state_miles(uuid, uuid, text, numeric, date, boolean, uuid) from public;
revoke execute on function ifta_report(uuid, date, uuid) from public;
revoke execute on function load_ifta_rates(date, jsonb) from public;
revoke execute on function per_diem_summary(uuid, uuid, date, date) from public;
revoke execute on function set_fuel_settings(uuid, jsonb) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function _check_refs(uuid, uuid, uuid, uuid) from anon;
    revoke execute on function _org_ts(uuid, text) from anon;
    revoke execute on function save_expense(uuid, uuid, jsonb) from anon;
    revoke execute on function delete_expense(uuid) from anon;
    revoke execute on function recurring_due(uuid, date) from anon;
    revoke execute on function log_recurring_expense(uuid, date, bigint) from anon;
    revoke execute on function save_fuel_purchase(uuid, uuid, jsonb) from anon;
    revoke execute on function delete_fuel_purchase(uuid) from anon;
    revoke execute on function log_state_miles(uuid, uuid, text, numeric, date, boolean, uuid) from anon;
    revoke execute on function ifta_report(uuid, date, uuid) from anon;
    revoke execute on function load_ifta_rates(date, jsonb) from anon;
    revoke execute on function per_diem_summary(uuid, uuid, date, date) from anon;
    revoke execute on function set_fuel_settings(uuid, jsonb) from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke execute on function load_ifta_rates(date, jsonb) from authenticated;
    grant execute on function save_expense(uuid, uuid, jsonb) to authenticated;
    grant execute on function delete_expense(uuid) to authenticated;
    grant execute on function recurring_due(uuid, date) to authenticated;
    grant execute on function log_recurring_expense(uuid, date, bigint) to authenticated;
    grant execute on function save_fuel_purchase(uuid, uuid, jsonb) to authenticated;
    grant execute on function delete_fuel_purchase(uuid) to authenticated;
    grant execute on function log_state_miles(uuid, uuid, text, numeric, date, boolean, uuid) to authenticated;
    grant execute on function ifta_report(uuid, date, uuid) to authenticated;
    grant execute on function per_diem_summary(uuid, uuid, date, date) to authenticated;
    grant execute on function set_fuel_settings(uuid, jsonb) to authenticated;
  end if;
end $$;
