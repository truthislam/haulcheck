import { useCallback, useEffect, useState } from "react";
import { sb } from "../supabase";
import { money, today, fmtShort, addDays, label } from "../lib/format";
import { downloadCSV } from "../lib/csv";
import { ScanDocButton } from "./Import";

type Ref = { id: string; name: string };
type Exp = {
  id: string; category: string; description: string | null; vendor: string | null; amount_cents: number; spent_on: string;
  payment_method: string | null; load_id: string | null; asset_id: string | null; driver_id: string | null;
  driver_paid: boolean; charge_to_driver: boolean; settled_line_id: string | null; receipt_document_id: string | null;
};
type Rec = {
  id: string; category: string; description: string | null; vendor: string | null; amount_cents: number; asset_id: string | null;
  driver_id: string | null; frequency: string; next_due_on: string; remind_days: number; active: boolean;
};

const cents = (s: string) => Math.round(parseFloat(s.replace(/[$,\s]/g, "") || "0") * 100);
const dollars = (c: number | null | undefined) => (c == null ? "" : (c / 100).toFixed(2));
export const CATS = [
  "fuel", "def", "repairs", "tires", "maintenance_reserve", "tolls", "scale", "parking", "lumper", "truck_wash", "permits", "plates",
  "hvut", "ifta", "insurance", "occupational_acc", "truck_payment", "truck_lease", "trailer_rental", "eld", "phone", "software",
  "professional_fees", "factoring_fee", "dispatch_fee", "meals", "supplies", "cash_advance", "fuel_advance", "other",
];
const METHODS: [string, string][] = [["card", "Card"], ["cash", "Cash"], ["ach", "ACH"], ["check", "Check"], ["wire", "Wire"], ["other", "Other"]];
const FREQ: [string, string][] = [["weekly", "Every week"], ["monthly", "Monthly"], ["quarterly", "Every 3 months"], ["yearly", "Yearly"]];
const freqName = (f: string) => FREQ.find(([k]) => k === f)?.[1] ?? f;
const monthStart = (d: string) => d.slice(0, 8) + "01";
const nameOf = (list: Ref[], id: string | null) => (id ? list.find((r) => r.id === id)?.name ?? "" : "");

export function useRefs(org: string) {
  const [trucks, setTrucks] = useState<Ref[]>([]);
  const [drivers, setDrivers] = useState<Ref[]>([]);
  useEffect(() => {
    (async () => {
      const [a, d] = await Promise.all([
        sb.from("assets").select("id, unit_number").eq("org_id", org).eq("kind", "truck").is("archived_at", null).order("unit_number"),
        sb.from("drivers").select("id, first_name, last_name").eq("org_id", org).is("archived_at", null).order("first_name"),
      ]);
      setTrucks((a.data ?? []).map((t) => ({ id: t.id, name: "Truck " + t.unit_number })));
      setDrivers((d.data ?? []).map((x) => ({ id: x.id, name: [x.first_name, x.last_name].filter(Boolean).join(" ") || "Unnamed" })));
    })();
  }, [org]);
  return { trucks, drivers };
}

const TABS = [["list", "Expenses"], ["bills", "Repeating bills"]] as const;

/* Every cost that isn't fuel-card fuel: receipts, repairs, tolls, plus bills that repeat. */
export default function Expenses({ org, tab, canEdit, say }: { org: string; tab: string | null; canEdit: boolean; say: (m: string) => void }) {
  const t = TABS.some(([k]) => k === tab) && (tab !== "bills" || canEdit) ? tab! : "list";
  const { trucks, drivers } = useRefs(org);
  return (
    <>
      <div className="head">
        <div><h1>Expenses</h1><p className="muted">What the trucks cost to run. Fuel card buys live under Fuel.</p></div>
      </div>
      {canEdit && (
        <nav className="acts" aria-label="Expense views">
          {TABS.map(([k, n]) => <a key={k} className="chip" href={"#/expenses?tab=" + k} aria-current={t === k ? "true" : undefined}>{n}</a>)}
        </nav>
      )}
      {t === "bills" ? <Bills org={org} trucks={trucks} drivers={drivers} say={say} /> : <List org={org} trucks={trucks} drivers={drivers} say={say} />}
    </>
  );
}

