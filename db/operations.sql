-- =====================================================================
-- Haulcheck operations and role isolation migration
-- Run AFTER brokerage.sql (20th SQL file in load order).
--
-- Covers:
--   1. Per-member custom permission overrides (`members.permission_overrides`),
--      strict dispatcher money isolation in RLS + RPCs, `Users & Roles` RPCs,
--      and dispatcher self-only commission (`dispatcher_my_commission`).
--   2. Driver / Owner-Operator dispatch blocking (`drivers.dispatch_blocked`)
--      and out-of-service truck / blocked driver triggers on dispatch.
--   3. Extended Org Settings (logo data URL, invoice colors, branded tracking
--      color & tagline, factoring fee % included in profit math, QBO GL map).
--   4. Branded public tracking page (`public_tracking`).
--   5. Alert acknowledgement workflow (`require_ack`, `acknowledge_alert`,
--      `alert_acks`).
--   6. Contacts import from loads + per-customer loads/revenue stats +
--      `load_board_searches` table (with org_id + RLS).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. SCHEMA EXTENSIONS
-- ---------------------------------------------------------------------
alter table members
  add column if not exists permission_overrides jsonb not null default '{}'::jsonb;

alter table drivers
  add column if not exists terminal text;
alter table drivers
  add column if not exists haul_scope text;
alter table drivers
  drop constraint if exists drivers_haul_scope_check;
alter table drivers
  add constraint drivers_haul_scope_check
  check (haul_scope is null or haul_scope in ('local', 'regional', 'otr'));
alter table drivers
  add column if not exists dispatch_blocked boolean not null default false;
alter table drivers
  add column if not exists block_reason text;
alter table drivers
  add column if not exists blocked_at timestamptz;
alter table drivers
  add column if not exists dispatcher_member_id uuid references members(id) on delete set null;

alter table messages
  add column if not exists require_ack boolean not null default false;
alter table messages
  add column if not exists acknowledged_at timestamptz;

alter table org_integrations
  drop constraint if exists org_integrations_provider_check;
alter table org_integrations
  add constraint org_integrations_provider_check
  check (provider in (
    'quickbooks','xero','motive','samsara',
    'efs','wex','comdata','tcs','gmail','outlook','stripe','truckstop','dat'
  ));

create table if not exists load_board_searches (
  id                  uuid primary key default gen_random_uuid(),
  org_id              uuid not null references organizations(id) on delete cascade,
  name                text not null,
  origin_state        text,
  dest_state          text,
  equipment_type      equipment_type,
  min_rate_cents      bigint,
  max_deadhead_miles  int,
  created_by          uuid references members(id) on delete set null,
  created_at          timestamptz not null default now()
);

create index if not exists load_board_searches_org_idx
  on load_board_searches (org_id, created_at desc);

alter table load_board_searches enable row level security;

drop policy if exists staff_rw on load_board_searches;
create policy staff_rw on load_board_searches for all
  using (has_role(org_id, 'owner', 'admin', 'dispatcher'))
  with check (has_role(org_id, 'owner', 'admin', 'dispatcher'));

-- ---------------------------------------------------------------------
-- 2. UPDATED VIEWS (factoring fee deducted from load profit when set)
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
                else 0 end
         - round(
             (l.linehaul_cents + l.fuel_surcharge_cents
               + coalesce((select sum(amount_cents) from load_charges c
                            where c.load_id = l.id and c.party = 'customer'), 0))::numeric
             * coalesce(nullif(o.settings->'factoring'->>'fee_pct', '')::numeric, 0)
           )::bigint) as margin_cents,
       l.dispatch_mode,
       round(
         (l.linehaul_cents + l.fuel_surcharge_cents
           + coalesce((select sum(amount_cents) from load_charges c
                        where c.load_id = l.id and c.party = 'customer'), 0))::numeric
         * coalesce(nullif(o.settings->'factoring'->>'fee_pct', '')::numeric, 0)
       )::bigint as factoring_fee_cents
  from loads l
  join organizations o on o.id = l.org_id;

-- ---------------------------------------------------------------------
-- 3. FINE-GRAINED ROLE PERMISSIONS & DISPATCHER MONEY ISOLATION
-- ---------------------------------------------------------------------
create or replace function default_role_permissions(p_role member_role)
returns jsonb
language sql immutable set search_path = public as $$
  select case p_role
    when 'owner' then jsonb_build_object(
      'view_loads', true, 'edit_loads', true, 'dispatch', true,
      'view_customers', true, 'view_carriers', true, 'view_fleet', true,
      'view_drivers', true, 'manage_compliance', true, 'manage_messages', true,
      'manage_tracking', true, 'view_reports', true, 'view_own_commission', true,
      'view_money', true, 'manage_billing', true, 'manage_settlements', true,
      'manage_expenses', true, 'manage_team', true, 'manage_settings', true,
      'manage_plan_billing', true
    )
    when 'admin' then jsonb_build_object(
      'view_loads', true, 'edit_loads', true, 'dispatch', true,
      'view_customers', true, 'view_carriers', true, 'view_fleet', true,
      'view_drivers', true, 'manage_compliance', true, 'manage_messages', true,
      'manage_tracking', true, 'view_reports', true, 'view_own_commission', true,
      'view_money', true, 'manage_billing', true, 'manage_settlements', true,
      'manage_expenses', true, 'manage_team', true, 'manage_settings', true,
      'manage_plan_billing', false
    )
    when 'dispatcher' then jsonb_build_object(
      'view_loads', true, 'edit_loads', true, 'dispatch', true,
      'view_customers', true, 'view_carriers', true, 'view_fleet', true,
      'view_drivers', true, 'manage_compliance', true, 'manage_messages', true,
      'manage_tracking', true, 'view_reports', true, 'view_own_commission', true,
      'view_money', false, 'manage_billing', false, 'manage_settlements', false,
      'manage_expenses', false, 'manage_team', false, 'manage_settings', false,
      'manage_plan_billing', false
    )
    when 'accountant' then jsonb_build_object(
      'view_loads', true, 'edit_loads', false, 'dispatch', false,
      'view_customers', true, 'view_carriers', true, 'view_fleet', true,
      'view_drivers', true, 'manage_compliance', true, 'manage_messages', true,
      'manage_tracking', false, 'view_reports', true, 'view_own_commission', true,
      'view_money', true, 'manage_billing', true, 'manage_settlements', true,
      'manage_expenses', true, 'manage_team', false, 'manage_settings', false,
      'manage_plan_billing', false
    )
    when 'maintenance' then jsonb_build_object(
      'view_loads', false, 'edit_loads', false, 'dispatch', false,
      'view_customers', false, 'view_carriers', false, 'view_fleet', true,
      'view_drivers', false, 'manage_compliance', true, 'manage_messages', false,
      'manage_tracking', false, 'view_reports', false, 'view_own_commission', false,
      'view_money', false, 'manage_billing', false, 'manage_settlements', false,
      'manage_expenses', true, 'manage_team', false, 'manage_settings', false,
      'manage_plan_billing', false
    )
    else jsonb_build_object(
      'view_loads', false, 'edit_loads', false, 'dispatch', false,
      'view_customers', false, 'view_carriers', false, 'view_fleet', false,
      'view_drivers', false, 'manage_compliance', false, 'manage_messages', false,
      'manage_tracking', false, 'view_reports', false, 'view_own_commission', false,
      'view_money', false, 'manage_billing', false, 'manage_settlements', false,
      'manage_expenses', false, 'manage_team', false, 'manage_settings', false,
      'manage_plan_billing', false
    )
  end
$$;

create or replace function has_perm(p_org uuid, p_perm text)
returns boolean
language plpgsql stable security definer set search_path = public as $$
declare
  m members;
  base jsonb;
begin
  select * into m from members
   where org_id = p_org and user_id = auth.uid() and archived_at is null
   limit 1;
  if m.id is null then return false; end if;
  if m.role = 'owner' then return true; end if;
  if m.permission_overrides ? p_perm
     and jsonb_typeof(m.permission_overrides -> p_perm) = 'boolean' then
    return (m.permission_overrides ->> p_perm)::boolean;
  end if;
  base := default_role_permissions(m.role);
  return coalesce((base ->> p_perm)::boolean, false);
end $$;

create or replace function member_permissions(p_org uuid)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  m members;
  base jsonb;
  ovr jsonb;
begin
  select * into m from members
   where org_id = p_org and user_id = auth.uid() and archived_at is null
   limit 1;
  if m.id is null then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  base := default_role_permissions(m.role);
  ovr := case when m.role = 'owner' then '{}'::jsonb else coalesce(m.permission_overrides, '{}'::jsonb) end;
  return jsonb_build_object(
    'member_id', m.id,
    'role', m.role,
    'permissions', base || ovr,
    'overrides', ovr
  );
end $$;

