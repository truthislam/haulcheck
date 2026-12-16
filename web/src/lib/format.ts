// Dates are plain "YYYY-MM-DD" strings, handled in UTC so a day never shifts.
export const iso = (d: Date) => d.toISOString().slice(0, 10);

// FMCSA gives BIPD in thousands ("1000" = $1,000,000); demo/older data may hold "$1,000,000".
export const bipdText = (v: string | number | null | undefined) => {
  if (v == null || v === "") return "";
  const n = Number(String(v).replace(/[^0-9.]/g, ""));
  if (!isFinite(n) || n <= 0) return String(v);
  return "$" + (n < 100000 ? n * 1000 : n).toLocaleString("en-US");
};
export const D = (s: string) => new Date(s + "T00:00:00Z");
export const addDays = (s: string, n: number) => {
  const d = D(s);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};
export const today = () => {
  const n = new Date();
  return iso(new Date(Date.UTC(n.getFullYear(), n.getMonth(), n.getDate())));
};
// Weeks run Sunday to Saturday, the way Relay pays.
export const weekStart = (s: string) => addDays(s, -D(s).getUTCDay());

const usd0 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
export function money(cents: number | null | undefined, exact = false): string {
  const c = Number(cents ?? 0);
  const s = (exact ? usd2 : usd0).format(Math.abs(c) / 100);
  return c < 0 ? "−" + s : s;
}
export const fmtDay = (s: string) =>
  D(s).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
export const fmtShort = (s: string) =>
  D(s).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
export const fmtMoney = (cents: number | null | undefined, exact = true) => money(cents, exact);
export const fmtDate = (s: string | null | undefined) => {
  if (!s) return "—";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return fmtShort(s);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? String(s) : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
};
export const fmtTime = (s: string | null | undefined) => {
  if (!s) return "—";
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? String(s) : d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
};
export const fmtDateTime = (s: string | null | undefined) => {
  if (!s) return "—";
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? String(s) : d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
};
export const dow = (s: string) => D(s).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
export const num = (n: number) => new Intl.NumberFormat("en-US").format(n);

const LABELS: Record<string, string> = {
  relay: "Amazon Relay pay",
  broker: "Broker loads",
  direct: "Direct customers",
  fuel: "Fuel",
  driver_pay: "Driver pay",
  carrier_pay: "Carrier pay",
  def: "DEF",
  eld: "ELD",
  ifta: "IFTA",
  hvut: "Road tax (2290)",
  occupational_acc: "Accident cover",
  truck_payment: "Truck payment",
  truck_lease: "Truck lease",
  trailer_rental: "Trailer rental",
  maintenance_reserve: "Repair fund",
  factoring_fee: "Factoring fee",
  dispatch_fee: "Dispatch fee",
  damage_claim: "Damage claim",
  fuel_advance: "Fuel advance",
  cash_advance: "Cash advance",
  scale: "Scales",
  other: "Other costs",
};
export function label(cat: string): string {
  if (LABELS[cat]) return LABELS[cat];
  const s = cat.replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// What an owner can pick when adding a cost by hand.
export const COST_KINDS = [
  "insurance", "repairs", "tires", "truck_payment", "truck_lease", "trailer_rental", "tolls", "parking",
  "scale", "lumper", "def", "eld", "plates", "permits", "hvut", "ifta", "phone", "software", "meals",
  "dispatch_fee", "factoring_fee", "other",
];

export async function sha256Hex(file: File): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type AddrLike =
  | string
  | { line1?: string | null; line2?: string | null; city?: string | null; state?: string | null; zip?: string | null }
  | null
  | undefined;

export function fmtAddr(a: AddrLike): string {
  if (!a) return "";
  if (typeof a === "string") return a.trim();
  const cs = [a.city, a.state].filter(Boolean).join(", ");
  const tail = [cs, a.zip].filter(Boolean).join(" ").trim();
  return [a.line1, a.line2, tail].filter(Boolean).join(", ");
}
