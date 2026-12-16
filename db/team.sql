-- =====================================================================
-- Haulcheck: team, settings, CSV import. Loads after reports.sql.
-- invites          : owner/admin invite a person by link (token shown once).
-- members guard    : an org always keeps an owner; only owners touch owners.
-- save_org_settings: company profile, numbering, invoice branding, factoring.
-- import_*         : CSV import of drivers, trucks/trailers and loads.
-- =====================================================================

-- ---------- invites
create table if not exists invites (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references organizations(id) on delete cascade,
  email       citext,
  role        member_role not null,
  driver_id   uuid references drivers(id) on delete set null,
  token_hash  text not null unique,
  invited_by  uuid references members(id) on delete set null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '7 days',
  accepted_at timestamptz,
  accepted_by uuid,
  revoked_at  timestamptz
);
create index if not exists invites_org_idx on invites(org_id);
create index if not exists invites_driver_idx on invites(driver_id);
create index if not exists invites_invited_by_idx on invites(invited_by);
alter table invites enable row level security;
drop policy if exists invites_read on invites;
create policy invites_read on invites for select using (has_role(org_id, 'owner', 'admin'));
-- no write policies: invites change only through the functions below.

create or replace function _token_hash(p_token text) returns text
language sql immutable set search_path = public as $$
  select encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex')
$$;

-- Returns {id, token}. The token is only ever shown here; the table keeps its hash.
create or replace function create_invite(p_org uuid, p_email text, p_role member_role, p_driver uuid default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_token text; v_id uuid; v_me uuid;
begin
  if not has_role(p_org, 'owner', 'admin') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_role = 'owner' and not has_role(p_org, 'owner') then
    raise exception 'only an owner can invite an owner' using errcode = '42501';
  end if;
  if p_driver is not null then
    if not exists (select 1 from drivers where id = p_driver and org_id = p_org) then
      raise exception 'driver not in org';
    end if;
    if exists (select 1 from drivers where id = p_driver and member_id is not null) then
      raise exception 'that driver already has a login';
    end if;
  end if;
  if nullif(trim(p_email), '') is not null and trim(p_email) !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'email looks wrong';
  end if;
  select id into v_me from members where org_id = p_org and user_id = auth.uid() and archived_at is null;
  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into invites (org_id, email, role, driver_id, token_hash, invited_by)
  values (p_org, nullif(trim(p_email), ''), p_role, p_driver, _token_hash(v_token), v_me)
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'token', v_token);
end $$;

