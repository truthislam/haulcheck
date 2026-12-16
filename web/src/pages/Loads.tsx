import { useCallback, useEffect, useMemo, useState } from "react";
import { sb } from "../supabase";
import { money, addDays, dow, fmtShort, today, weekStart } from "../lib/format";
import type { PermMap } from "../lib/permissions";
import { StatusPill } from "../components/Icons";
import AddressInput, { type PlaceSuggestion } from "../components/AddressInput";

type Stop = { seq: number; type: string; name: string | null; address: { city?: string; state?: string } | null; appt_start: string | null; appt_end: string | null };
type Row = {
  id: string; load_number: string; status: string; billing_status: string; customer_ref: string | null;
  dispatch_mode?: string; carrier_id?: string | null; carrier_rate_cents?: number; carrier_fsc_cents?: number; carrier_accessorial_cents?: number;
  linehaul_cents: number; fuel_surcharge_cents: number; loaded_miles: number | null;
  customers: { name: string } | null;
  carriers?: { name: string } | null;
  load_stops: Stop[];
  load_drivers: { role: string; drivers: { first_name: string; last_name: string } | null }[];
};
type TemplateRow = {
  id: string; name: string; customer_id: string | null; equipment_type: string | null;
  linehaul_cents: number; fuel_surcharge_cents: number; loaded_miles: number | null;
  driver_id: string | null; truck_id: string | null; repeat_rule: string; next_run_on: string | null;
  active: boolean; stops: { type: string; name?: string | null; address?: { line1?: string | null; city?: string | null; state?: string | null; zip?: string | null } | null; time?: string; day_offset?: number }[];
  customers: { name: string } | null; drivers: { first_name: string; last_name: string } | null;
};
type Opt = { id: string; name: string };

const ON_ROAD = ["assigned", "accepted", "en_route_pickup", "at_pickup", "in_transit", "at_delivery"];
const VIEWS: [string, string, (r: Row) => boolean][] = [
  ["need", "Needs dispatch", (r) => ["draft", "booked"].includes(r.status) && !r.load_drivers.length && !r.carrier_id],
  ["road", "On the road", (r) => ON_ROAD.includes(r.status)],
  ["bill", "To invoice", (r) => ["delivered", "completed"].includes(r.status) && ["not_ready", "ready"].includes(r.billing_status)],
  ["pay", "Awaiting pay", (r) => ["invoiced", "factored", "short_paid"].includes(r.billing_status)],
  ["all", "All", () => true],
];
export const STATUS: Record<string, string> = {
  draft: "Draft", booked: "Booked", assigned: "Assigned", accepted: "Accepted", en_route_pickup: "Heading to pickup",
  at_pickup: "At pickup", in_transit: "In transit", at_delivery: "At delivery", delivered: "Delivered",
  completed: "Completed", cancelled: "Cancelled", tonu: "TONU",
};
const REPEAT_RULES: [string, string][] = [
  ["none", "One-off"], ["daily", "Daily"], ["weekdays", "Weekdays (Mon–Fri)"], ["weekly", "Weekly"], ["biweekly", "Every 2 weeks"], ["monthly", "Monthly"],
];
const place = (s?: Stop) => s ? (s.address?.city ? `${s.address.city}${s.address.state ? ", " + s.address.state : ""}` : s.name ?? "—") : "—";
const when = (s?: Stop) => {
  const t = s?.appt_start ?? s?.appt_end;
  return t ? new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "—";
};
const localDay = (t: string) => new Date(t).toLocaleDateString("en-CA");

