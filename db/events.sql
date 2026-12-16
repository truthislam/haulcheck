-- Haulcheck: the attention engine (HANDOFF item 3).
-- Loads after operations.sql. Adds 2 tables (54 -> 56).
--   event_rules: the 78-event catalogue from research/CLICK-MAP.md (who, urgency, channels,
--                driver timing). Global defaults have org_id NULL; that is a deliberate exception
--                to "every table has org_id": they are read-only reference rows. An org tunes a rule
--                with set_event_rule(), which writes an org-owned override row.
--   events:      one row per thing that needs a person (or that the AI handled and left a receipt for).
-- Sources: sync_attention_events() turns action_required() + compliance_due() into events, keeps one
-- open event per condition (dedupe_key), escalates urgency, wakes snoozes and auto-resolves
-- events whose condition went away. log_ai_receipt() records what the AI did, with an undo payload.
-- today_feed() is the Today page: Now / Today / Coming up / Handled.
-- Clients never write these tables directly; every change goes through a function.

create table if not exists event_rules (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid references organizations(id) on delete cascade,
  event_no      int  not null check (event_no between 1 and 999),
  code          text not null,
  title         text not null,
  who           text[] not null default '{}',
  urgency       text not null check (urgency in ('now','today','week','fyi')),
  channels      text[] not null default '{}' check (channels <@ array['push','app','voice','email','sms']),
  driver_timing text not null default 'none' check (driver_timing in ('safety','stop','pre','post','none')),
  money_gated   boolean not null default false,
  needs_confirm boolean not null default false,
  enabled       boolean not null default true,
  updated_at    timestamptz not null default now(),
  constraint event_rules_org_no unique nulls not distinct (org_id, event_no)
);

create table if not exists events (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references organizations(id) on delete cascade,
  event_no      int  not null,
  code          text not null,
  subject_kind  text,
  subject_id    uuid,
  who           text[] not null default '{}',
  urgency       text not null check (urgency in ('now','today','week','fyi')),
  channels      text[] not null default '{}',
  driver_timing text not null default 'none',
  money_gated   boolean not null default false,
  status        text not null default 'open' check (status in ('open','handled_by_ai','resolved','snoozed')),
  snoozed_until timestamptz,
  title         text not null,
  detail        text,
  route         text,
  due_on        date,
  source        text not null default 'system' check (source in ('action_required','ai','system')),
  dedupe_key    text,
  resolution    text check (resolution in ('auto','human','undone')),
  resolved_by   uuid,
  resolved_at   timestamptz,
  receipt       jsonb,          -- {what, why, source, undo}
  undone_at     timestamptz,
  created_at    timestamptz not null default now()
);
create unique index if not exists events_open_dedupe on events (org_id, dedupe_key)
  where status in ('open','snoozed') and dedupe_key is not null;
create index if not exists events_org_status on events (org_id, status, urgency);
create index if not exists events_subject on events (subject_kind, subject_id);

alter table event_rules enable row level security;
drop policy if exists event_rules_read on event_rules;
create policy event_rules_read on event_rules for select
  using (org_id is null or has_role(org_id,'owner','admin','dispatcher','accountant','maintenance'));

alter table events enable row level security;
drop policy if exists events_staff_read on events;
create policy events_staff_read on events for select
  using (has_role(org_id,'owner','admin','dispatcher','accountant','maintenance')
         and (not money_gated or has_perm(org_id,'view_money')));
drop policy if exists events_driver_read on events;
create policy events_driver_read on events for select
  using (subject_kind = 'driver' and 'driver' = any(who) and subject_id in (select my_driver_ids()));

