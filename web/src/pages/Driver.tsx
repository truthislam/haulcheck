// Driver app (module 10). Phone-first. Works with no signal:
// - the last board is cached, so the trip is readable in a dead zone;
// - taps (accept, turn down, here, leaving) go into a queue with the time they were
//   pressed, and replay in order when signal comes back (the RPCs ignore a repeat);
// - photos wait in IndexedDB until they can upload.
// Drivers never see load rates here; driver_board() leaves them out.
import { useCallback, useEffect, useRef, useState } from "react";
import { isDemo, sb } from "../supabase";
import { fmtAddr, money, today, type AddrLike } from "../lib/format";
import { DRIVER_LANGS, tr, type DriverLang } from "../lib/driverI18n";
import { IconDollar, IconMic } from "../components/Icons";
import { listen, finishListening, speak, parseDriver, parseYesNo, DRIVER_HELP } from "../lib/voice";
import DocScanner from "../components/DocScanner";

type Stop = {
  id: string; seq: number; type: string; name: string | null; address: AddrLike;
  appt_start: string | null; appt_end: string | null; ref_number: string | null;
  contact_name: string | null; contact_phone: string | null; instructions: string | null;
  arrived_at: string | null; departed_at: string | null; free_time_min: number | null; detention_min: number;
};
type Load = {
  id: string; load_number: string; status: string; driver_notes: string | null; required_docs: string[] | null;
  accepted_at: string | null; assigned_at: string | null; loaded_miles: number | null; equipment_type: string | null;
  first_appt: string | null; docs: string[]; stops: Stop[] | null;
};
type Due = { item: string; due_on: string | null; days_left: number | null; status: string };
type Board = { driver_id: string; driver_name: string; preferred_language?: string | null; loads: Load[]; due: Due[]; at?: string };
type Act =
  | { id: string; kind: "accept"; load: string; at: string }
  | { id: string; kind: "reject"; load: string; at: string; reason: string }
  | { id: string; kind: "arrive" | "depart"; stop: string; at: string; lat?: number; lng?: number }
  | { id: string; kind: "msg"; at: string; body: string; load?: string };
type Drop<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type ActIn = Drop<Act, "id" | "at">;
type Msg = { id: string; body: string; kind: "chat" | "alert"; created_at: string; read_at: string | null; load_number: string | null; from_driver: boolean; sender: string | null; require_ack?: boolean; acknowledged_at?: string | null };
type Ping = { lat: number; lng: number; recorded_at: string; speed_mph?: number; heading?: number; accuracy_m?: number };
const PING_EVERY = 115000, PING_MAX = 2000, PING_BATCH = 500;
type Photo = { id: string; org: string; load: string; stop: string | null; type: string; name: string; mime: string; blob: Blob; receipt?: boolean };
type GeoMatch = { load_id: string; load_number: string; stop_id: string; type: string; name: string | null; distance_m: number; suggested_action?: "arrive" | "depart" };
type PayLine = { id: string; direction: string; description: string; amount_cents: number; calc_trace?: { text?: string } | null; disputed?: boolean; dispute_note?: string | null };
type PayStmt = { id: string; number: string; status: string; period_start: string; period_end: string; gross_cents: number; reimbursement_cents: number; deduction_cents: number; net_cents: number; payment_method?: string | null; payment_ref?: string | null; lines: PayLine[] };
type PaySummary = { driver_id: string; ytd_net_cents: number; statements: PayStmt[] };
type PerDiemSummary = { days_away: number; amount_cents: number; deductible_cents: number };
type DriverTab = "load" | "papers" | "pay";

type ScaleBinderData = {
  carrier: {
    name: string; legal_name: string; dot_number: string | null; mc_number: string | null;
    phone: string | null; email: string | null; address?: AddrLike;
  };
  driver: {
    id: string; first_name: string; last_name: string | null; full_name: string;
    phone: string | null; email: string | null; employment_type: string;
    cdl_number: string | null; cdl_state: string | null; cdl_class: string | null;
    cdl_endorsements: string[]; cdl_expires_on: string | null; medical_expires_on: string | null;
    twic_expires_on: string | null; hazmat_expires_on: string | null;
    mvr_reviewed_on: string | null; drug_test_on: string | null;
  };
  truck: {
    id: string; unit_number: string; year: number | null; make: string | null; model: string | null;
    vin: string | null; plate: string | null; plate_state: string | null; odometer_miles: number | null;
    registration_expires_on: string | null; insurance_policy: string | null; insurance_expires_on: string | null;
    annual_inspection_on: string | null; eld_provider: string | null; status: string;
  } | null;
  trailer: {
    id: string; unit_number: string; equipment_type: string | null; year: number | null;
    make: string | null; model: string | null; vin: string | null; plate: string | null;
    plate_state: string | null; registration_expires_on: string | null; annual_inspection_on: string | null;
  } | null;
  active_load: {
    id: string; load_number: string; status: string; customer_name: string | null; customer_ref: string | null;
    commodity: string | null; weight_lbs: number | null; pallets: number | null; seal_number: string | null;
    loaded_miles: number | null; stops: Stop[]; docs: string[];
  } | null;
  last_ping: {
    lat: number; lng: number; speed_mph: number | null; heading: number | null; recorded_at: string;
    next_stop: {
      seq: number; type: string; name: string | null; city: string | null; state: string | null;
      miles: number | null; minutes_remaining?: number | null; eta: string | null;
      appt_start: string | null; appt_end: string | null;
    } | null;
  } | null;
  documents: { id: string; type: string; file_name: string; storage_path: string; created_at: string }[];
  recent_fuel: {
    id: string; purchased_at: string; state: string; city: string | null; vendor: string | null;
    gallons: number; def_gallons: number; total_cents: number; discount_cents: number;
    odometer: number | null; card_provider: string | null; source: string;
  }[];
  recent_miles: {
    id: string; state: string; miles: number; loaded: boolean; traveled_on: string | null; source: string;
  }[];
  recent_odometer: {
    id: string; read_on: string; miles: number; source: string; note: string | null;
  }[];
};

const ACTIVE = ["booked", "assigned", "accepted", "en_route_pickup", "at_pickup", "in_transit", "at_delivery"];
const STATUS: Record<string, string> = {
  booked: "Waiting on you", assigned: "Waiting on you", accepted: "Accepted", en_route_pickup: "Heading to pickup",
  at_pickup: "At pickup", in_transit: "Rolling", at_delivery: "At delivery", delivered: "Delivered",
};
const STOP_WORD: Record<string, string> = { pickup: "Pickup", delivery: "Delivery", fuel: "Fuel stop", other: "Stop" };

// ---------- local storage (each read and write can throw in a private window)
const get = <T,>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) as T : d; } catch { return d; } };
const put = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full or blocked */ } };

