import { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";

export function ago(iso: string | null | undefined): string {
  if (!iso) return "never";
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

export function when(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export type MapPin = {
  id: string;
  lat: number;
  lng: number;
  label: string;
  sub?: string;
  unit?: string;
  stale?: boolean;
  speed_mph?: number | null;
  heading?: number | null;
};

export type MapStop = {
  seq: number;
  type: string;
  name?: string | null;
  city?: string | null;
  state?: string | null;
  lat: number;
  lng: number;
  done?: boolean;
  geofence_m?: number | null;
  detention_min?: number | null;
};

type Props = {
  pins?: MapPin[];
  stops?: MapStop[];
  track?: [number, number][];
  routeCoords?: [number, number][];
  focus?: string | null;
  fitNonce?: number;
  onPick?: (id: string) => void;
  height?: number | string;
  empty?: string;
  theme?: "light" | "dark";
};

const TILE_URL =
  import.meta.env.VITE_MAP_TILE_URL || "https://tile.openstreetmap.org/{z}/{x}/{y}.png";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Built-in vector freight corridors & city hubs so the map canvas always has geographical context even offline
const US_CORRIDORS: [string, [number, number][]][] = [
  ["I-65", [[41.88, -87.63], [39.77, -86.16], [38.25, -85.76], [36.16, -86.78], [33.52, -86.81]]],
  ["I-75", [[42.33, -83.05], [39.10, -84.51], [35.96, -83.92], [33.75, -84.39], [30.33, -81.66]]],
  ["I-70", [[39.10, -94.58], [38.63, -90.20], [39.77, -86.16], [39.96, -83.00], [40.44, -80.00]]],
  ["I-40", [[35.15, -90.05], [36.16, -86.78], [35.96, -83.92], [35.23, -80.84]]],
  ["I-30 / I-44", [[38.63, -90.20], [35.15, -90.05], [32.78, -96.80]]],
];

const US_HUB_LABELS: [string, number, number][] = [
  ["Chicago, IL", 41.88, -87.63],
  ["Indianapolis, IN", 39.77, -86.16],
  ["Columbus, OH", 39.96, -83.00],
  ["Detroit, MI", 42.33, -83.05],
  ["Louisville, KY", 38.25, -85.76],
  ["Nashville, TN", 36.16, -86.78],
  ["Atlanta, GA", 33.75, -84.39],
  ["Charlotte, NC", 35.23, -80.84],
  ["St. Louis, MO", 38.63, -90.20],
  ["Kansas City, MO", 39.10, -94.58],
  ["Memphis, TN", 35.15, -90.05],
  ["Dallas, TX", 32.78, -96.80],
  ["Pittsburgh, PA", 40.44, -80.00],
];

function truckIcon(p: MapPin) {
  const moving = !p.stale && (p.speed_mph ?? 0) > 2;
  const mod = p.stale ? "stale" : moving ? "moving" : "stopped";
  const deg = Number.isFinite(p.heading) ? Number(p.heading) : 0;
  const badge = esc(p.unit || "TRK");
  return L.divIcon({
    className: "hc-trk-pin",
    iconSize: [68, 30],
    iconAnchor: [34, 15],
    html: `<div class="hc-trk-marker hc-trk-marker--${mod}">
      <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true" style="transform:rotate(${deg}deg);flex:none"><path d="M12 2l7 18-7-4-7 4z" fill="currentColor"/></svg>
      <span>#${badge}</span>
    </div>`,
  });
}

function stopIcon(s: MapStop) {
  const mod = s.done ? " hc-stop-pin-dot--done" : s.type === "delivery" ? " hc-stop-pin-dot--deliv" : "";
  return L.divIcon({
    className: "hc-stop-pin",
    iconSize: [26, 26],
    iconAnchor: [13, 13],
    html: `<div class="hc-stop-pin-dot${mod}">${s.seq}</div>`,
  });
}

export default function LiveMap({
  pins = [],
  stops = [],
  track = [],
  routeCoords = [],
  focus,
  fitNonce = 0,
  onPick,
  height = 420,
  empty,
  theme = "light",
}: Props) {
  const host = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const tileRef = useRef<L.TileLayer | null>(null);
  const baseVectorRef = useRef<L.LayerGroup | null>(null);
  const layerRef = useRef<L.LayerGroup | null>(null);
  const byId = useRef<Record<string, L.Marker>>({});
  const keyRef = useRef("");

  useEffect(() => {
    if (!host.current) return;
    const map = L.map(host.current, { zoomControl: true, attributionControl: true }).setView([38.5, -86.2], 6);
    baseVectorRef.current = L.layerGroup().addTo(map);
    for (const [, coords] of US_CORRIDORS) {
      L.polyline(coords, { color: "#94a3b8", weight: 1.5, opacity: 0.32, dashArray: "4 6", interactive: false }).addTo(baseVectorRef.current);
    }
    for (const [label, lat, lng] of US_HUB_LABELS) {
      L.circleMarker([lat, lng], { radius: 2.5, color: "#64748b", fillColor: "#94a3b8", fillOpacity: 0.45, weight: 1, interactive: false })
        .bindTooltip(label, { permanent: true, direction: "right", offset: [4, 0], className: "hc-hub-tip", opacity: 0.55 })
        .addTo(baseVectorRef.current);
    }

    tileRef.current = L.tileLayer(TILE_URL, {
      maxZoom: 19,
      attribution: "&copy; OpenStreetMap contributors",
    }).addTo(map);
    layerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => map.invalidateSize()) : null;
    if (ro) ro.observe(host.current);

    return () => {
      ro?.disconnect();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const layer = layerRef.current;
    if (!map || !layer) return;
    layer.clearLayers();
    byId.current = {};

    const pts: L.LatLngExpression[] = [];

    if (routeCoords.length > 1) {
      L.polyline(routeCoords, { color: "#d97706", weight: 4, opacity: 0.92, dashArray: "8 7" }).addTo(layer);
      for (const c of routeCoords) pts.push(c);
    }
    if (track.length > 1) {
      L.polyline(track, { color: "#0A2342", weight: 4, opacity: 0.92 }).addTo(layer);
      for (const p of track) pts.push(p);
    }

    for (const s of stops) {
      if (s.geofence_m && !s.done) {
        L.circle([s.lat, s.lng], {
          radius: s.geofence_m,
          color: "#0A2342",
          weight: 1.5,
          fillColor: "#FFC857",
          fillOpacity: 0.18,
        }).addTo(layer);
      }
      const m = L.marker([s.lat, s.lng], { icon: stopIcon(s) }).addTo(layer);
      const tip = [
        `<b>Stop ${s.seq} (${esc(s.type.replace(/_/g, " "))})</b>`,
        s.name ? esc(s.name) : "",
        [s.city, s.state].filter(Boolean).join(", "),
        s.detention_min && s.detention_min > 0 ? `<span>Detention: ${s.detention_min} min</span>` : "",
      ]
        .filter(Boolean)
        .join("<br>");
      m.bindPopup(tip);
      pts.push([s.lat, s.lng]);
    }

    const zoom = map.getZoom();
    if (zoom <= 5 && pins.length >= 6) {
      const cells = new Map<string, MapPin[]>();
      for (const p of pins) {
        const k = `${Math.round(p.lat / 2)}_${Math.round(p.lng / 2)}`;
        (cells.get(k) ?? cells.set(k, []).get(k)!).push(p);
      }
      for (const group of cells.values()) {
        if (group.length > 1) {
          const lat = group.reduce((a, b) => a + b.lat, 0) / group.length;
          const lng = group.reduce((a, b) => a + b.lng, 0) / group.length;
          const icon = L.divIcon({
            className: "hc-cluster",
            iconSize: [34, 34],
            iconAnchor: [17, 17],
            html: `<div class="hc-cluster-pin">${group.length}</div>`,
          });
          const cm = L.marker([lat, lng], { icon }).addTo(layer);
          cm.on("click", () => map.setView([lat, lng], 8));
          for (const g of group) pts.push([g.lat, g.lng]);
          continue;
        }
        const p = group[0];
        const m = L.marker([p.lat, p.lng], { icon: truckIcon(p) }).addTo(layer);
        m.bindPopup(`<b>${esc(p.label)}</b>${p.sub ? `<br>${esc(p.sub)}` : ""}`);
        if (onPick) m.on("click", () => onPick(p.id));
        byId.current[p.id] = m;
        pts.push([p.lat, p.lng]);
      }
    } else {
      for (const p of pins) {
        const m = L.marker([p.lat, p.lng], { icon: truckIcon(p) }).addTo(layer);
        m.bindPopup(`<b>${esc(p.label)}</b>${p.sub ? `<br>${esc(p.sub)}` : ""}`);
        if (onPick) m.on("click", () => onPick(p.id));
        byId.current[p.id] = m;
        pts.push([p.lat, p.lng]);
      }
    }

    const key = `${pts.length}:${focus ?? ""}:${fitNonce}`;
    if (pts.length && key !== keyRef.current) {
      keyRef.current = key;
      map.fitBounds(L.latLngBounds(pts), { padding: [36, 36], maxZoom: 12 });
    }
  }, [pins, stops, track, routeCoords, focus, fitNonce, onPick]);

  useEffect(() => {
    const m = focus ? byId.current[focus] : undefined;
    if (m && mapRef.current) {
      mapRef.current.panTo(m.getLatLng());
      m.openPopup();
    }
  }, [focus]);

  const count = pins.length + stops.length;
  const isFill = height === "100%";
  const wrapStyle = typeof height === "number" ? { height: `${height}px` } : { height };
  const wrapClass = [theme === "dark" ? "hc-map--dark" : "", isFill ? "hc-map-fill" : ""].filter(Boolean).join(" ") || undefined;

  return (
    <div style={isFill ? undefined : { position: "relative", ...wrapStyle }} className={wrapClass}>
      <div ref={host} className="hc-map-root" />
      {!count && empty && <p className="muted hc-map-empty">{empty}</p>}
    </div>
  );
}
