// Truck-aware routing geometry & address autocomplete proxy (Supabase Edge Function, Deno).
// action: 'autocomplete' -> combines org `locations` RPC results + Photon/Geoapify geocoding.
// action: 'route' -> returns road-following polyline [[lat,lng],...], distance_miles, duration_minutes
//   using OpenRouteService HGV profile (when ORS_API_KEY is set) or public OSRM with corridor fallback.
import { CORS, reply, requireUser, resolveOrgRole, safeJson } from "../_shared/cors.ts";

type Pt = { lat: number; lng: number };

function haversineMiles(a: Pt, b: Pt): number {
  const R = 3958.8;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLng = (b.lng - a.lng) * Math.PI / 180;
  const x = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

function fallbackRoute(pts: Pt[]) {
  let dist = 0;
  for (let i = 1; i < pts.length; i++) dist += haversineMiles(pts[i - 1], pts[i]) * 1.15;
  return {
    provider: "corridor_estimate",
    coordinates: pts.map((p) => [p.lat, p.lng]),
    distance_miles: Math.round(dist * 10) / 10,
    duration_minutes: Math.round((dist / 58) * 60),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ error: "POST only" }, 405);

  const { sb, user, error } = await requireUser(req);
  if (!user) return reply({ error }, 401);
  const body = await safeJson(req);
  if (!body) return reply({ error: "bad JSON" }, 400);

  const action = String(body.action ?? "route");

  if (action === "autocomplete") {
    const q = String(body.query ?? "").trim();
    if (q.length < 2) return reply({ suggestions: [] });

    const member = await resolveOrgRole(sb, user.id, body.org_id ?? null);
    let saved: any[] = [];
    if (member) {
      const { data } = await sb.rpc("search_locations_autocomplete", {
        p_org: member.org_id, p_q: q, p_limit: 5,
      });
      if (Array.isArray(data)) saved = data;
    }

    const external: any[] = [];
    try {
      const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=5&lang=en&bbox=-171.8,18.9,-66.9,71.4`;
      const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
      if (res.ok) {
        const gj = await res.json();
        for (const f of gj?.features ?? []) {
          const p = f.properties ?? {};
          const [lng, lat] = f.geometry?.coordinates ?? [];
          if (typeof lat !== "number" || typeof lng !== "number") continue;
          const line1 = [p.housenumber, p.street || p.name].filter(Boolean).join(" ").trim();
          const city = p.city || p.town || p.village || "";
          const state = (p.state || "").length === 2 ? p.state : "";
          const zip = p.postcode || "";
          external.push({
            source: "geo",
            name: p.name || line1 || city,
            address: { line1, city, state, zip },
            lat,
            lng,
            label: [p.name, line1, city, state, zip].filter(Boolean).join(", "),
          });
        }
      }
    } catch { /* degrade to saved org locations cleanly */ }

    return reply({ suggestions: [...saved.map((s) => ({ source: "saved", ...s })), ...external] });
  }

  // Action: 'route' (waypoints: [{ lat, lng }, ...])
  const waypoints: Pt[] = (Array.isArray(body.waypoints) ? body.waypoints : [])
    .filter((p: any) => Number.isFinite(Number(p?.lat)) && Number.isFinite(Number(p?.lng)))
    .map((p: any) => ({ lat: Number(p.lat), lng: Number(p.lng) }));

  if (waypoints.length < 2) return reply({ coordinates: [], distance_miles: 0, duration_minutes: 0, provider: "none" });

  // Try OpenRouteService Heavy Goods Vehicle (driving-hgv) first when configured
  const orsKey = Deno.env.get("ORS_API_KEY");
  if (orsKey) {
    try {
      const res = await fetch("https://api.openrouteservice.org/v2/directions/driving-hgv/geojson", {
        method: "POST",
        headers: { Authorization: orsKey, "Content-Type": "application/json" },
        body: JSON.stringify({ coordinates: waypoints.map((p) => [p.lng, p.lat]) }),
        signal: AbortSignal.timeout(4500),
      });
      if (res.ok) {
        const gj = await res.json();
        const feat = gj?.features?.[0];
        const coords = (feat?.geometry?.coordinates ?? []).map(([lng, lat]: [number, number]) => [lat, lng]);
        const sum = feat?.properties?.summary;
        if (coords.length >= 2 && sum) {
          return reply({
            provider: "openrouteservice_hgv",
            coordinates: coords,
            distance_miles: Math.round((sum.distance / 1609.344) * 10) / 10,
            duration_minutes: Math.round(sum.duration / 60),
          });
        }
      }
    } catch { /* fall through to OSRM */ }
  }

  // Try public OSRM road geometry
  try {
    const coordStr = waypoints.map((p) => `${p.lng},${p.lat}`).join(";");
    const res = await fetch(
      `https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&geometries=geojson`,
      { signal: AbortSignal.timeout(3500) },
    );
    if (res.ok) {
      const data = await res.json();
      const route = data?.routes?.[0];
      const coords = (route?.geometry?.coordinates ?? []).map(([lng, lat]: [number, number]) => [lat, lng]);
      if (coords.length >= 2) {
        return reply({
          provider: "osrm",
          coordinates: coords,
          distance_miles: Math.round((route.distance / 1609.344) * 10) / 10,
          duration_minutes: Math.round(route.duration / 60),
        });
      }
    }
  } catch { /* fall through to corridor estimate */ }

  return reply(fallbackRoute(waypoints));
});
