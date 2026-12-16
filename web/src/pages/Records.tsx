import { useCallback, useEffect, useMemo, useState } from "react";
import { sb } from "../supabase";
import { bipdText, fmtShort, money } from "../lib/format";
import type { PermMap } from "../lib/permissions";
import { StatusPill } from "../components/Icons";
import { STATUS } from "./Loads";

/* Drivers, trucks, trailers, customers and locations: one list page and
   one edit page each, driven by the field lists below. */

type Opt = [string, string];
type Field = {
  k: string; label: string;
  t?: "text" | "email" | "tel" | "date" | "num" | "select" | "area" | "check" | "list" | "pct" | "obj" | "driver" | "dispatcher" | "docs";
  opts?: Opt[]; sub?: Opt[]; exp?: boolean; req?: boolean; wide?: boolean; hint?: string;
};
type Kind = {
  table: "drivers" | "assets" | "customers" | "carriers" | "locations";
  one: string; many: string; list: string; blurb: string;
  where?: Record<string, string>;
  title: (r: Rec) => string;
  cols: [string, (r: Rec) => React.ReactNode][];
  groups: [string, Field[]][];
  loadsBy?: string;            // loads column pointing back here
  archive: boolean;
};
type Rec = Record<string, any>;

const EQUIP: Opt[] = [["dry_van", "Dry van"], ["reefer", "Reefer"], ["flatbed", "Flatbed"], ["step_deck", "Step deck"], ["lowboy", "Lowboy"],
  ["tanker", "Tanker"], ["power_only", "Power only"], ["hotshot", "Hotshot"], ["box_truck", "Box truck"], ["sprinter_van", "Sprinter van"], ["other", "Other"]];
const ADDR: Opt[] = [["line1", "Street"], ["city", "City"], ["state", "State"], ["zip", "ZIP"]];
const ASSET_ST: Opt[] = [["active", "Active"], ["inactive", "Parked"], ["out_of_service", "Out of service"]];
const EMP: Opt[] = [["company_driver", "Company driver"], ["owner_operator", "Owner-operator"], ["lease_purchase", "Lease-purchase"]];
const HAUL_SCOPES: Opt[] = [["local", "Local"], ["regional", "Regional"], ["otr", "Over the road (OTR)"]];
const name = (o: Opt[], v: string) => o.find((x) => x[0] === v)?.[1] ?? v ?? "—";
const city = (a: Rec | null) => a?.city ? `${a.city}${a.state ? ", " + a.state : ""}` : "—";

/* Expiry check: red past due, amber inside 30 days. Always icon + word. */
export function due(d?: string | null): { lvl: 0 | 1 | 2; txt: string } {
  if (!d) return { lvl: 0, txt: "" };
  const days = Math.floor((new Date(d + "T00:00:00").getTime() - Date.now()) / 864e5);
  if (days < 0) return { lvl: 2, txt: `Expired ${-days}d ago` };
  if (days <= 30) return { lvl: 1, txt: `Expires in ${days}d` };
  return { lvl: 0, txt: "" };
}
export function Flag({ lvl, txt }: { lvl: 0 | 1 | 2; txt: string }) {
  if (!lvl) return <span className="small" style={{ color: "var(--money-in)" }}>✓ OK</span>;
  return <span className="small" style={{ color: lvl === 2 ? "var(--money-out)" : "var(--warn-ink)", fontWeight: 600 }}>{lvl === 2 ? "✗ " : "! "}{txt}</span>;
}
const worst = (k: Kind, r: Rec) => {
  const fs = k.groups.flatMap((g) => g[1]).filter((f) => f.exp);
  let w = { lvl: 0 as 0 | 1 | 2, txt: "" };
  for (const f of fs) { const d = due(r[f.k]); if (d.lvl > w.lvl) w = { lvl: d.lvl, txt: `${f.label}: ${d.txt}` }; }
  return w;
};

