// Reads a fuel card CSV in the browser. Nothing is uploaded until the owner says so.
import { iso } from "./format";

export type Field = { k: string; label: string; req?: boolean; syn: string[] };

export const FUEL_FIELDS: Field[] = [
  { k: "date", label: "Date", req: true, syn: ["transaction date", "tran date", "trans date", "purchase date", "date", "posted date", "transaction date time"] },
  { k: "state", label: "State", req: true, syn: ["state", "st", "state prov", "location state", "merchant state", "jurisdiction", "state province"] },
  { k: "gallons", label: "Gallons", req: true, syn: ["gallons", "quantity", "qty", "units", "fuel quantity", "fuel qty", "volume"] },
  { k: "total", label: "Total paid", req: true, syn: ["total", "amount", "total amount", "net amount", "fuel amount", "total cost", "net total", "funded total", "amt", "net amt", "total amt", "fuel amt", "amount due"] },
  { k: "unit", label: "Truck", syn: ["truck", "truck number", "truck no", "truck unit", "unit", "unit number", "unit no", "vehicle", "vehicle number", "tractor", "tractor number"] },
  { k: "discount", label: "Discount", syn: ["discount", "discount amount", "savings", "rebate", "total discount"] },
  { k: "vendor", label: "Truck stop", syn: ["location name", "merchant", "merchant name", "truck stop", "vendor", "site name", "location"] },
  { k: "city", label: "City", syn: ["city", "location city", "merchant city"] },
  { k: "txn", label: "Transaction number", syn: ["transaction id", "transaction number", "trans id", "invoice", "invoice number", "reference", "ticket", "ref"] },
];

// Keys match the import_drivers / import_assets / import_loads RPCs in db/team.sql.
export const DRIVER_FIELDS: Field[] = [
  { k: "first_name", label: "First name", req: true, syn: ["first name", "first", "given name", "fname"] },
  { k: "last_name", label: "Last name", req: true, syn: ["last name", "last", "surname", "family name", "lname"] },
  { k: "email", label: "Email", syn: ["email", "e mail", "email address"] },
  { k: "phone", label: "Phone", syn: ["phone", "cell", "mobile", "phone number", "cell phone"] },
  { k: "employment_type", label: "Driver type", syn: ["employment type", "driver type", "type", "employment"] },
  { k: "driver_code", label: "Driver ID", syn: ["driver id", "driver code", "driver number", "employee id", "code", "id"] },
  { k: "hire_date", label: "Hire date", syn: ["hire date", "hired", "start date", "date hired"] },
  { k: "cdl_number", label: "CDL number", syn: ["cdl number", "cdl", "license number", "cdl no", "license"] },
  { k: "cdl_state", label: "CDL state", syn: ["cdl state", "license state", "issuing state", "state"] },
  { k: "cdl_expires_on", label: "CDL expires", syn: ["cdl expiration", "cdl expires", "license expiration", "cdl exp", "license exp"] },
  { k: "medical_expires_on", label: "Medical card expires", syn: ["medical expiration", "medical card expiration", "med card exp", "medical exp", "dot medical", "medical"] },
];
export const ASSET_FIELDS: Field[] = [
  { k: "kind", label: "Truck or trailer", req: true, syn: ["kind", "type", "asset type", "unit type", "truck or trailer"] },
  { k: "unit_number", label: "Unit number", req: true, syn: ["unit number", "unit", "unit no", "unit id", "truck number", "trailer number", "number"] },
  { k: "equipment_type", label: "Equipment", syn: ["equipment type", "equipment", "trailer type"] },
  { k: "vin", label: "VIN", syn: ["vin", "vin number", "serial"] },
  { k: "make", label: "Make", syn: ["make", "manufacturer"] },
  { k: "model", label: "Model", syn: ["model"] },
  { k: "year", label: "Year", syn: ["year", "model year"] },
  { k: "plate", label: "Plate", syn: ["plate", "license plate", "plate number", "tag"] },
  { k: "plate_state", label: "Plate state", syn: ["plate state", "tag state", "state"] },
  { k: "registration_expires_on", label: "Registration expires", syn: ["registration expiration", "registration expires", "reg exp", "registration"] },
  { k: "insurance_expires_on", label: "Insurance expires", syn: ["insurance expiration", "insurance expires", "ins exp", "insurance"] },
  { k: "odometer_miles", label: "Odometer", syn: ["odometer", "miles", "mileage", "odometer miles"] },
];
export const LOAD_FIELDS: Field[] = [
  { k: "pickup_city", label: "Pickup city", req: true, syn: ["pickup city", "origin city", "shipper city", "pu city", "origin"] },
  { k: "delivery_city", label: "Delivery city", req: true, syn: ["delivery city", "destination city", "consignee city", "del city", "dest city", "destination"] },
  { k: "linehaul_cents", label: "Rate", req: true, syn: ["rate", "linehaul", "line haul", "amount", "revenue", "pay", "total rate"] },
  { k: "customer", label: "Customer", syn: ["customer", "broker", "bill to", "customer name", "broker name"] },
  { k: "customer_ref", label: "Load number", syn: ["load number", "reference", "load", "ref", "pro", "order number", "load id"] },
  { k: "loaded_miles", label: "Loaded miles", syn: ["loaded miles", "miles", "distance"] },
  { k: "equipment_type", label: "Equipment", syn: ["equipment type", "equipment", "trailer type"] },
  { k: "commodity", label: "Commodity", syn: ["commodity", "product", "freight"] },
  { k: "weight_lbs", label: "Weight (lbs)", syn: ["weight", "weight lbs", "lbs"] },
  { k: "pickup_name", label: "Shipper", syn: ["shipper", "pickup name", "shipper name", "origin name"] },
  { k: "pickup_state", label: "Pickup state", syn: ["pickup state", "origin state", "shipper state", "pu state"] },
  { k: "pickup_zip", label: "Pickup ZIP", syn: ["pickup zip", "origin zip", "shipper zip", "pu zip"] },
  { k: "pickup_date", label: "Pickup date", syn: ["pickup date", "pu date", "ship date", "pickup"] },
  { k: "delivery_name", label: "Receiver", syn: ["receiver", "consignee", "delivery name", "consignee name", "receiver name"] },
  { k: "delivery_state", label: "Delivery state", syn: ["delivery state", "destination state", "consignee state", "del state", "dest state"] },
  { k: "delivery_zip", label: "Delivery ZIP", syn: ["delivery zip", "destination zip", "consignee zip", "del zip", "dest zip"] },
  { k: "delivery_date", label: "Delivery date", syn: ["delivery date", "del date", "drop date", "delivery"] },
];

