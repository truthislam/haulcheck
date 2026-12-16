import { useCallback, useEffect, useMemo, useState } from "react";
import { sb } from "../supabase";
import { fmtTime } from "../lib/format";
import LiveMap, { ago, type MapPin, type MapStop } from "../lib/LiveMap";
import { IconArrowRight, IconLocate, IconRefresh, StatusPill, initialsOf } from "../components/Icons";

type Pos = {
  driver_id: string;
  driver_name: string;
  phone: string | null;
  cdl_number?: string | null;
  cdl_state?: string | null;
  cdl_class?: string | null;
  cdl_expires_on?: string | null;
  medical_expires_on?: string | null;
  lat: number | null;
  lng: number | null;
  speed_mph: number | null;
  heading: number | null;
  recorded_at: string | null;
  stale: boolean;
  truck: string | null;
  truck_id?: string | null;
  truck_plate?: string | null;
  truck_plate_state?: string | null;
  truck_make_model?: string | null;
  truck_vin?: string | null;
  truck_odometer?: number | null;
  reg_expires_on?: string | null;
  ins_policy?: string | null;
  ins_expires_on?: string | null;
  annual_inspection_on?: string | null;
  eld_provider?: string | null;
  trailer?: string | null;
  load: {
    id: string;
    load_number: string;
    status: string;
    commodity?: string | null;
    weight_lbs?: number | null;
    seal_number?: string | null;
    loaded_miles?: number | null;
    docs?: string[];
  } | null;
  next_stop: {
    seq: number;
    type: string;
    name: string | null;
    city: string | null;
    state: string | null;
    miles: number | null;
    minutes_remaining?: number | null;
    eta: string;
    appt_start: string | null;
    appt_end: string | null;
  } | null;
};

type TrackData = {
  stops: {
    seq: number;
    type: string;
    name: string | null;
    city: string | null;
    state: string | null;
    lat: number | null;
    lng: number | null;
    arrived_at: string | null;
    departed_at: string | null;
  }[];
  pings: [number, number, string][];
};

type Link = { id: string; token: string; expires_at: string };
type Filter = "all" | "moving" | "stopped" | "risk" | "stale";

function fmtCountdown(mins: number | null | undefined): string {
  if (mins == null || mins <= 0) return "--";
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  return h > 0 ? `${h}h ${m}m` : `${m} min`;
}

