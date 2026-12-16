// Demo data for the client preview. All names, companies and numbers are made up.
// Dates are relative to today so the demo always looks current.
import colsTxt from "./ref/cols.txt?raw";

export type R = Record<string, any>;
export const DB: Record<string, R[]> = {};

// ---- column defaults from cols.txt ----
const COLS: Record<string, [string, string, string | undefined][]> = {};
for (const line of colsTxt.split(/\r?\n/)) {
  const m = line.match(/^(\w+): (.*)$/);
  if (!m) continue;
  COLS[m[1]] = m[2].split(", ").map((c) => {
    const [nt, def] = c.split("=");
    const [n, t] = nt.split(":");
    return [n, t ?? "", def];
  });
}

let seq = 1;
export const uid = () => "d0000000-0000-4000-8000-" + (seq++).toString(16).padStart(12, "0");
const NOW = new Date();
export const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
export const day = (n: number) => { const d = new Date(NOW); d.setDate(d.getDate() + n); return iso(d); };
export const ts = (n: number, h = 8, m = 0) => { const d = new Date(NOW); d.setDate(d.getDate() + n); d.setHours(h, m, 0, 0); return d.toISOString(); };

function defVal(t: string, def: string | undefined, col: string) {
  if (col === "required_docs") return ["rate_con", "bol", "pod"];
  if (def === undefined) return t.endsWith("[]") ? null : null;
  if (def.startsWith("gen_random_uuid")) return undefined;
  if (def.startsWith("now(")) return NOW.toISOString();
  if (def === "current_date") return iso(NOW);
  if (def === "{}") return t === "jsonb" ? {} : [];
  if (def === "true" || def === "false") return def === "true";
  if (/^-?\d+(\.\d+)?$/.test(def)) return Number(def);
  return def;
}

export function add(table: string, o: R): R {
  const row: R = {};
  for (const [n, t, def] of COLS[table] ?? []) row[n] = defVal(t, def, n);
  Object.assign(row, o);
  if ("id" in row && !row.id && (COLS[table] ?? []).some((c) => c[0] === "id")) row.id = uid();
  if ("org_id" in row && !row.org_id) row.org_id = ORG;
  (DB[table] ??= []).push(row);
  return row;
}

// ---- RNG ----
let s = 20261115;
const rnd = () => { s |= 0; s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));

// ---- org and people ----
export const ORG = "d0000000-0000-4000-8000-0000000000aa";
export const USER_ID = "d0000000-0000-4000-8000-0000000000ab";
export const USER_EMAIL = "demo@haulcheck.app";
export const DRIVER_USER_ID = "d0000000-0000-4000-8000-0000000000ac";
export const DRIVER_EMAIL = "jake@millerfreight.demo";
export const DISPATCHER_USER_ID = "d0000000-0000-4000-8000-0000000000ad";
export const DISPATCHER_EMAIL = "rachel@millerfreight.demo";
export const ACCOUNTANT_USER_ID = "d0000000-0000-4000-8000-0000000000ae";
export const ACCOUNTANT_EMAIL = "maya@millerfreight.demo";

add("organizations", { id: ORG, name: "Miller Freight LLC", legal_name: "Miller Freight LLC", mc_number: "MC-1184520", dot_number: "3812207",
  email: "dispatch@millerfreight.example", phone: "(317) 555-0142", plan: "fleet", timezone: "America/Indiana/Indianapolis",
  address: { line1: "4100 W Raymond St", city: "Indianapolis", state: "IN", zip: "46241" }, tax_set_aside_pct: 0.25,
  settings: { invoice_prefix: "MF-", load_prefix: "L-", fuel_mpg: 6.5, fuel_price_cents: 385,
    numbering: { load: { prefix: "L-" }, invoice: { prefix: "MF-" }, settlement: { prefix: "S-" }, work_order: { prefix: "WO-" } },
    branding: { remit_to: "Miller Freight LLC · 4100 W Raymond St, Indianapolis, IN 46241", invoice_footer: "Thank you for hauling with Miller Freight LLC. Remit payment within terms shown.", primary_color: "#0A2342", accent_color: "#FFC857", tracking_color: "#0A2342", tracking_tagline: "Real-time GPS freight visibility by Miller Freight LLC" } },
  created_at: ts(-120) });

const owner = add("members", { org_id: ORG, user_id: USER_ID, role: "owner", first_name: "Adam", last_name: "Miller", phone: "(317) 555-0142", joined_at: ts(-120), permission_overrides: {} });
const disp = add("members", { org_id: ORG, user_id: DISPATCHER_USER_ID, role: "dispatcher", first_name: "Rachel", last_name: "Moore", phone: "(317) 555-0187", joined_at: ts(-90), permission_overrides: {} });
const drvMember = add("members", { org_id: ORG, user_id: DRIVER_USER_ID, role: "driver", first_name: "Jake", last_name: "Thompson", phone: "(317) 555-0111", joined_at: ts(-110), permission_overrides: {} });
export const OWNER_MEMBER = owner.id;
export const DISPATCHER_MEMBER = disp.id;
export const DRIVER_MEMBER = drvMember.id;

// pay
const ppCo = add("pay_profiles", { name: "Company 28%", applies_to: "driver", is_default: true });
add("pay_rules", { pay_profile_id: ppCo.id, kind: "revenue_pct", pct: 0.28, pct_basis: "linehaul", effective_from: day(-365) });
const ppMile = add("pay_profiles", { name: "62¢ per mile", applies_to: "driver" });
add("pay_rules", { pay_profile_id: ppMile.id, kind: "per_loaded_mile", rate_cents: 62, effective_from: day(-365) });
add("pay_rules", { pay_profile_id: ppMile.id, kind: "detention_hourly", rate_cents: 2000, free_units: 2, effective_from: day(-365) });
const ppOO = add("pay_profiles", { name: "Owner-operator 88%", applies_to: "owner" });
add("pay_rules", { pay_profile_id: ppOO.id, kind: "revenue_pct", pct: 0.88, pct_basis: "gross", effective_from: day(-365) });

const D = (o: R) => add("drivers", { cdl_state: "IN", cdl_class: "A", terminal: "Indianapolis", haul_scope: "otr", dispatch_blocked: false, dispatcher_member_id: disp.id, created_at: ts(-100), ...o });
const jake = D({ member_id: drvMember.id, first_name: "Jake", last_name: "Thompson", phone: "(317) 555-0111", email: DRIVER_EMAIL, employment_type: "company_driver", driver_code: "JT", hire_date: day(-410),
  cdl_number: "IN4417-2201", cdl_expires_on: day(510), medical_expires_on: day(240), pay_profile_id: ppCo.id, dispatcher_id: disp.id, cdl_endorsements: ["N", "T"] });
const mike = D({ first_name: "Mike", last_name: "Reynolds", phone: "(317) 555-0122", email: "mike@example.com", employment_type: "company_driver", driver_code: "MR", hire_date: day(-300),
  cdl_number: "IN5520-8812", cdl_expires_on: day(9), medical_expires_on: day(160), pay_profile_id: ppMile.id, dispatcher_id: disp.id });
const carlos = D({ first_name: "Carlos", last_name: "Ramirez", phone: "(317) 555-0133", email: "carlos@example.com", employment_type: "owner_operator", driver_code: "CR", terminal: "Chicago", haul_scope: "regional", hire_date: day(-220),
  cdl_number: "IN7781-0045", cdl_expires_on: day(700), medical_expires_on: day(300), pay_profile_id: ppOO.id, dispatcher_id: disp.id, cdl_endorsements: ["H", "N"], hazmat_expires_on: day(400) });
const tyler = D({ first_name: "Tyler", last_name: "Brooks", phone: "(317) 555-0144", email: "tyler@example.com", employment_type: "company_driver", driver_code: "TB", haul_scope: "local", hire_date: day(-150),
  cdl_number: "IN9902-3317", cdl_expires_on: day(620), medical_expires_on: day(20), pay_profile_id: ppCo.id, dispatcher_id: disp.id });
