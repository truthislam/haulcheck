import { useEffect, useState } from "react";
import { isDemo, sb } from "../supabase";
import { fmtDateTime, fmtTime } from "../lib/format";
import LiveMap from "../lib/LiveMap";
import Mark from "../Mark";

type Public = {
  load_number: string; customer_ref: string | null; status: string;
  carrier: {
    name: string | null; mc_number: string | null; dot_number: string | null;
    logo_data_url?: string | null; brand_color?: string | null; tracking_tagline?: string | null;
  };
  expires_at: string;
  stops: { seq: number; type: string; city: string | null; state: string | null; appt_start: string | null; arrived_at: string | null; departed_at: string | null }[];
  position: { lat: number; lng: number; recorded_at: string } | null;
  next_stop: { seq: number; city: string | null; state: string | null; eta: string } | null;
};

const LABEL: Record<string, string> = {
  draft: "Scheduled", booked: "Booked", assigned: "Assigned", accepted: "Driver assigned",
  en_route_pickup: "On the way to pickup", at_pickup: "At pickup",
  in_transit: "In transit", at_delivery: "At delivery",
  delivered: "Delivered", completed: "Delivered", cancelled: "Cancelled", tonu: "Cancelled",
};

export default function Track({ token }: { token: string | null }) {
  const [data, setData] = useState<Public | null>(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!token) { setErr("This tracking link is missing a code."); return; }
    let live = true;
    const load = () => sb.rpc("public_tracking", { p_token: token }).then(({ data, error }) => {
      if (!live) return;
      if (error) setErr(error.message);
      else setData(data as Public);
    });
    load();
    const t = setInterval(load, 60000);
    return () => { live = false; clearInterval(t); };
  }, [token]);

  const brandColor = data?.carrier.brand_color || "#0A2342";

  return (
    <div className="pub">
      <header className="pub-head" style={{ borderBottomColor: brandColor }}>
        {data?.carrier.logo_data_url ? (
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <img src={data.carrier.logo_data_url} alt={data.carrier.name || "Carrier logo"} style={{ height: 34, maxWidth: 160, objectFit: "contain" }} />
            {data.carrier.name && <strong style={{ color: brandColor }}>{data.carrier.name}</strong>}
          </div>
        ) : data?.carrier.name ? (
          <strong style={{ color: brandColor, fontSize: "1.05rem" }}>{data.carrier.name}</strong>
        ) : (
          <Mark href={isDemo ? "../" : "#/"} />
        )}
        <div className="row-btns">
          {data?.carrier.name && <span className="muted small">{data.carrier.name}{data.carrier.mc_number ? ` · MC ${data.carrier.mc_number}` : ""}</span>}
          {isDemo && (
            <>
              <a className="btn small" href="../portal.html">Portal gateway</a>
              <a className="btn pri small" href="#/tracking">Fleet live map</a>
            </>
          )}
        </div>
      </header>
      <main className="pub-main">
        {data?.carrier.tracking_tagline && (
          <div className="card" style={{ borderLeft: `4px solid ${brandColor}`, marginBottom: 14, paddingBlock: 10 }}>
            <strong style={{ color: brandColor }}>{data.carrier.name}</strong>
            <div className="small muted">{data.carrier.tracking_tagline}</div>
          </div>
        )}
        {err ? <div className="card"><h1>Tracking unavailable</h1><p className="muted">{err}</p></div> : !data ? <p className="muted">Loading live status…</p> : (
          <>
            <div className="card dv-sec">
              <div className="dv-row">
                <div>
                  <span className="dv-kicker">Load {data.load_number}{data.customer_ref ? ` · Ref ${data.customer_ref}` : ""}</span>
                  <h1>{LABEL[data.status] ?? data.status}</h1>
                </div>
                {data.next_stop && <span className="dv-st dv-info">ETA {data.next_stop.city}{data.next_stop.state ? `, ${data.next_stop.state}` : ""} · {fmtTime(data.next_stop.eta)}</span>}
              </div>
              {data.position ? (
                <LiveMap pins={[{ id: "t", lat: data.position.lat, lng: data.position.lng, unit: "LIVE", label: data.load_number, sub: "Updated " + fmtTime(data.position.recorded_at) }]} height={340} />
              ) : (
                <p className="muted small">{data.status === "delivered" || data.status === "completed" ? "Delivered — live location turned off." : "Waiting for driver GPS update."}</p>
              )}
            </div>
            <div className="card">
              <h2>Route Stops</h2>
              <ol className="dv-stops">
                {data.stops.map((s) => (
                  <li key={s.seq}>
                    <span className="dv-dot">{s.departed_at ? "✓" : s.seq}</span>
                    <div>
                      <strong>{s.type === "pickup" ? "Pickup" : "Delivery"} — {s.city}{s.state ? `, ${s.state}` : ""}</strong>
                      <div className="muted small">
                        {s.departed_at ? `Departed ${fmtDateTime(s.departed_at)}` : s.arrived_at ? `Arrived ${fmtDateTime(s.arrived_at)}` : s.appt_start ? `Scheduled ${fmtDateTime(s.appt_start)}` : "Scheduled"}
                      </div>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
