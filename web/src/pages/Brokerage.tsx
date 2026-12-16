import { useCallback, useEffect, useMemo, useState } from "react";
import { sb } from "../supabase";
import { addDays, fmtDate, fmtMoney, money, today } from "../lib/format";
import { openCarrierRateConPacket } from "../lib/packet";
import { STATUS } from "./Loads";
import {
  IconCheckCircle,
  IconDollar,
  IconFileText,
  IconLoads,
  IconPlus,
  IconUserPlus,
  StatusPill,
} from "../components/Icons";

type Carrier = {
  id: string;
  name: string;
  mc_number: string | null;
  authority_status: string | null;
  onboarding_status: string;
  quickpay_enabled: boolean;
  quickpay_fee_pct: number | null;
  payment_terms_days: number;
};

type BrokerageLoad = {
  id: string;
  load_number: string;
  customer_ref: string | null;
  status: string;
  dispatch_mode: string;
  carrier_id: string | null;
  carrier_rate_cents: number;
  carrier_fsc_cents: number;
  carrier_accessorial_cents: number;
  carrier_pay_status: string;
  carrier_paid_at: string | null;
  carrier_pay_method: string | null;
  carrier_pay_ref: string | null;
  carrier_invoice_number: string | null;
  carrier_ratecon_sent_at: string | null;
  linehaul_cents: number;
  fuel_surcharge_cents: number;
  loaded_miles: number | null;
  customers: { name: string } | null;
  carriers: { name: string; mc_number: string | null; quickpay_enabled: boolean; quickpay_fee_pct: number | null } | null;
  load_stops: { seq: number; type: string; address: { city?: string; state?: string } | null }[];
  load_drivers: { id: string }[];
};

type Summary = {
  total_loads: number;
  brokered_loads: number;
  fleet_loads: number;
  brokered_revenue_cents: number;
  carrier_pay_cents: number;
  margin_cents: number;
  margin_pct: number | null;
  top_carriers: { carrier_id: string; name: string; mc_number: string | null; loads: number; carrier_pay_cents: number; revenue_cents: number; margin_cents: number }[];
  unpaid_carrier_loads: { load_id: string; load_number: string; carrier_name: string; carrier_total_cents: number }[];
};

const TABS = [
  ["loads", "Dispatch & Coverage"],
  ["pay", "Carrier Pay (A/P)"],
  ["paid", "Paid History"],
  ["carriers", "Top Carriers"],
] as const;

const cents = (s: string) => Math.round(parseFloat(s.replace(/[$,\s]/g, "") || "0") * 100);
const laneOf = (stops: BrokerageLoad["load_stops"]) => {
  const sorted = [...(stops ?? [])].sort((a, b) => a.seq - b.seq);
  if (!sorted.length) return "—";
  const city = (x?: BrokerageLoad["load_stops"][number]) => (x?.address?.city ? `${x.address.city}${x.address.state ? ", " + x.address.state : ""}` : "—");
  return `${city(sorted[0])} → ${city(sorted[sorted.length - 1])}`;
};

