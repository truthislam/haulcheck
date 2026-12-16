-- =====================================================================
-- Haulcheck: reports + Action Required. Loads after compliance.sql.
-- report_by      : profit scorecard per driver, truck, trailer, customer,
--                  dispatcher or lane for a date range.
-- action_required: one list of everything that needs a person today.
-- =====================================================================

-- A load is dated like the money ledger: earned_on, else the local day it
-- was created. Draft and cancelled loads are left out.
-- Team and relay loads: each driver gets a share of the load, by leg miles
-- when every driver has them, else split evenly.
create or replace function report_by(p_org uuid, p_dim text, p_from date, p_to date)
returns table (key_id uuid, label text, loads numeric, miles numeric, revenue_cents bigint,
               driver_pay_cents bigint, expense_cents bigint, profit_cents bigint, rate_per_mile numeric)
language plpgsql stable security definer set search_path = public as $$
begin
  if not has_role(p_org, 'owner', 'admin', 'accountant', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_dim not in ('driver', 'truck', 'trailer', 'customer', 'dispatcher', 'lane') then
    raise exception 'unknown report: %', p_dim using errcode = '22023';
  end if;
  return query
  with base as (
    select l.id, l.truck_id, l.trailer_id, l.customer_id, l.dispatcher_id,
           p.revenue_cents::numeric as rev, p.driver_pay_cents::numeric as pay,
           p.expense_cents::numeric as exp, p.total_miles::numeric as mi
      from loads l
      join organizations o on o.id = l.org_id
      join load_profit p on p.load_id = l.id
     where l.org_id = p_org and l.status not in ('draft', 'cancelled')
       and coalesce(l.earned_on, (l.created_at at time zone o.timezone)::date) between p_from and p_to
  ), share as (
    -- one row per (load, key, share 0..1)
    select b.id, b.truck_id as k, null::text as lbl, 1::numeric as s from base b where p_dim = 'truck'
    union all
    select b.id, b.trailer_id, null, 1 from base b where p_dim = 'trailer'
    union all
    select b.id, b.customer_id, null, 1 from base b where p_dim = 'customer'
    union all
    select b.id, b.dispatcher_id, null, 1 from base b where p_dim = 'dispatcher'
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
             when 'dispatcher' then (select nullif(trim(coalesce(m.first_name, '') || ' ' || coalesce(m.last_name, '')), '')
                                       from members m where m.id = a.k)
           end,
           case p_dim when 'driver' then 'No driver' when 'truck' then 'No truck' when 'trailer' then 'No trailer'
                      when 'customer' then 'No customer' else 'No dispatcher' end),
         round(a.n, 2), round(a.mi, 1), a.rev, a.pay, a.exp, a.rev - a.pay - a.exp,
         case when a.mi > 0 then round(a.rev / a.mi, 2) end
    from agg a
   order by a.rev - a.pay - a.exp desc;
end $$;

-- Everything that needs a person, worst first.
-- severity: 'high' (overdue / late now), 'medium' (due soon / missing paperwork).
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
    -- late stops: appointment window ended, nobody arrived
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
    -- booked but nobody assigned
    select 'no_driver', 'high', 'Load ' || l.load_number || ': no driver',
           'Booked with no driver assigned', l.id, '#/dispatch',
           (select (min(s.appt_start) at time zone o.timezone)::date from load_stops s where s.load_id = l.id)
      from loads l join organizations o on o.id = l.org_id
     where l.org_id = p_org and l.status in ('booked', 'assigned')
       and not exists (select 1 from load_drivers ld where ld.load_id = l.id and ld.rejected_at is null)
    union all
    -- delivered but paperwork missing (blocks invoicing)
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
    -- overdue invoices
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

revoke execute on function report_by(uuid, text, date, date) from public;
revoke execute on function action_required(uuid, date) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function report_by(uuid, text, date, date) from anon;
    revoke execute on function action_required(uuid, date) from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function report_by(uuid, text, date, date) to authenticated;
    grant execute on function action_required(uuid, date) to authenticated;
  end if;
end $$;