export const STATES = new Set(
  ("AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC " +
    "AB BC MB NB NL NS ON PE QC SK").split(" "),
);

export const norm = (s: string) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function parseCSV(input: string): string[][] {
  const text = input.replace(/^﻿/, "");
  const first = text.split(/\r?\n/, 1)[0];
  const delim = [",", ";", "\t", "|"].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows: string[][] = [];
  let row: string[] = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = ""; rows.push(row); row = [];
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.map((r) => r.map((c) => c.trim())).filter((r) => r.some((c) => c !== ""));
}

export function parseDate(raw: string): string | null {
  const s = String(raw || "").trim();
  const fix = (y: number, mo: number, d: number) => {
    const x = new Date(Date.UTC(y, mo - 1, d));
    return x.getUTCMonth() === mo - 1 && y > 2000 && y < 2100 ? iso(x) : null;
  };
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return fix(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})/);
  if (m) return fix(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1], +m[2]);
  const t = Date.parse(s);
  if (!isNaN(t)) { const d = new Date(t); return fix(d.getFullYear(), d.getMonth() + 1, d.getDate()); }
  return null;
}

export function parseNum(raw: string | null | undefined): number | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s) || /-$/.test(s);
  const n = parseFloat(s.replace(/[^0-9.]/g, ""));
  return isNaN(n) ? null : neg ? -n : n;
}
export const cents = (s: string | null | undefined) => {
  const n = parseNum(s);
  return n == null ? null : Math.round(n * 100);
};

export type ColMap = Record<string, number>;

export function autoMap(fields: Field[], headers: string[]): ColMap {
  const hs = headers.map(norm), used = new Set<number>(), map: ColMap = {};
  for (const f of fields) {
    let i = -1;
    for (const s of f.syn) { i = hs.findIndex((h, j) => h === s && !used.has(j)); if (i >= 0) break; }
    if (i < 0) for (const s of f.syn) {
      if (s.length < 4) continue;
      i = hs.findIndex((h, j) => h.includes(s) && !used.has(j));
      if (i >= 0) break;
    }
    map[f.k] = i;
    if (i >= 0) used.add(i);
  }
  return map;
}

export type FuelRow = {
  line: number; date: string; state: string; gallons: number;
  total: number; discount: number; vendor: string; city: string; txn: string; unit: string;
};
export type Bad = { line: number; why: string };

// Turns raw rows into fuel rows. Lines that cannot be read are set aside with a plain reason.
export function buildFuelRows(data: string[][], map: ColMap): { good: FuelRow[]; bad: Bad[]; repeats: number } {
  const good: FuelRow[] = [], bad: Bad[] = [], seen = new Set<string>();
  let repeats = 0;
  const get = (r: string[], k: string) => (map[k] >= 0 ? (r[map[k]] ?? "") : "");
  data.forEach((r, i) => {
    const line = i + 2;
    const date = parseDate(get(r, "date"));
    const state = get(r, "state").toUpperCase().trim();
    const gallons = parseNum(get(r, "gallons"));
    const total = cents(get(r, "total"));
    if (!date) return void bad.push({ line, why: `the date "${get(r, "date")}" was not understood` });
    if (!STATES.has(state)) return void bad.push({ line, why: `"${get(r, "state")}" is not a two-letter state code` });
    if (!gallons || gallons <= 0) return void bad.push({ line, why: "gallons is missing or zero" });
    if (!total || total <= 0) return void bad.push({ line, why: "total paid is missing or zero" });
    const txn = get(r, "txn");
    const key = txn ? "t:" + txn : `${date}|${state}|${gallons}|${total}`;
    if (seen.has(key)) { repeats++; return; }
    seen.add(key);
    good.push({ line, date, state, gallons, total, discount: Math.abs(cents(get(r, "discount")) || 0), vendor: get(r, "vendor"), city: get(r, "city"), txn, unit: get(r, "unit").trim() });
  });
  return { good, bad, repeats };
}

/* CSV out: quote every cell that needs it; Excel-safe line endings. */
export function toCSV(rows: (string | number | null | undefined)[][]): string {
  const cell = (v: string | number | null | undefined) => {
    let s = v == null ? "" : String(v);
    if (typeof v === "string" && /^[=+@\t\r]|^-[^\d.]/.test(s)) s = "'" + s; // no formulas from typed text
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

export function downloadText(name: string, content: string, mime = "text/plain;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement("a");
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadCSV(name: string, rows: (string | number | null | undefined)[][]) {
  downloadText(name, toCSV(rows), "text/csv;charset=utf-8");
}