const drivers = [jake, mike, carlos, tyler];
const fullName = (d: R) => d.first_name + " " + d.last_name;

// fleet
const T = (unit: string, make: string, model: string, year: number, odo: number, o: R = {}) => add("assets", { kind: "truck", unit_number: unit, make, model, year, odometer_miles: odo,
  vin: "1XK" + unit + "ZX" + int(100000, 999999), plate: "TRK" + unit, plate_state: "IN", registration_expires_on: day(int(60, 300)), insurance_policy: "PL-88" + unit,
  insurance_expires_on: day(int(90, 330)), annual_inspection_on: day(-int(30, 300)), eld_provider: "Motive", created_at: ts(-200), ...o });
const t101 = T("101", "Freightliner", "Cascadia", 2021, 412880);
const t102 = T("102", "Kenworth", "T680", 2020, 538210, { registration_expires_on: day(12) });
const t103 = T("103", "Volvo", "VNL 860", 2022, 268450);
const t104 = T("104", "Peterbilt", "579", 2019, 611730, { owner_driver_id: carlos.id, owner_pay_profile_id: ppOO.id });
const TR = (unit: string, eq: string, year: number) => add("assets", { kind: "trailer", unit_number: unit, equipment_type: eq, make: eq === "reefer" ? "Utility" : "Wabash", model: eq === "reefer" ? "3000R" : "DuraPlate",
  year, vin: "1JJ" + unit + "V" + int(100000, 999999), plate: "TL" + unit, plate_state: "IN", registration_expires_on: day(int(40, 330)), annual_inspection_on: day(-int(30, 330)), created_at: ts(-200) });
const r5301 = TR("5301", "dry_van", 2020), r5302 = TR("5302", "reefer", 2021), r5303 = TR("5303", "dry_van", 2019);
const pairs: [R, R, R][] = [[jake, t101, r5301], [mike, t102, r5303], [carlos, t104, r5302], [tyler, t103, r5301]];
for (const [d, t, r] of pairs) add("asset_assignments", { truck_id: t.id, trailer_id: r.id, driver_id: d.id, role: "primary", starts_on: day(-90) });
for (const t of [t101, t102, t103, t104]) for (let w = 8; w >= 0; w -= 2) add("odometer_readings", { asset_id: t.id, read_on: day(-w * 7), miles: t.odometer_miles - w * 3900, source: "eld" });

// contacts
const C = (name: string, o: R = {}) => add("customers", { name, phone: "(555) 555-0" + int(100, 199), payment_terms_days: 30, created_at: ts(-150),
  billing_email: "ap@" + name.toLowerCase().replace(/[^a-z]+/g, "") + ".example", ...o });
const summit = C("Summit Logistics", { mc_number: "MC-664201", address: { line1: "200 S Wacker Dr", city: "Chicago", state: "IL", zip: "60606" } });
const lakeshore = C("Lakeshore Freight Brokers", { mc_number: "MC-731145", address: { line1: "1 Woodward Ave", city: "Detroit", state: "MI", zip: "48226" } });
const blueridge = C("Blue Ridge Transport Partners", { mc_number: "MC-552987", payment_terms_days: 21, address: { line1: "300 S Tryon St", city: "Charlotte", state: "NC", zip: "28202" } });
const prairie = C("Prairie Lane Logistics", { mc_number: "MC-801233", address: { line1: "1100 Main St", city: "Kansas City", state: "MO", zip: "64105" } });
const hartwell = C("Hartwell Foods", { is_broker: false, address: { line1: "8800 Industrial Pkwy", city: "Columbus", state: "OH", zip: "43219" } });
const granite = C("Granite Building Supply", { is_broker: false, payment_terms_days: 15, address: { line1: "55 Quarry Rd", city: "Louisville", state: "KY", zip: "40213" } });

// partner carriers & independent owner-operators (brokerage dispatch)
const CAR = (name: string, o: R = {}) => add("carriers", {
  name, carrier_kind: "carrier", phone: "(555) 555-0" + int(200, 299),
  payment_terms_days: 30, w9_on_file: true, packet_signed_on: day(-90),
  auto_liability_expires_on: day(180), cargo_insurance_expires_on: day(200), cargo_limit_cents: 10000000,
  authority_status: "authorized", onboarding_status: "active", equipment_types: ["dry_van"],
  created_at: ts(-120), ...o,
});
const heartland = CAR("Heartland Express Fleet LLC", {
  mc_number: "MC-842190", dot_number: "3120491", dispatch_name: "Samir Patel",
  dispatch_email: "dispatch@heartlandfleet.example", billing_email: "ap@heartlandfleet.example",
  quickpay_enabled: true, quickpay_fee_pct: 0.03, preferred_lanes: "Midwest ↔ Southeast",
  address: { line1: "1420 Commerce Pkwy", city: "Indianapolis", state: "IN", zip: "46241" },
  fmcsa_verified_at: ts(-15),
  fmcsa_data: { verified: true, status: "authorized", dot_number: "3120491", mc_number: "842190", legal_name: "HEARTLAND EXPRESS FLEET LLC", safety_rating: "Satisfactory", bipd_insurance_on_file: "$1,000,000" },
});
const northstar = CAR("Northstar Owner-Op Transport", {
  carrier_kind: "owner_operator", mc_number: "MC-910442", dot_number: "3498112",
  dispatch_name: "Darius Vance", dispatch_email: "darius@northstaroo.example", billing_email: "darius@northstaroo.example",
  factoring_company: "Triumph Business Capital", factoring_email: "noa@triumph.example",
  equipment_types: ["dry_van", "reefer"], preferred_lanes: "OH / IN / IL / GA",
  auto_liability_expires_on: day(16),
  address: { line1: "808 Freight Ave", city: "Columbus", state: "OH", zip: "43219" },
});
const crestline = CAR("Crestline Refrigerated Carriers", {
  mc_number: "MC-775310", dot_number: "2981140", dispatch_name: "Elena Gomez",
  dispatch_email: "ops@crestlinereefer.example", billing_email: "billing@crestlinereefer.example",
  quickpay_enabled: true, quickpay_fee_pct: 0.025, equipment_types: ["reefer"],
  address: { line1: "330 Cold Chain Way", city: "Chicago", state: "IL", zip: "60609" },
});
const keystone = C("Keystone Factoring", { is_broker: false, is_factoring_company: true, factoring_fee_pct: 0.025, address: { line1: "10 Market St", city: "Pittsburgh", state: "PA", zip: "15222" } });
const brokers = [summit, lakeshore, blueridge, prairie, hartwell, granite];

type City = [string, string, number, number, string];
const CITIES: City[] = [
  ["Indianapolis", "IN", 39.77, -86.16, "46241"], ["Chicago", "IL", 41.88, -87.63, "60638"], ["Columbus", "OH", 39.96, -83.0, "43219"],
  ["Louisville", "KY", 38.25, -85.76, "40213"], ["Nashville", "TN", 36.16, -86.78, "37210"], ["Atlanta", "GA", 33.75, -84.39, "30336"],
  ["Memphis", "TN", 35.15, -90.05, "38118"], ["St. Louis", "MO", 38.63, -90.2, "63110"], ["Detroit", "MI", 42.33, -83.05, "48209"],
  ["Cincinnati", "OH", 39.1, -84.51, "45246"], ["Kansas City", "MO", 39.1, -94.58, "64120"], ["Pittsburgh", "PA", 40.44, -80.0, "15205"],
  ["Charlotte", "NC", 35.23, -80.84, "28208"], ["Dallas", "TX", 32.78, -96.8, "75212"], ["Fort Wayne", "IN", 41.08, -85.14, "46803"],
];
const PLACES = ["Distribution Center", "Cold Storage", "Warehouse #4", "Fulfillment Center", "Cross Dock", "Plant 2", "Logistics Park"];
const SHIPPERS = ["Midwest Paper Co", "Ridgeway Foods", "Cardinal Plastics", "Heartland Grain", "Oakmont Beverage", "Lakeside Steel", "Sunrise Produce", "Pioneer Packaging"];
const dist = (a: City, b: City) => Math.round(Math.hypot((a[2] - b[2]) * 69, (a[3] - b[3]) * 53) * 1.18);

