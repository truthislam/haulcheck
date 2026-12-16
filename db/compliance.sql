-- Haulcheck module 7: compliance expirations, maintenance schedules, work orders.
-- Loads after fuel.sql. Adds 3 tables (36 -> 39) and the RPCs the Compliance page uses.
-- Reuses: drivers (CDL, medical, MVR dates), assets (registration, insurance, odometer),
--         odometer_readings + fuel_purchases (current miles), expenses (a closed work order can post one).
-- "Today" is the company's local day (organizations.timezone). Every *_due function takes an optional
-- p_today so tests and "what will be due on ..." questions work.

-- ---------------------------------------------------------------------
-- NEW COLUMNS
-- ---------------------------------------------------------------------
alter table drivers add column if not exists twic_expires_on   date;
alter table drivers add column if not exists hazmat_expires_on date;   -- HME on the CDL
alter table assets  add column if not exists annual_inspection_on date; -- last DOT annual; due 1 year later

-- ---------------------------------------------------------------------
-- TABLES
-- ---------------------------------------------------------------------

-- Anything else that expires: UCR, 2290/HVUT, IRP, state permits (NM, NY HUT, KYU, OR), BOC-3,
-- a driver's TWIC-style badge for one port, a trailer's lease. Driver, unit, or neither (= company).
create table if not exists compliance_items (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references organizations(id) on delete cascade,
  driver_id    uuid references drivers(id) on delete cascade,
  asset_id     uuid references assets(id) on delete cascade,
  name         text not null check (length(trim(name)) > 0),
  expires_on   date not null,
  document_id  uuid references documents(id) on delete set null,
  notes        text,
  created_at   timestamptz not null default now(),
  check (driver_id is null or asset_id is null)
);
create index if not exists compliance_items_org on compliance_items (org_id, expires_on);

-- "Oil change every 15,000 mi or 90 days, whichever first." Last done is kept here and moved
-- forward when a work order that covers this schedule is closed.
create table if not exists maintenance_schedules (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organizations(id) on delete cascade,
  asset_id        uuid not null references assets(id) on delete cascade,
  name            text not null check (length(trim(name)) > 0),
  every_miles     int check (every_miles > 0),
  every_days      int check (every_days > 0),
  last_done_on    date,
  last_done_miles int check (last_done_miles >= 0),
  remind_miles    int not null default 1000 check (remind_miles >= 0),
  remind_days     int not null default 14 check (remind_days >= 0),
  active          boolean not null default true,
  notes           text,
  created_at      timestamptz not null default now(),
  check (every_miles is not null or every_days is not null)
);
create index if not exists maintenance_schedules_asset on maintenance_schedules (org_id, asset_id);

-- A shop visit or road call. Open while the truck is in the shop; closing it records the
-- odometer, resets the schedules it covered and can post the bill as a repairs expense.
create table if not exists work_orders (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organizations(id) on delete cascade,
  number          text not null,
  asset_id        uuid not null references assets(id) on delete restrict,
  status          text not null default 'open' check (status in ('open','closed')),
  opened_on       date not null,
  closed_on       date,
  odometer_miles  int check (odometer_miles >= 0),
  vendor          text,
  description     text,
  labor_cents     bigint not null default 0 check (labor_cents >= 0),
  parts_cents     bigint not null default 0 check (parts_cents >= 0),
  other_cents     bigint not null default 0 check (other_cents >= 0),   -- shop fees, tax, road call
  total_cents     bigint generated always as (labor_cents + parts_cents + other_cents) stored,
  schedule_ids    uuid[] not null default '{}',
  expense_id      uuid references expenses(id) on delete set null,
  document_id     uuid references documents(id) on delete set null,
  created_by      uuid references members(id) on delete set null,
  created_at      timestamptz not null default now(),
  unique (org_id, number),
  check (status = 'open' or closed_on is not null),
  check (closed_on is null or closed_on >= opened_on)
);
create index if not exists work_orders_asset on work_orders (org_id, asset_id, opened_on);

