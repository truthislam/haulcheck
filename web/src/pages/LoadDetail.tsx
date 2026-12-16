import { useCallback, useEffect, useState } from "react";
import { sb } from "../supabase";
import { money, fmtDateTime } from "../lib/format";
import { openCarrierRateConPacket } from "../lib/packet";
import { zipStoredDocs } from "../lib/zip";
import type { PermMap } from "../lib/permissions";
import { STATUS } from "./Loads";
import AddressInput, { type PlaceSuggestion } from "../components/AddressInput";

type Opt = { id: string; name: string };
type CustOpt = { id: string; name: string; check_call_emails: string[] | null; billing_email: string | null };
type CarrierOpt = { id: string; name: string; mc_number: string | null; authority_status: string | null; onboarding_status: string; dispatch_email: string | null; billing_email: string | null; quickpay_enabled: boolean; quickpay_fee_pct: number | null };
type StopF = {
  key: string; id?: string; location_id?: string | null; type: string; name: string; line1: string; city: string; state: string; zip: string;
  lat: number | null; lng: number | null;
  appt_start: string; appt_end: string; ref_number: string; contact_name: string; contact_phone: string; instructions: string;
};
type Charge = { id?: string; key: string; code: string; name: string; quantity: number; unit_rate_cents: number; amount_cents: number; note: string };
type LD = { id: string; role: string; driver_id: string; truck_id: string | null; trailer_id: string | null; drivers: { first_name: string; last_name: string } | null };
type Doc = { id: string; type: string; file_name: string | null; storage_path: string; created_at: string };
type StopEvent = { id: string; stop_id: string | null; kind: string; occurred_at: string; source: string; note: string | null };
type StatusHist = { id: string; from_status: string | null; to_status: string; changed_at: string; note: string | null };
type Conflict = { load_id: string; load_number: string; first_appt: string | null; last_appt: string | null };

const EQUIP = ["dry_van", "reefer", "flatbed", "step_deck", "lowboy", "tanker", "power_only", "hotshot", "box_truck", "sprinter_van", "other"];
const STOP_TYPES: [string, string][] = [["pickup", "Pickup"], ["delivery", "Delivery"], ["drop_hook", "Drop & hook"], ["layover", "Layover"], ["relay", "Relay swap"], ["fuel", "Fuel"], ["yard", "Yard"]];
const DOC_TYPES: [string, string][] = [["rate_con", "Rate con"], ["bol", "BOL"], ["pod", "POD"], ["lumper_receipt", "Lumper receipt"], ["scale_ticket", "Scale ticket"], ["photo", "Photo"], ["other", "Other"]];
const ROLES: [string, string][] = [["primary", "Driver"], ["team", "Team driver"], ["relay", "Relay leg"]];
const words = (s: string) => s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const uid = () => crypto.randomUUID();
const toLocal = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const toIso = (v: string) => (v ? new Date(v).toISOString() : null);
const cents = (v: string) => (v.trim() === "" ? null : Math.round(parseFloat(v.replace(/[$,]/g, "")) * 100));
const dollars = (c: number | null | undefined) => (c == null ? "" : (c / 100).toFixed(2));
const blankStop = (type: string): StopF => ({ key: uid(), location_id: null, type, name: "", line1: "", city: "", state: "", zip: "", lat: null, lng: null, appt_start: "", appt_end: "", ref_number: "", contact_name: "", contact_phone: "", instructions: "" });
const BLANK = {
  customer_id: "", customer_ref: "", po_numbers: "", equipment_type: "dry_van", rate_basis: "flat", linehaul: "", fsc: "",
  loaded_miles: "", empty_miles: "", commodity: "", weight_lbs: "", temp_min_f: "", temp_max_f: "", hazmat: false,
  truck_id: "", trailer_id: "", notes: "", driver_notes: "", status: "booked", billing_status: "not_ready", load_number: "",
  dispatch_mode: "fleet", carrier_id: "", carrier_rate: "", carrier_fsc: "", carrier_acc: "",
  carrier_pay_status: "unpaid", carrier_ratecon_sent_at: "",
};
type Form = typeof BLANK;