for (const c of CITIES.slice(0, 6)) add("locations", { name: pick(SHIPPERS) + " " + pick(PLACES), address: { line1: int(100, 9900) + " Commerce Dr", city: c[0], state: c[1], zip: c[4] },
  lat: c[2], lng: c[3], contact_name: pick(["Dana", "Luis", "Sam", "Priya", "Tom"]) + " (shipping)", contact_phone: "(555) 555-01" + int(10, 99), hours: "Mon–Fri 6a–4p" });

const CT: Record<string, R> = {};
for (const [code, name, treat, i] of [["DET", "Detention", "passthrough", 1], ["LUMP", "Lumper", "reimburse", 2], ["TONU", "Truck order not used", "passthrough", 3], ["LAY", "Layover", "passthrough", 4], ["STOP", "Extra stop", "passthrough", 5]] as [string, string, string, number][])
  CT[code] = add("charge_types", { code, name, driver_treatment: treat, sort_order: i * 10 });

// ---- loads ----
let loadNo = 1040;
type Spec = { d?: R; st: string; bill?: string; cust: R; from: City; to: City; pu: number; del: number; extra?: City; rate?: number; src?: string; docs?: string[]; eq?: string };
export const LOADS: R[] = [];
function mkLoad(sp: Spec) {
  const miles = dist(sp.from, sp.to) + (sp.extra ? 60 : 0);
  const rpm = sp.rate ?? (2.1 + rnd() * 0.9);
  const linehaul = Math.round(miles * rpm) * 100;
  const fsc = Math.round(miles * 0.42) * 100;
  const pair = pairs.find((p) => p[0] === sp.d);
  const relay = sp.src === "relay";
  const l = add("loads", { load_number: "L-" + loadNo++, customer_id: sp.cust.id, customer_ref: (relay ? "T-" : "") + (sp.cust.name.slice(0, 2).toUpperCase()) + int(100000, 999999),
    po_numbers: rnd() > 0.5 ? ["PO" + int(40000, 99999)] : [], status: sp.st, billing_status: sp.bill ?? "not_ready", dispatcher_id: disp.id,
    truck_id: pair?.[1].id ?? null, trailer_id: pair?.[2].id ?? null, equipment_type: sp.eq ?? (pair?.[2] === r5302 ? "reefer" : "dry_van"), income_source: sp.src ?? (sp.cust.is_broker ? "broker" : "direct"),
    earned_on: ["delivered", "completed"].includes(sp.st) ? day(sp.del) : null, rate_basis: "flat", linehaul_cents: linehaul, fuel_surcharge_cents: relay ? 0 : fsc,
    commodity: (sp.eq ?? (pair?.[2] === r5302 ? "reefer" : "dry_van")) === "reefer"
      ? pick(["Frozen poultry", "Produce", "Dairy", "Frozen vegetables"])
      : pick(["Paper goods", "Canned food", "Plastic resin", "Beverages", "Building materials", "Auto parts"]),
    weight_lbs: int(18000, 43000), pallets: int(10, 26), loaded_miles: miles, empty_miles: int(15, 120), miles_source: "calculated", source: relay ? "relay_statement" : "manual",
    seal_number: sp.st === "draft" || sp.st === "booked" ? null : "SL" + int(100000, 999999), created_by: owner.user_id, created_at: ts(sp.pu - 3), updated_at: ts(sp.pu) });
  const stopsC: [City, string, number][] = [[sp.from, "pickup", sp.pu], ...(sp.extra ? [[sp.extra, "delivery", sp.del] as [City, string, number]] : []), [sp.to, "delivery", sp.del]];
  const done = ["delivered", "completed"].includes(sp.st);
  stopsC.forEach(([c, type, dd], i) => {
    const h = type === "pickup" ? int(6, 10) : int(8, 15);
    const arrived = done || (type === "pickup" && ["at_pickup", "in_transit", "at_delivery"].includes(sp.st)) || (i === stopsC.length - 1 && sp.st === "at_delivery");
    const departed = done || (type === "pickup" && ["in_transit", "at_delivery"].includes(sp.st));
    add("load_stops", { load_id: l.id, seq: i + 1, type, name: pick(SHIPPERS) + " " + pick(PLACES), address: { line1: int(100, 9900) + " " + pick(["Industrial", "Commerce", "Logistics", "Distribution"]) + " Dr", city: c[0], state: c[1], zip: c[4] },
      lat: c[2], lng: c[3], appt_start: ts(dd, h), appt_end: ts(dd, h + 2), ref_number: (type === "pickup" ? "PU" : "DL") + int(1000, 9999), contact_name: pick(["Dana", "Luis", "Sam", "Priya", "Tom"]),
      contact_phone: "(555) 555-01" + int(10, 99), instructions: type === "pickup" ? "Check in at guard shack. Seal required." : "Call 1 hr out. No early deliveries.",
      arrived_at: arrived ? ts(dd, h, int(0, 40)) : null, departed_at: departed ? ts(dd, h + int(1, 3), int(0, 50)) : null });
  });
  if (sp.d) add("load_drivers", { load_id: l.id, driver_id: sp.d.id, role: "primary", accepted_at: ["booked", "assigned"].includes(sp.st) ? null : ts(sp.pu - 1, 18), assigned_at: ts(sp.pu - 2, 15), leg_miles: miles });
  const docs = sp.docs ?? (done ? ["rate_con", "bol", "pod"] : sp.st === "draft" ? [] : ["rate_con", ...(departed(sp.st) ? ["bol"] : [])]);
  for (const t of docs) add("documents", { type: t, load_id: l.id, file_name: `${l.load_number}-${t.toUpperCase().replace("_", "")}.pdf`, storage_path: `${ORG}/${l.id}/${t}.pdf`,
    mime_type: "application/pdf", size_bytes: int(80000, 900000), uploaded_by: owner.user_id, source: t === "pod" || t === "bol" ? "driver_app" : "upload", created_at: ts(sp.del) });
  LOADS.push(l);
  return l;
}
function departed(st: string) { return ["in_transit", "at_delivery", "delivered", "completed"].includes(st); }
const city = (n: string) => CITIES.find((c) => c[0] === n)!;

// history: 5 weeks of completed loads + current-week completed loads so "This week" is always populated
for (let w = 5; w >= 1; w--) for (const d of drivers) {
  const n = d === carlos ? 2 : int(1, 2);
  for (let k = 0; k < n; k++) {
    const pu = -w * 7 + k * 3 + int(0, 1);
    const from = pick(CITIES), to = pick(CITIES.filter((c) => c !== from && dist(from, c) > 150));
    const cust = d === tyler && k === 0 ? summit : pick(brokers);
    const del = pu + (dist(from, to) > 500 ? 2 : 1);
    mkLoad({ d, st: "completed", bill: w >= 3 ? "paid" : w === 2 ? (cust === blueridge ? "factored" : "invoiced") : "ready", cust, from, to, pu, del, src: d === tyler && k === 0 ? "relay" : undefined });
  }
}
// guarantee completed revenue + miles inside the current Sun-Sat week regardless of weekday
mkLoad({ d: jake, st: "completed", bill: "ready", cust: summit, from: city("Indianapolis"), to: city("Columbus"), pu: -1, del: 0 });
mkLoad({ d: mike, st: "completed", bill: "ready", cust: hartwell, from: city("Chicago"), to: city("Detroit"), pu: -1, del: 0 });