export default function Tracking({ org, canLink, say }: { org: string; canLink: boolean; say: (s: string) => void }) {
  const [rows, setRows] = useState<Pos[]>([]);
  const [mapDetails, setMapDetails] = useState<{ stops: any[]; recent_events: any[] }>({ stops: [], recent_events: [] });
  const [pick, setPick] = useState<string | null>(null);
  const [autoPicked, setAutoPicked] = useState(false);
  const [fitNonce, setFitNonce] = useState(0);
  const [filter, setFilter] = useState<Filter>("all");
  const [searchQ, setSearchQ] = useState("");
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [routeCoords, setRouteCoords] = useState<[number, number][]>([]);
  const [routeMeta, setRouteMeta] = useState<{ distance_miles?: number; duration_minutes?: number; provider?: string } | null>(null);
  const [track, setTrack] = useState<TrackData | null>(null);
  const [link, setLink] = useState<Link | null>(null);
  const [ccNote, setCcNote] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [{ data, error }, det] = await Promise.all([
      sb.rpc("fleet_positions", { p_org: org }),
      sb.rpc("ops_map_details", { p_org: org }),
    ]);
    if (error) return say(error.message);
    const list = (data as Pos[]) ?? [];
    setRows(list);
    if (det.data) setMapDetails(det.data as any);
    setPick((p) => {
      if (p && list.some((r) => r.driver_id === p)) return p;
      if (!autoPicked && list.length) {
        setAutoPicked(true);
        return (list.find((r) => r.load && !r.stale && (r.speed_mph ?? 0) > 2) ?? list[0])?.driver_id ?? null;
      }
      return null;
    });
  }, [org, say, autoPicked]);

  useEffect(() => {
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [load]);

  const sel = rows.find((r) => r.driver_id === pick) ?? null;
  const loadId = sel?.load?.id ?? null;

  useEffect(() => {
    setLink(null);
    setRouteCoords([]);
    setRouteMeta(null);
    if (!loadId) {
      setTrack(null);
      return;
    }
    sb.rpc("load_track", { p_load: loadId }).then(async ({ data }) => {
      const td = (data as TrackData) ?? null;
      setTrack(td);
      if (td?.stops?.length) {
        const curPos = sel?.lat != null && sel?.lng != null ? [{ lat: sel.lat, lng: sel.lng }] : [];
        const remStops = td.stops.filter((s) => !s.departed_at && s.lat != null && s.lng != null).map((s) => ({ lat: s.lat!, lng: s.lng! }));
        const wps = [...curPos, ...remStops];
        if (wps.length >= 2) {
          const { data: rg } = await sb.functions.invoke("route-geometry", {
            body: { org_id: org, action: "route", waypoints: wps },
          });
          if (Array.isArray(rg?.coordinates)) {
            setRouteCoords(rg.coordinates);
            setRouteMeta({ distance_miles: rg.distance_miles, duration_minutes: rg.duration_minutes, provider: rg.provider });
          }
        }
      }
    });
  }, [loadId, org, sel?.lat, sel?.lng]);

  const isRisk = useCallback(
    (r: Pos) => {
      if (!r.next_stop) return false;
      if (r.next_stop.appt_end && new Date(r.next_stop.eta) > new Date(r.next_stop.appt_end)) return true;
      const stopRec = mapDetails.stops.find((s) => s.load_id === r.load?.id && s.seq === r.next_stop?.seq);
      return !!(stopRec?.arrived_at && !stopRec?.departed_at);
    },
    [mapDetails.stops],
  );

  const qLower = searchQ.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      rows.filter((r) => {
        if (qLower) {
          const hay = `${r.driver_name} ${r.truck ?? ""} ${r.truck_plate ?? ""} ${r.load?.load_number ?? ""} ${r.next_stop?.city ?? ""}`.toLowerCase();
          if (!hay.includes(qLower)) return false;
        }
        if (filter === "moving") return !r.stale && (r.speed_mph ?? 0) > 2;
        if (filter === "stopped") return r.lat != null && (r.speed_mph ?? 0) <= 2;
        if (filter === "risk") return isRisk(r);
        if (filter === "stale") return r.stale;
        return true;
      }),
    [rows, qLower, filter, isRisk],
  );

  const pins: MapPin[] = filtered
    .filter((r) => r.lat != null && r.lng != null)
    .map((r) => ({
      id: r.driver_id,
      lat: r.lat!,
      lng: r.lng!,
      unit: r.truck || r.driver_name.split(" ")[0],
      label: r.truck ? `${r.driver_name} (Truck #${r.truck}${r.truck_plate ? " · " + r.truck_plate : ""})` : r.driver_name,
      sub: [
        r.load ? `${r.load.load_number} (${r.load.status.replace(/_/g, " ")})` : "Available",
        r.speed_mph != null ? `${Math.round(r.speed_mph)} mph` : null,
        r.next_stop?.miles != null ? `${r.next_stop.miles} mi to ${r.next_stop.city ?? "stop"}` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      stale: r.stale,
      speed_mph: r.speed_mph,
      heading: r.heading,
    }));

  const stops: MapStop[] = (track?.stops ?? [])
    .filter((s) => s.lat != null && s.lng != null)
    .map((s) => {
      const det = mapDetails.stops.find((x) => x.load_id === loadId && x.seq === s.seq);
      const arrived = det?.arrived_at || s.arrived_at;
      const departed = det?.departed_at || s.departed_at;
      const detention_min = arrived
        ? Math.max(0, Math.round(((departed ? new Date(departed).getTime() : Date.now()) - new Date(arrived).getTime()) / 60000) - (det?.free_time_min ?? 120))
        : 0;
      return {
        seq: s.seq,
        type: s.type,
        name: s.name,
        city: s.city,
        state: s.state,
        lat: s.lat!,
        lng: s.lng!,
        done: !!s.departed_at,
        geofence_m: det?.geofence_m ?? 300,
        detention_min,
      };
    });

  const geofenceHit =
    sel?.lat != null && sel?.lng != null
      ? stops.find((st) => !st.done && Math.hypot((st.lat - sel.lat!) * 111000, (st.lng - sel.lng!) * 85000) <= (st.geofence_m || 450))
      : undefined;

  async function makeLink() {
    if (!loadId) return;
    setBusy(true);
    const { data, error } = await sb.rpc("create_tracking_link", { p_load: loadId });
    setBusy(false);
    if (error) return say(error.message);
    setLink(data as Link);
    say("Broker tracking link created");
  }

  async function logCheckCall() {
    if (!loadId) return;
    const { error } = await sb.rpc("log_check_call", {
      p_org: org,
      p_load: loadId,
      p_stop: null,
      p_note: ccNote.trim() || `Check call, ${sel?.next_stop ? `ETA ${fmtTime(sel.next_stop.eta)}` : "On route"}`,
      p_lat: sel?.lat ?? null,
      p_lng: sel?.lng ?? null,
    });
    if (error) return say(error.message);
    setCcNote("");
    say("Check call logged to load timeline");
    load();
  }

  const shareUrl = link ? `${location.origin}${location.pathname}#/track?t=${link.token}` : "";
  const remMiles = routeMeta?.distance_miles ?? sel?.next_stop?.miles ?? null;
  const remMins = routeMeta?.duration_minutes ?? sel?.next_stop?.minutes_remaining ?? null;

  return (
    <div className="map-split">
      {/* Left Flush Searchable Driver List Drawer */}
      <aside className="map-drawer" aria-label="Tracked drivers">
        <div className="map-drawer-head">
          <div className="card-h">
            <div>
              <h1>Live Map</h1>
              <p className="muted small">{rows.length} driver{rows.length === 1 ? "" : "s"} &amp; trucks tracked</p>
            </div>
            <span className="badge">{pins.length} on GPS</span>
          </div>

          <input
            type="search"
            value={searchQ}
            onChange={(e) => setSearchQ(e.target.value)}
            placeholder="Filter driver, truck #, plate, load…"
            aria-label="Filter drivers on map"
          />

          <div className="map-filter-pills" role="group" aria-label="Status filters">
            {([
              ["all", "All"],
              ["moving", "Moving"],
              ["stopped", "At stop"],
              ["risk", "Risk"],
              ["stale", "Stale"],
            ] as [Filter, string][]).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                className={`map-pill ${filter === k ? "is-active" : ""}`}
                aria-pressed={filter === k}
                onClick={() => setFilter(k)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        <div className="map-driver-list">
          {filtered.map((r) => {
            const moving = !r.stale && (r.speed_mph ?? 0) > 2;
            const tone = r.lat == null ? "neutral" : r.stale ? "bad" : moving ? "ok" : "warn";
            const statusText = r.lat == null ? "No GPS" : r.stale ? "Stale" : moving ? `${Math.round(r.speed_mph!)} mph` : "At stop";
            const isSel = r.driver_id === pick;
            return (
              <button
                key={r.driver_id}
                type="button"
                className={`map-driver-item ${isSel ? "is-selected" : ""}`}
                aria-current={isSel ? "true" : undefined}
                onClick={() => setPick(r.driver_id)}
              >
                <div className="map-driver-top">
                  <div className="map-driver-id">
                    <span className={`avatar-chip ${moving ? "avatar-chip--ok" : r.stale ? "avatar-chip--bad" : ""}`} aria-hidden="true">
                      {initialsOf(r.driver_name)}
                    </span>
                    <div>
                      <div>
                        <strong>{r.driver_name}</strong>
                        {r.truck ? ` · Truck #${r.truck}` : ""}
                      </div>
                      <div className="muted small">
                        {r.truck_plate ? `Plate ${r.truck_plate}${r.truck_plate_state ? " (" + r.truck_plate_state + ")" : ""} · ` : ""}
                        {ago(r.recorded_at)}
                      </div>
                    </div>
                  </div>
                  <StatusPill tone={tone} label={statusText} />
                </div>

                <div className="small" style={{ marginTop: 4 }}>
                  {r.load ? (
                    <>
                      <strong>{r.load.load_number}</strong>
                      {r.next_stop
                        ? ` → ${r.next_stop.city ?? "Stop"}${r.next_stop.state ? ", " + r.next_stop.state : ""}`
                        : ` (${r.load.status.replace(/_/g, " ")})`}
                    </>
                  ) : (
                    <span className="muted">Available for dispatch</span>
                  )}
                </div>

                {r.next_stop && (
                  <div className="muted small" style={{ display: "flex", justifyContent: "space-between", gap: 6, marginTop: 2 }}>
                    <span>
                      <strong>{r.next_stop.miles ?? "--"} mi</strong> · <strong>{fmtCountdown(r.next_stop.minutes_remaining)}</strong> from stop
                    </span>
                    <span>ETA {fmtTime(r.next_stop.eta)}</span>
                  </div>
                )}
              </button>
            );
          })}
          {!filtered.length && <div className="empty">No drivers match this filter.</div>}
        </div>
      </aside>

      {/* Right Full-Height Map Stage & Docked Driver Details */}
      <section className="map-stage" aria-label="Fleet map canvas">
        <div className="map-stage-bar">
          <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
            <strong>{sel ? `${sel.driver_name}${sel.truck ? ` · Truck #${sel.truck}` : ""}` : "All tracked vehicles"}</strong>
            {sel?.truck_plate && (
              <span className="badge">Plate {sel.truck_plate}{sel.truck_plate_state ? ` · ${sel.truck_plate_state}` : ""}</span>
            )}
            {sel?.load && (
              <a className="link" href={`#/load?id=${sel.load.id}`}>
                Load {sel.load.load_number} <IconArrowRight size={13} />
              </a>
            )}
            {remMiles != null && (
              <span className="badge" style={{ background: "#0A2342", color: "#FFC857" }}>
                {remMiles} mi · {fmtCountdown(remMins)} from stop
              </span>
            )}
          </div>
          <div className="acts">
            <button
              type="button"
              className="btn small"
              onClick={() => {
                setPick(null);
                setFitNonce((n) => n + 1);
              }}
            >
              <IconLocate size={14} /> Show all
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
            >
              {theme === "light" ? "Night map" : "Day map"}
            </button>
            <button type="button" className="btn small" onClick={load}>
              <IconRefresh size={14} /> Refresh
            </button>
          </div>
        </div>

        <div className="map-canvas-wrap" style={{ position: "relative" }}>
          <LiveMap
            pins={pins}
            stops={stops}
            track={(track?.pings ?? []).map(([a, b]) => [a, b])}
            routeCoords={routeCoords}
            focus={pick}
            fitNonce={fitNonce}
            onPick={setPick}
            height="100%"
            theme={theme}
            empty="No drivers match this filter."
          />

          {/* Floating On-Map GPS Telemetry & Scale-Station Card (Scale Binder loop) */}
          {sel && (
            <aside
              aria-label="Live truck GPS and scale credentials"
              style={{
                position: "absolute",
                top: 12,
                right: 12,
                zIndex: 500,
                width: "min(350px, calc(100% - 24px))",
                background: "rgba(255, 255, 255, 0.96)",
                backdropFilter: "blur(8px)",
                border: "1px solid var(--color-rule, #DCE3EE)",
                borderRadius: 12,
                padding: 14,
                boxShadow: "0 10px 28px rgba(10, 35, 66, 0.16)",
                display: "grid",
                gap: 10,
                color: "#0A2342",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: "0.98rem" }}>{sel.driver_name}</div>
                  <div className="small muted">
                    {sel.truck ? `Truck #${sel.truck}` : "No truck"}
                    {sel.truck_plate ? ` · Plate ${sel.truck_plate} (${sel.truck_plate_state || "IN"})` : ""}
                    {sel.trailer ? ` · Trl #${sel.trailer}` : ""}
                  </div>
                </div>
                <StatusPill
                  tone={sel.stale ? "bad" : (sel.speed_mph ?? 0) > 2 ? "ok" : "warn"}
                  label={sel.stale ? "Stale" : (sel.speed_mph ?? 0) > 2 ? `${Math.round(sel.speed_mph!)} mph` : "At stop"}
                />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, background: "#F6F8FB", padding: 10, borderRadius: 8, fontSize: "0.82rem" }}>
                <div>
                  <div className="muted">Distance to Stop</div>
                  <strong style={{ fontSize: "0.96rem" }}>{remMiles != null ? `${remMiles} mi` : "--"}</strong>
                </div>
                <div>
                  <div className="muted">Time From Stop</div>
                  <strong style={{ fontSize: "0.96rem" }}>{fmtCountdown(remMins)}</strong>
                </div>
                <div>
                  <div className="muted">Next Stop &amp; ETA</div>
                  <strong>
                    {sel.next_stop ? `${sel.next_stop.city ?? "Stop"} (${fmtTime(sel.next_stop.eta)})` : "No active stop"}
                  </strong>
                </div>
                <div>
                  <div className="muted">Live GPS &amp; Odo</div>
                  <strong>
                    {sel.truck_odometer ? `${sel.truck_odometer.toLocaleString("en-US")} mi` : sel.lat != null ? `${sel.lat.toFixed(2)}, ${sel.lng?.toFixed(2)}` : "--"}
                  </strong>
                </div>
              </div>

              <div style={{ fontSize: "0.8rem", display: "grid", gap: 3, borderTop: "1px solid #E2E8F0", paddingTop: 8 }}>
                <div style={{ fontWeight: 700, color: "#0A2342" }}>Scale-Station &amp; Compliance Sync (from Driver Cab)</div>
                <div>
                  <strong>CDL:</strong> {sel.cdl_number || "On file"} ({sel.cdl_state || "IN"} · Class {sel.cdl_class || "A"}) · Exp {sel.cdl_expires_on || "Valid"}
                </div>
                <div>
                  <strong>Reg / Cab Card:</strong> {sel.reg_expires_on || "Valid"} · <strong>Ins:</strong> {sel.ins_policy || "On file"}
                </div>
                {sel.load && (
                  <div>
                    <strong>Load {sel.load.load_number}:</strong> {sel.load.commodity || "Freight"} · Docs:{" "}
                    {sel.load.docs?.length ? sel.load.docs.map((d) => d.toUpperCase()).join(", ") : "RATE_CON"}
                  </div>
                )}
              </div>

              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {sel.load && (
                  <a className="btn btn-primary small" href={`#/load?id=${sel.load.id}`}>
                    Open in Loads Manager
                  </a>
                )}
                {sel.truck_id && (
                  <a className="btn small" href={`#/rec?kind=truck&id=${sel.truck_id}`}>
                    Truck &amp; Papers
                  </a>
                )}
                <a className="btn small" href={`#/rec?kind=driver&id=${sel.driver_id}`}>
                  Driver CDL
                </a>
              </div>
            </aside>
          )}
        </div>

        {sel && (
          <div className="map-detail-dock">
            {geofenceHit && (
              <div className="note warn">
                <span>
                  <strong>Within geofence of Stop #{geofenceHit.seq} ({geofenceHit.name || geofenceHit.city})</strong>
                  {" "}inside {geofenceHit.geofence_m || 300}m radius
                </span>
                <a className="btn btn-primary small" href={`#/load?id=${loadId}`}>Mark arrived</a>
              </div>
            )}

            <div className="card-h">
              <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
                <strong>{sel.driver_name}</strong>
                {sel.phone && <a className="small" href={`tel:${sel.phone}`}>{sel.phone}</a>}
                {sel.recorded_at && (
                  <span className="muted small">
                    Last GPS ping {fmtTime(sel.recorded_at)}
                    {sel.lat != null && sel.lng != null ? ` (${sel.lat.toFixed(4)}, ${sel.lng.toFixed(4)})` : ""}
                    {remMins != null ? ` · ${fmtCountdown(remMins)} (${remMiles ?? "--"} mi) from next stop` : ""}
                  </span>
                )}
              </div>

              <div className="acts">
                <a className="btn small" href={`#/messages?d=${sel.driver_id}`}>Message</a>
                {canLink && sel.load && (
                  <button type="button" className="btn btn-primary small" disabled={busy} onClick={makeLink}>
                    {link ? "New broker link" : "Share live tracking"}
                  </button>
                )}
              </div>
            </div>

            {sel.load && (
              <div className="row">
                <input
                  value={ccNote}
                  onChange={(e) => setCcNote(e.target.value)}
                  placeholder="Quick check-call note (e.g. Gate 4, ETA 14:30)"
                  style={{ flex: 1, minWidth: 220 }}
                />
                <button type="button" className="btn small" onClick={logCheckCall}>Log check call</button>
              </div>
            )}

            {link && (
              <div className="row">
                <span className="muted small">Broker link (no rates, 7d expiry):</span>
                <input
                  readOnly
                  value={shareUrl}
                  onFocus={(e) => e.target.select()}
                  aria-label="Broker tracking link"
                  style={{ flex: 1, minWidth: 220 }}
                />
                <button
                  type="button"
                  className="btn small"
                  onClick={() => {
                    navigator.clipboard?.writeText(shareUrl);
                    say("Copied tracking link");
                  }}
                >
                  Copy
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