create or replace function save_member_permissions(p_member uuid, p_overrides jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_target members;
  v_actor members;
  v_clean jsonb := '{}'::jsonb;
  k text;
  v jsonb;
  v_allowed text[] := array[
    'view_loads', 'edit_loads', 'dispatch', 'view_customers', 'view_carriers',
    'view_fleet', 'view_drivers', 'manage_compliance', 'manage_messages',
    'manage_tracking', 'view_reports', 'view_own_commission', 'view_money',
    'manage_billing', 'manage_settlements', 'manage_expenses', 'manage_team',
    'manage_settings', 'manage_plan_billing'
  ];
begin
  select * into v_target from members where id = p_member and archived_at is null;
  if v_target.id is null then
    raise exception 'member not found';
  end if;
  if not has_perm(v_target.org_id, 'manage_team') and not has_role(v_target.org_id, 'owner', 'admin') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into v_actor from members
   where org_id = v_target.org_id and user_id = auth.uid() and archived_at is null limit 1;
  if v_target.role = 'owner' then
    raise exception 'owner always has all permissions';
  end if;
  if v_target.role = 'admin' and v_actor.role <> 'owner' then
    raise exception 'only an owner can customize an admin';
  end if;

  for k, v in select * from jsonb_each(coalesce(p_overrides, '{}'::jsonb)) loop
    if not (k = any(v_allowed)) then
      raise exception 'unknown permission: %', k using errcode = '22023';
    end if;
    if k = 'manage_plan_billing' and v_actor.role <> 'owner' then
      raise exception 'only the owner can grant plan billing access' using errcode = '42501';
    end if;
    if jsonb_typeof(v) = 'boolean' then
      v_clean := v_clean || jsonb_build_object(k, v);
    end if;
  end loop;

  update members set permission_overrides = v_clean where id = p_member;

  insert into audit_log (org_id, actor_id, entity, entity_id, action, diff)
  values (v_target.org_id, auth.uid(), 'member', p_member, 'permissions_updated',
          jsonb_build_object('role', v_target.role, 'overrides', v_clean));

  return jsonb_build_object(
    'member_id', p_member,
    'role', v_target.role,
    'overrides', v_clean,
    'permissions', default_role_permissions(v_target.role) || v_clean
  );
end $$;

create or replace function team_roster(p_org uuid)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not has_perm(p_org, 'manage_team') and not has_role(p_org, 'owner', 'admin') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id,
      'user_id', m.user_id,
      'role', m.role,
      'first_name', m.first_name,
      'last_name', m.last_name,
      'phone', m.phone,
      'joined_at', m.joined_at,
      'pay_profile_id', m.pay_profile_id,
      'pay_profile_name', pp.name,
      'overrides', coalesce(m.permission_overrides, '{}'::jsonb),
      'permissions', default_role_permissions(m.role) || case when m.role = 'owner' then '{}'::jsonb else coalesce(m.permission_overrides, '{}'::jsonb) end
    ) order by case m.role when 'owner' then 0 when 'admin' then 1 when 'dispatcher' then 2 when 'accountant' then 3 when 'maintenance' then 4 else 5 end, m.first_name, m.last_name), '[]'::jsonb)
    from members m
    left join pay_profiles pp on pp.id = m.pay_profile_id
    where m.org_id = p_org and m.archived_at is null and m.role <> 'driver'
  );
end $$;

create or replace function dispatcher_my_commission(p_org uuid)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  m members;
  v_can_money boolean;
  v_rules jsonb;
  v_statements jsonb;
  v_pending jsonb;
  v_pct numeric := 0;
  v_flat bigint := 0;
begin
  select * into m from members
   where org_id = p_org and user_id = auth.uid() and archived_at is null limit 1;
  if m.id is null or m.role = 'driver' then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  v_can_money := has_perm(p_org, 'view_money');

  select coalesce(jsonb_agg(jsonb_build_object(
    'kind', r.kind, 'pct', r.pct, 'rate_cents', r.rate_cents, 'basis', r.pct_basis
  )), '[]'::jsonb) into v_rules
    from pay_rules r where r.pay_profile_id = m.pay_profile_id
      and (r.effective_to is null or r.effective_to >= current_date);

  select coalesce(max(r.pct) filter (where r.kind in ('commission_pct', 'revenue_pct')), 0),
         coalesce(max(r.rate_cents) filter (where r.kind = 'flat_per_load'), 0)
    into v_pct, v_flat
    from pay_rules r where r.pay_profile_id = m.pay_profile_id
      and (r.effective_to is null or r.effective_to >= current_date);

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', s.id,
    'number', s.number,
    'status', s.status,
    'period_start', s.period_start,
    'period_end', s.period_end,
    'gross_cents', s.gross_cents,
    'deduction_cents', s.deduction_cents,
    'net_cents', s.net_cents,
    'paid_at', s.paid_at,
    'lines', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', sl.id,
      'description', sl.description,
      'amount_cents', sl.amount_cents,
      'direction', sl.direction,
      'load_number', l.load_number,
      'note', case when v_can_money then sl.calc_trace->>'text' else null end
    ) order by sl.id), '[]'::jsonb)
      from settlement_lines sl left join loads l on l.id = sl.load_id
      where sl.settlement_id = s.id)
  ) order by s.period_end desc), '[]'::jsonb) into v_statements
    from settlements s
   where s.org_id = p_org and s.member_id = m.id and s.status <> 'void';

  select coalesce(jsonb_agg(jsonb_build_object(
    'load_id', l.id,
    'load_number', l.load_number,
    'status', l.status,
    'earned_on', l.earned_on,
    'estimated_commission_cents',
      case when v_flat > 0 then v_flat
           when v_pct > 0 then round(l.linehaul_cents * v_pct)::bigint
           else 0::bigint end
  ) order by l.created_at desc), '[]'::jsonb) into v_pending
    from loads l
   where l.org_id = p_org and l.dispatcher_id = m.id and l.status not in ('draft', 'cancelled')
     and not exists (
       select 1 from settlement_lines sl join settlements s on s.id = sl.settlement_id
        where sl.load_id = l.id and s.member_id = m.id and s.status <> 'void'
     );

  return jsonb_build_object(
    'member_id', m.id,
    'role', m.role,
    'has_pay_profile', m.pay_profile_id is not null,
    'rules', v_rules,
    'statements', v_statements,
    'pending_loads', v_pending
  );
end $$;

-- Update RLS policies on money tables + recurring_expenses + load_charges so
-- default dispatchers cannot read raw money tables via REST unless granted view_money.
do $$
declare t text;
begin
  foreach t in array array[
    'charge_types', 'pay_profiles', 'pay_rules', 'recurring_items', 'pay_schedules',
    'settlements', 'settlement_lines', 'invoices', 'invoice_lines',
    'payments_received', 'payment_applications'
  ] loop
    execute format('drop policy if exists money_r on %I', t);
    execute format('create policy money_r on %1$I for select using (has_perm(org_id, ''view_money''))', t);
  end loop;
end $$;

drop policy if exists money_r on recurring_expenses;
create policy money_r on recurring_expenses for select
  using (has_perm(org_id, 'view_money') or has_role(org_id, 'maintenance'));

drop policy if exists staff_rw on load_charges;
drop policy if exists maint_r on load_charges;
drop policy if exists lc_rw on load_charges;
drop policy if exists lc_r on load_charges;
create policy lc_rw on load_charges for all
  using (has_role(org_id, 'owner', 'admin', 'accountant') or has_perm(org_id, 'view_money'))
  with check (has_role(org_id, 'owner', 'admin', 'accountant') or has_perm(org_id, 'view_money'));

