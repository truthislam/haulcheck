-- =====================================================================
-- Row Level Security — run AFTER schema.sql. Supabase: auth.uid() exists.
--
-- Access model
--   owner/admin       : everything in their org
--   accountant        : everything; the only non-admin role that can write money tables
--   dispatcher        : ops tables read/write, money tables read-only
--   maintenance       : assets/expenses/documents; read the rest of ops
--   driver            : only their own loads, docs, settlements, messages
-- The service role (backend jobs, AI extraction worker) bypasses RLS.
-- =====================================================================

-- ---------- helpers (security definer so policies don't recurse on members)
create or replace function app_role(p_org uuid) returns member_role
language sql stable security definer set search_path = public as $$
  select role from members
   where org_id = p_org and user_id = auth.uid() and archived_at is null
$$;

create or replace function has_role(p_org uuid, variadic p_roles member_role[]) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(app_role(p_org) = any(p_roles), false)
$$;

-- driver row(s) belonging to the logged-in user
create or replace function my_driver_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select d.id from drivers d join members m on m.id = d.member_id
   where m.user_id = auth.uid() and m.archived_at is null and d.archived_at is null
$$;

create or replace function driver_on_load(p_load uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from load_drivers ld
                  where ld.load_id = p_load and ld.driver_id in (select my_driver_ids()))
$$;

-- ---------- enable RLS everywhere
do $$
declare t text;
begin
  foreach t in array array[
    'organizations','members','drivers','assets','asset_assignments','customers','locations',
    'org_counters','loads','load_stops','stop_events','load_drivers','load_status_history',
    'documents','document_extractions','charge_types','load_charges','pay_profiles','pay_rules',
    'recurring_items','pay_schedules','settlements','settlement_lines','expenses','fuel_purchases',
    'load_state_miles','invoices','invoice_lines','payments_received','payment_applications',
    'location_pings','messages','audit_log']
  loop
    execute format('alter table %I enable row level security', t);
  end loop;
end $$;

-- ---------- organizations & members
create policy org_read  on organizations for select using (app_role(id) is not null);
create policy org_write on organizations for update using (has_role(id, 'owner','admin'));

create policy members_read  on members for select using (app_role(org_id) is not null);
create policy members_write on members for all
  using (has_role(org_id, 'owner','admin')) with check (has_role(org_id, 'owner','admin'));

-- ---------- staff policies, generated
-- ops tables: owner/admin/dispatcher/accountant read+write; maintenance read
do $$
declare t text;
begin
  foreach t in array array[
    'drivers','customers','locations','loads','load_stops','stop_events','load_drivers',
    'load_status_history','documents','document_extractions','load_charges','load_state_miles',
    'location_pings','messages','asset_assignments']
  loop
    execute format($f$
      create policy staff_rw on %1$I for all
        using (has_role(org_id,'owner','admin','dispatcher','accountant'))
        with check (has_role(org_id,'owner','admin','dispatcher','accountant'));
      create policy maint_r on %1$I for select using (has_role(org_id,'maintenance'));
    $f$, t);
  end loop;

  -- equipment & spend: maintenance can write too
  foreach t in array array['assets','expenses','fuel_purchases'] loop
    execute format($f$
      create policy staff_rw on %1$I for all
        using (has_role(org_id,'owner','admin','dispatcher','accountant','maintenance'))
        with check (has_role(org_id,'owner','admin','dispatcher','accountant','maintenance'));
    $f$, t);
  end loop;

  -- money tables: dispatcher reads, only owner/admin/accountant write
  foreach t in array array[
    'charge_types','pay_profiles','pay_rules','recurring_items','pay_schedules','settlements',
    'settlement_lines','invoices','invoice_lines','payments_received','payment_applications']
  loop
    execute format($f$
      create policy money_rw on %1$I for all
        using (has_role(org_id,'owner','admin','accountant'))
        with check (has_role(org_id,'owner','admin','accountant'));
      create policy money_r on %1$I for select using (has_role(org_id,'dispatcher'));
    $f$, t);
  end loop;
end $$;

-- counters are only touched through next_number() — run it as definer
alter function next_number(uuid, text, text) security definer set search_path = public;
create policy counters_none on org_counters for select using (false);

-- audit log: admins read, nobody edits (inserts come from triggers/service role)
create policy audit_read on audit_log for select using (has_role(org_id, 'owner','admin'));

-- ---------- driver policies
create policy drv_self on drivers for select
  using (id in (select my_driver_ids()));

create policy drv_loads on loads for select
  using (has_role(org_id,'driver') and driver_on_load(id) and status <> 'draft');

-- drivers move status forward from the app (transition rules enforced in API)
create policy drv_loads_status on loads for update
  using (has_role(org_id,'driver') and driver_on_load(id))
  with check (has_role(org_id,'driver') and driver_on_load(id));

create policy drv_stops on load_stops for select
  using (has_role(org_id,'driver') and driver_on_load(load_id));
create policy drv_stops_upd on load_stops for update
  using (has_role(org_id,'driver') and driver_on_load(load_id));

create policy drv_load_drivers on load_drivers for select
  using (has_role(org_id,'driver') and driver_id in (select my_driver_ids()));
create policy drv_load_drivers_accept on load_drivers for update
  using (has_role(org_id,'driver') and driver_id in (select my_driver_ids()));

create policy drv_events on stop_events for all
  using (has_role(org_id,'driver') and driver_on_load(load_id))
  with check (has_role(org_id,'driver') and driver_on_load(load_id));

create policy drv_docs_r on documents for select
  using (has_role(org_id,'driver') and visible_to_driver
         and (driver_on_load(load_id) or driver_id in (select my_driver_ids())));
create policy drv_docs_w on documents for insert
  with check (has_role(org_id,'driver')
              and (driver_on_load(load_id) or driver_id in (select my_driver_ids())));

create policy drv_pings on location_pings for insert
  with check (has_role(org_id,'driver') and driver_id in (select my_driver_ids()));

create policy drv_msgs on messages for all
  using (has_role(org_id,'driver') and driver_id in (select my_driver_ids()))
  with check (has_role(org_id,'driver') and driver_id in (select my_driver_ids()));

create policy drv_fuel on fuel_purchases for all
  using (has_role(org_id,'driver') and driver_id in (select my_driver_ids()))
  with check (has_role(org_id,'driver') and driver_id in (select my_driver_ids()));

create policy drv_exp on expenses for all
  using (has_role(org_id,'driver') and driver_id in (select my_driver_ids())
         and settled_line_id is null)
  with check (has_role(org_id,'driver') and driver_id in (select my_driver_ids()));

-- drivers see their statements once approved — never drafts
create policy drv_settlements on settlements for select
  using (has_role(org_id,'driver') and driver_id in (select my_driver_ids())
         and status in ('approved','paid'));
create policy drv_settlement_lines on settlement_lines for select
  using (has_role(org_id,'driver') and exists (
    select 1 from settlements s where s.id = settlement_id
       and s.driver_id in (select my_driver_ids()) and s.status in ('approved','paid')));

-- the profit view must respect the caller's RLS
alter view load_profit set (security_invoker = true);
alter view money_ledger set (security_invoker = true);
alter view ifta_quarterly set (security_invoker = true);
