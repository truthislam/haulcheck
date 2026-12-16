-- =====================================================================
-- Module 12: Ctrl K data search.
-- Run AFTER tracking.sql.
--   * global_search(org, q) finds loads, drivers, trucks/trailers, contacts,
--     locations, invoices and driver pay statements in one call
--   * security invoker: RLS still decides what the caller can see; on top of
--     that, money records (invoices, settlements) are only searched for
--     owner / admin / accountant, and drivers get "not allowed" (their phone
--     app has no search)
--   * a load matches on our number, the broker's ref, PO numbers, the
--     customer, or a stop name / city; a driver also matches on phone digits
-- =====================================================================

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

  -- loads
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

  -- drivers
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

  -- trucks and trailers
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

  -- contacts (brokers, shippers, factoring)
  out := out || coalesce((select jsonb_agg(x) from (
    select jsonb_build_object('kind', 'customer', 'id', c.id, 'title', c.name,
             'sub', concat_ws(' · ', 'MC ' || nullif(c.mc_number, ''), nullif(c.phone, ''),
                    case when c.archived_at is not null then 'archived' end)) x
      from customers c
     where c.org_id = p_org
       and (c.name ilike pat or c.mc_number ilike pat or c.dot_number ilike pat or c.billing_email::text ilike pat)
     order by (c.archived_at is null) desc, (c.name ilike pre) desc, c.name
     limit n) t), '[]'::jsonb);

  -- locations
  out := out || coalesce((select jsonb_agg(x) from (
    select jsonb_build_object('kind', 'location', 'id', lo.id, 'title', lo.name,
             'sub', concat_ws(', ', lo.address->>'city', lo.address->>'state')) x
      from locations lo
     where lo.org_id = p_org
       and (lo.name ilike pat or lo.address->>'city' ilike pat or lo.address->>'line1' ilike pat)
     order by (lo.name ilike pre) desc, lo.name
     limit n) t), '[]'::jsonb);

  if money then
    -- invoices
    out := out || coalesce((select jsonb_agg(x) from (
      select jsonb_build_object('kind', 'invoice', 'id', i.id, 'title', 'Invoice ' || i.number,
               'sub', concat_ws(' · ', c.name, i.status::text, i.total_cents)) x
        from invoices i join customers c on c.id = i.customer_id
       where i.org_id = p_org and (i.number ilike pat or c.name ilike pat)
       order by (i.number ilike pre) desc, i.created_at desc
       limit n) t), '[]'::jsonb);

    -- driver pay statements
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

-- search helps the stop/city match on bigger fleets
create index if not exists load_stops_city_idx on load_stops ((address->>'city'));