// brokered-out loads (customer bill rate vs partner carrier buy rate)
function mkBrokered(sp: { st: string; bill: string; cust: R; carrier: R; from: City; to: City; pu: number; del: number; custRate: number; carRate: number; paySt: string }) {
  const l = mkLoad({ st: sp.st, bill: sp.bill, cust: sp.cust, from: sp.from, to: sp.to, pu: sp.pu, del: sp.del, rate: sp.custRate / 100 });
  const miles = Number(l.loaded_miles ?? 400);
  l.dispatch_mode = "brokered";
  l.carrier_id = sp.carrier.id;
  l.truck_id = null;
  l.trailer_id = null;
  l.linehaul_cents = Math.round(sp.custRate * miles);
  l.fuel_surcharge_cents = Math.round(miles * 40);
  l.carrier_rate_cents = Math.round(sp.carRate * miles);
  l.carrier_fsc_cents = Math.round(miles * 30);
  l.carrier_accessorial_cents = 0;
  l.carrier_pay_status = sp.paySt;
  l.carrier_ratecon_sent_at = ts(sp.pu - 1, 14);
  if (sp.paySt === "paid") {
    l.carrier_paid_at = ts(sp.del + 2, 11);
    l.carrier_pay_method = "ach";
    l.carrier_pay_ref = "ACH-" + int(40100, 99999);
  }
  return l;
}
mkBrokered({ st: "completed", bill: "paid", cust: hartwell, carrier: heartland, from: city("Columbus"), to: city("Atlanta"), pu: -10, del: -8, custRate: 295, carRate: 235, paySt: "paid" });
mkBrokered({ st: "delivered", bill: "ready", cust: summit, carrier: northstar, from: city("Chicago"), to: city("Nashville"), pu: -3, del: -1, custRate: 285, carRate: 225, paySt: "ready" });
mkBrokered({ st: "delivered", bill: "invoiced", cust: granite, carrier: crestline, from: city("Louisville"), to: city("Charlotte"), pu: -4, del: -2, custRate: 310, carRate: 245, paySt: "unpaid" });
mkBrokered({ st: "in_transit", bill: "not_ready", cust: hartwell, carrier: heartland, from: city("Indianapolis"), to: city("Dallas"), pu: 0, del: 2, custRate: 275, carRate: 215, paySt: "unpaid" });
// showcase: today's board
const show: Spec[] = [
  { d: jake, st: "in_transit", cust: summit, from: city("Chicago"), to: city("Atlanta"), pu: -1, del: 1 },
  { d: mike, st: "at_pickup", cust: hartwell, from: city("Columbus"), to: city("Dallas"), pu: 0, del: 2, extra: city("Memphis") },
  { d: carlos, st: "at_delivery", cust: lakeshore, from: city("Detroit"), to: city("Nashville"), pu: -1, del: 0 },
  { d: tyler, st: "en_route_pickup", cust: prairie, from: city("Indianapolis"), to: city("Kansas City"), pu: 0, del: 1 },
  { d: jake, st: "assigned", cust: granite, from: city("Atlanta"), to: city("Charlotte"), pu: 2, del: 2 },
  { d: jake, st: "accepted", cust: blueridge, from: city("Charlotte"), to: city("Indianapolis"), pu: 3, del: 4 },
  { d: carlos, st: "assigned", cust: granite, from: city("Louisville"), to: city("Pittsburgh"), pu: 1, del: 2 },
  { st: "booked", cust: summit, from: city("Chicago"), to: city("St. Louis"), pu: 1, del: 2 },
  { st: "booked", cust: prairie, from: city("Kansas City"), to: city("Indianapolis"), pu: 3, del: 4 },
  { d: tyler, st: "delivered", bill: "not_ready", cust: lakeshore, from: city("Fort Wayne"), to: city("Detroit"), pu: -2, del: -1, docs: ["rate_con", "bol"] },
  { d: mike, st: "delivered", bill: "ready", cust: blueridge, from: city("Cincinnati"), to: city("Charlotte"), pu: -3, del: -2 },
  { st: "draft", cust: hartwell, from: city("Columbus"), to: city("Chicago"), pu: 4, del: 5 },
  { d: mike, st: "cancelled", cust: granite, from: city("Louisville"), to: city("Memphis"), pu: -4, del: -3, docs: ["rate_con"] },
];
const showLoads = show.map(mkLoad);
showLoads[12].cancelled_at = ts(-5);
// a late stop: Jake's delivery appointment already passed? keep in_transit delivery tomorrow; make Tyler's pickup late
const tylerPu = DB.load_stops.find((s) => s.load_id === showLoads[3].id && s.seq === 1)!;
tylerPu.appt_start = ts(0, NOW.getHours() - 2); tylerPu.appt_end = ts(0, NOW.getHours() - 1);

// charges
const chg = (l: R, code: string, amt: number, party = "customer", note?: string) => add("load_charges", { load_id: l.id, charge_type_id: CT[code].id, party, quantity: 1, unit_rate_cents: amt, amount_cents: amt, note, created_at: l.created_at });
const hist = LOADS.filter((l) => l.status === "completed");
chg(hist[2], "DET", 15000, "customer", "3 hrs over free time");
chg(hist[5], "LUMP", 22500, "customer", "Lumper at receiver");
chg(hist[9], "STOP", 10000);
chg(hist[14], "DET", 7500);
chg(showLoads[2], "DET", 10000, "customer", "Waiting at dock 2");
chg(showLoads[10], "LUMP", 18000);

export const loadTotal = (l: R) => Number(l.linehaul_cents) + Number(l.fuel_surcharge_cents) +
  (DB.load_charges ?? []).filter((c) => c.load_id === l.id && c.party === "customer").reduce((a, c) => a + Number(c.amount_cents), 0);

// ---- invoices and payments ----
let invNo = 2201;
for (const l of hist) {
  if (l.billing_status === "ready") continue;
  const del = l.earned_on as string;
  const cust = DB.customers.find((c) => c.id === l.customer_id)!;
  const total = loadTotal(l);
  const issued = new Date(del); issued.setDate(issued.getDate() + 1);
  const issuedS = iso(issued); const due = new Date(issued); due.setDate(due.getDate() + cust.payment_terms_days);
  const paid = l.billing_status === "paid";
  const overdue = !paid && iso(due) < iso(NOW);
  const inv = add("invoices", { number: "MF-" + invNo++, customer_id: cust.id, status: paid ? "paid" : overdue ? "overdue" : "sent", issued_on: issuedS, due_on: iso(due),
    subtotal_cents: total, total_cents: total, paid_cents: paid ? total : 0, factored_with_id: l.billing_status === "factored" ? keystone.id : null,
    sent_to: [cust.billing_email], sent_at: issued.toISOString(), delivery_status: "delivered", created_at: issued.toISOString() });
  add("invoice_lines", { invoice_id: inv.id, load_id: l.id, description: `Linehaul ${l.load_number} (${l.customer_ref})`, quantity: 1, unit_cents: l.linehaul_cents, amount_cents: l.linehaul_cents });
  if (l.fuel_surcharge_cents) add("invoice_lines", { invoice_id: inv.id, load_id: l.id, description: "Fuel surcharge", quantity: 1, unit_cents: l.fuel_surcharge_cents, amount_cents: l.fuel_surcharge_cents });
  for (const c of DB.load_charges.filter((c) => c.load_id === l.id && c.party === "customer"))
    add("invoice_lines", { invoice_id: inv.id, load_id: l.id, load_charge_id: c.id, description: DB.charge_types.find((t) => t.id === c.charge_type_id)!.name, quantity: 1, unit_cents: c.amount_cents, amount_cents: c.amount_cents });
  if (paid) {
    const on = new Date(issued); on.setDate(on.getDate() + int(12, 26));
    const p = add("payments_received", { customer_id: cust.id, received_on: iso(on > NOW ? NOW : on), method: pick(["ach", "ach", "check"]), reference: "ACH" + int(100000, 999999), gross_cents: total, net_cents: total, created_at: on.toISOString() });
    add("payment_applications", { payment_id: p.id, invoice_id: inv.id, org_id: ORG, amount_cents: total });
  }
}
// one clearly overdue invoice
const od = DB.invoices.find((i) => i.status === "sent" || i.status === "overdue");
if (od) { od.status = "overdue"; od.issued_on = day(-41); od.due_on = day(-11); od.sent_at = ts(-41); }

