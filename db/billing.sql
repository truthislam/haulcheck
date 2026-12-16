-- =====================================================================
-- Haulcheck billing RPCs: invoices from delivered loads, payments, A/R.
-- Load after ops.sql. On Supabase, re-run harden.sql after this file (it locks _settle_invoice).
--
-- Money rules: an invoice is built from its loads (linehaul, fuel
-- surcharge, customer-party load_charges). A load sits on at most one
-- live (non-void) invoice. paid_cents and status are only ever changed
-- here, from payment_applications, so they can't drift.
-- =====================================================================

-- Double-billing guard: create_invoice only takes loads whose billing_status is
-- not_ready/ready, and void_invoice deletes lines and resets loads to ready.

-- Make one invoice for one customer from one or more delivered loads.
-- p_factor: a customer row with is_factoring_company = true, or null.
create or replace function create_invoice(p_org uuid, p_loads uuid[], p_factor uuid default null, p_notes text default null)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_cust uuid; v_n int; v_inv uuid; v_terms int; v_sub bigint; l record; c record;
begin
  if not has_role(p_org, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if coalesce(array_length(p_loads, 1), 0) = 0 then raise exception 'pick at least one load'; end if;

  select count(*), count(distinct customer_id), min(customer_id::text)::uuid
    into v_n, v_terms, v_cust
    from loads where id = any(p_loads) and org_id = p_org;
  if v_n <> array_length(p_loads, 1) then raise exception 'load not in org'; end if;
  if v_terms <> 1 or v_cust is null then raise exception 'all loads need the same customer'; end if;
  if exists (select 1 from loads where id = any(p_loads)
              and (status not in ('delivered', 'completed', 'tonu') or billing_status not in ('not_ready', 'ready'))) then
    raise exception 'only delivered loads that are not billed yet can be invoiced';
  end if;
  if p_factor is not null and not exists
     (select 1 from customers where id = p_factor and org_id = p_org and is_factoring_company) then
    raise exception 'factoring company not in org';
  end if;

  select payment_terms_days into v_terms from customers where id = v_cust;
  insert into invoices (org_id, number, customer_id, status, issued_on, due_on, factored_with_id, notes)
  values (p_org, next_number(p_org, 'invoice', 'INV-'), v_cust, 'draft', current_date,
          current_date + coalesce(v_terms, 30), p_factor, p_notes)
  returning id into v_inv;

  for l in select id, load_number, customer_ref, linehaul_cents, fuel_surcharge_cents
             from loads where id = any(p_loads) order by load_number loop
    insert into invoice_lines (org_id, invoice_id, load_id, description, quantity, unit_cents, amount_cents)
    values (p_org, v_inv, l.id, 'Linehaul · load ' || l.load_number || coalesce(' · ref ' || l.customer_ref, ''),
            1, l.linehaul_cents, l.linehaul_cents);
    if l.fuel_surcharge_cents <> 0 then
      insert into invoice_lines (org_id, invoice_id, load_id, description, quantity, unit_cents, amount_cents)
      values (p_org, v_inv, l.id, 'Fuel surcharge · load ' || l.load_number, 1, l.fuel_surcharge_cents, l.fuel_surcharge_cents);
    end if;
    for c in select lc.id, lc.quantity, lc.unit_rate_cents, lc.amount_cents, coalesce(ct.name, lc.note, 'Accessorial') as name
               from load_charges lc left join charge_types ct on ct.id = lc.charge_type_id
              where lc.load_id = l.id and lc.party = 'customer' loop
      insert into invoice_lines (org_id, invoice_id, load_id, load_charge_id, description, quantity, unit_cents, amount_cents)
      values (p_org, v_inv, l.id, c.id, c.name || ' · load ' || l.load_number, c.quantity, c.unit_rate_cents, c.amount_cents);
    end loop;
  end loop;

  select coalesce(sum(amount_cents), 0) into v_sub from invoice_lines where invoice_id = v_inv;
  update invoices set subtotal_cents = v_sub where id = v_inv;
  update loads set billing_status = case when p_factor is null then 'invoiced' else 'factored' end::billing_status
   where id = any(p_loads);
  return v_inv;
end $$;

-- Recompute one invoice's paid total and status, and its loads' billing status.
create or replace function _settle_invoice(p_inv uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_paid bigint; v_total bigint; v_short boolean; v_status invoice_status; v_factor uuid;
begin
  select total_cents, status, factored_with_id into v_total, v_status, v_factor from invoices where id = p_inv;
  if v_status = 'void' then return; end if;
  select coalesce(sum(amount_cents), 0), bool_or(short_pay_reason is not null)
    into v_paid, v_short from payment_applications where invoice_id = p_inv;
  v_short := coalesce(v_short, false);
  update invoices set paid_cents = v_paid,
    status = case when v_paid >= v_total or v_short then 'paid'
                  when v_paid > 0 then 'partially_paid'
                  when v_status in ('partially_paid', 'paid') then 'sent'
                  else v_status end
   where id = p_inv;
  update loads set billing_status = case
      when v_paid >= v_total then 'paid'
      when v_short then 'short_paid'
      when v_factor is not null then 'factored'
      else 'invoiced' end::billing_status
   where id in (select load_id from invoice_lines where invoice_id = p_inv and load_id is not null);
end $$;

-- One check or ACH can pay several invoices.
-- p_apps: [{invoice_id, amount_cents, short_pay_reason?}]
-- A short_pay_reason closes the invoice as paid-short (the load shows short_paid).
create or replace function record_payment(
  p_org uuid, p_customer uuid, p_received_on date, p_method payment_method, p_reference text,
  p_gross bigint, p_fee bigint, p_reserve bigint, p_apps jsonb, p_notes text default null)
returns uuid
language plpgsql security definer set search_path = public as $$
declare v_pay uuid; a jsonb; v_inv uuid; v_amt bigint; v_applied bigint := 0;
begin
  if not has_role(p_org, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if coalesce(p_gross, 0) <= 0 then raise exception 'amount must be more than zero'; end if;
  if coalesce(p_fee, 0) < 0 or coalesce(p_reserve, 0) < 0 then raise exception 'fees cannot be negative'; end if;
  if p_customer is not null and not exists (select 1 from customers where id = p_customer and org_id = p_org) then
    raise exception 'customer not in org';
  end if;
  if jsonb_typeof(p_apps) is distinct from 'array' or jsonb_array_length(p_apps) = 0 then
    raise exception 'apply the payment to at least one invoice';
  end if;

  insert into payments_received (org_id, customer_id, received_on, method, reference, gross_cents, fee_cents, reserve_cents, notes)
  values (p_org, p_customer, coalesce(p_received_on, current_date), p_method, nullif(p_reference, ''),
          p_gross, coalesce(p_fee, 0), coalesce(p_reserve, 0), p_notes)
  returning id into v_pay;

  for a in select * from jsonb_array_elements(p_apps) loop
    v_inv := (a->>'invoice_id')::uuid;
    v_amt := (a->>'amount_cents')::bigint;
    if not exists (select 1 from invoices where id = v_inv and org_id = p_org and status not in ('void', 'paid')) then
      raise exception 'invoice is not open';
    end if;
    if v_amt is null or v_amt <= 0 then raise exception 'each applied amount must be more than zero'; end if;
    if v_amt > (select total_cents - paid_cents from invoices where id = v_inv) then
      raise exception 'applied more than the invoice balance';
    end if;
    insert into payment_applications (payment_id, invoice_id, org_id, amount_cents, short_pay_reason)
    values (v_pay, v_inv, p_org, v_amt, nullif(a->>'short_pay_reason', ''));
    v_applied := v_applied + v_amt;
    perform _settle_invoice(v_inv);
  end loop;
  -- Gross is what the invoices are credited with; fees come off the deposit, not the invoice.
  if v_applied <> p_gross then raise exception 'applied amounts must add up to the payment amount'; end if;
  return v_pay;
end $$;

-- Undo a payment entered wrong.
create or replace function delete_payment(p_payment uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid; v_invs uuid[];
begin
  select org_id into v_org from payments_received where id = p_payment;
  if v_org is null or not has_role(v_org, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select array_agg(invoice_id) into v_invs from payment_applications where payment_id = p_payment;
  delete from payments_received where id = p_payment;
  perform _settle_invoice(i) from unnest(coalesce(v_invs, '{}')) i;
end $$;

-- Void an unpaid invoice; its loads go back to "ready to bill".
create or replace function void_invoice(p_invoice uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid; v_loads uuid[];
begin
  select org_id into v_org from invoices where id = p_invoice;
  if v_org is null or not has_role(v_org, 'owner', 'admin', 'accountant') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if exists (select 1 from payment_applications where invoice_id = p_invoice) then
    raise exception 'remove its payments first';
  end if;
  select array_agg(distinct load_id) into v_loads from invoice_lines where invoice_id = p_invoice and load_id is not null;
  delete from invoice_lines where invoice_id = p_invoice;  -- frees the loads for a new invoice
  update invoices set status = 'void', subtotal_cents = 0 where id = p_invoice;
  update loads set billing_status = 'ready' where id = any(coalesce(v_loads, '{}'));
end $$;

-- A/R by customer: open balance in aging buckets, plus average days to pay (last 12 months).
create or replace function ar_aging(p_org uuid)
returns table (customer_id uuid, customer_name text, open_invoices int, current_cents bigint,
               d1_30_cents bigint, d31_60_cents bigint, d61_90_cents bigint, d90_plus_cents bigint,
               total_cents bigint, avg_days_to_pay numeric)
language sql stable security definer set search_path = public as $$
  with open as (
    select i.customer_id, i.total_cents - i.paid_cents as bal, current_date - i.due_on as late
      from invoices i
     where i.org_id = p_org and i.status in ('sent', 'partially_paid', 'overdue', 'draft')
       and has_role(p_org, 'owner', 'admin', 'accountant', 'dispatcher')
  ), paid as (
    select i.customer_id, avg(p.received_on - i.issued_on)::numeric(6,1) as days
      from invoices i
      join payment_applications pa on pa.invoice_id = i.id
      join payments_received p on p.id = pa.payment_id
     where i.org_id = p_org and i.status = 'paid' and p.received_on > current_date - 365
       and has_role(p_org, 'owner', 'admin', 'accountant', 'dispatcher')
     group by i.customer_id
  )
  select c.id, c.name, count(o.bal)::int,
         coalesce(sum(o.bal) filter (where o.late is null or o.late <= 0), 0)::bigint,
         coalesce(sum(o.bal) filter (where o.late between 1 and 30), 0)::bigint,
         coalesce(sum(o.bal) filter (where o.late between 31 and 60), 0)::bigint,
         coalesce(sum(o.bal) filter (where o.late between 61 and 90), 0)::bigint,
         coalesce(sum(o.bal) filter (where o.late > 90), 0)::bigint,
         coalesce(sum(o.bal), 0)::bigint,
         max(pd.days)
    from customers c
    left join open o on o.customer_id = c.id
    left join paid pd on pd.customer_id = c.id
   where c.org_id = p_org and (o.bal is not null or pd.days is not null)
   group by c.id, c.name
   order by coalesce(sum(o.bal), 0) desc;
$$;
