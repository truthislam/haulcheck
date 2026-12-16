import { useCallback, useEffect, useMemo, useState } from "react";
import { sb } from "../supabase";
import { money, addDays, today, weekStart, dow, fmtShort } from "../lib/format";
import { STATUS } from "./Loads";
import { due, Flag } from "./Records";
import {
  IconAlert,
  IconArrowRight,
  IconCalendar,
  IconCheckCircle,
  IconChevronLeft,
  IconChevronRight,
  IconFleet,
  IconLoads,
  IconPlus,
  IconTeam,
  StatusPill,
  initialsOf,
} from "../components/Icons";

type Stop = {
  seq: number;
  type: string;
  name: string | null;
  address: { city?: string; state?: string } | null;
  appt_start: string | null;
  appt_end: string | null;
};

type Load = {
  id: string;
  load_number: string;
  status: string;
  carrier_id: string | null;
  truck_id: string | null;
  trailer_id: string | null;
  linehaul_cents: number;
  fuel_surcharge_cents: number;
  load_stops: Stop[];
  load_drivers: { id: string; driver_id: string }[];
};

type Driver = {
  id: string;
  first_name: string;
  last_name: string;
  employment_type?: string | null;
  dispatch_blocked?: boolean;
  block_reason?: string | null;
  cdl_expires_on: string | null;
  medical_expires_on: string | null;
};

type TruckRow = { id: string; unit_number: string; status: string };
type DueTpl = { id: string; name: string; next_run_on: string | null };
type Conflict = { load_id: string; load_number: string; kind?: string; first_appt?: string | null; last_appt?: string | null };
type Pending = { load: Load; driver: string; from: string | null; conflicts: Conflict[]; truckConflicts: Conflict[] };

const DONE = ["delivered", "completed", "cancelled", "tonu"];
const ROLLING = ["en_route_pickup", "at_pickup", "in_transit", "at_delivery", "accepted"];
const localDay = (t: string) => new Date(t).toLocaleDateString("en-CA");
const city = (s?: Stop) => (s ? (s.address?.city ? `${s.address.city}${s.address.state ? ", " + s.address.state : ""}` : s.name ?? "Pending") : "Pending");

const span = (l: Load): [string, string] | null => {
  const ts = l.load_stops.flatMap((s) => [s.appt_start, s.appt_end]).filter(Boolean) as string[];
  if (!ts.length) return null;
  const days = ts.map(localDay).sort();
  return [days[0], days[days.length - 1]];
};

const needsDriver = (l: Load) => !l.load_drivers.length && !l.carrier_id && !DONE.includes(l.status);

const papers = (d: Driver) => {
  const a = due(d.cdl_expires_on);
  const b = due(d.medical_expires_on);
  return a.lvl >= b.lvl
    ? { ...a, txt: a.lvl ? "CDL " + a.txt.toLowerCase() : "" }
    : { ...b, txt: "Medical " + b.txt.toLowerCase() };
};

function laneTone(status: string): string {
  if (ROLLING.includes(status)) return "lane-load--rolling";
  if (DONE.includes(status)) return "lane-load--done";
  if (status === "booked") return "lane-load--warn";
  return "lane-load--assigned";
}

