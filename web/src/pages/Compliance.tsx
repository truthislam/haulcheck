import { useCallback, useEffect, useState } from "react";
import { sb } from "../supabase";
import { money, today, fmtShort, num } from "../lib/format";
import { downloadCSV } from "../lib/csv";
import { ScanDocButton } from "./Import";

type Ref = { id: string; name: string };
type Unit = Ref & { kind: string };
type Due = { subject_kind: string; subject_id: string | null; subject_label: string; item: string; due_on: string | null; days_left: number | null; status: string; item_id: string | null };
type Maint = {
  schedule_id: string; asset_id: string; unit: string; asset_kind: string; name: string; every_miles: number | null; every_days: number | null;
  last_done_on: string | null; last_done_miles: number | null; current_miles: number | null; next_due_on: string | null; next_due_miles: number | null;
  days_left: number | null; miles_left: number | null; status: string; open_work_order: string | null;
};
type Sched = { id: string; asset_id: string; name: string; every_miles: number | null; every_days: number | null; last_done_on: string | null; last_done_miles: number | null; remind_miles: number; remind_days: number; active: boolean };
type WO = {
  id: string; number: string; asset_id: string; status: string; opened_on: string; closed_on: string | null; odometer_miles: number | null; vendor: string | null;
  description: string | null; labor_cents: number; parts_cents: number; other_cents: number; total_cents: number; schedule_ids: string[]; expense_id: string | null;
};

const cents = (s: string) => Math.round(parseFloat(s.replace(/[$,\s]/g, "") || "0") * 100);
const dollars = (c: number | null | undefined) => (c == null ? "" : (c / 100).toFixed(2));
const intOrNull = (s: string) => (s.trim() === "" ? null : parseInt(s.replace(/[,\s]/g, ""), 10));
const nameOf = (list: Ref[], id: string | null) => (id ? list.find((r) => r.id === id)?.name ?? "" : "");

/* Status is always icon + word + color, never color alone. */
const STATUS: Record<string, [string, string, string]> = {
  overdue: ["!", "Overdue", "var(--money-out)"],
  missing: ["?", "Missing date", "var(--money-out)"],
  due_soon: ["◷", "Due soon", "var(--warn-ink)"],
  no_history: ["?", "No record yet", "var(--warn-ink)"],
  ok: ["✓", "OK", "var(--money-in)"],
};
function Status({ s, extra }: { s: string; extra?: string }) {
  const [icon, word, color] = STATUS[s] ?? ["•", s, "inherit"];
  return <span style={{ color, fontWeight: 600, whiteSpace: "nowrap" }}><span aria-hidden="true">{icon}</span> {word}{extra ? <span className="small" style={{ fontWeight: 400 }}>{", " + extra}</span> : null}</span>;
}
const daysWord = (d: number | null) => (d == null ? "" : d < 0 ? `${-d} ${d === -1 ? "day" : "days"} ago` : d === 0 ? "today" : `in ${d} ${d === 1 ? "day" : "days"}`);

function useUnits(org: string) {
  const [units, setUnits] = useState<Unit[]>([]);
  const [drivers, setDrivers] = useState<Ref[]>([]);
  useEffect(() => {
    (async () => {
      const [a, d] = await Promise.all([
        sb.from("assets").select("id, unit_number, kind").eq("org_id", org).is("archived_at", null).order("kind").order("unit_number"),
        sb.from("drivers").select("id, first_name, last_name").eq("org_id", org).is("archived_at", null).order("first_name"),
      ]);
      setUnits((a.data ?? []).map((t) => ({ id: t.id, kind: t.kind, name: (t.kind === "truck" ? "Truck " : "Trailer ") + t.unit_number })));
      setDrivers((d.data ?? []).map((x) => ({ id: x.id, name: [x.first_name, x.last_name].filter(Boolean).join(" ") || "Unnamed" })));
    })();
  }, [org]);
  return { units, drivers };
}

