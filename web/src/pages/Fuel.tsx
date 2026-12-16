import { useCallback, useEffect, useState } from "react";
import { sb } from "../supabase";
import { money, today, fmtShort, num } from "../lib/format";
import { downloadCSV, downloadText } from "../lib/csv";
import { IconAlert, IconCheckCircle, IconDownload, IconPlus } from "../components/Icons";
import { useRefs } from "./Expenses";
import { ScanDocButton } from "./Import";

type Ref = { id: string; name: string };
type Buy = {
  id: string; truck_id: string; driver_id: string | null; purchased_at: string; state: string; city: string | null; vendor: string | null;
  gallons: number; reefer_gallons: number; def_gallons: number; total_cents: number; discount_cents: number; odometer: number | null;
  source: string; settled_line_id: string | null; receipt_document_id: string | null;
};
type StateRow = {
  state: string; ifta_member: boolean; miles: number; taxable_miles: number; taxable_gallons: number; paid_gallons: number;
  net_gallons: number; rate_cents_per_gal: number | null; surcharge_cents_per_gal: number; tax_cents: number | null;
};
type Ifta = {
  quarter: string; quarter_end: string; mpg: number | null; states: StateRow[]; warnings: string[];
  totals: { miles: number; taxable_miles: number; gallons: number; tax_cents: number | null; tax_cents_known: number };
};
type Trip = { start: string; end: string; days: number; full_days: number; partial_days: number; amount_cents: number };
type PerDiem = { rate_cents: number; deductible_pct: number; trips: Trip[]; days_away: number; amount_cents: number; deductible_cents: number };
type Odo = { id: string; asset_id: string; read_on: string; miles: number; note: string | null };

const cents = (s: string) => Math.round(parseFloat(s.replace(/[$,\s]/g, "") || "0") * 100);
const dollars = (c: number | null | undefined) => (c == null ? "" : (c / 100).toFixed(2));
const nameOf = (list: Ref[], id: string | null) => (id ? list.find((r) => r.id === id)?.name ?? "" : "");
const day = (ts: string) => ts.slice(0, 10);
const qStart = (d: string) => `${d.slice(0, 4)}-${String(Math.floor((+d.slice(5, 7) - 1) / 3) * 3 + 1).padStart(2, "0")}-01`;
const qName = (q: string) => `Q${Math.floor((+q.slice(5, 7) - 1) / 3) + 1} ${q.slice(0, 4)}`;
const gal = (n: number | null | undefined) => (n == null ? "" : Number(n).toLocaleString("en-US", { maximumFractionDigits: 3 }));
const err$ = (e: { message: string }) => e.message;

/* Fuel buys, the IFTA quarter, per diem and the fuel settings. */
export default function Fuel({ org, tab, canEdit, isAdmin, say }: { org: string; tab: string | null; canEdit: boolean; isAdmin: boolean; say: (m: string) => void }) {
  const tabs: [string, string][] = [["log", "Fuel buys"], ...(canEdit ? [["ifta", "IFTA quarter"], ["perdiem", "Per diem"]] as [string, string][] : []),
    ...(isAdmin ? [["settings", "Settings"]] as [string, string][] : [])];
  const t = tabs.some(([k]) => k === tab) ? tab! : "log";
  const { trucks, drivers } = useRefs(org);
  return (
    <div className="page-stack">
      <div className="head">
        <div><h1>Fuel &amp; IFTA</h1><p className="muted">State mileage, fuel purchases, quarterly IFTA filing, and driver per diem.</p></div>
      </div>
      {tabs.length > 1 && (
        <nav className="subtabs" aria-label="Fuel views">
          {tabs.map(([k, n]) => (
            <a key={k} className={`subtab${t === k ? " is-active" : ""}`} href={"#/fuel?tab=" + k} aria-current={t === k ? "true" : undefined}>{n}</a>
          ))}
        </nav>
      )}
      {t === "ifta" ? <IftaTab org={org} trucks={trucks} say={say} />
        : t === "perdiem" ? <PerDiemTab org={org} drivers={drivers} />
        : t === "settings" ? <SettingsTab org={org} say={say} />
        : <Log org={org} trucks={trucks} drivers={drivers} say={say} />}
    </div>
  );
}