-- ---------------------------------------------------------------------
-- 4. DRIVER / OWNER-OPERATOR BLOCKING & OOS TRUCK ENFORCEMENT
-- ---------------------------------------------------------------------
create or replace function set_driver_dispatch_block(
  p_driver uuid, p_blocked boolean, p_reason text default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  d drivers;
  v_reason text := nullif(trim(coalesce(p_reason, '')), '');
begin
  select * into d from drivers where id = p_driver and archived_at is null;
  if d.id is null then raise exception 'driver not found'; end if;
  if not has_perm(d.org_id, 'dispatch') and not has_role(d.org_id, 'owner', 'admin') then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  update drivers set
    dispatch_blocked = coalesce(p_blocked, false),
    block_reason = case when coalesce(p_blocked, false) then coalesce(v_reason, 'Blocked from dispatch') else null end,
    blocked_at = case when coalesce(p_blocked, false) then now() else null end
   where id = p_driver;

  insert into audit_log (org_id, actor_id, entity, entity_id, action, diff)
  values (d.org_id, auth.uid(), 'driver', p_driver,
          case when coalesce(p_blocked, false) then 'dispatch_block' else 'dispatch_unblock' end,
          jsonb_build_object('driver_name', trim(d.first_name || ' ' || coalesce(d.last_name, '')),
                             'employment_type', d.employment_type,
                             'reason', v_reason));

  return jsonb_build_object(
    'driver_id', p_driver,
    'dispatch_blocked', coalesce(p_blocked, false),
    'block_reason', case when coalesce(p_blocked, false) then coalesce(v_reason, 'Blocked from dispatch') else null end
  );
end $$;

create or replace function _guard_load_drivers_dispatch()
returns trigger language plpgsql as $$
declare
  d record;
  a record;
begin
  if new.rejected_at is not null then
    return new;
  end if;
  select first_name, last_name, dispatch_blocked, block_reason, archived_at
    into d from drivers where id = new.driver_id;
  if d.archived_at is not null then
    raise exception 'driver % is archived', trim(d.first_name || ' ' || coalesce(d.last_name, ''));
  end if;
  if coalesce(d.dispatch_blocked, false) then
    raise exception 'driver % is blocked from dispatch (%)',
      trim(d.first_name || ' ' || coalesce(d.last_name, '')),
      coalesce(d.block_reason, 'blocked');
  end if;
  if new.truck_id is not null then
    select unit_number, status into a from assets where id = new.truck_id;
    if a.status = 'out_of_service' then
      raise exception 'truck % is out of service', a.unit_number;
    end if;
  end if;
  return new;
end $$;

drop trigger if exists guard_load_drivers_dispatch on load_drivers;
create trigger guard_load_drivers_dispatch
  before insert or update on load_drivers
  for each row execute function _guard_load_drivers_dispatch();

create or replace function _guard_load_truck_dispatch()
returns trigger language plpgsql as $$
declare a record;
begin
  if new.truck_id is not null and (tg_op = 'INSERT' or new.truck_id is distinct from old.truck_id) then
    select unit_number, status into a from assets where id = new.truck_id;
    if a.status = 'out_of_service' then
      raise exception 'truck % is out of service', a.unit_number;
    end if;
  end if;
  return new;
end $$;

drop trigger if exists guard_load_truck_dispatch on loads;
create trigger guard_load_truck_dispatch
  before insert or update on loads
  for each row execute function _guard_load_truck_dispatch();

create or replace function copilot_find_drivers(
  p_org uuid, p_start timestamptz, p_end timestamptz default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_res jsonb;
begin
  if not has_perm(p_org, 'dispatch') and not has_role(p_org, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  with win as (
    select tstzrange(p_start - interval '1 hour', coalesce(p_end, p_start) + interval '1 hour', '[]') rng
  ),
  busy as (
    select ld.driver_id,
           jsonb_agg(distinct l.load_number) loads,
           count(distinct l.id)::int cnt
      from load_drivers ld
      join loads l on l.id = ld.load_id
      join load_stops s on s.load_id = l.id
      cross join win
     where l.org_id = p_org and ld.rejected_at is null
       and l.status not in ('delivered','completed','cancelled','tonu')
     group by ld.driver_id, l.id, win.rng
    having tstzrange(min(coalesce(s.appt_start, s.appt_end)),
                     max(coalesce(s.appt_end, s.appt_start)) + interval '1 hour', '[]') && win.rng
  ),
  busy_agg as (
    select driver_id, coalesce(jsonb_agg(x), '[]') conflicts, count(*)::int conflict_count
      from busy b, jsonb_array_elements(b.loads) x
     group by driver_id
  ),
  comp as (
    select subject_id driver_id, count(*)::int overdue_cnt
      from compliance_due(p_org, 30)
     where subject_kind = 'driver' and status = 'overdue'
     group by subject_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'driver_id', d.id,
    'driver_name', trim(d.first_name || ' ' || coalesce(d.last_name,'')),
    'employment_type', d.employment_type,
    'terminal', d.terminal,
    'haul_scope', d.haul_scope,
    'phone', d.phone,
    'conflicts', coalesce(ba.conflicts, '[]'::jsonb),
    'conflict_count', coalesce(ba.conflict_count, 0),
    'truck', (select jsonb_build_object('id', a.id, 'unit_number', a.unit_number, 'status', a.status)
                from asset_assignments aa join assets a on a.id = aa.truck_id
               where aa.driver_id = d.id and aa.ends_on is null order by aa.starts_on desc limit 1),
    'compliance_overdue', coalesce(cp.overdue_cnt, 0)
  ) order by coalesce(ba.conflict_count, 0) asc, coalesce(cp.overdue_cnt, 0) asc, d.first_name), '[]') into v_res
  from drivers d
  left join busy_agg ba on ba.driver_id = d.id
  left join comp cp on cp.driver_id = d.id
  where d.org_id = p_org
    and d.archived_at is null
    and not coalesce(d.dispatch_blocked, false)
    and (d.termination_date is null or d.termination_date > current_date);
  return v_res;
end $$;

-- ---------------------------------------------------------------------
-- 5. EXTENDED ORG SETTINGS & BRANDED TRACKING PAGE
-- ---------------------------------------------------------------------
create or replace function save_org_settings(p_org uuid, p jsonb)
returns void
language plpgsql security definer set search_path = public as $$
declare
  pr jsonb := p->'profile';
  br jsonb := p->'branding';
  fc jsonb := p->'factoring';
  k text;
  n jsonb;
  v_next bigint;
  v_s jsonb;
  v_fc uuid;
  v_fee numeric;
  v_color text;
begin
  if not has_perm(p_org, 'manage_settings') and not has_role(p_org, 'owner', 'admin') then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  if pr is not null then
    if pr ? 'name' and coalesce(trim(pr->>'name'), '') = '' then raise exception 'company name required'; end if;
    if pr ? 'timezone' and not exists (select 1 from pg_timezone_names where name = pr->>'timezone') then
      raise exception 'unknown time zone';
    end if;
    if pr ? 'email' and nullif(trim(pr->>'email'), '') is not null
       and trim(pr->>'email') !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
      raise exception 'email looks wrong';
    end if;
    if pr ? 'ein' and nullif(trim(pr->>'ein'), '') is not null
       and trim(pr->>'ein') !~ '^\d{2}-?\d{7}$' then
      raise exception 'EIN must be 9 digits like 12-3456789' using errcode = '22023';
    end if;
    update organizations set
      ein        = case when pr ? 'ein' then nullif(left(regexp_replace(coalesce(pr->>'ein', ''), '[^0-9]', '', 'g'), 2) || '-' || substr(regexp_replace(coalesce(pr->>'ein', ''), '[^0-9]', '', 'g'), 3), '-') else ein end,
      name       = case when pr ? 'name' then trim(pr->>'name') else name end,
      legal_name = case when pr ? 'legal_name' then nullif(trim(pr->>'legal_name'), '') else legal_name end,
      mc_number  = case when pr ? 'mc_number' then nullif(trim(pr->>'mc_number'), '') else mc_number end,
      dot_number = case when pr ? 'dot_number' then nullif(trim(pr->>'dot_number'), '') else dot_number end,
      phone      = case when pr ? 'phone' then nullif(trim(pr->>'phone'), '') else phone end,
      email      = case when pr ? 'email' then nullif(trim(pr->>'email'), '')::citext else email end,
      address    = case when pr ? 'address' then nullif(pr->'address', 'null'::jsonb) else address end,
      timezone   = case when pr ? 'timezone' then pr->>'timezone' else timezone end,
      logo_path  = case when pr ? 'logo_path' then nullif(pr->>'logo_path', '') else logo_path end
     where id = p_org;
  end if;

  select coalesce(settings, '{}') into v_s from organizations where id = p_org;

  if p ? 'numbering' then
    for k, n in select * from jsonb_each(p->'numbering') loop
      if k not in ('load', 'invoice', 'settlement', 'work_order') then
        raise exception 'unknown numbering: %', k using errcode = '22023';
      end if;
      if n ? 'prefix' then
        if coalesce(n->>'prefix', '') !~ '^[A-Za-z0-9_/-]{0,10}$' then
          raise exception 'prefix: up to 10 letters, numbers, - _ or /';
        end if;
        v_s := jsonb_set(v_s, '{numbering}', coalesce(v_s->'numbering', '{}'), true);
        v_s := jsonb_set(v_s, array['numbering', k],
                         coalesce(v_s->'numbering'->k, '{}') || jsonb_build_object('prefix', n->>'prefix'), true);
      end if;
      if n ? 'next' and n->>'next' is not null then
        v_next := (n->>'next')::bigint;
        if v_next < 1 or v_next > 999999999 then raise exception 'next number must be 1 to 999999999'; end if;
        insert into org_counters(org_id, name, value) values (p_org, k, v_next - 1)
        on conflict (org_id, name) do update set value = greatest(org_counters.value, excluded.value);
      end if;
    end loop;
  end if;

  if br is not null then
    foreach k in array array['primary_color', 'accent_color', 'tracking_color'] loop
      if br ? k and nullif(trim(br->>k), '') is not null then
        v_color := trim(br->>k);
        if v_color !~ '^#[0-9A-Fa-f]{6}$' then
          raise exception 'color must be hex like #0A2342';
        end if;
      end if;
    end loop;
    if br ? 'logo_data_url' and nullif(br->>'logo_data_url', '') is not null then
      if length(br->>'logo_data_url') > 250000 or
         (br->>'logo_data_url' !~ '^data:image/(png|jpeg|jpg|webp|svg\+xml);base64,' and br->>'logo_data_url' !~ '^https://') then
        raise exception 'logo must be an uploaded image (<= 180KB) or https URL';
      end if;
    end if;

    v_s := jsonb_set(
      v_s,
      '{branding}',
      (coalesce(v_s->'branding', '{}') || jsonb_strip_nulls(jsonb_build_object(
        'invoice_footer',   case when br ? 'invoice_footer'   then coalesce(br->>'invoice_footer', '') end,
        'remit_to',         case when br ? 'remit_to'         then coalesce(br->>'remit_to', '') end,
        'primary_color',    case when br ? 'primary_color'    then nullif(trim(br->>'primary_color'), '') end,
        'accent_color',     case when br ? 'accent_color'     then nullif(trim(br->>'accent_color'), '') end,
        'tracking_color',   case when br ? 'tracking_color'   then nullif(trim(br->>'tracking_color'), '') end,
        'tracking_tagline', case when br ? 'tracking_tagline' then left(coalesce(br->>'tracking_tagline', ''), 160) end,
        'logo_data_url',    case when br ? 'logo_data_url'    then br->>'logo_data_url' end
      ))),
      true
    );
    if br ? 'logo_data_url' and nullif(br->>'logo_data_url', '') is null then
      v_s := v_s #- '{branding,logo_data_url}';
    end if;
  end if;

  if fc is not null then
    v_fc := nullif(fc->>'default_company_id', '')::uuid;
    if v_fc is not null and not exists
       (select 1 from customers where id = v_fc and org_id = p_org and is_factoring_company) then
      raise exception 'pick a factoring company from your customers';
    end if;
    if fc ? 'fee_pct' and nullif(trim(fc->>'fee_pct'), '') is not null then
      v_fee := (fc->>'fee_pct')::numeric;
      if v_fee < 0 or v_fee > 0.25 then
        raise exception 'factoring fee rate must be between 0%% and 25%%';
      end if;
    end if;
    v_s := jsonb_set(
      v_s,
      '{factoring}',
      coalesce(v_s->'factoring', '{}')
        || case when fc ? 'default_company_id' then jsonb_build_object('default_company_id', v_fc) else '{}'::jsonb end
        || case when fc ? 'fee_pct' then jsonb_build_object('fee_pct', v_fee) else '{}'::jsonb end,
      true
    );
  end if;

  if p ? 'integrations' then
    v_s := jsonb_set(v_s, '{integrations}', coalesce(v_s->'integrations', '{}') || coalesce(p->'integrations', '{}'::jsonb), true);
  end if;

  -- Voice control (mic buttons for managers and drivers). On unless turned off.
  if p ? 'voice' then
    if jsonb_typeof(p->'voice'->'enabled') is distinct from 'boolean' then
      raise exception 'voice.enabled must be true or false' using errcode = '22023';
    end if;
    v_s := jsonb_set(v_s, '{voice}', jsonb_build_object('enabled', (p->'voice'->>'enabled')::boolean), true);
  end if;

  -- Arrival mode at stops: tap (driver taps), ask (geofence asks), auto (geofence checks in).
  if p ? 'arrival' then
    if coalesce(p->'arrival'->>'mode', '') not in ('tap', 'ask', 'auto') then
      raise exception 'arrival.mode must be tap, ask or auto' using errcode = '22023';
    end if;
    v_s := jsonb_set(v_s, '{arrival}', jsonb_build_object('mode', p->'arrival'->>'mode'), true);
  end if;

  update organizations set settings = v_s where id = p_org;
end $$;

create or replace function public_tracking(p_token text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare k record; l record; v_lat float8; v_lng float8; v_at timestamptz; v_live boolean;
begin
  if p_token is null or length(p_token) < 32 then
    raise exception 'this tracking link is not valid' using errcode = 'P0002';
  end if;
  select * into k from tracking_links where token_hash = _token_hash(p_token);
  if k.id is null or k.revoked_at is not null or k.expires_at < now() then
    raise exception 'this tracking link has expired or was turned off' using errcode = 'P0002';
  end if;
  select l2.*, o.name org_name, o.mc_number, o.dot_number, o.settings into l
    from loads l2 join organizations o on o.id = l2.org_id where l2.id = k.load_id;
  v_live := l.status in ('accepted','en_route_pickup','at_pickup','in_transit','at_delivery');
  if v_live then
    select lat, lng, recorded_at into v_lat, v_lng, v_at from location_pings
     where load_id = l.id and recorded_at > now() - interval '24 hours'
     order by recorded_at desc limit 1;
  end if;
  return jsonb_build_object(
    'load_number', l.load_number, 'customer_ref', l.customer_ref, 'status', l.status,
    'carrier', jsonb_build_object(
      'name', l.org_name,
      'mc_number', l.mc_number,
      'dot_number', l.dot_number,
      'logo_data_url', nullif(l.settings->'branding'->>'logo_data_url', ''),
      'brand_color', coalesce(nullif(l.settings->'branding'->>'tracking_color', ''),
                              nullif(l.settings->'branding'->>'primary_color', ''), '#0A2342'),
      'tracking_tagline', nullif(l.settings->'branding'->>'tracking_tagline', '')
    ),
    'expires_at', k.expires_at,
    'stops', (select coalesce(jsonb_agg(jsonb_build_object(
                'seq', s.seq, 'type', s.type, 'city', s.address->>'city', 'state', s.address->>'state',
                'appt_start', s.appt_start, 'appt_end', s.appt_end,
                'arrived_at', s.arrived_at, 'departed_at', s.departed_at) order by s.seq), '[]')
                from load_stops s where s.load_id = l.id and s.type in ('pickup','delivery')),
    'position', case when v_lat is null then null
                     else jsonb_build_object('lat', round(v_lat::numeric, 3), 'lng', round(v_lng::numeric, 3),
                                             'recorded_at', v_at) end,
    'next_stop', case when v_lat is null then null else
                   (select jsonb_build_object('seq', e->'seq', 'city', e->'city', 'state', e->'state', 'eta', e->'eta')
                      from _next_stop_eta(l.id, v_lat, v_lng, v_at) e) end);
end $$;

-- ---------------------------------------------------------------------
-- 6. ALERT ACKNOWLEDGEMENTS & DRIVER MESSAGING
-- ---------------------------------------------------------------------
drop function if exists send_alert(uuid, uuid[], text, uuid);

create or replace function send_alert(
  p_org uuid, p_drivers uuid[], p_body text,
  p_load uuid default null, p_require_ack boolean default false)
returns int language plpgsql security definer set search_path = public as $$
declare v_body text := _clean_body(p_body); v_n int;
begin
  if not has_perm(p_org, 'manage_messages') and not has_role(p_org, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_load is not null and not exists (select 1 from loads where id = p_load and org_id = p_org) then
    raise exception 'load not in org';
  end if;
  insert into messages (org_id, driver_id, load_id, sender_member_id, body, kind, require_ack)
  select p_org, d.id, p_load, _my_member(p_org), v_body, 'alert', coalesce(p_require_ack, false)
    from drivers d
   where d.org_id = p_org and d.archived_at is null
     and (p_drivers is null or d.id = any(p_drivers));
  get diagnostics v_n = row_count;
  return v_n;
end $$;

create or replace function acknowledge_alert(p_message uuid)
returns timestamptz
language plpgsql security definer set search_path = public as $$
declare
  m messages;
  v_now timestamptz := now();
begin
  select * into m from messages where id = p_message;
  if m.id is null or not (m.driver_id in (select my_driver_ids())) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update messages
     set acknowledged_at = coalesce(acknowledged_at, v_now),
         read_at = coalesce(read_at, v_now)
   where id = p_message;
  return coalesce(m.acknowledged_at, v_now);
end $$;

create or replace function message_thread(p_org uuid, p_driver uuid default null, p_limit int default 100)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_drv uuid := _thread_driver(p_org, p_driver); v_dm uuid;
begin
  select member_id into v_dm from drivers where id = v_drv;
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id, 'body', m.body, 'kind', m.kind, 'created_at', m.created_at, 'read_at', m.read_at,
      'require_ack', m.require_ack, 'acknowledged_at', m.acknowledged_at,
      'load_id', m.load_id, 'load_number', l.load_number, 'document_id', m.document_id,
      'from_driver', m.sender_member_id is not null and m.sender_member_id = v_dm,
      'sender', case when m.sender_member_id is not null and m.sender_member_id = v_dm then null
                     else coalesce(nullif(trim(concat_ws(' ', mb.first_name, mb.last_name)), ''), 'Dispatch') end)
      order by m.created_at desc), '[]')
    from (select * from messages where org_id = p_org and driver_id = v_drv
           order by created_at desc limit least(greatest(coalesce(p_limit, 100), 1), 500)) m
    left join loads l on l.id = m.load_id
    left join members mb on mb.id = m.sender_member_id);