/* Every load, sorted into the four piles a dispatcher works from, Cards view, Calendar & Recurring Templates. */
export default function Loads({ org, perms, say }: { org: string; perms?: PermMap; say?: (m: string) => void }) {
  const canMoney = perms?.view_money ?? true;
  const canBill = perms?.manage_billing ?? canMoney;
  const canEdit = perms?.edit_loads ?? true;
  const visibleViews = useMemo(
    () => VIEWS.filter(([k]) => (k !== "bill" && k !== "pay") || canMoney || canBill),
    [canMoney, canBill],
  );
  const [rows, setRows] = useState<Row[] | null>(null);
  const [tpls, setTpls] = useState<TemplateRow[]>([]);
  const [customers, setCustomers] = useState<Opt[]>([]);
  const [drivers, setDrivers] = useState<Opt[]>([]);
  const [trucks, setTrucks] = useState<Opt[]>([]);
  const [err, setErr] = useState("");
  const [view, setView] = useState("need");
  const [mode, setMode] = useState<"list" | "cards" | "cal" | "tpl">("list");
  const [week, setWeek] = useState(() => weekStart(today()));
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [tf, setTf] = useState({
    name: "", customer_id: "", equipment_type: "dry_van", linehaul: "", fsc: "", miles: "",
    driver_id: "", truck_id: "", repeat_rule: "weekly", next_run_on: today(),
    pu_name: "", pu_line1: "", pu_city: "", pu_state: "", pu_zip: "", pu_time: "08:00",
    del_name: "", del_line1: "", del_city: "", del_state: "", del_zip: "", del_time: "14:00",
  });
  const [genTpl, setGenTpl] = useState<TemplateRow | null>(null);
  const [genStart, setGenStart] = useState(today());
  const [genCount, setGenCount] = useState("4");

  const loadAll = useCallback(async () => {
    const loadCols = canMoney
      ? "id, load_number, status, billing_status, customer_ref, dispatch_mode, carrier_id, carrier_rate_cents, carrier_fsc_cents, carrier_accessorial_cents, linehaul_cents, fuel_surcharge_cents, loaded_miles, customers(name), carriers(name), load_stops(seq, type, name, address, appt_start, appt_end), load_drivers(role, drivers(first_name, last_name))"
      : "id, load_number, status, billing_status, customer_ref, dispatch_mode, carrier_id, loaded_miles, customers(name), carriers(name), load_stops(seq, type, name, address, appt_start, appt_end), load_drivers(role, drivers(first_name, last_name))";
    const [l, t, c, d, a] = await Promise.all([
      sb.from("loads")
        .select(loadCols)
        .eq("org_id", org).order("created_at", { ascending: false }).limit(500),
      sb.from("load_templates")
        .select("id, name, customer_id, equipment_type, linehaul_cents, fuel_surcharge_cents, loaded_miles, driver_id, truck_id, repeat_rule, next_run_on, active, stops, customers(name), drivers(first_name, last_name)")
        .eq("org_id", org).order("name"),
      sb.from("customers").select("id, name").eq("org_id", org).is("archived_at", null).order("name"),
      sb.from("drivers").select("id, first_name, last_name").eq("org_id", org).is("archived_at", null).eq("dispatch_blocked", false).order("first_name"),
      sb.from("assets").select("id, unit_number").eq("org_id", org).eq("kind", "truck").is("archived_at", null).neq("status", "out_of_service").order("unit_number"),
    ]);
    if (l.error) return setErr("Loads could not be loaded. " + l.error.message);
    setErr("");
    setRows((l.data as unknown as Row[]).map((r) => ({ ...r, load_stops: [...r.load_stops].sort((a, b) => a.seq - b.seq) })));
    if (!t.error && t.data) setTpls(t.data as unknown as TemplateRow[]);
    if (!c.error && c.data) setCustomers(c.data as Opt[]);
    if (!d.error && d.data) setDrivers((d.data as { id: string; first_name: string; last_name: string }[]).map((x) => ({ id: x.id, name: `${x.first_name} ${x.last_name}` })));
    if (!a.error && a.data) setTrucks((a.data as { id: string; unit_number: string }[]).map((x) => ({ id: x.id, name: x.unit_number })));
  }, [org, canMoney]);

  useEffect(() => { loadAll(); }, [loadAll]);

  const counts = useMemo(() => Object.fromEntries(visibleViews.map(([k, , f]) => [k, rows?.filter(f).length ?? 0])), [rows, visibleViews]);
  const shown = useMemo(() => {
    if (!rows) return null;
    const f = (visibleViews.find((v) => v[0] === view) ?? visibleViews[0])[2];
    const t = q.trim().toLowerCase();
    return rows.filter(f).filter((r) => !t || [r.load_number, r.customer_ref, r.customers?.name, r.carriers?.name, ...r.load_stops.map((s) => `${s.name ?? ""} ${s.address?.city ?? ""}`),
      ...r.load_drivers.map((d) => `${d.drivers?.first_name} ${d.drivers?.last_name}`)].join(" ").toLowerCase().includes(t));
  }, [rows, view, q, visibleViews]);

  const calDays = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(week, i)), [week]);
  const calMap = useMemo(() => {
    const out: Record<string, Row[]> = Object.fromEntries(calDays.map((d) => [d, []]));
    for (const r of (rows ?? []).filter((x) => x.status !== "cancelled")) {
      const pu = r.load_stops.find((s) => s.type === "pickup");
      const day = pu?.appt_start ? localDay(pu.appt_start) : pu?.appt_end ? localDay(pu.appt_end) : null;
      if (day && out[day]) out[day].push(r);
    }
    return out;
  }, [rows, calDays]);

  async function saveTemplate(e: React.FormEvent) {
    e.preventDefault();
    if (!tf.name.trim() || !tf.pu_city.trim() || !tf.del_city.trim()) return setErr("Template name, pickup city, and delivery city are required.");
    setBusy(true); setErr("");
    try {
      const { error } = await sb.from("load_templates").insert({
        org_id: org,
        name: tf.name.trim(),
        customer_id: tf.customer_id || null,
        equipment_type: tf.equipment_type || "dry_van",
        linehaul_cents: Math.round((parseFloat(tf.linehaul || "0") || 0) * 100),
        fuel_surcharge_cents: Math.round((parseFloat(tf.fsc || "0") || 0) * 100),
        loaded_miles: tf.miles ? Number(tf.miles) : null,
        driver_id: tf.driver_id || null,
        truck_id: tf.truck_id || null,
        repeat_rule: tf.repeat_rule,
        next_run_on: tf.next_run_on || today(),
        active: true,
        stops: [
          { type: "pickup", name: tf.pu_name || tf.pu_city, address: { line1: tf.pu_line1 || null, city: tf.pu_city, state: tf.pu_state.toUpperCase() || null, zip: tf.pu_zip || null }, time: tf.pu_time || "08:00", day_offset: 0 },
          { type: "delivery", name: tf.del_name || tf.del_city, address: { line1: tf.del_line1 || null, city: tf.del_city, state: tf.del_state.toUpperCase() || null, zip: tf.del_zip || null }, time: tf.del_time || "14:00", day_offset: 0 },
        ],
      });
      if (error) throw error;
      say?.("Template saved.");
      setNewOpen(false);
      setTf({
        name: "", customer_id: "", equipment_type: "dry_van", linehaul: "", fsc: "", miles: "",
        driver_id: "", truck_id: "", repeat_rule: "weekly", next_run_on: today(),
        pu_name: "", pu_line1: "", pu_city: "", pu_state: "", pu_zip: "", pu_time: "08:00",
        del_name: "", del_line1: "", del_city: "", del_state: "", del_zip: "", del_time: "14:00",
      });
      await loadAll();
    } catch (ex) {
      setErr("Could not save template. " + (ex as Error).message);
    } finally { setBusy(false); }
  }

  async function generateFromTemplate(tplId: string, start: string, count: number) {
    setBusy(true); setErr("");
    try {
      const { data, error } = await sb.rpc("instantiate_load_template", { p_template: tplId, p_start_date: start || today(), p_count: Math.min(30, Math.max(1, count)) });
      if (error) throw error;
      const n = Array.isArray(data) ? data.length : 1;
      say?.(`Created ${n} load${n === 1 ? "" : "s"} from template.`);
      setGenTpl(null);
      setMode("list");
      setView("all");
      await loadAll();
    } catch (ex) {
      setErr("Could not generate loads. " + (ex as Error).message);
    } finally { setBusy(false); }
  }

  async function toggleTemplate(t: TemplateRow) {
    const { error } = await sb.from("load_templates").update({ active: !t.active }).eq("id", t.id);
    if (error) return setErr(error.message);
    await loadAll();
  }

  async function deleteTemplate(t: TemplateRow) {
    const { error } = await sb.from("load_templates").delete().eq("id", t.id);
    if (error) return setErr(error.message);
    say?.("Template removed.");
    await loadAll();
  }

  const pickStop = (side: "pu" | "del", p: PlaceSuggestion) => setTf((prev) => ({
    ...prev,
    [`${side}_name`]: p.name || prev[`${side}_name`],
    [`${side}_line1`]: p.address.line1 || "",
    [`${side}_city`]: p.address.city || "",
    [`${side}_state`]: p.address.state || "",
    [`${side}_zip`]: p.address.zip || "",
  }));

  return (
    <>
      <div className="head">
        <div><h1>Loads</h1><p className="muted">Book freight, assign drivers or partner carriers, track paperwork, and manage schedules.</p></div>
        <div className="acts">
          <div className="filters" role="group" aria-label="View mode" style={{ margin: 0 }}>
            <button type="button" className="chip" aria-current={mode === "list" ? "true" : undefined} onClick={() => setMode("list")}>List</button>
            <button type="button" className="chip" aria-current={mode === "cards" ? "true" : undefined} onClick={() => setMode("cards")}>Cards</button>
            <button type="button" className="chip" aria-current={mode === "cal" ? "true" : undefined} onClick={() => setMode("cal")}>Calendar</button>
            <button type="button" className="chip" aria-current={mode === "tpl" ? "true" : undefined} onClick={() => setMode("tpl")}>Templates{tpls.length ? ` · ${tpls.length}` : ""}</button>
          </div>
          <a className="btn" href="#/loadboard">Load Board</a>
          {canEdit && <a className="btn btn-primary" href="#/load">New load</a>}
        </div>
      </div>

      {(mode === "list" || mode === "cards") && (
        <div className="filters" role="group" aria-label="Which loads">
          {visibleViews.map(([k, name]) => (
            <button key={k} type="button" className="chip" aria-current={view === k ? "true" : undefined} onClick={() => setView(k)}>
              {name}{k !== "all" && counts[k] ? ` · ${counts[k]}` : ""}
            </button>
          ))}
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search load, customer, city, driver" aria-label="Search loads" style={{ marginLeft: "auto", minHeight: 40, padding: "0 12px", borderRadius: 999, border: "1px solid var(--color-rule)", minWidth: 220 }} />
        </div>
      )}

      {err && <p className="note note-bad">{err}</p>}
      {!shown && !err && <div className="skel" aria-label="Loading"><i /><i /><i /><i /></div>}

      {(mode === "list" || mode === "cards") && shown && !shown.length && (
        <div className="empty">
          <h2>{rows?.length ? "Nothing in this pile" : "No loads yet"}</h2>
          <p className="muted">{rows?.length ? "Try another tab or clear the search." : "Type one in, or drop a rate confirmation in Add files and it fills itself in."}</p>
          {!rows?.length && canEdit && <a className="btn btn-primary" href="#/load">New load</a>}
        </div>
      )}
      {mode === "cards" && shown && shown.length > 0 && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))", gap: "var(--space-sm)" }}>
          {shown.map((r) => {
            const pu = r.load_stops.find((s) => s.type === "pickup");
            const del = [...r.load_stops].reverse().find((s) => s.type === "delivery");
            const total = (r.linehaul_cents ?? 0) + (r.fuel_surcharge_cents ?? 0);
            const carPay = r.dispatch_mode === "brokered" ? (r.carrier_rate_cents ?? 0) + (r.carrier_fsc_cents ?? 0) + (r.carrier_accessorial_cents ?? 0) : 0;
            const drv = r.load_drivers.map((d) => d.drivers ? `${d.drivers.first_name} ${d.drivers.last_name[0] ?? ""}.` : "").filter(Boolean).join(", ");
            const stTone = ["delivered", "completed"].includes(r.status) ? "ok" : ["in_transit", "en_route_pickup", "at_pickup", "at_delivery", "accepted"].includes(r.status) ? "info" : "warn";
            return (
              <a key={r.id} href={`#/load?id=${r.id}`} className="card" style={{ textDecoration: "none", color: "inherit", display: "grid", gap: 8 }}>
                <div className="row-between">
                  <strong>{r.load_number}</strong>
                  <StatusPill tone={stTone} label={STATUS[r.status] ?? r.status} />
                </div>
                <div className="small muted">{r.customers?.name ?? "—"}{r.customer_ref ? ` · Ref ${r.customer_ref}` : ""}</div>
                <div style={{ fontWeight: 600 }}>{place(pu)} → {place(del)}</div>
                <div className="small muted">Pickup {when(pu)}{r.loaded_miles ? ` · ${r.loaded_miles} mi` : ""}</div>
                <div className="row-between" style={{ borderTop: "1px solid var(--color-rule)", paddingTop: 8 }}>
                  <span className="small">
                    {r.carrier_id ? <>Brokered: <b>{r.carriers?.name ?? "Carrier"}</b></> : drv || "Unassigned"}
                  </span>
                  {canMoney && (
                    <span className="num">
                      <strong>{money(total)}</strong>
                      {r.dispatch_mode === "brokered" && r.carrier_id && (
                        <span className="muted small"> (+{money(total - carPay)})</span>
                      )}
                    </span>
                  )}
                </div>
              </a>
            );
          })}
        </div>
      )}
      {mode === "list" && shown && shown.length > 0 && (
        <div className="scroll">
          <table className="tbl">
            <thead>
              <tr>
                <th>Load</th><th>Customer</th><th>Route</th><th>Pickup</th><th>Driver / Carrier</th><th>Status</th>
                {canMoney && <th className="num">Rate</th>}
                {canMoney && <th className="num">$/mi</th>}
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const pu = r.load_stops.find((s) => s.type === "pickup");
                const del = [...r.load_stops].reverse().find((s) => s.type === "delivery");
                const total = (r.linehaul_cents ?? 0) + (r.fuel_surcharge_cents ?? 0);
                const carPay = r.dispatch_mode === "brokered" ? (r.carrier_rate_cents ?? 0) + (r.carrier_fsc_cents ?? 0) + (r.carrier_accessorial_cents ?? 0) : 0;
                const drv = r.load_drivers.map((d) => d.drivers ? `${d.drivers.first_name} ${d.drivers.last_name[0] ?? ""}.` : "").filter(Boolean).join(", ");
                return (
                  <tr key={r.id} className="row" style={{ cursor: "pointer" }} onClick={() => { location.hash = "#/load?id=" + r.id; }}>
                    <td><a href={"#/load?id=" + r.id}>{r.load_number}</a>{r.customer_ref && <div className="muted small">{r.customer_ref}</div>}</td>
                    <td>{r.customers?.name ?? "—"}</td>
                    <td>{place(pu)} → {place(del)}{r.load_stops.length > 2 && <span className="muted small"> · {r.load_stops.length} stops</span>}</td>
                    <td>{when(pu)}</td>
                    <td>
                      {r.carrier_id ? (
                        <><span className="tag">Brokered</span> {r.carriers?.name ?? "Carrier"}</>
                      ) : drv || <span className="tag">Unassigned</span>}
                    </td>
                    <td>{STATUS[r.status] ?? r.status}</td>
                    {canMoney && (
                      <td className="num">
                        {money(total)}
                        {r.dispatch_mode === "brokered" && r.carrier_id && (
                          <div className="muted small">+{money(total - carPay)} margin</div>
                        )}
                      </td>
                    )}
                    {canMoney && <td className="num">{r.loaded_miles ? money(Math.round(total / Number(r.loaded_miles)), true) : "—"}</td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {mode === "cal" && rows && (
        <section style={{ display: "grid", gap: "var(--space-md)" }}>
          <div className="acts">
            <button type="button" className="btn" onClick={() => setWeek(addDays(week, -7))} aria-label="Previous week">←</button>
            <button type="button" className="chip" aria-current={week === weekStart(today()) ? "true" : undefined} onClick={() => setWeek(weekStart(today()))}>This week</button>
            <button type="button" className="btn" onClick={() => setWeek(addDays(week, 7))} aria-label="Next week">→</button>
            <span className="muted small">Pickup dates · {fmtShort(calDays[0])} – {fmtShort(calDays[6])}</span>
          </div>
          <div className="cal-grid">
            {calDays.map((day) => (
              <div key={day} className="cal-col" style={day === today() ? { borderColor: "var(--navy-700)" } : undefined}>
                <div className="small"><b>{dow(day)}</b> <span className="muted">{fmtShort(day)}</span></div>
                {!calMap[day].length && <span className="muted small">No pickups</span>}
                {calMap[day].map((r) => {
                  const pu = r.load_stops.find((s) => s.type === "pickup");
                  const del = [...r.load_stops].reverse().find((s) => s.type === "delivery");
                  const drv = r.load_drivers.map((d) => d.drivers?.first_name).filter(Boolean).join(", ");
                  return (
                    <a key={r.id} href={`#/load?id=${r.id}`} className="cal-card">
                      <b>{r.load_number}{canMoney ? ` · ${money((r.linehaul_cents ?? 0) + (r.fuel_surcharge_cents ?? 0))}` : ""}</b>
                      <span>{place(pu)} → {place(del)}</span>
                      <span className="muted">{drv || "Needs driver"} · {STATUS[r.status] ?? r.status}</span>
                    </a>
                  );
                })}
              </div>
            ))}
          </div>
        </section>
      )}

      {mode === "tpl" && (
        <section style={{ display: "grid", gap: "var(--space-md)" }}>
          <div className="acts" style={{ justifyContent: "space-between" }}>
            <p className="muted small" style={{ margin: 0 }}>Dedicated lanes and repeat runs. Generate next week’s loads in one click.</p>
            <button type="button" className="btn btn-primary" onClick={() => setNewOpen((v) => !v)}>{newOpen ? "Close form" : "+ New template"}</button>
          </div>

          {newOpen && (
            <form className="card" onSubmit={saveTemplate}>
              <h2>New load template</h2>
              <div className="form-grid">
                <div className="field"><label>Template name</label><input required value={tf.name} onChange={(e) => setTf({ ...tf, name: e.target.value })} placeholder="Chicago → Columbus Dedicated" /></div>
                <div className="field"><label>Customer</label>
                  <select value={tf.customer_id} onChange={(e) => setTf({ ...tf, customer_id: e.target.value })}>
                    <option value="">Pick customer</option>
                    {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                <div className="field"><label>Repeat schedule</label>
                  <select value={tf.repeat_rule} onChange={(e) => setTf({ ...tf, repeat_rule: e.target.value })}>
                    {REPEAT_RULES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                  </select>
                </div>
                <div className="field"><label>Next run date</label><input type="date" value={tf.next_run_on} onChange={(e) => setTf({ ...tf, next_run_on: e.target.value })} /></div>
                {canMoney && <div className="field"><label>Linehaul $</label><input inputMode="decimal" value={tf.linehaul} onChange={(e) => setTf({ ...tf, linehaul: e.target.value })} placeholder="1850" /></div>}
                {canMoney && <div className="field"><label>FSC $</label><input inputMode="decimal" value={tf.fsc} onChange={(e) => setTf({ ...tf, fsc: e.target.value })} placeholder="150" /></div>}
                <div className="field"><label>Loaded miles</label><input inputMode="numeric" value={tf.miles} onChange={(e) => setTf({ ...tf, miles: e.target.value })} /></div>
                <div className="field"><label>Default driver</label>
                  <select value={tf.driver_id} onChange={(e) => setTf({ ...tf, driver_id: e.target.value })}>
                    <option value="">Leave unassigned</option>
                    {drivers.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                  </select>
                </div>
                <div className="field"><label>Default truck</label>
                  <select value={tf.truck_id} onChange={(e) => setTf({ ...tf, truck_id: e.target.value })}>
                    <option value="">None</option>
                    {trucks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                </div>
              </div>
              <div className="detail-grid">
                <div style={{ display: "grid", gap: 8 }}>
                  <b>Pickup</b>
                  <AddressInput org={org} value={tf.pu_name} placeholder="Search facility or city…" onTextChange={(v) => setTf({ ...tf, pu_name: v })} onSelect={(p) => pickStop("pu", p)} />
                  <div className="form-grid">
                    <div className="field"><label>City</label><input required value={tf.pu_city} onChange={(e) => setTf({ ...tf, pu_city: e.target.value })} /></div>
                    <div className="field"><label>State</label><input maxLength={2} value={tf.pu_state} onChange={(e) => setTf({ ...tf, pu_state: e.target.value })} /></div>
                    <div className="field"><label>Time</label><input type="time" value={tf.pu_time} onChange={(e) => setTf({ ...tf, pu_time: e.target.value })} /></div>
                  </div>
                </div>
                <div style={{ display: "grid", gap: 8 }}>
                  <b>Delivery</b>
                  <AddressInput org={org} value={tf.del_name} placeholder="Search facility or city…" onTextChange={(v) => setTf({ ...tf, del_name: v })} onSelect={(p) => pickStop("del", p)} />
                  <div className="form-grid">
                    <div className="field"><label>City</label><input required value={tf.del_city} onChange={(e) => setTf({ ...tf, del_city: e.target.value })} /></div>
                    <div className="field"><label>State</label><input maxLength={2} value={tf.del_state} onChange={(e) => setTf({ ...tf, del_state: e.target.value })} /></div>
                    <div className="field"><label>Time</label><input type="time" value={tf.del_time} onChange={(e) => setTf({ ...tf, del_time: e.target.value })} /></div>
                  </div>
                </div>
              </div>
              <div className="acts"><button type="submit" className="btn btn-primary" disabled={busy}>Save template</button></div>
            </form>
          )}

          {genTpl && (
            <div className="note note-warn" role="dialog" aria-label="Generate loads from template">
              <b>Generate loads from {genTpl.name}</b>
              <div className="form-grid" style={{ marginTop: 8 }}>
                <div className="field"><label>First pickup date</label><input type="date" value={genStart} onChange={(e) => setGenStart(e.target.value)} /></div>
                <div className="field"><label>How many loads (1–30)</label><input type="number" min={1} max={30} value={genCount} onChange={(e) => setGenCount(e.target.value)} /></div>
              </div>
              <div className="acts" style={{ marginTop: 8 }}>
                <button type="button" className="btn btn-primary" disabled={busy} onClick={() => generateFromTemplate(genTpl.id, genStart, Number(genCount) || 1)}>Create {genCount} load(s)</button>
                <button type="button" className="btn" onClick={() => setGenTpl(null)}>Cancel</button>
              </div>
            </div>
          )}

          {!tpls.length ? (
            <div className="empty"><h2>No load templates yet</h2><p className="muted">Save recurring customer lanes to stamp out daily or weekly loads in seconds.</p></div>
          ) : (
            <div className="scroll">
              <table className="tbl">
                <thead><tr><th>Template</th><th>Lane</th><th>Schedule</th><th>Next run</th>{canMoney && <th className="num">Rate</th>}<th>Status</th><th></th></tr></thead>
                <tbody>
                  {tpls.map((t) => {
                    const pu = t.stops?.[0], del = t.stops?.[t.stops.length - 1];
                    return (
                      <tr key={t.id}>
                        <td><b>{t.name}</b><div className="muted small">{t.customers?.name ?? "—"}</div></td>
                        <td>{pu?.address?.city ?? pu?.name ?? "—"} → {del?.address?.city ?? del?.name ?? "—"}</td>
                        <td>{REPEAT_RULES.find((x) => x[0] === t.repeat_rule)?.[1] ?? t.repeat_rule}{t.drivers ? ` · ${t.drivers.first_name}` : ""}</td>
                        <td>{t.next_run_on ?? "—"}</td>
                        {canMoney && <td className="num">{money(t.linehaul_cents + t.fuel_surcharge_cents)}</td>}
                        <td><span className={`pill ${t.active ? "ok" : ""}`}>{t.active ? "Active" : "Paused"}</span></td>
                        <td className="acts">
                          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => generateFromTemplate(t.id, t.next_run_on || today(), 1)}>Generate 1</button>
                          <button type="button" className="btn" disabled={busy} onClick={() => { setGenTpl(t); setGenStart(t.next_run_on || today()); setGenCount("4"); }}>Batch…</button>
                          <button type="button" className="link" onClick={() => toggleTemplate(t)}>{t.active ? "Pause" : "Resume"}</button>
                          <button type="button" className="link" onClick={() => deleteTemplate(t)}>Delete</button>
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
    </>
  );
}