export default function Brokerage({ org, tab, canEdit, canMoney = true, say }: { org: string; tab: string | null; canEdit: boolean; canMoney?: boolean; say: (m: string) => void }) {
  const visibleTabs = useMemo(
    () => TABS.filter(([k]) => (k !== "pay" && k !== "paid") || canMoney),
    [canMoney],
  );
  const t = visibleTabs.some(([k]) => k === tab) ? tab! : "loads";
  const [from, setFrom] = useState(() => addDays(today(), -29));
  const [to, setTo] = useState(() => today());
  const [sum, setSum] = useState<Summary | null>(null);
  const [loads, setLoads] = useState<BrokerageLoad[] | null>(null);
  const [carriers, setCarriers] = useState<Carrier[]>([]);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const [assignModal, setAssignModal] = useState<BrokerageLoad | null>(null);
  const [af, setAf] = useState({ carrier_id: "", rate: "", fsc: "0", acc: "0" });

  const [payModal, setPayModal] = useState<BrokerageLoad | null>(null);
  const [pf, setPf] = useState({ method: "ach", ref: "", inv: "", quickpay: false });

  const loadAll = useCallback(async () => {
    const loadCols = canMoney
      ? "id, load_number, customer_ref, status, dispatch_mode, carrier_id, carrier_rate_cents, carrier_fsc_cents, carrier_accessorial_cents, carrier_pay_status, carrier_paid_at, carrier_pay_method, carrier_pay_ref, carrier_invoice_number, carrier_ratecon_sent_at, linehaul_cents, fuel_surcharge_cents, loaded_miles, customers(name), carriers(name, mc_number, quickpay_enabled, quickpay_fee_pct), load_stops(seq, type, address), load_drivers(id)"
      : "id, load_number, customer_ref, status, dispatch_mode, carrier_id, carrier_pay_status, carrier_ratecon_sent_at, loaded_miles, customers(name), carriers(name, mc_number, quickpay_enabled, quickpay_fee_pct), load_stops(seq, type, address), load_drivers(id)";
    const [s, l, c] = await Promise.all([
      sb.rpc("brokerage_summary", { p_org: org, p_from: from, p_to: to }),
      sb.from("loads")
        .select(loadCols)
        .eq("org_id", org).not("status", "eq", "cancelled").order("created_at", { ascending: false }).limit(500),
      sb.from("carriers").select("id, name, mc_number, authority_status, onboarding_status, quickpay_enabled, quickpay_fee_pct, payment_terms_days")
        .eq("org_id", org).is("archived_at", null).order("name"),
    ]);
    const e = s.error ?? l.error ?? c.error;
    if (e) { setErr("Brokerage view could not load. " + e.message); return; }
    setErr("");
    setSum(s.data as Summary);
    setLoads((l.data ?? []) as unknown as BrokerageLoad[]);
    setCarriers((c.data ?? []) as Carrier[]);
  }, [org, from, to, canMoney]);

  useEffect(() => { loadAll(); }, [loadAll]);

  const brokered = useMemo(() => (loads ?? []).filter((l) => l.dispatch_mode === "brokered" && l.carrier_id), [loads]);
  const openNeedCoverage = useMemo(() => (loads ?? []).filter((l) => ["draft", "booked"].includes(l.status) && !l.carrier_id && !l.load_drivers.length), [loads]);
  const unpaidDelivered = useMemo(() => brokered.filter((l) => ["delivered", "completed", "tonu"].includes(l.status) && ["unpaid", "ready", "scheduled"].includes(l.carrier_pay_status)), [brokered]);
  const paidHistory = useMemo(() => brokered.filter((l) => l.carrier_pay_status === "paid"), [brokered]);

  const custTotal = (l: BrokerageLoad) => Number(l.linehaul_cents ?? 0) + Number(l.fuel_surcharge_cents ?? 0);
  const carTotal = (l: BrokerageLoad) => Number(l.carrier_rate_cents ?? 0) + Number(l.carrier_fsc_cents ?? 0) + Number(l.carrier_accessorial_cents ?? 0);

  async function submitAssign(e: React.FormEvent) {
    e.preventDefault();
    if (!assignModal || !af.carrier_id) return;
    setBusy(true); setErr("");
    const { error } = await sb.rpc("assign_carrier_to_load", {
      p_org: org,
      p_load: assignModal.id,
      p_carrier: af.carrier_id,
      p_rate_cents: cents(af.rate),
      p_fsc_cents: cents(af.fsc),
      p_acc_cents: cents(af.acc),
    });
    setBusy(false);
    if (error) return setErr(error.message);
    say(`Brokered ${assignModal.load_number} to carrier.`);
    setAssignModal(null);
    await loadAll();
  }

  async function submitPay(e: React.FormEvent) {
    e.preventDefault();
    if (!payModal) return;
    setBusy(true); setErr("");
    const { data, error } = await sb.rpc("record_carrier_payment", {
      p_org: org,
      p_load: payModal.id,
      p_method: pf.method,
      p_ref: pf.ref.trim() || null,
      p_invoice_number: pf.inv.trim() || null,
      p_quickpay: pf.quickpay,
    });
    setBusy(false);
    if (error) return setErr(error.message);
    const res = data as { net_cents?: number } | null;
    say(`Carrier payment recorded (${fmtMoney(res?.net_cents ?? carTotal(payModal))}).`);
    setPayModal(null);
    await loadAll();
  }

  return (
    <div className="page-stack">
      <div className="head">
        <div>
          <h1>Brokerage &amp; Carrier Pay</h1>
          <p className="muted">Dispatch freight to partner carriers, issue rate confirmations, track broker spread, and settle carrier pay.</p>
        </div>
        <div className="acts">
          <a className="btn" href="#/carriers"><IconUserPlus size={15} /> Partner carriers</a>
          <a className="btn" href="#/onboard-oo">Sign on owner-op</a>
          <a className="btn btn-primary" href="#/load"><IconPlus size={15} /> New broker load</a>
        </div>
      </div>

      {err && <p className="note note-bad" role="alert">{err}</p>}

      <section className="kpi-spark-grid" aria-label="Brokerage metrics">
        <div className="kpi-spark-card">
          <span className="kpi-spark-title">Brokered loads</span>
          <strong className="kpi-spark-val">{sum?.brokered_loads ?? 0}</strong>
          <span className="kpi-spark-sub">{sum ? `of ${sum.total_loads} total loads in period` : "Loading"}</span>
        </div>
        {canMoney && (
          <>
            <div className="kpi-spark-card">
              <span className="kpi-spark-title">Brokered revenue</span>
              <strong className="kpi-spark-val">{money(sum?.brokered_revenue_cents ?? 0)}</strong>
              <span className="kpi-spark-sub">Customer bill rate</span>
            </div>
            <div className="kpi-spark-card">
              <span className="kpi-spark-title">Carrier pay</span>
              <strong className="kpi-spark-val">{money(sum?.carrier_pay_cents ?? 0)}</strong>
              <span className="kpi-spark-sub">{unpaidDelivered.length} delivered awaiting pay</span>
            </div>
            <div className="kpi-spark-card">
              <span className="kpi-spark-title">Gross broker margin</span>
              <strong className="kpi-spark-val" style={{ color: (sum?.margin_cents ?? 0) >= 0 ? "var(--money-in)" : "var(--money-out)" }}>
                {money(sum?.margin_cents ?? 0)}
              </strong>
              <span className="kpi-spark-sub">
                {sum?.margin_pct != null ? `${(sum.margin_pct * 100).toFixed(1)}% average spread` : "No brokered revenue yet"}
              </span>
            </div>
          </>
        )}
      </section>

      <div className="toolbar-card">
        <nav className="subtabs" aria-label="Brokerage sections" style={{ margin: 0, borderBottom: 0 }}>
          {visibleTabs.map(([k, label]) => (
            <a key={k} className={`subtab${t === k ? " is-active" : ""}`} href={`#/brokerage?tab=${k}`} aria-current={t === k ? "true" : undefined}>
              {label}
              {k === "pay" && unpaidDelivered.length > 0 ? ` (${unpaidDelivered.length})` : ""}
            </a>
          ))}
        </nav>
        <div className="toolbar-group">
          <div className="toolbar-field"><label htmlFor="brk-from">From</label><input id="brk-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div className="toolbar-field"><label htmlFor="brk-to">To</label><input id="brk-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
        </div>
      </div>

      {t === "loads" && (
        <>
          {openNeedCoverage.length > 0 && (
            <section className="card">
              <div className="card-h">
                <div className="card-h-title"><IconLoads size={16} /><h2>Needs coverage ({openNeedCoverage.length})</h2></div>
                <a className="link" href="#/loads">All loads</a>
              </div>
              <div className="scroll">
                <table className="tbl stack">
                  <thead><tr><th>Load</th><th>Customer</th><th>Lane</th>{canMoney && <th className="num">Customer rate</th>}<th>Actions</th></tr></thead>
                  <tbody>
                    {openNeedCoverage.map((l) => (
                      <tr key={l.id}>
                        <td data-l="Load"><a href={`#/load?id=${l.id}`}><b>{l.load_number}</b></a>{l.customer_ref && <div className="muted small">{l.customer_ref}</div>}</td>
                        <td data-l="Customer">{l.customers?.name ?? "—"}</td>
                        <td data-l="Lane">{laneOf(l.load_stops)}</td>
                        {canMoney && <td data-l="Customer rate" className="num">{money(custTotal(l), true)}</td>}
                        <td data-l="Actions">
                          <div className="acts">
                            <button type="button" className="btn btn-primary" onClick={() => {
                              setAssignModal(l);
                              setAf({ carrier_id: carriers[0]?.id ?? "", rate: canMoney ? ((custTotal(l) * 0.82) / 100).toFixed(2) : "0", fsc: "0", acc: "0" });
                            }}>Assign partner carrier</button>
                            <a className="btn" href={`#/load?id=${l.id}`}>Open</a>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <section className="card">
            <div className="card-h">
              <div className="card-h-title"><IconFileText size={16} /><h2>Brokered loads ({brokered.length})</h2></div>
            </div>
            {!loads ? <div className="skel" style={{ height: 140 }} /> : brokered.length === 0 ? (
              <div className="empty">
                <h2>No brokered loads yet</h2>
                <p className="muted">Create a broker load or assign an open load above to a partner carrier to track spread and issue a Carrier Rate Con.</p>
                <a className="btn btn-primary" href="#/load">New broker load</a>
              </div>
            ) : (
              <div className="scroll">
                <table className="tbl stack">
                  <thead>
                    <tr><th>Load</th><th>Customer</th><th>Partner carrier</th><th>Lane</th><th>Status</th>{canMoney && <th className="num">Cust rate</th>}{canMoney && <th className="num">Carrier pay</th>}{canMoney && <th className="num">Margin</th>}<th>Rate Con</th></tr>
                  </thead>
                  <tbody>
                    {brokered.map((l) => {
                      const rev = custTotal(l), pay = carTotal(l), margin = rev - pay;
                      const pct = rev > 0 ? ((margin / rev) * 100).toFixed(1) + "%" : "—";
                      return (
                        <tr key={l.id}>
                          <td data-l="Load"><a href={`#/load?id=${l.id}`}><b>{l.load_number}</b></a>{l.customer_ref && <div className="muted small">{l.customer_ref}</div>}</td>
                          <td data-l="Customer">{l.customers?.name ?? "—"}</td>
                          <td data-l="Partner carrier"><a href={`#/rec?kind=carrier&id=${l.carrier_id}`}>{l.carriers?.name ?? "Carrier"}</a></td>
                          <td data-l="Lane">{laneOf(l.load_stops)}</td>
                          <td data-l="Status"><StatusPill tone={l.status === "delivered" || l.status === "completed" ? "ok" : "info"} label={STATUS[l.status] ?? l.status} /></td>
                          {canMoney && <td data-l="Cust rate" className="num">{money(rev, true)}</td>}
                          {canMoney && <td data-l="Carrier pay" className="num">{money(pay, true)}</td>}
                          {canMoney && (
                            <td data-l="Margin" className="num" style={{ color: margin >= 0 ? "var(--money-in)" : "var(--money-out)", fontWeight: 600 }}>
                              {money(margin, true)} <span className="muted small">({pct})</span>
                            </td>
                          )}
                          <td data-l="Rate Con">
                            <button type="button" className="btn" onClick={() => openCarrierRateConPacket(org, l.id)}>Rate Con PDF</button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {t === "pay" && (
        <section className="card">
          <div className="card-h">
            <div className="card-h-title"><IconDollar size={16} /><h2>Delivered loads awaiting carrier pay</h2></div>
          </div>
          {unpaidDelivered.length === 0 ? (
            <div className="empty">
              <h2><IconCheckCircle size={20} style={{ color: "var(--money-in)", verticalAlign: "-3px" }} /> All delivered carrier loads are settled</h2>
              <p className="muted">Delivered brokered loads appear here for carrier settlement and QuickPay processing.</p>
            </div>
          ) : (
            <div className="scroll">
              <table className="tbl stack">
                <thead><tr><th>Load</th><th>Partner carrier</th><th>Lane</th><th className="num">Customer</th><th className="num">Carrier pay</th><th className="num">Margin</th><th>Terms</th><th></th></tr></thead>
                <tbody>
                  {unpaidDelivered.map((l) => {
                    const rev = custTotal(l), pay = carTotal(l);
                    return (
                      <tr key={l.id}>
                        <td data-l="Load"><a href={`#/load?id=${l.id}`}><b>{l.load_number}</b></a></td>
                        <td data-l="Partner carrier"><a href={`#/rec?kind=carrier&id=${l.carrier_id}`}>{l.carriers?.name ?? "Carrier"}</a></td>
                        <td data-l="Lane">{laneOf(l.load_stops)}</td>
                        <td data-l="Customer" className="num">{money(rev, true)}</td>
                        <td data-l="Carrier pay" className="num"><b>{money(pay, true)}</b></td>
                        <td data-l="Margin" className="num" style={{ color: "var(--money-in)" }}>{money(rev - pay, true)}</td>
                        <td data-l="Terms">{l.carriers?.quickpay_enabled ? <span className="tag">QuickPay {((Number(l.carriers.quickpay_fee_pct ?? 0)) * 100).toFixed(1)}%</span> : "Standard"}</td>
                        <td>
                          {canEdit && (
                            <button type="button" className="btn btn-primary" onClick={() => {
                              setPayModal(l);
                              setPf({ method: "ach", ref: "", inv: l.carrier_invoice_number || "", quickpay: !!l.carriers?.quickpay_enabled });
                            }}>Record payment</button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {t === "paid" && (
        <section className="card">
          <h2>Paid carrier settlements ({paidHistory.length})</h2>
          {paidHistory.length === 0 ? <p className="muted">No carrier payments recorded yet.</p> : (
            <div className="scroll">
              <table className="tbl stack">
                <thead><tr><th>Load</th><th>Partner carrier</th><th>Paid date</th><th>Method / Ref</th><th>Carrier Inv #</th><th className="num">Carrier paid</th><th className="num">Margin</th><th></th></tr></thead>
                <tbody>
                  {paidHistory.map((l) => {
                    const rev = custTotal(l), pay = carTotal(l);
                    return (
                      <tr key={l.id}>
                        <td data-l="Load"><a href={`#/load?id=${l.id}`}><b>{l.load_number}</b></a></td>
                        <td data-l="Partner carrier">{l.carriers?.name ?? "Carrier"}</td>
                        <td data-l="Paid date">{l.carrier_paid_at ? fmtDate(l.carrier_paid_at.slice(0, 10)) : "—"}</td>
                        <td data-l="Method / Ref">{(l.carrier_pay_method || "ach").toUpperCase()}{l.carrier_pay_ref ? ` · ${l.carrier_pay_ref}` : ""}</td>
                        <td data-l="Carrier Inv #">{l.carrier_invoice_number || "—"}</td>
                        <td data-l="Carrier paid" className="num">{money(pay, true)}</td>
                        <td data-l="Margin" className="num" style={{ color: "var(--money-in)" }}>{money(rev - pay, true)}</td>
                        <td><button type="button" className="btn" onClick={() => openCarrierRateConPacket(org, l.id)}>Rate Con</button></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {t === "carriers" && (
        <section className="card">
          <h2>Top partner carriers (period)</h2>
          {!sum?.top_carriers?.length ? <p className="muted">No brokered carrier loads in the selected date range.</p> : (
            <div className="scroll">
              <table className="tbl stack">
                <thead><tr><th>Carrier</th><th>MC #</th><th className="num">Loads</th>{canMoney && <th className="num">Customer revenue</th>}{canMoney && <th className="num">Carrier pay</th>}{canMoney && <th className="num">Broker margin</th>}</tr></thead>
                <tbody>
                  {sum.top_carriers.map((c) => (
                    <tr key={c.carrier_id}>
                      <td data-l="Carrier"><a href={`#/rec?kind=carrier&id=${c.carrier_id}`}><b>{c.name}</b></a></td>
                      <td data-l="MC #">{c.mc_number || "—"}</td>
                      <td data-l="Loads" className="num">{c.loads}</td>
                      {canMoney && <td data-l="Customer revenue" className="num">{money(c.revenue_cents)}</td>}
                      {canMoney && <td data-l="Carrier pay" className="num">{money(c.carrier_pay_cents)}</td>}
                      {canMoney && <td data-l="Broker margin" className="num" style={{ color: c.margin_cents >= 0 ? "var(--money-in)" : "var(--money-out)", fontWeight: 600 }}>{money(c.margin_cents)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {assignModal && (
        <div className="pal" role="dialog" aria-modal="true" aria-label="Assign partner carrier" onClick={() => setAssignModal(null)}>
          <form className="card" style={{ width: "min(520px, 100%)" }} onClick={(e) => e.stopPropagation()} onSubmit={submitAssign}>
            <h2>Broker {assignModal.load_number} to Partner Carrier</h2>
            <p className="muted small">{canMoney ? <>Customer rate: <b>{money(custTotal(assignModal), true)}</b> · </> : null}{laneOf(assignModal.load_stops)}</p>
            <div className="form-grid">
              <label className="field" style={{ gridColumn: "1 / -1" }}>
                <span>Partner carrier</span>
                <select required value={af.carrier_id} onChange={(e) => setAf({ ...af, carrier_id: e.target.value })}>
                  <option value="">Select carrier…</option>
                  {carriers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}{c.mc_number ? ` (${c.mc_number})` : ""}{c.authority_status === "authorized" ? " ✓" : ""}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field"><span>Carrier linehaul $</span><input required inputMode="decimal" value={af.rate} onChange={(e) => setAf({ ...af, rate: e.target.value })} /></label>
              <label className="field"><span>Carrier FSC $</span><input inputMode="decimal" value={af.fsc} onChange={(e) => setAf({ ...af, fsc: e.target.value })} /></label>
              <label className="field"><span>Carrier accessorials $</span><input inputMode="decimal" value={af.acc} onChange={(e) => setAf({ ...af, acc: e.target.value })} /></label>
            </div>
            {canMoney && (() => {
              const buy = cents(af.rate) + cents(af.fsc) + cents(af.acc);
              const sell = custTotal(assignModal);
              const spread = sell - buy;
              return (
                <p className="note" style={{ marginTop: 10 }}>
                  Estimated broker margin: <b style={{ color: spread >= 0 ? "var(--money-in)" : "var(--money-out)" }}>{money(spread, true)}</b>
                  {sell > 0 ? ` (${((spread / sell) * 100).toFixed(1)}%)` : ""}
                </p>
              );
            })()}
            <div className="acts" style={{ marginTop: 12 }}>
              <button className="btn btn-primary" disabled={busy || !af.carrier_id}>{busy ? "Assigning…" : "Assign carrier"}</button>
              <a className="btn" href="#/rec?kind=carrier">+ New carrier</a>
              <button type="button" className="btn" onClick={() => setAssignModal(null)}>Cancel</button>
            </div>
          </form>
        </div>
      )}

      {payModal && (
        <div className="pal" role="dialog" aria-modal="true" aria-label="Record carrier payment" onClick={() => setPayModal(null)}>
          <form className="card" style={{ width: "min(480px, 100%)" }} onClick={(e) => e.stopPropagation()} onSubmit={submitPay}>
            <h2>Pay {payModal.carriers?.name ?? "Carrier"} · {payModal.load_number}</h2>
            <p className="muted small">Gross carrier pay: <b>{money(carTotal(payModal), true)}</b></p>
            <div className="form-grid">
              <label className="field"><span>Method</span>
                <select value={pf.method} onChange={(e) => setPf({ ...pf, method: e.target.value })}>
                  <option value="ach">ACH</option><option value="check">Check</option><option value="wire">Wire</option><option value="factoring">Factoring</option>
                </select>
              </label>
              <label className="field"><span>Carrier invoice #</span><input value={pf.inv} onChange={(e) => setPf({ ...pf, inv: e.target.value })} placeholder="Optional" /></label>
              <label className="field" style={{ gridColumn: "1 / -1" }}><span>Payment reference / check #</span><input value={pf.ref} onChange={(e) => setPf({ ...pf, ref: e.target.value })} placeholder="ACH trace or check number" /></label>
              {payModal.carriers?.quickpay_enabled && (
                <label className="small" style={{ gridColumn: "1 / -1", display: "flex", alignItems: "center", gap: 8 }}>
                  <input type="checkbox" checked={pf.quickpay} onChange={(e) => setPf({ ...pf, quickpay: e.target.checked })} />
                  Apply QuickPay fee ({((Number(payModal.carriers.quickpay_fee_pct ?? 0)) * 100).toFixed(1)}% · net{" "}
                  {money(carTotal(payModal) - Math.round(carTotal(payModal) * Number(payModal.carriers.quickpay_fee_pct ?? 0)), true)})
                </label>
              )}
            </div>
            <div className="acts" style={{ marginTop: 12 }}>
              <button className="btn btn-primary" disabled={busy}>{busy ? "Recording…" : "Confirm payment"}</button>
              <button type="button" className="btn" onClick={() => setPayModal(null)}>Cancel</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