-- ---------------------------------------------------------------------
-- The catalogue (generated from research/CLICK-MAP.md, events 1-78)
-- ---------------------------------------------------------------------
insert into event_rules (event_no, code, title, who, urgency, channels, driver_timing, money_gated, needs_confirm) values
  (1, 'rate_con_arrives_by_email', 'Rate con arrives by email', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (2, 'rate_con_extraction_is_unsure', 'Rate con extraction is unsure', array['dispatcher']::text[], 'today', array['app']::text[], 'none', false, false),
  (3, 'rate_con_uploaded_by_hand', 'Rate con uploaded by hand / photo', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (4, 'duplicate_load_suspected', 'Duplicate load suspected', array['dispatcher']::text[], 'today', array['app']::text[], 'none', false, false),
  (5, 'new_customer_seen_first_time', 'New customer (broker) seen first time', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (6, 'broker_credit_authority_problem', 'Broker credit / authority problem', array['owner']::text[], 'now', array['push','app']::text[], 'none', false, false),
  (7, 'load_board_search_finds_a', 'Load board search finds a match', array['dispatcher']::text[], 'fyi', array['app']::text[], 'none', false, false),
  (8, 'recurring_template_load_due', 'Recurring / template load due', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (9, 'load_has_no_driver', 'Load has no driver', array['dispatcher']::text[], 'today', array['app','push']::text[], 'none', false, true),
  (10, 'driver_assigned', 'Driver assigned', array['driver']::text[], 'today', array['push']::text[], 'stop', false, false),
  (11, 'driver_hasnt_accepted', 'Driver hasn''t accepted', array['dispatcher']::text[], 'today', array['app']::text[], 'stop', false, false),
  (12, 'driver_rejects_load', 'Driver rejects load', array['dispatcher']::text[], 'now', array['push','app']::text[], 'none', false, false),
  (13, 'assigned_drivers_papers_turn_red', 'Assigned driver''s papers turn red', array['dispatcher']::text[], 'now', array['push','app']::text[], 'pre', false, false),
  (14, 'assigned_truck_out_of_service', 'Assigned truck out of service', array['dispatcher']::text[], 'now', array['push','app']::text[], 'pre', false, false),
  (15, 'load_changes_after_dispatch', 'Load changes after dispatch', array['dispatcher']::text[], 'today', array['app']::text[], 'stop', false, true),
  (16, 'load_cancelled', 'Load cancelled (TONU)', array['dispatcher']::text[], 'now', array['push','app']::text[], 'safety', false, false),
  (17, 'location_ping', 'Location ping', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (18, 'wheres_my_truck_from_broker', '"Where''s my truck?" from broker', array['ai']::text[], 'fyi', array['email','sms']::text[], 'none', false, false),
  (19, 'wheres_x_from_owner_dispatch', '"Where''s X?" from owner/dispatch', array['ai']::text[], 'fyi', array['voice','app']::text[], 'none', false, false),
  (20, 'eta_slips_past_appointment', 'ETA slips past appointment', array['dispatcher']::text[], 'now', array['push','app']::text[], 'none', false, false),
  (21, 'driver_cant_make_it_on', 'Driver can''t make it on hours', array['dispatcher']::text[], 'now', array['push','app']::text[], 'safety', false, false),
  (22, 'hos_30_min_break_11', 'HOS 30-min break / 11-hr warning', array['driver']::text[], 'now', array['voice']::text[], 'safety', false, false),
  (23, 'truck_stopped_unexpectedly', 'Truck stopped unexpectedly', array['dispatcher']::text[], 'today', array['app']::text[], 'none', false, false),
  (24, 'off_route', 'Off-route', array['dispatcher']::text[], 'today', array['app']::text[], 'none', false, false),
  (25, 'gps_goes_dark', 'GPS goes dark', array['dispatcher']::text[], 'today', array['app']::text[], 'stop', false, false),
  (26, 'weather_road_closure_on_route', 'Weather / road closure on route', array['driver']::text[], 'now', array['voice']::text[], 'safety', false, false),
  (27, 'hard_braking_accident_detected', 'Hard braking / accident detected', array['owner']::text[], 'now', array['push','sms','voice']::text[], 'safety', false, false),
  (28, 'arrived_at_shipper_receiver', 'Arrived at shipper/receiver', array['ai']::text[], 'fyi', array[]::text[], 'stop', false, false),
  (29, 'driver_says_door_12_loading', 'Driver says "door 12" / "loading" / "loaded"', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (30, 'free_time_ends', 'Free time ends (detention starts)', array['ai','dispatcher']::text[], 'now', array['push','email']::text[], 'none', false, false),
  (31, 'detention_keeps_running', 'Detention keeps running', array['ai']::text[], 'fyi', array['email']::text[], 'none', false, false),
  (32, 'departed_stop', 'Departed stop', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (33, 'arrived_late', 'Arrived late (missed appointment)', array['dispatcher']::text[], 'today', array['app']::text[], 'none', false, false),
  (34, 'bol_needed', 'BOL needed', array['driver']::text[], 'today', array['push']::text[], 'stop', false, false),
  (35, 'bol_doesnt_match_rate_con', 'BOL doesn''t match rate con', array['dispatcher']::text[], 'today', array['app']::text[], 'none', false, false),
  (36, 'pod_needed', 'POD needed', array['driver']::text[], 'now', array['push']::text[], 'stop', false, false),
  (37, 'lumper_paid', 'Lumper paid', array['ai']::text[], 'fyi', array[]::text[], 'stop', false, true),
  (38, 'os_d_refused_freight', 'OS&D / refused freight', array['dispatcher']::text[], 'now', array['push','app']::text[], 'none', false, false),
  (39, 'seal_number_recorded', 'Seal number recorded', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (40, 'load_delivered_with_pod', 'Load delivered with POD', array['ai']::text[], 'fyi', array[]::text[], 'none', true, false),
  (41, 'invoice_ready_to_send', 'Invoice ready to send', array['owner']::text[], 'today', array['app']::text[], 'none', true, true),
  (42, 'invoice_sent_to_broker_factoring', 'Invoice sent to broker / factoring', array['ai']::text[], 'fyi', array['email']::text[], 'none', true, false),
  (43, 'invoice_due_soon_overdue', 'Invoice due soon / overdue', array['ai']::text[], 'fyi', array['email']::text[], 'none', true, false),
  (44, 'payment_received', 'Payment received', array['ai']::text[], 'fyi', array[]::text[], 'none', true, false),
  (45, 'short_pay', 'Short pay', array['owner']::text[], 'today', array['app']::text[], 'none', true, false),
  (46, 'factoring_remittance_arrives', 'Factoring remittance arrives', array['ai']::text[], 'fyi', array[]::text[], 'none', true, false),
  (47, 'factoring_chargeback', 'Factoring chargeback', array['owner']::text[], 'now', array['push','app']::text[], 'none', true, false),
  (48, 'customer_over_credit_limit_slow', 'Customer over credit limit / slow payer', array['owner']::text[], 'week', array['app']::text[], 'none', true, false),
  (49, 'pay_period_closes', 'Pay period closes', array['ai']::text[], 'fyi', array[]::text[], 'none', true, false),
  (50, 'settlements_ready_to_approve', 'Settlements ready to approve', array['owner']::text[], 'today', array['app']::text[], 'none', true, true),
  (51, 'settlement_approved_paid', 'Settlement approved / paid', array['driver']::text[], 'fyi', array['push']::text[], 'post', true, true),
  (52, 'driver_disputes_a_line', 'Driver disputes a line', array['owner']::text[], 'today', array['app']::text[], 'none', true, false),
  (53, 'reimbursement_submitted', 'Reimbursement submitted', array['ai']::text[], 'fyi', array[]::text[], 'none', true, false),
  (54, 'odometer_at_end_of_pay', 'Odometer at end of pay period', array['ai']::text[], 'fyi', array[]::text[], 'post', true, false),
  (55, 'dispatcher_commission_calculated', 'Dispatcher commission calculated', array['dispatcher']::text[], 'fyi', array['app']::text[], 'none', true, false),
  (56, 'fuel_card_transaction_imported', 'Fuel card transaction imported', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (57, 'parked_at_a_fuel_stop', 'Parked at a fuel stop, no card transaction', array['driver']::text[], 'today', array['push']::text[], 'post', false, false),
  (58, 'fuel_transaction_looks_wrong', 'Fuel transaction looks wrong', array['owner']::text[], 'today', array['app']::text[], 'none', false, false),
  (59, 'expense_receipt_emailed_uploaded', 'Expense receipt emailed / uploaded', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (60, 'recurring_expense_posted', 'Recurring expense posted', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (61, 'state_miles_recorded', 'State miles recorded', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (62, 'ifta_quarter_closing', 'IFTA quarter closing', array['owner']::text[], 'week', array['app','email']::text[], 'none', false, false),
  (63, 'driver_doc_expiring', 'Driver doc expiring (CDL, med card, TWIC, hazmat)', array['driver','owner']::text[], 'week', array['app','push']::text[], 'pre', false, false),
  (64, 'driver_doc_expired', 'Driver doc expired', array['owner']::text[], 'now', array['push','app']::text[], 'pre', false, false),
  (65, 'truck_trailer_doc_expiring', 'Truck/trailer doc expiring (registration, annual inspection, IRP, plates)', array['owner']::text[], 'week', array['app']::text[], 'pre', false, false),
  (66, 'insurance_coi_expiring', 'Insurance COI expiring', array['owner']::text[], 'today', array['app','email']::text[], 'none', false, false),
  (67, 'compliance_doc_uploaded_emailed', 'Compliance doc uploaded / emailed', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (68, 'dvir_defect_reported', 'DVIR defect reported', array['owner']::text[], 'now', array['push','app']::text[], 'pre', false, false),
  (69, 'driver_enters_a_weigh_station', 'Driver enters a weigh station / roadside stop', array['driver']::text[], 'fyi', array[]::text[], 'stop', false, false),
  (70, 'roadside_inspection_result', 'Roadside inspection result', array['owner']::text[], 'today', array['push','app']::text[], 'none', false, false),
  (71, 'drug_alcohol_random_selected', 'Drug/alcohol random selected', array['owner']::text[], 'today', array['app']::text[], 'none', false, false),
  (72, 'driver_blocked_from_dispatch', 'Driver blocked from dispatch', array['ai']::text[], 'fyi', array[]::text[], 'none', false, true),
  (73, 'service_due_by_miles_date', 'Service due by miles/date', array['owner']::text[], 'week', array['app']::text[], 'pre', false, false),
  (74, 'engine_fault_code', 'Engine fault code', array['owner']::text[], 'now', array['push','app']::text[], 'safety', false, false),
  (75, 'shop_invoice_arrives', 'Shop invoice arrives', array['ai']::text[], 'fyi', array[]::text[], 'none', false, false),
  (76, 'carrier_coi_authority_expiring', 'Carrier COI / authority expiring', array['dispatcher']::text[], 'today', array['app']::text[], 'none', false, false),
  (77, 'carrier_rate_con_not_signed', 'Carrier rate con not signed', array['dispatcher']::text[], 'today', array['app']::text[], 'none', true, false),
  (78, 'carrier_pay_due', 'Carrier pay due', array['owner']::text[], 'today', array['app']::text[], 'none', true, true)
on conflict on constraint event_rules_org_no do nothing;

-- ---------------------------------------------------------------------
-- Internal helpers
-- ---------------------------------------------------------------------
-- The rule in force for an org: its override if any, else the global default.
create or replace function _event_rule(p_org uuid, p_event_no int) returns event_rules
language sql stable security definer set search_path = public as $$
  select * from event_rules
   where event_no = p_event_no and (org_id = p_org or org_id is null)
   order by org_id nulls last limit 1
$$;

-- Same test as the two select policies, for use inside security definer functions.
create or replace function _event_visible(e events) returns boolean
language sql stable security definer set search_path = public as $$
  select (has_role(e.org_id,'owner','admin','dispatcher','accountant','maintenance')
          and (not e.money_gated or has_perm(e.org_id,'view_money')))
      or (e.subject_kind = 'driver' and 'driver' = any(e.who)
          and e.subject_id in (select my_driver_ids()))
$$;

-- Open (or refresh) the one event for a condition. Returns false when the rule is turned off.
create or replace function _raise_event(p_org uuid, p_event_no int, p_subject_kind text, p_subject_id uuid,
  p_urgency text, p_detail text, p_route text, p_due_on date, p_key text, p_title text default null)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  r event_rules := _event_rule(p_org, p_event_no);
  v_urg text;
begin
  if r.id is null or not r.enabled then return false; end if;
  -- An org that tuned the rule gets its urgency; otherwise the computed escalation wins.
  v_urg := case when r.org_id is not null then r.urgency else coalesce(p_urgency, r.urgency) end;
  insert into events (org_id, event_no, code, subject_kind, subject_id, who, urgency, channels,
                      driver_timing, money_gated, title, detail, route, due_on, source, dedupe_key)
  values (p_org, p_event_no, r.code, p_subject_kind, p_subject_id, r.who, v_urg, r.channels,
          r.driver_timing, r.money_gated, coalesce(p_title, r.title), p_detail, p_route, p_due_on,
          'action_required', p_key)
  on conflict (org_id, dedupe_key) where status in ('open','snoozed') and dedupe_key is not null
  do update set urgency = excluded.urgency, detail = excluded.detail, title = excluded.title,
                due_on = excluded.due_on, route = excluded.route, who = excluded.who,
                channels = excluded.channels;
  return true;
end $$;

-- ---------------------------------------------------------------------
-- Sync: action_required + compliance_due -> events
-- Called when the Today page opens. (A cron/service-role caller is not wired yet.)
-- ---------------------------------------------------------------------
create or replace function sync_attention_events(p_org uuid, p_today date default null)
returns int language plpgsql security definer set search_path = public as $$
declare
  v_today date;
  v_money boolean := has_perm(p_org, 'view_money');
  v_keys text[] := '{}';
  v_no int; v_urg text; v_kind text; v_key text;
  v_open int;
  r record;
begin
  if not has_role(p_org,'owner','admin','accountant','dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  v_today := coalesce(p_today, _org_today(p_org));

  -- Wake snoozes whose time has come.
  update events set status = 'open', snoozed_until = null
   where org_id = p_org and status = 'snoozed' and snoozed_until <= now();

  for r in select * from action_required(p_org, v_today) a where a.kind <> 'compliance' loop
    v_no := case r.kind when 'no_driver' then 9 when 'late_stop' then 20 when 'missing_docs' then 36
                        when 'overdue_invoice' then 43 when 'maintenance' then 73
                        when 'carrier_compliance' then 76 when 'carrier_pay' then 78 end;
    continue when v_no is null;
    v_urg := case r.kind
      when 'no_driver'          then case when r.due_on <= v_today then 'now' else 'today' end
      when 'late_stop'          then 'now'
      when 'missing_docs'       then 'today'
      when 'overdue_invoice'    then 'today'
      when 'maintenance'        then case when r.severity = 'high' then 'today' else 'week' end
      when 'carrier_compliance' then case when r.severity = 'high' then 'now' else 'today' end
      when 'carrier_pay'        then 'today' end;
    v_kind := case r.kind when 'overdue_invoice' then 'invoice' when 'maintenance' then 'maintenance_schedule'
                          when 'carrier_compliance' then 'carrier' else 'load' end;
    v_key := r.kind || ':' || r.ref_id;
    if _raise_event(p_org, v_no, v_kind, r.ref_id, v_urg, coalesce(r.label || ' · ' || r.detail, r.label),
                    r.route, r.due_on, v_key) then
      v_keys := v_keys || v_key;
    end if;
  end loop;

  for r in select * from compliance_due(p_org, 30, v_today) c
            where c.status in ('overdue','missing','due_soon') loop
    if r.subject_kind = 'driver' then
      v_no := case when r.status in ('overdue','missing') then 64 else 63 end;
    elsif r.item ilike '%insur%' then
      v_no := 66;
    else
      v_no := 65;
    end if;
    v_urg := case
      when r.status = 'overdue' then 'now'
      when r.status = 'missing' then case when r.subject_kind = 'driver' then 'now' else 'today' end
      when r.days_left <= 7  then 'now'
      when r.days_left <= 14 then 'today'
      else 'week' end;
    v_key := 'compliance:' || r.subject_id || ':' || r.item;
    if _raise_event(p_org, v_no, r.subject_kind, r.subject_id, v_urg,
                    r.subject_label || ' · ' || r.item || coalesce(' · ' || to_char(r.due_on, 'Mon DD'), ' · not on file'),
                    '#/compliance', r.due_on, v_key) then
      v_keys := v_keys || v_key;
    end if;
  end loop;

  -- Conditions that went away close on their own. Without view_money we could not see the
  -- money conditions, so we leave those events alone.
  update events set status = 'resolved', resolution = 'auto', resolved_at = now(), snoozed_until = null
   where org_id = p_org and source = 'action_required' and status in ('open','snoozed')
     and not (dedupe_key = any(v_keys))
     and (v_money or not money_gated);

  select count(*) into v_open from events where org_id = p_org and status = 'open';
  return v_open;
end $$;

-- ---------------------------------------------------------------------
-- AI receipts: "I did X because Y (source Z). Undo?"
-- ---------------------------------------------------------------------
create or replace function log_ai_receipt(p_org uuid, p_event_no int, p_subject_kind text, p_subject_id uuid,
  p_what text, p_why text, p_source text default null, p_undo jsonb default null)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  r event_rules;
  v_id uuid;
begin
  -- Staff, or the service role (edge functions; no auth.uid()). anon has no execute grant.
  if auth.uid() is not null and not has_role(p_org,'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if coalesce(trim(p_what), '') = '' then raise exception 'say what was done'; end if;
  r := _event_rule(p_org, p_event_no);
  if r.id is null then raise exception 'unknown event %', p_event_no; end if;
  if not r.enabled then return null; end if;
  insert into events (org_id, event_no, code, subject_kind, subject_id, who, urgency, channels, driver_timing,
                      money_gated, status, title, detail, source, receipt)
  values (p_org, p_event_no, r.code, p_subject_kind, p_subject_id, r.who, 'fyi', r.channels, r.driver_timing,
          r.money_gated, 'handled_by_ai', r.title, p_what, 'ai',
          jsonb_build_object('what', p_what, 'why', p_why, 'source', p_source, 'undo', p_undo))
  returning id into v_id;
  return v_id;
end $$;

-- ---------------------------------------------------------------------
-- Human actions
-- ---------------------------------------------------------------------
-- Resolving an action_required event whose condition is still true reopens it on the next
-- sync. Use snooze to hide it for a while.
create or replace function resolve_event(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare e events;
begin
  select * into e from events where id = p_id;
  if not found or not _event_visible(e) then raise exception 'event not found'; end if;
  if e.status not in ('open','snoozed') then raise exception 'event is not open'; end if;
  update events set status = 'resolved', resolution = 'human', resolved_by = auth.uid(),
                    resolved_at = now(), snoozed_until = null
   where id = p_id;
end $$;

create or replace function snooze_event(p_id uuid, p_until timestamptz) returns void
language plpgsql security definer set search_path = public as $$
declare e events;
begin
  select * into e from events where id = p_id;
  if not found or not _event_visible(e) then raise exception 'event not found'; end if;
  if e.status not in ('open','snoozed') then raise exception 'event is not open'; end if;
  if p_until is null or p_until <= now() or p_until > now() + interval '30 days' then
    raise exception 'snooze must end within the next 30 days';
  end if;
  update events set status = 'snoozed', snoozed_until = p_until where id = p_id;
end $$;

-- Undo an AI action within 24 hours. Returns the undo payload; the app applies it.
create or replace function undo_event(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare e events;
begin
  select * into e from events where id = p_id;
  if not found or not _event_visible(e) then raise exception 'event not found'; end if;
  if not has_role(e.org_id,'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if e.status <> 'handled_by_ai' or e.undone_at is not null then raise exception 'nothing to undo'; end if;
  if e.created_at < now() - interval '24 hours' then raise exception 'undo window (24 hours) has passed'; end if;
  update events set status = 'resolved', resolution = 'undone', undone_at = now(),
                    resolved_by = auth.uid(), resolved_at = now()
   where id = p_id;
  return coalesce(e.receipt -> 'undo', 'null'::jsonb);
end $$;

-- Owner/admin tune one rule for their company. Only who/urgency/channels/driver_timing/enabled
-- can change; money gating and the catalogue text stay as shipped.
create or replace function set_event_rule(p_org uuid, p_event_no int, p_patch jsonb) returns event_rules
language plpgsql security definer set search_path = public as $$
declare
  b event_rules := _event_rule(p_org, p_event_no);
  v_out event_rules;
  v_who text[]; v_ch text[];
begin
  if not has_role(p_org,'owner','admin') then raise exception 'not allowed' using errcode = '42501'; end if;
  if b.id is null then raise exception 'unknown event %', p_event_no; end if;
  if p_patch ? 'who' then v_who := array(select jsonb_array_elements_text(p_patch -> 'who')); end if;
  if p_patch ? 'channels' then v_ch := array(select jsonb_array_elements_text(p_patch -> 'channels')); end if;
  insert into event_rules (org_id, event_no, code, title, who, urgency, channels, driver_timing,
                           money_gated, needs_confirm, enabled)
  values (p_org, p_event_no, b.code, b.title, coalesce(v_who, b.who),
          coalesce(p_patch ->> 'urgency', b.urgency), coalesce(v_ch, b.channels),
          coalesce(p_patch ->> 'driver_timing', b.driver_timing), b.money_gated, b.needs_confirm,
          coalesce((p_patch ->> 'enabled')::boolean, b.enabled))
  on conflict on constraint event_rules_org_no do update
     set who = excluded.who, urgency = excluded.urgency, channels = excluded.channels,
         driver_timing = excluded.driver_timing, enabled = excluded.enabled, updated_at = now()
  returning * into v_out;
  return v_out;
end $$;

-- ---------------------------------------------------------------------
-- The Today page
-- ---------------------------------------------------------------------
create or replace function today_feed(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_money boolean := has_perm(p_org, 'view_money');
begin
  if not has_role(p_org,'owner','admin','dispatcher','accountant','maintenance') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return (
    with v as (
      select e.status, e.urgency, e.due_on, e.created_at,
             jsonb_build_object('id', e.id, 'event_no', e.event_no, 'code', e.code, 'title', e.title,
               'detail', e.detail, 'urgency', e.urgency, 'status', e.status, 'route', e.route,
               'due_on', e.due_on, 'subject_kind', e.subject_kind, 'subject_id', e.subject_id,
               'who', e.who, 'receipt', e.receipt, 'created_at', e.created_at,
               'can_undo', e.status = 'handled_by_ai' and e.undone_at is null
                           and e.created_at >= now() - interval '24 hours') j
        from events e
       where e.org_id = p_org and (v_money or not e.money_gated)
    )
    select jsonb_build_object(
      'now',       coalesce((select jsonb_agg(j order by due_on nulls last, created_at) from v where status = 'open' and urgency = 'now'), '[]'),
      'today',     coalesce((select jsonb_agg(j order by due_on nulls last, created_at) from v where status = 'open' and urgency = 'today'), '[]'),
      'coming_up', coalesce((select jsonb_agg(j order by due_on nulls last, created_at) from v where status = 'open' and urgency = 'week'), '[]'),
      'handled',   coalesce((select jsonb_agg(j order by created_at desc) from v
                              where (status = 'open' and urgency = 'fyi')
                                 or (status = 'handled_by_ai' and created_at >= now() - interval '24 hours')), '[]'))
  );
end $$;

-- ---------------------------------------------------------------------
-- GRANTS
-- ---------------------------------------------------------------------
revoke execute on function _event_rule(uuid, int) from public;
revoke execute on function _event_visible(events) from public;
revoke execute on function _raise_event(uuid, int, text, uuid, text, text, text, date, text, text) from public;
revoke execute on function sync_attention_events(uuid, date) from public;
revoke execute on function log_ai_receipt(uuid, int, text, uuid, text, text, text, jsonb) from public;
revoke execute on function resolve_event(uuid) from public;
revoke execute on function snooze_event(uuid, timestamptz) from public;
revoke execute on function undo_event(uuid) from public;
revoke execute on function set_event_rule(uuid, int, jsonb) from public;
revoke execute on function today_feed(uuid) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on events, event_rules from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    grant execute on function sync_attention_events(uuid, date) to authenticated;
    grant execute on function log_ai_receipt(uuid, int, text, uuid, text, text, text, jsonb) to authenticated;
    grant execute on function resolve_event(uuid) to authenticated;
    grant execute on function snooze_event(uuid, timestamptz) to authenticated;
    grant execute on function undo_event(uuid) to authenticated;
    grant execute on function set_event_rule(uuid, int, jsonb) to authenticated;
    grant execute on function today_feed(uuid) to authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function log_ai_receipt(uuid, int, text, uuid, text, text, text, jsonb) to service_role;
  end if;
end $$;