end $$;

create or replace function alert_acks(p_org uuid, p_limit int default 30)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not has_perm(p_org, 'manage_messages') and not has_role(p_org, 'owner', 'admin', 'dispatcher', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id,
      'driver_id', m.driver_id,
      'driver_name', trim(d.first_name || ' ' || coalesce(d.last_name, '')),
      'body', m.body,
      'require_ack', m.require_ack,
      'read_at', m.read_at,
      'acknowledged_at', m.acknowledged_at,
      'created_at', m.created_at
    ) order by m.created_at desc), '[]'::jsonb)
    from messages m
    join drivers d on d.id = m.driver_id
    where m.org_id = p_org and m.kind = 'alert'
    limit least(greatest(coalesce(p_limit, 30), 1), 100)
  );
end $$;

-- ---------------------------------------------------------------------
-- 7. CONTACTS: IMPORT FROM LOADS & STATS (WITH MONEY GATING)
-- ---------------------------------------------------------------------
create or replace function import_customers_from_loads(p_org uuid)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  rec record;
  v_cid uuid;
  v_created int := 0;
  v_linked int := 0;
  v_name text;
  v_mc text;
  v_email text;
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  for rec in
    select distinct
           trim(coalesce(de.result->'customer'->>'name', '')) as cname,
           nullif(trim(coalesce(de.result->'customer'->>'mc_number', '')), '') as mc,
           nullif(trim(coalesce(de.result->'customer'->>'billing_email', '')), '') as email,
           l.id as load_id
      from document_extractions de
      join loads l on l.id = de.created_load_id
     where de.org_id = p_org and l.org_id = p_org
       and de.result->'customer'->>'name' is not null
  loop
    v_name := rec.cname;
    v_mc := rec.mc;
    v_email := rec.email;
    if v_name = '' then continue; end if;

    select id into v_cid from customers
     where org_id = p_org and archived_at is null
       and (lower(trim(name)) = lower(v_name) or (v_mc is not null and mc_number = v_mc))
     limit 1;

    if v_cid is null then
      insert into customers (org_id, name, mc_number, billing_email, is_broker)
      values (p_org, v_name, v_mc, v_email::citext, true)
      returning id into v_cid;
      v_created := v_created + 1;
    end if;

    update loads set customer_id = v_cid where id = rec.load_id and customer_id is null;
    if found then v_linked := v_linked + 1; end if;
  end loop;

  return jsonb_build_object('created', v_created, 'linked', v_linked);