// ---- settlements (weekly, Sunday start) ----
const weekStart = (n: number) => { const d = new Date(NOW); d.setDate(d.getDate() - d.getDay() + n * 7); return d; };
let setNo = 501;
for (let w = -4; w <= -1; w++) for (const d of drivers) {
  const ps = weekStart(w), pe = new Date(ps); pe.setDate(pe.getDate() + 6);
  const psS = iso(ps), peS = iso(pe);
  const loads = hist.filter((l) => DB.load_drivers.some((x) => x.load_id === l.id && x.driver_id === d.id) && l.earned_on >= psS && l.earned_on <= peS);
  if (!loads.length) continue;
  const st = add("settlements", { number: "S-" + setNo++, period_start: psS, period_end: peS, driver_id: d.id, status: w <= -2 ? "paid" : "approved",
    approved_by: owner.user_id, approved_at: ts(w * 7 + 8, 10), paid_at: w <= -2 ? ts(w * 7 + 9, 12) : null, payment_method: w <= -2 ? "ach" : null, created_at: ts(w * 7 + 7, 9) });
  let gross = 0, ded = 0, reimb = 0;
  for (const l of loads) {
    const amt = d === mike ? Math.round(Number(l.loaded_miles) * 62) : d === carlos ? Math.round(loadTotal(l) * 0.88) : Math.round(Number(l.linehaul_cents) * 0.28);
    gross += amt;
    add("settlement_lines", { settlement_id: st.id, direction: "earning", description: d === mike ? `${l.loaded_miles} loaded mi × $0.62` : d === carlos ? "88% of gross" : "28% of linehaul",
      load_id: l.id, quantity: d === mike ? l.loaded_miles : 1, unit_rate_cents: d === mike ? 62 : amt, amount_cents: amt });
    const lump = DB.load_charges.find((c) => c.load_id === l.id && CT.LUMP.id === c.charge_type_id);
    if (lump) { reimb += Number(lump.amount_cents); add("settlement_lines", { settlement_id: st.id, direction: "reimbursement", description: "Lumper paid by driver", load_id: l.id, quantity: 1, unit_rate_cents: lump.amount_cents, amount_cents: lump.amount_cents }); }
  }
  if (d === carlos) for (const [k, desc, amt] of [["insurance", "Occupational / cargo insurance", 18500], ["eld", "ELD subscription", 3500], ["escrow", "Escrow", 10000]] as [string, string, number][]) {
    ded += amt; add("settlement_lines", { settlement_id: st.id, direction: "deduction", description: desc, deduction_kind: k, quantity: 1, unit_rate_cents: amt, amount_cents: amt });
  }
  st.gross_cents = gross; st.deduction_cents = ded; st.reimbursement_cents = reimb; st.net_cents = gross + reimb - ded;
}
for (const [k, desc, amt, target] of [["insurance", "Occupational / cargo insurance", 18500, null], ["eld", "ELD subscription", 3500, null], ["escrow", "Escrow", 10000, 250000]] as [string, string, number, number | null][])
  add("recurring_items", { driver_id: carlos.id, asset_id: t104.id, kind: k, direction: "deduction", description: desc, amount_cents: amt, frequency: "weekly", balance_target_cents: target, balance_cents: k === "escrow" ? 140000 : 0, starts_on: day(-200) });
add("pay_schedules", { name: "Weekly (Sun–Sat)", frequency: "weekly", anchor_date: iso(weekStart(-20)), is_default: true });

// ---- fuel and expenses ----
for (const l of hist) {
  if (l.dispatch_mode === "brokered") continue;
  const ld = DB.load_drivers.find((x) => x.load_id === l.id);
  if (!ld) continue;
  const stop = DB.load_stops.find((s) => s.load_id === l.id && s.seq === 1)!;
  const gal = Math.round((Number(l.loaded_miles) + Number(l.empty_miles)) / 6.5 * 10) / 10;
  const price = 370 + int(0, 30);
  add("fuel_purchases", { truck_id: l.truck_id, driver_id: ld.driver_id, load_id: l.id, purchased_at: stop.departed_at, state: stop.address.state, city: stop.address.city,
    vendor: pick(["Pilot", "Love's", "TA", "Speedway", "Flying J"]), gallons: gal, def_gallons: rnd() > 0.7 ? 5 : 0, total_cents: Math.round(gal * price), discount_cents: Math.round(gal * 12),
    odometer: null, source: "card", card_provider: "Comdata", card_txn_id: "CD" + int(1000000, 9999999) });
  for (const s of DB.load_stops.filter((s) => s.load_id === l.id))
    add("load_state_miles", { load_id: l.id, truck_id: l.truck_id, state: s.address.state, miles: Math.round(Number(l.loaded_miles) / DB.load_stops.filter((x) => x.load_id === l.id).length), source: "calculated", traveled_on: l.earned_on });
}
const E = (cat: string, desc: string, vendor: string, amt: number, on: number, o: R = {}) => add("expenses", { category: cat, description: desc, vendor, amount_cents: amt, spent_on: day(on), payment_method: "card", created_by: owner.user_id, created_at: ts(on), ...o });
for (let w = 5; w >= 0; w--) {
  E("tolls", "Tolls — weekly", "E-ZPass / I-PASS", int(8000, 16000), -w * 7 - 1, { asset_id: pick([t101, t102, t103]).id });
  if (w % 2 === 0) E("scale", "CAT scale", "CAT Scale", 1400, -w * 7 - 3, { asset_id: t102.id, driver_id: mike.id });
}
E("insurance", "Fleet liability — monthly", "Progressive Commercial", 1240000, -28);
E("truck_payment", "Truck 103 payment", "Volvo Financial", 289500, -20, { asset_id: t103.id });
E("truck_payment", "Truck 101 payment", "Daimler Truck Financial", 245000, -18, { asset_id: t101.id });
E("eld", "ELD subscription (4 units)", "Motive", 15600, -14);
E("maintenance", "Steer tires (2)", "Bluegrass Truck Tire", 118000, -16, { asset_id: t102.id });
E("maintenance", "PM service + oil", "Indy Truck Center", 64500, -9, { asset_id: t101.id });
E("factoring_fee", "Keystone factoring fee", "Keystone Factoring", 9800, 0);
E("tolls", "Tolls — this week", "E-ZPass / I-PASS", 11200, 0, { asset_id: t101.id });
add("fuel_purchases", { truck_id: t101.id, driver_id: jake.id, load_id: showLoads[0].id, purchased_at: ts(0, 9, 20), state: "KY", city: "Louisville", vendor: "Love's", gallons: 94.5, def_gallons: 5, total_cents: 36382, discount_cents: 1134, odometer: t101.odometer_miles - 120, source: "card", card_provider: "Comdata", card_txn_id: "CD9948120" });
E("other", "Load straps and bars", "Northern Tool", 21400, -4, { asset_id: r5303.id });