const DRIVER: Kind = {
  table: "drivers", one: "driver", many: "Drivers", list: "drivers", archive: true, loadsBy: "driver",
  blurb: "Who drives, what they hold, and when their papers run out.",
  title: (r) => `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim() || "New driver",
  cols: [
    ["Name", (r) => `${r.first_name} ${r.last_name}`],
    ["Type", (r) => name(EMP, r.employment_type)],
    ["Scope / Terminal", (r) => [r.haul_scope ? name(HAUL_SCOPES, r.haul_scope) : null, r.terminal].filter(Boolean).join(" · ") || "—"],
    ["Phone", (r) => r.phone ?? "—"],
    ["Dispatch", (r) => r.dispatch_blocked ? <StatusPill tone="bad" label="Blocked" /> : <StatusPill tone="ok" label="Ready" />],
    ["Papers", (r) => <Flag {...worst(DRIVER, r)} />],
  ],
  groups: [
    ["The driver", [
      { k: "first_name", label: "First name", req: true }, { k: "last_name", label: "Last name", req: true },
      { k: "phone", label: "Phone", t: "tel" }, { k: "email", label: "Email", t: "email", hint: "Used to invite them to the driver app" },
      { k: "employment_type", label: "Type", t: "select", opts: EMP }, { k: "driver_code", label: "Driver ID" },
      { k: "terminal", label: "Home terminal", hint: "e.g. Indianapolis, Chicago" },
      { k: "haul_scope", label: "Operating scope", t: "select", opts: HAUL_SCOPES },
      { k: "dispatcher_id", label: "Dispatcher", t: "dispatcher", hint: "Who books and runs this driver's loads" },
      { k: "hire_date", label: "Hired", t: "date" }, { k: "termination_date", label: "Left", t: "date" },
      { k: "labels", label: "Labels", t: "list", hint: "Comma between them, e.g. team, hazmat" },
      { k: "preferred_language", label: "Driver app language", t: "select", opts: [["en", "English"], ["es", "Español"], ["so", "Soomaali"], ["am", "አማርኛ"], ["om", "Afaan Oromoo"], ["sw", "Kiswahili"]] },
      { k: "paid_outside_payroll", label: "Paid outside Haulcheck payroll", t: "check", hint: "Track miles/loads without payroll payout" },
      { k: "address", label: "Home address", t: "obj", sub: ADDR, wide: true },
    ]],
    ["License and papers", [
      { k: "cdl_number", label: "CDL number" }, { k: "cdl_state", label: "CDL state" },
      { k: "cdl_class", label: "Class", t: "select", opts: [["A", "A"], ["B", "B"], ["C", "C"]] },
      { k: "cdl_endorsements", label: "Endorsements", t: "list", hint: "H, N, T, X…" },
      { k: "cdl_expires_on", label: "CDL expires", t: "date", exp: true },
      { k: "medical_expires_on", label: "Medical card expires", t: "date", exp: true },
      { k: "twic_expires_on", label: "TWIC expires", t: "date", exp: true },
      { k: "hazmat_expires_on", label: "Hazmat expires", t: "date", exp: true },
      { k: "mvr_reviewed_on", label: "MVR reviewed", t: "date" }, { k: "drug_test_on", label: "Last drug test", t: "date" },
    ]],
    ["Emergency contact", [
      { k: "emergency_contact", label: "Emergency contact", t: "obj", sub: [["name", "Name"], ["relation", "Relation"], ["phone", "Phone"]], wide: true },
      { k: "notes", label: "Notes", t: "area", wide: true },
    ]],
  ],
};

const assetKind = (kind: "truck" | "trailer"): Kind => {
  const k: Kind = {
    table: "assets", where: { kind }, one: kind, many: kind === "truck" ? "Trucks" : "Trailers", list: "fleet", archive: true,
    loadsBy: kind === "truck" ? "truck_id" : "trailer_id",
    blurb: "Every unit, its papers, and whether it can roll.",
    title: (r) => r.unit_number ? `${kind === "truck" ? "Truck" : "Trailer"} ${r.unit_number}` : `New ${kind}`,
    cols: [
      ["Unit", (r) => r.unit_number],
      ["Kind", (r) => kind === "truck" ? "Truck" : name(EQUIP, r.equipment_type) || "Trailer"],
      ["Year / make", (r) => [r.year, r.make, r.model].filter(Boolean).join(" ") || "—"],
      ["Plate", (r) => r.plate ? `${r.plate}${r.plate_state ? " · " + r.plate_state : ""}` : "—"],
      ["Status", (r) => r.status === "out_of_service" ? <span className="small" style={{ color: "var(--money-out)", fontWeight: 600 }}>✗ Out of service</span> : name(ASSET_ST, r.status)],
      ["Papers", (r) => <Flag {...worst(k, r)} />],
    ],
    groups: [
      ["The unit", [
        { k: "unit_number", label: "Unit number", req: true },
        { k: "status", label: "Status", t: "select", opts: ASSET_ST, hint: "Out of service hides it from dispatch" },
        { k: "equipment_type", label: kind === "truck" ? "Body (box trucks only)" : "Trailer type", t: "select", opts: EQUIP },
        { k: "year", label: "Year", t: "num" }, { k: "make", label: "Make" }, { k: "model", label: "Model" },
        { k: "vin", label: "VIN" }, { k: "odometer_miles", label: "Odometer", t: "num" },
        ...(kind === "truck" ? [{ k: "owner_driver_id", label: "Owned by (owner-operator)", t: "driver" as const, hint: "Leave empty for a company truck" }] : []),
      ]],
      ["Plates, registration, insurance", [
        { k: "plate", label: "Plate" }, { k: "plate_state", label: "Plate state" },
        { k: "registration_expires_on", label: "Registration expires", t: "date", exp: true },
        { k: "insurance_policy", label: "Insurance policy" },
        { k: "insurance_expires_on", label: "Insurance expires", t: "date", exp: true },
        { k: "annual_inspection_on", label: "Annual inspection", t: "date" },
        ...(kind === "truck" ? [{ k: "eld_provider", label: "ELD", t: "select" as const, opts: [["samsara", "Samsara"], ["motive", "Motive"], ["geotab", "Geotab"]] as Opt[] }] : []),
        { k: "notes", label: "Notes", t: "area", wide: true },
      ]],
    ],
  };
  return k;
};
const TRUCK = assetKind("truck"), TRAILER = assetKind("trailer");

const CUSTOMER: Kind = {
  table: "customers", one: "customer", many: "Customers", list: "customers", archive: true, loadsBy: "customer_id",
  blurb: "Brokers and shippers you haul for, and who gets the invoice.",
  title: (r) => r.name || "New customer",
  cols: [
    ["Name", (r) => r.name], ["Kind", (r) => r.is_factoring_company ? "Factoring" : r.is_broker ? "Broker" : "Shipper"],
    ["MC", (r) => r.mc_number ?? "—"],
    ["FMCSA", (r) => r.fmcsa_status === "authorized" ? <span className="pill ok">✓ Authorized</span> : r.fmcsa_status ? <span className="pill warn">{r.fmcsa_status}</span> : "—"],
    ["Invoices to", (r) => r.billing_email ?? r.ap_emails?.[0] ?? "—"],
    ["Terms", (r) => `${r.payment_terms_days ?? 30} days`], ["City", (r) => city(r.address)],
  ],
  groups: [
    ["The customer", [
      { k: "name", label: "Name", req: true }, { k: "is_broker", label: "This is a broker", t: "check" },
      { k: "mc_number", label: "MC number" }, { k: "dot_number", label: "DOT number" },
      { k: "phone", label: "Phone", t: "tel" }, { k: "payment_terms_days", label: "Pays in (days)", t: "num" },
      { k: "address", label: "Address", t: "obj", sub: ADDR, wide: true },
    ]],
    ["Billing", [
      { k: "billing_email", label: "Billing email", t: "email" },
      { k: "ap_emails", label: "Also send invoices to", t: "list", hint: "Comma between emails" },
      { k: "check_call_emails", label: "Check-call emails", t: "list" },
      { k: "required_docs", label: "Required documents before invoicing", t: "docs", wide: true },
      { k: "is_factoring_company", label: "This is a factoring company", t: "check" },
      { k: "factoring_fee_pct", label: "Factoring fee %", t: "pct" },
      { k: "credit_note", label: "Credit check note" }, { k: "notes", label: "Notes", t: "area", wide: true },
    ]],
  ],
};

const LOCATION: Kind = {
  table: "locations", one: "location", many: "Locations", list: "locations", archive: false,
  blurb: "Shippers and receivers you go back to. Gate notes save the next driver a phone call.",
  title: (r) => r.name || "New location",
  cols: [["Name", (r) => r.name], ["City", (r) => city(r.address)], ["Contact", (r) => r.contact_name ?? "—"], ["Phone", (r) => r.contact_phone ?? "—"], ["Hours", (r) => r.hours ?? "—"]],
  groups: [
    ["The place", [
      { k: "name", label: "Name", req: true }, { k: "hours", label: "Hours", hint: "e.g. Mon–Fri 6a–2p, FCFS" },
      { k: "address", label: "Address", t: "obj", sub: ADDR, wide: true, req: true },
      { k: "contact_name", label: "Contact" }, { k: "contact_phone", label: "Contact phone", t: "tel" },
      { k: "geofence_m", label: "Arrive radius (meters)", t: "num", hint: "Driver app marks arrived inside this" },
      { k: "notes", label: "Driver notes", t: "area", wide: true, hint: "Check in at gate 3, no overnight parking…" },
    ]],
  ],
};

const CARRIER_KIND: Opt[] = [["carrier", "Partner carrier"], ["owner_operator", "Independent owner-operator"]];
const CARRIER_ST: Opt[] = [["active", "Active"], ["pending_docs", "Pending docs"], ["invited", "Invited"], ["suspended", "Suspended"]];

const CARRIER: Kind = {
  table: "carriers", one: "carrier", many: "Partner Carriers", list: "carriers", archive: true, loadsBy: "carrier_id",
  blurb: "Outside carriers and independent owner-operators you broker loads to.",
  title: (r) => r.name || "New partner carrier",
  cols: [
    ["Name", (r) => <>{r.name}{r.carrier_kind === "owner_operator" && <span className="tag" style={{ marginInlineStart: 6 }}>O/O</span>}</>],
    ["MC / DOT", (r) => [r.mc_number, r.dot_number ? `DOT ${r.dot_number}` : null].filter(Boolean).join(" · ") || "—"],
    ["FMCSA", (r) => r.authority_status === "authorized" ? <span className="pill ok">✓ Authorized</span> : r.authority_status ? <span className="pill warn">{r.authority_status}</span> : "—"],
    ["Insurance", (r) => <Flag {...worst(CARRIER, r)} />],
    ["Pay terms", (r) => r.quickpay_enabled ? `QuickPay ${((Number(r.quickpay_fee_pct ?? 0)) * 100).toFixed(1)}%` : `Net ${r.payment_terms_days ?? 30}d`],
    ["Status", (r) => r.onboarding_status === "suspended" ? <span className="pill bad">Suspended</span> : r.onboarding_status === "pending_docs" ? <span className="pill warn">Pending docs</span> : <span className="pill ok">✓ Active</span>],
  ],
  groups: [
    ["Carrier profile", [
      { k: "name", label: "Legal / company name", req: true },
      { k: "dba_name", label: "DBA name" },
      { k: "carrier_kind", label: "Kind", t: "select", opts: CARRIER_KIND },
      { k: "mc_number", label: "MC number" },
      { k: "dot_number", label: "DOT number" },
      { k: "scac", label: "SCAC" },
      { k: "ein", label: "EIN / Tax ID" },
      { k: "onboarding_status", label: "Status", t: "select", opts: CARRIER_ST },
      { k: "preferred_lanes", label: "Preferred lanes", wide: true },
    ]],
    ["Dispatch & billing contacts", [
      { k: "dispatch_name", label: "Dispatcher / driver name" },
      { k: "dispatch_email", label: "Dispatch email", t: "email" },
      { k: "dispatch_phone", label: "Dispatch phone", t: "tel" },
      { k: "billing_email", label: "Billing / settlement email", t: "email" },
      { k: "phone", label: "Main phone", t: "tel" },
      { k: "address", label: "Address", t: "obj", sub: ADDR, wide: true },
    ]],
    ["Compliance & pay terms", [
      { k: "w9_on_file", label: "W-9 on file", t: "check" },
      { k: "packet_signed_on", label: "Carrier packet signed", t: "date" },
      { k: "auto_liability_expires_on", label: "Auto liability expires", t: "date", exp: true },
      { k: "cargo_insurance_expires_on", label: "Cargo insurance expires", t: "date", exp: true },
      { k: "payment_terms_days", label: "Standard pay terms (days)", t: "num" },
      { k: "quickpay_enabled", label: "QuickPay enabled", t: "check" },
      { k: "quickpay_fee_pct", label: "QuickPay fee %", t: "pct", hint: "e.g. 3 for 3%" },
      { k: "factoring_company", label: "Factoring company" },
      { k: "factoring_email", label: "Factoring NOA email", t: "email" },
      { k: "remit_to", label: "Remit-to instructions", wide: true },
      { k: "notes", label: "Notes", t: "area", wide: true },
    ]],
  ],
};

export const KINDS: Record<string, Kind> = { driver: DRIVER, truck: TRUCK, trailer: TRAILER, customer: CUSTOMER, carrier: CARRIER, location: LOCATION };
const LISTS: Record<string, string[]> = { drivers: ["driver"], fleet: ["truck", "trailer"], customers: ["customer"], carriers: ["carrier"], locations: ["location"] };

/* ---------------- list page ---------------- */
export function RecordList({ org, list, perms, say }: { org: string; list: string; perms?: PermMap; say?: (s: string) => void }) {
  const canMoney = perms?.view_money ?? true;
  const kinds = LISTS[list];
  const [kind, setKind] = useState(kinds[0]);
  const [rows, setRows] = useState<Rec[] | null>(null);
  const [custStats, setCustStats] = useState<Record<string, { load_count: number; revenue_cents: number | null }>>({});
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState("");
  const [showOld, setShowOld] = useState(false);
  const k = KINDS[kind];

  const loadList = useCallback(async () => {
    setRows(null);
    let qb = sb.from(k.table).select("*").eq("org_id", org);
    for (const [c, v] of Object.entries(k.where ?? {})) qb = qb.eq(c, v);
    const [res, statsRes] = await Promise.all([
      qb.order("created_at", { ascending: false }).limit(1000),
      kind === "customer" ? sb.rpc("customer_stats", { p_org: org }) : Promise.resolve({ data: null, error: null }),
    ]);
    if (res.error) return setErr(`${k.many} could not be loaded. ${res.error.message}`);
    setErr("");
    setRows(res.data ?? []);
    if (Array.isArray(statsRes.data)) {
      const m: Record<string, { load_count: number; revenue_cents: number | null }> = {};
      for (const s of statsRes.data as { customer_id: string; load_count: number; revenue_cents: number | null }[]) m[s.customer_id] = s;
      setCustStats(m);
    }
  }, [org, kind, k.many, k.table, k.where]);

  useEffect(() => { loadList(); }, [loadList]);

  async function importFromLoads() {
    setBusy(true); setErr("");
    const { data, error } = await sb.rpc("import_customers_from_loads", { p_org: org });
    setBusy(false);
    if (error) return setErr(error.message);
    const r = (data as { created?: number; linked?: number }) ?? {};
    say?.(`Imported ${r.created ?? 0} contact(s) and linked ${r.linked ?? 0} load(s).`);
    loadList();
  }

  const shown = useMemo(() => {
    if (!rows) return null;
    const t = q.trim().toLowerCase();
    return rows.filter((r) => (showOld || !r.archived_at) && (!t || JSON.stringify(r).toLowerCase().includes(t)));
  }, [rows, q, showOld]);
  const flagged = rows?.filter((r) => !r.archived_at && worst(k, r).lvl).length ?? 0;

  return (
    <>
      <div className="head">
        <div><h1>{list === "fleet" ? "Fleet" : k.many}</h1><p className="muted">{k.blurb}</p></div>
        <div className="acts">
          {list === "drivers" && <a className="btn" href="#/onboard-oo">Sign on owner-operator</a>}
          {kind === "customer" && <button type="button" className="btn" disabled={busy} onClick={importFromLoads}>Import from Loads</button>}
          <a className="btn btn-primary" href={`#/rec?kind=${kind}`}>Add {k.one}</a>
        </div>
      </div>
      <div className="filters" role="group" aria-label="Filter">
        {kinds.length > 1 && kinds.map((x) => (
          <button key={x} type="button" className="chip" aria-current={kind === x ? "true" : undefined} onClick={() => setKind(x)}>{KINDS[x].many}</button>
        ))}
        {k.archive && <button type="button" className="chip" aria-current={showOld ? "true" : undefined} onClick={() => setShowOld(!showOld)}>Show archived</button>}
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${k.many.toLowerCase()}`} aria-label={`Search ${k.many}`}
          style={{ marginLeft: "auto", minHeight: 40, padding: "0 12px", borderRadius: 999, border: "1px solid var(--color-rule)", minWidth: 220 }} />
      </div>
      {flagged > 0 && <p className="note note-warn">! {flagged} {flagged === 1 ? k.one : k.many.toLowerCase()} with papers expired or due inside 30 days.</p>}
      {err && <p className="note note-bad">{err}</p>}
      {!shown && !err && <div className="skel" aria-label="Loading"><i /><i /><i /></div>}
      {shown && !shown.length && (
        <div className="empty">
          <h2>{rows?.length ? "Nothing matches" : `No ${k.many.toLowerCase()} yet`}</h2>
          <p className="muted">{rows?.length ? "Clear the search." : `Add your first ${k.one}.`}</p>
          {!rows?.length && <a className="btn btn-primary" href={`#/rec?kind=${kind}`}>Add {k.one}</a>}
        </div>
      )}
      {shown && shown.length > 0 && (
        <div className="scroll">
          <table className="tbl">
            <thead>
              <tr>
                {k.cols.map(([h]) => <th key={h}>{h}</th>)}
                {kind === "customer" && <th className="num">Loads</th>}
                {kind === "customer" && canMoney && <th className="num">Revenue</th>}
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.id} className="row" style={{ cursor: "pointer", opacity: r.archived_at ? 0.55 : 1 }} onClick={() => { location.hash = `#/rec?kind=${kind}&id=${r.id}`; }}>
                  {k.cols.map(([h, f], i) => <td key={h}>{i === 0 ? <a href={`#/rec?kind=${kind}&id=${r.id}`}>{f(r)}</a> : f(r)}{i === 0 && r.archived_at && <span className="tag"> Archived</span>}</td>)}
                  {kind === "customer" && <td className="num">{custStats[r.id]?.load_count ?? 0}</td>}
                  {kind === "customer" && canMoney && <td className="num">{money(custStats[r.id]?.revenue_cents ?? 0)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

/* ---------------- edit page ---------------- */
const DOC_OPTS: Opt[] = [["rate_con", "Rate con"], ["bol", "BOL"], ["pod", "POD"], ["lumper_receipt", "Lumper"], ["scale_ticket", "Scale ticket"]];
const toForm = (f: Field, v: any): any => {
  if (f.t === "list") return (v ?? []).join(", ");
  if (f.t === "docs") return Array.isArray(v) ? v : [];
  if (f.t === "pct") return v == null ? "" : String(+(v * 100).toFixed(4));
  if (f.t === "obj") return { ...(v ?? {}) };
  if (f.t === "check") return !!v;
  return v ?? "";
};
const fromForm = (f: Field, v: any): any => {
  if (f.t === "list") return String(v).split(",").map((s) => s.trim()).filter(Boolean);
  if (f.t === "docs") return Array.isArray(v) && v.length ? v : null;
  if (f.t === "pct") return v === "" ? null : Number(v) / 100;
  if (f.t === "num") return v === "" ? null : Number(v);
  if (f.t === "obj") { const o = Object.fromEntries(Object.entries(v).filter(([, x]) => String(x ?? "").trim())); return Object.keys(o).length ? o : null; }
  if (f.t === "check") return !!v;
  return String(v).trim() === "" ? null : String(v).trim();
};

export function RecordEdit({ org, kind, id, perms, say }: { org: string; kind: string; id: string | null; perms?: PermMap; say: (s: string) => void }) {
  const canMoney = perms?.view_money ?? true;
  const canDispatch = perms?.dispatch ?? true;
  const k = KINDS[kind] ?? DRIVER;
  const fields = useMemo(() => k.groups.flatMap((g) => g[1]), [k]);
  const [f, setF] = useState<Rec | null>(null);
  const [orig, setOrig] = useState<Rec | null>(null);
  const [drivers, setDrivers] = useState<Rec[]>([]);
  const [dispatchers, setDispatchers] = useState<Rec[]>([]);
  const [loads, setLoads] = useState<Rec[] | null>(null);
  const [contacts, setContacts] = useState<Rec[]>([]);
  const [portals, setPortals] = useState<Rec[]>([]);
  const [payProfiles, setPayProfiles] = useState<Rec[]>([]);
  const [drvDocs, setDrvDocs] = useState<Rec[]>([]);
  const [workOrders, setWorkOrders] = useState<Rec[]>([]);
  const [assigned, setAssigned] = useState<Rec | null>(null);
  const [newPortalUrl, setNewPortalUrl] = useState("");
  const [fmcsa, setFmcsa] = useState<Rec | null>(null);
  const [nc, setNc] = useState({ name: "", role: "", email: "", phone: "", receive_invoices: true, receive_check_calls: false });
  const [drvDocKind, setDrvDocKind] = useState("cdl");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    (async () => {
      if (fields.some((x) => x.t === "driver")) {
        const { data } = await sb.from("drivers").select("id, first_name, last_name").eq("org_id", org).is("archived_at", null).order("first_name");
        if (live) setDrivers(data ?? []);
      }
      if (fields.some((x) => x.t === "dispatcher")) {
        const { data } = await sb.from("members").select("id, first_name, last_name, role").eq("org_id", org).is("archived_at", null)
          .in("role", ["owner", "admin", "dispatcher"]).order("first_name");
        if (live) setDispatchers(data ?? []);
      }
      if (!id) {
        const blank: Rec = Object.fromEntries(fields.map((x) => [x.k, toForm(x, null)]));
        if (kind === "driver") { blank.employment_type = "company_driver"; blank.preferred_language = "en"; }
        if (k.table === "assets") blank.status = "active";
        if (kind === "customer") { blank.is_broker = true; blank.payment_terms_days = "30"; blank.required_docs = ["rate_con", "bol", "pod"]; }
        if (kind === "carrier") { blank.carrier_kind = "carrier"; blank.onboarding_status = "active"; blank.payment_terms_days = "30"; }
        if (kind === "location") blank.geofence_m = "300";
        return live && setF(blank);
      }
      const { data, error } = await sb.from(k.table).select("*").eq("id", id).single();
      if (!live) return;
      if (error) return setErr(`Could not open this ${k.one}. ${error.message}`);
      setOrig(data);
      if (data.fmcsa_data) setFmcsa(data.fmcsa_data);
      setF(Object.fromEntries(fields.map((x) => [x.k, toForm(x, data[x.k])])));
      if (kind === "customer") {
        const [cc, pl] = await Promise.all([
          sb.from("customer_contacts").select("*").eq("customer_id", id).order("is_primary", { ascending: false }).order("name"),
          sb.from("portal_links").select("id, expires_at, revoked_at, created_at").eq("customer_id", id).is("revoked_at", null).order("created_at", { ascending: false }),
        ]);
        if (live) { setContacts(cc.data ?? []); setPortals(pl.data ?? []); }
      }
      if (kind === "driver") {
        const [pp, dc] = await Promise.all([
          canMoney ? sb.from("pay_profiles").select("id, name, applies_to").eq("org_id", org).is("archived_at", null).order("name") : Promise.resolve({ data: [], error: null }),
          sb.from("documents").select("id, type, file_name, storage_path, created_at").eq("org_id", org).eq("driver_id", id).order("created_at", { ascending: false }).limit(20),
        ]);
        if (live) {
          if (!pp.error && pp.data) setPayProfiles(pp.data as Rec[]);
          if (!dc.error && dc.data) setDrvDocs(dc.data as Rec[]);
        }
      }
      if (kind === "truck") {
        const [wo, pp, aa] = await Promise.all([
          sb.from("work_orders").select("id, number, status, opened_on, closed_on, vendor, description, total_cents").eq("org_id", org).eq("asset_id", id).order("opened_on", { ascending: false }).limit(20),
          canMoney ? sb.from("pay_profiles").select("id, name, applies_to").eq("org_id", org).is("archived_at", null).order("name") : Promise.resolve({ data: [], error: null }),
          sb.from("asset_assignments").select("id, driver_id, trailer_id, starts_on").eq("org_id", org).eq("truck_id", id).is("ends_on", null),
        ]);
        if (live) {
          setAssigned(((aa.data ?? []) as Rec[])[0] ?? null);
          if (!wo.error && wo.data) setWorkOrders(wo.data as Rec[]);
          if (!pp.error && pp.data) setPayProfiles(pp.data as Rec[]);
        }
      }
      if (k.loadsBy) {
        const sel = canMoney
          ? "id, load_number, status, linehaul_cents, fuel_surcharge_cents, created_at, customers(name)"
          : "id, load_number, status, created_at, customers(name)";
        const res = k.loadsBy === "driver"
          ? await sb.from("load_drivers").select(`loads(${sel})`).eq("driver_id", id).limit(50)
          : await sb.from("loads").select(sel).eq(k.loadsBy, id).order("created_at", { ascending: false }).limit(25);
        if (!live) return;
        const list = k.loadsBy === "driver" ? (res.data ?? []).map((x: Rec) => x.loads).filter(Boolean) : res.data ?? [];
        setLoads(list.sort((a: Rec, b: Rec) => b.created_at.localeCompare(a.created_at)).slice(0, 25));
      }
    })();
    return () => { live = false; };
  }, [org, kind, id, canMoney, fields, k.one, k.table, k.loadsBy]);

  async function assignDriver(driverId: string) {
    if (!id || busy) return;
    setBusy(true);
    setErr("");
    const today = new Date().toLocaleDateString("en-CA");
    // Close this truck's open assignment and the driver's open assignment on any other truck.
    const a = await sb.from("asset_assignments").update({ ends_on: today }).eq("org_id", org).eq("truck_id", id).is("ends_on", null);
    const b = driverId ? await sb.from("asset_assignments").update({ ends_on: today }).eq("org_id", org).eq("driver_id", driverId).is("ends_on", null) : { error: null };
    let row: Rec | null = null;
    let error = a.error ?? b.error;
    if (!error && driverId) {
      const ins = await sb.from("asset_assignments").insert({ org_id: org, truck_id: id, trailer_id: assigned?.trailer_id ?? null, driver_id: driverId, role: "primary", starts_on: today }).select("id, driver_id, trailer_id, starts_on").single();
      error = ins.error;
      row = (ins.data as Rec) ?? null;
    }
    setBusy(false);
    if (error) return setErr(`Could not assign the driver. ${error.message}`);
    setAssigned(row);
    const d = drivers.find((x) => x.id === driverId);
    say(d ? `${d.first_name} ${d.last_name} now drives this truck.` : "Driver removed from this truck.");
  }

  async function toggleBlockDriver() {
    if (!orig || !id) return;
    const blocking = !orig.dispatch_blocked;
    const reason = blocking ? (window.prompt(`Why is ${orig.first_name} ${orig.last_name} blocked from dispatch?`, orig.block_reason || "Hold / compliance") ?? null) : null;
    if (blocking && reason === null) return;
    setBusy(true); setErr("");
    const { data, error } = await sb.rpc("set_driver_dispatch_block", { p_driver: id, p_blocked: blocking, p_reason: reason });
    setBusy(false);
    if (error) return setErr(error.message);
    const res = data as { dispatch_blocked?: boolean; block_reason?: string | null };
    setOrig({ ...orig, dispatch_blocked: !!res?.dispatch_blocked, block_reason: res?.block_reason ?? null });
    say(blocking ? "Driver blocked from dispatch." : "Driver unblocked.");
  }

  async function uploadDriverDoc(files: FileList | null) {
    const file = files?.[0];
    if (!file || !id) return;
    setBusy(true); setErr("");
    try {
      const path = `${org}/drivers/${id}/${crypto.randomUUID()}-${file.name}`;
      const up = await sb.storage.from("documents").upload(path, file, { contentType: file.type });
      if (up.error) throw new Error(up.error.message);
      const { data, error } = await sb.from("documents").insert({
        org_id: org, driver_id: id, type: drvDocKind, file_name: file.name, storage_path: path, mime_type: file.type, size_bytes: file.size, source: "upload",
      }).select("id, type, file_name, storage_path, created_at").single();
      if (error) throw new Error(error.message);
      if (data) setDrvDocs((p) => [data as Rec, ...p]);
      say("Document uploaded.");
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  }

  async function verifyFmcsa() {
    if (!f) return;
    if (!f.mc_number && !f.dot_number) return setErr("Enter an MC or DOT number first.");
    setBusy(true); setErr("");
    try {
      const payload: Rec = { mc_number: f.mc_number || undefined, dot_number: f.dot_number || undefined };
      if (kind === "customer") payload.customer_id = id || undefined;
      if (kind === "carrier") payload.carrier_id = id || undefined;
      const { data, error } = await sb.functions.invoke("fmcsa-lookup", { body: payload });
      if (error) throw new Error(error.message);
      if (data?.error) throw new Error(data.error);
      setFmcsa(data);
      if (orig) {
        setOrig({
          ...orig,
          ...(kind === "carrier" ? { authority_status: data.status } : { fmcsa_status: data.status }),
          fmcsa_verified_at: data.checked_at,
          fmcsa_data: data,
        });
      }
      say(`FMCSA check: ${data.status}.`);
    } catch (e) { setErr("FMCSA lookup failed: " + (e as Error).message); }
    finally { setBusy(false); }
  }

  async function addContact() {
    if (!id || !nc.name.trim()) return setErr("Contact name is required.");
    setBusy(true); setErr("");
    const { data, error } = await sb.from("customer_contacts").insert({
      org_id: org, customer_id: id, name: nc.name.trim(), role: nc.role || null,
      email: nc.email || null, phone: nc.phone || null, is_primary: contacts.length === 0,
      receive_invoices: nc.receive_invoices, receive_check_calls: nc.receive_check_calls,
    }).select("*").single();
    setBusy(false);
    if (error) return setErr(error.message);
    setContacts((p) => [...p, data]);
    setNc({ name: "", role: "", email: "", phone: "", receive_invoices: true, receive_check_calls: false });
    say("Contact added.");
  }

  async function dropContact(cid: string) {
    const { error } = await sb.from("customer_contacts").delete().eq("id", cid);
    if (error) return setErr(error.message);
    setContacts((p) => p.filter((x) => x.id !== cid));
  }

  async function makePortalLink() {
    if (!id) return;
    setBusy(true); setErr("");
    const { data, error } = await sb.rpc("create_portal_link", { p_org: org, p_customer: id, p_days: 30 });
    setBusy(false);
    if (error) return setErr("Could not create portal link. " + error.message);
    const tok = (data as Rec)?.token;
    if (tok) setNewPortalUrl(`${window.location.origin}${window.location.pathname}#/portal?t=${tok}`);
    const pl = await sb.from("portal_links").select("id, expires_at, revoked_at, created_at").eq("customer_id", id).is("revoked_at", null).order("created_at", { ascending: false });
    if (!pl.error && pl.data) setPortals(pl.data);
    say("Customer portal link created.");
  }

  async function revokePortal(pid: string) {
    const { error } = await sb.rpc("revoke_portal_link", { p_id: pid });
    if (error) return setErr(error.message);
    setPortals((p) => p.filter((x) => x.id !== pid));
    say("Portal link revoked.");
  }

  const set = (key: string, v: any) => setF((p) => ({ ...p!, [key]: v }));

  async function save() {
    if (!f) return;
    for (const x of fields) {
      const v = f[x.k];
      if (x.req && (x.t === "obj" ? !Object.values(v).some((s) => String(s ?? "").trim()) : !String(v ?? "").trim()))
        return setErr(`${x.label} is needed.`);
    }
    const row: Rec = Object.fromEntries(fields.map((x) => [x.k, fromForm(x, f[x.k])]));
    for (const c of ["cdl_state", "plate_state"]) if (row[c]) row[c] = String(row[c]).toUpperCase().slice(0, 2);
    setBusy(true); setErr("");
    const res = id
      ? await sb.from(k.table).update(row).eq("id", id).select("id").single()
      : await sb.from(k.table).insert({ ...row, ...k.where, org_id: org }).select("id").single();
    setBusy(false);
    if (res.error) return setErr(res.error.code === "23505" ? `That ${k.one} already exists (same number).` : `Not saved. ${res.error.message}`);
    say(`${k.title(row)} saved.`);
    if (!id) location.hash = `#/rec?kind=${kind}&id=${res.data.id}`;
    else setOrig({ ...orig, ...row });
  }

  async function archive(on: boolean) {
    if (!id) return;
    setBusy(true);
    const { error } = await sb.from(k.table).update({ archived_at: on ? new Date().toISOString() : null }).eq("id", id);
    setBusy(false);
    if (error) return setErr(error.message);
    setOrig({ ...orig, archived_at: on ? new Date().toISOString() : null });
    say(on ? `Archived. History stays.` : `Back in the list.`);
  }

  async function remove() {
    if (!id) return;
    setBusy(true);
    const { error } = await sb.from(k.table).delete().eq("id", id);
    setBusy(false);
    if (error) return setErr(`Not deleted. ${error.message}`);
    say("Deleted."); location.hash = `#/${k.list}`;
  }
  const [sure, setSure] = useState(false);

  if (err && !f) return <p className="note note-bad">{err}</p>;
  if (!f) return <div className="skel" aria-label="Loading"><i /><i /><i /></div>;

  const input = (x: Field) => {
    const v = f[x.k], idf = "f-" + x.k;
    if (x.t === "obj") return (
      <fieldset key={x.k} className="field" style={{ gridColumn: "1 / -1", border: 0, padding: 0, margin: 0 }}>
        <legend className="small muted">{x.label}{x.req && " *"}</legend>
        <div className="form-grid">
          {x.sub!.map(([sk, sl]) => (
            <div key={sk} className="field"><label htmlFor={idf + sk}>{sl}</label>
              <input id={idf + sk} value={v[sk] ?? ""} onChange={(e) => set(x.k, { ...v, [sk]: e.target.value })} /></div>
          ))}
        </div>
      </fieldset>
    );
    if (x.t === "check") return (
      <div key={x.k} className="field"><label style={{ display: "flex", gap: 8, alignItems: "center", minHeight: 44 }}>
        <input type="checkbox" checked={v} onChange={(e) => set(x.k, e.target.checked)} />{x.label}</label>{x.hint && <span className="muted small">{x.hint}</span>}</div>
    );
    if (x.t === "docs") {
      const cur = Array.isArray(v) ? (v as string[]) : [];
      return (
        <fieldset key={x.k} className="field" style={{ gridColumn: "1 / -1", border: 0, padding: 0, margin: 0 }}>
          <legend className="small muted">{x.label}</legend>
          <div className="acts" style={{ flexWrap: "wrap" }}>
            {DOC_OPTS.map(([dk, dl]) => {
              const checked = cur.includes(dk);
              return (
                <label key={dk} className="small" style={{ display: "flex", gap: 6, alignItems: "center", padding: "6px 10px", border: "1px solid var(--color-rule)", borderRadius: 999 }}>
                  <input type="checkbox" checked={checked} onChange={(e) => set(x.k, e.target.checked ? [...cur, dk] : cur.filter((z) => z !== dk))} />
                  {dl}
                </label>
              );
            })}
          </div>
        </fieldset>
      );
    }
    const d = x.exp ? due(v) : null;
    return (
      <div key={x.k} className="field" style={x.wide ? { gridColumn: "1 / -1" } : undefined}>
        <label htmlFor={idf}>{x.label}{x.req && " *"}</label>
        {x.t === "select" || x.t === "driver" || x.t === "dispatcher" ? (
          <select id={idf} value={v} onChange={(e) => set(x.k, e.target.value)}>
            <option value="">—</option>
            {(x.t === "driver" ? drivers.map((r) => [r.id, `${r.first_name} ${r.last_name}`] as Opt)
              : x.t === "dispatcher" ? dispatchers.map((r) => [r.id, `${[r.first_name, r.last_name].filter(Boolean).join(" ") || "Unnamed"} (${r.role})`] as Opt)
              : x.opts!).map(([ov, ol]) => <option key={ov} value={ov}>{ol}</option>)}
          </select>
        ) : x.t === "area" ? (
          <textarea id={idf} rows={3} value={v} onChange={(e) => set(x.k, e.target.value)} />
        ) : (
          <input id={idf} value={v} onChange={(e) => set(x.k, e.target.value)}
            type={x.t === "date" ? "date" : x.t === "email" ? "email" : x.t === "tel" ? "tel" : x.t === "num" || x.t === "pct" ? "number" : "text"}
            step={x.t === "pct" ? "0.01" : undefined} inputMode={x.t === "num" ? "numeric" : undefined} />
        )}
        {d && v && <Flag {...d} />}
        {x.hint && <span className="muted small">{x.hint}</span>}
      </div>
    );
  };

  const w = id && orig ? worst(k, orig) : null;
  return (
    <>
      <div className="head">
        <div>
          <h1>{k.title(id ? { ...orig, ...Object.fromEntries(fields.map((x) => [x.k, fromForm(x, f[x.k])])) } : Object.fromEntries(fields.map((x) => [x.k, fromForm(x, f[x.k])])))}</h1>
          <p className="muted">{id ? (orig?.archived_at ? "Archived. Not offered on new loads." : w?.lvl ? <Flag {...w} /> : `Saved ${k.one}.`) : `New ${k.one}.`}</p>
        </div>
        <div className="acts">
          <a className="btn" href={`#/${k.list}`}>Back</a>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={save}>{busy ? "Saving" : id ? "Save" : `Add ${k.one}`}</button>
        </div>
      </div>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      <div className="detail-grid">
        {k.groups.map(([g, fs]) => (
          <section key={g} className="card" aria-label={g}>
            <h2>{g}</h2>
            <div className="form-grid">{fs.map(input)}</div>
          </section>
        ))}
        {id && loads && (
          <section className="card" aria-label="Loads">
            <h2>Recent loads</h2>
            {!loads.length ? <p className="muted">No loads yet.</p> : (
              <table className="tbl"><tbody>
                {loads.map((l) => (
                  <tr key={l.id}><td><a href={"#/load?id=" + l.id}>{l.load_number}</a></td><td>{l.customers?.name ?? "—"}</td>
                    <td>{STATUS[l.status] ?? l.status}</td>{canMoney && <td className="num">{money((l.linehaul_cents ?? 0) + (l.fuel_surcharge_cents ?? 0))}</td>}</tr>
                ))}
              </tbody></table>
            )}
          </section>
        )}
        {kind === "driver" && id && orig && (
          <section className="card" aria-label="Dispatch control">
            <div className="head" style={{ margin: 0 }}>
              <div>
                <h2>Dispatch block</h2>
                <p className="muted small">Block a company driver or owner-operator from receiving new loads.</p>
              </div>
              {orig.dispatch_blocked ? <StatusPill tone="bad" label="Blocked" /> : <StatusPill tone="ok" label="Active" />}
            </div>
            {orig.dispatch_blocked && (
              <p className="note note-bad" style={{ marginTop: 10 }}>
                Blocked from dispatch{orig.block_reason ? `: ${orig.block_reason}` : "."}
              </p>
            )}
            {canDispatch && (
              <div className="acts" style={{ marginTop: 10 }}>
                <button type="button" className={orig.dispatch_blocked ? "btn btn-primary" : "btn"} disabled={busy} onClick={toggleBlockDriver}>
                  {orig.dispatch_blocked ? "Unblock for dispatch" : "Block driver / O-O"}
                </button>
              </div>
            )}
          </section>
        )}
        {kind === "driver" && id && canMoney && (
          <section className="card" aria-label="Payment terms">
            <h2>Payment terms</h2>
            <p className="muted small">Set how this driver or owner-operator gets paid on settlements.</p>
            <div className="field">
              <label htmlFor="drv-pp">Pay profile</label>
              <select
                id="drv-pp"
                value={orig?.pay_profile_id ?? ""}
                onChange={async (e) => {
                  const val = e.target.value || null;
                  const { error } = await sb.from("drivers").update({ pay_profile_id: val }).eq("id", id);
                  if (error) return setErr(error.message);
                  setOrig((p) => (p ? { ...p, pay_profile_id: val } : p));
                  say("Updated driver payment terms.");
                }}
              >
                <option value="">Default company pay profile</option>
                {payProfiles.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.applies_to})</option>)}
              </select>
            </div>
            <div className="acts" style={{ marginTop: 8 }}>
              <a className="btn" href="#/settlements">Open settlements &amp; pay profiles</a>
            </div>
          </section>
        )}
        {kind === "driver" && id && (
          <section className="card" aria-label="Driver compliance documents">
            <h2>Documents (CDL &amp; Medical)</h2>
            <p className="muted small">Upload scanned CDL, medical card, or lease paperwork directly to this driver’s file.</p>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="drv-dk">Document type</label>
                <select id="drv-dk" value={drvDocKind} onChange={(e) => setDrvDocKind(e.target.value)}>
                  <option value="cdl">CDL</option>
                  <option value="medical_card">Medical card</option>
                  <option value="insurance">Insurance / COI</option>
                  <option value="compliance_doc">Other compliance doc</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="drv-df">Upload file</label>
                <input id="drv-df" type="file" accept="application/pdf,image/*" disabled={busy} onChange={(e) => { uploadDriverDoc(e.target.files); e.target.value = ""; }} />
              </div>
            </div>
            {drvDocs.length > 0 && (
              <ul style={{ listStyle: "none", padding: 0, margin: "10px 0 0", display: "grid", gap: 6 }}>
                {drvDocs.map((d) => (
                  <li key={d.id} className="acts" style={{ justifyContent: "space-between" }}>
                    <span><span className="tag">{String(d.type).replace(/_/g, " ").toUpperCase()}</span> {d.file_name || "Document"}</span>
                    <button type="button" className="link small" onClick={async () => {
                      const r = await sb.storage.from("documents").createSignedUrl(d.storage_path, 300);
                      if (r.data?.signedUrl) window.open(r.data.signedUrl, "_blank", "noopener");
                    }}>Open</button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
        {kind === "truck" && id && (
          <section className="card" aria-label="Assigned driver">
            <h2>Assigned driver</h2>
            <p className="muted small">Who drives this truck now. Dispatch fills in this truck when you pick the driver.</p>
            <div className="field">
              <label htmlFor="trk-drv">Driver</label>
              <select id="trk-drv" value={assigned?.driver_id ?? ""} disabled={busy} onChange={(e) => assignDriver(e.target.value)}>
                <option value="">No driver assigned</option>
                {drivers.map((d) => <option key={d.id} value={d.id}>{d.first_name} {d.last_name}</option>)}
              </select>
            </div>
            {assigned?.starts_on && <p className="muted small">Since {fmtShort(assigned.starts_on)}. Picking a new driver ends the old assignment today.</p>}
          </section>
        )}
        {kind === "truck" && id && (
          <section className="card" aria-label="Maintenance history">
            <div className="card-h">
              <h2>Maintenance history</h2>
              <a className="link" href="#/compliance?tab=maint">All shop orders</a>
            </div>
            {!workOrders.length ? <p className="muted small">No shop work orders logged for this truck yet.</p> : (
              <table className="tbl">
                <thead><tr><th>Order</th><th>Date</th><th>Vendor / Work</th><th>Status</th>{canMoney && <th className="num">Total</th>}</tr></thead>
                <tbody>
                  {workOrders.map((w) => (
                    <tr key={w.id}>
                      <td><strong>{w.number}</strong></td>
                      <td>{w.opened_on ? fmtShort(w.opened_on) : "—"}</td>
                      <td>{w.vendor ? `${w.vendor}: ` : ""}{w.description}</td>
                      <td>{w.status}</td>
                      {canMoney && <td className="num">{money(w.total_cents)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        )}
        {kind === "truck" && id && orig?.owner_driver_id && canMoney && (
          <section className="card" aria-label="Owner pay">
            <h2>Owner pay</h2>
            <p className="muted small">Lease / owner-operator split terms tied to this truck.</p>
            <div className="field">
              <label htmlFor="trk-opp">Owner pay profile</label>
              <select
                id="trk-opp"
                value={orig.owner_pay_profile_id ?? ""}
                onChange={async (e) => {
                  const val = e.target.value || null;
                  const { error } = await sb.from("assets").update({ owner_pay_profile_id: val }).eq("id", id);
                  if (error) return setErr(error.message);
                  setOrig((p) => (p ? { ...p, owner_pay_profile_id: val } : p));
                  say("Updated truck owner pay terms.");
                }}
              >
                <option value="">Use driver’s pay profile</option>
                {payProfiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
          </section>
        )}
        {id && (
          <section className="card" aria-label="Remove">
            <h2>{k.archive ? "Archive" : "Delete"}</h2>
            {k.archive ? (
              <>
                <p className="muted small">Archiving hides it from pickers but keeps every load, invoice and settlement it touched.</p>
                <button type="button" className="btn" disabled={busy} onClick={() => archive(!orig?.archived_at)}>{orig?.archived_at ? "Bring back" : `Archive ${k.one}`}</button>
              </>
            ) : sure ? (
              <div className="note note-warn">Delete for good? Past loads keep their stop address.
                <span className="acts"><button type="button" className="btn" onClick={() => setSure(false)}>Cancel</button><button type="button" className="btn btn-primary" disabled={busy} onClick={remove}>Delete</button></span></div>
            ) : <button type="button" className="btn" onClick={() => setSure(true)}>Delete {k.one}</button>}
          </section>
        )}

        {(kind === "customer" || kind === "carrier") && (
          <section className="card" aria-label="FMCSA Verification">
            <div className="head" style={{ margin: 0 }}>
              <div>
                <h2>FMCSA Authority Check</h2>
                <p className="muted small">
                  {kind === "carrier"
                    ? "Verify partner carrier operating authority, safety rating, and insurance on file."
                    : "Verify broker authority, safety rating, and bond/cargo insurance."}
                </p>
              </div>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={verifyFmcsa}>Verify MC / DOT</button>
            </div>
            {fmcsa ? (
              <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
                <div className="acts">
                  <span className={`pill ${fmcsa.status === "authorized" ? "ok" : fmcsa.status === "out_of_service" ? "bad" : "warn"}`}>
                    {fmcsa.status === "authorized" ? "✓ Authorized" : fmcsa.status}
                  </span>
                  {fmcsa.legal_name && <b>{fmcsa.legal_name}</b>}
                  {fmcsa.safety_rating && <span className="tag">Safety: {fmcsa.safety_rating}</span>}
                </div>
                <div className="small muted">
                  {[
                    fmcsa.dot_number && `DOT ${fmcsa.dot_number}`,
                    fmcsa.mc_number && `MC ${fmcsa.mc_number}`,
                    fmcsa.bipd_insurance_on_file && `BIPD: ${bipdText(fmcsa.bipd_insurance_on_file)}`,
                    fmcsa.bond_insurance_on_file && `Bond: ${fmcsa.bond_insurance_on_file}`,
                    fmcsa.total_power_units != null && `${fmcsa.total_power_units} units`,
                  ].filter(Boolean).join(" · ")}
                </div>
                {fmcsa.legal_name && (
                  <div className="acts">
                    <button type="button" className="btn" onClick={() => {
                      set("name", f.name || fmcsa.legal_name || "");
                      if (fmcsa.dot_number && !f.dot_number) set("dot_number", String(fmcsa.dot_number));
                      if (fmcsa.phone && !f.phone) set("phone", String(fmcsa.phone));
                      if (fmcsa.address && (!f.address?.city)) set("address", { ...(f.address ?? {}), ...fmcsa.address });
                      say("Applied FMCSA details to form. Click Save to keep.");
                    }}>Apply FMCSA name & address</button>
                  </div>
                )}
              </div>
            ) : <p className="muted small" style={{ marginTop: 8 }}>Enter MC or DOT number above, then verify authority.</p>}
          </section>
        )}

        {kind === "customer" && id && (
          <section className="card" aria-label="Contacts">
            <h2>Customer contacts</h2>
            <p className="muted small">Broker reps and AP contacts routed to invoices & check calls.</p>
            {contacts.length > 0 && (
              <table className="tbl">
                <thead><tr><th>Name</th><th>Email</th><th>Receives</th><th /></tr></thead>
                <tbody>
                  {contacts.map((c) => (
                    <tr key={c.id}>
                      <td><b>{c.name}</b>{c.role && <div className="muted small">{c.role}</div>}</td>
                      <td>{c.email ?? "—"}{c.phone && <div className="muted small">{c.phone}</div>}</td>
                      <td className="small">{[c.receive_invoices && "Invoices", c.receive_check_calls && "Check calls"].filter(Boolean).join(", ") || "—"}</td>
                      <td><button type="button" className="link small" onClick={() => dropContact(c.id)}>Remove</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <div className="form-grid" style={{ marginTop: 8 }}>
              <div className="field"><label>Name</label><input value={nc.name} onChange={(e) => setNc({ ...nc, name: e.target.value })} placeholder="Amanda Hayes" /></div>
              <div className="field"><label>Role</label><input value={nc.role} onChange={(e) => setNc({ ...nc, role: e.target.value })} placeholder="Carrier Sales / AP" /></div>
              <div className="field"><label>Email</label><input type="email" value={nc.email} onChange={(e) => setNc({ ...nc, email: e.target.value })} /></div>
              <div className="field"><label>Phone</label><input type="tel" value={nc.phone} onChange={(e) => setNc({ ...nc, phone: e.target.value })} /></div>
              <label className="small" style={{ display: "flex", gap: 6, alignItems: "center" }}><input type="checkbox" checked={nc.receive_invoices} onChange={(e) => setNc({ ...nc, receive_invoices: e.target.checked })} /> Invoices</label>
              <label className="small" style={{ display: "flex", gap: 6, alignItems: "center" }}><input type="checkbox" checked={nc.receive_check_calls} onChange={(e) => setNc({ ...nc, receive_check_calls: e.target.checked })} /> Check calls</label>
              <button type="button" className="btn" disabled={busy} onClick={addContact}>Add contact</button>
            </div>
          </section>
        )}

        {kind === "customer" && id && (
          <section className="card" aria-label="Self-service portal">
            <div className="head" style={{ margin: 0 }}>
              <div>
                <h2>Self-service customer portal</h2>
                <p className="muted small">Let this broker view open invoices, download PDF packets, and check load status without logging in.</p>
              </div>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={makePortalLink}>Create 30-day link</button>
            </div>
            {orig?.reminders_opt_out_at && (
              <p className="note note-warn" style={{ marginTop: 10 }}>
                ! This customer opted out of automated payment reminders on {String(orig.reminders_opt_out_at).slice(0, 10)}.
                {" "}
                <button type="button" className="link small" onClick={async () => {
                  const { error } = await sb.from("customers").update({ reminders_opt_out_at: null }).eq("id", id);
                  if (!error) { setOrig({ ...orig, reminders_opt_out_at: null }); say("Reminders re-enabled."); }
                }}>Re-enable</button>
              </p>
            )}
            {newPortalUrl && (
              <div className="note" style={{ marginTop: 10, display: "grid", gap: 8 }}>
                <b>Portal link ready (copy and save now — token is shown once):</b>
                <input readOnly value={newPortalUrl} onFocus={(e) => e.target.select()} />
                <div className="acts">
                  <button type="button" className="btn btn-primary" onClick={() => { navigator.clipboard?.writeText(newPortalUrl); say("Portal link copied."); }}>Copy link</button>
                  <a className="btn" href={newPortalUrl} target="_blank" rel="noopener">Open portal</a>
                </div>
              </div>
            )}
            {portals.length > 0 && (
              <ul style={{ listStyle: "none", padding: 0, margin: "10px 0 0", display: "grid", gap: 6 }}>
                {portals.map((p) => (
                  <li key={p.id} className="acts" style={{ justifyContent: "space-between" }}>
                    <span className="small">Active portal link · expires {String(p.expires_at).slice(0, 10)}</span>
                    <button type="button" className="link small" onClick={() => revokePortal(p.id)}>Revoke</button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
    </>
  );
}