create or replace function revoke_invite(p_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare v_org uuid; v_role member_role;
begin
  select org_id, role into v_org, v_role from invites where id = p_id;
  if v_org is null or not has_role(v_org, 'owner', 'admin') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_role = 'owner' and not has_role(v_org, 'owner') then
    raise exception 'only an owner can change an owner' using errcode = '42501';
  end if;
  update invites set revoked_at = now() where id = p_id and accepted_at is null and revoked_at is null;
end $$;

-- What the join page shows before the person accepts.
create or replace function invite_preview(p_token text)
returns table (org_name text, role member_role, email text)
language sql stable security definer set search_path = public as $$
  select o.name, i.role, i.email::text
    from invites i join organizations o on o.id = i.org_id
   where i.token_hash = _token_hash(p_token)
     and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
     and auth.uid() is not null
$$;

create or replace function accept_invite(p_token text)
returns uuid
language plpgsql security definer set search_path = public as $$
declare i invites; v_member uuid; v_email text;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  select * into i from invites where token_hash = _token_hash(p_token) for update;
  if i.id is null or i.accepted_at is not null or i.revoked_at is not null or i.expires_at <= now() then
    raise exception 'this invite link is not valid any more';
  end if;
  if exists (select 1 from members where user_id = auth.uid() and archived_at is null) then
    raise exception 'already a member of an organization';
  end if;
  v_email := nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'email';
  if i.email is not null and v_email is not null and lower(v_email) <> lower(i.email::text) then
    raise exception 'this invite was sent to a different email';
  end if;
  insert into members (org_id, user_id, role, invited_at, joined_at)
  values (i.org_id, auth.uid(), i.role, i.created_at, now())
  on conflict (org_id, user_id) do update
    set role = excluded.role, archived_at = null, joined_at = now()
  returning id into v_member;
  if i.driver_id is not null then
    update drivers set member_id = v_member where id = i.driver_id and member_id is null;
  end if;
  update invites set accepted_at = now(), accepted_by = auth.uid() where id = i.id;
  return i.org_id;
end $$;

-- ---------- members guard: every org keeps an owner, only owners touch owners
create or replace function _members_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_org uuid := coalesce(new.org_id, old.org_id);
begin
  if auth.uid() is null or not exists (select 1 from organizations where id = v_org) then
    return coalesce(new, old);
  end if;
  -- removing or demoting an active owner
  if tg_op in ('UPDATE', 'DELETE') and old.role = 'owner' and old.archived_at is null
     and (tg_op = 'DELETE' or new.role <> 'owner' or new.archived_at is not null) then
    if not has_role(v_org, 'owner') then
      raise exception 'only an owner can change an owner' using errcode = '42501';
    end if;
    if not exists (select 1 from members where org_id = v_org and role = 'owner'
                    and archived_at is null and id <> old.id) then
      raise exception 'an organization needs at least one owner';
    end if;
  end if;
  -- making someone an owner
  if tg_op = 'UPDATE' and new.role = 'owner' and new.archived_at is null
     and (old.role <> 'owner' or old.archived_at is not null) and not has_role(v_org, 'owner') then
    raise exception 'only an owner can make an owner' using errcode = '42501';
  end if;
  if tg_op = 'INSERT' and new.role = 'owner' and not has_role(v_org, 'owner')
     and exists (select 1 from members where org_id = v_org and archived_at is null) then
    raise exception 'only an owner can make an owner' using errcode = '42501';
  end if;
  return coalesce(new, old);
end $$;
drop trigger if exists members_guard on members;
create trigger members_guard before insert or update or delete on members
  for each row execute function _members_guard();

create or replace function set_member_role(p_member uuid, p_role member_role)
returns void
language plpgsql security definer set search_path = public as $$
declare v_org uuid;
begin
  select org_id into v_org from members where id = p_member;
  if v_org is null or not has_role(v_org, 'owner', 'admin') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update members set role = p_role where id = p_member;
end $$;

create or replace function archive_member(p_member uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare v_org uuid;
begin
  select org_id into v_org from members where id = p_member;
  if v_org is null or not has_role(v_org, 'owner', 'admin') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update members set archived_at = now() where id = p_member and archived_at is null;
  update drivers set member_id = null where member_id = p_member;
end $$;

-- ---------- numbering: prefix per document type, set in settings
create or replace function next_number(p_org uuid, p_name text, p_prefix text)
returns text language plpgsql security definer set search_path = public as $$
declare v bigint; v_prefix text;
begin
  insert into org_counters(org_id, name, value) values (p_org, p_name, 1000)
  on conflict (org_id, name) do nothing;
  update org_counters set value = value + 1
   where org_id = p_org and name = p_name
  returning value into v;
  select coalesce(nullif(settings->'numbering'->p_name->>'prefix', ''), p_prefix)
    into v_prefix from organizations where id = p_org;
  return coalesce(v_prefix, p_prefix) || v;
end $$;

create or replace function org_numbering(p_org uuid)
returns table (name text, prefix text, next_value bigint)
language plpgsql stable security definer set search_path = public as $$
begin
  if app_role(p_org) is null then raise exception 'not allowed' using errcode = '42501'; end if;
  return query
  select d.n, coalesce(nullif(o.settings->'numbering'->d.n->>'prefix', ''), d.p),
         coalesce((select c.value from org_counters c where c.org_id = p_org and c.name = d.n), 1000) + 1
    from (values ('load', 'L-', 1), ('invoice', 'INV-', 2), ('settlement', 'ST-', 3), ('work_order', 'WO-', 4)) d(n, p, s)
    cross join organizations o
   where o.id = p_org
   order by d.s;
end $$;

-- p: {profile:{...}, numbering:{load:{prefix,next},...}, branding:{invoice_footer,remit_to}, factoring:{default_company_id}}
-- Only the keys present are changed.
create or replace function save_org_settings(p_org uuid, p jsonb)
returns void
language plpgsql security definer set search_path = public as $$
declare pr jsonb := p->'profile'; k text; n jsonb; v_next bigint; v_s jsonb; v_fc uuid;
begin
  if not has_role(p_org, 'owner', 'admin') then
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
    update organizations set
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

  if p ? 'branding' then
    v_s := jsonb_set(v_s, '{branding}', coalesce(v_s->'branding', '{}') || jsonb_strip_nulls(jsonb_build_object(
             'invoice_footer', case when p->'branding' ? 'invoice_footer' then coalesce(p->'branding'->>'invoice_footer', '') end,
             'remit_to',       case when p->'branding' ? 'remit_to' then coalesce(p->'branding'->>'remit_to', '') end)), true);
  end if;

  if p ? 'factoring' then
    v_fc := nullif(p->'factoring'->>'default_company_id', '')::uuid;
    if v_fc is not null and not exists
       (select 1 from customers where id = v_fc and org_id = p_org and is_factoring_company) then
      raise exception 'pick a factoring company from your customers';
    end if;
    v_s := jsonb_set(v_s, '{factoring}', coalesce(v_s->'factoring', '{}') ||
             jsonb_build_object('default_company_id', v_fc), true);
  end if;

  update organizations set settings = v_s where id = p_org;
end $$;

-- ---------- CSV import. Each returns {inserted, skipped, errors:[{row, error}]}.
-- Rows are 1-based as the person sees them in their file (after the header).
create or replace function import_drivers(p_org uuid, p_rows jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare r jsonb; i int := 0; v_ins int := 0; v_skip int := 0; v_err jsonb := '[]';
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then raise exception 'rows must be a list'; end if;
  if jsonb_array_length(p_rows) > 2000 then raise exception 'at most 2000 rows at a time'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    i := i + 1;
    begin
      if coalesce(trim(r->>'first_name'), '') = '' or coalesce(trim(r->>'last_name'), '') = '' then
        raise exception 'first and last name are required';
      end if;
      if exists (select 1 from drivers d where d.org_id = p_org and (
                   (nullif(trim(r->>'email'), '') is not null and lower(d.email::text) = lower(trim(r->>'email')))
                or (nullif(trim(r->>'cdl_number'), '') is not null and upper(d.cdl_number) = upper(trim(r->>'cdl_number'))))) then
        v_skip := v_skip + 1;
        continue;
      end if;
      insert into drivers (org_id, first_name, last_name, email, phone, employment_type, driver_code,
                           hire_date, cdl_number, cdl_state, cdl_expires_on, medical_expires_on)
      values (p_org, trim(r->>'first_name'), trim(r->>'last_name'),
              nullif(trim(r->>'email'), '')::citext, nullif(trim(r->>'phone'), ''),
              coalesce(nullif(r->>'employment_type', '')::employment_type, 'company_driver'),
              nullif(trim(r->>'driver_code'), ''),
              nullif(r->>'hire_date', '')::date, nullif(upper(trim(r->>'cdl_number')), ''),
              nullif(upper(trim(r->>'cdl_state')), ''),
              nullif(r->>'cdl_expires_on', '')::date, nullif(r->>'medical_expires_on', '')::date);
      v_ins := v_ins + 1;
    exception when others then
      v_err := v_err || jsonb_build_object('row', i, 'error', sqlerrm);
    end;
  end loop;
  return jsonb_build_object('inserted', v_ins, 'skipped', v_skip, 'errors', v_err);
end $$;

create or replace function import_assets(p_org uuid, p_rows jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare r jsonb; i int := 0; v_ins int := 0; v_skip int := 0; v_err jsonb := '[]'; v_id uuid;
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher', 'maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then raise exception 'rows must be a list'; end if;
  if jsonb_array_length(p_rows) > 2000 then raise exception 'at most 2000 rows at a time'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    i := i + 1;
    begin
      if coalesce(r->>'kind', '') not in ('truck', 'trailer') then raise exception 'type must be truck or trailer'; end if;
      if coalesce(trim(r->>'unit_number'), '') = '' then raise exception 'unit number is required'; end if;
      v_id := null;
      insert into assets (org_id, kind, unit_number, equipment_type, vin, make, model, year, plate, plate_state,
                          registration_expires_on, insurance_expires_on, odometer_miles)
      values (p_org, (r->>'kind')::asset_kind, trim(r->>'unit_number'),
              nullif(r->>'equipment_type', '')::equipment_type, nullif(upper(trim(r->>'vin')), ''),
              nullif(trim(r->>'make'), ''), nullif(trim(r->>'model'), ''), nullif(r->>'year', '')::int,
              nullif(upper(trim(r->>'plate')), ''), nullif(upper(trim(r->>'plate_state')), ''),
              nullif(r->>'registration_expires_on', '')::date, nullif(r->>'insurance_expires_on', '')::date,
              nullif(r->>'odometer_miles', '')::int)
      on conflict (org_id, kind, unit_number) do nothing
      returning id into v_id;
      if v_id is null then v_skip := v_skip + 1; else v_ins := v_ins + 1; end if;
    exception when others then
      v_err := v_err || jsonb_build_object('row', i, 'error', sqlerrm);
    end;
  end loop;
  return jsonb_build_object('inserted', v_ins, 'skipped', v_skip, 'errors', v_err);
end $$;

-- One pickup + one delivery per row. Customer matched by name, else created.
-- Skips a row whose customer_ref already exists on a load for that customer.
create or replace function import_loads(p_org uuid, p_rows jsonb)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare r jsonb; i int := 0; v_ins int := 0; v_skip int := 0; v_err jsonb := '[]';
        v_cust uuid; v_load uuid; v_ref text;
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then raise exception 'rows must be a list'; end if;
  if jsonb_array_length(p_rows) > 2000 then raise exception 'at most 2000 rows at a time'; end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    i := i + 1;
    begin
      if coalesce(trim(r->>'pickup_city'), '') = '' or coalesce(trim(r->>'delivery_city'), '') = '' then
        raise exception 'pickup city and delivery city are required';
      end if;
      if r->>'linehaul_cents' is null then raise exception 'rate is required'; end if;
      v_cust := null;
      if coalesce(trim(r->>'customer'), '') <> '' then
        select id into v_cust from customers
         where org_id = p_org and lower(name) = lower(trim(r->>'customer')) and archived_at is null
         order by created_at limit 1;
        if v_cust is null then
          insert into customers (org_id, name, is_broker) values (p_org, trim(r->>'customer'), true)
          returning id into v_cust;
        end if;
      end if;
      v_ref := nullif(trim(r->>'customer_ref'), '');
      if v_ref is not null and exists (select 1 from loads where org_id = p_org and customer_ref = v_ref
                                         and customer_id is not distinct from v_cust) then
        v_skip := v_skip + 1;
        continue;
      end if;
      v_load := create_load(p_org, jsonb_strip_nulls(jsonb_build_object(
        'customer_id', v_cust, 'customer_ref', v_ref,
        'linehaul_cents', (r->>'linehaul_cents')::bigint,
        'loaded_miles', nullif(r->>'loaded_miles', ''),
        'equipment_type', nullif(r->>'equipment_type', ''),
        'commodity', nullif(trim(r->>'commodity'), ''),
        'weight_lbs', nullif(r->>'weight_lbs', ''),
        'stops', jsonb_build_array(
          jsonb_strip_nulls(jsonb_build_object('type', 'pickup', 'name', nullif(trim(r->>'pickup_name'), ''),
            'address', jsonb_strip_nulls(jsonb_build_object('city', trim(r->>'pickup_city'),
                         'state', nullif(upper(trim(r->>'pickup_state')), ''), 'zip', nullif(trim(r->>'pickup_zip'), ''))),
            'appt_start', nullif(r->>'pickup_date', ''))),
          jsonb_strip_nulls(jsonb_build_object('type', 'delivery', 'name', nullif(trim(r->>'delivery_name'), ''),
            'address', jsonb_strip_nulls(jsonb_build_object('city', trim(r->>'delivery_city'),
                         'state', nullif(upper(trim(r->>'delivery_state')), ''), 'zip', nullif(trim(r->>'delivery_zip'), ''))),
            'appt_start', nullif(r->>'delivery_date', '')))))));
      update loads set source = 'import' where id = v_load;
      v_ins := v_ins + 1;
    exception when others then
      v_err := v_err || jsonb_build_object('row', i, 'error', sqlerrm);
    end;
  end loop;
  return jsonb_build_object('inserted', v_ins, 'skipped', v_skip, 'errors', v_err);
end $$;

-- ---------- grants
do $$
declare f text;
begin
  foreach f in array array[
    'create_invite(uuid, text, member_role, uuid)', 'revoke_invite(uuid)', 'invite_preview(text)',
    'accept_invite(text)', 'set_member_role(uuid, member_role)', 'archive_member(uuid)',
    'org_numbering(uuid)', 'save_org_settings(uuid, jsonb)',
    'import_drivers(uuid, jsonb)', 'import_assets(uuid, jsonb)', 'import_loads(uuid, jsonb)']
  loop
    execute 'revoke execute on function ' || f || ' from public';
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute 'revoke execute on function ' || f || ' from anon';
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute 'grant execute on function ' || f || ' to authenticated';
    end if;
  end loop;
  execute 'revoke execute on function _members_guard() from public';
  execute 'revoke execute on function _token_hash(text) from public';
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke execute on function _members_guard() from anon';
    execute 'revoke execute on function _token_hash(text) from anon';
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke execute on function _members_guard() from authenticated';
    execute 'revoke execute on function _token_hash(text) from authenticated';
  end if;
end $$;