const TABS = [["compliance", "Expirations"], ["maintenance", "Maintenance"], ["work", "Work orders"]] as const;

/* What expires (CDL, medical, plates, insurance...) and what service is coming due. */
export default function Compliance({ org, tab, canEdit, say }: { org: string; tab: string | null; canEdit: boolean; say: (m: string) => void }) {
  const t = TABS.some(([k]) => k === tab) ? tab! : "compliance";
  const { units, drivers } = useUnits(org);
  return (
    <>
      <div className="head">
        <div><h1>Compliance</h1><p className="muted">Papers that expire and service that comes due, before DOT or a breakdown tells you.</p></div>
      </div>
      <nav className="acts" aria-label="Compliance views">
        {TABS.map(([k, n]) => <a key={k} className="chip" href={"#/compliance?tab=" + k} aria-current={t === k ? "true" : undefined}>{n}</a>)}
      </nav>
      {t === "maintenance" ? <Maintenance org={org} units={units} canEdit={canEdit} say={say} />
        : t === "work" ? <WorkOrders org={org} units={units} canEdit={canEdit} say={say} />
        : <Expirations org={org} units={units} drivers={drivers} canEdit={canEdit} say={say} />}
    </>
  );
}

/* ---------------- Expirations ---------------- */
function Expirations({ org, units, drivers, canEdit, say }: { org: string; units: Unit[]; drivers: Ref[]; canEdit: boolean; say: (m: string) => void }) {
  const [days, setDays] = useState(30);
  const [all, setAll] = useState(false);
  const [rows, setRows] = useState<Due[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    const { data, error } = await sb.rpc("compliance_due", { p_org: org, p_days: days, p_today: today() });
    if (error) return setErr("Expirations could not be loaded. " + error.message);
    setErr(""); setRows(data as Due[]);
  }, [org, days]);
  useEffect(() => { load(); }, [load]);

  const del = async (r: Due) => {
    if (!r.item_id || !window.confirm(`Delete "${r.item}" for ${r.subject_label}?`)) return;
    const { error } = await sb.rpc("delete_compliance_item", { p_id: r.item_id });
    if (error) return setErr("Not deleted. " + error.message);
    say("Item deleted."); load();
  };
  const shown = (rows ?? []).filter((r) => all || r.status !== "ok");
  const counts = (rows ?? []).reduce<Record<string, number>>((m, r) => ((m[r.status] = (m[r.status] ?? 0) + 1), m), {});
  const exportIt = () => downloadCSV(`expirations-${today()}.csv`, [
    ["Who / what", "Item", "Due", "Days left", "Status"],
    ...shown.map((r) => [r.subject_label, r.item, r.due_on ?? "", r.days_left ?? "", STATUS[r.status]?.[1] ?? r.status]),
  ]);

  return (
    <section className="card">
      <div className="form-grid">
        <div className="field"><label htmlFor="cd-days">Warn me</label>
          <select id="cd-days" value={days} onChange={(e) => setDays(+e.target.value)}>{[14, 30, 60, 90].map((d) => <option key={d} value={d}>{d} days ahead</option>)}</select></div>
        <div className="acts">
          <label className="small"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show items that are fine too</label>
          {canEdit && <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>Add an item</button>}
          {canEdit && <ScanDocButton org={org} kind="compliance_doc" title="Scan CDL, Medical Card, COI or Registration" blurb="Drop a photo or PDF of a CDL, DOT medical card, cab card, or insurance certificate. AI reads the expiration date and links the driver or truck." label="Scan compliance doc" say={say} />}
          <button type="button" className="btn" onClick={exportIt} disabled={!shown.length}>Download CSV</button>
        </div>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      {adding && <ItemForm org={org} units={units} drivers={drivers} onDone={(m) => { setAdding(false); if (m) { say(m); load(); } }} />}
      {rows === null ? <div className="skel" style={{ height: 160 }} /> : (
        <>
          <p className="small">
            {(["overdue", "missing", "due_soon"] as const).filter((s) => counts[s]).map((s) => <span key={s} style={{ marginInlineEnd: "1em" }}><Status s={s} extra={String(counts[s])} /></span>)}
            {!counts.overdue && !counts.missing && !counts.due_soon && <Status s="ok" extra={`nothing due in the next ${days} days`} />}
          </p>
          {!shown.length ? (
            <div className="empty"><h2>Nothing needs you</h2><p className="muted">Fill in CDL, medical card, plate and insurance dates on each driver and unit so they show up here.</p></div>
          ) : (
            <div className="scroll">
              <table className="tbl stack">
                <thead><tr><th>Who / what</th><th>Item</th><th>Due</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  {shown.map((r, i) => (
                    <tr key={(r.item_id ?? r.subject_id ?? "") + r.item + i} className="row">
                      <td data-l="Who / what">{r.subject_kind === "driver" && r.subject_id ? <a href={"#/rec?kind=driver&id=" + r.subject_id}>{r.subject_label}</a>
                        : r.subject_kind === "unit" && r.subject_id ? <a href={`#/rec?kind=${units.find((u) => u.id === r.subject_id)?.kind ?? "truck"}&id=${r.subject_id}`}>{r.subject_label}</a> : r.subject_label}</td>
                      <td data-l="Item">{r.item}{r.item_id && <> <span className="tag">Custom</span></>}</td>
                      <td data-l="Due">{r.due_on ? fmtShort(r.due_on) : <span className="muted">No date on file</span>}</td>
                      <td data-l="Status"><Status s={r.status} extra={daysWord(r.days_left)} /></td>
                      <td className="acts">{canEdit && r.item_id && <button type="button" className="link small" onClick={() => del(r)}>Delete</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function ItemForm({ org, units, drivers, onDone }: { org: string; units: Unit[]; drivers: Ref[]; onDone: (m?: string) => void }) {
  const [f, setF] = useState({ name: "", expires_on: "", who: "", notes: "" });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!f.name.trim()) return setErr("Name the item, like UCR 2027 or Port badge.");
    if (!f.expires_on) return setErr("Enter the date it expires.");
    const [kind, id] = f.who.split(":");
    setBusy(true);
    const { error } = await sb.rpc("save_compliance_item", { p_org: org, p_id: null, p: {
      name: f.name.trim(), expires_on: f.expires_on, notes: f.notes.trim() || null,
      driver_id: kind === "d" ? id : null, asset_id: kind === "u" ? id : null,
    } });
    setBusy(false);
    if (error) return setErr("Not saved. " + error.message);
    onDone("Item added.");
  };
  return (
    <form className="card" onSubmit={save} aria-label="Add a compliance item">
      <h2>Add an item to track</h2>
      <p className="muted small">For anything not already on the driver or unit page: UCR, BOC-3, IRP cab card, port badges, drug test enrollment.</p>
      <div className="form-grid">
        <div className="field"><label htmlFor="ci-name">Item</label><input id="ci-name" value={f.name} onChange={set("name")} placeholder="UCR 2027" required /></div>
        <div className="field"><label htmlFor="ci-exp">Expires</label><input id="ci-exp" type="date" value={f.expires_on} onChange={set("expires_on")} required /></div>
        <div className="field"><label htmlFor="ci-who">For</label>
          <select id="ci-who" value={f.who} onChange={set("who")}>
            <option value="">The company</option>
            {drivers.length > 0 && <optgroup label="Drivers">{drivers.map((d) => <option key={d.id} value={"d:" + d.id}>{d.name}</option>)}</optgroup>}
            {units.length > 0 && <optgroup label="Units">{units.map((u) => <option key={u.id} value={"u:" + u.id}>{u.name}</option>)}</optgroup>}
          </select></div>
        <div className="field"><label htmlFor="ci-notes">Notes</label><input id="ci-notes" value={f.notes} onChange={set("notes")} /></div>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      <div className="acts"><button className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button><button type="button" className="btn" onClick={() => onDone()}>Cancel</button></div>
    </form>
  );
}

/* ---------------- Maintenance schedules ---------------- */
function Maintenance({ org, units, canEdit, say }: { org: string; units: Unit[]; canEdit: boolean; say: (m: string) => void }) {
  const [unit, setUnit] = useState("");
  const [rows, setRows] = useState<Maint[] | null>(null);
  const [scheds, setScheds] = useState<Sched[]>([]);
  const [edit, setEdit] = useState<Sched | "new" | null>(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    const [m, s] = await Promise.all([
      sb.rpc("maintenance_due", { p_org: org, p_asset: unit || null, p_today: today() }),
      sb.from("maintenance_schedules").select("id, asset_id, name, every_miles, every_days, last_done_on, last_done_miles, remind_miles, remind_days, active").eq("org_id", org),
    ]);
    if (m.error) return setErr("Maintenance could not be loaded. " + m.error.message);
    setErr(""); setRows(m.data as Maint[]); setScheds((s.data ?? []) as Sched[]);
  }, [org, unit]);
  useEffect(() => { load(); }, [load]);

  const del = async (r: Maint) => {
    if (!window.confirm(`Delete the "${r.name}" schedule for ${r.unit}? Past work orders stay.`)) return;
    const { error } = await sb.rpc("delete_schedule", { p_id: r.schedule_id });
    if (error) return setErr("Not deleted. " + error.message);
    say("Schedule deleted."); load();
  };
  const every = (r: { every_miles: number | null; every_days: number | null }) =>
    [r.every_miles && num(r.every_miles) + " mi", r.every_days && r.every_days + " days"].filter(Boolean).join(" or ");
  const left = (r: Maint) => {
    const p: string[] = [];
    if (r.miles_left != null) p.push(r.miles_left < 0 ? `${num(-r.miles_left)} mi over` : `${num(r.miles_left)} mi left`);
    if (r.days_left != null) p.push(daysWord(r.days_left));
    return p.join(" · ");
  };

  return (
    <section className="card">
      <div className="form-grid">
        <div className="field"><label htmlFor="mt-unit">Unit</label>
          <select id="mt-unit" value={unit} onChange={(e) => setUnit(e.target.value)}><option value="">All units</option>{units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></div>
        {canEdit && <div className="acts"><button type="button" className="btn btn-primary" onClick={() => setEdit("new")} disabled={!units.length}>Add a schedule</button></div>}
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      {edit && <SchedForm org={org} units={units} row={edit === "new" ? null : edit} defUnit={unit} onDone={(m) => { setEdit(null); if (m) { say(m); load(); } }} />}
      {rows === null ? <div className="skel" style={{ height: 160 }} /> : !rows.length ? (
        <div className="empty"><h2>No service schedules yet</h2><p className="muted">Add oil changes, PM services and brake checks by miles or days. Miles come from odometer readings and fuel stops.</p></div>
      ) : (
        <div className="scroll">
          <table className="tbl stack">
            <thead><tr><th>Unit</th><th>Service</th><th>Every</th><th>Last done</th><th>Next due</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {rows.map((r) => {
                const s = scheds.find((x) => x.id === r.schedule_id);
                return (
                  <tr key={r.schedule_id} className="row">
                    <td data-l="Unit">{r.unit}{r.current_miles != null && <div className="small muted">{num(r.current_miles)} mi now</div>}</td>
                    <td data-l="Service">{r.name}{r.open_work_order && <> <a className="tag" href="#/compliance?tab=work">{r.open_work_order} open</a></>}</td>
                    <td data-l="Every">{every(r)}</td>
                    <td data-l="Last done">{r.last_done_on ? fmtShort(r.last_done_on) : "—"}{r.last_done_miles != null && <div className="small muted">{num(r.last_done_miles)} mi</div>}</td>
                    <td data-l="Next due">{[r.next_due_on && fmtShort(r.next_due_on), r.next_due_miles != null && num(r.next_due_miles) + " mi"].filter(Boolean).join(" or ") || "—"}</td>
                    <td data-l="Status"><Status s={r.status} extra={left(r)} /></td>
                    <td className="acts">{canEdit && <>
                      {s && <button type="button" className="link small" onClick={() => setEdit(s)}>Edit</button>}
                      <button type="button" className="link small" onClick={() => del(r)}>Delete</button></>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function SchedForm({ org, units, row, defUnit, onDone }: { org: string; units: Unit[]; row: Sched | null; defUnit: string; onDone: (m?: string) => void }) {
  const [f, setF] = useState({
    asset_id: row?.asset_id ?? (defUnit || units[0]?.id || ""), name: row?.name ?? "", every_miles: row?.every_miles?.toString() ?? "", every_days: row?.every_days?.toString() ?? "",
    last_done_on: row?.last_done_on ?? "", last_done_miles: row?.last_done_miles?.toString() ?? "", remind_miles: (row?.remind_miles ?? 1000).toString(),
    remind_days: (row?.remind_days ?? 14).toString(), active: row?.active ?? true,
  });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setF({ ...f, [k]: e.target instanceof HTMLInputElement && e.target.type === "checkbox" ? e.target.checked : e.target.value });
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!f.name.trim()) return setErr("Name the service, like Oil change or PM-A.");
    if (!f.every_miles.trim() && !f.every_days.trim()) return setErr("Set how often: miles, days, or both.");
    setBusy(true);
    const { error } = await sb.rpc("save_schedule", { p_org: org, p_id: row?.id ?? null, p: {
      asset_id: f.asset_id, name: f.name.trim(), every_miles: intOrNull(f.every_miles), every_days: intOrNull(f.every_days),
      last_done_on: f.last_done_on || null, last_done_miles: intOrNull(f.last_done_miles),
      remind_miles: intOrNull(f.remind_miles) ?? 1000, remind_days: intOrNull(f.remind_days) ?? 14, active: f.active,
    } });
    setBusy(false);
    if (error) return setErr("Not saved. " + error.message);
    onDone(row ? "Schedule saved." : "Schedule added.");
  };
  return (
    <form className="card" onSubmit={save} aria-label={row ? "Edit schedule" : "Add a schedule"}>
      <h2>{row ? "Edit schedule" : "Add a service schedule"}</h2>
      <div className="form-grid">
        <div className="field"><label htmlFor="sf-unit">Unit</label><select id="sf-unit" value={f.asset_id} onChange={set("asset_id")}>{units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></div>
        <div className="field"><label htmlFor="sf-name">Service</label><input id="sf-name" value={f.name} onChange={set("name")} placeholder="Oil change" required /></div>
        <div className="field"><label htmlFor="sf-mi">Every (miles)</label><input id="sf-mi" inputMode="numeric" value={f.every_miles} onChange={set("every_miles")} placeholder="15000" /></div>
        <div className="field"><label htmlFor="sf-days">Every (days)</label><input id="sf-days" inputMode="numeric" value={f.every_days} onChange={set("every_days")} placeholder="90" /></div>
        <div className="field"><label htmlFor="sf-last">Last done</label><input id="sf-last" type="date" value={f.last_done_on} onChange={set("last_done_on")} /></div>
        <div className="field"><label htmlFor="sf-lastmi">Miles when done</label><input id="sf-lastmi" inputMode="numeric" value={f.last_done_miles} onChange={set("last_done_miles")} /></div>
        <div className="field"><label htmlFor="sf-rmi">Warn this many miles before</label><input id="sf-rmi" inputMode="numeric" value={f.remind_miles} onChange={set("remind_miles")} /></div>
        <div className="field"><label htmlFor="sf-rd">Warn this many days before</label><input id="sf-rd" inputMode="numeric" value={f.remind_days} onChange={set("remind_days")} /></div>
      </div>
      <div className="acts" style={{ marginBlock: "var(--space-sm)" }}>
        <label className="small"><input type="checkbox" checked={f.active} onChange={set("active")} /> Active (uncheck to pause, like a unit in the shop for months)</label>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      <div className="acts"><button className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button><button type="button" className="btn" onClick={() => onDone()}>Cancel</button></div>
    </form>
  );
}

/* ---------------- Work orders ---------------- */
function WorkOrders({ org, units, canEdit, say }: { org: string; units: Unit[]; canEdit: boolean; say: (m: string) => void }) {
  const [show, setShow] = useState<"open" | "all">("open");
  const [rows, setRows] = useState<WO[] | null>(null);
  const [scheds, setScheds] = useState<Sched[]>([]);
  const [edit, setEdit] = useState<WO | "new" | null>(null);
  const [closing, setClosing] = useState<WO | null>(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    let q = sb.from("work_orders").select("id, number, asset_id, status, opened_on, closed_on, odometer_miles, vendor, description, labor_cents, parts_cents, other_cents, total_cents, schedule_ids, expense_id")
      .eq("org_id", org).order("opened_on", { ascending: false }).limit(500);
    if (show === "open") q = q.eq("status", "open");
    const [w, s] = await Promise.all([q, sb.from("maintenance_schedules").select("id, asset_id, name, every_miles, every_days, last_done_on, last_done_miles, remind_miles, remind_days, active").eq("org_id", org).order("name")]);
    if (w.error) return setErr("Work orders could not be loaded. " + w.error.message);
    setErr(""); setRows(w.data as WO[]); setScheds((s.data ?? []) as Sched[]);
  }, [org, show]);
  useEffect(() => { load(); }, [load]);

  const del = async (w: WO) => {
    if (!window.confirm(`Delete ${w.number}? Only open work orders can be deleted.`)) return;
    const { error } = await sb.rpc("delete_work_order", { p_id: w.id });
    if (error) return setErr("Not deleted. " + error.message);
    say(w.number + " deleted."); load();
  };
  const exportIt = () => downloadCSV(`work-orders-${today()}.csv`, [
    ["Number", "Unit", "Opened", "Closed", "Odometer", "Shop", "Work", "Labor", "Parts", "Other", "Total"],
    ...(rows ?? []).map((w) => [w.number, nameOf(units, w.asset_id), w.opened_on, w.closed_on ?? "", w.odometer_miles ?? "", w.vendor, w.description,
      dollars(w.labor_cents), dollars(w.parts_cents), dollars(w.other_cents), dollars(w.total_cents)]),
  ]);

  return (
    <section className="card">
      <div className="form-grid">
        <div className="field"><label htmlFor="wo-show">Show</label>
          <select id="wo-show" value={show} onChange={(e) => setShow(e.target.value as "open" | "all")}><option value="open">Open only</option><option value="all">Open and closed</option></select></div>
        <div className="acts">
          {canEdit && <button type="button" className="btn btn-primary" onClick={() => { setClosing(null); setEdit("new"); }} disabled={!units.length}>Open a work order</button>}
          {canEdit && <ScanDocButton org={org} kind="shop_invoice" title="Scan shop / repair invoice" blurb="Drop a shop invoice photo or PDF. AI extracts labor, parts, unit, odometer, and creates the work order and repair expense in Inbox." label="Scan shop invoice" say={say} />}
          <a className="btn" href="#/compliance?tab=sched">PM schedules</a>
          <button type="button" className="btn" onClick={exportIt} disabled={!rows?.length}>Download CSV</button>
        </div>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      {edit && <WOForm org={org} units={units} scheds={scheds} row={edit === "new" ? null : edit} onDone={(m) => { setEdit(null); if (m) { say(m); load(); } }} />}
      {closing && <CloseForm wo={closing} unit={nameOf(units, closing.asset_id)} onDone={(m) => { setClosing(null); if (m) { say(m); load(); } }} />}
      {rows === null ? <div className="skel" style={{ height: 160 }} /> : !rows.length ? (
        <div className="empty"><h2>{show === "open" ? "No open work orders" : "No work orders yet"}</h2><p className="muted">Open one when a unit goes into the shop. Closing it resets its service schedules and can post the bill as a repair expense.</p></div>
      ) : (
        <div className="scroll">
          <table className="tbl stack">
            <thead><tr><th>Number</th><th>Unit</th><th>Opened</th><th>Work</th><th>Status</th><th className="num">Total</th><th><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {rows.map((w) => (
                <tr key={w.id} className="row">
                  <td data-l="Number"><strong>{w.number}</strong></td>
                  <td data-l="Unit">{nameOf(units, w.asset_id)}{w.odometer_miles != null && <div className="small muted">{num(w.odometer_miles)} mi</div>}</td>
                  <td data-l="Opened">{fmtShort(w.opened_on)}</td>
                  <td data-l="Work">{w.description || <span className="muted">No note</span>}{w.vendor && <div className="small muted">{w.vendor}</div>}
                    {w.schedule_ids.map((id) => { const s = scheds.find((x) => x.id === id); return s ? <span key={id}> <span className="tag">{s.name}</span></span> : null; })}</td>
                  <td data-l="Status">{w.status === "open"
                    ? <span style={{ color: "var(--warn-ink)", fontWeight: 600 }}><span aria-hidden="true">◷</span> In the shop</span>
                    : <span style={{ color: "var(--money-in)", fontWeight: 600 }}><span aria-hidden="true">✓</span> Closed {w.closed_on && fmtShort(w.closed_on)}</span>}
                    {w.expense_id && <> <span className="tag">Expense posted</span></>}</td>
                  <td data-l="Total" className="num">{money(w.total_cents, true)}</td>
                  <td className="acts">{canEdit && w.status === "open" && <>
                    <button type="button" className="link small" onClick={() => { setEdit(null); setClosing(w); }}>Close</button>
                    <button type="button" className="link small" onClick={() => { setClosing(null); setEdit(w); }}>Edit</button>
                    <button type="button" className="link small" onClick={() => del(w)}>Delete</button></>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function WOForm({ org, units, scheds, row, onDone }: { org: string; units: Unit[]; scheds: Sched[]; row: WO | null; onDone: (m?: string) => void }) {
  const [f, setF] = useState({
    asset_id: row?.asset_id ?? units[0]?.id ?? "", opened_on: row?.opened_on ?? today(), odometer: row?.odometer_miles?.toString() ?? "", vendor: row?.vendor ?? "",
    description: row?.description ?? "", labor: dollars(row?.labor_cents), parts: dollars(row?.parts_cents), other: dollars(row?.other_cents),
  });
  const [picked, setPicked] = useState<string[]>(row?.schedule_ids ?? []);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    setF({ ...f, [k]: e.target.value });
    if (k === "asset_id") setPicked([]);
  };
  const mine = scheds.filter((s) => s.asset_id === f.asset_id);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!f.asset_id) return setErr("Pick the unit.");
    setBusy(true);
    const { error } = await sb.rpc("save_work_order", { p_org: org, p_id: row?.id ?? null, p: {
      asset_id: f.asset_id, opened_on: f.opened_on, odometer_miles: intOrNull(f.odometer), vendor: f.vendor.trim() || null, description: f.description.trim() || null,
      labor_cents: cents(f.labor), parts_cents: cents(f.parts), other_cents: cents(f.other), schedule_ids: picked,
    } });
    setBusy(false);
    if (error) return setErr("Not saved. " + error.message);
    onDone(row ? row.number + " saved." : "Work order opened.");
  };
  const total = cents(f.labor) + cents(f.parts) + cents(f.other);
  return (
    <form className="card" onSubmit={save} aria-label={row ? "Edit work order" : "Open a work order"}>
      <h2>{row ? "Edit " + row.number : "Open a work order"}</h2>
      <div className="form-grid">
        <div className="field"><label htmlFor="wf-unit">Unit</label><select id="wf-unit" value={f.asset_id} onChange={set("asset_id")}>{units.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></div>
        <div className="field"><label htmlFor="wf-open">Opened</label><input id="wf-open" type="date" value={f.opened_on} onChange={set("opened_on")} required /></div>
        <div className="field"><label htmlFor="wf-odo">Odometer</label><input id="wf-odo" inputMode="numeric" value={f.odometer} onChange={set("odometer")} /></div>
        <div className="field"><label htmlFor="wf-ven">Shop</label><input id="wf-ven" value={f.vendor} onChange={set("vendor")} placeholder="Rush Truck Center" /></div>
        <div className="field"><label htmlFor="wf-desc">Work done</label><input id="wf-desc" value={f.description} onChange={set("description")} placeholder="Oil, filters, brake adjust" /></div>
        <div className="field"><label htmlFor="wf-lab">Labor</label><input id="wf-lab" inputMode="decimal" value={f.labor} onChange={set("labor")} placeholder="0.00" /></div>
        <div className="field"><label htmlFor="wf-par">Parts</label><input id="wf-par" inputMode="decimal" value={f.parts} onChange={set("parts")} placeholder="0.00" /></div>
        <div className="field"><label htmlFor="wf-oth">Shop fees, tax, road call</label><input id="wf-oth" inputMode="decimal" value={f.other} onChange={set("other")} placeholder="0.00" /></div>
      </div>
      {mine.length > 0 && (
        <fieldset className="acts" style={{ border: 0, padding: 0, marginBlock: "var(--space-sm)" }}>
          <legend className="small">Services this covers (closing resets them)</legend>
          {mine.map((s) => (
            <label key={s.id} className="small"><input type="checkbox" checked={picked.includes(s.id)}
              onChange={(e) => setPicked(e.target.checked ? [...picked, s.id] : picked.filter((x) => x !== s.id))} /> {s.name}</label>
          ))}
        </fieldset>
      )}
      <p className="small">Total <strong>{money(total, true)}</strong></p>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      <div className="acts"><button className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button><button type="button" className="btn" onClick={() => onDone()}>Cancel</button></div>
    </form>
  );
}

function CloseForm({ wo, unit, onDone }: { wo: WO; unit: string; onDone: (m?: string) => void }) {
  const [day, setDay] = useState(today());
  const [odo, setOdo] = useState(wo.odometer_miles?.toString() ?? "");
  const [post, setPost] = useState(wo.total_cents > 0);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const { error } = await sb.rpc("close_work_order", { p_id: wo.id, p_closed_on: day, p_odometer: intOrNull(odo), p_make_expense: post });
    setBusy(false);
    if (error) return setErr("Not closed. " + error.message);
    onDone(wo.number + " closed" + (post ? ", repair expense posted." : "."));
  };
  return (
    <form className="card" onSubmit={save} aria-label={"Close " + wo.number}>
      <h2>Close {wo.number} · {unit}</h2>
      <p className="muted small">Closing locks the work order and marks its services done on this date and mileage.</p>
      <div className="form-grid">
        <div className="field"><label htmlFor="cf-day">Done on</label><input id="cf-day" type="date" value={day} min={wo.opened_on} onChange={(e) => setDay(e.target.value)} required /></div>
        <div className="field"><label htmlFor="cf-odo">Odometer when done</label><input id="cf-odo" inputMode="numeric" value={odo} onChange={(e) => setOdo(e.target.value)} /></div>
      </div>
      <div className="acts" style={{ marginBlock: "var(--space-sm)" }}>
        <label className="small"><input type="checkbox" checked={post} disabled={wo.total_cents <= 0} onChange={(e) => setPost(e.target.checked)} />{" "}
          Post {money(wo.total_cents, true)} as a repair expense on {unit}{wo.total_cents <= 0 && " (enter the bill first)"}</label>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      <div className="acts"><button className="btn btn-primary" disabled={busy}>{busy ? "Closing…" : "Close work order"}</button><button type="button" className="btn" onClick={() => onDone()}>Cancel</button></div>
    </form>
  );
}