async function sha256(file: File) {
  const buf = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* One load: who, where, when, what it pays, who drives it, and the paperwork. Also makes new loads. */
export default function LoadDetail({ org, id, perms, say }: { org: string; id: string | null; perms?: PermMap; say: (m: string) => void }) {
  const canMoney = perms?.view_money ?? true;
  const canEdit = perms?.edit_loads ?? true;
  const [sec, setSec] = useState<"all" | "overview" | "route" | "financials" | "documents" | "activity">("all");
  const showSec = (k: "overview" | "route" | "financials" | "documents" | "activity") => sec === "all" || sec === k;
  const [f, setF] = useState<Form>(BLANK);
  const [stops, setStops] = useState<StopF[]>([blankStop("pickup"), blankStop("delivery")]);
  const [charges, setCharges] = useState<Charge[]>([]);
  const [lds, setLds] = useState<LD[]>([]);
  const [docs, setDocs] = useState<Doc[]>([]);
  const [events, setEvents] = useState<StopEvent[]>([]);
  const [history, setHistory] = useState<StatusHist[]>([]);
  const [customers, setCustomers] = useState<CustOpt[]>([]);
  const [carriers, setCarriers] = useState<CarrierOpt[]>([]);
  const [trucks, setTrucks] = useState<Opt[]>([]);
  const [trailers, setTrailers] = useState<Opt[]>([]);
  const [drivers, setDrivers] = useState<Opt[]>([]);
  const [types, setTypes] = useState<{ id: string; code: string; name: string }[]>([]);
  const [newCust, setNewCust] = useState<string | null>(null);
  const [ready, setReady] = useState(!id);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState({ driver: "", role: "primary", truck_id: "", trailer_id: "" });
  const [conflicts, setConflicts] = useState<Conflict[] | null>(null);
  const [chg, setChg] = useState({ code: "", qty: "1", rate: "", note: "" });
  const [docType, setDocType] = useState("bol");
  const [ccStop, setCcStop] = useState("");
  const [ccNote, setCcNote] = useState("");
  const [ccEmail, setCcEmail] = useState(false);

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((p) => ({ ...p, [k]: v }));

  const loadAll = useCallback(async () => {
    const [c, car, a, d, t] = await Promise.all([
      sb.from("customers").select("id, name, check_call_emails, billing_email").eq("org_id", org).is("archived_at", null).order("name"),
      sb.from("carriers").select("id, name, mc_number, authority_status, onboarding_status, dispatch_email, billing_email, quickpay_enabled, quickpay_fee_pct").eq("org_id", org).is("archived_at", null).neq("onboarding_status", "suspended").order("name"),
      sb.from("assets").select("id, kind, unit_number, status").eq("org_id", org).is("archived_at", null).neq("status", "out_of_service").order("unit_number"),
      sb.from("drivers").select("id, first_name, last_name, employment_type").eq("org_id", org).is("archived_at", null).eq("dispatch_blocked", false).order("first_name"),
      canMoney ? sb.from("charge_types").select("id, code, name").eq("org_id", org).order("sort_order") : Promise.resolve({ data: [], error: null }),
    ]);
    const e = c.error || a.error || d.error || t.error;
    if (e) { setErr("Lists could not be loaded. " + e.message); return; }
    setCustomers(c.data as CustOpt[]);
    if (!car.error && car.data) setCarriers(car.data as CarrierOpt[]);
    const as = a.data as { id: string; kind: string; unit_number: string }[];
    setTrucks(as.filter((x) => x.kind === "truck").map((x) => ({ id: x.id, name: x.unit_number })));
    setTrailers(as.filter((x) => x.kind === "trailer").map((x) => ({ id: x.id, name: x.unit_number })));
    setDrivers((d.data as { id: string; first_name: string; last_name: string; employment_type?: string }[]).map((x) => ({
      id: x.id,
      name: `${x.first_name} ${x.last_name}${x.employment_type === "owner_operator" ? " (O/O)" : ""}`,
    })));
    setTypes((t.data ?? []) as { id: string; code: string; name: string }[]);
    if (!id) return;

    const loadCols = canMoney
      ? "*"
      : "id, org_id, load_number, status, billing_status, customer_id, customer_ref, po_numbers, equipment_type, rate_basis, loaded_miles, empty_miles, commodity, weight_lbs, temp_min_f, temp_max_f, hazmat, truck_id, trailer_id, notes, driver_notes, dispatch_mode, carrier_id, carrier_ratecon_sent_at";
    const [l, s, ch, ld, dc, ev, hist] = await Promise.all([
      sb.from("loads").select(loadCols).eq("id", id).maybeSingle(),
      sb.from("load_stops").select("*").eq("load_id", id).order("seq"),
      canMoney ? sb.from("load_charges").select("id, quantity, unit_rate_cents, amount_cents, note, charge_types(code, name)").eq("load_id", id).eq("party", "customer").order("created_at") : Promise.resolve({ data: [], error: null }),
      sb.from("load_drivers").select("id, role, driver_id, truck_id, trailer_id, drivers(first_name, last_name)").eq("load_id", id).order("assigned_at"),
      sb.from("documents").select("id, type, file_name, storage_path, created_at").eq("load_id", id).order("created_at", { ascending: false }),
      sb.from("stop_events").select("id, stop_id, kind, occurred_at, source, note").eq("load_id", id).order("occurred_at", { ascending: false }).limit(30),
      sb.from("load_status_history").select("id, from_status, to_status, changed_at, note").eq("load_id", id).order("changed_at", { ascending: false }).limit(30),
    ]);
    const e2 = l.error || s.error || ch.error || ld.error || dc.error;
    if (e2) { setErr("The load could not be loaded. " + e2.message); return; }
    if (!l.data) { setErr("That load doesn't exist or you can't see it."); return; }
    const L = l.data as Record<string, any>;
    const str = (v: unknown) => (v == null ? "" : String(v));
    setF({
      customer_id: str(L.customer_id), customer_ref: str(L.customer_ref), po_numbers: (L.po_numbers ?? []).join(", "),
      equipment_type: str(L.equipment_type) || "dry_van", rate_basis: str(L.rate_basis) || "flat",
      linehaul: canMoney ? dollars(L.linehaul_cents) : "", fsc: canMoney ? dollars(L.fuel_surcharge_cents) : "", loaded_miles: str(L.loaded_miles), empty_miles: str(L.empty_miles),
      commodity: str(L.commodity), weight_lbs: str(L.weight_lbs), temp_min_f: str(L.temp_min_f), temp_max_f: str(L.temp_max_f), hazmat: !!L.hazmat,
      truck_id: str(L.truck_id), trailer_id: str(L.trailer_id), notes: str(L.notes), driver_notes: str(L.driver_notes),
      status: L.status, billing_status: L.billing_status, load_number: L.load_number,
      dispatch_mode: str(L.dispatch_mode) || "fleet",
      carrier_id: str(L.carrier_id),
      carrier_rate: canMoney && L.carrier_rate_cents ? dollars(L.carrier_rate_cents) : "",
      carrier_fsc: canMoney && L.carrier_fsc_cents ? dollars(L.carrier_fsc_cents) : "",
      carrier_acc: canMoney && L.carrier_accessorial_cents ? dollars(L.carrier_accessorial_cents) : "",
      carrier_pay_status: str(L.carrier_pay_status) || "unpaid",
      carrier_ratecon_sent_at: str(L.carrier_ratecon_sent_at),
    });
    setStops((s.data as Record<string, any>[]).map((x) => ({
      key: x.id, id: x.id, location_id: x.location_id ?? null, type: x.type, name: str(x.name), line1: str(x.address?.line1), city: str(x.address?.city), state: str(x.address?.state), zip: str(x.address?.zip),
      lat: x.lat ?? null, lng: x.lng ?? null,
      appt_start: toLocal(x.appt_start), appt_end: toLocal(x.appt_end), ref_number: str(x.ref_number), contact_name: str(x.contact_name),
      contact_phone: str(x.contact_phone), instructions: str(x.instructions),
    })));
    setCharges(((ch.data ?? []) as Record<string, any>[]).map((x) => ({ id: x.id, key: x.id, code: x.charge_types?.code ?? "", name: x.charge_types?.name ?? "Other", quantity: Number(x.quantity), unit_rate_cents: Number(x.unit_rate_cents), amount_cents: Number(x.amount_cents), note: str(x.note) })));
    setLds(ld.data as unknown as LD[]);
    setDocs(dc.data as Doc[]);
    if (!ev.error && ev.data) setEvents(ev.data as StopEvent[]);
    if (!hist.error && hist.data) setHistory(hist.data as StatusHist[]);
    setErr("");
    setReady(true);
  }, [org, id, canMoney]);
  useEffect(() => { loadAll(); }, [loadAll]);

  const setStop = (key: string, k: keyof StopF, v: string) => setStops((p) => p.map((s) => (s.key === key ? { ...s, [k]: v } : s)));
  const applyPlace = (key: string, pl: PlaceSuggestion) => setStops((p) => p.map((s) => s.key === key ? {
    ...s,
    location_id: pl.source === "saved" && pl.id ? pl.id : s.location_id ?? null,
    name: pl.name || s.name,
    line1: pl.address.line1 ?? s.line1,
    city: pl.address.city ?? s.city,
    state: pl.address.state ?? s.state,
    zip: pl.address.zip ?? s.zip,
    lat: pl.lat ?? s.lat,
    lng: pl.lng ?? s.lng,
    contact_name: pl.contact_name ?? s.contact_name,
    contact_phone: pl.contact_phone ?? s.contact_phone,
  } : s));
  const moveStop = (i: number, d: number) => setStops((p) => {
    const n = [...p], j = i + d;
    if (j < 0 || j >= n.length) return p;
    [n[i], n[j]] = [n[j], n[i]];
    return n;
  });
  const stopJson = () => stops.map((s) => ({
    ...(s.id ? { id: s.id } : {}), type: s.type, location_id: s.location_id || null, name: s.name || null,
    address: { line1: s.line1 || null, city: s.city || null, state: s.state.toUpperCase() || null, zip: s.zip || null },
    appt_start: toIso(s.appt_start), appt_end: toIso(s.appt_end), ref_number: s.ref_number || null,
    contact_name: s.contact_name || null, contact_phone: s.contact_phone || null, instructions: s.instructions || null,
  }));

  async function save() {
    setErr("");
    const lh = cents(f.linehaul);
    if (lh == null || Number.isNaN(lh) || lh < 0) return setErr("Put in the linehaul rate.");
    if (!stops.some((s) => s.type === "pickup") || !stops.some((s) => s.type === "delivery")) return setErr("A load needs at least one pickup and one delivery.");
    if (stops.some((s) => !s.city && !s.name)) return setErr("Every stop needs a name or a city.");
    setBusy(true);
    try {
      let customer_id = f.customer_id || null;
      if (newCust !== null) {
        if (!newCust.trim()) throw new Error("Type the new customer's name.");
        const r = await sb.from("customers").insert({ org_id: org, name: newCust.trim() }).select("id").single();
        if (r.error) throw r.error;
        customer_id = r.data.id;
        setNewCust(null);
      }
      const n = (v: string) => (v.trim() === "" ? null : Number(v));
      const base = {
        customer_id, customer_ref: f.customer_ref || null,
        po_numbers: f.po_numbers.split(",").map((x) => x.trim()).filter(Boolean),
        equipment_type: f.equipment_type || null, rate_basis: f.rate_basis,
        linehaul_cents: lh, fuel_surcharge_cents: cents(f.fsc) ?? 0,
        loaded_miles: n(f.loaded_miles), empty_miles: n(f.empty_miles), commodity: f.commodity || null,
        weight_lbs: n(f.weight_lbs), temp_min_f: n(f.temp_min_f), temp_max_f: n(f.temp_max_f), hazmat: f.hazmat,
        truck_id: f.dispatch_mode === "brokered" ? null : (f.truck_id || null),
        trailer_id: f.dispatch_mode === "brokered" ? null : (f.trailer_id || null),
        notes: f.notes || null, driver_notes: f.driver_notes || null,
      };
      const coordPayload = stops.map((s, idx) => s.lat != null && s.lng != null ? { ...(s.id ? { id: s.id } : {}), seq: idx + 1, lat: s.lat, lng: s.lng } : null).filter(Boolean);
      if (!id) {
        const brkFields = f.dispatch_mode === "brokered" ? {
          dispatch_mode: "brokered",
          carrier_id: f.carrier_id || null,
          carrier_rate_cents: cents(f.carrier_rate) ?? 0,
          carrier_fsc_cents: cents(f.carrier_fsc) ?? 0,
          carrier_accessorial_cents: cents(f.carrier_acc) ?? 0,
        } : { dispatch_mode: "fleet" };
        const r = await sb.rpc("create_load", {
          p_org: org,
          p_data: { ...base, ...brkFields, stops: stopJson(), charges: charges.map((c) => ({ code: c.code, description: c.note || null, quantity: c.quantity, unit_rate_cents: c.unit_rate_cents, amount_cents: c.amount_cents })) },
        });
        if (r.error) throw r.error;
        if (coordPayload.length) await sb.rpc("set_load_stop_coords", { p_load: r.data, p_coords: coordPayload });
        say("Load made.");
        location.hash = "#/load?id=" + r.data;
        return;
      }
      const u = await sb.from("loads").update({ ...base, status: f.status }).eq("id", id);
      if (u.error) throw u.error;
      const s = await sb.rpc("save_load_stops", { p_load: id, p_stops: stopJson() });
      if (s.error) throw s.error;
      if (coordPayload.length) await sb.rpc("set_load_stop_coords", { p_load: id, p_coords: coordPayload });
      say("Load saved.");
      await loadAll();
    } catch (e) {
      setErr("Not saved. " + (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function addCharge() {
    const t = types.find((x) => x.code === chg.code);
    const qty = Number(chg.qty) || 1, unit = cents(chg.rate);
    if (!t || unit == null || Number.isNaN(unit)) return setErr("Pick a charge and put in the amount.");
    const c: Charge = { key: uid(), code: t.code, name: t.name, quantity: qty, unit_rate_cents: unit, amount_cents: Math.round(qty * unit), note: chg.note };
    if (id) {
      const r = await sb.from("load_charges").insert({ org_id: org, load_id: id, charge_type_id: t.id, party: "customer", quantity: c.quantity, unit_rate_cents: c.unit_rate_cents, amount_cents: c.amount_cents, note: c.note || null }).select("id").single();
      if (r.error) return setErr("Charge not added. " + r.error.message);
      c.id = r.data.id;
    }
    setCharges((p) => [...p, c]);
    setChg({ code: "", qty: "1", rate: "", note: "" });
  }
  async function dropCharge(c: Charge) {
    if (c.id) {
      const r = await sb.from("load_charges").delete().eq("id", c.id);
      if (r.error) return setErr("Charge not removed. " + r.error.message);
    }
    setCharges((p) => p.filter((x) => x.key !== c.key));
  }

  async function assign(force = false) {
    if (!id || !pick.driver) return;
    setErr("");
    if (!force) {
      const r = await sb.rpc("driver_conflicts", { p_load: id, p_driver: pick.driver });
      if (r.error) return setErr("Couldn't check the driver's schedule. " + r.error.message);
      if ((r.data as Conflict[]).length) return setConflicts(r.data as Conflict[]);
    }
    setConflicts(null);
    const r = await sb.from("load_drivers").insert({
      org_id: org, load_id: id, driver_id: pick.driver, role: pick.role,
      truck_id: pick.truck_id || null, trailer_id: pick.trailer_id || null,
    });
    if (r.error) return setErr("Driver not assigned. " + r.error.message);
    if (["draft", "booked"].includes(f.status)) {
      const u = await sb.from("loads").update({ status: "assigned" }).eq("id", id);
      if (u.error) setErr("Driver added, but the status didn't change. " + u.error.message);
    }
    say("Driver assigned.");
    setPick({ driver: "", role: "primary", truck_id: "", trailer_id: "" });
    await loadAll();
  }
  async function unassign(ld: LD) {
    const r = await sb.from("load_drivers").delete().eq("id", ld.id);
    if (r.error) return setErr("Driver not removed. " + r.error.message);
    if (lds.length === 1 && ["assigned", "accepted"].includes(f.status)) await sb.from("loads").update({ status: "booked" }).eq("id", id!);
    await loadAll();
  }

  async function assignCarrier() {
    if (!id || !f.carrier_id) return setErr("Select a partner carrier first.");
    const cr = cents(f.carrier_rate) ?? 0;
    if (Number.isNaN(cr) || cr < 0) return setErr("Enter a valid carrier rate.");
    setBusy(true); setErr("");
    const { error } = await sb.rpc("assign_carrier_to_load", {
      p_org: org,
      p_load: id,
      p_carrier: f.carrier_id,
      p_rate_cents: cr,
      p_fsc_cents: cents(f.carrier_fsc) ?? 0,
      p_acc_cents: cents(f.carrier_acc) ?? 0,
    });
    setBusy(false);
    if (error) return setErr(error.message);
    say("Partner carrier assigned.");
    await loadAll();
  }

  async function releaseCarrier() {
    if (!id) return;
    setBusy(true); setErr("");
    const { error } = await sb.rpc("release_carrier_from_load", { p_org: org, p_load: id });
    setBusy(false);
    if (error) return setErr(error.message);
    say("Switched back to fleet dispatch.");
    await loadAll();
  }

  async function sendCarrierRateCon() {
    if (!id) return;
    setBusy(true); setErr("");
    const { error } = await sb.rpc("mark_carrier_ratecon_sent", { p_org: org, p_load: id });
    if (error) { setBusy(false); return setErr(error.message); }
    const car = carriers.find((x) => x.id === f.carrier_id);
    const to = [car?.dispatch_email, car?.billing_email].filter(Boolean) as string[];
    if (to.length) {
      await sb.functions.invoke("send-email", {
        body: {
          kind: "other",
          to: [to[0]],
          load_id: id,
          subject: `Carrier Rate Confirmation · Load ${f.load_number}`,
          body: `Attached Rate Confirmation for Load ${f.load_number}. Carrier pay: ${money((cents(f.carrier_rate) ?? 0) + (cents(f.carrier_fsc) ?? 0) + (cents(f.carrier_acc) ?? 0), true)}.`,
          app_origin: window.location.origin,
        },
      }).catch(() => null);
    }
    setBusy(false);
    say(to.length ? `Rate Con logged and emailed to ${to[0]}.` : "Carrier Rate Con marked as sent.");
    await loadAll();
  }

  async function runDeadhead() {
    if (!id) return;
    setBusy(true); setErr("");
    try {
      const { data, error } = await sb.rpc("compute_deadhead", { p_org: org, p_load: id, p_write_state_miles: true });
      if (error) throw error;
      const res = (data ?? {}) as { empty_miles?: number; from_city?: string; previous_load_number?: string; note?: string };
      if (res.empty_miles != null) set("empty_miles", String(res.empty_miles));
      say(res.previous_load_number ? `Deadhead: ${res.empty_miles ?? 0} mi from ${res.from_city ?? "prior load"} (${res.previous_load_number}).` : res.note ?? "Deadhead checked.");
      await loadAll();
    } catch (e) { setErr("Could not compute deadhead. " + (e as Error).message); }
    finally { setBusy(false); }
  }

  async function makeRoundTrip() {
    if (!id) return;
    setBusy(true); setErr("");
    try {
      const { data, error } = await sb.rpc("create_round_trip", { p_org: org, p_load: id });
      if (error) throw error;
      say("Round-trip backhaul load created.");
      location.hash = "#/load?id=" + data;
    } catch (e) { setErr("Could not create round trip. " + (e as Error).message); }
    finally { setBusy(false); }
  }

  async function addCheckCall() {
    if (!id) return;
    const note = ccNote.trim() || "Check call completed — on schedule";
    setBusy(true); setErr("");
    try {
      const st = ccStop ? stops.find((s) => s.id === ccStop) : undefined;
      const { error } = await sb.rpc("log_check_call", { p_org: org, p_load: id, p_stop: ccStop || null, p_note: note, p_lat: st?.lat ?? null, p_lng: st?.lng ?? null });
      if (error) throw error;
      if (ccEmail && f.customer_id) {
        const cust = customers.find((c) => c.id === f.customer_id);
        const recipients = [...(cust?.check_call_emails ?? []), ...(cust?.billing_email ? [cust.billing_email] : [])].filter(Boolean);
        if (recipients.length) {
          await sb.functions.invoke("send-email", {
            body: {
              kind: "check_call",
              to: recipients.slice(0, 3),
              customer_id: f.customer_id,
              load_id: id,
              subject: `Check call update: Load ${f.load_number}`,
              body: `Load ${f.load_number}${st ? ` (${st.city || st.name})` : ""}\nStatus: ${STATUS[f.status] ?? f.status}\nUpdate: ${note}`,
              app_origin: window.location.origin,
            },
          });
        }
      }
      setCcNote("");
      say(ccEmail ? "Check call logged and emailed." : "Check call logged.");
      await loadAll();
    } catch (e) { setErr("Could not log check call. " + (e as Error).message); }
    finally { setBusy(false); }
  }

  async function upload(files: FileList | null) {
    if (!id || !files?.length) return;
    setBusy(true);
    for (const file of Array.from(files)) {
      const ext = (file.name.split(".").pop() || "bin").toLowerCase();
      const path = `${org}/loads/${uid()}.${ext}`;
      try {
        const hash = await sha256(file);
        const up = await sb.storage.from("documents").upload(path, file, { contentType: file.type || "application/octet-stream" });
        if (up.error) throw up.error;
        const r = await sb.from("documents").insert({ org_id: org, type: docType, storage_path: path, file_name: file.name, mime_type: file.type || null, size_bytes: file.size, sha256: hash, load_id: id, source: "upload" });
        if (r.error) {
          await sb.storage.from("documents").remove([path]);
          throw new Error(r.error.code === "23505" ? "that file is already uploaded." : r.error.message);
        }
      } catch (e) {
        setErr(`${file.name} not added: ${(e as Error).message}`);
      }
    }
    setBusy(false);
    await loadAll();
  }
  async function zipAll() {
    if (!docs.length) return;
    setBusy(true);
    setErr("");
    const r = await zipStoredDocs(docs, `Load-${f.load_number || "docs"}-paperwork.zip`);
    setBusy(false);
    if (r.failed.length) setErr(r.added ? `Zip saved without ${r.failed.join(", ")} (couldn't fetch).` : "Couldn't fetch any of the files for the zip.");
  }
  async function view(d: Doc) {
    const r = await sb.storage.from("documents").createSignedUrl(d.storage_path, 300);
    if (r.error) return setErr("Couldn't open the file. " + r.error.message);
    window.open(r.data.signedUrl, "_blank", "noopener");
  }

  if (!ready) return err ? <p className="note note-bad">{err}</p> : <div className="skel" aria-label="Loading"><i /><i /><i /><i /></div>;

  const lh = cents(f.linehaul) ?? 0, fsc = cents(f.fsc) ?? 0;
  const extra = charges.reduce((a, c) => a + c.amount_cents, 0);
  const total = (Number.isNaN(lh) ? 0 : lh) + (Number.isNaN(fsc) ? 0 : fsc) + extra;
  const carLh = cents(f.carrier_rate) ?? 0, carFsc = cents(f.carrier_fsc) ?? 0, carAcc = cents(f.carrier_acc) ?? 0;
  const carTotal = (Number.isNaN(carLh) ? 0 : carLh) + (Number.isNaN(carFsc) ? 0 : carFsc) + (Number.isNaN(carAcc) ? 0 : carAcc);
  const margin = total - carTotal;
  const miles = Number(f.loaded_miles) || 0, all = miles + (Number(f.empty_miles) || 0);
  const have = new Set(docs.map((d) => d.type));
  const isBrokered = f.dispatch_mode === "brokered";
  const selectedCarrier = carriers.find((c) => c.id === f.carrier_id);

  return (
    <>
      <div className="head">
        <div>
          <h1>{id ? `Load ${f.load_number}` : "New load"}</h1>
          <p className="muted">
            {id
              ? `${STATUS[f.status] ?? f.status} · ${isBrokered ? "Brokered to partner carrier" : "Own fleet"}${canMoney ? ` · billing: ${words(f.billing_status)}` : ""}`
              : "Enter a customer/broker load and run it with your fleet or broker it out to a partner carrier."}
          </p>
        </div>
        <div className="acts">
          <a className="btn" href="#/loads">Back to loads</a>
          {id && isBrokered && f.carrier_id && <button type="button" className="btn" onClick={() => openCarrierRateConPacket(org, id)}>Carrier Rate Con PDF</button>}
          {id && canEdit && <button type="button" className="btn" disabled={busy} onClick={runDeadhead}>Compute deadhead</button>}
          {id && canEdit && <button type="button" className="btn" disabled={busy} onClick={makeRoundTrip}>Create round trip</button>}
          {canEdit && <button type="button" className="btn btn-primary" disabled={busy} onClick={save}>{busy ? "Saving" : id ? "Save" : "Make the load"}</button>}
        </div>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}

      {id && (
        <nav className="subtabs" aria-label="Load detail sections">
          {(
            [
              ["all", "All sections"],
              ["overview", "Overview"],
              ["route", "Route & Stops"],
              ...(canMoney ? [["financials", "Financials"]] : []),
              ["documents", "Documents"],
              ["activity", "Activity"],
            ] as ["all" | "overview" | "route" | "financials" | "documents" | "activity", string][]
          ).map(([k, lbl]) => (
            <button key={k} type="button" className={`subtab${sec === k ? " is-active" : ""}`} style={{ background: "none", borderLeft: 0, borderRight: 0, borderTop: 0, cursor: "pointer" }} onClick={() => setSec(k)}>
              {lbl}
            </button>
          ))}
        </nav>
      )}

      {canMoney && (
        <div className="stats" style={{ borderBlockStart: 0, paddingBlockStart: 0 }}>
          <div><span className="muted small">Customer pays</span><div><b>{money(total, true)}</b></div></div>
          {isBrokered ? (
            <>
              <div><span className="muted small">Carrier pay</span><div><b>{money(carTotal, true)}</b></div></div>
              <div>
                <span className="muted small">Broker margin</span>
                <div style={{ color: margin >= 0 ? "var(--money-in)" : "var(--money-out)" }}>
                  <b>{money(margin, true)}</b>{total > 0 ? ` (${((margin / total) * 100).toFixed(1)}%)` : ""}
                </div>
              </div>
            </>
          ) : (
            <>
              <div><span className="muted small">Linehaul + fuel</span><div>{money(lh + fsc, true)}</div></div>
              <div><span className="muted small">Extra charges</span><div>{money(extra, true)}</div></div>
            </>
          )}
          <div><span className="muted small">Per loaded mile</span><div>{miles ? money(Math.round(total / miles), true) : "—"}</div></div>
          <div><span className="muted small">Per total mile</span><div>{all ? money(Math.round(total / all), true) : "—"}</div></div>
        </div>
      )}

      {showSec("overview") && (
      <div className="detail-grid" style={{ marginBlockStart: "var(--space-lg)" }}>
        <section className="card" aria-labelledby="h-basics">
          <h2 id="h-basics">The load</h2>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="cust">Customer or broker</label>
              {newCust === null ? (
                <select id="cust" value={f.customer_id} onChange={(e) => (e.target.value === "+new" ? setNewCust("") : set("customer_id", e.target.value))}>
                  <option value="">Pick one</option>
                  {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  <option value="+new">+ New customer</option>
                </select>
              ) : (
                <input id="cust" autoFocus value={newCust} onChange={(e) => setNewCust(e.target.value)} placeholder="New customer name" />
              )}
              {newCust !== null && <button type="button" className="link" onClick={() => setNewCust(null)}>Pick an existing one</button>}
            </div>
            <div className="field"><label htmlFor="ref">Their load # / ref</label><input id="ref" value={f.customer_ref} onChange={(e) => set("customer_ref", e.target.value)} /></div>
            <div className="field"><label htmlFor="po">PO numbers</label><input id="po" value={f.po_numbers} onChange={(e) => set("po_numbers", e.target.value)} placeholder="Comma between them" /></div>
            {id && (
              <div className="field">
                <label htmlFor="st">Status</label>
                <select id="st" value={f.status} onChange={(e) => set("status", e.target.value)}>
                  {Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </div>
            )}
          </div>
          <div className="form-grid">
            {canMoney && <div className="field"><label htmlFor="lh">Linehaul $</label><input id="lh" inputMode="decimal" value={f.linehaul} onChange={(e) => set("linehaul", e.target.value)} /></div>}
            {canMoney && <div className="field"><label htmlFor="fsc">Fuel surcharge $</label><input id="fsc" inputMode="decimal" value={f.fsc} onChange={(e) => set("fsc", e.target.value)} /></div>}
            <div className="field"><label htmlFor="lm">Loaded miles</label><input id="lm" inputMode="decimal" value={f.loaded_miles} onChange={(e) => set("loaded_miles", e.target.value)} /></div>
            <div className="field"><label htmlFor="em">Empty miles</label><input id="em" inputMode="decimal" value={f.empty_miles} onChange={(e) => set("empty_miles", e.target.value)} /></div>
          </div>
        </section>

        <section className="card" aria-labelledby="h-freight">
          <h2 id="h-freight">Equipment and freight</h2>
          <div className="form-grid">
            <div className="field"><label htmlFor="eq">Equipment</label>
              <select id="eq" value={f.equipment_type} onChange={(e) => set("equipment_type", e.target.value)}>{EQUIP.map((x) => <option key={x} value={x}>{words(x)}</option>)}</select></div>
            <div className="field"><label htmlFor="tk">Truck</label>
              <select id="tk" value={f.truck_id} onChange={(e) => set("truck_id", e.target.value)}><option value="">None yet</option>{trucks.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
            <div className="field"><label htmlFor="tl">Trailer</label>
              <select id="tl" value={f.trailer_id} onChange={(e) => set("trailer_id", e.target.value)}><option value="">None yet</option>{trailers.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></div>
            <div className="field"><label htmlFor="cm">Commodity</label><input id="cm" value={f.commodity} onChange={(e) => set("commodity", e.target.value)} /></div>
            <div className="field"><label htmlFor="wt">Weight (lbs)</label><input id="wt" inputMode="numeric" value={f.weight_lbs} onChange={(e) => set("weight_lbs", e.target.value)} /></div>
            {f.equipment_type === "reefer" && <>
              <div className="field"><label htmlFor="tmin">Temp min °F</label><input id="tmin" inputMode="decimal" value={f.temp_min_f} onChange={(e) => set("temp_min_f", e.target.value)} /></div>
              <div className="field"><label htmlFor="tmax">Temp max °F</label><input id="tmax" inputMode="decimal" value={f.temp_max_f} onChange={(e) => set("temp_max_f", e.target.value)} /></div>
            </>}
            <label className="small" style={{ display: "flex", gap: 8, alignItems: "center", minHeight: 44 }}>
              <input type="checkbox" checked={f.hazmat} onChange={(e) => set("hazmat", e.target.checked)} /> Hazmat
            </label>
          </div>
          {(!trucks.length || !trailers.length) && <p className="muted small">No {!trucks.length ? "trucks" : "trailers"} yet. Add them under Fleet.</p>}
        </section>
      </div>
      )}

      {showSec("route") && (
      <section className="card" aria-labelledby="h-stops" style={{ marginBlockStart: "var(--space-lg)" }}>
        <div className="head" style={{ margin: 0 }}><h2 id="h-stops">Stops</h2>
          <div className="acts">
            <button type="button" className="btn" onClick={() => setStops((p) => [...p.slice(0, -1), blankStop("pickup"), ...p.slice(-1)])}>Add pickup</button>
            <button type="button" className="btn" onClick={() => setStops((p) => [...p, blankStop("delivery")])}>Add delivery</button>
          </div>
        </div>
        {stops.map((s, i) => (
          <fieldset key={s.key} style={{ border: "1px solid var(--color-rule)", borderRadius: "var(--radius-inner)", padding: "var(--space-md)", display: "grid", gap: "var(--space-sm)" }}>
            <legend className="small"><b>Stop {i + 1}</b></legend>
            <div className="form-grid">
              <div className="field"><label htmlFor={`t${s.key}`}>Type</label>
                <select id={`t${s.key}`} value={s.type} onChange={(e) => setStop(s.key, "type", e.target.value)}>{STOP_TYPES.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
              <div className="field"><label htmlFor={`n${s.key}`}>Place name / Search</label>
                <AddressInput org={org} value={s.name} placeholder="Facility, street, or city…" onTextChange={(v) => setStop(s.key, "name", v)} onSelect={(pl) => applyPlace(s.key, pl)} />
              </div>
              <div className="field"><label htmlFor={`a${s.key}`}>Street</label><input id={`a${s.key}`} value={s.line1} onChange={(e) => setStop(s.key, "line1", e.target.value)} /></div>
              <div className="field"><label htmlFor={`c${s.key}`}>City</label><input id={`c${s.key}`} value={s.city} onChange={(e) => setStop(s.key, "city", e.target.value)} /></div>
              <div className="field"><label htmlFor={`s${s.key}`}>State</label><input id={`s${s.key}`} maxLength={2} value={s.state} onChange={(e) => setStop(s.key, "state", e.target.value)} /></div>
              <div className="field"><label htmlFor={`z${s.key}`}>ZIP</label><input id={`z${s.key}`} inputMode="numeric" value={s.zip} onChange={(e) => setStop(s.key, "zip", e.target.value)} /></div>
            </div>
            <div className="form-grid">
              <div className="field"><label htmlFor={`as${s.key}`}>Appointment from</label><input id={`as${s.key}`} type="datetime-local" value={s.appt_start} onChange={(e) => setStop(s.key, "appt_start", e.target.value)} /></div>
              <div className="field"><label htmlFor={`ae${s.key}`}>Appointment to</label><input id={`ae${s.key}`} type="datetime-local" value={s.appt_end} onChange={(e) => setStop(s.key, "appt_end", e.target.value)} /></div>
              <div className="field"><label htmlFor={`r${s.key}`}>PU / delivery #</label><input id={`r${s.key}`} value={s.ref_number} onChange={(e) => setStop(s.key, "ref_number", e.target.value)} /></div>
              <div className="field"><label htmlFor={`cn${s.key}`}>Contact</label><input id={`cn${s.key}`} value={s.contact_name} onChange={(e) => setStop(s.key, "contact_name", e.target.value)} /></div>
              <div className="field"><label htmlFor={`cp${s.key}`}>Phone</label><input id={`cp${s.key}`} type="tel" value={s.contact_phone} onChange={(e) => setStop(s.key, "contact_phone", e.target.value)} /></div>
            </div>
            <div className="field"><label htmlFor={`i${s.key}`}>Instructions for the driver</label><textarea id={`i${s.key}`} rows={2} value={s.instructions} onChange={(e) => setStop(s.key, "instructions", e.target.value)} /></div>
            <div className="acts">
              <button type="button" className="btn" disabled={i === 0} onClick={() => moveStop(i, -1)} aria-label={`Move stop ${i + 1} up`}>Up</button>
              <button type="button" className="btn" disabled={i === stops.length - 1} onClick={() => moveStop(i, 1)} aria-label={`Move stop ${i + 1} down`}>Down</button>
              <button type="button" className="btn" disabled={stops.length <= 2} onClick={() => setStops((p) => p.filter((x) => x.key !== s.key))}>Remove stop</button>
            </div>
          </fieldset>
        ))}
        {id && <p className="muted small">Stop changes save with the Save button.</p>}
      </section>
      )}

      {(showSec("financials") || showSec("overview")) && (
      <div className="detail-grid" style={{ marginBlockStart: "var(--space-lg)" }}>
        {canMoney && showSec("financials") && (
        <section className="card" aria-labelledby="h-chg">
          <h2 id="h-chg">Extra charges</h2>
          <p className="muted small">Detention, lumper, layover, stop-offs. Billed to the customer.</p>
          {charges.length > 0 && (
            <table className="tbl"><tbody>
              {charges.map((c) => (
                <tr key={c.key}><td>{c.name}{c.note && <div className="muted small">{c.note}</div>}</td>
                  <td className="num">{c.quantity !== 1 ? `${c.quantity} × ${money(c.unit_rate_cents, true)}` : ""}</td>
                  <td className="num">{money(c.amount_cents, true)}</td>
                  <td><button type="button" className="link" onClick={() => dropCharge(c)}>Remove</button></td></tr>
              ))}
            </tbody></table>
          )}
          <div className="form-grid">
            <div className="field"><label htmlFor="ct">Charge</label>
              <select id="ct" value={chg.code} onChange={(e) => setChg({ ...chg, code: e.target.value })}><option value="">Pick one</option>{types.map((t) => <option key={t.id} value={t.code}>{t.name}</option>)}</select></div>
            <div className="field"><label htmlFor="cq">Qty / hours</label><input id="cq" inputMode="decimal" value={chg.qty} onChange={(e) => setChg({ ...chg, qty: e.target.value })} /></div>
            <div className="field"><label htmlFor="cr">Rate $</label><input id="cr" inputMode="decimal" value={chg.rate} onChange={(e) => setChg({ ...chg, rate: e.target.value })} /></div>
            <div className="field"><label htmlFor="cnote">Note</label><input id="cnote" value={chg.note} onChange={(e) => setChg({ ...chg, note: e.target.value })} /></div>
            <button type="button" className="btn" onClick={addCharge}>Add charge</button>
          </div>
        </section>
        )}

        {showSec("overview") && (
        <section className="card" aria-labelledby="h-drv">
          <div className="head" style={{ margin: 0 }}>
            <h2 id="h-drv">{isBrokered ? "Partner Carrier (Brokered)" : "Dispatch & Coverage"}</h2>
            <div className="filters" role="group" aria-label="Dispatch mode" style={{ margin: 0 }}>
              <button type="button" className="chip" aria-current={!isBrokered ? "true" : undefined}
                disabled={!!id && f.carrier_pay_status === "paid"}
                onClick={() => (id && isBrokered ? releaseCarrier() : set("dispatch_mode", "fleet"))}>
                Own fleet / O/O
              </button>
              <button type="button" className="chip" aria-current={isBrokered ? "true" : undefined}
                disabled={!!id && lds.length > 0}
                onClick={() => set("dispatch_mode", "brokered")}>
                Broker to carrier
              </button>
            </div>
          </div>

          {isBrokered ? (
            <div style={{ display: "grid", gap: "var(--space-sm)", marginTop: "var(--space-sm)" }}>
              <div className="form-grid">
                <div className="field" style={{ gridColumn: "1 / -1" }}>
                  <label htmlFor="car-sel">Partner carrier</label>
                  <select id="car-sel" value={f.carrier_id} onChange={(e) => set("carrier_id", e.target.value)}>
                    <option value="">Select partner carrier…</option>
                    {carriers.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}{c.mc_number ? ` · ${c.mc_number}` : ""}{c.authority_status === "authorized" ? " ✓" : ""}
                      </option>
                    ))}
                  </select>
                  {selectedCarrier && (
                    <span className="muted small">
                      {selectedCarrier.authority_status === "authorized" ? "✓ FMCSA Authorized" : "Verify FMCSA"}
                      {canMoney && selectedCarrier.quickpay_enabled ? ` · QuickPay ${((Number(selectedCarrier.quickpay_fee_pct ?? 0)) * 100).toFixed(1)}%` : ""}
                      {selectedCarrier.dispatch_email ? ` · ${selectedCarrier.dispatch_email}` : ""}
                    </span>
                  )}
                </div>
                {canMoney && <div className="field"><label htmlFor="crl">Carrier rate $</label><input id="crl" inputMode="decimal" value={f.carrier_rate} onChange={(e) => set("carrier_rate", e.target.value)} placeholder="0.00" /></div>}
                {canMoney && <div className="field"><label htmlFor="crf">Carrier FSC $</label><input id="crf" inputMode="decimal" value={f.carrier_fsc} onChange={(e) => set("carrier_fsc", e.target.value)} placeholder="0.00" /></div>}
                {canMoney && <div className="field"><label htmlFor="cra">Carrier accessorials $</label><input id="cra" inputMode="decimal" value={f.carrier_acc} onChange={(e) => set("carrier_acc", e.target.value)} placeholder="0.00" /></div>}
              </div>
              <div className="acts" style={{ flexWrap: "wrap" }}>
                {id && <button type="button" className="btn btn-primary" disabled={busy || !f.carrier_id} onClick={assignCarrier}>Save carrier dispatch</button>}
                {id && f.carrier_id && <button type="button" className="btn" onClick={() => openCarrierRateConPacket(org, id)}>Carrier Rate Con PDF</button>}
                {id && f.carrier_id && <button type="button" className="btn" disabled={busy} onClick={sendCarrierRateCon}>{f.carrier_ratecon_sent_at ? "Resend Rate Con" : "Mark / Email Rate Con"}</button>}
                <a className="btn" href="#/rec?kind=carrier">+ New carrier</a>
                {canMoney && id && f.carrier_id && <a className="link" href="#/brokerage?tab=pay">Carrier Pay ({words(f.carrier_pay_status)})</a>}
              </div>
              {f.carrier_ratecon_sent_at && <p className="muted small">Carrier Rate Con sent {fmtDateTime(f.carrier_ratecon_sent_at)}</p>}
              {!id && <p className="muted small">Carrier assignment saves when you click Make the load.</p>}
            </div>
          ) : !id ? <p className="muted small">Make the load first, then assign a company driver or owner-operator (or switch to Broker to carrier above).</p> : <>
            {lds.length ? (
              <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 8 }}>
                {lds.map((d) => {
                  const trName = trucks.find((t) => t.id === d.truck_id)?.name;
                  const tlName = trailers.find((t) => t.id === d.trailer_id)?.name;
                  return (
                    <li key={d.id} className="acts" style={{ justifyContent: "space-between" }}>
                      <span>
                        {d.drivers ? `${d.drivers.first_name} ${d.drivers.last_name}` : "Driver"}{" "}
                        <span className="tag">{ROLES.find((r) => r[0] === d.role)?.[1] ?? d.role}</span>
                        {trName && <span className="tag">Truck {trName}</span>}
                        {tlName && <span className="tag">Trl {tlName}</span>}
                      </span>
                      <button type="button" className="link" onClick={() => unassign(d)}>Take off load</button>
                    </li>
                  );
                })}
              </ul>
            ) : <p className="small"><span className="tag">No driver</span> Nobody is on this load yet.</p>}
            <div className="form-grid">
              <div className="field"><label htmlFor="dp">Driver</label>
                <select id="dp" value={pick.driver} onChange={(e) => { setConflicts(null); setPick({ ...pick, driver: e.target.value }); }}>
                  <option value="">Pick a driver</option>
                  {drivers.filter((d) => !lds.some((x) => x.driver_id === d.id)).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select></div>
              <div className="field"><label htmlFor="dr">As</label>
                <select id="dr" value={pick.role} onChange={(e) => setPick({ ...pick, role: e.target.value })}>{ROLES.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
              <div className="field"><label htmlFor="dtk">Leg truck</label>
                <select id="dtk" value={pick.truck_id} onChange={(e) => setPick({ ...pick, truck_id: e.target.value })}><option value="">Use load truck</option>{trucks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
              <div className="field"><label htmlFor="dtl">Leg trailer</label>
                <select id="dtl" value={pick.trailer_id} onChange={(e) => setPick({ ...pick, trailer_id: e.target.value })}><option value="">Use load trailer</option>{trailers.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
              <button type="button" className="btn btn-primary" disabled={!pick.driver} onClick={() => assign()}>Assign</button>
            </div>
            {!drivers.length && <p className="muted small">No drivers yet. Add them under Drivers.</p>}
            {conflicts && (
              <div className="note note-warn" role="alert">
                <span>⚠ Double booked: this driver is already on {conflicts.map((c) => c.load_number).join(", ")} at the same time.</span>
                <span className="acts">
                  <button type="button" className="btn" onClick={() => assign(true)}>Assign anyway</button>
                  <button type="button" className="link" onClick={() => setConflicts(null)}>Cancel</button>
                </span>
              </div>
            )}
          </>}
        </section>
        )}
      </div>
      )}

      {(showSec("documents") || showSec("overview")) && (
      <div className="detail-grid" style={{ marginBlockStart: "var(--space-lg)" }}>
        {showSec("documents") && (
        <section className="card" aria-labelledby="h-docs">
          <h2 id="h-docs">Paperwork</h2>
          {!id ? <p className="muted small">Make the load first, then add the BOL and POD.</p> : <>
            <p className="small">
              {["rate_con", "bol", "pod"].map((t) => (
                <span key={t} style={{ marginInlineEnd: 12 }}>{have.has(t) ? "✓" : "✗"} {DOC_TYPES.find((d) => d[0] === t)![1]} {have.has(t) ? "" : "missing"}</span>
              ))}
            </p>
            {docs.length > 0 && (
              <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 6 }}>
                {docs.map((d) => (
                  <li key={d.id} className="acts" style={{ justifyContent: "space-between" }}>
                    <span><span className="tag">{DOC_TYPES.find((x) => x[0] === d.type)?.[1] ?? words(d.type)}</span> {d.file_name ?? "File"}</span>
                    <button type="button" className="link" onClick={() => view(d)}>Open</button>
                  </li>
                ))}
              </ul>
            )}
            {docs.length > 1 && (
              <div className="acts" style={{ marginBlockStart: 8 }}>
                <button type="button" className="btn" disabled={busy} onClick={zipAll}>Download all ({docs.length}) as .zip</button>
              </div>
            )}
            <div className="form-grid">
              <div className="field"><label htmlFor="dt">Kind</label>
                <select id="dt" value={docType} onChange={(e) => setDocType(e.target.value)}>{DOC_TYPES.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
              <div className="field"><label htmlFor="df">File</label>
                <input id="df" type="file" accept="application/pdf,image/*" multiple disabled={busy} onChange={(e) => { upload(e.target.files); e.target.value = ""; }} /></div>
            </div>
          </>}
        </section>
        )}

        {showSec("overview") && (
        <section className="card" aria-labelledby="h-notes">
          <h2 id="h-notes">Notes</h2>
          <div className="field"><label htmlFor="dn">For the driver</label><textarea id="dn" rows={3} value={f.driver_notes} onChange={(e) => set("driver_notes", e.target.value)} /></div>
          <div className="field"><label htmlFor="on">Office only</label><textarea id="on" rows={3} value={f.notes} onChange={(e) => set("notes", e.target.value)} /></div>
        </section>
        )}
      </div>
      )}

      {id && showSec("activity") && (
        <section className="card" aria-labelledby="h-cc" style={{ marginBlockStart: "var(--space-lg)" }}>
          <h2 id="h-cc">Check calls, stop events &amp; activity</h2>
          <p className="muted small">Log driver check calls, arrivals, status changes, and broker updates.</p>
          <div className="form-grid">
            <div className="field"><label htmlFor="ccs">Related stop (optional)</label>
              <select id="ccs" value={ccStop} onChange={(e) => setCcStop(e.target.value)}>
                <option value="">General load check call</option>
                {stops.filter((s) => s.id).map((s, idx) => <option key={s.key} value={s.id!}>Stop {idx + 1}: {s.city || s.name}</option>)}
              </select>
            </div>
            <div className="field" style={{ gridColumn: "span 2" }}><label htmlFor="ccn">Update note</label>
              <input id="ccn" value={ccNote} onChange={(e) => setCcNote(e.target.value)} placeholder="Driver passed Indianapolis I-70 on schedule, ETA 14:30" />
            </div>
            <div className="field" style={{ justifyContent: "end" }}>
              <label className="small" style={{ display: "flex", alignItems: "center", gap: 6, minHeight: 40 }}>
                <input type="checkbox" checked={ccEmail} onChange={(e) => setCcEmail(e.target.checked)} />
                Email broker check-call
              </label>
            </div>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={addCheckCall}>Log check call</button>
          </div>
          {(events.length > 0 || history.length > 0) ? (
            <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 6 }}>
              {events.map((ev) => (
                <li key={ev.id} className="acts" style={{ justifyContent: "space-between", borderBottom: "1px solid var(--color-rule)", paddingBlock: 6 }}>
                  <span><span className="tag">{words(ev.kind)}</span> {ev.note ?? "Recorded"}</span>
                  <span className="muted small">{fmtDateTime(ev.occurred_at)} · {ev.source}</span>
                </li>
              ))}
              {history.map((h) => (
                <li key={h.id} className="acts" style={{ justifyContent: "space-between", borderBottom: "1px solid var(--color-rule)", paddingBlock: 6 }}>
                  <span><span className="tag">Status</span> {h.from_status ? `${words(h.from_status)} → ` : ""}{words(h.to_status)}{h.note ? ` · ${h.note}` : ""}</span>
                  <span className="muted small">{fmtDateTime(h.changed_at)}</span>
                </li>
              ))}
            </ul>
          ) : <p className="muted small">No check calls or status updates logged yet.</p>}
        </section>
      )}
    </>
  );
}