end $$;

create or replace function customer_stats(p_org uuid)
returns table (customer_id uuid, load_count int, revenue_cents bigint)
language plpgsql stable security definer set search_path = public as $$
declare v_money boolean := has_perm(p_org, 'view_money');
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return query
  select l.customer_id,
         count(*)::int as load_count,
         case when v_money then coalesce(sum(lp.revenue_cents), 0)::bigint else null::bigint end as revenue_cents
    from loads l
    join load_profit lp on lp.load_id = l.id
   where l.org_id = p_org and l.customer_id is not null and l.status not in ('draft', 'cancelled')
   group by l.customer_id;
end $$;

-- ---------------------------------------------------------------------
-- 8. UPDATED RPCS RESPECTING has_perm(p_org, 'view_money')
-- ---------------------------------------------------------------------
create or replace function brokerage_summary(p_org uuid, p_from date, p_to date)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_totals jsonb;
  v_top_carriers jsonb;
  v_unpaid jsonb;
  v_money boolean := has_perm(p_org, 'view_money');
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
    'brokered_revenue_cents', case when v_money then coalesce(sum(rev) filter (where dispatch_mode = 'brokered'), 0)::bigint else null end,
    'carrier_pay_cents', case when v_money then coalesce(sum(car_pay) filter (where dispatch_mode = 'brokered'), 0)::bigint else null end,
    'margin_cents', case when v_money then coalesce(sum(spread) filter (where dispatch_mode = 'brokered'), 0)::bigint else null end,
    'margin_pct', case
      when v_money and coalesce(sum(rev) filter (where dispatch_mode = 'brokered'), 0) > 0
      then round((sum(spread) filter (where dispatch_mode = 'brokered'))::numeric
                 / (sum(rev) filter (where dispatch_mode = 'brokered'))::numeric, 4)
      else null end
  ) into v_totals from base;

  select coalesce(jsonb_agg(jsonb_build_object(
    'carrier_id', x.carrier_id,
    'name', c.name,
    'mc_number', c.mc_number,
    'loads', x.cnt,
    'revenue_cents', case when v_money then x.rev else null end,
    'carrier_pay_cents', case when v_money then x.car_pay else null end,
    'margin_cents', case when v_money then (x.rev - x.car_pay) else null end
  ) order by (x.rev - x.car_pay) desc, x.cnt desc), '[]'::jsonb)
  into v_top_carriers
  from (
    select l.carrier_id, count(*)::int as cnt,
           sum(lp.revenue_cents)::bigint as rev,
           sum(lp.carrier_pay_cents)::bigint as car_pay
      from loads l
      join organizations o on o.id = l.org_id
      join load_profit lp on lp.load_id = l.id
     where l.org_id = p_org
       and l.dispatch_mode = 'brokered'
       and l.carrier_id is not null
       and l.status not in ('draft', 'cancelled')
       and coalesce(l.earned_on, (l.created_at at time zone o.timezone)::date) between p_from and p_to
     group by l.carrier_id
     limit 10
  ) x
  join carriers c on c.id = x.carrier_id;

  if v_money then
    select coalesce(jsonb_agg(jsonb_build_object(
      'load_id', l.id,
      'load_number', l.load_number,
      'status', l.status,
      'carrier_id', l.carrier_id,
      'carrier_name', c.name,
      'quickpay_enabled', c.quickpay_enabled,
      'quickpay_fee_pct', c.quickpay_fee_pct,
      'carrier_pay_status', l.carrier_pay_status,
      'carrier_total_cents', (l.carrier_rate_cents + l.carrier_fsc_cents + l.carrier_accessorial_cents)::bigint,
      'customer_total_cents', lp.revenue_cents::bigint
    ) order by l.created_at desc), '[]'::jsonb)
    into v_unpaid
    from loads l
    join carriers c on c.id = l.carrier_id
    join load_profit lp on lp.load_id = l.id
    where l.org_id = p_org
      and l.dispatch_mode = 'brokered'
      and l.status in ('delivered', 'completed', 'tonu')
      and l.carrier_pay_status in ('unpaid', 'ready', 'scheduled');
  else
    v_unpaid := '[]'::jsonb;
  end if;

  return v_totals || jsonb_build_object(
    'top_carriers', v_top_carriers,
    'unpaid_carrier_loads', v_unpaid
  );
end $$;

create or replace function report_by(p_org uuid, p_dim text, p_from date, p_to date)
returns table (key_id uuid, label text, loads numeric, miles numeric, revenue_cents bigint,
               driver_pay_cents bigint, expense_cents bigint, profit_cents bigint, rate_per_mile numeric)
language plpgsql stable security definer set search_path = public as $$
declare v_money boolean := has_perm(p_org, 'view_money');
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
           (p.expense_cents + coalesce(p.factoring_fee_cents, 0))::numeric as exp,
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
         round(a.n, 2), round(a.mi, 1),
         case when v_money then a.rev else null::bigint end,
         case when v_money then a.pay else null::bigint end,
         case when v_money then a.exp else null::bigint end,
         case when v_money then (a.rev - a.pay - a.exp) else null::bigint end,
         case when v_money and a.mi > 0 then round(a.rev / a.mi, 2) else null::numeric end
    from agg a
   order by case when v_money then (a.rev - a.pay - a.exp) else 0 end desc, a.n desc, a.mi desc;
end $$;

