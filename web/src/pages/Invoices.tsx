import { useCallback, useEffect, useMemo, useState } from "react";
import { sb } from "../supabase";
import { money, today, fmtShort, D } from "../lib/format";
import { openInvoicePacket } from "../lib/packet";
import { zipStoredDocs } from "../lib/zip";
import { HorizontalAgingBars, type AgingBucket } from "../components/Charts";
import {
  IconAlert,
  IconCheckCircle,
  IconClock,
  IconDollar,
  IconFileText,
  IconLoads,
  IconPlus,
  IconSend,
  StatusPill,
} from "../components/Icons";

type Cust = { id: string; name: string; is_factoring_company: boolean; payment_terms_days: number; billing_email: string | null; ap_emails: string[]; address: Addr | null; mc_number: string | null; factoring_fee_pct: number | null; reminders_opt_out_at?: string | null };
type Addr = { line1?: string; line2?: string; city?: string; state?: string; zip?: string };
type Inv = {
  id: string; number: string; status: string; customer_id: string; issued_on: string | null; due_on: string | null;
  total_cents: number; paid_cents: number; factored_with_id: string | null; sent_at: string | null; notes: string | null;
  reminders_paused?: boolean; reminder_count?: number; sent_to?: string[] | null;
  customers: { name: string } | null;
};
type ReadyLoad = {
  id: string; load_number: string; customer_ref: string | null; status: string; customer_id: string | null;
  linehaul_cents: number; fuel_surcharge_cents: number; required_docs: string[];
  customers: { name: string; required_docs?: string[] | null } | null; load_stops: { seq: number; type: string; appt_end: string | null; address: Addr | null }[];
};
type ReminderCand = {
  invoice_id: string; number: string; customer_id: string; customer_name: string; due_on: string;
  days_overdue: number; balance_cents: number; reminder_count: number; emails: string[];
};
type Aging = { customer_id: string; customer_name: string; open_invoices: number; current_cents: number; d1_30_cents: number; d31_60_cents: number; d61_90_cents: number; d90_plus_cents: number; total_cents: number; avg_days_to_pay: number | null };

const OPEN = ["sent", "partially_paid", "overdue"];
const isLate = (i: Pick<Inv, "status" | "due_on">) => OPEN.includes(i.status) && !!i.due_on && i.due_on < today();
const daysLate = (due: string) => Math.round((D(today()).getTime() - D(due).getTime()) / 864e5);
const cents = (s: string) => Math.round(parseFloat(s.replace(/[$,\s]/g, "") || "0") * 100);
const dollars = (c: number) => (c / 100).toFixed(2);
const place = (a: Addr | null) => (a?.city ? `${a.city}${a.state ? ", " + a.state : ""}` : "");

/* Status is always an icon plus a word, never color alone. */
export function InvStatus({ i }: { i: Pick<Inv, "status" | "due_on" | "paid_cents" | "total_cents"> }) {
  const late = isLate(i);
  if (i.status === "paid") {
    return i.paid_cents < i.total_cents
      ? <StatusPill tone="warn" label="Paid short" />
      : <StatusPill tone="ok" label="Paid" />;
  }
  if (late) return <StatusPill tone="bad" label={`Overdue ${daysLate(i.due_on!)}d`} />;
  if (i.status === "partially_paid") return <StatusPill tone="warn" label="Part paid" />;
  if (i.status === "sent") return <StatusPill tone="info" label="Sent" />;
  if (i.status === "void") return <StatusPill tone="neutral" label="Void" />;
  return <StatusPill tone="neutral" label="Draft" />;
}

const TABS = [
  ["ready", "To invoice"],
  ["draft", "Drafts"],
  ["open", "Open"],
  ["overdue", "Overdue"],
  ["paid", "Paid"],
  ["payments", "Payments"],
  ["void", "Void"],
] as const;

type PayLogRow = {
  id: string; received_on: string; method: string; reference: string | null;
  gross_cents: number; fee_cents: number; reserve_cents: number; net_cents: number;
  customers: { name: string } | null;
};