/* ---------------- Fuel buys ---------------- */
function Log({ org, trucks, drivers, say }: { org: string; trucks: Ref[]; drivers: Ref[]; say: (m: string) => void }) {
  const [from, setFrom] = useState(qStart(today()));
  const [to, setTo] = useState(today());
  const [truck, setTruck] = useState("");
  const [rows, setRows] = useState<Buy[] | null>(null);
  const [edit, setEdit] = useState<Buy | "new" | null>(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    let q = sb.from("fuel_purchases").select("id, truck_id, driver_id, purchased_at, state, city, vendor, gallons, reefer_gallons, def_gallons, total_cents, discount_cents, odometer, source, settled_line_id, receipt_document_id")
      .eq("org_id", org).gte("purchased_at", from).lt("purchased_at", from > to ? from : nextDay(to)).order("purchased_at", { ascending: false }).limit(2000);
    if (truck) q = q.eq("truck_id", truck);
    const { data, error } = await q;
    if (error) return setErr("Fuel buys could not be loaded. " + err$(error));
    setErr(""); setRows(data as Buy[]);
  }, [org, from, to, truck]);
  useEffect(() => { load(); }, [load]);

  const del = async (b: Buy) => {
    if (!window.confirm(`Delete the ${b.state} fuel buy for ${money(b.total_cents, true)}?`)) return;
    const { error } = await sb.rpc("delete_fuel_purchase", { p_id: b.id });
    if (error) return setErr("Not deleted. " + err$(error));
    say("Fuel buy deleted."); load();
  };
  const r = rows ?? [];
  const g = r.reduce((s, x) => s + Number(x.gallons), 0);
  const paid = r.reduce((s, x) => s + x.total_cents - x.discount_cents, 0);
  const saved = r.reduce((s, x) => s + x.discount_cents, 0);
  const exportIt = () => downloadCSV(`fuel-${from}-to-${to}.csv`, [
    ["Date", "Truck", "Driver", "State", "City", "Vendor", "Gallons", "Reefer gal", "DEF gal", "Total", "Discount", "Net", "Odometer", "Source"],
    ...r.map((x) => [day(x.purchased_at), nameOf(trucks, x.truck_id), nameOf(drivers, x.driver_id), x.state, x.city, x.vendor, String(x.gallons),
      String(x.reefer_gallons), String(x.def_gallons), dollars(x.total_cents), dollars(x.discount_cents), dollars(x.total_cents - x.discount_cents),
      x.odometer == null ? "" : String(x.odometer), x.source]),
  ]);

  return (
    <div className="page-stack">
      <div className="toolbar-card">
        <div className="toolbar-group">
          <div className="toolbar-field"><label htmlFor="fl-from">From</label><input id="fl-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div className="toolbar-field"><label htmlFor="fl-to">To</label><input id="fl-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
          <div className="toolbar-field"><label htmlFor="fl-trk">Truck</label>
            <select id="fl-trk" value={truck} onChange={(e) => setTruck(e.target.value)}><option value="">All trucks</option>{trucks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
        </div>
        <div className="toolbar-group">
          <button type="button" className="btn btn-primary" onClick={() => setEdit("new")} disabled={!trucks.length}><IconPlus size={14} /> Add a fuel buy</button>
          <ScanDocButton org={org} kind="fuel_receipt" kinds={[["fuel_receipt", "Fuel receipt (photo or PDF)"], ["fuel_statement", "Fuel card statement (PDF)"]]} title="Scan fuel receipt or statement" blurb="Upload a pump receipt photo or PDF fuel statement. AI extracts gallons, state, vendor, odometer, and discount for one-click review." label="Scan receipt / PDF" say={say} />
          <button type="button" className="btn" onClick={exportIt} disabled={!r.length}><IconDownload size={14} /> Download CSV</button>
        </div>
      </div>
      {!trucks.length && <p className="note">Add a truck under Fleet first. Every fuel buy belongs to a truck.</p>}
      {err && <p className="note note-bad" role="alert">{err}</p>}
      {edit && <BuyForm org={org} row={edit === "new" ? null : edit} trucks={trucks} drivers={drivers} onDone={(m) => { setEdit(null); if (m) { say(m); load(); } }} />}
      <section className="card">
        {rows === null ? <div className="skel" style={{ height: 160 }} /> : !r.length ? (
          <div className="empty"><h2>No fuel buys in these dates</h2><p className="muted">Add a receipt by hand, or load your fuel card file under Import.</p></div>
        ) : (
          <>
            <div className="toolbar-group small">
              <span><strong>{gal(g)} gal</strong> for <strong>{money(paid, true)}</strong></span>
              {g > 0 && <span className="muted">{money(Math.round(paid / g), true)}/gal average</span>}
              {saved > 0 && <span className="muted">Saved {money(saved, true)} in discounts</span>}
            </div>
            <div className="scroll">
              <table className="tbl stack">
                <thead><tr><th>Date</th><th>Truck</th><th>Where</th><th className="num">Gallons</th><th className="num">Paid</th><th>Driver</th><th><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  {r.map((x) => (
                    <tr key={x.id}>
                      <td data-l="Date">{fmtShort(day(x.purchased_at))}</td>
                      <td data-l="Truck">{nameOf(trucks, x.truck_id)}</td>
                      <td data-l="Where"><strong>{x.state}</strong> {[x.city, x.vendor].filter(Boolean).join(", ")}
                        {x.source === "fuel_card_import" && <> <span className="tag">Card</span></>}
                        {x.receipt_document_id && <> <span className="tag">Receipt</span></>}</td>
                      <td data-l="Gallons" className="num">{gal(x.gallons)}{Number(x.reefer_gallons) > 0 && <span className="muted small"> +{gal(x.reefer_gallons)} reefer</span>}</td>
                      <td data-l="Paid" className="num">{money(x.total_cents - x.discount_cents, true)}</td>
                      <td data-l="Driver">{nameOf(drivers, x.driver_id)}</td>
                      <td className="acts">
                        {x.settled_line_id ? <span className="small muted" title="On a driver pay statement. Void the statement to change it.">On pay</span> : <>
                          <button type="button" className="link small" onClick={() => setEdit(x)}>Edit</button>
                          <button type="button" className="link small" onClick={() => del(x)}>Delete</button></>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>
    </div>
  );
}

function nextDay(d: string) {
  const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10);
}

function BuyForm({ org, row, trucks, drivers, onDone }: { org: string; row: Buy | null; trucks: Ref[]; drivers: Ref[]; onDone: (m?: string) => void }) {
  const [f, setF] = useState({
    truck_id: row?.truck_id ?? trucks[0]?.id ?? "", driver_id: row?.driver_id ?? "", purchased_at: row ? day(row.purchased_at) : today(),
    state: row?.state ?? "", city: row?.city ?? "", vendor: row?.vendor ?? "", gallons: row ? String(row.gallons) : "",
    reefer_gallons: row && Number(row.reefer_gallons) ? String(row.reefer_gallons) : "", def_gallons: row && Number(row.def_gallons) ? String(row.def_gallons) : "",
    total: dollars(row?.total_cents), discount: row ? dollars(row.discount_cents) : "", odometer: row?.odometer == null ? "" : String(row.odometer),
  });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const st = f.state.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(st)) return setErr("State is 2 letters, like TX.");
    if (!(parseFloat(f.gallons) > 0)) return setErr("Enter the gallons.");
    if (!(cents(f.total) > 0)) return setErr("Enter the total paid.");
    setBusy(true);
    const { error } = await sb.rpc("save_fuel_purchase", { p_org: org, p_id: row?.id ?? null, p: {
      truck_id: f.truck_id, driver_id: f.driver_id || null, purchased_at: f.purchased_at, state: st, city: f.city.trim() || null,
      vendor: f.vendor.trim() || null, gallons: f.gallons, reefer_gallons: f.reefer_gallons || null, def_gallons: f.def_gallons || null,
      total_cents: cents(f.total), discount_cents: f.discount.trim() === "" ? null : cents(f.discount), odometer: f.odometer.replace(/\D/g, "") || null,
      receipt_document_id: row?.receipt_document_id ?? null,
    } });
    setBusy(false);
    if (error) return setErr("Not saved. " + err$(error));
    onDone(row ? "Fuel buy saved." : "Fuel buy added.");
  };
  return (
    <form className="card" onSubmit={save} aria-label={row ? "Edit fuel buy" : "Add a fuel buy"}>
      <h2>{row ? "Edit fuel buy" : "Add a fuel buy"}</h2>
      <div className="form-grid">
        <div className="field"><label htmlFor="bf-trk">Truck</label><select id="bf-trk" value={f.truck_id} onChange={set("truck_id")}>{trucks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
        <div className="field"><label htmlFor="bf-day">Date</label><input id="bf-day" type="date" value={f.purchased_at} onChange={set("purchased_at")} required /></div>
        <div className="field"><label htmlFor="bf-st">State</label><input id="bf-st" value={f.state} onChange={set("state")} maxLength={2} placeholder="TX" required style={{ textTransform: "uppercase" }} /></div>
        <div className="field"><label htmlFor="bf-city">City</label><input id="bf-city" value={f.city} onChange={set("city")} /></div>
        <div className="field"><label htmlFor="bf-ven">Truck stop</label><input id="bf-ven" value={f.vendor} onChange={set("vendor")} placeholder="Love's #512" /></div>
        <div className="field"><label htmlFor="bf-gal">Diesel gallons</label><input id="bf-gal" inputMode="decimal" value={f.gallons} onChange={set("gallons")} required /></div>
        <div className="field"><label htmlFor="bf-tot">Total paid</label><input id="bf-tot" inputMode="decimal" value={f.total} onChange={set("total")} placeholder="0.00" required /></div>
        <div className="field"><label htmlFor="bf-disc">Discount</label><input id="bf-disc" inputMode="decimal" value={f.discount} onChange={set("discount")} placeholder="Blank = your usual discount" /></div>
        <div className="field"><label htmlFor="bf-odo">Odometer</label><input id="bf-odo" inputMode="numeric" value={f.odometer} onChange={set("odometer")} /></div>
        <div className="field"><label htmlFor="bf-ref">Reefer gallons</label><input id="bf-ref" inputMode="decimal" value={f.reefer_gallons} onChange={set("reefer_gallons")} /></div>
        <div className="field"><label htmlFor="bf-def">DEF gallons</label><input id="bf-def" inputMode="decimal" value={f.def_gallons} onChange={set("def_gallons")} /></div>
        <div className="field"><label htmlFor="bf-drv">Driver</label><select id="bf-drv" value={f.driver_id} onChange={set("driver_id")}><option value="">None</option>{drivers.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></div>
      </div>
      <p className="small muted">Reefer and DEF gallons don't count toward IFTA. The odometer helps check your quarter's miles.</p>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      <div className="acts"><button className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button><button type="button" className="btn" onClick={() => onDone()}>Cancel</button></div>
    </form>
  );
}

/* ---------------- IFTA quarter ---------------- */
function quarters() {
  const out: string[] = [];
  let q = qStart(today());
  for (let i = 0; i < 8; i++) {
    out.push(q);
    const y = +q.slice(0, 4), m = +q.slice(5, 7) - 3;
    q = m < 1 ? `${y - 1}-10-01` : `${y}-${String(m).padStart(2, "0")}-01`;
  }
  return out;
}

function IftaTab({ org, trucks, say }: { org: string; trucks: Ref[]; say: (m: string) => void }) {
  const qs = quarters();
  // In the first month of a quarter, last quarter's return is still due (end of that month): show it.
  // After that, show the quarter in progress.
  const [q, setQ] = useState((+today().slice(5, 7) - 1) % 3 === 0 ? qs[1] : qs[0]);
  const [truck, setTruck] = useState("");
  const [rep, setRep] = useState<Ifta | null>(null);
  const [err, setErr] = useState("");
  const [add, setAdd] = useState<"miles" | "odo" | null>(null);

  const load = useCallback(async () => {
    setRep(null);
    const { data, error } = await sb.rpc("ifta_report", { p_org: org, p_quarter: q, p_truck: truck || null });
    if (error) return setErr("IFTA could not be worked out. " + err$(error));
    const raw = (data ?? {}) as Record<string, unknown>;
    const states = (Array.isArray(raw.states) ? raw.states : Array.isArray(raw.rows) ? raw.rows : []) as StateRow[];
    const rt = ((raw.totals && typeof raw.totals === "object") ? raw.totals : raw) as Record<string, unknown>;
    setErr("");
    setRep({
      quarter: String(raw.quarter ?? q),
      quarter_end: String(raw.quarter_end ?? raw.end ?? ""),
      mpg: raw.mpg == null ? null : Number(raw.mpg),
      states,
      warnings: Array.isArray(raw.warnings) ? (raw.warnings as string[]) : [],
      totals: {
        miles: Number(rt.miles ?? 0),
        taxable_miles: Number(rt.taxable_miles ?? 0),
        gallons: Number(rt.gallons ?? 0),
        tax_cents: rt.tax_cents == null ? null : Number(rt.tax_cents),
        tax_cents_known: Number(rt.tax_cents_known ?? states.reduce((sum, s) => sum + (s.tax_cents ?? 0), 0)),
      },
    });
  }, [org, q, truck]);
  useEffect(() => { load(); }, [load]);

  const exportIt = () => {
    if (!rep) return;
    const tn = truck ? nameOf(trucks, truck).replace(/\s+/g, "-").toLowerCase() : "fleet";
    downloadCSV(`ifta-${qName(q).replace(" ", "-").toLowerCase()}-${tn}.csv`, [
      ["Jurisdiction", "IFTA member", "Total miles", "Taxable miles", "Taxable gallons", "Tax-paid gallons", "Net taxable gallons", "Rate ($/gal)", "Surcharge ($/gal)", "Tax due"],
      ...rep.states.map((s) => [s.state, s.ifta_member ? "Yes" : "No", String(s.miles), String(s.taxable_miles), String(s.taxable_gallons), String(s.paid_gallons),
        String(s.net_gallons), s.rate_cents_per_gal == null ? "" : (s.rate_cents_per_gal / 100).toFixed(4), (s.surcharge_cents_per_gal / 100).toFixed(4),
        s.tax_cents == null ? "" : dollars(s.tax_cents)]),
      ["Total", "", String(rep.totals.miles), String(rep.totals.taxable_miles), "", String(rep.totals.gallons), "", "", "",
        rep.totals.tax_cents == null ? "" : dollars(rep.totals.tax_cents)],
      [],
      ["Fleet MPG", rep.mpg == null ? "" : String(rep.mpg)],
    ]);
  };
  const due = rep?.totals.tax_cents;

  return (
    <div className="page-stack">
      <div className="toolbar-card">
        <div className="toolbar-group">
          <div className="toolbar-field"><label htmlFor="if-q">Quarter</label>
            <select id="if-q" value={q} onChange={(e) => setQ(e.target.value)}>{qs.map((x) => <option key={x} value={x}>{qName(x)}</option>)}</select></div>
          <div className="toolbar-field"><label htmlFor="if-trk">Truck</label>
            <select id="if-trk" value={truck} onChange={(e) => setTruck(e.target.value)}><option value="">Whole fleet</option>{trucks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
        </div>
        <div className="toolbar-group">
          <button type="button" className="btn" onClick={() => setAdd(add === "miles" ? null : "miles")} disabled={!trucks.length}><IconPlus size={14} /> Add miles</button>
          <button type="button" className="btn" onClick={() => setAdd(add === "odo" ? null : "odo")} disabled={!trucks.length}><IconPlus size={14} /> Add odometer</button>
          <button type="button" className="btn" onClick={() => rep && downloadIftaText(rep)} disabled={!rep?.states.length}><IconDownload size={14} /> IFTA Text</button>
          <button type="button" className="btn btn-primary" onClick={exportIt} disabled={!rep?.states.length}><IconDownload size={14} /> Download IFTA CSV</button>
        </div>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      {add === "miles" && <MilesForm org={org} trucks={trucks} q={q} onDone={(m) => { setAdd(null); if (m) { say(m); load(); } }} />}
      {add === "odo" && <OdoForm org={org} trucks={trucks} q={q} onDone={(m) => { setAdd(null); if (m) { say(m); load(); } }} />}
      {rep === null ? <div className="skel" style={{ height: 220 }} /> : (
        <>
          <div className="kpis">
            <div className="kpi">
              <div className="kpi-l">Total miles</div>
              <div className="kpi-v tnum">{num(rep.totals.miles)}</div>
            </div>
            <div className="kpi">
              <div className="kpi-l">Total gallons</div>
              <div className="kpi-v tnum">{gal(rep.totals.gallons)}</div>
            </div>
            <div className="kpi">
              <div className="kpi-l">Fleet MPG</div>
              <div className="kpi-v tnum">{rep.mpg ?? "--"}</div>
            </div>
            <div className="kpi">
              <div className="kpi-l">{due != null && due < 0 ? "Est. credit" : "Est. net tax"}</div>
              <div className={`kpi-v tnum${due != null && due < 0 ? " ok" : due != null && due > 0 ? " bad" : ""}`}>
                {due == null ? (rep.states.length ? `${money(rep.totals.tax_cents_known, true)}+` : "--") : due < 0 ? `(${money(Math.abs(due), true)})` : money(due, true)}
              </div>
            </div>
          </div>

          {rep.warnings.length > 0 && (
            <div className="note warn" role="status">
              <div style={{ width: "100%" }}>
                <div className="card-h-title"><IconAlert size={15} /><strong>Check before you file ({rep.warnings.length})</strong></div>
                <ul className="small" style={{ margin: "var(--space-xs) 0 0", paddingInlineStart: "1.2em" }}>{rep.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
              </div>
            </div>
          )}

          <section className="card">
            <div className="card-h">
              <h2>{truck ? nameOf(trucks, truck) : "Whole fleet"} ({qName(q)})</h2>
              <span className="small muted">Jurisdiction breakdown</span>
            </div>
            {!rep.states.length ? (
              <div className="empty"><h2>Nothing for {qName(q)}</h2><p className="muted">State miles come from your loads. Fuel comes from fuel buys. Add either one to start.</p></div>
            ) : (
              <div className="scroll">
                <table className="tbl stack">
                  <thead><tr><th>Jurisdiction</th><th className="num">Miles</th><th className="num">Taxable gal</th><th className="num">Gal bought</th><th className="num">Net gal</th><th className="num">Rate</th><th className="num">Tax</th></tr></thead>
                  <tbody>
                    {rep.states.map((s) => (
                      <tr key={s.state}>
                        <td data-l="Jurisdiction"><strong>{s.state}</strong>{!s.ifta_member && <> <span className="tag">Not IFTA</span></>}</td>
                        <td data-l="Miles" className="num">{num(s.miles)}</td>
                        <td data-l="Taxable gal" className="num">{gal(s.taxable_gallons)}</td>
                        <td data-l="Gal bought" className="num">{gal(s.paid_gallons)}</td>
                        <td data-l="Net gal" className="num">{gal(s.net_gallons)}</td>
                        <td data-l="Rate" className="num">{s.rate_cents_per_gal == null ? (s.ifta_member ? <span className="muted">No rate</span> : "") : `$${(s.rate_cents_per_gal / 100).toFixed(4)}`}</td>
                        <td data-l="Tax" className="num">{s.tax_cents == null ? (s.ifta_member ? <span className="muted">--</span> : "") :
                          s.tax_cents < 0 ? <span style={{ color: "var(--money-in)", fontWeight: 600 }}>{money(-s.tax_cents, true)} credit</span> : money(s.tax_cents, true)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="small muted">Fleet MPG equals total miles divided by total gallons. Each state's tax equals taxable gallons minus tax-paid gallons multiplied by rate; a negative number is a credit.</p>
            <OdoList org={org} trucks={trucks} q={q} truck={truck} onChange={load} />
            <OdoReconcile org={org} quarter={q} truckId={truck} />
          </section>
        </>
      )}
    </div>
  );
}

function MilesForm({ org, trucks, q, onDone }: { org: string; trucks: Ref[]; q: string; onDone: (m?: string) => void }) {
  const t = today();
  const [f, setF] = useState({ truck: trucks[0]?.id ?? "", state: "", miles: "", on: qStart(t) === q ? t : q, loaded: false });
  const [err, setErr] = useState("");
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const st = f.state.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(st)) return setErr("State is 2 letters, like TX.");
    if (!(parseFloat(f.miles) > 0)) return setErr("Enter the miles.");
    const { error } = await sb.rpc("log_state_miles", { p_org: org, p_truck: f.truck, p_state: st, p_miles: parseFloat(f.miles), p_on: f.on, p_loaded: f.loaded, p_load: null });
    if (error) return setErr("Not saved. " + err$(error));
    onDone(`${f.miles} ${st} miles added.`);
  };
  return (
    <form className="card" onSubmit={save} aria-label="Add state miles">
      <h2>Add miles by hand</h2>
      <p className="small muted">For deadhead, a trip with no load, or a state the router missed.</p>
      <div className="form-grid">
        <div className="field"><label htmlFor="mf-trk">Truck</label><select id="mf-trk" value={f.truck} onChange={(e) => setF({ ...f, truck: e.target.value })}>{trucks.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
        <div className="field"><label htmlFor="mf-st">State</label><input id="mf-st" maxLength={2} value={f.state} onChange={(e) => setF({ ...f, state: e.target.value })} placeholder="OK" required style={{ textTransform: "uppercase" }} /></div>
        <div className="field"><label htmlFor="mf-mi">Miles</label><input id="mf-mi" inputMode="decimal" value={f.miles} onChange={(e) => setF({ ...f, miles: e.target.value })} required /></div>
        <div className="field"><label htmlFor="mf-on">Day driven</label><input id="mf-on" type="date" value={f.on} onChange={(e) => setF({ ...f, on: e.target.value })} required /></div>
      </div>
      <label className="small"><input type="checkbox" checked={f.loaded} onChange={(e) => setF({ ...f, loaded: e.target.checked })} /> Loaded miles (leave off for deadhead)</label>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      <div className="acts" style={{ marginBlockStart: "var(--space-sm)" }}><button className="btn btn-primary">Save</button><button type="button" className="btn" onClick={() => onDone()}>Cancel</button></div>
    </form>
  );
}

function OdoForm({ org, trucks, q, onDone }: { org: string; trucks: Ref[]; q: string; onDone: (m?: string) => void }) {
  const [f, setF] = useState({ truck: trucks[0]?.id ?? "", on: q, miles: "", note: "" });
  const [err, setErr] = useState("");
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const mi = parseInt(f.miles.replace(/\D/g, ""), 10);
    if (!(mi >= 0)) return setErr("Enter the odometer reading.");
    const { error } = await sb.from("odometer_readings").insert({ org_id: org, asset_id: f.truck, read_on: f.on, miles: mi, note: f.note.trim() || null });
    if (error) return setErr("Not saved. " + err$(error));
    onDone("Odometer reading saved.");
  };
  return (
    <form className="card" onSubmit={save} aria-label="Add odometer reading">
      <h2>Add an odometer reading</h2>
      <p className="small muted">One near the first and last day of the quarter lets Haulcheck catch missing miles.</p>
      <div className="form-grid">
        <div className="field"><label htmlFor="of-trk">Truck</label><select id="of-trk" value={f.truck} onChange={(e) => setF({ ...f, truck: e.target.value })}>{trucks.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
        <div className="field"><label htmlFor="of-on">Date</label><input id="of-on" type="date" value={f.on} onChange={(e) => setF({ ...f, on: e.target.value })} required /></div>
        <div className="field"><label htmlFor="of-mi">Odometer</label><input id="of-mi" inputMode="numeric" value={f.miles} onChange={(e) => setF({ ...f, miles: e.target.value })} required /></div>
        <div className="field"><label htmlFor="of-note">Note</label><input id="of-note" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></div>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      <div className="acts" style={{ marginBlockStart: "var(--space-sm)" }}><button className="btn btn-primary">Save</button><button type="button" className="btn" onClick={() => onDone()}>Cancel</button></div>
    </form>
  );
}

function OdoList({ org, trucks, q, truck, onChange }: { org: string; trucks: Ref[]; q: string; truck: string; onChange: () => void }) {
  const [rows, setRows] = useState<Odo[]>([]);
  const end = (() => { const y = +q.slice(0, 4), m = +q.slice(5, 7) + 3; return m > 12 ? `${y + 1}-01-01` : `${y}-${String(m).padStart(2, "0")}-01`; })();
  const load = useCallback(async () => {
    let x = sb.from("odometer_readings").select("id, asset_id, read_on, miles, note").eq("org_id", org).gte("read_on", addD(q, -7)).lte("read_on", addD(end, 7)).order("read_on");
    if (truck) x = x.eq("asset_id", truck);
    const { data } = await x;
    setRows((data ?? []) as Odo[]);
  }, [org, q, end, truck]);
  useEffect(() => { load(); }, [load]);
  const del = async (o: Odo) => {
    if (!window.confirm(`Delete the ${num(o.miles)} mi reading?`)) return;
    const { error } = await sb.from("odometer_readings").delete().eq("id", o.id);
    if (!error) { load(); onChange(); }
  };
  if (!rows.length) return null;
  return (
    <>
      <h2 style={{ marginBlockStart: "var(--space-lg)" }}>Odometer readings</h2>
      <div className="scroll"><table className="tbl stack">
        <thead><tr><th>Date</th><th>Truck</th><th className="num">Odometer</th><th>Note</th><th><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{rows.map((o) => (
          <tr key={o.id}>
            <td data-l="Date">{fmtShort(o.read_on)}</td><td data-l="Truck">{nameOf(trucks, o.asset_id)}</td>
            <td data-l="Odometer" className="num">{num(o.miles)}</td><td data-l="Note">{o.note}</td>
            <td className="acts"><button type="button" className="link small" onClick={() => del(o)}>Delete</button></td>
          </tr>))}</tbody>
      </table></div>
    </>
  );
}

function addD(d: string, n: number) {
  const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10);
}

/* ---------------- Per diem ---------------- */
function PerDiemTab({ org, drivers }: { org: string; drivers: Ref[] }) {
  const [drv, setDrv] = useState("");
  const [from, setFrom] = useState(today().slice(0, 4) + "-01-01");
  const [to, setTo] = useState(today());
  const [rep, setRep] = useState<PerDiem | null>(null);
  const [err, setErr] = useState("");
  const d = drv || drivers[0]?.id || "";
  useEffect(() => {
    if (!d) return;
    (async () => {
      setRep(null);
      const { data, error } = await sb.rpc("per_diem_summary", { p_org: org, p_driver: d, p_from: from, p_to: to });
      if (error) return setErr("Per diem could not be worked out. " + err$(error));
      setErr(""); setRep(data as PerDiem);
    })();
  }, [org, d, from, to]);
  const exportIt = () => rep && downloadCSV(`per-diem-${nameOf(drivers, d).replace(/\s+/g, "-").toLowerCase()}-${from}-to-${to}.csv`, [
    ["Trip start", "Trip end", "Days away", "Full days", "Partial days (75%)", "Amount"],
    ...rep.trips.map((t) => [t.start, t.end, String(t.days), String(t.full_days), String(t.partial_days), dollars(t.amount_cents)]),
    ["Total", "", String(rep.days_away), "", "", dollars(rep.amount_cents)],
    ["Deductible (80%)", "", "", "", "", dollars(rep.deductible_cents)],
  ]);

  if (!drivers.length) return <section className="card"><div className="empty"><h2>No drivers yet</h2><p className="muted">Add a driver under Drivers to work out per diem.</p></div></section>;
  return (
    <div className="page-stack">
      <div className="toolbar-card">
        <div className="toolbar-group">
          <div className="toolbar-field"><label htmlFor="pd-drv">Driver</label><select id="pd-drv" value={d} onChange={(e) => setDrv(e.target.value)}>{drivers.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
          <div className="toolbar-field"><label htmlFor="pd-from">From</label><input id="pd-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div className="toolbar-field"><label htmlFor="pd-to">To</label><input id="pd-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
        </div>
        <div className="toolbar-group">
          <button type="button" className="btn" onClick={exportIt} disabled={!rep?.trips.length}><IconDownload size={14} /> Download CSV</button>
        </div>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      {rep === null ? <div className="skel" style={{ height: 140 }} /> : (
        <>
          <div className="kpis">
            <div className="kpi"><div className="kpi-l">Days away</div><div className="kpi-v tnum">{rep.days_away}</div></div>
            <div className="kpi"><div className="kpi-l">Per diem</div><div className="kpi-v tnum">{money(rep.amount_cents, true)}</div></div>
            <div className="kpi"><div className="kpi-l">Tax deductible (80%)</div><div className="kpi-v tnum ok">{money(rep.deductible_cents, true)}</div></div>
            <div className="kpi"><div className="kpi-l">Daily rate</div><div className="kpi-v tnum">{money(rep.rate_cents, true)}</div></div>
          </div>
          <section className="card">
            {!rep.trips.length ? (
              <div className="empty"><p className="muted">No trips in these dates. Trips come from the loads this driver was on.</p></div>
            ) : (
              <div className="scroll"><table className="tbl stack">
                <thead><tr><th>Left</th><th>Back</th><th className="num">Days</th><th className="num">Amount</th></tr></thead>
                <tbody>{rep.trips.map((t) => (
                  <tr key={t.start}>
                    <td data-l="Left">{fmtShort(t.start)}</td><td data-l="Back">{fmtShort(t.end)}</td>
                    <td data-l="Days" className="num">{t.days}{t.days < 2 && <span className="muted small"> (same day, no per diem)</span>}</td>
                    <td data-l="Amount" className="num">{money(t.amount_cents, true)}</td>
                  </tr>))}</tbody>
              </table></div>
            )}
            <p className="small muted">Days away come from the first stop to the last stop of each load, joined into trips. The first and last day of a trip count at 75%. Trucking per diem is 80% deductible. Ask your tax preparer before you file.</p>
          </section>
        </>
      )}
    </div>
  );
}

/* ---------------- Settings ---------------- */
function SettingsTab({ org, say }: { org: string; say: (m: string) => void }) {
  const [f, setF] = useState<{ disc: string; rate: string } | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    (async () => {
      const { data, error } = await sb.from("organizations").select("settings").eq("id", org).single();
      if (error) return setErr("Settings could not be loaded. " + err$(error));
      const s = (data?.settings ?? {}) as { fuel?: { default_discount_cpg?: number | null }; per_diem?: { rate_cents?: number | null } };
      setF({ disc: s.fuel?.default_discount_cpg == null ? "" : String(s.fuel.default_discount_cpg), rate: dollars(s.per_diem?.rate_cents ?? 8000) });
    })();
  }, [org]);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!f) return;
    const { error } = await sb.rpc("set_fuel_settings", { p_org: org, p: {
      default_discount_cpg: f.disc.trim() === "" ? null : parseFloat(f.disc), per_diem_rate_cents: f.rate.trim() === "" ? null : cents(f.rate),
    } });
    if (error) return setErr("Not saved. " + err$(error));
    setErr(""); say("Fuel settings saved.");
  };
  if (!f) return <section className="card">{err ? <p className="note note-bad" role="alert">{err}</p> : <div className="skel" style={{ height: 120 }} />}</section>;
  return (
    <form className="card" onSubmit={save} aria-label="Fuel settings">
      <div className="form-grid">
        <div className="field"><label htmlFor="fs-disc">Usual fuel discount (cents a gallon)</label><input id="fs-disc" inputMode="decimal" value={f.disc} onChange={(e) => setF({ ...f, disc: e.target.value })} placeholder="e.g. 15" />
          <span className="small muted">Used when a fuel buy has no discount typed in.</span></div>
        <div className="field"><label htmlFor="fs-rate">Per diem per day</label><input id="fs-rate" inputMode="decimal" value={f.rate} onChange={(e) => setF({ ...f, rate: e.target.value })} />
          <span className="small muted">The IRS rate for transportation workers. $80.00 for most of the US in 2025 to 2026.</span></div>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      <div className="acts" style={{ marginBlockStart: "var(--space-sm)" }}><button className="btn btn-primary">Save</button></div>
    </form>
  );
}

type OdoRecRow = {
  truck_id: string;
  unit_number: string;
  odo_start: number | null;
  odo_end: number | null;
  odometer_miles: number | null;
  recorded_state_miles: number;
  variance_miles: number | null;
  needs_reconciliation: boolean;
};

function downloadIftaText(rep: { quarter?: string; mpg?: number | null; states?: { state: string; ifta_member: boolean; miles: number; taxable_miles: number; taxable_gallons: number; paid_gallons: number; net_gallons: number; rate_cents_per_gal: number | null; surcharge_cents_per_gal: number; tax_cents: number | null }[]; totals?: { miles: number; taxable_miles: number; gallons: number; tax_cents: number | null } }) {
  const header = ["State", "IFTA Member", "Total Miles", "Taxable Miles", "Taxable Gal", "Tax Paid Gal", "Net Taxable Gal", "Rate ($/gal)", "Surcharge ($/gal)", "Tax Due ($)"];
  const lines = [
    `IFTA QUARTERLY SUMMARY\tQUARTER ${rep.quarter ?? ""}\tFLEET MPG ${rep.mpg ?? "N/A"}`,
    header.join("\t"),
    ...(rep.states ?? []).map((s) => [
      s.state,
      s.ifta_member ? "Y" : "N",
      String(s.miles ?? 0),
      String(s.taxable_miles ?? 0),
      String(s.taxable_gallons ?? 0),
      String(s.paid_gallons ?? 0),
      String(s.net_gallons ?? 0),
      s.rate_cents_per_gal == null ? "" : (Number(s.rate_cents_per_gal) / 100).toFixed(4),
      (Number(s.surcharge_cents_per_gal ?? 0) / 100).toFixed(4),
      s.tax_cents == null ? "" : (s.tax_cents / 100).toFixed(2),
    ].join("\t")),
  ];
  if (rep.totals) {
    lines.push(["TOTAL", "", String(rep.totals.miles), String(rep.totals.taxable_miles), "", String(rep.totals.gallons), "", "", "", rep.totals.tax_cents == null ? "" : (rep.totals.tax_cents / 100).toFixed(2)].join("\t"));
  }
  downloadText(`ifta-filing-${rep.quarter || today()}.txt`, lines.join("\r\n") + "\r\n");
}

function OdoReconcile({ org, quarter, truckId }: { org: string; quarter: string; truckId: string }) {
  const [rows, setRows] = useState<OdoRecRow[] | null>(null);
  useEffect(() => {
    sb.rpc("odometer_reconciliation", { p_org: org, p_quarter: quarter }).then(({ data }) => {
      if (data) setRows(data as OdoRecRow[]);
    });
  }, [org, quarter]);
  const shown = (rows ?? []).filter((r) => !truckId || r.truck_id === truckId);
  if (!shown.length) return null;
  return (
    <section style={{ marginBlockStart: "var(--space-md)" }}>
      <h3>Odometer vs. state miles check</h3>
      <p className="muted small">Compares quarter start/end odometer readings against logged state miles to catch missing trips or deadhead before IFTA filing.</p>
      <div className="scroll">
        <table className="tbl stack">
          <thead><tr><th>Unit</th><th className="num">Start odo</th><th className="num">End odo</th><th className="num">Odo miles</th><th className="num">State miles</th><th className="num">Gap</th><th>Status</th></tr></thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.truck_id}>
                <td data-l="Unit">{r.unit_number}</td>
                <td data-l="Start odo" className="num">{r.odo_start == null ? "--" : num(r.odo_start)}</td>
                <td data-l="End odo" className="num">{r.odo_end == null ? "--" : num(r.odo_end)}</td>
                <td data-l="Odo miles" className="num">{r.odometer_miles == null ? "--" : num(r.odometer_miles)}</td>
                <td data-l="State miles" className="num">{num(r.recorded_state_miles)}</td>
                <td data-l="Gap" className="num">{r.variance_miles == null ? "--" : `${r.variance_miles > 0 ? "+" : ""}${num(r.variance_miles)} mi`}</td>
                <td data-l="Status">
                  <span className={`pill ${r.needs_reconciliation ? "warn" : "ok"}`}>
                    {r.needs_reconciliation ? <><IconAlert size={13} /> Needs check</> : <><IconCheckCircle size={13} /> Reconciled</>}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