create or replace function action_required(p_org uuid, p_today date default null)
returns table (kind text, severity text, label text, detail text, ref_id uuid, route text, due_on date)
language plpgsql stable security definer set search_path = public as $$
declare
  v_today date;
  v_now timestamptz := now();
  v_money boolean := has_perm(p_org, 'view_money');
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
     where v_money
       and l.org_id = p_org and l.dispatch_mode = 'brokered'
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
             select case when t::text in ('bol', 'pod') then upper(t::text) else replace(t::text, '_', ' ') end
               from unnest(l.required_docs) t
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
     where v_money
       and i.org_id = p_org and i.due_on < v_today and i.total_cents - i.paid_cents > 0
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
             coalesce(' · ' || case when md.days_left < 0 then abs(md.days_left) || ' days late'
                                    else 'in ' || md.days_left || ' days' end, '') ||
             coalesce(' · ' || case when md.miles_left < 0 then to_char(abs(md.miles_left), 'FM999,999,990') || ' mi over'
                                    else to_char(md.miles_left, 'FM999,999,990') || ' mi left' end, ''),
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
  money := has_perm(p_org, 'view_money');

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
                    case when d.dispatch_blocked then 'blocked' end,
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
  v_can_money := has_perm(p_org, 'view_money');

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
-- 8B. DRIVER <-> FLEET MANAGER SCALE BINDER, FUEL/MILES & LIVE TELEMETRY
-- ---------------------------------------------------------------------
create or replace function fleet_positions(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v jsonb;
begin
  if not has_role(p_org, 'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(row order by (row->>'recorded_at') desc nulls last, row->>'driver_name'), '[]') into v from (
    select jsonb_build_object(
      'driver_id', d.id,
      'driver_name', trim(d.first_name || ' ' || coalesce(d.last_name, '')),
      'phone', d.phone,
      'cdl_number', d.cdl_number,
      'cdl_state', btrim(d.cdl_state),
      'cdl_class', d.cdl_class,
      'cdl_expires_on', d.cdl_expires_on,
      'medical_expires_on', d.medical_expires_on,
      'lat', p.lat,
      'lng', p.lng,
      'speed_mph', p.speed_mph,
      'heading', p.heading,
      'recorded_at', p.recorded_at,
      'stale', p.recorded_at is null or p.recorded_at < now() - interval '30 minutes',
      'truck', trk.unit_number,
      'truck_id', trk.id,
      'truck_plate', trk.plate,
      'truck_plate_state', btrim(trk.plate_state),
      'truck_make_model', nullif(concat_ws(' ', trk.year::text, trk.make, trk.model), ''),
      'truck_vin', trk.vin,
      'truck_odometer', trk.odometer_miles,
      'reg_expires_on', trk.registration_expires_on,
      'ins_policy', trk.insurance_policy,
      'ins_expires_on', trk.insurance_expires_on,
      'annual_inspection_on', trk.annual_inspection_on,
      'eld_provider', trk.eld_provider,
      'trailer', trl.unit_number,
      'load', case when l.id is null then null else jsonb_build_object(
         'id', l.id,
         'load_number', l.load_number,
         'status', l.status,
         'commodity', l.commodity,
         'weight_lbs', l.weight_lbs,
         'seal_number', l.seal_number,
         'loaded_miles', l.loaded_miles,
         'docs', (select coalesce(jsonb_agg(distinct doc.type), '[]'::jsonb) from documents doc where doc.load_id = l.id and doc.org_id = p_org)
      ) end,
      'next_stop', case when l.id is null then null
                        else (
                          select ns || jsonb_build_object(
                            'minutes_remaining',
                            case when (ns->>'miles') is not null
                                 then greatest(round(((ns->>'miles')::numeric / greatest(coalesce(nullif(p.speed_mph, 0), 55), 35)) * 60)::int, 5)
                                 else null end
                          )
                          from _next_stop_eta(l.id, p.lat, p.lng, coalesce(p.recorded_at, now())) ns
                        ) end
    ) row
      from drivers d
      left join lateral (select * from location_pings lp where lp.org_id = p_org and lp.driver_id = d.id
                          order by lp.recorded_at desc limit 1) p on true
      left join loads l on l.id = _active_load(d.id)
      left join lateral (
        select a.* from assets a
         where a.id = coalesce(
           l.truck_id,
           p.truck_id,
           (select aa.truck_id from asset_assignments aa
             where aa.org_id = p_org and aa.driver_id = d.id
               and (aa.ends_on is null or aa.ends_on >= current_date)
             order by aa.starts_on desc limit 1),
           (select ow.id from assets ow
             where ow.org_id = p_org and ow.owner_driver_id = d.id and ow.kind = 'truck' and ow.archived_at is null
             limit 1),
           (select fp.truck_id from fuel_purchases fp
             where fp.org_id = p_org and fp.driver_id = d.id and fp.truck_id is not null
             order by fp.purchased_at desc limit 1)
         ) limit 1
      ) trk on true
      left join lateral (
        select a.* from assets a
         where a.id = coalesce(
           l.trailer_id,
           (select aa.trailer_id from asset_assignments aa
             where aa.org_id = p_org and aa.driver_id = d.id
               and (aa.ends_on is null or aa.ends_on >= current_date)
             order by aa.starts_on desc limit 1)
         ) limit 1
      ) trl on true
     where d.org_id = p_org and d.archived_at is null
  ) q;
  return v;
end $$;

create or replace function driver_scale_binder(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_drv drivers;
  v_org organizations;
  v_load loads;
  v_cust_name text;
  v_truck assets;
  v_trailer assets;
  v_ping record;
  v_next_stop jsonb := null;
  v_stops jsonb := '[]'::jsonb;
  v_load_docs jsonb := '[]'::jsonb;
  v_docs jsonb := '[]'::jsonb;
  v_fuel jsonb := '[]'::jsonb;
  v_miles jsonb := '[]'::jsonb;
  v_odo jsonb := '[]'::jsonb;
begin
  if not has_role(p_org, 'driver', 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  select * into v_org from organizations where id = p_org;

  if has_role(p_org, 'driver') then
    select * into v_drv from drivers
     where org_id = p_org and id in (select my_driver_ids()) and archived_at is null
     limit 1;
  else
    select * into v_drv from drivers
     where org_id = p_org and archived_at is null
     order by created_at limit 1;
  end if;

  if v_drv.id is null then
    raise exception 'no driver profile is linked to your login; ask dispatch';
  end if;

  select * into v_load from loads where id = _active_load(v_drv.id);
  if v_load.id is not null then
    select name into v_cust_name from customers where id = v_load.customer_id;
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'seq', s.seq, 'type', s.type, 'name', s.name, 'address', s.address,
      'appt_start', s.appt_start, 'appt_end', s.appt_end, 'ref_number', s.ref_number,
      'arrived_at', s.arrived_at, 'departed_at', s.departed_at
    ) order by s.seq), '[]'::jsonb) into v_stops
      from load_stops s where s.load_id = v_load.id;

    select coalesce(jsonb_agg(distinct d.type), '[]'::jsonb) into v_load_docs
      from documents d where d.load_id = v_load.id and d.org_id = p_org;
  end if;

  select * into v_truck from assets
   where id = coalesce(
     v_load.truck_id,
     (select aa.truck_id from asset_assignments aa
       where aa.org_id = p_org and aa.driver_id = v_drv.id
         and (aa.ends_on is null or aa.ends_on >= current_date)
       order by aa.starts_on desc limit 1),
     (select a.id from assets a where a.org_id = p_org and a.kind = 'truck' and a.archived_at is null order by a.unit_number limit 1)
   );

  select * into v_trailer from assets
   where id = coalesce(
     v_load.trailer_id,
     (select aa.trailer_id from asset_assignments aa
       where aa.org_id = p_org and aa.driver_id = v_drv.id
         and (aa.ends_on is null or aa.ends_on >= current_date)
       order by aa.starts_on desc limit 1)
   );

  select lp.lat, lp.lng, lp.speed_mph, lp.heading, lp.recorded_at into v_ping
    from location_pings lp
   where lp.org_id = p_org and lp.driver_id = v_drv.id
   order by lp.recorded_at desc limit 1;

  if v_load.id is not null and v_ping.lat is not null then
    select ns || jsonb_build_object(
      'minutes_remaining',
      case when (ns->>'miles') is not null
           then greatest(round(((ns->>'miles')::numeric / greatest(coalesce(nullif(v_ping.speed_mph, 0), 55), 35)) * 60)::int, 5)
           else null end
    ) into v_next_stop
    from _next_stop_eta(v_load.id, v_ping.lat, v_ping.lng, coalesce(v_ping.recorded_at, now())) ns;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', d.id, 'type', d.type, 'file_name', d.file_name, 'storage_path', d.storage_path,
    'load_id', d.load_id, 'driver_id', d.driver_id, 'asset_id', d.asset_id, 'created_at', d.created_at
  ) order by d.created_at desc), '[]'::jsonb) into v_docs
  from (
    select * from documents
     where org_id = p_org
       and (driver_id = v_drv.id
            or (v_truck.id is not null and asset_id = v_truck.id)
            or (v_load.id is not null and load_id = v_load.id))
     order by created_at desc limit 25
  ) d;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', f.id, 'purchased_at', f.purchased_at, 'state', btrim(f.state), 'city', f.city,
    'vendor', f.vendor, 'gallons', f.gallons, 'def_gallons', f.def_gallons,
    'total_cents', f.total_cents, 'discount_cents', f.discount_cents, 'odometer', f.odometer,
    'card_provider', f.card_provider, 'source', f.source
  ) order by f.purchased_at desc), '[]'::jsonb) into v_fuel
  from (
    select * from fuel_purchases
     where org_id = p_org
       and (driver_id = v_drv.id or (v_truck.id is not null and truck_id = v_truck.id))
     order by purchased_at desc limit 12
  ) f;

  if v_truck.id is not null then
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', m.id, 'state', btrim(m.state), 'miles', m.miles, 'loaded', m.loaded,
      'traveled_on', m.traveled_on, 'load_id', m.load_id, 'source', m.source
    ) order by m.traveled_on desc nulls last, m.created_at desc), '[]'::jsonb) into v_miles
    from (
      select * from load_state_miles
       where org_id = p_org and truck_id = v_truck.id
       order by traveled_on desc nulls last, created_at desc limit 12
    ) m;

    select coalesce(jsonb_agg(jsonb_build_object(
      'id', o.id, 'read_on', o.read_on, 'miles', o.miles, 'source', o.source, 'note', o.note
    ) order by o.read_on desc, o.created_at desc), '[]'::jsonb) into v_odo
    from (
      select * from odometer_readings
       where org_id = p_org and asset_id = v_truck.id
       order by read_on desc, created_at desc limit 10
    ) o;
  end if;

  return jsonb_build_object(
    'carrier', jsonb_build_object(
      'name', v_org.name,
      'legal_name', coalesce(v_org.legal_name, v_org.name),
      'dot_number', v_org.dot_number,
      'mc_number', v_org.mc_number,
      'phone', v_org.phone,
      'email', v_org.email,
      'address', v_org.address
    ),
    'driver', jsonb_build_object(
      'id', v_drv.id,
      'first_name', v_drv.first_name,
      'last_name', v_drv.last_name,
      'full_name', trim(v_drv.first_name || ' ' || coalesce(v_drv.last_name, '')),
      'phone', v_drv.phone,
      'email', v_drv.email,
      'employment_type', v_drv.employment_type,
      'cdl_number', v_drv.cdl_number,
      'cdl_state', btrim(v_drv.cdl_state),
      'cdl_class', coalesce(v_drv.cdl_class, 'A'),
      'cdl_endorsements', coalesce(v_drv.cdl_endorsements, '{}'::text[]),
      'cdl_expires_on', v_drv.cdl_expires_on,
      'medical_expires_on', v_drv.medical_expires_on,
      'twic_expires_on', v_drv.twic_expires_on,
      'hazmat_expires_on', v_drv.hazmat_expires_on,
      'mvr_reviewed_on', v_drv.mvr_reviewed_on,
      'drug_test_on', v_drv.drug_test_on
    ),
    'truck', case when v_truck.id is null then null else jsonb_build_object(
      'id', v_truck.id,
      'unit_number', v_truck.unit_number,
      'year', v_truck.year,
      'make', v_truck.make,
      'model', v_truck.model,
      'vin', v_truck.vin,
      'plate', v_truck.plate,
      'plate_state', btrim(v_truck.plate_state),
      'odometer_miles', v_truck.odometer_miles,
      'registration_expires_on', v_truck.registration_expires_on,
      'insurance_policy', v_truck.insurance_policy,
      'insurance_expires_on', v_truck.insurance_expires_on,
      'annual_inspection_on', v_truck.annual_inspection_on,
      'eld_provider', v_truck.eld_provider,
      'status', v_truck.status
    ) end,
    'trailer', case when v_trailer.id is null then null else jsonb_build_object(
      'id', v_trailer.id,
      'unit_number', v_trailer.unit_number,
      'equipment_type', v_trailer.equipment_type,
      'year', v_trailer.year,
      'make', v_trailer.make,
      'model', v_trailer.model,
      'vin', v_trailer.vin,
      'plate', v_trailer.plate,
      'plate_state', btrim(v_trailer.plate_state),
      'registration_expires_on', v_trailer.registration_expires_on,
      'annual_inspection_on', v_trailer.annual_inspection_on
    ) end,
    'active_load', case when v_load.id is null then null else jsonb_build_object(
      'id', v_load.id,
      'load_number', v_load.load_number,
      'status', v_load.status,
      'customer_name', v_cust_name,
      'customer_ref', v_load.customer_ref,
      'commodity', v_load.commodity,
      'weight_lbs', v_load.weight_lbs,
      'pallets', v_load.pallets,
      'seal_number', v_load.seal_number,
      'loaded_miles', v_load.loaded_miles,
      'stops', v_stops,
      'docs', v_load_docs
    ) end,
    'last_ping', case when v_ping.lat is null then null else jsonb_build_object(
      'lat', v_ping.lat,
      'lng', v_ping.lng,
      'speed_mph', v_ping.speed_mph,
      'heading', v_ping.heading,
      'recorded_at', v_ping.recorded_at,
      'next_stop', v_next_stop
    ) end,
    'documents', v_docs,
    'recent_fuel', v_fuel,
    'recent_miles', v_miles,
    'recent_odometer', v_odo
  );