-- ---------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------
alter table compliance_items enable row level security;
alter table maintenance_schedules enable row level security;
alter table work_orders enable row level security;

drop policy if exists staff_rw on compliance_items;
create policy staff_rw on compliance_items for all
  using (has_role(org_id,'owner','admin','dispatcher','accountant','maintenance'))
  with check (has_role(org_id,'owner','admin','dispatcher','accountant','maintenance'));
drop policy if exists drv_r on compliance_items;
create policy drv_r on compliance_items for select
  using (has_role(org_id,'driver') and driver_id in (select my_driver_ids()));

drop policy if exists staff_rw on maintenance_schedules;
create policy staff_rw on maintenance_schedules for all
  using (has_role(org_id,'owner','admin','dispatcher','accountant','maintenance'))
  with check (has_role(org_id,'owner','admin','dispatcher','accountant','maintenance'));

-- Work orders are written only through the RPCs (numbering, freeze on close, expense link).
drop policy if exists staff_r on work_orders;
create policy staff_r on work_orders for select
  using (has_role(org_id,'owner','admin','dispatcher','accountant','maintenance'));

-- ---------------------------------------------------------------------
-- HELPERS (internal; harden.sql revokes them from authenticated)
-- ---------------------------------------------------------------------

-- The company's local "today".
create or replace function _org_today(p_org uuid) returns date
language sql stable security definer set search_path = public as $$
  select (now() at time zone coalesce((select timezone from organizations where id = p_org), 'America/Chicago'))::date
$$;

-- Best known odometer for a unit: the highest of the unit card, odometer readings,
-- fuel buys and closed work orders.
create or replace function _asset_miles(p_asset uuid) returns int
language sql stable security definer set search_path = public as $$
  select nullif(greatest(
    coalesce((select odometer_miles from assets where id = p_asset), 0),
    coalesce((select max(miles) from odometer_readings where asset_id = p_asset), 0),
    coalesce((select max(odometer) from fuel_purchases where truck_id = p_asset), 0),
    coalesce((select max(odometer_miles) from work_orders where asset_id = p_asset), 0)
  ), 0)
$$;

-- ---------------------------------------------------------------------
-- COMPLIANCE
-- ---------------------------------------------------------------------

-- One row per thing that expires. status: missing | overdue | due_soon | ok.
-- "missing" only for what every driver/unit must have: CDL, medical card, registration.
-- Staff see everything; a driver sees only their own rows.
create or replace function compliance_due(p_org uuid, p_days int default 30, p_today date default null)
returns table (subject_kind text, subject_id uuid, subject_label text, item text,
               due_on date, days_left int, status text, item_id uuid)
language plpgsql stable security definer set search_path = public as $$
declare
  v_staff boolean := has_role(p_org,'owner','admin','dispatcher','accountant','maintenance');
  v_today date := coalesce(p_today, _org_today(p_org));
