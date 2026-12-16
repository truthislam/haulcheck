-- =====================================================================
-- Haulcheck settlements: driver pay, owner-operator statements,
-- dispatcher commission. Load after billing.sql. On Supabase, re-run
-- harden.sql after this file (it locks the _helpers).
--
-- A settlement is built from the pay profile's rules, then edited while
-- draft. Approving freezes it (schema triggers). To change a frozen one:
-- void_settlement(id, true) voids it and builds a fresh draft that points
-- back at it (supersedes_id).
--
-- What lands on a driver statement:
--   earnings       : every delivered load not yet paid to this driver, by the
--                    rules in force on the delivery day (load override first,
--                    else the driver's profile); weekly_flat once per week
--   load charges   : party driver/owner with this driver as payee (detention,
--                    layover, lumper reimbursement...) — negative = deduction
--   expenses       : driver_paid -> reimbursement, charge_to_driver -> deduction
--   fuel           : company fuel-card buys (card_provider set) are deducted for
--                    owner-operators and lease-purchase drivers
--   recurring items: insurance, ELD, escrow, truck lease... by frequency,
--                    capped at balance_target (escrow / advance repayment)
-- Every line carries calc_trace.text so the statement shows its math.
-- =====================================================================

-- New links -----------------------------------------------------------
alter table members        add column if not exists pay_profile_id uuid references pay_profiles(id) on delete set null;
alter table fuel_purchases add column if not exists settled_line_id uuid references settlement_lines(id) on delete set null;
create index if not exists settlement_lines_load_idx on settlement_lines(load_id) where load_id is not null;
create index if not exists settlement_lines_item_idx on settlement_lines(recurring_item_id) where recurring_item_id is not null;

-- Drivers can fix their own fuel buys only until they are settled (same as expenses).
drop policy if exists drv_fuel on fuel_purchases;
create policy drv_fuel on fuel_purchases for all
  using (has_role(org_id,'driver') and driver_id in (select my_driver_ids()) and settled_line_id is null)
  with check (has_role(org_id,'driver') and driver_id in (select my_driver_ids()));

-- A frozen statement can still be disputed: only disputed/dispute_note may change.
create or replace function freeze_settlement_lines() returns trigger
language plpgsql set search_path = public as $$
declare s settlement_status;
begin
  select status into s from settlements where id = coalesce(new.settlement_id, old.settlement_id);
  if s in ('approved','paid','void') then
    if tg_op = 'UPDATE' and s in ('approved','paid')
       and (to_jsonb(new) - 'disputed' - 'dispute_note') = (to_jsonb(old) - 'disputed' - 'dispute_note') then
      return new;
    end if;
    raise exception 'settlement is %; void and reissue instead of editing', s;
  end if;
  return coalesce(new, old);
end $$;

-- Helpers ---------------------------------------------------------------
create or replace function _usd(p_cents numeric) returns text
language sql immutable set search_path = public as $$
  select case when p_cents < 0 then '-' else '' end || '$' || to_char(abs(p_cents) / 100.0, 'FM999,999,990.00')
$$;
create or replace function _num(p numeric) returns text
language sql immutable set search_path = public as $$
  select rtrim(to_char(p, 'FM999,999,990.####'), '.')
$$;

-- Settlement number that skips any number typed in by hand.
create or replace function _settlement_number(p_org uuid) returns text
language plpgsql security definer set search_path = public as $$
declare n text;
begin
  loop
    n := next_number(p_org, 'settlement', 'ST-');
    exit when not exists (select 1 from settlements where org_id = p_org and number = n);
  end loop;
  return n;
end $$;

-- The day a load counts as delivered (pay week cutoff).
create or replace function _delivered_on(p_load uuid) returns date
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select max(coalesce(s.departed_at, s.arrived_at))::date from load_stops s
      where s.load_id = p_load and s.type = 'delivery'),
    (select max(h.changed_at)::date from load_status_history h
      where h.load_id = p_load and h.to_status in ('delivered','completed','tonu')),
    (select coalesce(l.earned_on, l.created_at::date) from loads l where l.id = p_load))
$$;