// IFTA rates for current & previous quarter across seeded Midwest/South states
const qStart = (d: Date) => `${d.getFullYear()}-${String(Math.floor(d.getMonth() / 3) * 3 + 1).padStart(2, "0")}-01`;
const prevQ = new Date(NOW.getFullYear(), Math.floor(NOW.getMonth() / 3) * 3 - 3, 1);
for (const q of [qStart(NOW), qStart(prevQ)]) {
  for (const [jurisdiction, rate, sur] of [
    ["IN", 59, 0], ["IL", 68.7, 0], ["OH", 47, 0], ["KY", 24.6, 11.2], ["TN", 27, 0],
    ["MI", 30, 0], ["MO", 27, 0], ["GA", 36.2, 0], ["NC", 40.4, 0], ["TX", 20, 0],
    ["PA", 98.3, 0], ["KS", 26, 0], ["AR", 28.5, 0],
  ] as [string, number, number][]) {
    add("ifta_rates", { quarter: q, jurisdiction, rate_cents_per_gal: rate, surcharge_cents_per_gal: sur });
  }
}

DB.org_counters = [
  { org_id: ORG, name: "load", value: loadNo - 1 },
  { org_id: ORG, name: "invoice", value: invNo - 1 },
  { org_id: ORG, name: "settlement", value: setNo - 1 },
  { org_id: ORG, name: "work_order", value: 118 },
];
add("recurring_expenses", { category: "insurance", description: "Fleet liability — monthly", vendor: "Progressive Commercial", amount_cents: 1240000, frequency: "monthly", next_due_on: day(2) });
add("recurring_expenses", { category: "truck_payment", description: "Truck 103 payment", vendor: "Volvo Financial", amount_cents: 289500, asset_id: t103.id, frequency: "monthly", next_due_on: day(10) });
add("recurring_expenses", { category: "truck_payment", description: "Truck 101 payment", vendor: "Daimler Truck Financial", amount_cents: 245000, asset_id: t101.id, frequency: "monthly", next_due_on: day(12) });
add("recurring_expenses", { category: "eld", description: "ELD subscription (4 units)", vendor: "Motive", amount_cents: 15600, frequency: "monthly", next_due_on: day(16) });
add("recurring_expenses", { category: "ifta", description: "IFTA filing", vendor: "Indiana DOR", amount_cents: 0, frequency: "quarterly", next_due_on: day(45), active: false });

// ---- compliance and maintenance ----
add("compliance_items", { driver_id: jake.id, name: "Annual MVR review", expires_on: day(48) });
add("compliance_items", { driver_id: carlos.id, name: "Drug & alcohol clearinghouse query", expires_on: day(-3) });
add("compliance_items", { asset_id: t104.id, name: "IRP cab card", expires_on: day(27) });
add("compliance_items", { name: "UCR registration", expires_on: day(46) });
add("compliance_items", { name: "BOC-3 on file", expires_on: day(400) });
const M = (a: R, name: string, every_miles: number | null, every_days: number | null, last_on: number, last_mi: number | null) =>
  add("maintenance_schedules", { asset_id: a.id, name, every_miles, every_days, last_done_on: day(last_on), last_done_miles: last_mi, created_at: ts(-200) });
M(t101, "PM-A oil + filters", 25000, 90, -9, t101.odometer_miles - 1200);
M(t102, "PM-A oil + filters", 25000, 90, -80, t102.odometer_miles - 24300);
M(t103, "PM-A oil + filters", 25000, 90, -40, t103.odometer_miles - 11000);
M(t104, "PM-A oil + filters", 25000, 90, -95, t104.odometer_miles - 26100);
M(t102, "DOT annual inspection", null, 365, -350, null);
M(r5302, "Reefer unit service", null, 180, -60, null);
M(r5301, "Brake + tire inspection", null, 90, -84, null);
add("work_orders", { number: "WO-118", asset_id: t104.id, status: "open", opened_on: day(-1), odometer_miles: t104.odometer_miles, vendor: "Indy Truck Center", description: "PM-A overdue + check A/C",
  labor_cents: 0, parts_cents: 0, other_cents: 0, total_cents: 0, created_by: owner.user_id });
add("work_orders", { number: "WO-117", asset_id: t101.id, status: "closed", opened_on: day(-10), closed_on: day(-9), odometer_miles: t101.odometer_miles - 1200, vendor: "Indy Truck Center",
  description: "PM service + oil", labor_cents: 28000, parts_cents: 36500, other_cents: 0, total_cents: 64500, created_by: owner.user_id });
add("work_orders", { number: "WO-116", asset_id: t102.id, status: "closed", opened_on: day(-16), closed_on: day(-16), vendor: "Bluegrass Truck Tire", description: "Replace steer tires",
  labor_cents: 12000, parts_cents: 106000, other_cents: 0, total_cents: 118000, created_by: owner.user_id });

// ---- messages, tracking, team ----
const msg = (d: R, body: string, minsAgo: number, fromDriver: boolean, o: R = {}) => add("messages", { driver_id: d.id, body, sender_member_id: fromDriver ? (d.member_id ?? null) : owner.id, kind: "chat",
  created_at: new Date(NOW.getTime() - minsAgo * 60000).toISOString(), read_at: fromDriver && minsAgo < 30 ? null : new Date(NOW.getTime() - (minsAgo - 2) * 60000).toISOString(), ...o });
msg(jake, "Loaded and rolling. Seal SL" + int(100000, 999999) + ".", 1500, true, { load_id: showLoads[0].id });
msg(jake, "Thanks. Delivery is tomorrow 9–11, Atlanta.", 1490, false);
msg(jake, "Fueled in Louisville. ETA on time.", 240, true);
msg(mike, "At Hartwell, dock 14. They say 2 hrs to load.", 25, true, { load_id: showLoads[1].id });
msg(carlos, "At receiver now, waiting on a door.", 95, true, { load_id: showLoads[2].id });
msg(carlos, "Logging detention after 2 hrs. Send the in/out times when you leave.", 80, false);
msg(carlos, "Will do.", 78, true);
msg(tyler, "Heading to the shipper, running about an hour behind. Traffic on 465.", 12, true, { load_id: showLoads[3].id });
add("messages", { driver_id: jake.id, body: "Alert: High-wind advisory on I-65 S near Louisville. Tap Acknowledge once reviewed.", sender_member_id: disp.id, kind: "alert", require_ack: true, acknowledged_at: null, created_at: new Date(NOW.getTime() - 18 * 60000).toISOString(), read_at: null });
add("load_board_searches", { name: "Midwest Dry Van ≥ $2,000", origin_state: "IL", dest_state: "GA", equipment_type: "dry_van", min_rate_cents: 200000, max_deadhead_miles: 120, created_by: disp.id });
add("load_board_searches", { name: "Southeast Reefer", origin_state: "GA", dest_state: "TX", equipment_type: "reefer", min_rate_cents: 250000, max_deadhead_miles: 150, created_by: owner.id });
add("message_templates", { name: "Running late", body: "Running about 1 hour late. New ETA: " });
add("message_templates", { name: "Send POD", body: "Please send the signed POD from the app before you leave the receiver." });
add("message_templates", { name: "Check call", body: "Quick check: where are you and are you on time?" });
add("tracking_links", { load_id: showLoads[0].id, token_hash: "demo", expires_at: ts(6), created_by: owner.user_id, created_at: ts(-1, 9) });
add("invites", { email: "newdriver@example.com", role: "driver", token_hash: "demo", invited_by: owner.user_id, created_at: ts(-2), expires_at: ts(5) });

// pings for the map
export const PINGS: R[] = [];
const ping = (d: R, truck: R, load: R | null, a: City, b: City, f: number, minsAgo: number, speed: number) => PINGS.push({ driver_id: d.id, truck_id: truck.id, load_id: load?.id ?? null,
  lat: a[2] + (b[2] - a[2]) * f, lng: a[3] + (b[3] - a[3]) * f, speed_mph: speed, heading: 160, recorded_at: new Date(NOW.getTime() - minsAgo * 60000).toISOString() });
