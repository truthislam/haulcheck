-- =====================================================================
-- Supabase hardening — run AFTER books.sql (fixes security advisor warnings).
--   1. pin search_path on trigger functions
--   2. nobody signed-out can call any SECURITY DEFINER function
--   3. next_number() is only called from inside definer functions
-- RLS helpers (app_role, has_role, my_driver_ids, driver_on_load) stay
-- executable by authenticated: policies run them as the caller.
-- The remaining "authenticated can execute" warnings are the app's RPCs;
-- each checks has_role() itself.
-- =====================================================================
alter function touch_updated_at()          set search_path = public;
alter function log_load_status()           set search_path = public;
alter function freeze_settlement_lines()   set search_path = public;
alter function freeze_settlement_header()  set search_path = public;
alter function _guard_load_drivers_dispatch() set search_path = public;
alter function _guard_load_truck_dispatch()   set search_path = public;

do $$
declare f record;
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    for f in select p.oid::regprocedure as sig from pg_proc p
              where p.pronamespace = 'public'::regnamespace and p.prosecdef loop
      execute format('revoke execute on function %s from public, anon', f.sig);
    end loop;
    -- future functions: no default grant to anon
    alter default privileges in schema public revoke execute on functions from public, anon;
    -- the broker tracking page is the one thing signed-out visitors may call
    if to_regprocedure('public_tracking(text)') is not null then
      grant execute on function public_tracking(text) to anon;
    end if;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke execute on function next_number(uuid, text, text) from authenticated;
    -- billing.sql helper: no role check of its own, only called by the billing RPCs
    if to_regprocedure('_settle_invoice(uuid)') is not null then
      revoke execute on function _settle_invoice(uuid) from authenticated;
    end if;
    -- settlements.sql internals: only called from inside the security-definer RPCs
    if to_regprocedure('_recalc_settlement(uuid)') is not null then
      revoke execute on function _recalc_settlement(uuid) from authenticated;
    end if;
    if to_regprocedure('_pay_load(uuid,uuid,uuid,uuid,numeric,driver_role,boolean)') is not null then
      revoke execute on function _pay_load(uuid,uuid,uuid,uuid,numeric,driver_role,boolean) from authenticated;
    end if;
    if to_regprocedure('_settlement_number(uuid)') is not null then
      revoke execute on function _settlement_number(uuid) from authenticated;
    end if;
    if to_regprocedure('_delivered_on(uuid)') is not null then
      revoke execute on function _delivered_on(uuid) from authenticated;
    end if;
    if to_regprocedure('_my_member(uuid)') is not null then
      revoke execute on function _my_member(uuid) from authenticated;
    end if;
    -- driver.sql internals (module 10)
    if to_regprocedure('_my_assignment(uuid)') is not null then
      revoke execute on function _my_assignment(uuid) from authenticated;
    end if;
    if to_regprocedure('_stop_guard(uuid,timestamptz)') is not null then
      revoke execute on function _stop_guard(uuid,timestamptz) from authenticated;
    end if;
    if to_regprocedure('_check_refs(uuid,uuid,uuid,uuid)') is not null then
      revoke execute on function _check_refs(uuid,uuid,uuid,uuid) from authenticated;
    end if;
    if to_regprocedure('_org_ts(uuid,text)') is not null then
      revoke execute on function _org_ts(uuid,text) from authenticated;
    end if;
    if to_regprocedure('load_ifta_rates(date,jsonb)') is not null then
      revoke execute on function load_ifta_rates(date,jsonb) from authenticated;
    end if;
    if to_regprocedure('_asset_miles(uuid)') is not null then
      revoke execute on function _asset_miles(uuid) from authenticated;
    end if;
    if to_regprocedure('_org_today(uuid)') is not null then
      revoke execute on function _org_today(uuid) from authenticated;
    end if;
    -- tracking.sql internals (module 11)
    if to_regprocedure('_active_load(uuid)') is not null then
      revoke execute on function _active_load(uuid) from authenticated;
    end if;
    if to_regprocedure('_next_stop_eta(uuid,double precision,double precision,timestamptz)') is not null then
      revoke execute on function _next_stop_eta(uuid,double precision,double precision,timestamptz) from authenticated;
    end if;
    if to_regprocedure('_thread_driver(uuid,uuid)') is not null then
      revoke execute on function _thread_driver(uuid,uuid) from authenticated;
    end if;
    if to_regprocedure('_clean_body(text)') is not null then
      revoke execute on function _clean_body(text) from authenticated;
    end if;
    if to_regprocedure('_miles_between(double precision,double precision,double precision,double precision)') is not null then
      revoke execute on function _miles_between(double precision,double precision,double precision,double precision) from authenticated;
    end if;
  end if;
end $$;

-- module 12: data search is security invoker (RLS applies) and refuses
-- signed-out callers itself; this also keeps it off anon's list
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon')
     and to_regprocedure('global_search(uuid,text,integer)') is not null then
    revoke execute on function global_search(uuid,text,integer) from public, anon;
    grant execute on function global_search(uuid,text,integer) to authenticated;
  end if;
end $$;

-- Re-grant anon access to public portal/opt-out and ensure new internal helpers stay locked down.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    if to_regprocedure('public_portal(text)') is not null then
      grant execute on function public_portal(text) to anon;
    end if;
    if to_regprocedure('public_opt_out_reminders(text)') is not null then
      grant execute on function public_opt_out_reminders(text) to anon;
    end if;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    if to_regprocedure('_upsert_org_integration(uuid,text,text,text,text,text,timestamptz,text)') is not null then
      revoke execute on function _upsert_org_integration(uuid,text,text,text,text,text,timestamptz,text) from authenticated;
    end if;
    if to_regprocedure('_resolve_inbound_address(text)') is not null then
      revoke execute on function _resolve_inbound_address(text) from authenticated;
    end if;
    if to_regprocedure('_queue_inbound_document(uuid,text,text,text,text,bigint,text,jsonb)') is not null then
      revoke execute on function _queue_inbound_document(uuid,text,text,text,text,bigint,text,jsonb) from authenticated;
    end if;
    -- events.sql internals (attention engine)
    if to_regprocedure('_event_rule(uuid,integer)') is not null then
      revoke execute on function _event_rule(uuid,integer) from authenticated;
    end if;
    if to_regprocedure('_event_visible(events)') is not null then
      revoke execute on function _event_visible(events) from authenticated;
    end if;
    if to_regprocedure('_raise_event(uuid,integer,text,uuid,text,text,text,date,text,text)') is not null then
      revoke execute on function _raise_event(uuid,integer,text,uuid,text,text,text,date,text,text) from authenticated;
    end if;
    -- eld.sql: ingest is service-role only; helpers are internal
    if to_regprocedure('_eld_event(uuid,integer,text,uuid,text,text,text,text)') is not null then
      revoke execute on function _eld_event(uuid,integer,text,uuid,text,text,text,text) from authenticated;
    end if;
    if to_regprocedure('_eld_clear(uuid,text)') is not null then
      revoke execute on function _eld_clear(uuid,text) from authenticated;
    end if;
    if to_regprocedure('_eld_driver(uuid,text,text)') is not null then
      revoke execute on function _eld_driver(uuid,text,text) from authenticated;
    end if;
    if to_regprocedure('_eld_asset(uuid,text,text)') is not null then
      revoke execute on function _eld_asset(uuid,text,text) from authenticated;
    end if;
    if to_regprocedure('eld_ingest(uuid,text,jsonb)') is not null then
      revoke execute on function eld_ingest(uuid,text,jsonb) from authenticated;
    end if;
  end if;
end $$;