begin
  if not v_staff and not has_role(p_org,'driver') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_days is null or p_days < 0 or p_days > 365 then raise exception 'days ahead must be 0 to 365'; end if;

  return query
  with raw as (
    -- drivers still working here
    select 'driver'::text k, d.id sid, trim(d.first_name || ' ' || coalesce(d.last_name,'')) lbl,
           x.item, x.due, x.required, null::uuid iid
      from drivers d
      cross join lateral (values
        ('CDL', d.cdl_expires_on, true),
        ('Medical card', d.medical_expires_on, true),
        ('TWIC', d.twic_expires_on, false),
        ('Hazmat endorsement', d.hazmat_expires_on, false),
        ('Annual MVR review', (d.mvr_reviewed_on + interval '1 year')::date, false)
      ) as x(item, due, required)
     where d.org_id = p_org and d.archived_at is null
       and (d.termination_date is null or d.termination_date > v_today)
       and (v_staff or d.id in (select my_driver_ids()))
    union all
    -- units in service
    select a.kind::text, a.id, 'Unit ' || a.unit_number, x.item, x.due, x.required, null::uuid
      from assets a
      cross join lateral (values
        ('Registration', a.registration_expires_on, true),
        ('Insurance', a.insurance_expires_on, false),
        ('Annual inspection', (a.annual_inspection_on + interval '1 year')::date, false)
      ) as x(item, due, required)
     where v_staff and a.org_id = p_org and a.archived_at is null and a.status <> 'inactive'
    union all
    -- custom items
    select case when c.driver_id is not null then 'driver'
                when c.asset_id is not null then (select a.kind::text from assets a where a.id = c.asset_id)
                else 'company' end,
           coalesce(c.driver_id, c.asset_id),
           coalesce((select trim(d.first_name || ' ' || coalesce(d.last_name,'')) from drivers d where d.id = c.driver_id),
                    (select 'Unit ' || a.unit_number from assets a where a.id = c.asset_id),
                    'Company'),
           c.name, c.expires_on, true, c.id
      from compliance_items c
     where c.org_id = p_org
       and (v_staff or c.driver_id in (select my_driver_ids()))
  )
  select r.k, r.sid, r.lbl, r.item, r.due,
         (r.due - v_today)::int,
         case when r.due is null then 'missing'
              when r.due < v_today then 'overdue'
              when r.due <= v_today + p_days then 'due_soon'
              else 'ok' end,
         r.iid
    from raw r
   where r.due is not null or r.required
   order by case when r.due is null then 1 when r.due < v_today then 0 when r.due <= v_today + p_days then 2 else 3 end,
            r.due nulls last, r.lbl, r.item;
end $$;