for (let i = 0; i <= 8; i++) ping(jake, t101, showLoads[0], city("Chicago"), city("Atlanta"), i * 0.06, (8 - i) * 45 + 4, i === 8 ? 63 : 60);
ping(mike, t102, showLoads[1], city("Columbus"), city("Columbus"), 0, 6, 0);
ping(carlos, t104, showLoads[2], city("Nashville"), city("Nashville"), 0, 9, 0);
for (let i = 0; i <= 3; i++) ping(tyler, t103, showLoads[3], city("Indianapolis"), city("Kansas City"), i * 0.01, (3 - i) * 10 + 3, 48);

// ---- inbox: extractions ----
const rcDoc = add("documents", { type: "rate_con", file_name: "RateConfirmation_Summit_SL-448812.pdf", storage_path: `${ORG}/inbox/ratecon1.pdf`, mime_type: "application/pdf", size_bytes: 214330, source: "upload", uploaded_by: owner.user_id, created_at: ts(0, 7, 12) });
add("document_extractions", { document_id: rcDoc.id, kind: "rate_con", status: "needs_review", model: "claude-opus-5-5", matched_customer_id: summit.id, created_at: ts(0, 7, 12),
  warnings: ["Delivery appointment is a window; confirm the exact time with the receiver."],
  field_confidence: { linehaul_cents: 0.98, total_rate_cents: 0.97, "stops.1.appt_start": 0.72, weight_lbs: 0.9 },
  result: { customer: { name: "Summit Logistics", mc_number: "MC-664201", dot_number: null, billing_email: summit.billing_email, phone: summit.phone, address: summit.address },
    customer_ref: "SL-448812", po_numbers: ["PO77120"], equipment_type: "dry_van", rate_basis: "flat", rate_quantity: null, linehaul_cents: 185000, fuel_surcharge_cents: 21000, total_rate_cents: 206000,
    commodity: "Paper goods", weight_lbs: 38500, pieces: null, pallets: 22, temp_min_f: null, temp_max_f: null, hazmat: false, loaded_miles: 465, notes: "Driver must check call at pickup and delivery.",
    driver_notes: "No early deliveries. Seal required.",
    stops: [
      { type: "pickup", name: "Midwest Paper Co Distribution Center", address: { line1: "6500 W 65th St", city: "Chicago", state: "IL", zip: "60638" }, appt_start: ts(2, 7), appt_end: ts(2, 9), ref_number: "PU55102", contact_name: "Dana", contact_phone: "(555) 555-0131", instructions: "Check in at guard shack." },
      { type: "delivery", name: "Cardinal Plastics Warehouse #4", address: { line1: "2100 Logistics Dr", city: "Columbus", state: "OH", zip: "43219" }, appt_start: ts(3, 8), appt_end: ts(3, 12), ref_number: "DL88310", contact_name: "Luis", contact_phone: "(555) 555-0177", instructions: "Call 1 hr out." },
    ],
    charges: [{ code: "DET", description: "Detention after 2 hrs free, per hour", quantity: 0, unit_rate_cents: 5000, amount_cents: 0 }] } });
const rsDoc = add("documents", { type: "relay_statement", file_name: "Relay_weekly_statement.csv", storage_path: `${ORG}/inbox/relay1.csv`, mime_type: "text/csv", size_bytes: 18220, source: "upload", uploaded_by: owner.user_id, created_at: ts(-2, 18) });
add("document_extractions", { document_id: rsDoc.id, kind: "relay_statement", status: "accepted", model: "claude-opus-5-5", created_at: ts(-2, 18), reviewed_at: ts(-2, 19) });
const oldDoc = add("documents", { type: "rate_con", file_name: "Lakeshore_RC_88213.pdf", storage_path: `${ORG}/inbox/rc2.pdf`, mime_type: "application/pdf", size_bytes: 190220, source: "email", uploaded_by: owner.user_id, created_at: ts(-1, 15) });
add("document_extractions", { document_id: oldDoc.id, kind: "rate_con", status: "accepted", model: "claude-opus-5-5", created_load_id: showLoads[2].id, created_at: ts(-1, 15), reviewed_at: ts(-1, 15, 20) });
const badDoc = add("documents", { type: "rate_con", file_name: "IMG_4471.jpg", storage_path: `${ORG}/inbox/img.jpg`, mime_type: "image/jpeg", size_bytes: 2210330, source: "upload", uploaded_by: owner.user_id, created_at: ts(-3, 11) });
add("document_extractions", { document_id: badDoc.id, kind: "rate_con", status: "failed", error: "The photo is too blurry to read. Retake it in good light.", created_at: ts(-3, 11) });

// ---- Parity: FMCSA, Contacts, Portal Links, Templates, Staff Pay, Extractions & Integrations ----
summit.fmcsa_status = "authorized"; summit.fmcsa_verified_at = ts(-12); summit.dot_number = "2188492";
summit.required_docs = ["rate_con", "bol", "pod"];
summit.fmcsa_data = { verified: true, status: "authorized", mc_number: "664201", dot_number: "2188492", legal_name: "SUMMIT LOGISTICS GROUP LLC", safety_rating: "Satisfactory", bipd_insurance_on_file: "$1,000,000" };
lakeshore.fmcsa_status = "authorized"; lakeshore.fmcsa_verified_at = ts(-5); lakeshore.dot_number = "2994011";
lakeshore.required_docs = ["rate_con", "bol", "pod", "lumper_receipt"];
blueridge.fmcsa_status = "authorized"; blueridge.fmcsa_verified_at = ts(-20);

add("customer_contacts", { customer_id: summit.id, name: "Amanda Hayes", role: "Senior Carrier Sales", email: "amanda@summitlogistics.example", phone: "(312) 555-0192", is_primary: true, receive_invoices: false, receive_check_calls: true });
add("customer_contacts", { customer_id: summit.id, name: "Summit Accounts Payable", role: "Accounting", email: summit.billing_email, phone: summit.phone, is_primary: false, receive_invoices: true, receive_check_calls: false });
add("customer_contacts", { customer_id: lakeshore.id, name: "Devon Park", role: "Operations Desk", email: "ops@lakeshorefreight.example", phone: "(313) 555-0148", is_primary: true, receive_invoices: true, receive_check_calls: true });
add("customer_contacts", { customer_id: blueridge.id, name: "Billing Team", role: "Factoring Desk", email: blueridge.billing_email, is_primary: true, receive_invoices: true });

add("portal_links", { customer_id: summit.id, token_hash: "demo-summit-portal", token_plain: "demo-summit-portal", expires_at: ts(28), created_by: owner.id });

// Hourly office administrator pay profile & recurring per-mile escrow item on Carlos
const ppStaffHr = add("pay_profiles", { name: "Office Admin $32/hr", applies_to: "dispatcher" });
add("pay_rules", { pay_profile_id: ppStaffHr.id, kind: "per_hour", rate_cents: 3200, effective_from: day(-180) });
const ppDisp = add("pay_profiles", { name: "Dispatcher $900/wk + 2%", applies_to: "dispatcher" });
add("pay_rules", { pay_profile_id: ppDisp.id, kind: "weekly_flat", rate_cents: 90000, effective_from: day(-180) });
add("pay_rules", { pay_profile_id: ppDisp.id, kind: "commission_pct", pct: 0.02, pct_basis: "linehaul", effective_from: day(-180) });
disp.pay_profile_id = ppDisp.id;
add("members", { org_id: ORG, user_id: ACCOUNTANT_USER_ID, role: "accountant", first_name: "Maya", last_name: "Chen", phone: "(317) 555-0166", pay_profile_id: ppStaffHr.id, joined_at: ts(-75), permission_overrides: {} });
add("recurring_items", { driver_id: carlos.id, kind: "escrow", direction: "deduction", description: "Maintenance escrow ($0.04/mi)", per_mile_cents: 4, frequency: "weekly", balance_target_cents: 500000, balance_cents: 245000, starts_on: day(-120) });

