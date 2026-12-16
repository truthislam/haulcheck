-- =====================================================================
-- Haulcheck External Integrations, Email Pipelines & Billing
-- Loaded after parity.sql.
-- Strict credential isolation: org_integrations and raw Stripe columns
-- on subscriptions are NEVER readable by authenticated or anon roles.
-- Clients read only sanitized RPC projections (integration_status,
-- subscription_summary). Edge Functions read/write via service_role.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. ENCRYPTED INTEGRATIONS STORE & SYNC LOGS
-- ---------------------------------------------------------------------
create table if not exists org_integrations (
  id                    uuid primary key default gen_random_uuid(),
  org_id                uuid not null references organizations(id) on delete cascade,
  provider              text not null check (provider in (
                          'quickbooks','xero','motive','samsara',
                          'efs','wex','comdata','tcs','gmail','outlook','stripe'
                        )),
  status                text not null default 'disconnected'
                        check (status in ('disconnected','connected','error')),
  external_account_id   text,
  external_name         text,
  encrypted_credentials text,
  token_expires_at      timestamptz,
  settings              jsonb not null default '{}',
  last_sync_at          timestamptz,
  last_error            text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (org_id, provider)
);
drop trigger if exists org_integrations_touch on org_integrations;
create trigger org_integrations_touch before update on org_integrations
  for each row execute function touch_updated_at();
alter table org_integrations enable row level security;
-- Zero client RLS policies and explicit table revoke: tokens never leave server.
revoke all on org_integrations from public, anon, authenticated;

create table if not exists integration_sync_logs (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references organizations(id) on delete cascade,
  provider       text not null,
  direction      text not null check (direction in ('pull','push','webhook')),
  entity_type    text not null,
  records_synced int not null default 0,
  status         text not null check (status in ('ok','partial','error')),
  detail         text,
  created_at     timestamptz not null default now()
);
create index if not exists integration_sync_logs_org_idx
  on integration_sync_logs (org_id, created_at desc);
alter table integration_sync_logs enable row level security;
drop policy if exists isl_read on integration_sync_logs;
create policy isl_read on integration_sync_logs for select
  using (has_role(org_id, 'owner','admin','accountant','dispatcher'));

-- ---------------------------------------------------------------------
-- 2. INBOUND EMAIL ADDRESSES & OUTBOUND EMAIL LOG
-- ---------------------------------------------------------------------
create table if not exists inbound_addresses (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references organizations(id) on delete cascade,
  alias_local     text not null unique,
  address         text not null unique,
  trusted_senders citext[] not null default '{}',
  auto_route      text not null default 'auto'
                  check (auto_route in ('auto','rate_con','relay_statement','fuel_receipt','shop_invoice')),
  active          boolean not null default true,
  created_at      timestamptz not null default now()
);
create unique index if not exists inbound_addresses_org_uq on inbound_addresses (org_id);
alter table inbound_addresses enable row level security;
drop policy if exists ia_read on inbound_addresses;
create policy ia_read on inbound_addresses for select
  using (has_role(org_id, 'owner','admin','dispatcher','accountant'));
drop policy if exists ia_write on inbound_addresses;
create policy ia_write on inbound_addresses for all
  using (has_role(org_id, 'owner','admin'))
  with check (has_role(org_id, 'owner','admin'));

create table if not exists outbound_emails (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references organizations(id) on delete cascade,
  kind         text not null check (kind in (
                 'invoice','factoring_packet','reminder','check_call',
                 'settlement','driver_invite','portal_invite','test','other'
               )),
  to_emails    citext[] not null,
  subject      text not null,
  body_preview text,
  related_type text,
  related_id   uuid,
  provider     text not null default 'resend',
  status       text not null default 'sent' check (status in ('queued','sent','failed','skipped_opt_out')),
  external_id  text,
  error        text,
  sent_by      uuid references members(id) on delete set null,
  sent_at      timestamptz,
  created_at   timestamptz not null default now()
);
create index if not exists outbound_emails_org_idx on outbound_emails (org_id, created_at desc);
alter table outbound_emails enable row level security;
drop policy if exists oe_read on outbound_emails;
create policy oe_read on outbound_emails for select
  using (has_role(org_id, 'owner','admin','dispatcher','accountant'));
drop policy if exists oe_write on outbound_emails;
create policy oe_write on outbound_emails for insert
  with check (has_role(org_id, 'owner','admin','dispatcher','accountant'));