create or replace function save_compliance_item(p_org uuid, p_id uuid, p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_drv uuid := nullif(p->>'driver_id','')::uuid;
  v_ast uuid := nullif(p->>'asset_id','')::uuid;
  v_on  date := nullif(p->>'expires_on','')::date;
  v_id  uuid;
begin
  if not has_role(p_org,'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if coalesce(trim(p->>'name'),'') = '' then raise exception 'give it a name, like UCR or 2290'; end if;
  if v_on is null then raise exception 'pick the day it expires'; end if;
  if v_drv is not null and v_ast is not null then raise exception 'pick a driver or a unit, not both'; end if;
  perform _check_refs(p_org, v_ast, v_drv, null);
  if nullif(p->>'document_id','') is not null
     and not exists (select 1 from documents where id = (p->>'document_id')::uuid and org_id = p_org) then
    raise exception 'document not in org';
  end if;

  if p_id is null then
    insert into compliance_items (org_id, driver_id, asset_id, name, expires_on, document_id, notes)
    values (p_org, v_drv, v_ast, trim(p->>'name'), v_on, nullif(p->>'document_id','')::uuid, nullif(p->>'notes',''))
    returning id into v_id;
  else
    update compliance_items set driver_id = v_drv, asset_id = v_ast, name = trim(p->>'name'), expires_on = v_on,
           document_id = nullif(p->>'document_id','')::uuid, notes = nullif(p->>'notes','')
     where id = p_id and org_id = p_org
    returning id into v_id;
    if v_id is null then raise exception 'item not found'; end if;
  end if;
  return v_id;
end $$;

create or replace function delete_compliance_item(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_org uuid := (select org_id from compliance_items where id = p_id);
begin
  if v_org is null then raise exception 'item not found'; end if;
  if not has_role(v_org,'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  delete from compliance_items where id = p_id;
end $$;

-- ---------------------------------------------------------------------
-- MAINTENANCE SCHEDULES
-- ---------------------------------------------------------------------

-- One row per active schedule on a unit in service. status: no_history | overdue | due_soon | ok.
-- Whichever comes first (miles or days) decides.
create or replace function maintenance_due(p_org uuid, p_asset uuid default null, p_today date default null)
returns table (schedule_id uuid, asset_id uuid, unit text, asset_kind text, name text,
               every_miles int, every_days int, last_done_on date, last_done_miles int,
               current_miles int, next_due_on date, next_due_miles int,
               days_left int, miles_left int, status text, open_work_order text)
language plpgsql stable security definer set search_path = public as $$
declare v_today date := coalesce(p_today, _org_today(p_org));
begin
  if not has_role(p_org,'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return query
  with s as (
    select m.*, a.unit_number, a.kind::text kind, _asset_miles(a.id) cur,
           (m.last_done_on + m.every_days) nd,
           (m.last_done_miles + m.every_miles) nm
      from maintenance_schedules m join assets a on a.id = m.asset_id
     where m.org_id = p_org and m.active and a.archived_at is null and a.status <> 'inactive'
       and (p_asset is null or m.asset_id = p_asset)
  ), t as (
    select s.*, (s.nd - v_today)::int dl, (s.nm - s.cur)::int ml from s
  )
  select t.id, t.asset_id, 'Unit ' || t.unit_number, t.kind, t.name,
         t.every_miles, t.every_days, t.last_done_on, t.last_done_miles,
         t.cur, t.nd, t.nm, t.dl, t.ml,
         case when t.dl is null and t.ml is null then 'no_history'
              when t.dl < 0 or t.ml < 0 then 'overdue'
              when t.dl <= t.remind_days or t.ml <= t.remind_miles then 'due_soon'
              else 'ok' end,
         (select w.number from work_orders w
           where w.org_id = p_org and w.status = 'open' and t.id = any(w.schedule_ids)
           order by w.opened_on limit 1)
    from t
   order by case when t.dl < 0 or t.ml < 0 then 0
                 when t.dl <= t.remind_days or t.ml <= t.remind_miles then 1
                 when t.dl is null and t.ml is null then 2 else 3 end,
            least(coalesce(t.dl, 99999), coalesce(t.ml / 100, 99999)), t.unit_number, t.name;
end $$;

create or replace function save_schedule(p_org uuid, p_id uuid, p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_ast uuid := nullif(p->>'asset_id','')::uuid;
  v_mi  int := nullif(p->>'every_miles','')::int;
  v_dy  int := nullif(p->>'every_days','')::int;
  v_id  uuid;
begin
  if not has_role(p_org,'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_ast is null then raise exception 'pick a truck or trailer'; end if;
  perform _check_refs(p_org, v_ast, null, null);
  if coalesce(trim(p->>'name'),'') = '' then raise exception 'give it a name, like Oil change'; end if;
  if v_mi is null and v_dy is null then raise exception 'set every how many miles or days'; end if;
  if (v_mi is not null and v_mi <= 0) or (v_dy is not null and v_dy <= 0) then
    raise exception 'miles and days must be more than zero';
  end if;

  if p_id is null then
    insert into maintenance_schedules (org_id, asset_id, name, every_miles, every_days, last_done_on,
                                       last_done_miles, remind_miles, remind_days, active, notes)
    values (p_org, v_ast, trim(p->>'name'), v_mi, v_dy, nullif(p->>'last_done_on','')::date,
            nullif(p->>'last_done_miles','')::int, coalesce(nullif(p->>'remind_miles','')::int, 1000),
            coalesce(nullif(p->>'remind_days','')::int, 14), coalesce((p->>'active')::boolean, true),
            nullif(p->>'notes',''))
    returning id into v_id;
  else
    update maintenance_schedules set asset_id = v_ast, name = trim(p->>'name'), every_miles = v_mi, every_days = v_dy,
           last_done_on = nullif(p->>'last_done_on','')::date, last_done_miles = nullif(p->>'last_done_miles','')::int,
           remind_miles = coalesce(nullif(p->>'remind_miles','')::int, 1000),
           remind_days = coalesce(nullif(p->>'remind_days','')::int, 14),
           active = coalesce((p->>'active')::boolean, true), notes = nullif(p->>'notes','')
     where id = p_id and org_id = p_org
    returning id into v_id;
    if v_id is null then raise exception 'schedule not found'; end if;
  end if;
  return v_id;
end $$;

create or replace function delete_schedule(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare v_org uuid := (select org_id from maintenance_schedules where id = p_id);
begin
  if v_org is null then raise exception 'schedule not found'; end if;
  if not has_role(v_org,'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update work_orders set schedule_ids = array_remove(schedule_ids, p_id)
   where org_id = v_org and p_id = any(schedule_ids);
  delete from maintenance_schedules where id = p_id;
end $$;

-- ---------------------------------------------------------------------
-- WORK ORDERS
-- ---------------------------------------------------------------------

-- Create or edit an open work order. Closed ones are frozen.
create or replace function save_work_order(p_org uuid, p_id uuid, p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_ast  uuid := nullif(p->>'asset_id','')::uuid;
  v_sch  uuid[] := coalesce((select array_agg(distinct x::uuid) from jsonb_array_elements_text(coalesce(p->'schedule_ids','[]'::jsonb)) x), '{}');
  v_old  work_orders;
  v_id   uuid;
begin
  if not has_role(p_org,'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_id is not null then
    select * into v_old from work_orders where id = p_id and org_id = p_org;
    if not found then raise exception 'work order not found'; end if;
    if v_old.status = 'closed' then raise exception 'work order is closed'; end if;
  end if;
  if v_ast is null then raise exception 'pick a truck or trailer'; end if;
  perform _check_refs(p_org, v_ast, null, null);
  if exists (select 1 from unnest(v_sch) s
              where not exists (select 1 from maintenance_schedules m where m.id = s and m.org_id = p_org and m.asset_id = v_ast)) then
    raise exception 'schedule is not on this unit';
  end if;
  if coalesce((p->>'labor_cents')::bigint,0) < 0 or coalesce((p->>'parts_cents')::bigint,0) < 0
     or coalesce((p->>'other_cents')::bigint,0) < 0 then
    raise exception 'amounts cannot be negative';
  end if;
  if nullif(p->>'document_id','') is not null
     and not exists (select 1 from documents where id = (p->>'document_id')::uuid and org_id = p_org) then
    raise exception 'document not in org';
  end if;

  if p_id is null then
    insert into work_orders (org_id, number, asset_id, opened_on, odometer_miles, vendor, description,
                             labor_cents, parts_cents, other_cents, schedule_ids, document_id, created_by)
    values (p_org, next_number(p_org, 'work_order', 'WO-'), v_ast,
            coalesce(nullif(p->>'opened_on','')::date, _org_today(p_org)),
            nullif(p->>'odometer_miles','')::int, nullif(p->>'vendor',''), nullif(p->>'description',''),
            coalesce((p->>'labor_cents')::bigint,0), coalesce((p->>'parts_cents')::bigint,0),
            coalesce((p->>'other_cents')::bigint,0), v_sch, nullif(p->>'document_id','')::uuid, _my_member(p_org))
    returning id into v_id;
  else
    update work_orders set asset_id = v_ast,
           opened_on = coalesce(nullif(p->>'opened_on','')::date, opened_on),
           odometer_miles = nullif(p->>'odometer_miles','')::int, vendor = nullif(p->>'vendor',''),
           description = nullif(p->>'description',''),
           labor_cents = coalesce((p->>'labor_cents')::bigint,0), parts_cents = coalesce((p->>'parts_cents')::bigint,0),
           other_cents = coalesce((p->>'other_cents')::bigint,0), schedule_ids = v_sch,
           document_id = nullif(p->>'document_id','')::uuid
     where id = p_id
    returning id into v_id;
  end if;
  return v_id;
end $$;

-- Close: freeze the order, reset the schedules it covered, raise the unit's odometer,
-- and (optionally) post the bill as a repairs expense on the unit.
create or replace function close_work_order(p_id uuid, p_closed_on date default null, p_odometer int default null,
                                            p_make_expense boolean default false) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  w     work_orders;
  v_on  date;
  v_odo int;
  v_exp uuid;
begin
  select * into w from work_orders where id = p_id for update;
  if not found then raise exception 'work order not found'; end if;
  if not has_role(w.org_id,'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if w.status = 'closed' then raise exception 'work order is already closed'; end if;
  v_on  := coalesce(p_closed_on, _org_today(w.org_id));
  v_odo := coalesce(p_odometer, w.odometer_miles);
  if v_on < w.opened_on then raise exception 'closed day is before the opened day'; end if;
  if v_odo is not null and v_odo < 0 then raise exception 'odometer cannot be negative'; end if;
  if p_make_expense and w.total_cents <= 0 then raise exception 'enter the bill amount before posting an expense'; end if;

  update maintenance_schedules
     set last_done_on = v_on, last_done_miles = coalesce(v_odo, last_done_miles)
   where org_id = w.org_id and id = any(w.schedule_ids);
  if v_odo is not null then
    update assets set odometer_miles = greatest(coalesce(odometer_miles, 0), v_odo) where id = w.asset_id;
  end if;

  if p_make_expense then
    insert into expenses (org_id, category, description, vendor, amount_cents, spent_on, asset_id, created_by)
    values (w.org_id, 'repairs', w.number || coalesce(': ' || w.description, ''), w.vendor, w.total_cents, v_on,
            w.asset_id, _my_member(w.org_id))
    returning id into v_exp;
  end if;

  update work_orders set status = 'closed', closed_on = v_on, odometer_miles = v_odo,
         expense_id = coalesce(v_exp, expense_id)
   where id = p_id;
  return v_exp;
end $$;

create or replace function delete_work_order(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare w work_orders;
begin
  select * into w from work_orders where id = p_id;
  if not found then raise exception 'work order not found'; end if;
  if not has_role(w.org_id,'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if w.status = 'closed' then raise exception 'closed work orders are kept for the truck''s history'; end if;
  delete from work_orders where id = p_id;
end $$;

-- ---------------------------------------------------------------------
-- GRANTS
-- ---------------------------------------------------------------------
revoke execute on function _org_today(uuid) from public;
revoke execute on function _asset_miles(uuid) from public;
revoke execute on function compliance_due(uuid, int, date) from public;
revoke execute on function save_compliance_item(uuid, uuid, jsonb) from public;
revoke execute on function delete_compliance_item(uuid) from public;
revoke execute on function maintenance_due(uuid, uuid, date) from public;
revoke execute on function save_schedule(uuid, uuid, jsonb) from public;
revoke execute on function delete_schedule(uuid) from public;
revoke execute on function save_work_order(uuid, uuid, jsonb) from public;
revoke execute on function close_work_order(uuid, date, int, boolean) from public;
revoke execute on function delete_work_order(uuid) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function _org_today(uuid) from anon;
    revoke execute on function _asset_miles(uuid) from anon;
    revoke execute on function compliance_due(uuid, int, date) from anon;
    revoke execute on function save_compliance_item(uuid, uuid, jsonb) from anon;
    revoke execute on function delete_compliance_item(uuid) from anon;
    revoke execute on function maintenance_due(uuid, uuid, date) from anon;
    revoke execute on function save_schedule(uuid, uuid, jsonb) from anon;
    revoke execute on function delete_schedule(uuid) from anon;
    revoke execute on function save_work_order(uuid, uuid, jsonb) from anon;
    revoke execute on function close_work_order(uuid, date, int, boolean) from anon;
    revoke execute on function delete_work_order(uuid) from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function compliance_due(uuid, int, date) to authenticated;
    grant execute on function save_compliance_item(uuid, uuid, jsonb) to authenticated;
    grant execute on function delete_compliance_item(uuid) to authenticated;
    grant execute on function maintenance_due(uuid, uuid, date) to authenticated;
    grant execute on function save_schedule(uuid, uuid, jsonb) to authenticated;
    grant execute on function delete_schedule(uuid) to authenticated;
    grant execute on function save_work_order(uuid, uuid, jsonb) to authenticated;
    grant execute on function close_work_order(uuid, date, int, boolean) to authenticated;
    grant execute on function delete_work_order(uuid) to authenticated;
  end if;
end $$;