create or replace function _recalc_settlement(p_id uuid) returns void
language sql security definer set search_path = public as $$
  update settlements s set
    gross_cents         = coalesce((select sum(amount_cents) from settlement_lines where settlement_id = p_id and direction = 'earning'), 0),
    reimbursement_cents = coalesce((select sum(amount_cents) from settlement_lines where settlement_id = p_id and direction = 'reimbursement'), 0),
    deduction_cents     = coalesce((select sum(amount_cents) from settlement_lines where settlement_id = p_id and direction = 'deduction'), 0)
  where s.id = p_id and s.status = 'draft'
$$;

create or replace function _my_member(p_org uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select id from members where org_id = p_org and user_id = auth.uid() limit 1
$$;

create or replace function _rule_label(k pay_rule_kind) returns text
language sql immutable set search_path = public as $$
  select case k
    when 'per_loaded_mile' then 'Loaded miles'  when 'per_empty_mile' then 'Empty miles'
    when 'per_total_mile'  then 'All miles'     when 'revenue_pct'    then 'Percent of load'
    when 'flat_per_load'   then 'Flat per load' when 'per_stop'       then 'Extra stops'
    when 'detention_hourly' then 'Detention'    when 'layover_flat'   then 'Layover'
    when 'per_day'         then 'Per day'       when 'per_hour'       then 'Hourly'
    when 'fsc_pct'         then 'Fuel surcharge share' when 'commission_pct' then 'Commission'
    when 'weekly_flat'     then 'Weekly salary' end
$$;

-- Pay one load to one driver by one profile. Returns lines added.
create or replace function _pay_load(p_set uuid, p_org uuid, p_load uuid, p_profile uuid,
                                     p_leg numeric, p_role driver_role, p_team boolean)
returns int language plpgsql security definer set search_path = public as $$
declare
  l record; r record; v_dt date; v_share numeric := 1; v_stops int; v_det numeric; v_days int;
  v_loaded numeric; v_empty numeric; v_base numeric; q numeric; amt numeric; tr text; n int := 0;
begin
  select * into l from loads where id = p_load;
  v_dt := _delivered_on(p_load);
  if p_team then select coalesce(team_split, 0.5) into v_share from pay_profiles where id = p_profile; end if;
  v_loaded := coalesce(p_leg, l.loaded_miles, 0);
  v_empty  := case when p_leg is null then coalesce(l.empty_miles, 0) else 0 end;
  -- detention clock starts at the later of arrival and appointment (early = no pay)
  select count(*) filter (where type in ('pickup','delivery')),
         coalesce(sum(greatest(extract(epoch from departed_at - greatest(arrived_at, appt_start)) / 3600.0 - free_time_min / 60.0, 0))
                  filter (where departed_at is not null and arrived_at is not null), 0),
         coalesce(max(coalesce(arrived_at, appt_start))::date - min(coalesce(arrived_at, appt_start))::date + 1, 1)
    into v_stops, v_det, v_days
    from load_stops where load_id = p_load;

  for r in select * from pay_rules
            where pay_profile_id = p_profile and effective_from <= v_dt
              and (effective_to is null or effective_to >= v_dt)
              and kind not in ('commission_pct','weekly_flat','per_hour','layover_flat')
            order by kind loop
    q := null; amt := 0; tr := null;
    case r.kind
      when 'per_loaded_mile' then q := v_loaded;
        tr := _num(q) || ' loaded mi × ' || _num(r.rate_cents) || '¢';
      when 'per_empty_mile' then q := v_empty;
        tr := _num(q) || ' empty mi × ' || _num(r.rate_cents) || '¢';
      when 'per_total_mile' then q := v_loaded + v_empty;
        tr := _num(q) || ' mi × ' || _num(r.rate_cents) || '¢';
      when 'flat_per_load' then q := 1; tr := 'flat ' || _usd(r.rate_cents);
      when 'per_stop' then q := greatest(v_stops - coalesce(r.free_units, 0), 0);
        tr := _num(q) || ' paid stops (' || v_stops || ' − ' || _num(coalesce(r.free_units, 0)) || ' free) × ' || _usd(r.rate_cents);
      when 'detention_hourly' then q := round(greatest(v_det - coalesce(r.free_units, 0), 0), 2);
        tr := _num(q) || ' h past free time × ' || _usd(r.rate_cents);
      when 'per_day' then q := v_days; tr := v_days || ' days × ' || _usd(r.rate_cents);
      when 'revenue_pct' then
        v_base := l.linehaul_cents + case when coalesce(r.pct_basis, 'gross') = 'gross' then
                    l.fuel_surcharge_cents + coalesce((select sum(amount_cents) from load_charges
                                                       where load_id = p_load and party = 'customer'), 0)
                  else 0 end;
        amt := v_base * r.pct;
        tr := _num(r.pct * 100) || '% of ' || _usd(v_base) || case when r.pct_basis = 'linehaul' then ' linehaul' else ' gross' end;
      when 'fsc_pct' then v_base := l.fuel_surcharge_cents; amt := v_base * r.pct;
        tr := _num(r.pct * 100) || '% of ' || _usd(v_base) || ' fuel surcharge';
      else continue;
    end case;
    if q is not null then amt := q * coalesce(r.rate_cents, 0); end if;
    if p_team then amt := amt * v_share; tr := tr || ' × ' || _num(v_share * 100) || '% team split'; end if;
    if r.min_cents is not null and amt < r.min_cents then amt := r.min_cents; tr := tr || ' → minimum ' || _usd(r.min_cents); end if;
    if round(amt) <= 0 then continue; end if;
    insert into settlement_lines (org_id, settlement_id, direction, description, load_id, pay_rule_id,
                                  quantity, unit_rate_cents, amount_cents, calc_trace)
    values (p_org, p_set, 'earning', 'Load ' || l.load_number || ' · ' || _rule_label(r.kind), p_load, r.id,
            q, case when r.kind::text like '%pct' then null else r.rate_cents end, round(amt)::bigint,
            jsonb_build_object('text', tr, 'delivered_on', v_dt, 'role', p_role));
    n := n + 1;
  end loop;
  return n;
end $$;

-- Driver / owner-operator statement --------------------------------------
create or replace function build_settlement(p_org uuid, p_driver uuid, p_start date, p_end date,
                                            p_notes text default null, p_supersedes uuid default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  d record; v_set uuid; ld record; c record; e record; f record; ri record;
  v_team boolean; v_line uuid; v_weeks int; v_n int; v_amt numeric; v_gross bigint; v_last date;
begin
  if not has_role(p_org, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_start is null or p_end is null or p_end < p_start then raise exception 'pick a pay period'; end if;
  select * into d from drivers where id = p_driver and org_id = p_org;
  if d.id is null then raise exception 'driver not in org'; end if;
  v_weeks := greatest(1, round((p_end - p_start + 1) / 7.0))::int;

  insert into settlements (org_id, number, period_start, period_end, driver_id, notes, supersedes_id, pay_schedule_id)
  values (p_org, _settlement_number(p_org), p_start, p_end, p_driver, p_notes, p_supersedes,
          (select id from pay_schedules where org_id = p_org and is_default limit 1))
  returning id into v_set;

  -- 1. loads
  for ld in select x.load_id, x.role, x.leg_miles, coalesce(x.pay_profile_id, d.pay_profile_id) as profile
              from load_drivers x join loads l on l.id = x.load_id
             where x.driver_id = p_driver and l.org_id = p_org and x.rejected_at is null
               and l.status in ('delivered','completed','tonu')
               and _delivered_on(l.id) <= p_end
               and not exists (select 1 from settlement_lines sl join settlements s on s.id = sl.settlement_id
                                where sl.load_id = l.id and sl.pay_rule_id is not null
                                  and s.driver_id = p_driver and s.status <> 'void')
             order by _delivered_on(l.id), l.load_number loop
    continue when ld.profile is null;
    v_team := ld.role in ('primary','team') and
              (select count(*) from load_drivers y where y.load_id = ld.load_id and y.role in ('primary','team') and y.rejected_at is null) > 1;
    perform _pay_load(v_set, p_org, ld.load_id, ld.profile, ld.leg_miles, ld.role, v_team);
  end loop;

  -- weekly salary
  insert into settlement_lines (org_id, settlement_id, direction, description, pay_rule_id, quantity, unit_rate_cents, amount_cents, calc_trace)
  select p_org, v_set, 'earning', 'Weekly salary', r.id, v_weeks, r.rate_cents, round(v_weeks * r.rate_cents)::bigint,
         jsonb_build_object('text', v_weeks || ' wk × ' || _usd(r.rate_cents))
    from pay_rules r
   where r.pay_profile_id = d.pay_profile_id and r.kind = 'weekly_flat' and r.rate_cents > 0
     and r.effective_from <= p_end and (r.effective_to is null or r.effective_to >= p_start);

  -- 2. driver-party load charges (detention, layover, lumper...)
  for c in select lc.*, l.load_number, coalesce(ct.name, lc.note, 'Load charge') as name
             from load_charges lc join loads l on l.id = lc.load_id
             left join charge_types ct on ct.id = lc.charge_type_id
            where lc.org_id = p_org and lc.payee_driver_id = p_driver and lc.party in ('driver','owner')
              and lc.amount_cents <> 0 and l.status in ('delivered','completed','tonu') and _delivered_on(l.id) <= p_end
              and not exists (select 1 from settlement_lines sl join settlements s on s.id = sl.settlement_id
                               where sl.load_charge_id = lc.id and s.status <> 'void') loop
    insert into settlement_lines (org_id, settlement_id, direction, description, load_id, load_charge_id,
                                  deduction_kind, quantity, unit_rate_cents, amount_cents, calc_trace)
    values (p_org, v_set, case when c.amount_cents > 0 then 'earning' else 'deduction' end::line_direction,
            c.name || ' · load ' || c.load_number, c.load_id, c.id,
            case when c.amount_cents < 0 then 'chargeback'::deduction_kind end,
            c.quantity, abs(c.unit_rate_cents), abs(c.amount_cents),
            jsonb_build_object('text', _num(c.quantity) || ' × ' || _usd(abs(c.unit_rate_cents))));
  end loop;

  -- 3. expenses
  for e in select * from expenses
            where org_id = p_org and driver_id = p_driver and settled_line_id is null and spent_on <= p_end
              and driver_paid <> charge_to_driver order by spent_on loop
    insert into settlement_lines (org_id, settlement_id, direction, description, load_id, expense_id,
                                  deduction_kind, amount_cents, calc_trace)
    values (p_org, v_set, case when e.driver_paid then 'reimbursement' else 'deduction' end::line_direction,
            initcap(replace(e.category::text, '_', ' ')) || coalesce(' · ' || nullif(e.vendor, ''), '') || coalesce(' · ' || nullif(e.description, ''), ''),
            e.load_id, e.id, e.category, e.amount_cents,
            jsonb_build_object('text', case when e.driver_paid then 'you paid ' else 'company paid ' end
                                       || to_char(e.spent_on, 'Mon DD')))
    returning id into v_line;
    update expenses set settled_line_id = v_line where id = e.id;
  end loop;

  -- 4. company fuel card, owner-operators and lease-purchase only
  if d.employment_type <> 'company_driver' then
    for f in select * from fuel_purchases
              where org_id = p_org and driver_id = p_driver and settled_line_id is null and expense_id is null
                and card_provider is not null and purchased_at::date <= p_end order by purchased_at loop
      insert into settlement_lines (org_id, settlement_id, direction, description, load_id, deduction_kind,
                                    quantity, amount_cents, calc_trace)
      values (p_org, v_set, 'deduction', 'Fuel · ' || coalesce(nullif(f.vendor, ''), upper(f.card_provider)) || ' · ' || coalesce(f.city || ', ', '') || f.state,
              f.load_id, 'fuel', f.gallons, f.total_cents - f.discount_cents,
              jsonb_build_object('text', _num(f.gallons) || ' gal on ' || to_char(f.purchased_at, 'Mon DD')
                                 || case when f.discount_cents > 0 then ', ' || _usd(f.discount_cents) || ' discount passed on' else '' end))
      returning id into v_line;
      update fuel_purchases set settled_line_id = v_line where id = f.id;
    end loop;
  end if;

  -- 5. recurring items (after earnings so % items see the gross)
  select coalesce(sum(amount_cents), 0) into v_gross from settlement_lines where settlement_id = v_set and direction = 'earning';
  for ri in select * from recurring_items
             where org_id = p_org and active and starts_on <= p_end and (ends_on is null or ends_on >= p_start)
               and (driver_id = p_driver or (driver_id is null and asset_id is not null and asset_id in
                     (select l.truck_id from load_drivers x join loads l on l.id = x.load_id
                       join settlement_lines sl on sl.load_id = l.id and sl.settlement_id = v_set
                      where x.driver_id = p_driver)))
               and (balance_target_cents is null or balance_cents < balance_target_cents) loop
    select max(s.period_end) into v_last from settlement_lines sl join settlements s on s.id = sl.settlement_id
     where sl.recurring_item_id = ri.id and s.status <> 'void' and s.id <> v_set;
    v_n := case ri.frequency
      when 'weekly'      then case when v_last is null or v_last < p_start then v_weeks else 0 end
      when 'biweekly'    then case when v_last is null or v_last <= p_end - 14 then 1 else 0 end
      when 'semimonthly' then case when v_last is null or v_last <= p_end - 15 then 1 else 0 end
      when 'monthly'     then case when v_last is null or date_trunc('month', v_last) < date_trunc('month', p_end) then 1 else 0 end
    end;
    continue when v_n = 0;
    v_amt := case when ri.pct is not null then v_gross * ri.pct else coalesce(ri.amount_cents, 0) * v_n end;
    if ri.balance_target_cents is not null then v_amt := least(v_amt, ri.balance_target_cents - ri.balance_cents); end if;
    continue when round(v_amt) <= 0;
    insert into settlement_lines (org_id, settlement_id, direction, description, recurring_item_id, deduction_kind,
                                  quantity, unit_rate_cents, amount_cents, calc_trace)
    values (p_org, v_set, ri.direction, ri.description, ri.id, ri.kind,
            case when ri.pct is null then v_n end, case when ri.pct is null then ri.amount_cents end, round(v_amt)::bigint,
            jsonb_build_object('text',
              case when ri.pct is not null then _num(ri.pct * 100) || '% of ' || _usd(v_gross) || ' gross'
                   else v_n || ' × ' || _usd(ri.amount_cents) || ' ' || ri.frequency end
              || case when ri.balance_target_cents is not null
                      then ' · ' || _usd(ri.balance_cents + round(v_amt)) || ' of ' || _usd(ri.balance_target_cents) || ' after this' else '' end));
  end loop;

  perform _recalc_settlement(v_set);
  return v_set;
end $$;

-- Dispatcher commission / office salary statement ------------------------
create or replace function build_commission_settlement(p_org uuid, p_member uuid, p_start date, p_end date,
                                                       p_notes text default null, p_supersedes uuid default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare m record; v_set uuid; r record; ld record; v_base bigint; v_weeks int;
begin
  if not has_role(p_org, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_start is null or p_end is null or p_end < p_start then raise exception 'pick a pay period'; end if;
  select * into m from members where id = p_member and org_id = p_org;
  if m.id is null then raise exception 'member not in org'; end if;
  if m.pay_profile_id is null then raise exception 'give this person a pay profile first'; end if;
  v_weeks := greatest(1, round((p_end - p_start + 1) / 7.0))::int;

  insert into settlements (org_id, number, period_start, period_end, member_id, notes, supersedes_id)
  values (p_org, _settlement_number(p_org), p_start, p_end, p_member, p_notes, p_supersedes)
  returning id into v_set;

  for r in select * from pay_rules where pay_profile_id = m.pay_profile_id
              and effective_from <= p_end and (effective_to is null or effective_to >= p_start) loop
    if r.kind = 'weekly_flat' and r.rate_cents > 0 then
      insert into settlement_lines (org_id, settlement_id, direction, description, pay_rule_id, quantity, unit_rate_cents, amount_cents, calc_trace)
      values (p_org, v_set, 'earning', 'Weekly salary', r.id, v_weeks, r.rate_cents, round(v_weeks * r.rate_cents)::bigint,
              jsonb_build_object('text', v_weeks || ' wk × ' || _usd(r.rate_cents)));
    elsif r.kind = 'commission_pct' then
      for ld in select * from loads x
                where x.org_id = p_org and x.dispatcher_id = p_member and x.status in ('delivered','completed','tonu')
                  and _delivered_on(x.id) <= p_end
                  and not exists (select 1 from settlement_lines sl join settlements s on s.id = sl.settlement_id
                                   where sl.load_id = x.id and sl.pay_rule_id is not null
                                     and s.member_id = p_member and s.status <> 'void')
                order by x.load_number loop
        v_base := ld.linehaul_cents + case when coalesce(r.pct_basis, 'gross') = 'gross' then
                    ld.fuel_surcharge_cents + coalesce((select sum(amount_cents) from load_charges
                                                       where load_id = ld.id and party = 'customer'), 0) else 0 end;
        continue when round(v_base * r.pct) <= 0;
        insert into settlement_lines (org_id, settlement_id, direction, description, load_id, pay_rule_id, amount_cents, calc_trace)
        values (p_org, v_set, 'earning', 'Load ' || ld.load_number || ' · Commission', ld.id, r.id, round(v_base * r.pct)::bigint,
                jsonb_build_object('text', _num(r.pct * 100) || '% of ' || _usd(v_base), 'delivered_on', _delivered_on(ld.id)));
      end loop;
    end if;
  end loop;

  insert into settlement_lines (org_id, settlement_id, direction, description, load_id, load_charge_id, quantity, unit_rate_cents, amount_cents)
  select p_org, v_set, case when lc.amount_cents > 0 then 'earning' else 'deduction' end::line_direction,
         coalesce(ct.name, lc.note, 'Load charge') || ' · load ' || l.load_number, l.id, lc.id,
         lc.quantity, abs(lc.unit_rate_cents), abs(lc.amount_cents)
    from load_charges lc join loads l on l.id = lc.load_id left join charge_types ct on ct.id = lc.charge_type_id
   where lc.org_id = p_org and lc.payee_member_id = p_member and lc.amount_cents <> 0
     and l.status in ('delivered','completed','tonu') and _delivered_on(l.id) <= p_end
     and not exists (select 1 from settlement_lines sl join settlements s on s.id = sl.settlement_id
                      where sl.load_charge_id = lc.id and s.status <> 'void');

  perform _recalc_settlement(v_set);
  return v_set;
end $$;

-- Editing a draft --------------------------------------------------------
create or replace function add_settlement_line(p_settlement uuid, p_direction line_direction, p_description text,
                                               p_amount_cents bigint, p_kind deduction_kind default null,
                                               p_load uuid default null, p_note text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_org uuid; v_status settlement_status; v_id uuid;
begin
  select org_id, status into v_org, v_status from settlements where id = p_settlement;
  if v_org is null or not has_role(v_org, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_status <> 'draft' then raise exception 'settlement is %; void and reissue instead of editing', v_status; end if;
  if coalesce(p_amount_cents, 0) <= 0 then raise exception 'amount must be more than zero'; end if;
  if nullif(trim(p_description), '') is null then raise exception 'say what the line is for'; end if;
  if p_load is not null and not exists (select 1 from loads where id = p_load and org_id = v_org) then
    raise exception 'load not in org';
  end if;
  insert into settlement_lines (org_id, settlement_id, direction, description, load_id, deduction_kind, amount_cents, calc_trace)
  values (v_org, p_settlement, p_direction, trim(p_description), p_load,
          case when p_direction = 'deduction' then coalesce(p_kind, 'other') else p_kind end,
          p_amount_cents, jsonb_build_object('text', coalesce(nullif(trim(p_note), ''), 'added by hand')))
  returning id into v_id;
  perform _recalc_settlement(p_settlement);
  return v_id;
end $$;

-- Removing a line frees its expense / fuel buy / load for the next statement.
create or replace function remove_settlement_line(p_line uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid; v_set uuid; v_status settlement_status;
begin
  select s.org_id, s.id, s.status into v_org, v_set, v_status
    from settlement_lines sl join settlements s on s.id = sl.settlement_id where sl.id = p_line;
  if v_org is null or not has_role(v_org, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_status <> 'draft' then raise exception 'settlement is %; void and reissue instead of editing', v_status; end if;
  delete from settlement_lines where id = p_line;
  perform _recalc_settlement(v_set);
end $$;

create or replace function delete_settlement(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid; v_status settlement_status;
begin
  select org_id, status into v_org, v_status from settlements where id = p_id;
  if v_org is null or not has_role(v_org, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_status <> 'draft' then raise exception 'only a draft can be deleted; void it instead'; end if;
  delete from settlements where id = p_id;
end $$;

-- Approve, pay, void ------------------------------------------------------
create or replace function approve_settlement(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid; v_status settlement_status;
begin
  select org_id, status into v_org, v_status from settlements where id = p_id;
  if v_org is null or not has_role(v_org, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_status <> 'draft' then raise exception 'settlement is already %', v_status; end if;
  perform _recalc_settlement(p_id);
  update settlements set status = 'approved', approved_by = _my_member(v_org), approved_at = now() where id = p_id;
  -- escrow / advance balances move only when the statement is final
  update recurring_items ri set balance_cents = ri.balance_cents + x.amt
    from (select recurring_item_id, sum(amount_cents) amt from settlement_lines
           where settlement_id = p_id and recurring_item_id is not null group by recurring_item_id) x
   where ri.id = x.recurring_item_id;
end $$;

create or replace function pay_settlement(p_id uuid, p_method payment_method, p_ref text default null, p_paid_on date default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid; v_status settlement_status;
begin
  select org_id, status into v_org, v_status from settlements where id = p_id;
  if v_org is null or not has_role(v_org, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_status <> 'approved' then raise exception 'approve the settlement before paying it'; end if;
  update settlements set status = 'paid', payment_method = p_method, payment_ref = nullif(trim(p_ref), ''),
         paid_at = coalesce(p_paid_on::timestamptz, now()) where id = p_id;
end $$;

-- Void a frozen statement. With p_reissue, build a fresh draft for the same
-- person and period that points back at it. Returns the new draft (or null).
create or replace function void_settlement(p_id uuid, p_reissue boolean default false, p_reason text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare s record;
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
    return build_settlement(s.org_id, s.driver_id, s.period_start, s.period_end, s.notes, p_id);
  end if;
  return build_commission_settlement(s.org_id, s.member_id, s.period_start, s.period_end, s.notes, p_id);
end $$;

-- A driver flags a line they think is wrong; the office clears it.
create or replace function set_line_dispute(p_line uuid, p_disputed boolean, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare s record;
begin
  select st.* into s from settlement_lines sl join settlements st on st.id = sl.settlement_id where sl.id = p_line;
  if s.id is null then raise exception 'not allowed' using errcode = '42501'; end if;
  if not (has_role(s.org_id, 'owner', 'admin', 'accountant')
          or (has_role(s.org_id, 'driver') and s.driver_id in (select my_driver_ids()) and s.status in ('approved','paid'))) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if s.status = 'void' then raise exception 'settlement is void'; end if;
  update settlement_lines set disputed = p_disputed,
         dispute_note = case when p_disputed then nullif(trim(p_note), '') else dispute_note end
   where id = p_line;
end $$;

-- Who is owed pay right now -----------------------------------------------
create or replace function pay_pending(p_org uuid, p_end date default current_date)
returns table (driver_id uuid, driver_name text, employment_type employment_type, has_profile boolean,
               loads int, expenses int, last_period_end date, open_drafts int)
language sql stable security definer set search_path = public as $$
  select d.id, trim(coalesce(d.first_name, '') || ' ' || coalesce(d.last_name, '')), d.employment_type,
         d.pay_profile_id is not null,
         (select count(*)::int from load_drivers x join loads l on l.id = x.load_id
           where x.driver_id = d.id and x.rejected_at is null and l.status in ('delivered','completed','tonu')
             and _delivered_on(l.id) <= p_end
             and not exists (select 1 from settlement_lines sl join settlements s on s.id = sl.settlement_id
                              where sl.load_id = l.id and sl.pay_rule_id is not null and s.driver_id = d.id and s.status <> 'void')),
         (select count(*)::int from expenses e where e.driver_id = d.id and e.settled_line_id is null
             and e.driver_paid <> e.charge_to_driver and e.spent_on <= p_end),
         (select max(s.period_end) from settlements s where s.driver_id = d.id and s.status <> 'void'),
         (select count(*)::int from settlements s where s.driver_id = d.id and s.status = 'draft')
    from drivers d
   where d.org_id = p_org and has_role(p_org, 'owner', 'admin', 'accountant', 'dispatcher')
     and (d.termination_date is null or d.termination_date > p_end)
   order by 2
$$;
