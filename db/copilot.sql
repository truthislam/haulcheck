-- =====================================================================
-- Haulcheck Co-Pilot RLS-Scoped Read RPCs
-- Loaded after integrations.sql.
-- Zero silent mutations: returns strictly authorized context for the
-- signed-in office member using security invoker / role checks so the
-- Co-Pilot can inspect live state and stage confirmation previews.
-- =====================================================================

-- Complete operational snapshot for the current user's org and current focus.
-- Uses role-scoped checks: dispatchers see dispatch/fleet/compliance only (no money totals),
-- while owner/admin/accountant see AR/money/settlements too. Drivers are excluded.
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
    'drivers', (select coalesce(jsonb_agg(trim(d.first_name || ' ' || coalesce(d.last_name,''))), '[]')
                  from load_drivers ld join drivers d on d.id = ld.driver_id
                 where ld.load_id = l.id and ld.rejected_at is null)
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
        'billing_status', l.billing_status, 'customer_id', l.customer_id,
        'customer_name', c.name, 'customer_ref', l.customer_ref,
        'loaded_miles', l.loaded_miles, 'empty_miles', l.empty_miles,
        'equipment_type', l.equipment_type,
        'linehaul_cents', case when v_can_money then l.linehaul_cents else null end,
        'fuel_surcharge_cents', case when v_can_money then l.fuel_surcharge_cents else null end,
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

-- Rank eligible drivers for a dispatch window with zero double-booking conflicts.
create or replace function copilot_find_drivers(
  p_org uuid, p_start timestamptz, p_end timestamptz default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_res jsonb;
begin
  if not has_role(p_org, 'owner','admin','dispatcher') then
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
  where d.org_id = p_org and d.archived_at is null and (d.termination_date is null or d.termination_date > current_date);
  return v_res;
end $$;

-- Evaluate prospective load revenue against trailing fleet cost-per-mile.
create or replace function copilot_evaluate_load(
  p_org uuid, p_revenue_cents bigint, p_loaded_miles numeric, p_empty_miles numeric default 0)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_tot_mi numeric;
  v_rev_rpm numeric;
  v_loaded_rpm numeric;
  v_hist_mi numeric;
  v_hist_cost numeric;
  v_cpm numeric;
  v_est_cost bigint;
  v_verdict text;
begin
  if not has_role(p_org, 'owner','admin','accountant','dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  v_tot_mi := greatest(coalesce(p_loaded_miles, 0) + coalesce(p_empty_miles, 0), 0);
  v_rev_rpm := case when v_tot_mi > 0 then round((p_revenue_cents / 100.0) / v_tot_mi, 2) else null end;
  v_loaded_rpm := case when coalesce(p_loaded_miles, 0) > 0 then round((p_revenue_cents / 100.0) / p_loaded_miles, 2) else null end;

  select coalesce(sum(loaded_miles + coalesce(empty_miles,0)), 0) into v_hist_mi
    from loads where org_id = p_org and status <> 'cancelled' and created_at > now() - interval '60 days';
  select coalesce(sum(amount_cents), 0) / 100.0 into v_hist_cost
    from money_ledger where org_id = p_org and direction = 'out' and day > current_date - 60;

  v_cpm := case when v_hist_mi > 100 and v_hist_cost > 0 then round(v_hist_cost / v_hist_mi, 2) else 1.75 end;
  v_est_cost := round(v_tot_mi * v_cpm * 100)::bigint;
  v_verdict := case
    when v_rev_rpm is null then 'unknown'
    when v_rev_rpm >= v_cpm + 0.50 then 'strong'
    when v_rev_rpm >= v_cpm + 0.10 then 'acceptable'
    when v_rev_rpm >= v_cpm then 'thin'
    else 'below_cost'
  end;

  return jsonb_build_object(
    'revenue_cents', p_revenue_cents,
    'total_miles', v_tot_mi,
    'all_in_rpm_usd', v_rev_rpm,
    'loaded_rpm_usd', v_loaded_rpm,
    'fleet_cpm_usd', v_cpm,
    'estimated_cost_cents', v_est_cost,
    'estimated_profit_cents', p_revenue_cents - v_est_cost,
    'verdict', v_verdict
  );
end $$;

do $$
declare fn text;
begin
  for fn in select unnest(array[
    'copilot_org_snapshot(uuid,text,uuid)',
    'copilot_find_drivers(uuid,timestamptz,timestamptz)',
    'copilot_evaluate_load(uuid,bigint,numeric,numeric)'
  ]) loop
    execute 'revoke execute on function ' || fn || ' from public';
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute 'grant execute on function ' || fn || ' to authenticated';
    end if;
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute 'revoke execute on function ' || fn || ' from anon';
    end if;
  end loop;
end $$;