export default function Dispatch({ org, canMoney = true, say }: { org: string; canMoney?: boolean; say: (m: string) => void }) {
  const [anchor, setAnchor] = useState(() => weekStart(today()));
  const [viewDays, setViewDays] = useState<1 | 7 | 14>(7);
  const [board, setBoard] = useState<"drivers" | "trucks">("drivers");
  const [loads, setLoads] = useState<Load[] | null>(null);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [trucks, setTrucks] = useState<TruckRow[]>([]);
  const [dueTpls, setDueTpls] = useState<DueTpl[]>([]);
  const [err, setErr] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const days = useMemo(() => {
    const start = viewDays === 1 ? anchor : weekStart(anchor);
    return Array.from({ length: viewDays }, (_, i) => addDays(start, i));
  }, [anchor, viewDays]);

  const loadAll = useCallback(async () => {
    const endDay = days[days.length - 1];
    const loadCols = canMoney
      ? "id, load_number, status, carrier_id, truck_id, trailer_id, linehaul_cents, fuel_surcharge_cents, load_stops(seq, type, name, address, appt_start, appt_end), load_drivers(id, driver_id)"
      : "id, load_number, status, carrier_id, truck_id, trailer_id, load_stops(seq, type, name, address, appt_start, appt_end), load_drivers(id, driver_id)";
    const [l, d, tr, tp] = await Promise.all([
      sb
        .from("loads")
        .select(loadCols)
        .eq("org_id", org)
        .not("status", "in", "(cancelled,tonu)")
        .order("created_at", { ascending: false })
        .limit(500),
      sb.from("drivers").select("id, first_name, last_name, employment_type, dispatch_blocked, block_reason, cdl_expires_on, medical_expires_on").eq("org_id", org).is("archived_at", null).order("first_name"),
      sb.from("assets").select("id, unit_number, status").eq("org_id", org).eq("kind", "truck").is("archived_at", null).order("unit_number"),
      sb.from("load_templates").select("id, name, next_run_on").eq("org_id", org).eq("active", true).lte("next_run_on", endDay),
    ]);
    if (l.error || d.error) return setErr("The board could not be loaded. " + (l.error ?? d.error)!.message);
    setErr("");
    setLoads((l.data as unknown as Load[]).map((r) => ({ ...r, load_stops: [...r.load_stops].sort((a, b) => a.seq - b.seq) })));
    setDrivers(d.data as Driver[]);
    if (!tr.error && tr.data) setTrucks(tr.data as TruckRow[]);
    if (!tp.error && tp.data) setDueTpls(tp.data as DueTpl[]);
  }, [org, days, canMoney]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const unassigned = useMemo(
    () => (loads ?? []).filter(needsDriver).sort((a, b) => (span(a)?.[0] ?? "9").localeCompare(span(b)?.[0] ?? "9")),
    [loads],
  );

  const cell = useCallback(
    (driver: string, day: string) =>
      (loads ?? []).filter((l) => {
        const s = span(l);
        return s && s[0] <= day && day <= s[1] && l.load_drivers.some((x) => x.driver_id === driver);
      }),
    [loads],
  );

  const truckCell = useCallback(
    (truck: string, day: string) =>
      (loads ?? []).filter((l) => {
        const s = span(l);
        return s && s[0] <= day && day <= s[1] && l.truck_id === truck;
      }),
    [loads],
  );

  const rangeStart = days[0];
  const rangeEnd = days[days.length - 1];
  const windowLoads = useMemo(
    () => (loads ?? []).filter((l) => {
      const s = span(l);
      return s && s[1] >= rangeStart && s[0] <= rangeEnd;
    }),
    [loads, rangeStart, rangeEnd],
  );

  const weekLoads = (driver: string) => windowLoads.filter((l) => l.load_drivers.some((x) => x.driver_id === driver));
  const truckWeekLoads = (truck: string) => windowLoads.filter((l) => l.truck_id === truck);

  const todayStr = today();
  const activeDriverCount = useMemo(
    () => new Set(windowLoads.filter((l) => !DONE.includes(l.status)).flatMap((l) => l.load_drivers.map((x) => x.driver_id))).size,
    [windowLoads],
  );
  const pickupsToday = useMemo(
    () => (loads ?? []).reduce((n, l) => n + l.load_stops.filter((s) => s.type === "pickup" && (s.appt_start ? localDay(s.appt_start) === todayStr : false)).length, 0),
    [loads, todayStr],
  );
  const deliveriesToday = useMemo(
    () => (loads ?? []).reduce((n, l) => n + l.load_stops.filter((s) => s.type === "delivery" && (s.appt_start ? localDay(s.appt_start) === todayStr : false)).length, 0),
    [loads, todayStr],
  );

  async function tryAssign(load: Load, driver: string, from: string | null) {
    if (from === driver || load.load_drivers.some((x) => x.driver_id === driver)) return;
    const drvObj = drivers.find((x) => x.id === driver);
    if (drvObj?.dispatch_blocked) {
      return setErr(`${drvObj.first_name} ${drvObj.last_name} is blocked from dispatch${drvObj.block_reason ? ` (${drvObj.block_reason})` : ""}. Unblock them before assigning loads.`);
    }
    setErr("");
    const ts = load.load_stops.flatMap((s) => [s.appt_start, s.appt_end]).filter(Boolean).sort() as string[];
    const t = today();
    const [drvConf, assetRes] = await Promise.all([
      sb.rpc("driver_conflicts", { p_load: load.id, p_driver: driver }),
      !load.truck_id || from
        ? sb.from("asset_assignments").select("truck_id").eq("org_id", org).eq("driver_id", driver).lte("starts_on", t).or(`ends_on.is.null,ends_on.gte.${t}`).order("starts_on", { ascending: false }).limit(1)
        : Promise.resolve({ data: [{ truck_id: load.truck_id }], error: null }),
    ]);
    if (drvConf.error) return setErr("Couldn't check the driver's schedule. " + drvConf.error.message);
    const truckId = (!load.truck_id || from ? assetRes.data?.[0]?.truck_id : load.truck_id) ?? null;
    let truckConf: Conflict[] = [];
    if (truckId && ts.length) {
      const tr = await sb.rpc("truck_conflicts", { p_org: org, p_truck: truckId, p_start: ts[0], p_end: ts[ts.length - 1], p_exclude: load.id });
      if (!tr.error && tr.data) truckConf = tr.data as Conflict[];
    }
    const c = (drvConf.data as Conflict[]) ?? [];
    if (c.length || truckConf.length) return setPending({ load, driver, from, conflicts: c, truckConflicts: truckConf });
    await assign(load, driver, from);
  }

  async function toggleDriverBlock(d: Driver) {
    const blocking = !d.dispatch_blocked;
    const reason = blocking ? (window.prompt(`Why is ${d.first_name} ${d.last_name} blocked from dispatch?`, d.block_reason || "Hold / paperwork") ?? null) : null;
    if (blocking && reason === null) return;
    setBusy(true); setErr("");
    const { error } = await sb.rpc("set_driver_dispatch_block", { p_driver: d.id, p_blocked: blocking, p_reason: reason });
    setBusy(false);
    if (error) return setErr(error.message);
    say(blocking ? `${d.first_name} blocked from dispatch.` : `${d.first_name} unblocked.`);
    await loadAll();
  }

  async function assign(load: Load, driver: string, from: string | null) {
    setBusy(true);
    setPending(null);
    try {
      if (from) {
        const old = load.load_drivers.find((x) => x.driver_id === from);
        if (old) {
          const d = await sb.from("load_drivers").delete().eq("id", old.id);
          if (d.error) return setErr("Couldn't move the load. " + d.error.message);
        }
      }
      const ins = await sb.from("load_drivers").insert({ org_id: org, load_id: load.id, driver_id: driver, role: "primary" });
      if (ins.error) return setErr("Driver not assigned. " + ins.error.message);
      const patch: Record<string, unknown> = {};
      if (["draft", "booked"].includes(load.status)) patch.status = "assigned";
      if (!load.truck_id || from) {
        const t = today();
        const a = await sb
          .from("asset_assignments")
          .select("truck_id, trailer_id")
          .eq("org_id", org)
          .eq("driver_id", driver)
          .lte("starts_on", t)
          .or(`ends_on.is.null,ends_on.gte.${t}`)
          .order("starts_on", { ascending: false })
          .limit(1);
        if (a.data?.[0]) {
          patch.truck_id = a.data[0].truck_id;
          if (a.data[0].trailer_id) patch.trailer_id = a.data[0].trailer_id;
        }
      }
      if (Object.keys(patch).length) {
        const u = await sb.from("loads").update(patch).eq("id", load.id);
        if (u.error) setErr("Driver added, but the load did not update. " + u.error.message);
      }
      const dn = drivers.find((d) => d.id === driver);
      say(`Assigned ${load.load_number} to ${dn ? dn.first_name : "driver"}.`);
      await loadAll();
    } finally {
      setBusy(false);
    }
  }

  async function unassign(load: Load, from: string) {
    const old = load.load_drivers.find((x) => x.driver_id === from);
    if (!old) return;
    setBusy(true);
    const d = await sb.from("load_drivers").delete().eq("id", old.id);
    if (d.error) setErr("Driver not removed. " + d.error.message);
    else {
      if (load.load_drivers.length === 1 && ["assigned", "accepted"].includes(load.status)) {
        await sb.from("loads").update({ status: "booked" }).eq("id", load.id);
      }
      say(`${load.load_number} returned to unassigned loads.`);
      await loadAll();
    }
    setBusy(false);
  }

  function onDrop(e: React.DragEvent, target: string | null) {
    e.preventDefault();
    setOver(null);
    const raw = e.dataTransfer.getData("text/plain");
    if (!raw) return;
    const { id, from } = JSON.parse(raw) as { id: string; from: string | null };
    const load = loads?.find((l) => l.id === id);
    if (!load) return;
    if (target) tryAssign(load, target, from);
    else if (from) unassign(load, from);
  }

  const dropProps = (target: string | null) => ({
    onDragOver: (e: React.DragEvent) => {
      e.preventDefault();
      setOver(target ?? "pool");
    },
    onDragLeave: () => setOver(null),
    onDrop: (e: React.DragEvent) => onDrop(e, target),
  });

  async function generateDueTemplates() {
    setBusy(true);
    setErr("");
    let created = 0;
    for (const tp of dueTpls) {
      const { error } = await sb.rpc("instantiate_load_template", { p_template: tp.id });
      if (error) {
        setErr(error.message);
        break;
      }
      created++;
    }
    if (created) say(`Generated ${created} scheduled load${created > 1 ? "s" : ""}.`);
    await loadAll();
    setBusy(false);
  }

  const pendingDriver = pending ? drivers.find((d) => d.id === pending.driver) : null;
  const stepDays = viewDays === 1 ? 1 : 7;

  return (
    <>
      <div className="head">
        <div>
          <h1>Dispatch Board</h1>
          <p className="muted">
            {viewDays === 1 ? fmtShort(rangeStart) : `${fmtShort(rangeStart)} to ${fmtShort(rangeEnd)}`}
          </p>
        </div>
        <div className="acts">
          <div className="seg-bar" role="group" aria-label="View mode">
            <button type="button" className={`seg-btn ${board === "drivers" ? "is-active" : ""}`} onClick={() => setBoard("drivers")}>
              Drivers
            </button>
            <button type="button" className={`seg-btn ${board === "trucks" ? "is-active" : ""}`} onClick={() => setBoard("trucks")}>
              Trucks
            </button>
          </div>

          <div className="seg-bar" role="group" aria-label="Date horizon">
            {([1, 7, 14] as const).map((n) => (
              <button
                key={n}
                type="button"
                className={`seg-btn ${viewDays === n ? "is-active" : ""}`}
                onClick={() => {
                  setViewDays(n);
                  if (n === 1) setAnchor(today());
                  else setAnchor(weekStart(anchor));
                }}
              >
                {n === 1 ? "1 Day" : `${n} Days`}
              </button>
            ))}
          </div>

          <div className="seg-bar" role="group" aria-label="Step dates">
            <button type="button" className="seg-btn" onClick={() => setAnchor(addDays(anchor, -stepDays))} aria-label="Previous period">
              <IconChevronLeft size={15} />
            </button>
            <button type="button" className="seg-btn" onClick={() => setAnchor(viewDays === 1 ? today() : weekStart(today()))}>
              Today
            </button>
            <button type="button" className="seg-btn" onClick={() => setAnchor(addDays(anchor, stepDays))} aria-label="Next period">
              <IconChevronRight size={15} />
            </button>
          </div>

          <a className="btn btn-primary" href="#/load">
            <IconPlus size={15} /> Create load
          </a>
        </div>
      </div>

      {/* 6-Tile Dispatch Summary Strip */}
      <section className="disp-kpi-strip" aria-label="Board summary">
        <div className="disp-kpi-tile">
          <span className="disp-kpi-ico"><IconTeam size={16} /></span>
          <div>
            <div className="disp-kpi-val">{board === "drivers" ? drivers.length : trucks.length}</div>
            <div className="disp-kpi-lbl">{board === "drivers" ? "Drivers" : "Trucks"}</div>
          </div>
        </div>

        <div className="disp-kpi-tile disp-kpi-tile--active">
          <span className="disp-kpi-ico"><IconFleet size={16} /></span>
          <div>
            <div className="disp-kpi-val">{activeDriverCount}</div>
            <div className="disp-kpi-lbl">Active</div>
          </div>
        </div>

        <div className="disp-kpi-tile">
          <span className="disp-kpi-ico"><IconLoads size={16} /></span>
          <div>
            <div className="disp-kpi-val">{windowLoads.length}</div>
            <div className="disp-kpi-lbl">Loads</div>
          </div>
        </div>

        <div className={`disp-kpi-tile ${unassigned.length > 0 ? "disp-kpi-tile--warn" : ""}`}>
          <span className="disp-kpi-ico"><IconAlert size={16} /></span>
          <div>
            <div className="disp-kpi-val">{unassigned.length}</div>
            <div className="disp-kpi-lbl">Unassigned</div>
          </div>
        </div>

        <div className="disp-kpi-tile disp-kpi-tile--blue">
          <span className="disp-kpi-ico"><IconCalendar size={16} /></span>
          <div>
            <div className="disp-kpi-val">{pickupsToday}</div>
            <div className="disp-kpi-lbl">Pickups today</div>
          </div>
        </div>

        <div className="disp-kpi-tile">
          <span className="disp-kpi-ico"><IconCheckCircle size={16} /></span>
          <div>
            <div className="disp-kpi-val">{deliveriesToday}</div>
            <div className="disp-kpi-lbl">Deliveries today</div>
          </div>
        </div>
      </section>

      {err && <div className="note bad" role="alert">{err}</div>}

      {pending && (
        <div className="note warn" role="alert">
          <div>
            <strong>Schedule conflict for {pendingDriver ? `${pendingDriver.first_name} ${pendingDriver.last_name}` : "driver"}</strong>
            <div>
              {pending.conflicts.length > 0 && `Driver overlap with ${pending.conflicts.map((c) => c.load_number).join(", ")}. `}
              {pending.truckConflicts.length > 0 && `Truck overlap with ${pending.truckConflicts.map((c) => c.load_number).join(", ")}. `}
              Assign {pending.load.load_number} anyway?
            </div>
          </div>
          <div className="acts">
            <button type="button" className="btn btn-primary small" disabled={busy} onClick={() => assign(pending.load, pending.driver, pending.from)}>
              Assign anyway
            </button>
            <button type="button" className="btn small" disabled={busy} onClick={() => setPending(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {dueTpls.length > 0 && (
        <div className="note warn">
          <span>
            <strong>{dueTpls.length} recurring load template{dueTpls.length > 1 ? "s" : ""} due</strong>
            {" "}({dueTpls.map((t) => t.name).join(", ")})
          </span>
          <button type="button" className="btn small" disabled={busy} onClick={generateDueTemplates}>
            Generate scheduled loads
          </button>
        </div>
      )}

      {/* Horizontal Unassigned Loads Tray (dropzone to unassign) */}
      <section
        className={`unassigned-tray ${unassigned.length === 0 ? "is-empty" : ""} ${over === "pool" ? "is-over" : ""}`}
        aria-label="Unassigned loads tray"
        {...dropProps(null)}
      >
        <div className="tray-head">
          <div className="card-h-title">
            <IconAlert size={15} style={{ color: unassigned.length > 0 ? "var(--bad-ink)" : "var(--money-in)" }} />
            <strong>
              {unassigned.length === 0
                ? "All active loads are assigned"
                : `${unassigned.length} unassigned load${unassigned.length > 1 ? "s" : ""}`}
            </strong>
          </div>
          <span className="muted small">Drag loads onto a driver row below, or drop an assigned chip here to unassign</span>
        </div>

        {unassigned.length > 0 && (
          <div className="tray-cards">
            {unassigned.map((l) => {
              const pu = l.load_stops.find((s) => s.type === "pickup");
              const del = [...l.load_stops].reverse().find((s) => s.type === "delivery");
              const s = span(l);
              return (
                <div
                  key={l.id}
                  className="tray-card"
                  draggable={!busy}
                  onDragStart={(e) => {
                    e.dataTransfer.setData("text/plain", JSON.stringify({ id: l.id, from: null }));
                    e.dataTransfer.effectAllowed = "move";
                  }}
                >
                  <div className="tray-card-top">
                    <a href={`#/load?id=${l.id}`}><strong>{l.load_number}</strong></a>
                    {canMoney && <span className="badge">{money((l.linehaul_cents ?? 0) + (l.fuel_surcharge_cents ?? 0))}</span>}
                  </div>
                  <div className="small row">
                    <span>{city(pu)}</span>
                    <IconArrowRight size={13} />
                    <span>{city(del)}</span>
                  </div>
                  <div className="small muted">
                    {s ? (s[0] === s[1] ? fmtShort(s[0]) : `${fmtShort(s[0])} to ${fmtShort(s[1])}`) : "No appointment set"}
                  </div>
                  <select
                    aria-label={`Assign ${l.load_number} to a driver`}
                    value=""
                    disabled={busy}
                    onChange={(e) => e.target.value && tryAssign(l, e.target.value, null)}
                  >
                    <option value="">Assign to driver…</option>
                    {drivers.map((d) => (
                      <option key={d.id} value={d.id} disabled={!!d.dispatch_blocked}>
                        {d.first_name} {d.last_name}{d.employment_type === "owner_operator" ? " (O/O)" : ""}{d.dispatch_blocked ? " — BLOCKED" : ""}
                      </option>
                    ))}
                  </select>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Main Driver / Truck Swimlane Grid */}
      {!loads ? (
        <div className="skel" />
      ) : (
        <div className="swimlane-wrap">
          {board === "drivers" ? (
            !drivers.length ? (
              <div className="empty">
                <h2>Add a driver first</h2>
                <p className="muted">You need at least one driver on the roster before you can assign loads.</p>
                <a className="btn btn-primary" href="#/rec?kind=driver">Add driver</a>
              </div>
            ) : (
              <table className={`swimlane-grid${days.length === 7 ? " is-7d" : days.length === 14 ? " is-14d" : ""}`}>
                <thead>
                  <tr>
                    <th>Driver</th>
                    {days.map((d) => (
                      <th key={d} className={d === todayStr ? "is-today" : undefined} aria-current={d === todayStr ? "date" : undefined}>
                        <div>{dow(d)}</div>
                        <div className="muted small">{fmtShort(d)}</div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {drivers.map((d) => {
                    const p = papers(d);
                    const wk = weekLoads(d.id);
                    const gross = wk.reduce((a, l) => a + (l.linehaul_cents ?? 0) + (l.fuel_surcharge_cents ?? 0), 0);
                    const fullName = `${d.first_name} ${d.last_name}`.trim();
                    const avTone = d.dispatch_blocked || p.lvl >= 2 ? "avatar-chip--bad" : p.lvl === 1 ? "avatar-chip--warn" : wk.length > 0 ? "avatar-chip--ok" : "";
                    return (
                      <tr key={d.id} className={over === d.id ? "is-drop-over" : undefined} {...dropProps(d.id)}>
                        <td>
                          <div className="lane-driver">
                            <span className={`avatar-chip ${avTone}`} aria-hidden="true">{initialsOf(fullName)}</span>
                            <div className="lane-driver-meta">
                              <a className="lane-driver-name" href={`#/rec?kind=driver&id=${d.id}`}>{fullName}</a>
                              <span className="lane-driver-sub">
                                {d.employment_type === "owner_operator" ? "Owner-Op · " : ""}
                                {wk.length ? `${wk.length} load${wk.length > 1 ? "s" : ""}${canMoney ? `, ${money(gross)}` : ""}` : "Open"}
                              </span>
                              {d.dispatch_blocked && <StatusPill tone="bad" label={d.block_reason ? `Blocked: ${d.block_reason}` : "Blocked"} />}
                              {!d.dispatch_blocked && p.lvl > 0 && <Flag lvl={p.lvl} txt={p.txt} />}
                              <button type="button" className="link small" style={{ textAlign: "start", padding: 0 }} disabled={busy} onClick={() => toggleDriverBlock(d)}>
                                {d.dispatch_blocked ? "Unblock" : "Block"}
                              </button>
                            </div>
                          </div>
                        </td>
                        {days.map((day) => (
                          <td key={day}>
                            {cell(d.id, day).map((l) => {
                              const pu = l.load_stops.find((s) => s.type === "pickup");
                              const del = [...l.load_stops].reverse().find((s) => s.type === "delivery");
                              const routeText = `${city(pu)} to ${city(del)}`;
                              return (
                                <div
                                  key={l.id}
                                  className={`lane-load ${laneTone(l.status)}`}
                                  draggable={!busy}
                                  title={canMoney ? `${l.load_number}: ${routeText} (${money((l.linehaul_cents ?? 0) + (l.fuel_surcharge_cents ?? 0))})` : `${l.load_number}: ${routeText}`}
                                  onDragStart={(e) => {
                                    e.dataTransfer.setData("text/plain", JSON.stringify({ id: l.id, from: d.id }));
                                    e.dataTransfer.effectAllowed = "move";
                                  }}
                                >
                                  <div className="lane-load-head">
                                    <a href={`#/load?id=${l.id}`}>{l.load_number}</a>
                                    <span className="muted">{STATUS[l.status] ?? l.status}</span>
                                  </div>
                                  <div className="lane-load-route">{routeText}</div>
                                </div>
                              );
                            })}
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )
          ) : !trucks.length ? (
            <div className="empty">
              <h2>No trucks yet</h2>
              <p className="muted">Add trucks under Fleet to view the truck schedule.</p>
              <a className="btn btn-primary" href="#/rec?kind=asset">Add truck</a>
            </div>
          ) : (
            <table className={`swimlane-grid${days.length === 7 ? " is-7d" : days.length === 14 ? " is-14d" : ""}`}>
              <thead>
                <tr>
                  <th>Truck</th>
                  {days.map((d) => (
                    <th key={d} className={d === todayStr ? "is-today" : undefined} aria-current={d === todayStr ? "date" : undefined}>
                      <div>{dow(d)}</div>
                      <div className="muted small">{fmtShort(d)}</div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {trucks.map((tr) => {
                  const wk = truckWeekLoads(tr.id);
                  const gross = wk.reduce((a, l) => a + (l.linehaul_cents ?? 0) + (l.fuel_surcharge_cents ?? 0), 0);
                  return (
                    <tr key={tr.id}>
                      <td>
                        <div className="lane-driver">
                          <span className="avatar-chip" aria-hidden="true">{tr.unit_number.slice(0, 3)}</span>
                          <div className="lane-driver-meta">
                            <a className="lane-driver-name" href={`#/rec?kind=asset&id=${tr.id}`}>Unit {tr.unit_number}</a>
                            <span className="lane-driver-sub">
                              {wk.length ? `${wk.length} load${wk.length > 1 ? "s" : ""}${canMoney ? `, ${money(gross)}` : ""}` : tr.status.replace(/_/g, " ")}
                            </span>
                            {tr.status === "out_of_service" && <StatusPill tone="bad" label="Out of service" />}
                          </div>
                        </div>
                      </td>
                      {days.map((day) => (
                        <td key={day}>
                          {truckCell(tr.id, day).map((l) => {
                            const pu = l.load_stops.find((s) => s.type === "pickup");
                            const del = [...l.load_stops].reverse().find((s) => s.type === "delivery");
                            return (
                              <a key={l.id} href={`#/load?id=${l.id}`} className={`lane-load ${laneTone(l.status)}`}>
                                <div className="lane-load-head">
                                  <span>{l.load_number}</span>
                                  <span className="muted">{STATUS[l.status] ?? l.status}</span>
                                </div>
                                <div className="lane-load-route">{city(pu)} to {city(del)}</div>
                              </a>
                            );
                          })}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
    </>
  );
}