function List({ org, trucks, drivers, say }: { org: string; trucks: Ref[]; drivers: Ref[]; say: (m: string) => void }) {
  const [from, setFrom] = useState(monthStart(today()));
  const [to, setTo] = useState(today());
  const [cat, setCat] = useState("");
  const [rows, setRows] = useState<Exp[] | null>(null);
  const [edit, setEdit] = useState<Exp | "new" | null>(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    let q = sb.from("expenses").select("id, category, description, vendor, amount_cents, spent_on, payment_method, load_id, asset_id, driver_id, driver_paid, charge_to_driver, settled_line_id, receipt_document_id")
      .eq("org_id", org).gte("spent_on", from).lte("spent_on", to).order("spent_on", { ascending: false }).limit(2000);
    if (cat) q = q.eq("category", cat);
    const { data, error } = await q;
    if (error) return setErr("Expenses could not be loaded. " + error.message);
    setErr(""); setRows(data as Exp[]);
  }, [org, from, to, cat]);
  useEffect(() => { load(); }, [load]);

  const del = async (e: Exp) => {
    if (!window.confirm(`Delete the ${label(e.category)} expense for ${money(e.amount_cents, true)}?`)) return;
    const { error } = await sb.rpc("delete_expense", { p_id: e.id });
    if (error) return setErr("Not deleted. " + error.message);
    say("Expense deleted."); load();
  };
  const total = (rows ?? []).reduce((s, r) => s + r.amount_cents, 0);
  const byCat = Object.entries((rows ?? []).reduce<Record<string, number>>((m, r) => ((m[r.category] = (m[r.category] ?? 0) + r.amount_cents), m), {})).sort((a, b) => b[1] - a[1]);
  const exportIt = () => downloadCSV(`expenses-${from}-to-${to}.csv`, [
    ["Date", "Category", "Description", "Vendor", "Truck", "Driver", "Paid by", "Amount"],
    ...(rows ?? []).map((r) => [r.spent_on, label(r.category), r.description, r.vendor, nameOf(trucks, r.asset_id), nameOf(drivers, r.driver_id), r.driver_paid ? "Driver" : METHODS.find(([k]) => k === r.payment_method)?.[1] ?? "", (r.amount_cents / 100).toFixed(2)]),
  ]);

  return (
    <section className="card">
      <div className="form-grid">
        <div className="field"><label htmlFor="ex-from">From</label><input id="ex-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
        <div className="field"><label htmlFor="ex-to">To</label><input id="ex-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
        <div className="field"><label htmlFor="ex-cat">Kind</label>
          <select id="ex-cat" value={cat} onChange={(e) => setCat(e.target.value)}><option value="">All kinds</option>{CATS.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select></div>
        <div className="acts">
          <button type="button" className="btn btn-primary" onClick={() => setEdit("new")}>Add an expense</button>
          <ScanDocButton org={org} kind="expense_receipt" kinds={[["expense_receipt", "Expense / lumper / scale receipt"], ["shop_invoice", "Shop / repair invoice"]]} title="Scan receipt or shop invoice" blurb="Upload a receipt or repair invoice photo/PDF. AI extracts vendor, amount, date, category, and truck into Inbox." label="Scan receipt / shop bill" say={say} />
          <button type="button" className="btn" onClick={exportIt} disabled={!rows?.length}>Download CSV</button>
        </div>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      {edit && <ExpenseForm org={org} row={edit === "new" ? null : edit} trucks={trucks} drivers={drivers} onDone={(m) => { setEdit(null); if (m) { say(m); load(); } }} />}
      {rows === null ? <div className="skel" style={{ height: 160 }} /> : !rows.length ? (
        <div className="empty"><h2>No expenses in these dates</h2><p className="muted">Add a receipt, or widen the dates.</p></div>
      ) : (
        <>
          <p className="small"><strong>{money(total, true)}</strong> across {rows.length} {rows.length === 1 ? "expense" : "expenses"}.{" "}
            <span className="muted">{byCat.slice(0, 4).map(([c, v]) => `${label(c)} ${money(v)}`).join(" · ")}</span></p>
          <div className="scroll">
            <table className="tbl stack">
              <thead><tr><th>Date</th><th>Kind</th><th>What</th><th>Truck</th><th>Driver</th><th className="num">Amount</th><th><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="row">
                    <td data-l="Date">{fmtShort(r.spent_on)}</td>
                    <td data-l="Kind">{label(r.category)}</td>
                    <td data-l="What">{r.description || r.vendor || <span className="muted">No note</span>}
                      {r.driver_paid && <> <span className="tag">Driver paid{r.settled_line_id ? ", repaid" : ""}</span></>}
                      {r.charge_to_driver && <> <span className="tag">Charged to driver</span></>}
                      {r.receipt_document_id && <> <span className="tag">Receipt</span></>}</td>
                    <td data-l="Truck">{nameOf(trucks, r.asset_id)}</td>
                    <td data-l="Driver">{nameOf(drivers, r.driver_id)}</td>
                    <td data-l="Amount" className="num">{money(r.amount_cents, true)}</td>
                    <td className="acts">
                      {r.settled_line_id ? <span className="small muted" title="On a driver pay statement. Void the statement to change it.">On pay</span> : <>
                        <button type="button" className="link small" onClick={() => setEdit(r)}>Edit</button>
                        <button type="button" className="link small" onClick={() => del(r)}>Delete</button></>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function ExpenseForm({ org, row, trucks, drivers, onDone }: { org: string; row: Exp | null; trucks: Ref[]; drivers: Ref[]; onDone: (m?: string) => void }) {
  const [f, setF] = useState({
    category: row?.category ?? "repairs", description: row?.description ?? "", vendor: row?.vendor ?? "", amount: dollars(row?.amount_cents),
    spent_on: row?.spent_on ?? today(), payment_method: row?.payment_method ?? "card", asset_id: row?.asset_id ?? "", driver_id: row?.driver_id ?? "",
    driver_paid: row?.driver_paid ?? false, charge_to_driver: row?.charge_to_driver ?? false,
  });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setF({ ...f, [k]: e.target instanceof HTMLInputElement && e.target.type === "checkbox" ? e.target.checked : e.target.value });
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const amt = cents(f.amount);
    if (!(amt > 0)) return setErr("Enter the amount paid.");
    if ((f.driver_paid || f.charge_to_driver) && !f.driver_id) return setErr("Pick the driver.");
    setBusy(true);
    const { error } = await sb.rpc("save_expense", { p_org: org, p_id: row?.id ?? null, p: {
      category: f.category, description: f.description.trim() || null, vendor: f.vendor.trim() || null, amount_cents: amt, spent_on: f.spent_on,
      payment_method: f.driver_paid ? null : f.payment_method, asset_id: f.asset_id || null, driver_id: f.driver_id || null,
      driver_paid: f.driver_paid, charge_to_driver: f.charge_to_driver,
    } });
    setBusy(false);
    if (error) return setErr("Not saved. " + error.message);
    onDone(row ? "Expense saved." : "Expense added.");
  };
  return (
    <form className="card" onSubmit={save} aria-label={row ? "Edit expense" : "Add an expense"}>
      <h2>{row ? "Edit expense" : "Add an expense"}</h2>
      <div className="form-grid">
        <div className="field"><label htmlFor="ef-cat">Kind</label><select id="ef-cat" value={f.category} onChange={set("category")}>{CATS.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select></div>
        <div className="field"><label htmlFor="ef-amt">Amount</label><input id="ef-amt" inputMode="decimal" value={f.amount} onChange={set("amount")} placeholder="0.00" required /></div>
        <div className="field"><label htmlFor="ef-day">Date</label><input id="ef-day" type="date" value={f.spent_on} onChange={set("spent_on")} required /></div>
        <div className="field"><label htmlFor="ef-desc">What for</label><input id="ef-desc" value={f.description} onChange={set("description")} placeholder="Steer tire, I-80 tolls" /></div>
        <div className="field"><label htmlFor="ef-ven">Paid to</label><input id="ef-ven" value={f.vendor} onChange={set("vendor")} /></div>
        <div className="field"><label htmlFor="ef-trk">Truck</label><select id="ef-trk" value={f.asset_id} onChange={set("asset_id")}><option value="">None</option>{trucks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
        <div className="field"><label htmlFor="ef-drv">Driver</label><select id="ef-drv" value={f.driver_id} onChange={set("driver_id")}><option value="">None</option>{drivers.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></div>
        {!f.driver_paid && <div className="field"><label htmlFor="ef-pay">Paid with</label><select id="ef-pay" value={f.payment_method} onChange={set("payment_method")}>{METHODS.map(([k, n]) => <option key={k} value={k}>{n}</option>)}</select></div>}
      </div>
      <div className="acts" style={{ marginBlock: "var(--space-sm)" }}>
        <label className="small"><input type="checkbox" checked={f.driver_paid} onChange={set("driver_paid")} /> The driver paid out of pocket (pay them back on the next statement)</label>
        <label className="small"><input type="checkbox" checked={f.charge_to_driver} onChange={set("charge_to_driver")} /> Take it out of the driver's pay</label>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      <div className="acts"><button className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button><button type="button" className="btn" onClick={() => onDone()}>Cancel</button></div>
    </form>
  );
}

function Bills({ org, trucks, drivers, say }: { org: string; trucks: Ref[]; drivers: Ref[]; say: (m: string) => void }) {
  const [due, setDue] = useState<Rec[]>([]);
  const [all, setAll] = useState<Rec[] | null>(null);
  const [edit, setEdit] = useState<Rec | "new" | null>(null);
  const [amt, setAmt] = useState<Record<string, string>>({});
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    const [d, a] = await Promise.all([
      sb.rpc("recurring_due", { p_org: org, p_on: today() }),
      sb.from("recurring_expenses").select("*").eq("org_id", org).order("active", { ascending: false }).order("next_due_on"),
    ]);
    const e = d.error ?? a.error;
    if (e) return setErr("Bills could not be loaded. " + e.message);
    setErr(""); setDue((d.data ?? []) as Rec[]); setAll(a.data as Rec[]);
  }, [org]);
  useEffect(() => { load(); }, [load]);
  const logIt = async (r: Rec) => {
    const c = amt[r.id] ? cents(amt[r.id]) : r.amount_cents;
    if (!(c > 0)) return setErr("Enter the amount paid.");
    const { error } = await sb.rpc("log_recurring_expense", { p_id: r.id, p_on: r.next_due_on <= today() ? r.next_due_on : today(), p_amount: c });
    if (error) return setErr("Not logged. " + error.message);
    say(`${r.description || label(r.category)} logged as paid.`); load();
  };
  const toggle = async (r: Rec) => {
    const { error } = await sb.from("recurring_expenses").update({ active: !r.active }).eq("id", r.id);
    if (error) return setErr("Not changed. " + error.message);
    load();
  };
  const t = today();
  return (
    <section className="card">
      <div className="head"><div><h2>Due now</h2><p className="muted small">Log a bill when it's paid. It becomes an expense and moves to its next date.</p></div>
        <button type="button" className="btn btn-primary" onClick={() => setEdit("new")}>Add a repeating bill</button></div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      {edit && <BillForm org={org} row={edit === "new" ? null : edit} trucks={trucks} drivers={drivers} onDone={(m) => { setEdit(null); if (m) { say(m); load(); } }} />}
      {!due.length ? <p className="muted">Nothing due in the next few days.</p> : (
        <div className="scroll"><table className="tbl stack">
          <thead><tr><th>Due</th><th>Bill</th><th className="num">Amount</th><th><span className="sr-only">Log</span></th></tr></thead>
          <tbody>{due.map((r) => (
            <tr key={r.id} className="row">
              <td data-l="Due">{r.next_due_on < t ? <span style={{ color: "var(--money-out)", fontWeight: 600 }}>! Late, {fmtShort(r.next_due_on)}</span>
                : r.next_due_on === t ? <span style={{ fontWeight: 600 }}>● Today</span> : <span>◷ {fmtShort(r.next_due_on)}</span>}</td>
              <td data-l="Bill">{r.description || label(r.category)} <span className="muted small">{freqName(r.frequency)}</span></td>
              <td data-l="Amount" className="num"><input aria-label="Amount paid" inputMode="decimal" style={{ width: "8em", textAlign: "end" }} value={amt[r.id] ?? dollars(r.amount_cents)} onChange={(e) => setAmt({ ...amt, [r.id]: e.target.value })} /></td>
              <td><button type="button" className="btn" onClick={() => logIt(r)}>Log as paid</button></td>
            </tr>))}</tbody>
        </table></div>
      )}
      <h2 style={{ marginBlockStart: "var(--space-lg)" }}>All repeating bills</h2>
      {all === null ? <div className="skel" style={{ height: 120 }} /> : !all.length ? (
        <div className="empty"><p className="muted">Truck payment, insurance, ELD, phone: add them once and Haulcheck reminds you each time.</p></div>
      ) : (
        <div className="scroll"><table className="tbl stack">
          <thead><tr><th>Bill</th><th>How often</th><th>Next</th><th>Truck</th><th className="num">Amount</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{all.map((r) => (
            <tr key={r.id} className="row" style={r.active ? undefined : { opacity: 0.6 }}>
              <td data-l="Bill">{r.description || label(r.category)} {!r.active && <span className="tag">⏸ Paused</span>}</td>
              <td data-l="How often">{freqName(r.frequency)}</td>
              <td data-l="Next">{fmtShort(r.next_due_on)}</td>
              <td data-l="Truck">{nameOf(trucks, r.asset_id)}</td>
              <td data-l="Amount" className="num">{money(r.amount_cents, true)}</td>
              <td className="acts"><button type="button" className="link small" onClick={() => setEdit(r)}>Edit</button>
                <button type="button" className="link small" onClick={() => toggle(r)}>{r.active ? "Pause" : "Resume"}</button></td>
            </tr>))}</tbody>
        </table></div>
      )}
    </section>
  );
}

function BillForm({ org, row, trucks, drivers, onDone }: { org: string; row: Rec | null; trucks: Ref[]; drivers: Ref[]; onDone: (m?: string) => void }) {
  const [f, setF] = useState({
    category: row?.category ?? "truck_payment", description: row?.description ?? "", vendor: row?.vendor ?? "", amount: dollars(row?.amount_cents),
    frequency: row?.frequency ?? "monthly", next_due_on: row?.next_due_on ?? addDays(today(), 7), remind_days: String(row?.remind_days ?? 3),
    asset_id: row?.asset_id ?? "", driver_id: row?.driver_id ?? "",
  });
  const [err, setErr] = useState("");
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const amount_cents = cents(f.amount);
    const remind = parseInt(f.remind_days, 10);
    if (!(amount_cents > 0)) return setErr("Enter the usual amount.");
    if (!(remind >= 0 && remind <= 60)) return setErr("Remind me between 0 and 60 days ahead.");
    const v = { org_id: org, category: f.category, description: f.description.trim() || null, vendor: f.vendor.trim() || null, amount_cents,
      frequency: f.frequency, next_due_on: f.next_due_on, remind_days: remind, asset_id: f.asset_id || null, driver_id: f.driver_id || null };
    const { error } = row ? await sb.from("recurring_expenses").update(v).eq("id", row.id) : await sb.from("recurring_expenses").insert(v);
    if (error) return setErr("Not saved. " + error.message);
    onDone(row ? "Bill saved." : "Repeating bill added.");
  };
  return (
    <form className="card" onSubmit={save} aria-label={row ? "Edit repeating bill" : "Add a repeating bill"}>
      <div className="form-grid">
        <div className="field"><label htmlFor="bf-desc">Bill</label><input id="bf-desc" value={f.description} onChange={set("description")} placeholder="Truck note, Progressive" /></div>
        <div className="field"><label htmlFor="bf-cat">Kind</label><select id="bf-cat" value={f.category} onChange={set("category")}>{CATS.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select></div>
        <div className="field"><label htmlFor="bf-amt">Usual amount</label><input id="bf-amt" inputMode="decimal" value={f.amount} onChange={set("amount")} required /></div>
        <div className="field"><label htmlFor="bf-frq">How often</label><select id="bf-frq" value={f.frequency} onChange={set("frequency")}>{FREQ.map(([k, n]) => <option key={k} value={k}>{n}</option>)}</select></div>
        <div className="field"><label htmlFor="bf-next">Next due</label><input id="bf-next" type="date" value={f.next_due_on} onChange={set("next_due_on")} required /></div>
        <div className="field"><label htmlFor="bf-rem">Remind days ahead</label><input id="bf-rem" inputMode="numeric" value={f.remind_days} onChange={set("remind_days")} /></div>
        <div className="field"><label htmlFor="bf-ven">Paid to</label><input id="bf-ven" value={f.vendor} onChange={set("vendor")} /></div>
        <div className="field"><label htmlFor="bf-trk">Truck</label><select id="bf-trk" value={f.asset_id} onChange={set("asset_id")}><option value="">None</option>{trucks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
        <div className="field"><label htmlFor="bf-drv">Driver</label><select id="bf-drv" value={f.driver_id} onChange={set("driver_id")}><option value="">None</option>{drivers.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></div>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      <div className="acts" style={{ marginBlockStart: "var(--space-sm)" }}><button className="btn btn-primary">Save</button><button type="button" className="btn" onClick={() => onDone()}>Cancel</button></div>
    </form>
  );
}