// Recurring load templates
add("load_templates", {
  name: "Chicago → Atlanta Dry Van Weekly",
  customer_id: summit.id,
  equipment_type: "dry_van",
  income_source: "broker",
  rate_basis: "flat",
  linehaul_cents: 195000,
  fuel_surcharge_cents: 24000,
  loaded_miles: 716,
  empty_miles: 35,
  commodity: "Packaged paper products",
  weight_lbs: 38200,
  driver_id: jake.id,
  truck_id: t101.id,
  trailer_id: r5301.id,
  repeat_rule: "weekly",
  repeat_days: [1],
  next_run_on: day(4),
  driver_notes: "Seal required at shipper. Call Amanda on departure.",
  stops: [
    { type: "pickup", name: "Midwest Paper Co DC", address: { line1: "6500 W 65th St", city: "Chicago", state: "IL", zip: "60638" }, lat: 41.88, lng: -87.63, day_offset: 0, hour: 7 },
    { type: "delivery", name: "Peach State Fulfillment", address: { line1: "4400 Fulton Industrial Blvd", city: "Atlanta", state: "GA", zip: "30336" }, lat: 33.75, lng: -84.39, day_offset: 1, hour: 9 },
  ],
});
add("load_templates", {
  name: "Indy → Columbus Dedicated Shuttle",
  customer_id: hartwell.id,
  equipment_type: "reefer",
  income_source: "direct",
  rate_basis: "flat",
  linehaul_cents: 76000,
  fuel_surcharge_cents: 8500,
  loaded_miles: 176,
  empty_miles: 12,
  commodity: "Refrigerated dairy",
  weight_lbs: 41000,
  repeat_rule: "weekdays",
  repeat_days: [1, 3, 5],
  next_run_on: day(1),
  stops: [
    { type: "pickup", name: "Indy Cold Cross Dock", address: { line1: "1900 S Holt Rd", city: "Indianapolis", state: "IN", zip: "46241" }, lat: 39.77, lng: -86.16, day_offset: 0, hour: 6 },
    { type: "delivery", name: "Hartwell Cold Hub", address: { line1: "8800 Industrial Pkwy", city: "Columbus", state: "OH", zip: "43219" }, lat: 39.96, lng: -83.0, day_offset: 0, hour: 13 },
  ],
});

// Additional AI extraction samples (Fuel Receipt, Shop Invoice, Compliance Doc)
const fuelExDoc = add("documents", { type: "fuel_receipt", file_name: "Pilot_Receipt_Louisville_KY.jpg", storage_path: `${ORG}/inbox/pilot_ky.jpg`, mime_type: "image/jpeg", size_bytes: 412800, source: "driver_app", driver_id: jake.id, uploaded_by: drvMember.id, created_at: ts(0, 6, 40) });
add("document_extractions", {
  document_id: fuelExDoc.id, kind: "fuel_receipt", status: "needs_review", model: "claude-opus-5-5", created_at: ts(0, 6, 40),
  warnings: ["Odometer readout was faint — confirm 412,910 before saving."],
  field_confidence: { vendor: 0.98, state: 0.99, gallons: 0.97, total_cents: 0.96, odometer: 0.72 },
  result: { purchased_at: ts(0, 6, 32), vendor: "Pilot Travel Center #248", city: "Louisville", state: "KY", unit_number: "101", driver_name: "Jake Thompson", truck_id: t101.id, gallons: 118.4, reefer_gallons: 0, def_gallons: 6.2, total_cents: 44875, discount_cents: 1850, odometer: 412910, card_provider: "efs" },
});
const shopDoc = add("documents", { type: "shop_invoice", file_name: "IndyTruckCenter_INV9921.pdf", storage_path: `${ORG}/inbox/shop_9921.pdf`, mime_type: "application/pdf", size_bytes: 184210, source: "email", created_at: ts(-1, 14, 10) });
add("document_extractions", {
  document_id: shopDoc.id, kind: "shop_invoice", status: "needs_review", model: "claude-opus-5-5", created_at: ts(-1, 14, 10),
  warnings: [],
  field_confidence: { vendor: 0.97, labor_cents: 0.95, parts_cents: 0.96, total_cents: 0.98, odometer_miles: 0.89 },
  result: { date: day(-1), vendor: "Indy Truck Center", invoice_number: "ITC-9921", unit_number: "104", odometer_miles: 611890, asset_id: t104.id, description: "A/C compressor replacement + evac/recharge + belt tensioner", labor_cents: 42000, parts_cents: 61500, other_cents: 4800, total_cents: 108300 },
});
const compDoc = add("documents", { type: "compliance_doc", file_name: "Mike_Reynolds_CDL_Renewal.jpg", storage_path: `${ORG}/inbox/mike_cdl.jpg`, mime_type: "image/jpeg", size_bytes: 320190, source: "driver_app", driver_id: mike.id, created_at: ts(-1, 10, 15) });
add("document_extractions", {
  document_id: compDoc.id, kind: "compliance_doc", status: "needs_review", model: "claude-opus-5-5", created_at: ts(-1, 10, 15),
  warnings: ["New CDL expiration detected: update driver Mike Reynolds."],
  field_confidence: { doc_kind: 0.98, subject_name: 0.96, expires_on: 0.92, identifier: 0.94 },
  result: { doc_kind: "cdl", name: "Commercial Driver License (Class A)", subject_name: "Mike Reynolds", driver_id: mike.id, identifier: "IN5520-8812", state: "IN", issued_on: day(-2), expires_on: day(1460), notes: "Renewed Class A CDL uploaded by driver." },
});

// Sandbox integrations, inbound forwarding & SaaS trial subscription
add("inbound_addresses", { alias_local: "millerfreight", address: "docs+millerfreight@inbound.haulcheck.com", trusted_senders: ["dispatch@summitlogistics.example", "Dispatch@lakeshorefreight.example"], auto_route: "auto", active: true });
add("org_integrations", { provider: "quickbooks", status: "connected", external_account_id: "qb-demo-9130", external_name: "Miller Freight LLC (QBO)", encrypted_credentials: "demo", settings: { auto_sync_invoices: true, freight_income_account: "4000 Freight Revenue" }, last_sync_at: ts(0, 7, 30) });
add("org_integrations", { provider: "samsara", status: "connected", external_account_id: "sam-demo-441", external_name: "Miller Fleet Telematics", encrypted_credentials: "demo", settings: { sync_gps: true, sync_hos: true, sync_ifta: true }, last_sync_at: ts(0, 8, 5) });
add("org_integrations", { provider: "efs", status: "connected", external_account_id: "efs-demo-778", external_name: "EFS Corporate Fuel #778", encrypted_credentials: "demo", settings: { auto_import_daily: true }, last_sync_at: ts(-1, 22, 0) });
add("integration_sync_logs", { provider: "samsara", direction: "pull", entity_type: "gps_odometer", records_synced: 4, status: "ok", detail: "Synced GPS positions, HOS clocks and odometers for 4 trucks", created_at: ts(0, 8, 5) });
add("integration_sync_logs", { provider: "quickbooks", direction: "push", entity_type: "invoices", records_synced: 3, status: "ok", detail: "Pushed 3 approved invoices to QuickBooks Online", created_at: ts(0, 7, 30) });
add("outbound_emails", { kind: "invoice", to_emails: [summit.billing_email], subject: "Invoice MF-2208 · Miller Freight LLC", body_preview: "Attached invoice packet with rate con and signed POD.", provider: "resend", status: "sent", sent_at: ts(-1, 16), sent_by: owner.id });
add("subscriptions", { plan: "trial", status: "trialing", truck_limit: 50, billable_trucks: 4, trial_ends_at: ts(11) });

export const NAMES = { fullName };