/* A/R home: what is ready to bill, aging breakdown, status summary tiles, and overdue reminders. */
export default function Invoices({ org, tab, canEdit, say }: { org: string; tab: string | null; canEdit: boolean; say: (m: string) => void }) {
  const t = TABS.some(([k]) => k === tab) ? tab! : "ready";
  const [invs, setInvs] = useState<Inv[] | null>(null);
  const [ready, setReady] = useState<ReadyLoad[]>([]);
  const [payLogs, setPayLogs] = useState<PayLogRow[]>([]);
  const [docs, setDocs] = useState<Record<string, Set<string>>>({});
  const [aging, setAging] = useState<Aging[]>([]);
  const [candidates, setCandidates] = useState<ReminderCand[]>([]);
  const [factors, setFactors] = useState<Cust[]>([]);
  const [pick, setPick] = useState<Set<string>>(new Set());
  const [factor, setFactor] = useState("");
  const [overrideMissing, setOverrideMissing] = useState(false);
  const [searchQ, setSearchQ] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [showAging, setShowAging] = useState(false);

  const loadAll = useCallback(async () => {
    const [i, l, a, f, rc, pr] = await Promise.all([
      sb.from("invoices").select("id, number, status, customer_id, issued_on, due_on, total_cents, paid_cents, factored_with_id, sent_at, notes, reminders_paused, reminder_count, customers!invoices_customer_id_fkey(name)")
        .eq("org_id", org).order("created_at", { ascending: false }).limit(1000),
      sb.from("loads").select("id, load_number, customer_ref, status, customer_id, linehaul_cents, fuel_surcharge_cents, required_docs, customers(name, required_docs), load_stops(seq, type, appt_end, address)")
        .eq("org_id", org).in("status", ["delivered", "completed", "tonu"]).in("billing_status", ["not_ready", "ready"]).order("created_at").limit(500),
      sb.rpc("ar_aging", { p_org: org }),
      sb.from("customers").select("id, name, is_factoring_company, payment_terms_days, billing_email, ap_emails, address, mc_number, factoring_fee_pct, reminders_opt_out_at").eq("org_id", org).eq("is_factoring_company", true).is("archived_at", null).order("name"),
      sb.rpc("invoice_reminder_candidates", { p_org: org }),
      sb.from("payments_received").select("id, received_on, method, reference, gross_cents, fee_cents, reserve_cents, net_cents, customers(name)").eq("org_id", org).order("received_on", { ascending: false }).limit(200),
    ]);
    const e = i.error ?? l.error ?? a.error ?? f.error;
    if (e) return setErr("Invoices could not be loaded. " + e.message);
    setErr("");
    const rl = l.data as unknown as ReadyLoad[];
    setInvs(i.data as unknown as Inv[]);
    setReady(rl);
    setAging((a.data ?? []) as Aging[]);
    setFactors(f.data as Cust[]);
    if (!rc.error && rc.data) setCandidates(rc.data as ReminderCand[]);
    if (!pr.error && pr.data) setPayLogs(pr.data as unknown as PayLogRow[]);
    if (rl.length) {
      const d = await sb.from("documents").select("load_id, type").eq("org_id", org).in("load_id", rl.map((x) => x.id));
      const m: Record<string, Set<string>> = {};
      for (const r of d.data ?? []) (m[r.load_id as string] ??= new Set()).add(r.type as string);
      setDocs(m);
    }
  }, [org]);
  useEffect(() => { loadAll(); }, [loadAll]);

  const missing = (l: ReadyLoad) => {
    const req = new Set([...(l.required_docs ?? []), ...(l.customers?.required_docs ?? [])]);
    return [...req].filter((d) => d !== "rate_con" && !docs[l.id]?.has(d));
  };

  const qLower = searchQ.trim().toLowerCase();
  const rows = useMemo(() => (invs ?? []).filter((i) => {
    const matchTab =
      t === "draft" ? i.status === "draft"
      : t === "open" ? OPEN.includes(i.status)
      : t === "overdue" ? isLate(i)
      : t === "paid" ? i.status === "paid"
      : t === "void" ? i.status === "void" : false;
    if (!matchTab) return false;
    if (qLower && !(i.number.toLowerCase().includes(qLower) || (i.customers?.name ?? "").toLowerCase().includes(qLower))) return false;
    return true;
  }), [invs, t, qLower]);

  const filteredReady = useMemo(() => ready.filter((l) => {
    if (!qLower) return true;
    return l.load_number.toLowerCase().includes(qLower) || (l.customers?.name ?? "").toLowerCase().includes(qLower) || (l.customer_ref ?? "").toLowerCase().includes(qLower);
  }), [ready, qLower]);

  const count = (k: string) => k === "ready" ? ready.length : k === "payments" ? payLogs.length : (invs ?? []).filter((i) =>
    k === "draft" ? i.status === "draft" : k === "open" ? OPEN.includes(i.status) : k === "overdue" ? isLate(i) : k === "paid" ? i.status === "paid" : i.status === "void").length;

  const tot = aging.reduce((s, a) => ({
    cur: s.cur + a.current_cents,
    a: s.a + a.d1_30_cents,
    b: s.b + a.d31_60_cents,
    c: s.c + a.d61_90_cents,
    d: s.d + a.d90_plus_cents,
    all: s.all + a.total_cents,
    open: s.open + a.open_invoices,
  }), { cur: 0, a: 0, b: 0, c: 0, d: 0, all: 0, open: 0 });

  const overdueTotal = tot.a + tot.b + tot.c + tot.d;

  const avgDays = useMemo(() => {
    const vals = aging.map((a) => a.avg_days_to_pay).filter((v): v is number => v != null && Number.isFinite(v));
    if (!vals.length) return null;
    return Math.round(vals.reduce((s, v) => s + v, 0) / vals.length);
  }, [aging]);

  const bucketCounts = useMemo(() => {
    const c = { cur: 0, d1: 0, d31: 0, d61: 0, d90: 0 };
    for (const i of invs ?? []) {
      if (!OPEN.includes(i.status) || i.total_cents - i.paid_cents <= 0) continue;
      if (!i.due_on || i.due_on >= today()) c.cur++;
      else {
        const d = daysLate(i.due_on);
        if (d <= 30) c.d1++;
        else if (d <= 60) c.d31++;
        else if (d <= 90) c.d61++;
        else c.d90++;
      }
    }
    return c;
  }, [invs]);

  const statusTotals = useMemo(() => {
    const acc = { draft: 0, sent: 0, overdue: 0, paid: 0 };
    for (const i of invs ?? []) {
      if (i.status === "draft") acc.draft += i.total_cents;
      else if (OPEN.includes(i.status)) {
        acc.sent += i.total_cents - i.paid_cents;
        if (isLate(i)) acc.overdue += i.total_cents - i.paid_cents;
      } else if (i.status === "paid") {
        acc.paid += i.total_cents;
      }
    }
    return acc;
  }, [invs]);

  const agingBuckets: AgingBucket[] = [
    { key: "cur", label: "Current", amountCents: tot.cur, count: bucketCounts.cur, colorVar: "var(--money-in)" },
    { key: "d1", label: "1 to 30 Days", amountCents: tot.a, count: bucketCounts.d1, colorVar: "var(--yellow-ink)" },
    { key: "d31", label: "31 to 60 Days", amountCents: tot.b, count: bucketCounts.d31, colorVar: "var(--chart-fuel)" },
    { key: "d61", label: "61 to 90 Days", amountCents: tot.c, count: bucketCounts.d61, colorVar: "var(--bad-ink)" },
    { key: "d90", label: "90+ Days", amountCents: tot.d, count: bucketCounts.d90, colorVar: "var(--bad-ink)" },
  ];

  const picked = ready.filter((l) => pick.has(l.id));
  const pickCust = picked[0]?.customer_id ?? null;
  function toggle(l: ReadyLoad) {
    const n = new Set(pick);
    if (n.has(l.id)) n.delete(l.id);
    else {
      if (!l.customer_id) return setErr(`${l.load_number} has no customer. Add one on the load first.`);
      if (pickCust && l.customer_id !== pickCust) return setErr("One invoice is for one customer. Pick loads from the same customer.");
      n.add(l.id);
    }
    setErr(""); setPick(n);
  }
  const docLabel = (d: string) => d.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\b(Pod|Bol|Cdl)\b/gi, (m) => m.toUpperCase());
  const missingPicked = useMemo(() => picked.flatMap((l) => missing(l).map((d) => `${l.load_number}: ${docLabel(d)}`)), [picked, docs]);

  async function make() {
    if (!picked.length) return;
    if (missingPicked.length && !overrideMissing) {
      return setErr("Missing customer-required docs (" + missingPicked.join(", ") + "). Check 'Create anyway' to override.");
    }
    setBusy(true);
    const r = await sb.rpc("create_invoice", { p_org: org, p_loads: picked.map((l) => l.id), p_factor: factor || null });
    setBusy(false);
    if (r.error) return setErr("Invoice not made. " + r.error.message);
    say(`Invoice made for ${picked.length} load${picked.length > 1 ? "s" : ""}.`);
    location.hash = "#/invoice?id=" + r.data;
  }

  async function sendReminder(c: ReminderCand) {
    if (!c.emails?.length) return setErr(`No billing email on file for ${c.customer_name}.`);
    setBusy(true); setErr("");
    try {
      const { data, error } = await sb.functions.invoke("send-email", {
        body: {
          kind: "reminder",
          to: c.emails,
          customer_id: c.customer_id,
          invoice_id: c.invoice_id,
          subject: `Payment reminder: Invoice ${c.number} (${c.days_overdue}d overdue)`,
          body: `Hello ${c.customer_name},\n\nInvoice ${c.number} for ${money(c.balance_cents, true)} was due on ${fmtShort(c.due_on)} (${c.days_overdue} day(s) past due).\n\nPlease remit payment or view copies of the invoice and signed paperwork using the portal link below.`,
          app_origin: window.location.origin,
        },
      });
      if (error || data?.error) throw new Error(data?.error || error?.message || "Send failed");
      say(`Reminder sent to ${c.customer_name}.`);
      await loadAll();
    } catch (e) { setErr("Reminder not sent: " + (e as Error).message); }
    finally { setBusy(false); }
  }

  async function sendAllReminders() {
    const withEmail = candidates.filter((c) => c.emails?.length);
    if (!withEmail.length) return setErr("None of the overdue candidates have an email address on file.");
    setBusy(true); setErr("");
    let ok = 0;
    for (const c of withEmail) {
      const { data, error } = await sb.functions.invoke("send-email", {
        body: {
          kind: "reminder",
          to: c.emails,
          customer_id: c.customer_id,
          invoice_id: c.invoice_id,
          subject: `Payment reminder: Invoice ${c.number} (${c.days_overdue}d overdue)`,
          body: `Hello ${c.customer_name},\n\nInvoice ${c.number} for ${money(c.balance_cents, true)} was due on ${fmtShort(c.due_on)} (${c.days_overdue} day(s) past due).`,
          app_origin: window.location.origin,
        },
      });
      if (!error && !data?.error) ok++;
    }
    setBusy(false);
    say(`Sent ${ok} of ${withEmail.length} overdue reminders.`);
    await loadAll();
  }

  return (
    <>
      <div className="head">
        <div>
          <h1>Invoices</h1>
          <p className="muted">What you billed, and which loads the broker or factoring company has paid.</p>
        </div>
        <div className="acts">
          <a className="btn" href="#/invoices?tab=open">Open invoices ({count("open")})</a>
          <a className="btn btn-primary" href="#/invoices?tab=ready"><IconLoads size={15} /> From Loads ({count("ready")})</a>
        </div>
      </div>

      {err && <p className="note bad" role="alert">{err}</p>}

      {/* 3 Left-Accented KPI Cards */}
      <section className="inv-kpi-grid" aria-label="Accounts receivable KPIs">
        <div className="inv-kpi-card">
          <div>
            <div className="kpi-l">Total outstanding</div>
            <div className="inv-kpi-num">{money(tot.all, true)}</div>
            <div className="small muted">{tot.open} open invoice{tot.open === 1 ? "" : "s"}</div>
          </div>
          <span className="inv-sq-ico" aria-hidden="true"><IconDollar size={18} /></span>
        </div>

        <div className="inv-kpi-card inv-kpi-card--bad">
          <div>
            <div className="kpi-l">Total overdue</div>
            <div className="inv-kpi-num num-neg">{money(overdueTotal, true)}</div>
            <div className="small muted">{count("overdue")} invoice{count("overdue") === 1 ? "" : "s"} past due</div>
          </div>
          <span className="inv-sq-ico inv-sq-ico--bad" aria-hidden="true"><IconAlert size={18} /></span>
        </div>

        <div className="inv-kpi-card inv-kpi-card--ok">
          <div>
            <div className="kpi-l">Avg days to payment</div>
            <div className="inv-kpi-num">{avgDays != null ? `${avgDays} days` : "No history"}</div>
            <div className="small muted">Based on closed customer invoices</div>
          </div>
          <span className="inv-sq-ico inv-sq-ico--ok" aria-hidden="true"><IconClock size={18} /></span>
        </div>
      </section>

      {/* Invoice Aging Horizontal Bars */}
      <section className="card" aria-labelledby="aging-h">
        <div className="card-h">
          <h2 id="aging-h">Invoice aging</h2>
          {aging.length > 0 && (
            <button type="button" className="link" onClick={() => setShowAging(!showAging)} aria-expanded={showAging}>
              {showAging ? "Hide customer breakdown" : "Show by customer"}
            </button>
          )}
        </div>
        <HorizontalAgingBars
          buckets={agingBuckets}
          onSelect={() => setShowAging(true)}
        />
        {showAging && (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th>Customer</th>
                  <th className="num">Open</th>
                  <th className="num">Not due</th>
                  <th className="num">1 to 30</th>
                  <th className="num">31 to 60</th>
                  <th className="num">61 to 90</th>
                  <th className="num">90+</th>
                  <th className="num">Total</th>
                  <th className="num">Avg days</th>
                </tr>
              </thead>
              <tbody>
                {aging.map((a) => (
                  <tr key={a.customer_id}>
                    <td><strong>{a.customer_name}</strong></td>
                    <td className="num">{a.open_invoices}</td>
                    <td className="num">{money(a.current_cents)}</td>
                    <td className="num">{money(a.d1_30_cents)}</td>
                    <td className="num">{money(a.d31_60_cents)}</td>
                    <td className="num">{money(a.d61_90_cents)}</td>
                    <td className="num">{money(a.d90_plus_cents)}</td>
                    <td className="num"><strong>{money(a.total_cents)}</strong></td>
                    <td className="num">{a.avg_days_to_pay != null ? `${a.avg_days_to_pay} days` : "N/A"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 4 Status Summary Tiles */}
      <section className="inv-status-grid" aria-label="Invoice stages summary">
        <a className="inv-kpi-card" href="#/invoices?tab=draft" style={{ textDecoration: "none" }}>
          <div>
            <div className="kpi-l">Draft ({count("draft")})</div>
            <div className="inv-kpi-num">{money(statusTotals.draft, true)}</div>
          </div>
          <span className="inv-sq-ico inv-sq-ico--neutral"><IconFileText size={17} /></span>
        </a>

        <a className="inv-kpi-card" href="#/invoices?tab=open" style={{ textDecoration: "none" }}>
          <div>
            <div className="kpi-l">Sent ({count("open")})</div>
            <div className="inv-kpi-num">{money(statusTotals.sent, true)}</div>
          </div>
          <span className="inv-sq-ico"><IconSend size={17} /></span>
        </a>

        <a className="inv-kpi-card inv-kpi-card--bad" href="#/invoices?tab=overdue" style={{ textDecoration: "none" }}>
          <div>
            <div className="kpi-l">Overdue ({count("overdue")})</div>
            <div className="inv-kpi-num num-neg">{money(statusTotals.overdue, true)}</div>
          </div>
          <span className="inv-sq-ico inv-sq-ico--bad"><IconAlert size={17} /></span>
        </a>

        <a className="inv-kpi-card inv-kpi-card--ok" href="#/invoices?tab=paid" style={{ textDecoration: "none" }}>
          <div>
            <div className="kpi-l">Paid ({count("paid")})</div>
            <div className="inv-kpi-num num-pos">{money(statusTotals.paid, true)}</div>
          </div>
          <span className="inv-sq-ico inv-sq-ico--ok"><IconCheckCircle size={17} /></span>
        </a>
      </section>

      {/* Toolbar & Underlined Stage Tabs */}
      <div className="toolbar-card">
        <nav className="subtabs" aria-label="Invoice lists" style={{ borderBottom: 0 }}>
          {TABS.map(([k, name]) => (
            <a key={k} className={`subtab ${t === k ? "is-active" : ""}`} href={"#/invoices?tab=" + k} aria-current={t === k ? "page" : undefined}>
              <span>{name}</span>
              <span className="badge">{count(k)}</span>
            </a>
          ))}
        </nav>
        <input
          type="search"
          placeholder="Search invoice # or customer…"
          aria-label="Filter invoices"
          value={searchQ}
          onChange={(e) => setSearchQ(e.target.value)}
          style={{ minWidth: 260 }}
        />
      </div>

      {!invs && !err && <div className="skel" aria-label="Loading" />}

      {invs && t === "ready" && (
        !filteredReady.length ? <div className="empty"><h2>Nothing to bill</h2><p className="muted">Delivered loads ready for billing appear here.</p></div> : (
          <section className="card">
            {canEdit && (
              <div className="toolbar-group" style={{ justifyContent: "space-between", width: "100%" }}>
                <div className="row">
                  <label htmlFor="fac" style={{ flexDirection: "row", alignItems: "center", gap: "var(--space-xs)" }}>
                    <span>Factoring:</span>
                    <select id="fac" value={factor} onChange={(e) => setFactor(e.target.value)}>
                      <option value="">None (Customer pays direct)</option>
                      {factors.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                    </select>
                  </label>
                  {!factors.length && <span className="small muted">Add factoring companies under <a href="#/customers">Contacts</a>.</span>}
                </div>
                <button type="button" className="btn btn-primary" disabled={!picked.length || busy} onClick={make}>
                  <IconPlus size={15} />
                  {picked.length
                    ? `Make invoice (${picked.length} load${picked.length > 1 ? "s" : ""}, ${money(picked.reduce((s, l) => s + l.linehaul_cents + l.fuel_surcharge_cents, 0))})`
                    : "Pick loads to invoice"}
                </button>
              </div>
            )}

            {missingPicked.length > 0 && (
              <div className="note warn" role="alert">
                <span>Missing required docs ({missingPicked.join(", ")}). Brokers often reject invoices without signed BOL/POD.</span>
                <label className="small" style={{ flexDirection: "row", alignItems: "center", gap: "var(--space-xs)" }}>
                  <input type="checkbox" checked={overrideMissing} onChange={(e) => setOverrideMissing(e.target.checked)} />
                  <span>Create invoice anyway</span>
                </label>
              </div>
            )}

            <div className="tbl-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    {canEdit && <th>Pick</th>}
                    <th>Load</th>
                    <th>Customer</th>
                    <th>Delivered</th>
                    <th>Paperwork</th>
                    <th className="num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredReady.map((l) => {
                    const m = missing(l);
                    const last = [...l.load_stops].sort((a, b) => b.seq - a.seq)[0];
                    const off = !!pickCust && l.customer_id !== pickCust;
                    return (
                      <tr key={l.id} style={off ? { opacity: 0.5 } : undefined}>
                        {canEdit && (
                          <td>
                            <input type="checkbox" checked={pick.has(l.id)} onChange={() => toggle(l)} aria-label={`Pick ${l.load_number}`} />
                          </td>
                        )}
                        <td>
                          <a href={"#/load?id=" + l.id}><strong>{l.load_number}</strong></a>
                          {l.customer_ref && <span className="small muted"> ({l.customer_ref})</span>}
                        </td>
                        <td>{l.customers?.name ?? <StatusPill tone="warn" label="No customer" />}</td>
                        <td>
                          {last?.appt_end ? fmtShort(last.appt_end.slice(0, 10)) : "Pending"}
                          {place(last?.address ?? null) && <span className="small muted"> ({place(last?.address ?? null)})</span>}
                        </td>
                        <td>
                          {m.length
                            ? <StatusPill tone="warn" label={`Missing ${m.map((d) => docLabel(d)).join(", ")}`} />
                            : <StatusPill tone="ok" label="Ready" />}
                        </td>
                        <td className="num"><strong>{money(l.linehaul_cents + l.fuel_surcharge_cents)}</strong></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )
      )}

      {invs && (t === "overdue" || t === "open") && canEdit && candidates.length > 0 && (
        <section className="card" aria-label="Overdue payment reminders">
          <div className="card-h">
            <div>
              <h2>Overdue reminders ({candidates.length})</h2>
              <p className="muted small">Excludes paused invoices and customers who opted out.</p>
            </div>
            <button type="button" className="btn btn-primary small" disabled={busy} onClick={sendAllReminders}>Send all due reminders</button>
          </div>
          <div className="tbl-wrap">
            <table className="tbl">
              <thead><tr><th>Invoice</th><th>Customer</th><th>Days late</th><th className="num">Balance</th><th>Sent</th><th /></tr></thead>
              <tbody>
                {candidates.map((c) => (
                  <tr key={c.invoice_id}>
                    <td><a href={"#/invoice?id=" + c.invoice_id}><strong>{c.number}</strong></a></td>
                    <td>{c.customer_name}<div className="small muted">{c.emails?.join(", ") || "No email on file"}</div></td>
                    <td>{c.days_overdue}d</td>
                    <td className="num"><strong>{money(c.balance_cents, true)}</strong></td>
                    <td className="small muted">{c.reminder_count ? `${c.reminder_count}x` : "Never"}</td>
                    <td><button type="button" className="btn small" disabled={busy || !c.emails?.length} onClick={() => sendReminder(c)}>Remind</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {invs && t === "payments" ? (
        !payLogs.length ? <div className="empty"><h2>No payments recorded yet</h2><p className="muted">Record broker ACH, check, or factoring advances from any open invoice.</p></div> : (
          <section className="card">
            <div className="scroll">
              <table className="tbl">
                <thead>
                  <tr><th>Date</th><th>Payer / Broker</th><th>Method</th><th>Reference</th><th className="num">Gross</th><th className="num">Fee / Reserve</th><th className="num">Net deposited</th></tr>
                </thead>
                <tbody>
                  {payLogs.map((p) => (
                    <tr key={p.id}>
                      <td>{fmtShort(p.received_on)}</td>
                      <td><strong>{p.customers?.name ?? "Customer"}</strong></td>
                      <td>{p.method.toUpperCase()}</td>
                      <td>{p.reference || "—"}</td>
                      <td className="num">{money(p.gross_cents, true)}</td>
                      <td className="num muted">{p.fee_cents + p.reserve_cents > 0 ? money(p.fee_cents + p.reserve_cents, true) : "—"}</td>
                      <td className="num"><strong>{money(p.net_cents, true)}</strong></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )
      ) : invs && t !== "ready" && (
        !rows.length ? <div className="empty"><h2>No invoices here</h2><p className="muted">{t === "overdue" ? "Nobody is late paying you." : "Invoices you create show up here."}</p></div> : (
          <section className="card">
            <div className="tbl-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>Invoice</th>
                    <th>Customer</th>
                    <th>Issued</th>
                    <th>Due</th>
                    <th>Status</th>
                    <th className="num">Total</th>
                    <th className="num">Balance</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((i) => (
                    <tr key={i.id}>
                      <td>
                        <a href={"#/invoice?id=" + i.id}><strong>{i.number}</strong></a>
                        {i.factored_with_id && <span className="badge" style={{ marginInlineStart: "var(--space-xs)" }}>Factored</span>}
                      </td>
                      <td>{i.customers?.name ?? "Unknown"}</td>
                      <td>{i.issued_on ? fmtShort(i.issued_on) : "Draft"}</td>
                      <td>{i.due_on ? fmtShort(i.due_on) : "Unset"}</td>
                      <td><InvStatus i={i} /></td>
                      <td className="num">{money(i.total_cents, true)}</td>
                      <td className="num"><strong>{money(i.status === "paid" || i.status === "void" ? 0 : i.total_cents - i.paid_cents, true)}</strong></td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={5}><strong>Total</strong></td>
                    <td className="num"><strong>{money(rows.reduce((s, i) => s + i.total_cents, 0), true)}</strong></td>
                    <td className="num"><strong>{money(rows.reduce((s, i) => s + (i.status === "paid" || i.status === "void" ? 0 : i.total_cents - i.paid_cents), 0), true)}</strong></td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </section>
        )
      )}
    </>
  );
}

type Line = { id: string; description: string; quantity: number; unit_cents: number; amount_cents: number; load_id: string | null };
type PayApp = { amount_cents: number; short_pay_reason: string | null; payments_received: { id: string; received_on: string; method: string; reference: string | null; gross_cents: number; fee_cents: number; reserve_cents: number; net_cents: number } };
type Org = { name: string; legal_name: string | null; mc_number: string | null; dot_number: string | null; email: string | null; phone: string | null; address: Addr | null };
const METHODS: [string, string][] = [["ach", "ACH"], ["check", "Check"], ["wire", "Wire"], ["factoring", "Factoring advance"], ["card", "Card"], ["cash", "Cash"], ["other", "Other"]];

/* One invoice: the printable sheet, send / factor / void, and payments against it. */
export function InvoiceDetail({ org, id, canEdit, say }: { org: string; id: string; canEdit: boolean; say: (m: string) => void }) {
  const [inv, setInv] = useState<Inv | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [pays, setPays] = useState<PayApp[]>([]);
  const [cust, setCust] = useState<Cust | null>(null);
  const [fac, setFac] = useState<Cust | null>(null);
  const [factors, setFactors] = useState<Cust[]>([]);
  const [me, setMe] = useState<Org | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [payOpen, setPayOpen] = useState(false);
  const [emailOpen, setEmailOpen] = useState(false);
  const [emailForm, setEmailForm] = useState({ to: "", subject: "", body: "" });
  const [voidAsk, setVoidAsk] = useState(false);
  const [f, setF] = useState({ on: today(), method: "ach", ref: "", amt: "", fee: "", reserve: "", short: false, why: "" });

  const loadAll = useCallback(async () => {
    const i = await sb.from("invoices").select("id, number, status, customer_id, issued_on, due_on, total_cents, paid_cents, factored_with_id, sent_at, notes, reminders_paused, reminder_count, sent_to, customers!invoices_customer_id_fkey(name)").eq("id", id).maybeSingle();
    if (i.error || !i.data) return setErr("Invoice not found. " + (i.error?.message ?? ""));
    const v = i.data as unknown as Inv;
    const cs = "id, name, is_factoring_company, payment_terms_days, billing_email, ap_emails, address, mc_number, factoring_fee_pct, reminders_opt_out_at";
    const [l, p, c, o, fl] = await Promise.all([
      sb.from("invoice_lines").select("id, description, quantity, unit_cents, amount_cents, load_id").eq("invoice_id", id).order("description"),
      sb.from("payment_applications").select("amount_cents, short_pay_reason, payments_received(id, received_on, method, reference, gross_cents, fee_cents, reserve_cents, net_cents)").eq("invoice_id", id),
      sb.from("customers").select(cs).in("id", [v.customer_id, v.factored_with_id].filter(Boolean) as string[]),
      sb.from("organizations").select("name, legal_name, mc_number, dot_number, email, phone, address").eq("id", org).single(),
      sb.from("customers").select(cs).eq("org_id", org).eq("is_factoring_company", true).is("archived_at", null).order("name"),
    ]);
    const e = l.error ?? p.error ?? c.error ?? o.error ?? fl.error;
    if (e) return setErr("Invoice could not be loaded. " + e.message);
    setErr("");
    setInv(v);
    /* Keep each load's lines together, linehaul first. */
    const ls = l.data as Line[];
    const order = [...new Set(ls.map((x) => x.load_id ?? ""))];
    setLines(ls.sort((a, b) => order.indexOf(a.load_id ?? "") - order.indexOf(b.load_id ?? "") || (b.description.startsWith("Linehaul") ? 1 : 0) - (a.description.startsWith("Linehaul") ? 1 : 0)));
    setPays(p.data as unknown as PayApp[]);
    const cl = c.data as Cust[];
    setCust(cl.find((x) => x.id === v.customer_id) ?? null);
    setFac(cl.find((x) => x.id === v.factored_with_id) ?? null);
    setMe(o.data as Org);
    setFactors(fl.data as Cust[]);
  }, [id, org]);
  useEffect(() => { loadAll(); }, [loadAll]);

  if (err && !inv) return <p className="note note-bad">{err}</p>;
  if (!inv) return <div className="skel" aria-label="Loading"><i /><i /><i /></div>;

  const bal = inv.status === "void" ? 0 : inv.total_cents - inv.paid_cents;
  const open = !["void", "paid"].includes(inv.status);
  const loadIds = [...new Set(lines.map((l) => l.load_id).filter(Boolean))] as string[];

  async function run(p: PromiseLike<{ error: { message: string } | null }>, ok: string, fail: string) {
    setBusy(true);
    const r = await p;
    setBusy(false);
    if (r.error) { setErr(fail + " " + r.error.message); return false; }
    setErr(""); say(ok); await loadAll(); return true;
  }
  const markSent = () => run(sb.from("invoices").update({ status: "sent", sent_at: new Date().toISOString(), sent_to: cust?.ap_emails?.length ? cust.ap_emails : cust?.billing_email ? [cust.billing_email] : [] }).eq("id", inv.id).eq("status", "draft"), `${inv.number} marked sent.`, "Not marked sent.");
  function openEmailBox() {
    const recips = fac?.billing_email ? [fac.billing_email] : (cust?.ap_emails?.length ? cust.ap_emails : cust?.billing_email ? [cust.billing_email] : []);
    setEmailForm({
      to: recips.join(", "),
      subject: fac ? `Factoring Submission: Invoice ${inv!.number}` : `Invoice ${inv!.number} — ${me?.legal_name || me?.name || "Carrier"}`,
      body: `Attached / linked is ${fac ? "factoring packet" : "invoice"} ${inv!.number} for ${money(inv!.total_cents, true)}${inv!.due_on ? ` (due ${fmtShort(inv!.due_on)})` : ""}.\n\nIncludes invoice sheet${loadIds.length ? " and signed load paperwork" : ""}.`,
    });
    setEmailOpen(true);
  }
  async function sendPacketEmail(e: React.FormEvent) {
    e.preventDefault();
    const to = emailForm.to.split(",").map((x) => x.trim()).filter((x) => x.includes("@"));
    if (!to.length) return setErr("Enter at least one valid email address.");
    setBusy(true); setErr("");
    try {
      const { data, error } = await sb.functions.invoke("send-email", {
        body: {
          kind: fac ? "factoring_packet" : "invoice",
          to,
          customer_id: inv!.customer_id,
          invoice_id: inv!.id,
          subject: emailForm.subject,
          body: emailForm.body,
          app_origin: window.location.origin,
        },
      });
      if (error || data?.error) throw new Error(data?.error || error?.message || "Email failed");
      if (inv!.status === "draft") {
        await sb.from("invoices").update({ status: "sent", sent_at: new Date().toISOString(), sent_to: to }).eq("id", inv!.id);
      }
      setEmailOpen(false);
      say(`Invoice emailed to ${to.join(", ")}.`);
      await loadAll();
    } catch (ex) { setErr("Email not sent: " + (ex as Error).message); }
    finally { setBusy(false); }
  }
  async function openPacketPdf() {
    setBusy(true);
    try { await openInvoicePacket(org, inv!.id); }
    catch (ex) { setErr("Packet could not be built: " + (ex as Error).message); }
    finally { setBusy(false); }
  }
  async function zipPaperwork() {
    if (!loadIds.length) return setErr("This invoice has no loads, so there's no paperwork to zip.");
    setBusy(true);
    try {
      const { data, error } = await sb.from("documents").select("storage_path, file_name, type, load_id, loads(load_number)").in("load_id", loadIds);
      if (error) throw error;
      const rows = (data ?? []) as unknown as { storage_path: string; file_name: string | null; type: string; load_id: string; loads: { load_number: string } | null }[];
      if (!rows.length) { setErr("No paperwork is attached to these loads yet."); return; }
      const folder = new Map(rows.map((d) => [d.storage_path, d.loads?.load_number || "load"]));
      const r = await zipStoredDocs(rows, `${inv!.number}-paperwork.zip`, (d) => (loadIds.length > 1 ? `${folder.get(d.storage_path)} - ` : ""));
      if (r.failed.length) setErr(r.added ? `Zip saved without ${r.failed.join(", ")} (couldn't fetch).` : "Couldn't fetch any of the files for the zip.");
      else setErr("");
    } catch (ex) { setErr("Zip could not be built: " + (ex as Error).message); }
    finally { setBusy(false); }
  }
  async function sendToFactor(fid: string) {
    if (!fid) return;
    const ok = await run(sb.from("invoices").update({ factored_with_id: fid }).eq("id", inv!.id), "Invoice moved to factoring.", "Not moved to factoring.");
    if (ok && loadIds.length && inv!.paid_cents === 0) await sb.from("loads").update({ billing_status: "factored" }).in("id", loadIds);
  }
  async function savePay(e: React.FormEvent) {
    e.preventDefault();
    const amt = cents(f.amt);
    if (amt <= 0) return setErr("Enter how much came in.");
    if (amt > bal) return setErr(`That's more than the ${money(bal, true)} still owed.`);
    if (f.short && !f.why.trim()) return setErr("Say why they paid short, so you can chase it or write it off.");
    const ok = await run(sb.rpc("record_payment", {
      p_org: org, p_customer: inv!.factored_with_id ?? inv!.customer_id, p_received_on: f.on, p_method: f.method, p_reference: f.ref,
      p_gross: amt, p_fee: cents(f.fee), p_reserve: cents(f.reserve),
      p_apps: [{ invoice_id: inv!.id, amount_cents: amt, short_pay_reason: f.short ? f.why.trim() : null }],
    }), `Payment of ${money(amt, true)} recorded.`, "Payment not recorded.");
    if (ok) { setPayOpen(false); setF({ on: today(), method: "ach", ref: "", amt: "", fee: "", reserve: "", short: false, why: "" }); }
  }
  const delPay = (pid: string) => run(sb.rpc("delete_payment", { p_payment: pid }), "Payment removed.", "Payment not removed.");
  async function doVoid() {
    setVoidAsk(false);
    await run(sb.rpc("void_invoice", { p_invoice: inv!.id }), `${inv!.number} voided. Its loads are back in To invoice.`, "Not voided.");
  }
  const short = cents(f.amt) > 0 && cents(f.amt) < bal;
  const billTo = cust;
  const a = (x: Addr | null) => x ? [x.line1, x.line2, [x.city, x.state].filter(Boolean).join(", ") + (x.zip ? " " + x.zip : "")].filter((s) => s && s.trim()) : [];

  return (
    <>
      <div className="head noprint">
        <div><h1>{inv.number} <InvStatus i={inv} /></h1><p className="muted">{inv.customers?.name}{fac ? `, factored with ${fac.name}` : ""}{inv.sent_at ? `, sent ${fmtShort(inv.sent_at.slice(0, 10))}` : ""}</p></div>
        <div className="acts">
          <a className="btn" href="#/invoices?tab=open">All invoices</a>
          <button type="button" className="btn" onClick={() => window.print()}>Print sheet</button>
          <button type="button" className="btn" disabled={busy} onClick={openPacketPdf}>Packet PDF (with BOL/POD)</button>
          <button type="button" className="btn" disabled={busy} onClick={zipPaperwork}>Paperwork .zip</button>
          {canEdit && inv.status !== "void" && <button type="button" className="btn" disabled={busy} onClick={openEmailBox}>Email packet</button>}
          {canEdit && inv.status === "draft" && <button type="button" className="btn btn-primary" disabled={busy} onClick={markSent}>Mark sent</button>}
          {canEdit && open && inv.status !== "draft" && <button type="button" className="btn btn-primary" onClick={() => setPayOpen(true)}>Record payment</button>}
        </div>
      </div>
      {err && <p className="note note-bad noprint">{err}</p>}
      {cust?.reminders_opt_out_at && <p className="note note-warn noprint">Customer opted out of automated reminders on {fmtShort(cust.reminders_opt_out_at.slice(0, 10))}.</p>}

      {emailOpen && canEdit && (
        <form className="card noprint" onSubmit={sendPacketEmail} style={{ marginBottom: 16 }}>
          <h2>{fac ? "Email factoring packet" : "Email invoice packet"}</h2>
          <p className="muted small">Includes a secure portal link so the recipient can download this invoice + attached rate con, BOL, and POD.</p>
          <div className="form-grid">
            <div className="field" style={{ gridColumn: "1 / -1" }}><label>To (comma-separated emails)</label><input required value={emailForm.to} onChange={(e) => setEmailForm({ ...emailForm, to: e.target.value })} placeholder="ap@broker.com" /></div>
            <div className="field" style={{ gridColumn: "1 / -1" }}><label>Subject</label><input required value={emailForm.subject} onChange={(e) => setEmailForm({ ...emailForm, subject: e.target.value })} /></div>
            <div className="field" style={{ gridColumn: "1 / -1" }}><label>Message</label><textarea rows={4} value={emailForm.body} onChange={(e) => setEmailForm({ ...emailForm, body: e.target.value })} /></div>
          </div>
          <div className="acts" style={{ marginTop: 10 }}>
            <button type="submit" className="btn btn-primary" disabled={busy}>Send email</button>
            <button type="button" className="btn" onClick={() => setEmailOpen(false)}>Cancel</button>
          </div>
        </form>
      )}

      {payOpen && canEdit && (
        <form className="card noprint" onSubmit={savePay} style={{ marginBottom: 16 }}>
          <h2>Record payment</h2>
          <div className="form-grid">
            <div className="field"><label htmlFor="p-amt">Amount paid on this invoice</label><input id="p-amt" inputMode="decimal" placeholder={dollars(bal)} value={f.amt} onChange={(e) => setF({ ...f, amt: e.target.value })} autoFocus /></div>
            <div className="field"><label htmlFor="p-on">Date received</label><input id="p-on" type="date" value={f.on} onChange={(e) => setF({ ...f, on: e.target.value })} /></div>
            <div className="field"><label htmlFor="p-m">How</label><select id="p-m" value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}>{METHODS.map(([k, n]) => <option key={k} value={k}>{n}</option>)}</select></div>
            <div className="field"><label htmlFor="p-ref">Check # or reference</label><input id="p-ref" value={f.ref} onChange={(e) => setF({ ...f, ref: e.target.value })} /></div>
            {(fac || f.method === "factoring") && <>
              <div className="field"><label htmlFor="p-fee">Factoring fee{fac?.factoring_fee_pct ? ` (${(Number(fac.factoring_fee_pct) * 100).toFixed(2)}%)` : ""}</label><input id="p-fee" inputMode="decimal" placeholder={fac?.factoring_fee_pct ? dollars(Math.round(cents(f.amt || dollars(bal)) * Number(fac.factoring_fee_pct))) : "0.00"} value={f.fee} onChange={(e) => setF({ ...f, fee: e.target.value })} /></div>
              <div className="field"><label htmlFor="p-res">Held in reserve</label><input id="p-res" inputMode="decimal" placeholder="0.00" value={f.reserve} onChange={(e) => setF({ ...f, reserve: e.target.value })} /></div>
            </>}
          </div>
          {(fac || f.method === "factoring") && cents(f.amt) > 0 && <p className="small muted" style={{ marginTop: 8 }}>Lands in the bank: <b>{money(cents(f.amt) - cents(f.fee) - cents(f.reserve), true)}</b>. The fee and reserve don't reduce what the customer owes.</p>}
          {short && (
            <label className="small" style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 12 }}>
              <input type="checkbox" style={{ width: 18, minHeight: 18 }} checked={f.short} onChange={(e) => setF({ ...f, short: e.target.checked })} />
              This is all they'll pay (short pay). Close the invoice and keep the {money(bal - cents(f.amt), true)} difference on record.
            </label>
          )}
          {short && f.short && <div className="field" style={{ marginTop: 8 }}><label htmlFor="p-why">Why short?</label><input id="p-why" placeholder="e.g. late delivery fine, lumper not approved" value={f.why} onChange={(e) => setF({ ...f, why: e.target.value })} /></div>}
          <div className="acts" style={{ marginTop: 12 }}>
            <button type="submit" className="btn btn-primary" disabled={busy}>Save payment</button>
            <button type="button" className="btn" onClick={() => setPayOpen(false)}>Cancel</button>
          </div>
        </form>
      )}

      {voidAsk && (
        <div className="note note-warn noprint" role="alert">
          <p><b>! Void {inv.number}?</b> The invoice stays on record as void, and its loads go back to To invoice.</p>
          <div className="acts" style={{ marginTop: 8 }}>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={doVoid}>Void it</button>
            <button type="button" className="btn" onClick={() => setVoidAsk(false)}>Keep it</button>
          </div>
        </div>
      )}

      <article className="card inv-sheet" aria-label="Invoice">
        <header className="inv-top">
          <div>
            <b className="inv-co">{me?.legal_name || me?.name}</b>
            {a(me?.address ?? null).map((s) => <div key={s} className="small">{s}</div>)}
            <div className="small">{[me?.mc_number && "MC " + me.mc_number, me?.dot_number && "DOT " + me.dot_number].filter(Boolean).join(", ")}</div>
            <div className="small">{[me?.phone, me?.email].filter(Boolean).join(", ")}</div>
          </div>
          <div className="inv-meta">
            <b className="inv-title">INVOICE</b>
            <table><tbody>
              <tr><th>Number</th><td>{inv.number}</td></tr>
              <tr><th>Date</th><td>{inv.issued_on ? fmtShort(inv.issued_on) + ", " + inv.issued_on.slice(0, 4) : "--"}</td></tr>
              <tr><th>Due</th><td>{inv.due_on ? fmtShort(inv.due_on) + ", " + inv.due_on.slice(0, 4) : "--"}</td></tr>
              <tr><th>Terms</th><td>Net {billTo?.payment_terms_days ?? 30}</td></tr>
            </tbody></table>
          </div>
        </header>
        <div className="inv-parties">
          <div><span className="small muted">Bill to</span><b>{billTo?.name}</b>{a(billTo?.address ?? null).map((s) => <div key={s} className="small">{s}</div>)}{billTo?.mc_number && <div className="small">MC {billTo.mc_number}</div>}</div>
          {fac && <div><span className="small muted">Remit payment to</span><b>{fac.name}</b>{a(fac.address).map((s) => <div key={s} className="small">{s}</div>)}<div className="small">This invoice has been assigned to {fac.name}. Pay them only.</div></div>}
        </div>
        <table className="tbl">
          <thead><tr><th>Description</th><th className="num">Qty</th><th className="num">Rate</th><th className="num">Amount</th></tr></thead>
          <tbody>{lines.map((l) => (
            <tr key={l.id}><td>{l.load_id ? <a href={"#/load?id=" + l.load_id}>{l.description}</a> : l.description}</td><td className="num">{Number(l.quantity)}</td><td className="num">{money(Number(l.unit_cents), true)}</td><td className="num">{money(l.amount_cents, true)}</td></tr>
          ))}
          {!lines.length && <tr><td colSpan={4} className="muted">No lines{inv.status === "void" ? " (void)" : ""}.</td></tr>}
          </tbody>
          <tfoot>
            <tr><td colSpan={3}>Total</td><td className="num">{money(inv.total_cents, true)}</td></tr>
            {inv.paid_cents > 0 && <tr><td colSpan={3}>Paid</td><td className="num">−{money(inv.paid_cents, true)}</td></tr>}
            <tr><td colSpan={3}>Balance due</td><td className="num">{money(inv.status === "paid" ? 0 : bal, true)}</td></tr>
          </tfoot>
        </table>
        {inv.notes && <p className="small" style={{ marginTop: 12 }}>{inv.notes}</p>}
      </article>

      <section className="card noprint" style={{ marginTop: 16 }}>
        <h2>Payments</h2>
        {!pays.length ? <p className="muted small">No payments yet.</p> : (
          <table className="tbl stack">
            <thead><tr><th>Received</th><th>How</th><th>Reference</th><th className="num">On this invoice</th><th className="num">Fee + reserve</th><th className="num">To bank</th><th /></tr></thead>
            <tbody>{pays.map((p) => { const r = p.payments_received; return (
              <tr key={r.id}>
                <td className="lead" data-l="Received">{fmtShort(r.received_on)}</td>
                <td data-l="How">{METHODS.find(([k]) => k === r.method)?.[1] ?? r.method}{p.short_pay_reason && <div className="small" style={{ color: "var(--warn-ink)", fontWeight: 600 }}>! Short: {p.short_pay_reason}</div>}</td>
                <td data-l="Reference">{r.reference ?? "--"}</td>
                <td className="num" data-l="On this invoice">{money(p.amount_cents, true)}</td>
                <td className="num" data-l="Fee + reserve">{r.fee_cents + r.reserve_cents ? money(r.fee_cents + r.reserve_cents, true) : "--"}</td>
                <td className="num" data-l="To bank">{money(r.net_cents, true)}</td>
                <td>{canEdit && <button type="button" className="link small" disabled={busy} onClick={() => delPay(r.id)}>Remove</button>}</td>
              </tr>); })}
            </tbody>
          </table>
        )}
      </section>

      {canEdit && inv.status !== "void" && (
        <section className="card noprint" style={{ marginTop: 16 }}>
          <h2>More</h2>
          <div className="acts" style={{ alignItems: "end" }}>
            {!inv.factored_with_id && inv.paid_cents === 0 && factors.length > 0 && (
              <div className="field" style={{ minWidth: 220 }}>
                <label htmlFor="to-fac">Send to factoring</label>
                <select id="to-fac" value="" disabled={busy} onChange={(e) => sendToFactor(e.target.value)}>
                  <option value="">Pick a factoring company…</option>
                  {factors.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select>
              </div>
            )}
            {pays.length ? <span className="small muted">To void, remove its payments first.</span>
              : <button type="button" className="btn" disabled={busy} onClick={() => setVoidAsk(true)}>Void invoice</button>}
            {inv.status !== "paid" && (
              <button type="button" className="btn" disabled={busy} onClick={() => run(sb.from("invoices").update({ reminders_paused: !inv.reminders_paused }).eq("id", inv.id), inv.reminders_paused ? "Reminders resumed." : "Reminders paused for this invoice.", "Could not update reminders.")}>
                {inv.reminders_paused ? "Resume reminders" : "Pause reminders"}
              </button>
            )}
          </div>
        </section>
      )}
    </>
  );
}