-- ---------------------------------------------------------------------
-- 3. FUEL CARD REMEMBERED COLUMN MAPPINGS & SAAS SUBSCRIPTIONS
-- ---------------------------------------------------------------------
create table if not exists fuel_import_mappings (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references organizations(id) on delete cascade,
  provider   text not null,
  mapping    jsonb not null default '{}',
  updated_at timestamptz not null default now(),
  unique (org_id, provider)
);
drop trigger if exists fuel_import_mappings_touch on fuel_import_mappings;
create trigger fuel_import_mappings_touch before update on fuel_import_mappings
  for each row execute function touch_updated_at();
alter table fuel_import_mappings enable row level security;
drop policy if exists fim_read on fuel_import_mappings;
create policy fim_read on fuel_import_mappings for select
  using (has_role(org_id, 'owner','admin','accountant','dispatcher'));
drop policy if exists fim_write on fuel_import_mappings;
create policy fim_write on fuel_import_mappings for all
  using (has_role(org_id, 'owner','admin','accountant'))
  with check (has_role(org_id, 'owner','admin','accountant'));

create table if not exists subscriptions (
  id                     uuid primary key default gen_random_uuid(),
  org_id                 uuid not null unique references organizations(id) on delete cascade,
  plan                   text not null default 'trial' check (plan in ('trial','solo','fleet')),
  status                 text not null default 'trialing'
                         check (status in ('trialing','active','past_due','canceled')),
  truck_limit            int not null default 5,
  billable_trucks        int not null default 1,
  stripe_customer_id     text,
  stripe_subscription_id text,
  current_period_end     timestamptz,
  trial_ends_at          timestamptz not null default (now() + interval '14 days'),
  updated_at             timestamptz not null default now()
);
drop trigger if exists subscriptions_touch on subscriptions;
create trigger subscriptions_touch before update on subscriptions
  for each row execute function touch_updated_at();
alter table subscriptions enable row level security;
-- Strict lockout: Stripe IDs stay server-side only; clients read via subscription_summary().
revoke all on subscriptions from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 4. CLIENT-SAFE RPC PROJECTIONS
-- ---------------------------------------------------------------------
create or replace function integration_status(p_org uuid)
returns table (
  id uuid, provider text, status text, connected boolean,
  external_name text, settings jsonb, last_sync_at timestamptz, last_error text
)
language sql stable security definer set search_path = public as $$
  select oi.id, oi.provider, oi.status, (oi.status = 'connected'),
         oi.external_name, oi.settings, oi.last_sync_at, oi.last_error
    from org_integrations oi
   where oi.org_id = p_org
     and has_role(p_org, 'owner','admin','accountant','dispatcher')
   order by oi.provider
$$;

create or replace function save_integration_settings(p_org uuid, p_provider text, p_settings jsonb)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not has_role(p_org, 'owner','admin') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  insert into org_integrations (org_id, provider, settings)
  values (p_org, p_provider, coalesce(p_settings, '{}'::jsonb))
  on conflict (org_id, provider) do update
    set settings = org_integrations.settings || coalesce(p_settings, '{}'::jsonb);
end $$;