end $$;

create or replace function driver_update_scale_binder(p_org uuid, p_data jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_drv drivers;
  v_load_id uuid;
  v_truck_id uuid;
  v_odo int;
  v_doc_type text;
  v_doc_id uuid;
begin
  if not has_role(p_org, 'driver', 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  if has_role(p_org, 'driver') then
    select * into v_drv from drivers
     where org_id = p_org and id in (select my_driver_ids()) and archived_at is null
     limit 1;
  else
    select * into v_drv from drivers
     where org_id = p_org and archived_at is null
       and (p_data->>'driver_id' is null or id = (p_data->>'driver_id')::uuid)
     order by created_at limit 1;
  end if;

  if v_drv.id is null then
    raise exception 'no driver profile is linked to your login; ask dispatch';
  end if;

  v_load_id := coalesce(nullif(p_data->>'load_id', '')::uuid, _active_load(v_drv.id));

  select coalesce(
    nullif(p_data->>'truck_id', '')::uuid,
    (select truck_id from loads where id = v_load_id),
    (select aa.truck_id from asset_assignments aa
      where aa.org_id = p_org and aa.driver_id = v_drv.id
        and (aa.ends_on is null or aa.ends_on >= current_date)
      order by aa.starts_on desc limit 1),
    (select a.id from assets a where a.org_id = p_org and a.kind = 'truck' and a.archived_at is null order by a.unit_number limit 1)
  ) into v_truck_id;

  update drivers set
    cdl_number         = coalesce(nullif(btrim(p_data->>'cdl_number'), ''), cdl_number),
    cdl_state          = coalesce(upper(left(nullif(btrim(p_data->>'cdl_state'), ''), 2)), cdl_state),
    cdl_class          = coalesce(nullif(btrim(p_data->>'cdl_class'), ''), cdl_class),
    cdl_expires_on     = coalesce(nullif(p_data->>'cdl_expires_on', '')::date, cdl_expires_on),
    medical_expires_on = coalesce(nullif(p_data->>'medical_expires_on', '')::date, medical_expires_on)
  where id = v_drv.id and org_id = p_org;

  if v_truck_id is not null then
    v_odo := nullif(regexp_replace(coalesce(p_data->>'odometer_miles', ''), '\D', '', 'g'), '')::int;
    update assets set
      plate                   = coalesce(upper(nullif(btrim(p_data->>'plate'), '')), plate),
      plate_state             = coalesce(upper(left(nullif(btrim(p_data->>'plate_state'), ''), 2)), plate_state),
      vin                     = coalesce(upper(nullif(btrim(p_data->>'vin'), '')), vin),
      odometer_miles          = case when v_odo is not null and v_odo > 0 then greatest(coalesce(odometer_miles, 0), v_odo) else odometer_miles end,
      registration_expires_on = coalesce(nullif(p_data->>'registration_expires_on', '')::date, registration_expires_on),
      insurance_policy        = coalesce(nullif(btrim(p_data->>'insurance_policy'), ''), insurance_policy),
      insurance_expires_on    = coalesce(nullif(p_data->>'insurance_expires_on', '')::date, insurance_expires_on),
      annual_inspection_on    = coalesce(nullif(p_data->>'annual_inspection_on', '')::date, annual_inspection_on)
    where id = v_truck_id and org_id = p_org;

    if v_odo is not null and v_odo > 0 then
      insert into odometer_readings (org_id, asset_id, driver_id, read_on, miles, source, note, created_by)
      values (p_org, v_truck_id, v_drv.id, current_date, v_odo, 'driver', 'Updated from Driver Scale Binder', _my_member(p_org));
    end if;
  end if;

  if v_load_id is not null and nullif(btrim(p_data->>'seal_number'), '') is not null then
    update loads set seal_number = btrim(p_data->>'seal_number'), updated_at = now()
     where id = v_load_id and org_id = p_org;
  end if;

  v_doc_type := nullif(btrim(p_data->>'doc_type'), '');
  if v_doc_type is not null then
    insert into documents (
      org_id, type, storage_path, file_name, mime_type, size_bytes,
      load_id, driver_id, asset_id, visible_to_driver, source, uploaded_by
    ) values (
      p_org,
      v_doc_type::doc_type,
      coalesce(nullif(p_data->>'storage_path', ''), p_org::text || '/binder/' || gen_random_uuid()::text || '.pdf'),
      coalesce(nullif(btrim(p_data->>'file_name'), ''), upper(v_doc_type) || '_' || to_char(current_date, 'YYYYMMDD') || '.pdf'),
      coalesce(nullif(p_data->>'mime_type', ''), 'application/pdf'),
      coalesce(nullif(p_data->>'size_bytes', '')::bigint, 145000),
      case when v_doc_type in ('bol', 'pod', 'rate_con', 'scale_ticket', 'lumper_receipt') then v_load_id else null end,
      v_drv.id,
      case when v_doc_type in ('registration', 'insurance') then v_truck_id else null end,
      true,
      'driver_app',
      _my_member(p_org)
    ) returning id into v_doc_id;

    if nullif(btrim(p_data->>'compliance_name'), '') is not null and nullif(p_data->>'expires_on', '') is not null then
      insert into compliance_items (org_id, driver_id, asset_id, name, expires_on, document_id, notes)
      values (
        p_org,
        case when v_doc_type in ('cdl', 'medical_card') then v_drv.id else null end,
        case when v_doc_type in ('registration', 'insurance') then v_truck_id else null end,
        btrim(p_data->>'compliance_name'),
        (p_data->>'expires_on')::date,
        v_doc_id,
        nullif(btrim(p_data->>'notes'), '')
      );
    end if;
  end if;

  return driver_scale_binder(p_org);
end $$;

create or replace function driver_log_fuel_and_miles(p_org uuid, p_data jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_drv drivers;
  v_kind text := coalesce(nullif(btrim(p_data->>'kind'), ''), 'fuel');
  v_load_id uuid;
  v_truck_id uuid;
  v_state text;
  v_gal numeric;
  v_def numeric;
  v_tot bigint;
  v_disc bigint;
  v_odo int;
  v_mi numeric;
  v_driver_paid boolean;
  v_fuel_id uuid := null;
  v_exp_id uuid := null;
  v_odo_id uuid := null;
  v_stm_id uuid := null;
begin
  if not has_role(p_org, 'driver', 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  if has_role(p_org, 'driver') then
    select * into v_drv from drivers
     where org_id = p_org and id in (select my_driver_ids()) and archived_at is null
     limit 1;
  else
    select * into v_drv from drivers
     where org_id = p_org and archived_at is null
     order by created_at limit 1;
  end if;

  if v_drv.id is null then
    raise exception 'no driver profile is linked to your login; ask dispatch';
  end if;

  v_load_id := coalesce(nullif(p_data->>'load_id', '')::uuid, _active_load(v_drv.id));
  select coalesce(
    nullif(p_data->>'truck_id', '')::uuid,
    (select truck_id from loads where id = v_load_id),
    (select aa.truck_id from asset_assignments aa
      where aa.org_id = p_org and aa.driver_id = v_drv.id
        and (aa.ends_on is null or aa.ends_on >= current_date)
      order by aa.starts_on desc limit 1),
    (select a.id from assets a where a.org_id = p_org and a.kind = 'truck' and a.archived_at is null order by a.unit_number limit 1)
  ) into v_truck_id;

  if v_truck_id is null then
    raise exception 'no truck is assigned to your profile; ask dispatch';
  end if;

  v_odo := nullif(regexp_replace(coalesce(p_data->>'odometer', p_data->>'odometer_miles', ''), '\D', '', 'g'), '')::int;
  v_state := upper(left(coalesce(nullif(btrim(p_data->>'state'), ''), 'IN'), 2));

  if v_kind = 'fuel' then
    v_gal := coalesce(nullif(p_data->>'gallons', '')::numeric, 0);
    v_def := coalesce(nullif(p_data->>'def_gallons', '')::numeric, 0);
    v_tot := coalesce(nullif(p_data->>'total_cents', '')::bigint, 0);
    v_disc := coalesce(nullif(p_data->>'discount_cents', '')::bigint, 0);
    v_driver_paid := coalesce((p_data->>'driver_paid')::boolean, false);

    if v_gal <= 0 or v_tot <= 0 then
      raise exception 'enter gallons and total cost';
    end if;

    if v_driver_paid then
      insert into expenses (
        org_id, category, description, vendor, amount_cents, spent_on,
        payment_method, load_id, asset_id, driver_id, driver_paid, charge_to_driver, created_by
      ) values (
        p_org, 'fuel',
        'Driver fuel fill-up (' || v_gal || ' gal in ' || v_state || ')',
        coalesce(nullif(btrim(p_data->>'vendor'), ''), 'Fuel Stop'),
        greatest(v_tot - v_disc, 0),
        current_date,
        'card',
        v_load_id,
        v_truck_id,
        v_drv.id,
        true,
        false,
        _my_member(p_org)
      ) returning id into v_exp_id;
    end if;

    insert into fuel_purchases (
      org_id, truck_id, driver_id, load_id, purchased_at, state, city, vendor,
      gallons, def_gallons, reefer_gallons, total_cents, discount_cents, odometer,
      source, card_provider, expense_id
    ) values (
      p_org, v_truck_id, v_drv.id, v_load_id,
      coalesce(nullif(p_data->>'purchased_at', '')::timestamptz, now()),
      v_state,
      nullif(btrim(p_data->>'city'), ''),
      coalesce(nullif(btrim(p_data->>'vendor'), ''), 'Travel Plaza'),
      v_gal, v_def, 0, v_tot, v_disc, v_odo,
      'driver_app',
      coalesce(nullif(btrim(p_data->>'card_provider'), ''), case when v_driver_paid then 'driver_reimburse' else 'efs' end),
      v_exp_id
    ) returning id into v_fuel_id;
  end if;

  if v_odo is not null and v_odo > 0 then
    update assets set odometer_miles = greatest(coalesce(odometer_miles, 0), v_odo)
     where id = v_truck_id and org_id = p_org;

    insert into odometer_readings (org_id, asset_id, driver_id, read_on, miles, source, note, created_by)
    values (
      p_org, v_truck_id, v_drv.id, current_date, v_odo, 'driver',
      coalesce(nullif(btrim(p_data->>'note'), ''), case when v_kind = 'fuel' then 'Fuel fill-up odometer' else 'Driver odometer check-in' end),
      _my_member(p_org)
    ) returning id into v_odo_id;
  end if;

  v_mi := coalesce(nullif(p_data->>'state_miles', '')::numeric, nullif(p_data->>'miles', '')::numeric, 0);
  if v_mi > 0 and v_state ~ '^[A-Z]{2}$' then
    insert into load_state_miles (org_id, load_id, truck_id, state, miles, loaded, source, traveled_on)
    values (
      p_org, v_load_id, v_truck_id, v_state, v_mi,
      coalesce((p_data->>'loaded')::boolean, true),
      'manual'::miles_source,
      coalesce(nullif(p_data->>'traveled_on', '')::date, current_date)
    ) returning id into v_stm_id;
  end if;

  return jsonb_build_object(
    'ok', true,
    'fuel_id', v_fuel_id,
    'expense_id', v_exp_id,
    'odometer_id', v_odo_id,
    'state_miles_id', v_stm_id
  );
end $$;

-- ---------------------------------------------------------------------
-- 9. GRANTS & HARDENING
-- ---------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'has_perm(uuid,text)',
    'member_permissions(uuid)',
    'save_member_permissions(uuid,jsonb)',
    'team_roster(uuid)',
    'dispatcher_my_commission(uuid)',
    'set_driver_dispatch_block(uuid,boolean,text)',
    'send_alert(uuid,uuid[],text,uuid,boolean)',
    'acknowledge_alert(uuid)',
    'alert_acks(uuid,int)',
    'import_customers_from_loads(uuid)',
    'customer_stats(uuid)',
    'fleet_positions(uuid)',
    'driver_scale_binder(uuid)',
    'driver_update_scale_binder(uuid,jsonb)',
    'driver_log_fuel_and_miles(uuid,jsonb)'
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

-- ---------------------------------------------------------------------
-- 10. SEVERAL COMPANIES UNDER ONE LOGIN
--   An owner/admin can add another company (own MC/DOT/EIN). The caller
--   becomes its owner; the app switches between memberships.
-- ---------------------------------------------------------------------
alter table organizations add column if not exists ein text;

create or replace function add_company(
  p_name text, p_legal_name text default null, p_mc text default null,
  p_dot text default null, p_ein text default null, p_timezone text default null)
returns uuid
language plpgsql security definer set search_path = public as $$
declare v_org uuid; v_tz text;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  if not exists (select 1 from members where user_id = auth.uid() and archived_at is null
                  and role in ('owner', 'admin')) then
    raise exception 'only an owner or admin can add a company' using errcode = '42501';
  end if;
  if coalesce(trim(p_name), '') = '' then raise exception 'company name required'; end if;
  if nullif(trim(p_ein), '') is not null and trim(p_ein) !~ '^\d{2}-?\d{7}$' then
    raise exception 'EIN must be 9 digits like 12-3456789' using errcode = '22023';
  end if;
  select o.timezone into v_tz from members m join organizations o on o.id = m.org_id
   where m.user_id = auth.uid() and m.archived_at is null order by m.joined_at nulls last limit 1;
  insert into organizations (name, legal_name, mc_number, dot_number, ein, timezone, trial_ends_at)
  values (trim(p_name), nullif(trim(p_legal_name), ''), nullif(trim(p_mc), ''), nullif(trim(p_dot), ''),
          nullif(left(regexp_replace(coalesce(p_ein, ''), '[^0-9]', '', 'g'), 2) || '-' || substr(regexp_replace(coalesce(p_ein, ''), '[^0-9]', '', 'g'), 3), '-'),
          coalesce(p_timezone, v_tz, 'America/Chicago'), now() + interval '14 days')
  returning id into v_org;
  insert into members (org_id, user_id, role, joined_at) values (v_org, auth.uid(), 'owner', now());
  insert into charge_types (org_id, code, name, sort_order) values
    (v_org, 'DETENTION', 'Detention', 10), (v_org, 'LUMPER', 'Lumper', 20),
    (v_org, 'LAYOVER', 'Layover', 30), (v_org, 'STOP_OFF', 'Stop-off', 40),
    (v_org, 'TONU', 'Truck ordered not used', 50), (v_org, 'OTHER', 'Other', 90);
  return v_org;
end $$;

do $$
begin
  revoke execute on function add_company(text,text,text,text,text,text) from public;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function add_company(text,text,text,text,text,text) from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function add_company(text,text,text,text,text,text) to authenticated;
  end if;
end $$;