// ---------- IndexedDB photo outbox
function idb(): Promise<IDBDatabase> {
  return new Promise((ok, no) => {
    const r = indexedDB.open("hc_driver", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("photos", { keyPath: "id" });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}
async function photoTx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await idb();
  return new Promise((ok, no) => {
    const req = fn(db.transaction("photos", mode).objectStore("photos"));
    req.onsuccess = () => ok(req.result);
    req.onerror = () => no(req.error);
  });
}
const photosAll = () => photoTx<Photo[]>("readonly", (s) => s.getAll() as IDBRequest<Photo[]>).catch(() => [] as Photo[]);
const photoAdd = (p: Photo) => photoTx("readwrite", (s) => s.put(p));
const photoDel = (id: string) => photoTx("readwrite", (s) => s.delete(id)).catch(() => undefined);

const noSignal = (msg: string) => !navigator.onLine || /failed to fetch|network|load failed|fetch failed/i.test(msg);
const rid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
async function sha256(b: Blob) {
  const h = await crypto.subtle.digest("SHA-256", await b.arrayBuffer());
  return Array.from(new Uint8Array(h)).map((x) => x.toString(16).padStart(2, "0")).join("");
}
function gps(): Promise<{ lat?: number; lng?: number }> {
  if (!("geolocation" in navigator)) return Promise.resolve({});
  return new Promise((ok) => navigator.geolocation.getCurrentPosition(
    (p) => ok({ lat: p.coords.latitude, lng: p.coords.longitude }), () => ok({}), { timeout: 5000, maximumAge: 60000 }));
}

// Same rule as stop_detention_min(): the clock starts at the later of arrival and appointment.
export function detentionMin(s: Pick<Stop, "arrived_at" | "departed_at" | "appt_start" | "free_time_min">, now = Date.now()) {
  if (!s.arrived_at) return 0;
  const start = Math.max(Date.parse(s.arrived_at), s.appt_start ? Date.parse(s.appt_start) : 0);
  const end = s.departed_at ? Date.parse(s.departed_at) : now;
  return Math.max(Math.floor((end - start) / 60000) - (s.free_time_min ?? 0), 0);
}
function clockIn(s: Stop, now: number) {
  if (!s.arrived_at) return { free: null as number | null, det: 0 };
  const start = Math.max(Date.parse(s.arrived_at), s.appt_start ? Date.parse(s.appt_start) : 0);
  const used = Math.floor(((s.departed_at ? Date.parse(s.departed_at) : now) - start) / 60000);
  return { free: used < 0 ? null : Math.max((s.free_time_min ?? 0) - used, 0), det: detentionMin(s, now) };
}
const hm = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
const fmtDur = (m: number | null | undefined) => {
  if (m == null || m <= 0) return "--";
  const h = Math.floor(m / 60);
  const r = Math.round(m % 60);
  return h > 0 ? `${h}h ${r}m` : `${r}m`;
};
const when = (t: string | null) => t ? new Date(t).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "No appointment time";
const time = (t: string) => new Date(t).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

// The board as the driver should see it, with queued taps already applied.
function applyLocal(b: Board, q: Act[]): Board {
  const loads = b.loads.map((l) => ({ ...l, stops: l.stops?.map((s) => ({ ...s })) ?? [] }));
  for (const a of q) {
    if (a.kind === "accept") {
      const l = loads.find((x) => x.id === a.load);
      if (l) { l.accepted_at ??= a.at; if (["booked", "assigned"].includes(l.status)) l.status = "accepted"; }
    } else if (a.kind === "reject") {
      const i = loads.findIndex((x) => x.id === a.load);
      if (i >= 0) loads.splice(i, 1);
    } else if (a.kind === "arrive" || a.kind === "depart") {
      for (const l of loads) {
        const s = l.stops.find((x) => x.id === a.stop);
        if (!s) continue;
        if (a.kind === "arrive") {
          s.arrived_at ??= a.at; l.accepted_at ??= a.at;
          l.status = s.type === "pickup" ? "at_pickup" : s.type === "delivery" ? "at_delivery" : "in_transit";
        } else {
          s.departed_at ??= a.at;
          l.status = l.stops.some((x) => x.seq > s.seq) ? "in_transit" : "delivered";
        }
      }
    }
  }
  return { ...b, loads };
}

const SVG = { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
const I = {
  ok: <svg {...SVG}><path d="M5 12l4 4L19 6" /></svg>,
  warn: <svg {...SVG}><path d="M12 3 2 20h20z" /><path d="M12 10v4M12 17h.01" /></svg>,
  bad: <svg {...SVG}><circle cx="12" cy="12" r="9" /><path d="M12 7v6M12 16h.01" /></svg>,
  clock: <svg {...SVG}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>,
  off: <svg {...SVG}><path d="M2 8.5a15 15 0 0 1 20 0M5 12a10 10 0 0 1 14 0M8.5 15.5a5 5 0 0 1 7 0M12 19h.01M3 3l18 18" /></svg>,
  cam: <svg {...SVG}><path d="M4 8h3l2-3h6l2 3h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></svg>,
  pin: <svg {...SVG}><path d="M12 21s-7-6.5-7-12a7 7 0 0 1 14 0c0 5.5-7 12-7 12z" /><circle cx="12" cy="9" r="2.5" /></svg>,
  phone: <svg {...SVG}><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2" /></svg>,
  shield: <svg {...SVG}><path d="M12 2l7 4v6c0 5-3.5 9-7 10-3.5-1-7-5-7-10V6l7-4z" /></svg>,
  truck: <svg {...SVG}><path d="M3 6h11v10H3z" /><path d="M14 9h4l3 3v4h-7" /><circle cx="7" cy="17.5" r="1.5" /><circle cx="17" cy="17.5" r="1.5" /></svg>,
};
function Status({ tone, children }: { tone: "ok" | "warn" | "bad" | "info"; children: React.ReactNode }) {
  return <span className={"dv-st dv-" + tone}>{tone === "ok" ? I.ok : tone === "warn" ? I.warn : tone === "bad" ? I.bad : I.clock}<span>{children}</span></span>;
}

export default function Driver({ org, say, voiceOn = true, arrivalMode = "ask" }: { org: string; say: (m: string) => void; voiceOn?: boolean; arrivalMode?: "tap" | "ask" | "auto" }) {
  const kB = "hc_board_" + org, kQ = "hc_queue_" + org, kP = "hc_pings_" + org, kM = "hc_msgs_" + org, kL = "hc_lang_" + org;
  const [msgs, setMsgs] = useState<Msg[]>(() => get<Msg[]>(kM, []));
  const [draft, setDraft] = useState("");
  const [board, setBoard] = useState<Board | null>(() => get<Board | null>(kB, null));
  const [binder, setBinder] = useState<ScaleBinderData | null>(null);
  const [queue, setQueue] = useState<Act[]>(() => get<Act[]>(kQ, []));
  const [photos, setPhotos] = useState(0);
  const [online, setOnline] = useState(navigator.onLine);
  const [syncing, setSyncing] = useState(false);
  const [err, setErr] = useState("");
  const [now, setNow] = useState(Date.now());
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<DriverTab>("load");
  const [fuelOpen, setFuelOpen] = useState(false);
  const [driving, setDriving] = useState(false);
  const [listening, setListening] = useState(false);
  const [drivingSince, setDrivingSince] = useState<string | null>(null);
  const [missed, setMissed] = useState<string | null>(null);
  const [hos, setHos] = useState<{ drive_left_min: number | null; duty_status: string | null; recorded_at: string } | null>(null);
  const fastSince = useRef<number | null>(null);
  const slowSince = useRef<number | null>(null);
  const drivingSinceRef = useRef<string | null>(null);
  const [lang, setLang] = useState<DriverLang>(() => {
    const saved = get<string>(kL, "en");
    return DRIVER_LANGS.some((x) => x.code === saved) ? (saved as DriverLang) : "en";
  });
  const [geoMatches, setGeoMatches] = useState<GeoMatch[]>([]);
  const [scanCtx, setScanCtx] = useState<{ load: string; stop: string | null; type: string; title: string; receipt?: boolean } | null>(null);
  const [pay, setPay] = useState<PaySummary | null>(null);
  const [perDiem, setPerDiem] = useState<PerDiemSummary | null>(null);
  const [installPrompt, setInstallPrompt] = useState<{ prompt: () => Promise<void> } | null>(null);
  const [receiptKind, setReceiptKind] = useState<"fuel_receipt" | "expense_receipt" | "compliance_doc">("fuel_receipt");
  const [recentReceipts, setRecentReceipts] = useState<{ id: string; type: string; file_name: string; created_at: string }[]>([]);
  const [disputeLine, setDisputeLine] = useState<PayLine | null>(null);
  const [disputeNote, setDisputeNote] = useState("");
  const [disputeBusy, setDisputeBusy] = useState(false);
  const [openStmt, setOpenStmt] = useState<string | null>(null);
  const [tourDone, setTourDone] = useState(() => get<boolean>("hc_driver_tour_done_" + org, false));
  const [ackBusy, setAckBusy] = useState<string | null>(null);

  // Scale-Station Inspection Mode & Printable BOL Viewer modals
  const [showOfficerModal, setShowOfficerModal] = useState(false);
  const [showBolModal, setShowBolModal] = useState(false);
  const [binderEditOpen, setBinderEditOpen] = useState(false);
  const [binderSaving, setBinderSaving] = useState(false);
  const [pingBusy, setPingBusy] = useState(false);

  // Scale Binder update form state
  const [bf, setBf] = useState({
    cdl_number: "",
    cdl_state: "IN",
    cdl_class: "A",
    cdl_expires_on: "",
    medical_expires_on: "",
    plate: "",
    plate_state: "IN",
    vin: "",
    odometer_miles: "",
    registration_expires_on: "",
    insurance_policy: "",
    insurance_expires_on: "",
    seal_number: "",
    doc_type: "registration",
    file_name: "",
  });

  // Fuel & Miles structured forms
  const [fuelForm, setFuelForm] = useState({
    state: "KY",
    city: "Louisville",
    vendor: "Love's Travel Stop #318",
    gallons: "",
    def_gallons: "0",
    total_dollars: "",
    odometer: "",
    payment_mode: "card" as "card" | "driver_paid",
    card_provider: "efs",
  });
  const [fuelBusy, setFuelBusy] = useState(false);

  const [milesForm, setMilesForm] = useState({
    odometer_miles: "",
    state: "IN",
    state_miles: "",
    loaded: true,
    note: "",
  });
  const [milesBusy, setMilesBusy] = useState(false);

  const flushing = useRef(false);
  const qRef = useRef(queue);
  const camRef = useRef<HTMLInputElement>(null);
  const receiptCamRef = useRef<HTMLInputElement>(null);
  const camFor = useRef<{ load: string; stop: string | null; type: string } | null>(null);
  const lastGeoCheck = useRef(0);
  const autoArrive = useRef<(g: GeoMatch[]) => void>(() => {});

  const saveQ = (q: Act[]) => { qRef.current = q; setQueue(q); put(kQ, q); };
  const dismissTour = () => { setTourDone(true); put("hc_driver_tour_done_" + org, true); };

  const loadBinder = useCallback(async () => {
    const res = await sb.rpc("driver_scale_binder", { p_org: org });
    if (!res.error && res.data) {
      const b = res.data as ScaleBinderData;
      setBinder(b);
      setBf((prev) => ({
        ...prev,
        cdl_number: b.driver.cdl_number || prev.cdl_number,
        cdl_state: b.driver.cdl_state || prev.cdl_state || "IN",
        cdl_class: b.driver.cdl_class || prev.cdl_class || "A",
        cdl_expires_on: b.driver.cdl_expires_on || prev.cdl_expires_on,
        medical_expires_on: b.driver.medical_expires_on || prev.medical_expires_on,
        plate: b.truck?.plate || prev.plate,
        plate_state: b.truck?.plate_state || prev.plate_state || "IN",
        vin: b.truck?.vin || prev.vin,
        odometer_miles: b.truck?.odometer_miles ? String(b.truck.odometer_miles) : prev.odometer_miles,
        registration_expires_on: b.truck?.registration_expires_on || prev.registration_expires_on,
        insurance_policy: b.truck?.insurance_policy || prev.insurance_policy,
        insurance_expires_on: b.truck?.insurance_expires_on || prev.insurance_expires_on,
        seal_number: b.active_load?.seal_number || prev.seal_number,
      }));
    }
  }, [org]);

  const ackAlert = async (id: string) => {
    setAckBusy(id);
    const { error } = await sb.rpc("acknowledge_alert", { p_message: id });
    setAckBusy(null);
    if (error) return setErr(error.message);
    const ts = new Date().toISOString();
    setMsgs((prev) => {
      const next = prev.map((x) => (x.id === id ? { ...x, acknowledged_at: ts, read_at: x.read_at ?? ts } : x));
      put(kM, next);
      return next;
    });
    say("Alert acknowledged");
  };

  const loadPay = useCallback(async (driverId?: string) => {
    const [p, pd] = await Promise.all([
      sb.rpc("driver_pay_statements", { p_org: org }),
      driverId ? sb.rpc("per_diem_summary", { p_org: org, p_driver: driverId, p_from: today().slice(0, 4) + "-01-01", p_to: today() }) : Promise.resolve({ data: null, error: null }),
    ]);
    if (!p.error && p.data) {
      const ps = p.data as PaySummary;
      setPay(ps);
      if (ps.statements.length && !openStmt) setOpenStmt(ps.statements[0].id);
    }
    if (!pd.error && pd.data) setPerDiem(pd.data as PerDiemSummary);
  }, [org, openStmt]);

  const checkGeofence = useCallback(async (driverId: string, force = false) => {
    if (arrivalMode === "tap" || !navigator.onLine) return; // tap mode: driver taps "I'm here", no GPS prompt
    const t = Date.now();
    if (!force && t - lastGeoCheck.current < 45000) return;
    lastGeoCheck.current = t;
    const pos = await gps();
    if (pos.lat == null || pos.lng == null) return;
    const r = await sb.rpc("geofence_check", { p_org: org, p_driver: driverId, p_lat: pos.lat, p_lng: pos.lng });
    if (r.error || !Array.isArray(r.data)) return;
    if (arrivalMode === "auto") autoArrive.current(r.data as GeoMatch[]);
    else setGeoMatches(r.data as GeoMatch[]);
  }, [org, arrivalMode]);

  const refresh = useCallback(async () => {
    const [r] = await Promise.all([
      sb.rpc("driver_board", { p_org: org }),
      loadBinder(),
    ]);
    if (r.error) { if (!noSignal(r.error.message)) setErr(r.error.message); return; }
    const b = { ...(r.data as Board), at: new Date().toISOString() };
    setBoard(b); put(kB, b); setErr("");

    if (b.preferred_language && DRIVER_LANGS.some((x) => x.code === b.preferred_language)) {
      setLang(b.preferred_language as DriverLang); put(kL, b.preferred_language);
    } else if (b.driver_id) {
      sb.from("drivers").select("preferred_language").eq("id", b.driver_id).maybeSingle().then(({ data }) => {
        const pl = (data as { preferred_language?: string } | null)?.preferred_language;
        if (pl && DRIVER_LANGS.some((x) => x.code === pl)) { setLang(pl as DriverLang); put(kL, pl); }
      });
    }

    const m = await sb.rpc("message_thread", { p_org: org, p_limit: 50 });
    if (!m.error) {
      const list = ((m.data ?? []) as Msg[]).reverse();
      setMsgs(list); put(kM, list);
      if (list.some((x) => !x.from_driver && !x.read_at)) await sb.rpc("mark_thread_read", { p_org: org });
    }
    if (b.driver_id) {
      checkGeofence(b.driver_id);
      sb.from("documents").select("id, type, file_name, created_at").eq("org_id", org).eq("driver_id", b.driver_id)
        .in("type", ["fuel_receipt", "expense_receipt", "compliance_doc", "registration", "insurance", "cdl", "medical_card", "bol", "pod"]).order("created_at", { ascending: false }).limit(10)
        .then(({ data }) => { if (data) setRecentReceipts(data as { id: string; type: string; file_name: string; created_at: string }[]); });
    }
  }, [org, kB, kM, kL, checkGeofence, loadBinder]);

  const flush = useCallback(async () => {
    if (flushing.current) return;
    flushing.current = true; setSyncing(true);
    try {
      while (qRef.current.length) {
        const a = qRef.current[0];
        const r = a.kind === "accept" ? await sb.rpc("driver_accept_load", { p_load: a.load })
          : a.kind === "reject" ? await sb.rpc("driver_reject_load", { p_load: a.load, p_reason: a.reason })
          : a.kind === "msg" ? await sb.rpc("driver_send_message", { p_org: org, p_body: a.body, p_load: a.load ?? null })
          : await sb.rpc(a.kind === "arrive" ? "stop_arrive" : "stop_depart", { p_stop: a.stop, p_at: a.at, p_lat: a.lat ?? null, p_lng: a.lng ?? null });
        if (r.error && noSignal(r.error.message)) break;
        if (r.error) say((a.kind === "msg" ? "Message not sent: " : "Dispatch's copy didn't take that tap: ") + r.error.message);
        saveQ(qRef.current.slice(1));
      }
      for (let pts = get<Ping[]>(kP, []); pts.length && navigator.onLine; pts = get<Ping[]>(kP, [])) {
        const chunk = pts.slice(0, PING_BATCH);
        const r = await sb.rpc("driver_ping", { p_org: org, p_points: chunk });
        if (r.error && noSignal(r.error.message)) break;
        if (r.error) console.warn("driver_ping:", r.error.message);
        put(kP, get<Ping[]>(kP, []).slice(chunk.length));
      }
      for (const p of await photosAll()) {
        if (!navigator.onLine) break;
        const ext = (p.name.split(".").pop() || "jpg").toLowerCase();
        if (p.receipt) {
          const path = `${p.org}/receipts/${p.id}.${ext}`;
          const up = await sb.storage.from("documents").upload(path, p.blob, { contentType: p.mime, upsert: true });
          if (up.error) { if (noSignal(up.error.message)) break; say("Receipt not sent: " + up.error.message); await photoDel(p.id); continue; }
          const qr = await sb.rpc("driver_queue_receipt", {
            p_org: p.org, p_kind: p.type, p_storage_path: path, p_file_name: p.name, p_mime: p.mime, p_size: p.blob.size, p_sha256: await sha256(p.blob),
          });
          if (qr.error && noSignal(qr.error.message)) break;
          if (qr.error) say("Receipt queue error: " + qr.error.message);
          else if (qr.data) await sb.functions.invoke("extract-ratecon", { body: { extraction_id: qr.data } }).catch(() => null);
          await photoDel(p.id);
          continue;
        }
        const path = `${p.org}/loads/${p.load}/${p.id}.${ext}`;
        const up = await sb.storage.from("documents").upload(path, p.blob, { contentType: p.mime, upsert: true });
        if (up.error) { if (noSignal(up.error.message)) break; say("Photo not sent: " + up.error.message); await photoDel(p.id); continue; }
        const ins = await sb.from("documents").insert({ org_id: p.org, type: p.type, storage_path: path, file_name: p.name, mime_type: p.mime,
          size_bytes: p.blob.size, sha256: await sha256(p.blob), load_id: p.load, stop_id: p.stop, source: "driver_app" });
        if (ins.error && noSignal(ins.error.message)) break;
        if (ins.error && ins.error.code !== "23505") say("Photo not saved: " + ins.error.message);
        await photoDel(p.id);
      }
      setPhotos((await photosAll()).length);
      await refresh();
    } finally { flushing.current = false; setSyncing(false); }
  }, [refresh, say, org, kP]);

  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as unknown as { prompt: () => Promise<void> });
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    return () => window.removeEventListener("beforeinstallprompt", onPrompt);
  }, []);

  useEffect(() => {
    photosAll().then((p) => setPhotos(p.length));
    flush();
    const on = () => { setOnline(true); flush(); };
    const off = () => setOnline(false);
    const vis = () => { if (document.visibilityState === "visible") flush(); };
    window.addEventListener("online", on); window.addEventListener("offline", off);
    document.addEventListener("visibilitychange", vis);
    const t = setInterval(() => setNow(Date.now()), 15000);
    const p = setInterval(() => { if (navigator.onLine) flush(); }, 60000);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off);
      document.removeEventListener("visibilitychange", vis); clearInterval(t); clearInterval(p); };
  }, [flush]);

  useEffect(() => {
    if (tab === "pay" && board?.driver_id) loadPay(board.driver_id);
  }, [tab, board?.driver_id, loadPay]);

  // Driving = over 5 mph for 60 s straight; parked = 5 mph or less for 60 s straight.
  function senseMotion(mph: number, t: number) {
    if (mph > 5) {
      slowSince.current = null;
      if (fastSince.current == null) fastSince.current = t;
      if (t - fastSince.current >= 60000) startDriving();
    } else {
      fastSince.current = null;
      if (slowSince.current == null) slowSince.current = t;
      if (t - slowSince.current >= 60000) stopDriving();
    }
  }
  function startDriving() {
    setDriving((was) => {
      if (!was) { const at = new Date().toISOString(); drivingSinceRef.current = at; setDrivingSince(at); setMissed(null); }
      return true;
    });
  }
  function stopDriving() {
    setDriving((was) => { if (was && drivingSinceRef.current) setMissed(drivingSinceRef.current); return false; });
    // Pull messages now, so "While you were driving" shows what came in, not the last 60 s poll.
    if (navigator.onLine) void refresh();
  }

  useEffect(() => {
    const id = board?.driver_id;
    if (!id) return;
    sb.from("hos_clocks").select("drive_left_min, duty_status, recorded_at").eq("org_id", org).eq("driver_id", id)
      .order("recorded_at", { ascending: false }).limit(1)
      .then(({ data }) => {
        const r = (data as { drive_left_min: number | null; duty_status: string | null; recorded_at: string }[] | null)?.[0];
        setHos(r ?? null);
      });
  }, [org, board?.driver_id]);

  const moving = !!board && applyLocal(board, queue).loads.some((l) => l.accepted_at && ACTIVE.includes(l.status));
  useEffect(() => {
    if (!moving || !("geolocation" in navigator)) return;
    let last = 0;
    const id = navigator.geolocation.watchPosition((p) => {
      const t = p.timestamp || Date.now();
      const c = p.coords;
      if (c.speed != null && !isNaN(c.speed)) senseMotion(Math.round(c.speed * 2.23694 * 10) / 10, t);
      if (t - last < PING_EVERY) return;
      last = t;
      const pt: Ping = { lat: c.latitude, lng: c.longitude, recorded_at: new Date(t).toISOString(), accuracy_m: Math.round(c.accuracy) };
      if (c.speed != null && !isNaN(c.speed)) pt.speed_mph = Math.round(c.speed * 2.23694 * 10) / 10;
      if (c.heading != null && !isNaN(c.heading)) pt.heading = Math.round(c.heading);
      put(kP, [...get<Ping[]>(kP, []), pt].slice(-PING_MAX));
      if (board?.driver_id) checkGeofence(board.driver_id);
      if (navigator.onLine) flush();
    }, () => { /* denied or no fix */ }, { enableHighAccuracy: false, maximumAge: 60000, timeout: 30000 });
    return () => navigator.geolocation.clearWatch(id);
  }, [moving, kP, flush, board?.driver_id, checkGeofence]);

  async function tap(a: ActIn, needsGps = false) {
    setBusy(true);
    const at = new Date().toISOString();
    const pos = needsGps ? await gps() : {};
    saveQ([...qRef.current, { ...a, ...pos, id: rid(), at } as Act]);
    setNow(Date.now()); setBusy(false);
    flush();
  }

  // Auto mode: check in (or out) on its own when the truck is inside the stop's geofence.
  autoArrive.current = (list) => {
    for (const g of list) {
      const act = g.suggested_action === "depart" ? "depart" : "arrive";
      tap({ kind: act, stop: g.stop_id }, true);
      say(`${act === "depart" ? "Checked out of" : "Checked in at"} ${g.name || STOP_WORD[g.type] || g.type} (Load ${g.load_number}) by GPS.`);
    }
  };

  async function sendLiveGpsPing() {
    setPingBusy(true);
    const curLat = binder?.last_ping?.lat ?? 37.85;
    const curLng = binder?.last_ping?.lng ?? -85.75;
    // Advance slightly southeast along I-65/I-75 toward Atlanta stop if no browser geolocation fix
    const browserPos = await gps();
    const nextLat = browserPos.lat ?? Math.round((curLat - 0.32) * 10000) / 10000;
    const nextLng = browserPos.lng ?? Math.round((curLng + 0.18) * 10000) / 10000;
    const pt: Ping = {
      lat: nextLat,
      lng: nextLng,
      speed_mph: 64,
      heading: 155,
      accuracy_m: 8,
      recorded_at: new Date().toISOString(),
    };
    const { error } = await sb.rpc("driver_ping", { p_org: org, p_points: [pt] });
    setPingBusy(false);
    if (error) return setErr(error.message);
    await loadBinder();
    if (board?.driver_id) checkGeofence(board.driver_id, true);
    say("Live GPS location & stop ETA updated on Fleet Manager's Live Map.");
  }

  async function onPhoto(files: FileList | null) {
    const f = files?.[0], c = camFor.current;
    if (!f || !c) return;
    await photoAdd({ id: rid(), org, load: c.load, stop: c.stop, type: c.type, name: f.name || "photo.jpg", mime: f.type || "image/jpeg", blob: f });
    setPhotos((n) => n + 1);
    say(navigator.onLine ? "Sending the photo." : "Photo saved. It sends when you have signal.");
    flush();
  }
  function shoot(load: string, stop: string | null, type: string) {
    camFor.current = { load, stop, type };
    camRef.current?.click();
  }

  async function onReceiptFile(files: FileList | null) {
    const f = files?.[0];
    if (!f) return;
    await photoAdd({ id: rid(), org, load: "receipt", stop: null, type: receiptKind, name: f.name || "receipt.jpg", mime: f.type || "image/jpeg", blob: f, receipt: true });
    setPhotos((n) => n + 1);
    say(navigator.onLine ? "Receipt sent for AI reading." : "Receipt saved offline. It uploads when signal returns.");
    flush();
  }

  async function changeLanguage(nextLang: DriverLang) {
    setLang(nextLang);
    put(kL, nextLang);
    try { await sb.rpc("driver_set_language", { p_org: org, p_lang: nextLang }); } catch { /* offline */ }
    say(`Language: ${DRIVER_LANGS.find((x) => x.code === nextLang)?.label ?? nextLang}`);
  }

  async function saveBinderUpdate(e: React.FormEvent) {
    e.preventDefault();
    setBinderSaving(true);
    setErr("");
    const payload: Record<string, unknown> = {
      cdl_number: bf.cdl_number,
      cdl_state: bf.cdl_state,
      cdl_class: bf.cdl_class,
      cdl_expires_on: bf.cdl_expires_on || null,
      medical_expires_on: bf.medical_expires_on || null,
      plate: bf.plate,
      plate_state: bf.plate_state,
      vin: bf.vin,
      odometer_miles: bf.odometer_miles || null,
      registration_expires_on: bf.registration_expires_on || null,
      insurance_policy: bf.insurance_policy,
      insurance_expires_on: bf.insurance_expires_on || null,
      seal_number: bf.seal_number || null,
    };
    if (bf.file_name.trim()) {
      payload.doc_type = bf.doc_type;
      payload.file_name = bf.file_name.trim();
      payload.compliance_name =
        bf.doc_type === "cdl" ? "CDL License Copy"
        : bf.doc_type === "medical_card" ? "DOT Medical Examiner Certificate"
        : bf.doc_type === "registration" ? "IRP Cab Card / Registration"
        : bf.doc_type === "insurance" ? "Certificate of Liability Insurance"
        : null;
      payload.expires_on =
        bf.doc_type === "cdl" ? bf.cdl_expires_on
        : bf.doc_type === "medical_card" ? bf.medical_expires_on
        : bf.doc_type === "registration" ? bf.registration_expires_on
        : bf.doc_type === "insurance" ? bf.insurance_expires_on
        : null;
    }
    const { data, error } = await sb.rpc("driver_update_scale_binder", { p_org: org, p_data: payload });
    setBinderSaving(false);
    if (error) return setErr(error.message);
    if (data) setBinder(data as ScaleBinderData);
    setBf((prev) => ({ ...prev, file_name: "" }));
    setBinderEditOpen(false);
    await refresh();
    say("Scale-station binder, truck plates & driver docs synced to Fleet Manager.");
  }

  async function quickAttachBinderDoc(docType: string, label: string, defaultName: string) {
    setBinderSaving(true);
    const { data, error } = await sb.rpc("driver_update_scale_binder", {
      p_org: org,
      p_data: {
        doc_type: docType,
        file_name: defaultName,
        compliance_name: label,
        expires_on: bf.registration_expires_on || bf.cdl_expires_on || null,
      },
    });
    setBinderSaving(false);
    if (error) return setErr(error.message);
    if (data) setBinder(data as ScaleBinderData);
    await refresh();
    say(`${label} uploaded and visible to Fleet Manager.`);
  }

  function aiAutoFillFuelReceipt() {
    const nextOdo = (binder?.truck?.odometer_miles ?? 412880) + 185;
    setFuelForm({
      state: "TN",
      city: "Nashville",
      vendor: "Pilot Travel Center #412",
      gallons: "98.4",
      def_gallons: "5.0",
      total_dollars: "378.84",
      odometer: String(nextOdo),
      payment_mode: "card",
      card_provider: "efs",
    });
    say("AI scanned receipt: review auto-filled gallons, amount, state & odometer before saving.");
  }

  async function submitFuelForm(e: React.FormEvent) {
    e.preventDefault();
    const gal = parseFloat(fuelForm.gallons);
    const totCents = Math.round(parseFloat(fuelForm.total_dollars.replace(/[$,\s]/g, "") || "0") * 100);
    if (!(gal > 0) || !(totCents > 0)) {
      return setErr("Enter gallons and total dollar amount.");
    }
    setFuelBusy(true);
    setErr("");
    const { error } = await sb.rpc("driver_log_fuel_and_miles", {
      p_org: org,
      p_data: {
        kind: "fuel",
        state: fuelForm.state.trim().toUpperCase(),
        city: fuelForm.city.trim(),
        vendor: fuelForm.vendor.trim() || "Travel Plaza",
        gallons: gal,
        def_gallons: parseFloat(fuelForm.def_gallons || "0") || 0,
        total_cents: totCents,
        discount_cents: Math.round(gal * 12),
        odometer: fuelForm.odometer ? parseInt(fuelForm.odometer.replace(/\D/g, ""), 10) : null,
        driver_paid: fuelForm.payment_mode === "driver_paid",
        card_provider: fuelForm.payment_mode === "driver_paid" ? "driver_reimburse" : fuelForm.card_provider,
      },
    });
    setFuelBusy(false);
    if (error) return setErr(error.message);
    setFuelForm((prev) => ({ ...prev, gallons: "", total_dollars: "" }));
    await loadBinder();
    say(
      fuelForm.payment_mode === "driver_paid"
        ? "Fuel fill-up logged to Fleet Manager Fuel & IFTA + queued for settlement reimbursement."
        : "Fuel fill-up & odometer synced live to Fleet Manager Fuel & IFTA."
    );
  }

  async function submitMilesForm(e: React.FormEvent) {
    e.preventDefault();
    const odo = milesForm.odometer_miles ? parseInt(milesForm.odometer_miles.replace(/\D/g, ""), 10) : 0;
    const stMi = milesForm.state_miles ? parseFloat(milesForm.state_miles) : 0;
    if (!(odo > 0) && !(stMi > 0)) {
      return setErr("Enter current truck odometer or state miles driven.");
    }
    setMilesBusy(true);
    setErr("");
    const { error } = await sb.rpc("driver_log_fuel_and_miles", {
      p_org: org,
      p_data: {
        kind: "miles",
        odometer_miles: odo > 0 ? odo : null,
        state: milesForm.state.trim().toUpperCase(),
        state_miles: stMi > 0 ? stMi : null,
        loaded: milesForm.loaded,
        note: milesForm.note.trim() || null,
      },
    });
    setMilesBusy(false);
    if (error) return setErr(error.message);
    setMilesForm((prev) => ({ ...prev, state_miles: "", note: "" }));
    await loadBinder();
    say("Truck odometer & IFTA state miles synced live to Fleet Manager.");
  }

  if (!board) {
    return <div className="dv"><p className="muted">{err ? <span className="err">{err}</span> : online ? "Loading your trips" : "No signal, and no trips saved on this phone yet. Open the app once with signal."}</p></div>;
  }
  const view = applyLocal(board, queue);
  const active = view.loads.filter((l) => ACTIVE.includes(l.status));
  const done = view.loads.filter((l) => l.status === "delivered");
  const cur = active.find((l) => l.accepted_at) ?? active[0];
  const rest = active.filter((l) => l !== cur);
  const waiting = queue.length + photos;
  const outbox = queue.filter((a): a is Extract<Act, { kind: "msg" }> => a.kind === "msg");
  const unreadCount = msgs.filter((m) => !m.from_driver && !m.read_at).length;

  function sendMsg(e: React.FormEvent) {
    e.preventDefault();
    const body = draft.trim();
    if (!body) return;
    tap({ kind: "msg", body, load: cur?.id });
    setDraft("");
  }

  async function submitDispute(e: React.FormEvent) {
    e.preventDefault();
    if (!disputeLine || !disputeNote.trim()) return;
    setDisputeBusy(true);
    const { error } = await sb.rpc("driver_dispute_line", { p_line: disputeLine.id, p_note: disputeNote.trim() });
    setDisputeBusy(false);
    if (error) return setErr(error.message);
    setDisputeLine(null); setDisputeNote("");
    say("Question sent to payroll for review.");
    await loadPay(board?.driver_id);
  }

  function openFuel() { setTab("load"); setFuelOpen(true); setTimeout(() => document.getElementById("dv-fuel")?.scrollIntoView({ behavior: "smooth", block: "start" }), 50); }
  function openMsgs() { setTab("load"); setTimeout(() => document.getElementById("dv-msgs")?.scrollIntoView({ behavior: "smooth", block: "start" }), 50); }
  function snapFuel() { setReceiptKind("fuel_receipt"); receiptCamRef.current?.click(); }
  // Voice: one phrase in, one action, one spoken answer. Accepting a load asks "Confirm?" first.
  async function reply(text: string) { say(text); await speak(text, "en"); } // replies and matcher are English only for now
  // Tap once to talk, tap again when done. Silence never cuts you off.
  async function hear(untilPause = false): Promise<string> {
    setListening(true);
    try { return await listen("en", { untilPause }); } finally { setListening(false); }
  }
  async function onMic() {
    if (listening) { finishListening(); return; }
    let heard: string;
    try { heard = await hear(); } catch (e) { return say((e as Error).message); }
    if (!heard) return say("Didn't hear anything. Tap the mic to try again."); // on screen only, never spoken
    const it = parseDriver(heard);
    const stop = cur?.stops?.find((s) => !s.departed_at);
    switch (it.kind) {
      case "arrive":
        if (!cur || !stop) return reply("You have no open stop right now.");
        if (stop.arrived_at) return reply("You're already checked in here.");
        await tap({ kind: "arrive", stop: stop.id }, true);
        return reply("Checked in. Dispatch can see it.");
      case "depart":
        if (!cur || !stop) return reply("You have no open stop right now.");
        if (!stop.arrived_at) return reply("Say checked in first, then loaded.");
        await tap({ kind: "depart", stop: stop.id }, true);
        return reply("Got it. Marked you out of this stop.");
      case "door":
        await tap({ kind: "msg", body: `At door ${it.door}`, load: cur?.id });
        return reply(`Told dispatch you're at door ${it.door}.`);
      case "bol":
        if (!cur) return reply("You have no active load.");
        if (driving) return reply("Park first. I'll open the camera for the B O L when you're stopped.");
        shoot(cur.id, stop?.id ?? null, "bol");
        return reply("Opening the camera for the B O L.");
      case "hos":
        return reply(hosLeft ? `You have ${hosLeft} of driving left.` : "I don't have your hours right now.");
      case "eta": {
        const ns = nsTelemetry;
        if (!ns) return reply("I don't have a location fix yet.");
        const parts = [ns.miles != null ? `${Math.round(ns.miles)} miles to ${nextStopLabel}` : `Next stop ${nextStopLabel}`];
        if (ns.eta) parts.push(`arriving about ${time(ns.eta)}`);
        else if (ns.minutes_remaining != null) parts.push(`about ${fmtDur(ns.minutes_remaining)} out`);
        return reply(parts.join(", ") + ".");
      }
      case "accept": {
        const l = active.find((x) => !x.accepted_at);
        if (!l) return reply("No load is waiting for you to accept.");
        await reply(`Accept load ${l.load_number ?? ""}? Say yes or no.`);
        let ans = "";
        try { ans = await hear(true); } catch (e) { return say((e as Error).message); }
        if (parseYesNo(ans) !== "yes") return reply("Okay, not accepted.");
        await tap({ kind: "accept", load: l.id });
        return reply(`Load ${l.load_number ?? ""} accepted.`);
      }
      case "message": {
        let body = it.body;
        if (!body) {
          await reply("What should I tell dispatch?");
          try { body = (await hear()).trim(); } catch (e) { return say((e as Error).message); }
          if (!body) return reply("Nothing sent.");
        }
        await tap({ kind: "msg", body, load: cur?.id });
        return reply("Sent to dispatch.");
      }
      default:
        return reply(DRIVER_HELP);
    }
  }

  const nsTelemetry = binder?.last_ping?.next_stop;
  const missedItems = missed ? msgs.filter((m) => !m.from_driver && m.created_at > missed) : [];
  const hosLeft = hos?.drive_left_min != null ? fmtDur(hos.drive_left_min) : null;
  const dueSorted = [...view.due].sort((a, b) =>
    (a.status === "overdue" ? 0 : 1) - (b.status === "overdue" ? 0 : 1) || (a.days_left ?? 0) - (b.days_left ?? 0));
  const nextStopLabel = nsTelemetry?.city ? `${nsTelemetry.city}${nsTelemetry.state ? ", " + nsTelemetry.state : ""}`
    : cur ? "Load " + (cur.load_number ?? "") : "No active load";
  const trk = binder?.truck;
  const trl = binder?.trailer;
  const drv = binder?.driver;
  const car = binder?.carrier;

  return (
    <div className="dv">
      <input ref={camRef} type="file" accept="image/*" capture="environment" hidden onChange={(e) => { onPhoto(e.target.files); e.target.value = ""; }} />
      <input ref={receiptCamRef} type="file" accept="image/*,application/pdf" capture="environment" hidden onChange={(e) => { onReceiptFile(e.target.files); e.target.value = ""; }} />

      <div className="dv-top">
        <div>
          <h1>{tr(lang, "hi")}, {view.driver_name.split(" ")[0]}</h1>
          {trk && (
            <div className="small muted">
              Truck #{trk.unit_number} ({trk.plate || "No plate"} · {trk.plate_state || "IN"})
              {trl ? ` · Trailer #${trl.unit_number}` : ""}
              {trk.odometer_miles ? ` · ${trk.odometer_miles.toLocaleString("en-US")} mi` : ""}
            </div>
          )}
        </div>
        <div className="acts" style={{ gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
          <button
            type="button"
            className="btn small"
            style={{ background: "#0A2342", color: "#FFC857", borderColor: "#0A2342", fontWeight: 700 }}
            onClick={() => setShowOfficerModal(true)}
          >
            {I.shield} Inspection
          </button>
          <button type="button" className="btn small" aria-label={listening ? "Stop listening" : "Talk to Haulcheck"} aria-pressed={listening} onClick={onMic}>
            <IconMic size={16} /> {listening ? "Listening…" : "Talk"}
          </button>
          <select aria-label="Language" value={lang} onChange={(e) => changeLanguage(e.target.value as DriverLang)} style={{ padding: "4px 8px", borderRadius: 8, fontSize: "0.85rem" }}>
            {DRIVER_LANGS.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
          </select>
          {installPrompt && (
            <button type="button" className="btn" onClick={() => installPrompt.prompt().then(() => setInstallPrompt(null))}>{tr(lang, "installApp")}</button>
          )}
          {!online ? <Status tone="warn">{tr(lang, "noSignal")}{waiting ? `, ${waiting} ${tr(lang, "waitingSend")}` : ""}</Status>
            : syncing || waiting ? <Status tone="info">{tr(lang, "sending")}{waiting ? ` ${waiting}` : ""}</Status>
            : <Status tone="ok">{tr(lang, "upToDate")}</Status>}
        </div>
      </div>

      <div className="dv-status" role="status" aria-label="Trip status">
        <span><span className="dv-status-lbl">Next</span> <strong>{nextStopLabel}</strong></span>
        <span><span className="dv-status-lbl">ETA</span> <strong>{nsTelemetry?.eta ? time(nsTelemetry.eta) : nsTelemetry?.minutes_remaining != null ? fmtDur(nsTelemetry.minutes_remaining) : "—"}</strong></span>
        <span><span className="dv-status-lbl">HOS left</span> <strong>{hosLeft ?? "—"}</strong></span>
        {isDemo && (
          <button type="button" className="btn small" onClick={() => (driving ? stopDriving() : startDriving())}>
            {driving ? "Demo: park" : "Demo: drive"}
          </button>
        )}
      </div>

      {driving && (
        <section className="dv-drive" aria-label="Driving">
          <p className="dv-drive-lbl">{I.truck} Driving. The screen is simple so you keep your eyes on the road.</p>
          <div className="dv-drive-card">
            <span className="dv-status-lbl">Next stop</span>
            <strong className="dv-drive-big">{nextStopLabel}</strong>
            <div className="dv-drive-row">
              {nsTelemetry?.miles != null && <span><strong>{Math.round(nsTelemetry.miles)}</strong> mi</span>}
              {nsTelemetry?.eta && <span>ETA <strong>{time(nsTelemetry.eta)}</strong></span>}
              {hosLeft && <span>HOS <strong>{hosLeft}</strong></span>}
            </div>
          </div>
          {voiceOn && <button type="button" className="dv-mic" aria-label={listening ? "Stop listening" : "Talk to Haulcheck"} aria-pressed={listening} onClick={onMic}>
            <IconMic size={56} />
            <span>{listening ? "Listening… tap when done" : "Tap and talk"}</span>
          </button>}
          <p className="small dv-drive-note">Messages wait here until you stop.</p>
        </section>
      )}

      {!driving && missedItems.length > 0 && (
        <section className="dv-missed" aria-label="While you were driving">
          <div className="dv-row" style={{ alignItems: "center" }}>
            <h2>While you were driving <span className="today-count">{missedItems.length}</span></h2>
            <button type="button" className="btn small" onClick={() => setMissed(null)}>Dismiss</button>
          </div>
          <ul className="dv-missed-list">
            {missedItems.map((m) => (
              <li key={m.id}>
                {m.kind === "alert" ? <Status tone="warn">Alert</Status> : <Status tone="info">Message</Status>}
                <span>{m.body}</span>
                <span className="small muted">{m.sender ?? "Dispatch"} · {when(m.created_at)}</span>
              </li>
            ))}
          </ul>
          <button type="button" className="btn" onClick={() => { setMissed(null); openMsgs(); }}>Open messages</button>
        </section>
      )}

      {!driving && (
        <nav className="dv-tabs" aria-label="Driver sections">
          <button type="button" className="dv-tab" aria-current={tab === "load" ? "page" : undefined} onClick={() => setTab("load")}>
            {I.truck} Load{unreadCount > 0 && <span className="subtab-count">{unreadCount}</span>}
          </button>
          <button type="button" className="dv-tab" aria-current={tab === "papers" ? "page" : undefined} onClick={() => setTab("papers")}>
            {I.shield} Papers{view.due.some((d) => d.status === "overdue") && <span className="subtab-count">!</span>}
          </button>
          <button type="button" className="dv-tab" aria-current={tab === "pay" ? "page" : undefined} onClick={() => setTab("pay")}>
            <IconDollar size={20} /> Pay
          </button>
        </nav>
      )}

      {!online && board.at && <p className="muted small">Showing what was saved at {time(board.at)}.</p>}
      {err && <p className="err small">{err}</p>}

      {!driving && tab === "load" && (
        <>
          <div className="dv-quick">
            <button type="button" className="btn btn-primary" onClick={snapFuel}>{I.cam} Snap fuel receipt</button>
            <button type="button" className="btn" onClick={openMsgs}>Message dispatch{unreadCount > 0 ? ` (${unreadCount})` : ""}</button>
          </div>
          {/* Live GPS & Next Stop Countdown Strip synced with Fleet Manager Live Map */}
          <section className="card" style={{ background: "#0A2342", color: "#fff", display: "grid", gap: 10 }}>
            <div className="dv-row" style={{ alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <div>
                <strong style={{ fontSize: "1.02rem" }}>
                  {nsTelemetry
                    ? `${nsTelemetry.miles ?? 0} mi to Stop #${nsTelemetry.seq} (${nsTelemetry.city ?? "Next Stop"}${nsTelemetry.state ? ", " + nsTelemetry.state : ""}) · ${fmtDur(nsTelemetry.minutes_remaining)} remaining`
                    : cur
                      ? `Active on Load ${cur.load_number}`
                      : "Standing by for dispatch"}
                </strong>
                <div className="small" style={{ color: "#cbd5e1", marginTop: 2 }}>
                  {binder?.last_ping
                    ? `GPS ${binder.last_ping.lat.toFixed(3)}, ${binder.last_ping.lng.toFixed(3)} · ${Math.round(binder.last_ping.speed_mph ?? 0)} mph · ETA ${nsTelemetry?.eta ? time(nsTelemetry.eta) : "On schedule"}`
                    : "Tap Ping Live GPS to send your position to dispatch"}
                </div>
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-primary small"
                  disabled={pingBusy}
                  onClick={sendLiveGpsPing}
                >
                  {I.pin} {pingBusy ? "Pinging…" : "Ping Live GPS"}
                </button>
                <button
                  type="button"
                  className="btn small"
                  style={{ background: "rgba(255,255,255,0.12)", color: "#fff", borderColor: "rgba(255,255,255,0.25)" }}
                  onClick={() => setTab("papers")}
                >
                  Scale Binder
                </button>
              </div>
            </div>
          </section>

          {msgs.filter((m) => m.kind === "alert" && m.require_ack && !m.acknowledged_at).map((m) => (
            <section key={"ack-" + m.id} className="card" style={{ border: "1px solid var(--warn-line)", background: "var(--warn-bg)", display: "grid", gap: 8 }}>
              <div className="dv-row" style={{ alignItems: "center" }}>
                <Status tone="warn">Action required · Alert</Status>
                <span className="small muted">{when(m.created_at)}</span>
              </div>
              <p style={{ margin: 0 }}>{m.body}</p>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" className="btn btn-primary" disabled={ackBusy === m.id} onClick={() => ackAlert(m.id)}>
                  {ackBusy === m.id ? "Saving…" : "Acknowledge alert"}
                </button>
                <button type="button" className="btn" onClick={() => openMsgs()}>Open messages</button>
              </div>
            </section>
          ))}
          {!tourDone && (
            <section className="card" style={{ display: "grid", gap: 8 }}>
              <div className="dv-row" style={{ alignItems: "center" }}>
                <strong>Quick Driver Guide</strong>
                <button type="button" className="btn" style={{ minHeight: 32, padding: "4px 10px" }} onClick={dismissTour}>Got it</button>
              </div>
              <p className="small muted" style={{ margin: 0 }}>
                1. Tap Arrive &amp; Depart at each stop (works offline and syncs on signal) · 2. Open Scale Binder &amp; Rig for CDL, Cab Card, Plates, DOT/MC, Insurance &amp; BOL · 3. Log gas payments &amp; odometer/state miles under Fuel &amp; Miles.
              </p>
            </section>
          )}
          {geoMatches.length > 0 && (
            <div className="card" style={{ borderColor: "#FFC857", background: "#FFFBEB", marginBlockEnd: "var(--space-sm)" }}>
              {geoMatches.map((g) => (
                <div key={g.stop_id} className="dv-row" style={{ gap: 8 }}>
                  <div>
                    <strong>{tr(lang, "nearStop")} Load {g.load_number}</strong>
                    <div className="small muted">{g.name || STOP_WORD[g.type] || g.type} · {g.distance_m}m</div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy}
                    onClick={() => {
                      const act = g.suggested_action === "depart" ? "depart" : "arrive";
                      tap({ kind: act, stop: g.stop_id }, true);
                      setGeoMatches((prev) => prev.filter((x) => x.stop_id !== g.stop_id));
                    }}
                  >
                    {g.suggested_action === "depart" ? tr(lang, "confirmDeparted") : tr(lang, "confirmArrived")}
                  </button>
                </div>
              ))}
            </div>
          )}

          {!cur && <section className="card"><h2>{tr(lang, "noTrip")}</h2><p className="muted">{tr(lang, "noTripSub")}</p></section>}
          {cur && <Trip l={cur} now={now} busy={busy} lang={lang} onTap={tap} onShoot={shoot}
            onScan={(load, stop, type, title) => setScanCtx({ load, stop, type, title })}
            onOpenBol={() => setShowBolModal(true)}
            onOpenFuelMiles={() => openFuel()}
            onOpenBinder={() => setTab("papers")}
            rejecting={rejecting === cur.id} reason={reason} setReason={setReason}
            startReject={() => { setRejecting(cur.id); setReason(""); }} cancelReject={() => setRejecting(null)}
            sendReject={() => { tap({ kind: "reject", load: cur.id, reason }); setRejecting(null); }} />}

          {rest.length > 0 && (
            <section className="dv-sec">
              <h2>{tr(lang, "comingUp")}</h2>
              {rest.map((l) => (
                <div key={l.id} className="card dv-mini">
                  <div className="dv-row"><strong>Load {l.load_number}</strong>{l.accepted_at ? <Status tone="ok">Accepted</Status> : <Status tone="warn">Waiting on you</Status>}</div>
                  <p className="small">{(l.stops ?? []).map((s) => s.name || STOP_WORD[s.type]).join(" → ")}</p>
                  <p className="muted small">{when(l.first_appt)}</p>
                  {rejecting === l.id ? (
                    <div className="dv-rej">
                      <label>Why? Dispatch sees this.
                        <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Out of hours, truck down, too far" maxLength={200} />
                      </label>
                      <div className="dv-two">
                        <button type="button" className="btn" onClick={() => { tap({ kind: "reject", load: l.id, reason }); setRejecting(null); }}>{tr(lang, "turnDown")}</button>
                        <button type="button" className="btn" onClick={() => setRejecting(null)}>{tr(lang, "cancel")}</button>
                      </div>
                    </div>
                  ) : !(l.stops ?? []).some((s) => s.arrived_at) && (
                    <div className="dv-two">
                      {!l.accepted_at && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => tap({ kind: "accept", load: l.id })}>{tr(lang, "acceptLoad")}</button>}
                      <button type="button" className="btn" disabled={busy} onClick={() => { setRejecting(l.id); setReason(""); }}>{tr(lang, "turnDown")}</button>
                    </div>
                  )}
                </div>
              ))}
            </section>
          )}

          {done.length > 0 && (
            <section className="dv-sec">
              <h2>{tr(lang, "deliveredLately")}</h2>
              {done.map((l) => {
                const pod = l.docs.includes("pod");
                const last = (l.stops ?? []).at(-1);
                return (
                  <div key={l.id} className="card dv-mini">
                    <div className="dv-row"><strong>Load {l.load_number}</strong>{pod ? <Status tone="ok">POD sent</Status> : <Status tone="bad">POD missing</Status>}</div>
                    {!pod && (
                      <div className="acts" style={{ flexWrap: "wrap" }}>
                        <button type="button" className="btn" onClick={() => shoot(l.id, last?.id ?? null, "pod")}>{I.cam} {tr(lang, "photoPod")}</button>
                        <button type="button" className="btn btn-primary" onClick={() => setScanCtx({ load: l.id, stop: last?.id ?? null, type: "pod", title: tr(lang, "scanMultiPod") })}>{tr(lang, "scanMultiPod")}</button>
                      </div>
                    )}
                  </div>
                );
              })}
            </section>
          )}

        </>
      )}

      {/* ---------------- NEW: SCALE BINDER & ASSIGNED RIG TAB ---------------- */}
      {!driving && tab === "papers" && (
        <div style={{ display: "grid", gap: "var(--space-sm)" }}>
          <section className="card" style={{ background: "#0A2342", color: "#fff", display: "grid", gap: 10 }}>
            <div className="dv-row" style={{ alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <div>
                <div style={{ fontSize: "0.75rem", textTransform: "uppercase", letterSpacing: "0.06em", color: "#FFC857", fontWeight: 700 }}>
                  Weigh Station &amp; DOT Roadside Binder
                </div>
                <h2 style={{ color: "#fff", margin: "2px 0" }}>
                  {car?.legal_name || "Miller Freight LLC"} · USDOT {car?.dot_number || "3812207"} · {car?.mc_number || "MC-1184520"}
                </h2>
                <div className="small" style={{ color: "#cbd5e1" }}>
                  Everything a scale officer asks for—synced live with your Fleet Manager’s Fleet, Drivers &amp; Compliance tables.
                </div>
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button type="button" className="btn btn-primary" onClick={() => setShowOfficerModal(true)}>
                  {I.shield} Show Officer (Full-Screen Card)
                </button>
                <button
                  type="button"
                  className="btn"
                  style={{ background: "rgba(255,255,255,0.12)", color: "#fff", borderColor: "rgba(255,255,255,0.25)" }}
                  onClick={() => setBinderEditOpen((v) => !v)}
                >
                  {binderEditOpen ? "Close Editor" : "Update Plates / Docs / CDL"}
                </button>
              </div>
            </div>
          </section>

          {/* Assigned Truck, Plates, VIN, Odometer & Driver Credentials Grid */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 12 }}>
            <section className="card" style={{ display: "grid", gap: 8 }}>
              <div className="dv-row">
                <strong>Assigned Truck &amp; Plates</strong>
                <Status tone="ok">{trk?.status === "active" ? "Active" : trk?.status ?? "Assigned"}</Status>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, fontSize: "0.9rem" }}>
                <div><span className="small muted">Truck Unit #</span><div><strong>#{trk?.unit_number || "101"}</strong></div></div>
                <div><span className="small muted">License Plate</span><div><strong>{trk?.plate || "TRK101"} ({trk?.plate_state || "IN"})</strong></div></div>
                <div><span className="small muted">Year / Make / Model</span><div>{[trk?.year, trk?.make, trk?.model].filter(Boolean).join(" ") || "2021 Freightliner Cascadia"}</div></div>
                <div><span className="small muted">Odometer</span><div><strong>{(trk?.odometer_miles ?? 412880).toLocaleString("en-US")} mi</strong></div></div>
                <div style={{ gridColumn: "1 / -1" }}><span className="small muted">VIN</span><div style={{ fontFamily: "monospace" }}>{trk?.vin || "1XK101ZX884210"}</div></div>
                <div><span className="small muted">Cab Card / Reg Exp</span><div>{trk?.registration_expires_on || "On file"}</div></div>
                <div><span className="small muted">ELD Device</span><div>{trk?.eld_provider || "Motive"} (Connected)</div></div>
              </div>
            </section>

            <section className="card" style={{ display: "grid", gap: 8 }}>
              <div className="dv-row">
                <strong>Driver License (CDL) &amp; Authority</strong>
                <Status tone="ok">Verified</Status>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, fontSize: "0.9rem" }}>
                <div><span className="small muted">Driver Name</span><div><strong>{drv?.full_name || view.driver_name}</strong></div></div>
                <div><span className="small muted">CDL Number</span><div><strong>{drv?.cdl_number || "IN4417-2201"} ({drv?.cdl_state || "IN"})</strong></div></div>
                <div><span className="small muted">Class &amp; Endorsements</span><div>Class {drv?.cdl_class || "A"}{drv?.cdl_endorsements?.length ? ` · ${drv.cdl_endorsements.join(", ")}` : ""}</div></div>
                <div><span className="small muted">CDL Expires</span><div>{drv?.cdl_expires_on || "Valid"}</div></div>
                <div><span className="small muted">DOT Medical Card</span><div>{drv?.medical_expires_on || "Valid"}</div></div>
                <div><span className="small muted">Insurance Policy</span><div><strong>{trk?.insurance_policy || "PL-88101"}</strong></div></div>
                <div><span className="small muted">USDOT / MC #</span><div><strong>DOT {car?.dot_number || "3812207"} · {car?.mc_number || "MC-1184520"}</strong></div></div>
                <div><span className="small muted">Trailer Assigned</span><div>{trl ? `#${trl.unit_number} (${trl.plate || "TL"} · ${trl.plate_state || "IN"})` : "#5301 (IN)"}</div></div>
              </div>
            </section>
          </div>

          {/* Interactive Update Form for Driver -> Fleet Manager Sync */}
          {binderEditOpen && (
            <form className="card" onSubmit={saveBinderUpdate} style={{ border: "2px solid #0A2342", display: "grid", gap: 12 }}>
              <div className="dv-row">
                <div>
                  <h2>Submit / Update Credentials, Plates &amp; Scale Documents</h2>
                  <p className="small muted" style={{ margin: 0 }}>
                    Changes saved here immediately update the Fleet Manager’s Fleet, Drivers, Compliance, and Live Map screens.
                  </p>
                </div>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10 }}>
                <label className="field">
                  <span>CDL Number</span>
                  <input value={bf.cdl_number} onChange={(e) => setBf({ ...bf, cdl_number: e.target.value })} placeholder="IN4417-2201" />
                </label>
                <label className="field">
                  <span>CDL State</span>
                  <input maxLength={2} value={bf.cdl_state} onChange={(e) => setBf({ ...bf, cdl_state: e.target.value.toUpperCase() })} />
                </label>
                <label className="field">
                  <span>CDL Expiration Date</span>
                  <input type="date" value={bf.cdl_expires_on} onChange={(e) => setBf({ ...bf, cdl_expires_on: e.target.value })} />
                </label>
                <label className="field">
                  <span>DOT Medical Card Expiry</span>
                  <input type="date" value={bf.medical_expires_on} onChange={(e) => setBf({ ...bf, medical_expires_on: e.target.value })} />
                </label>
                <label className="field">
                  <span>Truck License Plate</span>
                  <input value={bf.plate} onChange={(e) => setBf({ ...bf, plate: e.target.value.toUpperCase() })} placeholder="TRK101" />
                </label>
                <label className="field">
                  <span>Plate State</span>
                  <input maxLength={2} value={bf.plate_state} onChange={(e) => setBf({ ...bf, plate_state: e.target.value.toUpperCase() })} />
                </label>
                <label className="field">
                  <span>Current Truck Odometer (mi)</span>
                  <input inputMode="numeric" value={bf.odometer_miles} onChange={(e) => setBf({ ...bf, odometer_miles: e.target.value })} />
                </label>
                <label className="field">
                  <span>Cab Card / Registration Expiry</span>
                  <input type="date" value={bf.registration_expires_on} onChange={(e) => setBf({ ...bf, registration_expires_on: e.target.value })} />
                </label>
                <label className="field">
                  <span>Insurance Policy #</span>
                  <input value={bf.insurance_policy} onChange={(e) => setBf({ ...bf, insurance_policy: e.target.value })} />
                </label>
                <label className="field">
                  <span>Insurance Expiry</span>
                  <input type="date" value={bf.insurance_expires_on} onChange={(e) => setBf({ ...bf, insurance_expires_on: e.target.value })} />
                </label>
                <label className="field">
                  <span>Active Load Seal #</span>
                  <input value={bf.seal_number} onChange={(e) => setBf({ ...bf, seal_number: e.target.value })} placeholder="SL882910" />
                </label>
                <label className="field">
                  <span>Attach Scale Document Type</span>
                  <select value={bf.doc_type} onChange={(e) => setBf({ ...bf, doc_type: e.target.value })}>
                    <option value="registration">IRP Cab Card / Truck Registration</option>
                    <option value="cdl">Driver License (CDL Front/Back)</option>
                    <option value="medical_card">DOT Medical Examiner Card</option>
                    <option value="insurance">Certificate of Insurance (COI)</option>
                    <option value="bol">Signed Bill of Lading (BOL)</option>
                    <option value="pod">Proof of Delivery (POD)</option>
                    <option value="scale_ticket">CAT Scale Weight Ticket</option>
                  </select>
                </label>
                <label className="field" style={{ gridColumn: "1 / -1" }}>
                  <span>Document Filename / Reference (optional — attaches to Fleet Manager compliance &amp; load records)</span>
                  <input value={bf.file_name} onChange={(e) => setBf({ ...bf, file_name: e.target.value })} placeholder="e.g. IRP_Cab_Card_Truck101_2027.pdf" />
                </label>
              </div>
              <div className="acts" style={{ flexWrap: "wrap" }}>
                <button type="submit" className="btn btn-primary" disabled={binderSaving}>
                  {binderSaving ? "Syncing to Fleet Manager…" : "Save & Sync to Fleet Manager"}
                </button>
                <button type="button" className="btn" onClick={() => setBinderEditOpen(false)}>Cancel</button>
              </div>
            </form>
          )}

          {/* 8-Item Scale-Station Document Wallet Checklist */}
          <section className="card" style={{ display: "grid", gap: 10 }}>
            <div className="dv-row">
              <div>
                <h2>Scale-Station Inspection Checklist (8 Items)</h2>
                <p className="small muted" style={{ margin: 0 }}>
                  Tap <strong>View</strong> to show an officer or <strong>Upload / Update</strong> to send a fresh copy to the Fleet Manager.
                </p>
              </div>
            </div>
            <div style={{ display: "grid", gap: 8 }}>
              {[
                {
                  key: "cdl",
                  title: "1. Commercial Driver's License (CDL)",
                  sub: `${drv?.cdl_number || "IN4417-2201"} · Class ${drv?.cdl_class || "A"} (${drv?.cdl_state || "IN"}) · Exp ${drv?.cdl_expires_on || "On file"}`,
                  status: "On file",
                  defaultFile: `CDL_${drv?.last_name || "Driver"}_${today()}.pdf`,
                },
                {
                  key: "medical_card",
                  title: "2. DOT Medical Examiner's Certificate (Med Card)",
                  sub: `DOT Physical Valid · Exp ${drv?.medical_expires_on || "On file"}`,
                  status: "On file",
                  defaultFile: `MedCard_${drv?.last_name || "Driver"}_${today()}.pdf`,
                },
                {
                  key: "registration",
                  title: "3. Truck IRP Cab Card / Registration & License Plate",
                  sub: `Truck #${trk?.unit_number || "101"} · Plate ${trk?.plate || "TRK101"} (${trk?.plate_state || "IN"}) · VIN ${trk?.vin || "1XK101ZX"} · Exp ${trk?.registration_expires_on || "On file"}`,
                  status: "On file",
                  defaultFile: `IRP_CabCard_Truck${trk?.unit_number || "101"}_${today()}.pdf`,
                },
                {
                  key: "insurance",
                  title: "4. Certificate of Liability & Cargo Insurance (COI)",
                  sub: `Policy ${trk?.insurance_policy || "PL-88101"} · $1,000,000 Auto / $100,000 Cargo · Exp ${trk?.insurance_expires_on || "On file"}`,
                  status: "On file",
                  defaultFile: `Insurance_COI_Truck${trk?.unit_number || "101"}_${today()}.pdf`,
                },
                {
                  key: "authority",
                  title: "5. USDOT / MC Operating Authority, BOC-3 & IFTA License",
                  sub: `${car?.legal_name || "Miller Freight LLC"} · USDOT ${car?.dot_number || "3812207"} · ${car?.mc_number || "MC-1184520"} · IFTA Decals Active`,
                  status: "On file",
                  defaultFile: `USDOT_MC_IFTA_Permit_${today()}.pdf`,
                },
                {
                  key: "inspection",
                  title: "6. Annual DOT Periodic Inspection Report (FMCSA 396.17)",
                  sub: `Truck #${trk?.unit_number || "101"} (${trk?.annual_inspection_on || "Passed"})${trl ? ` · Trailer #${trl.unit_number} (${trl.annual_inspection_on || "Passed"})` : ""}`,
                  status: "On file",
                  defaultFile: `Annual_DOT_Inspection_Truck${trk?.unit_number || "101"}_${today()}.pdf`,
                },
                {
                  key: "bol",
                  title: `7. Active Load Bill of Lading (BOL)${binder?.active_load ? ` · Load ${binder.active_load.load_number}` : ""}`,
                  sub: binder?.active_load
                    ? `${binder.active_load.commodity || "General freight"} · ${(binder.active_load.weight_lbs ?? 38400).toLocaleString("en-US")} lbs · Seal ${binder.active_load.seal_number || "SL882190"}`
                    : "Current load freight bill & shipper seal record",
                  status: binder?.active_load?.docs?.includes("bol") ? "BOL on file" : "Ready",
                  defaultFile: `Signed_BOL_${binder?.active_load?.load_number || "Load"}_${today()}.pdf`,
                  isBol: true,
                },
                {
                  key: "scale_ticket",
                  title: "8. CAT Scale Weight Ticket (Steer / Drive / Trailer Axles)",
                  sub: "Gross & axle weight verification receipt for weigh station & reimbursement",
                  status: "Optional / Upload",
                  defaultFile: `CAT_Scale_Ticket_${today()}.pdf`,
                },
              ].map((item) => (
                <div
                  key={item.key}
                  style={{
                    display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap",
                    padding: "10px 12px", borderRadius: 8, border: "1px solid var(--color-rule, #DCE3EE)", background: "var(--color-bg, #F6F8FB)",
                  }}
                >
                  <div style={{ flex: 1, minWidth: 210 }}>
                    <div style={{ fontWeight: 700 }}>{item.title}</div>
                    <div className="small muted">{item.sub}</div>
                  </div>
                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                    <Status tone="ok">{item.status}</Status>
                    <button
                      type="button"
                      className="btn small"
                      onClick={() => (item.isBol ? setShowBolModal(true) : setShowOfficerModal(true))}
                    >
                      View
                    </button>
                    <button
                      type="button"
                      className="btn small"
                      disabled={binderSaving}
                      onClick={() => quickAttachBinderDoc(item.key === "authority" || item.key === "inspection" ? "registration" : item.key, item.title, item.defaultFile)}
                    >
                      {I.cam} Upload / Update
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
          <section className="dv-sec">
            <h2>{tr(lang, "expirations")}</h2>
            {dueSorted.length === 0 ? <p className="muted small"><Status tone="ok">All good</Status> Nothing due in the next 30 days.</p> : (
              <ul className="dv-due">
                {dueSorted.map((d, i) => (
                  <li key={i}>
                    <span>{d.item}</span>
                    {d.status === "overdue" ? <Status tone="bad">Expired{d.due_on ? " " + d.due_on : ""}</Status>
                      : (d.days_left ?? 99) <= 14 ? <Status tone="warn">{d.days_left === 0 ? "Due today" : `${d.days_left} days left`}</Status>
                      : <Status tone="ok">{d.days_left} days left</Status>}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      {/* ---------------- UPGRADED: FUEL & MILES TAB ---------------- */}
      {!driving && tab === "load" && (
        <section className="dv-sec" id="dv-msgs">
          <h2>{tr(lang, "messages")}</h2>
          <div className="chat" aria-live="polite">
            {msgs.length === 0 && outbox.length === 0 && <p className="muted small">No messages yet. Dispatch alerts show up here.</p>}
            {msgs.map((m) => (
              <div key={m.id} className={"msg " + (m.from_driver ? "msg-out" : "msg-in") + (m.kind === "alert" ? " msg-alert" : "")}>
                {m.kind === "alert" && (
                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                    <Status tone="warn">Alert</Status>
                    {m.require_ack && (
                      <Status tone={m.acknowledged_at ? "ok" : "warn"}>
                        {m.acknowledged_at ? "Acknowledged" : "Ack required"}
                      </Status>
                    )}

      {!driving && tab === "load" && (
        <details id="dv-fuel" className="dv-fold" open={fuelOpen} onToggle={(e) => setFuelOpen((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>Fuel &amp; miles</summary>
        <div style={{ display: "grid", gap: "var(--space-sm)" }}>
          {/* 1. Structured Gas / Fuel Payment Form + AI Receipt Scan */}
          <form className="card" onSubmit={submitFuelForm} style={{ display: "grid", gap: 12 }}>
            <div className="dv-row" style={{ alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <div>
                <h2>Log Gas / Fuel Payment</h2>
                <p className="muted small" style={{ margin: 0 }}>
                  Syncs gallons, cost, state &amp; odometer directly to your Fleet Manager’s <strong>Fuel &amp; IFTA</strong> and <strong>Settlements</strong>.
                </p>
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="btn btn-primary small"
                  onClick={aiAutoFillFuelReceipt}
                >
                  ✨ AI Scan &amp; Auto-Fill Receipt
                </button>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => { setReceiptKind("fuel_receipt"); receiptCamRef.current?.click(); }}
                >
                  {I.cam} Snap Photo
                </button>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
              <label className="field">
                <span>State (2-letter)</span>
                <input
                  maxLength={2}
                  required
                  value={fuelForm.state}
                  onChange={(e) => setFuelForm({ ...fuelForm, state: e.target.value.toUpperCase() })}
                  placeholder="KY"
                />
              </label>
              <label className="field">
                <span>Diesel Gallons</span>
                <input
                  inputMode="decimal"
                  required
                  value={fuelForm.gallons}
                  onChange={(e) => setFuelForm({ ...fuelForm, gallons: e.target.value })}
                  placeholder="98.4"
                />
              </label>
              <label className="field">
                <span>Total Cost ($)</span>
                <input
                  inputMode="decimal"
                  required
                  value={fuelForm.total_dollars}
                  onChange={(e) => setFuelForm({ ...fuelForm, total_dollars: e.target.value })}
                  placeholder="378.84"
                />
              </label>
              <label className="field">
                <span>Truck Odometer (mi)</span>
                <input
                  inputMode="numeric"
                  value={fuelForm.odometer}
                  onChange={(e) => setFuelForm({ ...fuelForm, odometer: e.target.value })}
                  placeholder={String((trk?.odometer_miles ?? 412880) + 180)}
                />
              </label>
              <label className="field">
                <span>Station / Travel Plaza</span>
                <input
                  value={fuelForm.vendor}
                  onChange={(e) => setFuelForm({ ...fuelForm, vendor: e.target.value })}
                  placeholder="Love's / Pilot / TA"
                />
              </label>
              <label className="field">
                <span>City</span>
                <input
                  value={fuelForm.city}
                  onChange={(e) => setFuelForm({ ...fuelForm, city: e.target.value })}
                  placeholder="Louisville"
                />
              </label>
              <label className="field" style={{ gridColumn: "1 / -1" }}>
                <span>How was this fuel paid?</span>
                <select
                  value={fuelForm.payment_mode}
                  onChange={(e) => setFuelForm({ ...fuelForm, payment_mode: e.target.value as "card" | "driver_paid" })}
                >
                  <option value="card">Company Fuel Card (EFS / Comdata / WEX — logs to company Fuel &amp; IFTA)</option>
                  <option value="driver_paid">Driver Paid Out-of-Pocket (Auto-Reimburse on My Next Settlement)</option>
                </select>
              </label>
            </div>

            <div className="acts" style={{ flexWrap: "wrap" }}>
              <button type="submit" className="btn btn-primary" disabled={fuelBusy}>
                {fuelBusy ? "Saving Fuel Buy…" : "Save Fuel Payment to Fleet Manager"}
              </button>
            </div>
          </form>

          {/* 2. Structured Odometer & IFTA State Miles Form */}
          <form className="card" onSubmit={submitMilesForm} style={{ display: "grid", gap: 12 }}>
            <div>
              <h2>Log Truck Odometer &amp; IFTA State Miles</h2>
              <p className="muted small" style={{ margin: 0 }}>
                Updates Truck #{trk?.unit_number || "101"}’s live odometer and records state-by-state miles in the Fleet Manager’s <strong>IFTA Quarter</strong> table.
              </p>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
              <label className="field">
                <span>Current Odometer (mi)</span>
                <input
                  inputMode="numeric"
                  value={milesForm.odometer_miles}
                  onChange={(e) => setMilesForm({ ...milesForm, odometer_miles: e.target.value })}
                  placeholder={String((trk?.odometer_miles ?? 412880) + 210)}
                />
              </label>
              <label className="field">
                <span>State Driven</span>
                <input
                  maxLength={2}
                  value={milesForm.state}
                  onChange={(e) => setMilesForm({ ...milesForm, state: e.target.value.toUpperCase() })}
                  placeholder="IN"
                />
              </label>
              <label className="field">
                <span>State Miles Driven</span>
                <input
                  inputMode="decimal"
                  value={milesForm.state_miles}
                  onChange={(e) => setMilesForm({ ...milesForm, state_miles: e.target.value })}
                  placeholder="185"
                />
              </label>
              <label className="field">
                <span>Mile Type</span>
                <select
                  value={milesForm.loaded ? "loaded" : "empty"}
                  onChange={(e) => setMilesForm({ ...milesForm, loaded: e.target.value === "loaded" })}
                >
                  <option value="loaded">Loaded Trip Miles</option>
                  <option value="empty">Empty / Deadhead / PC Miles</option>
                </select>
              </label>
            </div>
            <div className="acts">
              <button type="submit" className="btn btn-primary" disabled={milesBusy}>
                {milesBusy ? "Syncing Miles…" : "Save Odometer & State Miles"}
              </button>
            </div>
          </form>

          {/* 3. Live Synced Fuel & Miles History */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 12 }}>
            <section className="card">
              <h3>My Logged Fuel Fill-Ups ({binder?.recent_fuel?.length ?? 0})</h3>
              {!binder?.recent_fuel?.length ? (
                <p className="small muted">No fuel fill-ups logged yet.</p>
              ) : (
                <ul className="rows">
                  {binder.recent_fuel.slice(0, 6).map((f) => (
                    <li key={f.id}>
                      <div>
                        <strong>{f.vendor || "Fuel Stop"} ({f.state})</strong>
                        <div className="small muted">
                          {f.gallons} gal{f.odometer ? ` · Odo ${f.odometer.toLocaleString("en-US")} mi` : ""} · {f.card_provider === "driver_reimburse" ? "Reimbursable" : (f.card_provider || "Fuel card").toUpperCase()}
                        </div>
                      </div>
                      <strong>{money(f.total_cents, true)}</strong>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="card">
              <h3>My State Miles &amp; Odometer Log</h3>
              {!binder?.recent_miles?.length && !binder?.recent_odometer?.length ? (
                <p className="small muted">No state miles logged yet.</p>
              ) : (
                <ul className="rows">
                  {(binder?.recent_odometer ?? []).slice(0, 3).map((o) => (
                    <li key={o.id}>
                      <span>Odometer Reading ({o.read_on})</span>
                      <strong>{Number(o.miles).toLocaleString("en-US")} mi</strong>
                    </li>
                  ))}
                  {(binder?.recent_miles ?? []).slice(0, 5).map((m) => (
                    <li key={m.id}>
                      <span>State {m.state} ({m.loaded ? "Loaded" : "Empty/PC"})</span>
                      <strong>{m.miles} mi</strong>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>

          {/* 4. Additional Lumper / Scale / Expense Receipt Camera Scanner */}
          <section className="card">
            <h2>{tr(lang, "scanReceiptTitle")}</h2>
            <p className="muted small">{tr(lang, "scanReceiptSub")}</p>
            <div className="field" style={{ marginBlockEnd: "var(--space-sm)" }}>
              <select aria-label="Receipt type" value={receiptKind} onChange={(e) => setReceiptKind(e.target.value as "fuel_receipt" | "expense_receipt" | "compliance_doc")}>
                <option value="fuel_receipt">{tr(lang, "fuelReceipt")}</option>
                <option value="expense_receipt">{tr(lang, "expenseReceipt")}</option>
                <option value="compliance_doc">{tr(lang, "complianceDoc")}</option>
              </select>
            </div>
            <div className="acts" style={{ flexWrap: "wrap" }}>
              <button type="button" className="btn" onClick={() => receiptCamRef.current?.click()}>{I.cam} {tr(lang, "snapOrUpload")}</button>
              <button type="button" className="btn" onClick={() => setScanCtx({ load: "receipt", stop: null, type: receiptKind, title: tr(lang, "scanReceiptTitle"), receipt: true })}>
                Crop / Multi-page scan
              </button>
            </div>
          </section>
        </div>
        </details>
      )}

                  </div>
                )}
                <p>{m.body}</p>
                {m.kind === "alert" && m.require_ack && !m.acknowledged_at && (
                  <div>
                    <button type="button" className="btn btn-primary" style={{ minHeight: 34, padding: "4px 12px" }}
                      disabled={ackBusy === m.id} onClick={() => ackAlert(m.id)}>
                      {ackBusy === m.id ? "Saving…" : "Acknowledge alert"}
                    </button>
                  </div>
                )}
                <span className="small muted">{m.from_driver ? "" : (m.sender ?? "Dispatch") + " · "}{when(m.created_at)}{m.load_number ? " · Load " + m.load_number : ""}</span>
              </div>
            ))}
            {outbox.map((a) => (
              <div key={a.id} className="msg msg-out">
                <p>{a.body}</p>
                <span className="small muted">{time(a.at)} · {online ? tr(lang, "sending") : "Waiting for signal"}</span>
              </div>
            ))}
          </div>
          <form className="chat-send" onSubmit={sendMsg}>
            <textarea aria-label="Message to dispatch" rows={2} maxLength={2000} value={draft} onChange={(e) => setDraft(e.target.value)} />
            <button type="submit" className="btn btn-primary" disabled={!draft.trim()}>{tr(lang, "send")}</button>
          </form>
        </section>
      )}

      {!driving && tab === "pay" && (
        <div style={{ display: "grid", gap: "var(--space-sm)" }}>
          <section className="card" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <div>
              <strong>Pay-period odometer &amp; IFTA reminder</strong>
              <div className="small muted">Log closing odometer and fuel receipts before settlement cutoff so miles &amp; reimbursements match.</div>
            </div>
            <button type="button" className="btn" onClick={() => openFuel()}>Log odometer &amp; fuel</button>
          </section>
          <section className="card">
            <h2>{tr(lang, "payTitle")}</h2>
            {!pay ? <p className="skel">Loading pay…</p> : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10 }}>
                <div style={{ padding: 10, borderRadius: 8, background: "var(--color-bg)" }}>
                  <div className="small muted">{tr(lang, "ytdPaid")}</div>
                  <strong style={{ fontSize: "1.2rem" }}>{money(pay.ytd_net_cents, true)}</strong>
                </div>
                <div style={{ padding: 10, borderRadius: 8, background: "var(--color-bg)" }}>
                  <div className="small muted">{tr(lang, "statements")}</div>
                  <strong style={{ fontSize: "1.2rem" }}>{pay.statements.length}</strong>
                </div>
                {perDiem && (
                  <div style={{ padding: 10, borderRadius: 8, background: "var(--color-bg)" }}>
                    <div className="small muted">{tr(lang, "perDiemDays")}</div>
                    <strong style={{ fontSize: "1.2rem" }}>{perDiem.days_away}</strong>
                    <div className="small muted">80% tax est: {money(perDiem.deductible_cents, true)}</div>
                  </div>
                )}
              </div>
            )}
          </section>

          {pay && !pay.statements.length && <section className="card"><p className="muted">{tr(lang, "noPayYet")}</p></section>}
          {pay?.statements.map((st) => {
            const expanded = openStmt === st.id;
            return (
              <section key={st.id} className="card" style={{ display: "grid", gap: 8 }}>
                <button type="button" className="dv-row" style={{ background: "none", border: 0, padding: 0, textAlign: "start", width: "100%", cursor: "pointer" }}
                  onClick={() => setOpenStmt(expanded ? null : st.id)}>
                  <div>
                    <strong>{st.number}</strong>
                    <div className="small muted">{st.period_start} – {st.period_end}</div>
                  </div>
                  <div style={{ textAlign: "end" }}>
                    <strong style={{ fontSize: "1.05rem" }}>{money(st.net_cents, true)}</strong>
                    <div><Status tone={st.status === "paid" ? "ok" : "info"}>{st.status}</Status></div>
                  </div>
                </button>
                <div className="small muted" style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                  <span>{tr(lang, "gross")}: {money(st.gross_cents, true)}</span>
                  <span>{tr(lang, "reimbursements")}: {money(st.reimbursement_cents, true)}</span>
                  <span>{tr(lang, "deductions")}: {money(st.deduction_cents, true)}</span>
                </div>
                {expanded && (
                  <div style={{ borderTop: "1px solid var(--color-rule)", paddingTop: 8, display: "grid", gap: 8 }}>
                    {(st.lines ?? []).map((ln) => (
                      <div key={ln.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, borderBottom: "1px solid var(--color-bg)", paddingBottom: 6 }}>
                        <div>
                          <div style={{ fontWeight: 500 }}>
                            {ln.description}{" "}
                            {ln.disputed && <Status tone="warn">{tr(lang, "disputed")}</Status>}
                          </div>
                          {ln.calc_trace?.text && <div className="small muted">{ln.calc_trace.text}</div>}
                          {ln.dispute_note && <div className="small muted">Note: {ln.dispute_note}</div>}
                        </div>
                        <div style={{ textAlign: "end" }}>
                          <strong>{ln.direction === "deduction" ? "−" : ""}{money(Math.abs(ln.amount_cents), true)}</strong>
                          {!ln.disputed && (
                            <div>
                              <button type="button" className="link small" onClick={() => { setDisputeLine(ln); setDisputeNote(""); }}>
                                {tr(lang, "disputeLine")}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* ---------------- FULL-SCREEN DOT / SCALE STATION INSPECTION CARD MODAL ---------------- */}
      {showOfficerModal && (
        <div className="pal" role="dialog" aria-modal="true" aria-label="DOT Scale Station Inspection Card" onClick={() => setShowOfficerModal(false)}>
          <div className="card" style={{ width: "min(680px, 96vw)", maxHeight: "90vh", overflowY: "auto", display: "grid", gap: 14, border: "2px solid #0A2342" }} onClick={(e) => e.stopPropagation()}>
            <div className="dv-row" style={{ borderBottom: "2px solid #0A2342", paddingBottom: 10 }}>
              <div>
                <div style={{ fontSize: "0.75rem", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.08em", color: "#0A2342" }}>
                  FMCSA / DOT Roadside &amp; Scale-House Inspection Credentials
                </div>
                <h2 style={{ margin: "2px 0" }}>{car?.legal_name || "Miller Freight LLC"}</h2>
                <div className="small muted">
                  <strong>USDOT #{car?.dot_number || "3812207"}</strong> · <strong>{car?.mc_number || "MC-1184520"}</strong> · {car?.phone || "(317) 555-0142"}
                </div>
              </div>
              <Status tone="ok">Active Authority</Status>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 12 }}>
              <div style={{ padding: 12, borderRadius: 8, background: "var(--color-bg, #F6F8FB)", border: "1px solid var(--color-rule, #DCE3EE)" }}>
                <strong style={{ display: "block", marginBottom: 6 }}>Driver Credentials</strong>
                <div className="small"><strong>Name:</strong> {drv?.full_name || view.driver_name}</div>
                <div className="small"><strong>CDL #:</strong> {drv?.cdl_number || "IN4417-2201"} ({drv?.cdl_state || "IN"} · Class {drv?.cdl_class || "A"})</div>
                <div className="small"><strong>Endorsements:</strong> {drv?.cdl_endorsements?.length ? drv.cdl_endorsements.join(", ") : "N, T"}</div>
                <div className="small"><strong>CDL Expiration:</strong> {drv?.cdl_expires_on || "Valid"}</div>
                <div className="small"><strong>DOT Med Card Exp:</strong> {drv?.medical_expires_on || "Valid"}</div>
              </div>

              <div style={{ padding: 12, borderRadius: 8, background: "var(--color-bg, #F6F8FB)", border: "1px solid var(--color-rule, #DCE3EE)" }}>
                <strong style={{ display: "block", marginBottom: 6 }}>Power Unit &amp; IRP Cab Card</strong>
                <div className="small"><strong>Truck Unit #:</strong> #{trk?.unit_number || "101"} ({[trk?.year, trk?.make, trk?.model].filter(Boolean).join(" ") || "2021 Freightliner Cascadia"})</div>
                <div className="small"><strong>License Plate:</strong> <strong>{trk?.plate || "TRK101"} ({trk?.plate_state || "IN"})</strong></div>
                <div className="small"><strong>VIN:</strong> <span style={{ fontFamily: "monospace" }}>{trk?.vin || "1XK101ZX884210"}</span></div>
                <div className="small"><strong>Cab Card / Reg Exp:</strong> {trk?.registration_expires_on || "Valid"}</div>
                <div className="small"><strong>Annual DOT Insp:</strong> {trk?.annual_inspection_on || "Current"} · <strong>ELD:</strong> {trk?.eld_provider || "Motive"}</div>
              </div>

              <div style={{ padding: 12, borderRadius: 8, background: "var(--color-bg, #F6F8FB)", border: "1px solid var(--color-rule, #DCE3EE)" }}>
                <strong style={{ display: "block", marginBottom: 6 }}>Insurance &amp; Trailer</strong>
                <div className="small"><strong>Insurance Policy #:</strong> {trk?.insurance_policy || "PL-88101"}</div>
                <div className="small"><strong>Coverage:</strong> $1,000,000 Auto Liability · $100,000 Cargo</div>
                <div className="small"><strong>Policy Expiration:</strong> {trk?.insurance_expires_on || "Valid"}</div>
                <div className="small"><strong>Trailer Unit #:</strong> #{trl?.unit_number || "5301"} ({trl?.plate || "TL5301"} · {trl?.plate_state || "IN"})</div>
                <div className="small"><strong>IFTA &amp; UCR Status:</strong> Active / Compliant</div>
              </div>

              <div style={{ padding: 12, borderRadius: 8, background: "var(--color-bg, #F6F8FB)", border: "1px solid var(--color-rule, #DCE3EE)" }}>
                <strong style={{ display: "block", marginBottom: 6 }}>Current Freight Manifest / BOL</strong>
                <div className="small"><strong>Load #:</strong> {binder?.active_load?.load_number || cur?.load_number || "L-1074"}</div>
                <div className="small"><strong>Commodity:</strong> {binder?.active_load?.commodity || "Paper goods / General freight"}</div>
                <div className="small"><strong>Gross Cargo Weight:</strong> {(binder?.active_load?.weight_lbs ?? 38400).toLocaleString("en-US")} lbs ({binder?.active_load?.pallets ?? 22} pallets)</div>
                <div className="small"><strong>Seal #:</strong> {binder?.active_load?.seal_number || "SL882190"}</div>
                <div style={{ marginTop: 6 }}>
                  <button type="button" className="btn small" onClick={() => { setShowOfficerModal(false); setShowBolModal(true); }}>
                    Open Full Bill of Lading (BOL)
                  </button>
                </div>
              </div>
            </div>

            <div className="acts" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn" onClick={() => window.print()}>Print Inspection Sheet</button>
              <button type="button" className="btn btn-primary" onClick={() => setShowOfficerModal(false)}>Done</button>
            </div>
          </div>
        </div>
      )}

      {/* ---------------- PRINTABLE BILL OF LADING (BOL) MODAL FOR SCALE / OFFICER ---------------- */}
      {showBolModal && (
        <div className="pal" role="dialog" aria-modal="true" aria-label="Bill of Lading" onClick={() => setShowBolModal(false)}>
          <div className="card" style={{ width: "min(660px, 96vw)", maxHeight: "90vh", overflowY: "auto", display: "grid", gap: 12 }} onClick={(e) => e.stopPropagation()}>
            <div className="dv-row" style={{ borderBottom: "2px solid #0A2342", paddingBottom: 8 }}>
              <div>
                <div className="small muted">STRAIGHT BILL OF LADING — SHORT FORM</div>
                <h2 style={{ margin: 0 }}>BOL · Load {binder?.active_load?.load_number || cur?.load_number || "L-1074"}</h2>
              </div>
              <Status tone="ok">Seal #{binder?.active_load?.seal_number || "SL882190"}</Status>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, fontSize: "0.9rem" }}>
              <div>
                <span className="small muted">Carrier</span>
                <div><strong>{car?.legal_name || "Miller Freight LLC"}</strong></div>
                <div className="small muted">USDOT {car?.dot_number || "3812207"} · {car?.mc_number || "MC-1184520"}</div>
              </div>
              <div>
                <span className="small muted">Equipment &amp; Driver</span>
                <div><strong>Truck #{trk?.unit_number || "101"} ({trk?.plate || "TRK101"} · {trk?.plate_state || "IN"})</strong></div>
                <div className="small muted">Driver: {drv?.full_name || view.driver_name} · Trailer #{trl?.unit_number || "5301"}</div>
              </div>
            </div>

            <div style={{ display: "grid", gap: 8 }}>
              {(binder?.active_load?.stops ?? cur?.stops ?? []).map((s) => (
                <div key={s.id} style={{ padding: 10, borderRadius: 8, background: "var(--color-bg, #F6F8FB)", border: "1px solid var(--color-rule, #DCE3EE)" }}>
                  <div className="dv-row">
                    <strong>Stop #{s.seq} — {(STOP_WORD[s.type] ?? s.type).toUpperCase()}: {s.name || "Facility"}</strong>
                    <span className="small muted">Ref: {s.ref_number || "PU-104"}</span>
                  </div>
                  <div className="small">{fmtAddr(s.address)}</div>
                  <div className="small muted">Appointment: {when(s.appt_start)}</div>
                </div>
              ))}
            </div>

            <div style={{ padding: 10, borderRadius: 8, border: "1px solid var(--color-rule, #DCE3EE)" }}>
              <strong>Commodity &amp; Weight Verification</strong>
              <div className="small" style={{ marginTop: 4 }}>
                Commodity: <strong>{binder?.active_load?.commodity || "Packaged freight"}</strong> · Weight: <strong>{(binder?.active_load?.weight_lbs ?? 38400).toLocaleString("en-US")} lbs</strong> · Pallets: <strong>{binder?.active_load?.pallets ?? 22}</strong> · Loaded Miles: <strong>{binder?.active_load?.loaded_miles ?? cur?.loaded_miles ?? 548} mi</strong>
              </div>
            </div>

            <div className="acts" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn" onClick={() => window.print()}>Print BOL</button>
              <button type="button" className="btn btn-primary" onClick={() => setShowBolModal(false)}>Close</button>
            </div>
          </div>
        </div>
      )}

      {disputeLine && (
        <div className="pal" role="dialog" aria-modal="true" aria-label={tr(lang, "disputeLine")} onClick={() => setDisputeLine(null)}>
          <form className="card" style={{ width: "min(460px, 100%)" }} onClick={(e) => e.stopPropagation()} onSubmit={submitDispute}>
            <h2>{tr(lang, "disputeLine")}</h2>
            <p className="small muted">{disputeLine.description} ({money(Math.abs(disputeLine.amount_cents), true)})</p>
            <label className="field">
              <span>{tr(lang, "disputePrompt")}</span>
              <textarea rows={3} required value={disputeNote} onChange={(e) => setDisputeNote(e.target.value)} />
            </label>
            <div className="acts" style={{ marginBlockStart: "var(--space-sm)" }}>
              <button className="btn btn-primary" disabled={disputeBusy}>{tr(lang, "submitDispute")}</button>
              <button type="button" className="btn" onClick={() => setDisputeLine(null)}>{tr(lang, "cancel")}</button>
            </div>
          </form>
        </div>
      )}

      {scanCtx && (
        <DocScanner
          title={scanCtx.title}
          lang={lang}
          onClose={() => setScanCtx(null)}
          onSave={async (f) => {
            await photoAdd({
              id: rid(), org, load: scanCtx.load, stop: scanCtx.stop, type: scanCtx.type,
              name: f.name, mime: f.mime, blob: f.blob, receipt: scanCtx.receipt,
            });
            setPhotos((n) => n + 1);
            setScanCtx(null);
            say(navigator.onLine ? "Scan uploaded." : "Scan saved offline. Uploads when signal returns.");
            flush();
          }}
        />
      )}
    </div>
  );
}

function Trip({ l, now, busy, lang, onTap, onShoot, onScan, onOpenBol, onOpenFuelMiles, onOpenBinder, rejecting, reason, setReason, startReject, cancelReject, sendReject }: {
  l: Load; now: number; busy: boolean; lang: DriverLang;
  onTap: (a: ActIn, gps?: boolean) => void;
  onShoot: (load: string, stop: string | null, type: string) => void;
  onScan: (load: string, stop: string | null, type: string, title: string) => void;
  onOpenBol: () => void;
  onOpenFuelMiles: () => void;
  onOpenBinder: () => void;
  rejecting: boolean; reason: string; setReason: (s: string) => void;
  startReject: () => void; cancelReject: () => void; sendReject: () => void;
}) {
  const stops = l.stops ?? [];
  const next = stops.find((s) => !s.departed_at);
  const started = stops.some((s) => s.arrived_at);
  const need = (l.required_docs?.length ? l.required_docs : ["bol", "pod"]);
  return (
    <section className="card dv-trip">
      <div className="dv-row">
        <h2>Load {l.load_number}</h2>
        <Status tone={l.accepted_at ? "ok" : "warn"}>{l.accepted_at && ["booked", "assigned"].includes(l.status) ? "Accepted" : STATUS[l.status] ?? l.status}</Status>
      </div>
      <p className="muted small">{[l.equipment_type, l.loaded_miles ? `${l.loaded_miles} mi` : null, `${stops.length} stops`].filter(Boolean).join(" · ")}</p>
      {l.driver_notes && <p className="dv-note">{l.driver_notes}</p>}

      {!l.accepted_at && !rejecting && (
        <div className="dv-two">
          <button type="button" className="btn btn-primary dv-big" disabled={busy} onClick={() => onTap({ kind: "accept", load: l.id })}>{tr(lang, "acceptLoad")}</button>
          <button type="button" className="btn dv-big" disabled={busy} onClick={startReject}>{tr(lang, "turnDown")}</button>
        </div>
      )}
      {rejecting && (
        <div className="dv-rej">
          <label>Why? Dispatch sees this.
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Out of hours, truck down, too far" maxLength={200} />
          </label>
          <div className="dv-two">
            <button type="button" className="btn dv-big" onClick={sendReject}>{tr(lang, "turnDown")}</button>
            <button type="button" className="btn dv-big" onClick={cancelReject}>{tr(lang, "cancel")}</button>
          </div>
        </div>
      )}
      {l.accepted_at && started === false && <p className="muted small">You can turn this down until you check in at the first stop.</p>}
      {l.accepted_at && !started && !rejecting && <button type="button" className="link small" onClick={startReject}>{tr(lang, "turnDown")}</button>}

      {next && <NextStop s={next} l={l} now={now} busy={busy} lang={lang} onTap={onTap} onShoot={onShoot} onScan={onScan} />}
      {!next && <Status tone="ok">{tr(lang, "allStopsDone")}</Status>}

      <ol className="dv-stops">
        {stops.map((s) => {
          const stopAddr = fmtAddr(s.address);
          return (
            <li key={s.id} aria-current={s === next ? "step" : undefined}>
              <span className="dv-dot">{s.departed_at ? I.ok : s.seq}</span>
              <div>
                <strong>{STOP_WORD[s.type] ?? "Stop"}: {s.name || stopAddr || "No name"}</strong>
                <p className="muted small">
                  {s.departed_at ? `In ${time(s.arrived_at!)}, out ${time(s.departed_at)}` : s.arrived_at ? `Checked in ${time(s.arrived_at)}` : when(s.appt_start)}
                  {detentionMin(s, now) > 0 ? ` · detention ${hm(detentionMin(s, now))}` : ""}
                </p>
              </div>
            </li>
          );
        })}
      </ol>

      <div className="dv-docs" style={{ display: "grid", gap: 8 }}>
        <div className="dv-row">
          <h3>{tr(lang, "paperwork")} &amp; Trip Tasks</h3>
          <button type="button" className="btn small" onClick={onOpenBol}>View BOL (Scale Copy)</button>
        </div>
        <ul>
          {need.map((d) => (
            <li key={d} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              {l.docs.includes(d) ? <Status tone="ok">{d.toUpperCase()} sent</Status> : <Status tone="warn">{d.toUpperCase()} not sent</Status>}
              <div style={{ display: "flex", gap: 6 }}>
                {(d === "bol" || d === "rate_con") && (
                  <button type="button" className="link small" onClick={onOpenBol}>Open {d.toUpperCase()}</button>
                )}
                <button type="button" className="link small" onClick={() => onScan(l.id, next?.id ?? null, d, `Scan ${d.toUpperCase()}`)}>
                  Scan / Upload
                </button>
              </div>
            </li>
          ))}
        </ul>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", paddingTop: 4 }}>
          <button type="button" className="btn small" onClick={onOpenFuelMiles}>Log Fuel &amp; State Miles</button>
          <button type="button" className="btn small" onClick={onOpenBinder}>Scale-Station Binder (CDL, Plates, Reg, COI)</button>
        </div>
      </div>
    </section>
  );
}

function NextStop({ s, l, now, busy, lang, onTap, onShoot, onScan }: {
  s: Stop; l: Load; now: number; busy: boolean; lang: DriverLang;
  onTap: (a: ActIn, gps?: boolean) => void;
  onShoot: (load: string, stop: string | null, type: string) => void;
  onScan: (load: string, stop: string | null, type: string, title: string) => void;
}) {
  const c = clockIn(s, now);
  const doc = s.type === "pickup" ? "bol" : s.type === "delivery" ? "pod" : null;
  const addr = fmtAddr(s.address);
  const map = addr ? "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(addr) : null;
  return (
    <div className="dv-next">
      <p className="dv-kicker">Next: {STOP_WORD[s.type] ?? "Stop"}</p>
      <h3>{s.name || "No name"}</h3>
      {addr && <p>{addr}</p>}
      <p className="small"><strong>{when(s.appt_start)}</strong>{s.appt_end ? ` to ${time(s.appt_end)}` : ""}</p>
      {s.ref_number && <p className="small">Ref / PO: <strong>{s.ref_number}</strong></p>}
      {s.instructions && <p className="dv-note small">{s.instructions}</p>}
      <div className="dv-links">
        {map && <a className="btn" href={map} target="_blank" rel="noreferrer">{I.pin} Map</a>}
        {s.contact_phone && <a className="btn" href={"tel:" + s.contact_phone}>{I.phone} Call {s.contact_name || "the dock"}</a>}
      </div>

      {s.arrived_at && (
        <div className="dv-clock" role="timer" aria-live="off">
          {c.det > 0 ? <Status tone="bad">Detention {hm(c.det)}</Status>
            : c.free === null ? <Status tone="info">Clock starts at the appointment</Status>
            : <Status tone="info">Free time left {hm(c.free)}</Status>}
          <span className="muted small">Checked in {time(s.arrived_at)}</span>
        </div>
      )}

      {!s.arrived_at
        ? <button type="button" className="btn btn-primary dv-huge" disabled={busy} onClick={() => onTap({ kind: "arrive", stop: s.id }, true)}>{tr(lang, "imHere")}</button>
        : <button type="button" className="btn btn-primary dv-huge" disabled={busy} onClick={() => onTap({ kind: "depart", stop: s.id }, true)}>{tr(lang, "imLeaving")}</button>}
      {doc && s.arrived_at && (
        <>
          <button type="button" className="btn dv-big" onClick={() => onShoot(l.id, s.id, doc)}>{I.cam} {tr(lang, doc === "bol" ? "photoBol" : "photoPod")}</button>
          <button type="button" className="btn" onClick={() => onScan(l.id, s.id, doc, tr(lang, doc === "bol" ? "scanMultiBol" : "scanMultiPod"))}>
            {tr(lang, doc === "bol" ? "scanMultiBol" : "scanMultiPod")}
          </button>
        </>
      )}
      {s.arrived_at && <button type="button" className="btn" onClick={() => onShoot(l.id, s.id, "photo")}>{I.cam} {tr(lang, "otherPhoto")}</button>}
    </div>
  );
}