create or replace function disconnect_integration(p_org uuid, p_provider text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not has_role(p_org, 'owner','admin') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update org_integrations
     set status = 'disconnected', encrypted_credentials = null,
         token_expires_at = null, last_error = null
   where org_id = p_org and provider = p_provider;
end $$;

create or replace function ensure_inbound_address(p_org uuid) returns inbound_addresses
language plpgsql security definer set search_path = public as $$
declare r inbound_addresses; v_slug text; v_name text;
begin
  if not has_role(p_org, 'owner','admin','dispatcher','accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into r from inbound_addresses where org_id = p_org;
  if r.id is not null then return r; end if;

  select lower(regexp_replace(coalesce(name,'carrier'), '[^a-zA-Z0-9]+', '', 'g')) into v_name
    from organizations where id = p_org;
  v_slug := left(coalesce(nullif(v_name,''), 'fleet'), 12) || '-' || encode(gen_random_bytes(3), 'hex');
  insert into inbound_addresses (org_id, alias_local, address)
  values (p_org, v_slug, 'docs+' || v_slug || '@inbound.haulcheck.com')
  returning * into r;
  return r;
end $$;

create or replace function subscription_summary(p_org uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s subscriptions;
  o organizations;
  v_trucks int;
  v_plan text;
  v_est bigint;
begin
  if not has_role(p_org, 'owner','admin','accountant','dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select count(*)::int into v_trucks from assets
   where org_id = p_org and kind = 'truck' and archived_at is null and status <> 'inactive';
  select * into s from subscriptions where org_id = p_org;
  select * into o from organizations where id = p_org;

  v_plan := coalesce(s.plan, case when greatest(v_trucks, 1) <= 1 then 'solo' else 'fleet' end);
  if v_plan = 'trial' then
    v_plan := case when greatest(v_trucks, 1) <= 1 then 'solo' else 'fleet' end;
  end if;
  -- Solo $19/mo (1 truck); Fleet $29/mo base + $12/mo each extra truck. Drivers free.
  v_est := case when v_plan = 'solo' and greatest(v_trucks, 1) <= 1 then 1900
                else 2900 + greatest(v_trucks - 1, 0) * 1200 end;

  return jsonb_build_object(
    'plan', coalesce(s.plan, o.plan, 'trial'),
    'status', coalesce(s.status, 'trialing'),
    'active_trucks', v_trucks,
    'truck_limit', coalesce(s.truck_limit, 99),
    'estimated_monthly_cents', v_est,
    'current_period_end', s.current_period_end,
    'trial_ends_at', coalesce(s.trial_ends_at, o.trial_ends_at)
  );
end $$;

-- ---------------------------------------------------------------------
-- 5. SERVICE-ROLE-ONLY EDGE FUNCTION HELPERS
-- ---------------------------------------------------------------------
create or replace function _upsert_org_integration(
  p_org uuid, p_provider text, p_status text,
  p_ext_id text, p_ext_name text, p_creds text, p_exp timestamptz,
  p_err text default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  insert into org_integrations (
    org_id, provider, status, external_account_id, external_name,
    encrypted_credentials, token_expires_at, last_error, last_sync_at
  ) values (
    p_org, p_provider, p_status, p_ext_id, p_ext_name, p_creds, p_exp, p_err,
    case when p_status = 'connected' then now() else null end
  )
  on conflict (org_id, provider) do update set
    status = excluded.status,
    external_account_id = coalesce(excluded.external_account_id, org_integrations.external_account_id),
    external_name = coalesce(excluded.external_name, org_integrations.external_name),
    encrypted_credentials = coalesce(excluded.encrypted_credentials, org_integrations.encrypted_credentials),
    token_expires_at = coalesce(excluded.token_expires_at, org_integrations.token_expires_at),
    last_error = excluded.last_error
  returning id into v_id;
  return v_id;
end $$;

create or replace function _resolve_inbound_address(p_to_address text)
returns table (org_id uuid, auto_route text, trusted_senders citext[])
language sql stable security definer set search_path = public as $$
  select ia.org_id, ia.auto_route, ia.trusted_senders
    from inbound_addresses ia
   where ia.active and lower(ia.address) = lower(btrim(p_to_address))
   limit 1
$$;

create or replace function _queue_inbound_document(
  p_org uuid, p_kind text, p_storage_path text, p_file_name text, p_mime text,
  p_size bigint, p_sha256 text, p_email_meta jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare v_doc uuid; v_ex uuid;
begin
  if p_sha256 is not null then
    select id into v_doc from documents where org_id = p_org and sha256 = p_sha256;
    if v_doc is not null then
      select id into v_ex from document_extractions where document_id = v_doc order by created_at desc limit 1;
      if v_ex is not null then return v_ex; end if;
    end if;
  end if;
  if v_doc is null then
    insert into documents (org_id, type, storage_path, file_name, mime_type, size_bytes, sha256,
                           visible_to_driver, source, inbound_email)
    values (p_org, p_kind::doc_type, p_storage_path, p_file_name, p_mime, p_size, p_sha256,
            false, 'email_inbox', p_email_meta)
    returning id into v_doc;
  end if;
  insert into document_extractions (org_id, document_id, kind)
  values (p_org, v_doc, p_kind) returning id into v_ex;
  return v_ex;
end $$;

do $$
declare fn text;
begin
  for fn in select unnest(array[
    'integration_status(uuid)',
    'save_integration_settings(uuid,text,jsonb)',
    'disconnect_integration(uuid,text)',
    'ensure_inbound_address(uuid)',
    'subscription_summary(uuid)'
  ]) loop
    execute 'revoke execute on function ' || fn || ' from public';
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute 'grant execute on function ' || fn || ' to authenticated';
    end if;
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute 'revoke execute on function ' || fn || ' from anon';
    end if;
  end loop;

  for fn in select unnest(array[
    '_upsert_org_integration(uuid,text,text,text,text,text,timestamptz,text)',
    '_resolve_inbound_address(text)',
    '_queue_inbound_document(uuid,text,text,text,text,bigint,text,jsonb)'
  ]) loop
    execute 'revoke execute on function ' || fn || ' from public';
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute 'revoke execute on function ' || fn || ' from anon';
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute 'revoke execute on function ' || fn || ' from authenticated';
    end if;
  end loop;
end $$;
