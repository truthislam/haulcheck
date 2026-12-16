import { useCallback, useEffect, useState } from "react";
import { openCompany } from "../lib/company";
import { isDemo, sb } from "../supabase";
import { bipdText, fmtDate, fmtDateTime, label, money, sha256Hex } from "../lib/format";
import { STATES } from "../lib/csv";
import { PERM_GROUPS, ROLE_DESCRIPTIONS, type PermKey } from "../lib/permissions";
import AddressInput, { type PlaceSuggestion } from "../components/AddressInput";
import { StatusPill } from "../components/Icons";

type Addr = { line1?: string; line2?: string; city?: string; state?: string; zip?: string; country?: string };
type FmcsaInfo = {
  verified?: boolean;
  status?: string;
  mc_number?: string;
  dot_number?: string;
  legal_name?: string;
  safety_rating?: string;
  bipd_insurance_on_file?: string;
  checked_at?: string;
  source?: string;
};
type Org = {
  name: string; legal_name: string | null; mc_number: string | null; dot_number: string | null; ein?: string | null;
  phone: string | null; email: string | null; address: Addr | null; timezone: string;
  void_check_document_id: string | null; fmcsa_data: FmcsaInfo | null;
  settings: {
    branding?: {
      invoice_footer?: string; remit_to?: string;
      primary_color?: string; accent_color?: string; tracking_color?: string;
      tracking_tagline?: string; logo_data_url?: string;
    };
    factoring?: { default_company_id?: string | null; fee_pct?: number | null };
    voice?: { enabled?: boolean };
    arrival?: { mode?: string };
    integrations?: { qbo_mapping?: { revenue_acct?: string; fuel_acct?: string; repair_acct?: string; factoring_acct?: string } };
  } | null;
};
type Num = { name: string; prefix: string; next_value: number };

const TABS = [
  ["company", "Company"],
  ["numbering", "Numbering"],
  ["charges", "Charge types"],
  ["branding", "Branding & Logo"],
  ["roles", "Users & Roles"],
  ["factoring", "Factoring"],
  ["integrations", "Integrations"],
  ["inbound", "Inbound email"],
  ["billing", "Plan & billing"],
] as const;
const ZONES = ["America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu"];

type Props = { org: string; tab: string | null; canPlanBilling?: boolean; isOwner?: boolean; say: (m: string) => void; onSaved: () => void };

export default function Settings({ org, tab, canPlanBilling = true, isOwner = true, say, onSaved }: Props) {
  const visibleTabs = TABS.filter(([k]) => k !== "billing" || canPlanBilling);
  const t = visibleTabs.some(([k]) => k === tab) ? tab! : "company";
  const [o, setO] = useState<Org | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data, error } = await sb.from("organizations")
      .select("name, legal_name, mc_number, dot_number, ein, phone, email, address, timezone, void_check_document_id, fmcsa_data, settings")
      .eq("id", org).single();
    if (error) { setErr(error.message); return; }
    setO(data as Org);
  }, [org]);
  useEffect(() => { load(); }, [load]);

  async function save(p: Record<string, unknown>, msg: string) {
    setErr(null);
    const { error } = await sb.rpc("save_org_settings", { p_org: org, p });
    if (error) { setErr(error.message); return false; }
    say(msg);
    await load();
    onSaved();
    return true;
  }

  return (
    <>
      <div className="head">
        <div><h1>Settings</h1><p className="muted">Company profile, branding, team roles &amp; permissions, document numbers, integrations, and plan.</p></div>
      </div>
      <nav className="acts" aria-label="Settings sections">
        {visibleTabs.map(([k, n]) => <a key={k} className="chip" href={"#/settings?tab=" + k} aria-current={t === k ? "true" : undefined}>{n}</a>)}
      </nav>
      {err && <p className="note note-bad" role="alert">{err}</p>}
      {o === null && !["integrations", "inbound", "billing", "roles"].includes(t) ? <p className="skel">Loading</p>
        : t === "company" ? <><Company org={org} o={o!} save={save} reload={load} say={say} setErr={setErr} /><VoiceSetting o={o!} save={save} /><ArrivalSetting o={o!} save={save} /><Companies org={org} say={say} setErr={setErr} /></>
        : t === "numbering" ? <Numbering org={org} save={save} setErr={setErr} />
        : t === "charges" ? <ChargeTypes org={org} say={say} setErr={setErr} />
        : t === "branding" ? <Branding o={o!} save={save} setErr={setErr} />
        : t === "roles" ? <UsersAndRoles org={org} isOwner={isOwner} say={say} setErr={setErr} />
        : t === "factoring" ? <Factoring org={org} o={o!} save={save} reload={load} say={say} setErr={setErr} />
        : t === "integrations" ? <Integrations org={org} o={o} save={save} say={say} setErr={setErr} />
        : t === "inbound" ? <InboundEmail org={org} say={say} setErr={setErr} />
        : <Billing org={org} say={say} setErr={setErr} />}
    </>
  );
}

type Save = (p: Record<string, unknown>, msg: string) => Promise<boolean>;

function Company({ org, o, save, reload, say, setErr }: { org: string; o: Org; save: Save; reload: () => Promise<void>; say: (m: string) => void; setErr: (e: string | null) => void }) {
  const a = o.address ?? {};
  const [f, setF] = useState({
    name: o.name, legal_name: o.legal_name ?? "", mc_number: o.mc_number ?? "", dot_number: o.dot_number ?? "", ein: o.ein ?? "",
    phone: o.phone ?? "", email: o.email ?? "", timezone: o.timezone,
    line1: a.line1 ?? "", line2: a.line2 ?? "", city: a.city ?? "", state: a.state ?? "", zip: a.zip ?? "",
  });
  const [busy, setBusy] = useState(false);
  const [fmcsaBusy, setFmcsaBusy] = useState(false);
  const [fmcsa, setFmcsa] = useState<FmcsaInfo | null>(o.fmcsa_data ?? null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const zones = ZONES.includes(f.timezone) ? ZONES : [f.timezone, ...ZONES];

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    const hasAddr = [f.line1, f.city, f.state, f.zip].some((x) => x.trim());
    await save({ profile: {
      name: f.name, legal_name: f.legal_name, mc_number: f.mc_number, dot_number: f.dot_number, ein: f.ein,
      phone: f.phone, email: f.email, timezone: f.timezone,
      address: hasAddr ? { line1: f.line1.trim(), line2: f.line2.trim(), city: f.city.trim(), state: f.state, zip: f.zip.trim(), country: "US" } : null,
    } }, "Company saved");
    setBusy(false);
  }

  async function verifyFmcsa() {
    const mc = f.mc_number.trim();
    const dot = f.dot_number.trim();
    if (!mc && !dot) return setErr("Enter your MC number or DOT number first to look up FMCSA authority.");
    setFmcsaBusy(true); setErr(null);
    const { data, error } = await sb.functions.invoke("fmcsa-lookup", {
      body: { mc_number: mc || undefined, dot_number: dot || undefined, org_id: org },
    });
    setFmcsaBusy(false);
    if (error) return setErr("FMCSA lookup failed: " + error.message);
    if (data) {
      setFmcsa(data as FmcsaInfo);
      say("FMCSA carrier authority refreshed.");
      await reload();
    }
  }

  return (
    <form className="card form-grid" onSubmit={submit}>
      <label className="field"><span>Company name</span><input required value={f.name} onChange={set("name")} /></label>
      <label className="field"><span>Legal name</span><input value={f.legal_name} onChange={set("legal_name")} placeholder="As on your MC authority" /></label>
      <label className="field"><span>MC number</span><input value={f.mc_number} onChange={set("mc_number")} inputMode="numeric" /></label>
      <label className="field"><span>DOT number</span><input value={f.dot_number} onChange={set("dot_number")} inputMode="numeric" /></label>
      <label className="field"><span>EIN (federal tax ID)</span><input value={f.ein} onChange={set("ein")} placeholder="12-3456789" inputMode="numeric" /></label>
      <label className="field"><span>Phone</span><input type="tel" value={f.phone} onChange={set("phone")} /></label>
      <label className="field"><span>Billing email</span><input type="email" value={f.email} onChange={set("email")} /></label>
      <div className="field" style={{ gridColumn: "1 / -1" }}>
        <span>Street address (autocomplete)</span>
        <AddressInput
          org={org}
          value={f.line1}
          placeholder="Search street or city…"
          onTextChange={(v) => setF((p) => ({ ...p, line1: v }))}
          onSelect={(s: PlaceSuggestion) => setF((p) => ({
            ...p,
            line1: s.address.line1 || p.line1,
            city: s.address.city || p.city,
            state: s.address.state || p.state,
            zip: s.address.zip || p.zip,
          }))}
        />
      </div>
      <label className="field"><span>Suite or unit</span><input value={f.line2} onChange={set("line2")} /></label>
      <label className="field"><span>City</span><input value={f.city} onChange={set("city")} /></label>
      <label className="field"><span>State</span>
        <select value={f.state} onChange={set("state")}><option value="">—</option>{[...STATES].sort().map((s) => <option key={s}>{s}</option>)}</select>
      </label>
      <label className="field"><span>ZIP</span><input value={f.zip} onChange={set("zip")} inputMode="numeric" /></label>
      <label className="field"><span>Time zone</span>
        <select value={f.timezone} onChange={set("timezone")}>{zones.map((z) => <option key={z} value={z}>{z.replace("_", " ")}</option>)}</select>
        <small className="muted">Used for appointment times and the start of your week.</small>
      </label>
      {fmcsa && (
        <div className="note" style={{ gridColumn: "1 / -1", display: "grid", gap: 6 }}>
          <div className="acts" style={{ justifyContent: "space-between" }}>
            <strong>{fmcsa.verified ? "✓ FMCSA Authority Active" : "⚠ FMCSA Authority Not Authorized"}</strong>
            {fmcsa.checked_at && <span className="small muted">Checked {fmtDateTime(fmcsa.checked_at)}</span>}
          </div>
          <div className="small">
            {fmcsa.legal_name && <><strong>Legal name:</strong> {fmcsa.legal_name} · </>}
            {fmcsa.dot_number && <><strong>DOT:</strong> {fmcsa.dot_number} · </>}
            {fmcsa.mc_number && <><strong>MC:</strong> {fmcsa.mc_number} · </>}
            {fmcsa.safety_rating && <><strong>Safety:</strong> {fmcsa.safety_rating} · </>}
            {fmcsa.bipd_insurance_on_file && <><strong>BIPD on file:</strong> {bipdText(fmcsa.bipd_insurance_on_file)}</>}
          </div>
          {fmcsa.legal_name && fmcsa.legal_name !== f.legal_name && (
            <div>
              <button type="button" className="btn" onClick={() => setF({ ...f, legal_name: fmcsa.legal_name ?? f.legal_name })}>
                Apply legal name "{fmcsa.legal_name}"
              </button>
            </div>
          )}
        </div>
      )}
      <div className="acts" style={{ gridColumn: "1 / -1" }}>
        <button className="btn btn-primary" disabled={busy}>{busy ? "Saving" : "Save company"}</button>
        <button type="button" className="btn" disabled={fmcsaBusy} onClick={verifyFmcsa}>{fmcsaBusy ? "Checking FMCSA…" : "Verify MC / DOT via FMCSA"}</button>
      </div>
    </form>
  );
}

// One switch for the whole company: hides the mic for managers and drivers.
function VoiceSetting({ o, save }: { o: Org; save: Save }) {
  const on = o.settings?.voice?.enabled !== false;
  const [busy, setBusy] = useState(false);
  async function toggle() {
    setBusy(true);
    await save({ voice: { enabled: !on } }, on ? "Voice control turned off" : "Voice control turned on");
    setBusy(false);
  }
  return (
    <section className="card" style={{ display: "grid", gap: 8 }}>
      <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Voice control</h2>
      <p className="muted small" style={{ margin: 0 }}>
        The mic button for you and your drivers (&ldquo;arrived&rdquo;, &ldquo;where&rsquo;s truck 12&rdquo;). Haulcheck answers out loud with the phone or computer voice.
      </p>
      <label className="acts" style={{ alignItems: "center", gap: 8, cursor: "pointer" }}>
        <input type="checkbox" checked={on} disabled={busy} onChange={toggle} />
        <span>{on ? "On for everyone in the company" : "Off: mic buttons are hidden"}</span>
      </label>
    </section>
  );
}

const ARRIVAL_OPTS: { v: "tap" | "ask" | "auto"; t: string; d: string }[] = [
  { v: "tap", t: "Driver taps", d: "Drivers tap “I’m here” at each stop. No GPS prompts." },
  { v: "ask", t: "GPS asks", d: "When the truck reaches a stop, the app asks the driver “Arrived?”. One tap to confirm." },
  { v: "auto", t: "GPS checks in", d: "The app checks the driver in and out by itself when the truck enters or leaves a stop." },
];

function ArrivalSetting({ o, save }: { o: Org; save: Save }) {
  const m = o.settings?.arrival?.mode;
  const cur = m === "tap" || m === "auto" ? m : "ask";
  const [busy, setBusy] = useState(false);
  async function pick(v: "tap" | "ask" | "auto") {
    if (v === cur) return;
    setBusy(true);
    await save({ arrival: { mode: v } }, `Arrival at stops: ${ARRIVAL_OPTS.find((x) => x.v === v)!.t}`);
    setBusy(false);
  }
  return (
    <section className="card" style={{ display: "grid", gap: 8 }}>
      <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Arrival at stops</h2>
      <p className="muted small" style={{ margin: 0 }}>How drivers check in and out at pickups and deliveries.</p>
      {ARRIVAL_OPTS.map((x) => (
        <label key={x.v} style={{ display: "flex", flexDirection: "row", alignItems: "flex-start", gap: 10, cursor: "pointer", fontWeight: 400, fontSize: "inherit", color: "inherit", margin: 0 }}>
          <input type="radio" name="arrival-mode" checked={cur === x.v} disabled={busy} onChange={() => pick(x.v)} style={{ width: "auto", marginTop: 3 }} />
          <span><b>{x.t}</b>{x.v === "ask" ? " (default)" : ""}<br /><span className="muted small">{x.d}</span></span>
        </label>
      ))}
    </section>
  );
}

type CT = { id: string; code: string; name: string; driver_treatment: "passthrough" | "fixed" | "none"; driver_rate_cents: number | null; commissionable: boolean; gl_code: string | null; sort_order: number };

// Charge types with GL codes. Accessorials like detention and lumper: how they bill,
// how the driver gets paid for them, and which account they post to in your books.
function ChargeTypes({ org, say, setErr }: { org: string; say: (m: string) => void; setErr: (e: string | null) => void }) {
  const [rows, setRows] = useState<CT[] | null>(null);
  const [f, setF] = useState({ code: "", name: "", gl_code: "" });
  const load = useCallback(async () => {
    const { data, error } = await sb.from("charge_types").select("id, code, name, driver_treatment, driver_rate_cents, commissionable, gl_code, sort_order")
      .eq("org_id", org).order("sort_order").order("name");
    if (error) { setErr(error.message); return; }
    setRows((data as CT[]) ?? []);
  }, [org, setErr]);
  useEffect(() => { load(); }, [load]);

  async function patch(id: string, ch: Partial<CT>) {
    setErr(null);
    setRows((rs) => rs?.map((r) => (r.id === id ? { ...r, ...ch } : r)) ?? rs);
    const { error } = await sb.from("charge_types").update(ch).eq("id", id);
    if (error) { setErr(error.message); load(); }
  }
  async function add(e: React.FormEvent) {
    e.preventDefault(); setErr(null);
    const code = f.code.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");
    const { error } = await sb.from("charge_types").insert({ org_id: org, code, name: f.name.trim(), gl_code: f.gl_code.trim() || null });
    if (error) { setErr(/duplicate|unique/i.test(error.message) ? `There is already a charge type with code ${code}.` : error.message); return; }
    say(`${f.name.trim()} added.`); setF({ code: "", name: "", gl_code: "" }); load();
  }
  async function remove(c: CT) {
    setErr(null);
    const { error } = await sb.from("charge_types").delete().eq("id", c.id);
    if (error) { setErr(/foreign|restrict|violates/i.test(error.message) ? `${c.name} is used on loads, so it can't be deleted.` : error.message); return; }
    say(`${c.name} deleted.`); load();
  }

  if (!rows) return <p className="skel">Loading</p>;
  return (
    <section className="card" style={{ display: "grid", gap: 10 }}>
      <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Charge types</h2>
      <p className="muted small" style={{ margin: 0 }}>Extra charges you add to loads, like detention, layover and lumper. Set how the driver is paid for each one, and the GL code (account number) it posts to in your books or QuickBooks.</p>
      <table className="table">
        <thead><tr><th>Code</th><th>Name</th><th>GL code</th><th>Driver gets</th><th>Counts for commission</th><th></th></tr></thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.id}>
              <td><code>{c.code}</code></td>
              <td><input aria-label={`${c.code} name`} defaultValue={c.name} onBlur={(e) => e.target.value.trim() && e.target.value !== c.name && patch(c.id, { name: e.target.value.trim() })} /></td>
              <td><input aria-label={`${c.code} GL code`} defaultValue={c.gl_code ?? ""} placeholder="e.g. 4010" style={{ width: 90 }}
                onBlur={(e) => e.target.value.trim() !== (c.gl_code ?? "") && patch(c.id, { gl_code: e.target.value.trim() || null })} /></td>
              <td style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <select aria-label={`${c.code} driver pay`} value={c.driver_treatment}
                  onChange={(e) => patch(c.id, { driver_treatment: e.target.value as CT["driver_treatment"], driver_rate_cents: e.target.value === "fixed" ? c.driver_rate_cents ?? 0 : null })}>
                  <option value="passthrough">The full charge</option>
                  <option value="fixed">A fixed amount</option>
                  <option value="none">Nothing</option>
                </select>
                {c.driver_treatment === "fixed" && (
                  <input aria-label={`${c.code} driver amount`} type="number" min="0" step="0.01" style={{ width: 90 }}
                    defaultValue={((c.driver_rate_cents ?? 0) / 100).toFixed(2)}
                    onBlur={(e) => patch(c.id, { driver_rate_cents: Math.round(Number(e.target.value || 0) * 100) })} />
                )}
              </td>
              <td><input type="checkbox" aria-label={`${c.code} counts for commission`} checked={c.commissionable} onChange={(e) => patch(c.id, { commissionable: e.target.checked })} /></td>
              <td><button type="button" className="btn" onClick={() => remove(c)}>Delete</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <form className="form-grid" onSubmit={add}>
        <label className="field"><span>Code</span><input required value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} placeholder="SCALE" /></label>
        <label className="field"><span>Name</span><input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Scale ticket" /></label>
        <label className="field"><span>GL code</span><input value={f.gl_code} onChange={(e) => setF({ ...f, gl_code: e.target.value })} placeholder="4010" /></label>
        <div style={{ gridColumn: "1 / -1" }}><button className="btn btn-primary">Add charge type</button></div>
      </form>
    </section>
  );
}

type Co = { org_id: string; role: string; organizations: { name: string; mc_number: string | null; dot_number: string | null; ein: string | null } | null };

// Several companies under one login. Each company keeps its own MC/DOT/EIN and data.
function Companies({ org, say, setErr }: { org: string; say: (m: string) => void; setErr: (e: string | null) => void }) {
  const [rows, setRows] = useState<Co[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState({ name: "", legal_name: "", mc: "", dot: "", ein: "" });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });

  useEffect(() => {
    (async () => {
      const { data: u } = await sb.auth.getUser();
      if (!u.user) return;
      const { data, error } = await sb.from("members").select("org_id, role, organizations(name, mc_number, dot_number, ein)")
        .eq("user_id", u.user.id).is("archived_at", null);
      if (error) { setErr(error.message); return; }
      setRows((data as unknown as Co[]) ?? []);
    })();
  }, [org, setErr]);

  const open = openCompany;

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setErr(null);
    const { data, error } = await sb.rpc("add_company", {
      p_name: f.name, p_legal_name: f.legal_name || null, p_mc: f.mc || null, p_dot: f.dot || null, p_ein: f.ein || null,
    });
    setBusy(false);
    if (error) { setErr(error.message); return; }
    say(`${f.name.trim()} added. Switching to it.`);
    open(data as string);
  }

  if (!rows) return null;
  return (
    <section className="card" style={{ display: "grid", gap: 10 }}>
      <h2 style={{ margin: 0, fontSize: "1.05rem" }}>Your companies</h2>
      <p className="muted small" style={{ margin: 0 }}>Run more than one company with one login. Each keeps its own MC, DOT, EIN, loads and books. Switch from the menu at the bottom of the sidebar.</p>
      <table className="table">
        <thead><tr><th>Company</th><th>MC</th><th>DOT</th><th>EIN</th><th>Your role</th><th></th></tr></thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.org_id}>
              <td><b>{c.organizations?.name ?? "Company"}</b></td>
              <td>{c.organizations?.mc_number ?? "—"}</td>
              <td>{c.organizations?.dot_number ?? "—"}</td>
              <td>{c.organizations?.ein ?? "—"}</td>
              <td style={{ textTransform: "capitalize" }}>{c.role}</td>
              <td>{c.org_id === org ? <span className="muted small">Open now</span> : <button type="button" className="btn" onClick={() => open(c.org_id)}>Switch</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!adding ? (
        <div><button type="button" className="btn" onClick={() => setAdding(true)}>Add a company</button></div>
      ) : (
        <form className="form-grid" onSubmit={add}>
          <label className="field"><span>Company name</span><input required value={f.name} onChange={set("name")} /></label>
          <label className="field"><span>Legal name</span><input value={f.legal_name} onChange={set("legal_name")} placeholder="As on the MC authority" /></label>
          <label className="field"><span>MC number</span><input value={f.mc} onChange={set("mc")} inputMode="numeric" /></label>
          <label className="field"><span>DOT number</span><input value={f.dot} onChange={set("dot")} inputMode="numeric" /></label>
          <label className="field"><span>EIN</span><input value={f.ein} onChange={set("ein")} placeholder="12-3456789" inputMode="numeric" /></label>
          <div style={{ gridColumn: "1 / -1", display: "flex", gap: 8 }}>
            <button className="btn btn-primary" disabled={busy}>{busy ? "Adding…" : "Add company"}</button>
            <button type="button" className="btn" onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </form>
      )}
    </section>
  );
}

const NUM_HELP: Record<string, string> = {
  load: "New loads", invoice: "Invoices you send", settlement: "Driver pay statements", work_order: "Shop work orders",
};

function Numbering({ org, save, setErr }: { org: string; save: Save; setErr: (e: string | null) => void }) {
  const [rows, setRows] = useState<Num[] | null>(null);
  const [edit, setEdit] = useState<Record<string, { prefix: string; next: string }>>({});
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const { data, error } = await sb.rpc("org_numbering", { p_org: org });
    if (error) { setErr(error.message); return; }
    const r = (data ?? []) as Num[];
    setRows(r);
    setEdit(Object.fromEntries(r.map((x) => [x.name, { prefix: x.prefix, next: String(x.next_value) }])));
  }, [org, setErr]);
  useEffect(() => { load(); }, [load]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!rows) return;
    const numbering: Record<string, { prefix?: string; next?: number }> = {};
    for (const r of rows) {
      const v = edit[r.name];
      const n = Number(v.next);
      if (!Number.isInteger(n) || n < 1) { setErr(label(r.name) + ": next number must be a whole number"); return; }
      const ch: { prefix?: string; next?: number } = {};
      if (v.prefix !== r.prefix) ch.prefix = v.prefix.trim();
      if (n !== Number(r.next_value)) ch.next = n;
      if (Object.keys(ch).length) numbering[r.name] = ch;
    }
    if (!Object.keys(numbering).length) return;
    setBusy(true);
    if (await save({ numbering }, "Numbering saved")) await load();
    setBusy(false);
  }

  if (!rows) return <p className="skel">Loading</p>;
  return (
    <form className="card" onSubmit={submit}>
      <p className="muted">Numbers only go up, so you never print the same number twice.</p>
      <div className="scroll">
        <table className="tbl stack">
          <thead><tr><th>Document</th><th>Prefix</th><th>Next number</th><th>Looks like</th></tr></thead>
          <tbody>
            {rows.map((r) => {
              const v = edit[r.name];
              return (
                <tr key={r.name}>
                  <td data-l="Document"><strong>{label(r.name)}</strong><div className="muted small">{NUM_HELP[r.name]}</div></td>
                  <td data-l="Prefix"><input value={v.prefix} maxLength={10} aria-label={label(r.name) + " prefix"}
                    onChange={(e) => setEdit({ ...edit, [r.name]: { ...v, prefix: e.target.value } })} /></td>
                  <td data-l="Next number"><input value={v.next} inputMode="numeric" aria-label={label(r.name) + " next number"}
                    onChange={(e) => setEdit({ ...edit, [r.name]: { ...v, next: e.target.value } })} /></td>
                  <td data-l="Looks like" className="num">{v.prefix}{v.next}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <button className="btn btn-primary" disabled={busy}>{busy ? "Saving" : "Save numbering"}</button>
    </form>
  );
}

function Branding({ o, save, setErr }: { o: Org; save: Save; setErr: (e: string | null) => void }) {
  const b = o.settings?.branding ?? {};
  const [remit, setRemit] = useState(b.remit_to ?? "");
  const [footer, setFooter] = useState(b.invoice_footer ?? "");
  const [primaryColor, setPrimaryColor] = useState(b.primary_color ?? "#0A2342");
  const [accentColor, setAccentColor] = useState(b.accent_color ?? "#FFC857");
  const [trackingColor, setTrackingColor] = useState(b.tracking_color ?? b.primary_color ?? "#0A2342");
  const [trackingTagline, setTrackingTagline] = useState(b.tracking_tagline ?? "");
  const [logoUrl, setLogoUrl] = useState(b.logo_data_url ?? "");
  const [busy, setBusy] = useState(false);

  async function pickLogo(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 180000) {
      setErr("Choose a logo image under 180 KB (PNG, JPG, WebP, or SVG).");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") setLogoUrl(reader.result);
    };
    reader.readAsDataURL(file);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    await save({
      branding: {
        remit_to: remit,
        invoice_footer: footer,
        primary_color: primaryColor,
        accent_color: accentColor,
        tracking_color: trackingColor,
        tracking_tagline: trackingTagline,
        logo_data_url: logoUrl || null,
      },
    }, "Branding & logo saved");
    setBusy(false);
  }
  const addrLines = [
    o.address?.line1,
    o.address?.line2,
    [o.address?.city, o.address?.state, o.address?.zip].filter(Boolean).join(", "),
  ].filter(Boolean).join("\n");
  return (
    <div style={{ display: "grid", gap: "var(--space-md)" }}>
      <form className="card form-grid" onSubmit={submit}>
        <div className="field" style={{ gridColumn: "1 / -1" }}>
          <span>Company logo (shown on invoices, settlements &amp; broker tracking links)</span>
          <div className="acts" style={{ flexWrap: "wrap", alignItems: "center" }}>
            {logoUrl && <img src={logoUrl} alt="Company logo preview" style={{ height: 42, maxWidth: 180, objectFit: "contain", border: "1px solid var(--color-rule)", borderRadius: 6, padding: 4, background: "#fff" }} />}
            <label className="btn" style={{ cursor: "pointer" }}>
              Upload logo
              <input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" hidden onChange={pickLogo} />
            </label>
            {logoUrl && <button type="button" className="link small" onClick={() => setLogoUrl("")}>Remove logo</button>}
          </div>
        </div>
        <label className="field"><span>Invoice &amp; header color</span>
          <input type="color" value={primaryColor} onChange={(e) => setPrimaryColor(e.target.value)} style={{ height: 42, padding: 4 }} />
        </label>
        <label className="field"><span>Highlight / button color</span>
          <input type="color" value={accentColor} onChange={(e) => setAccentColor(e.target.value)} style={{ height: 42, padding: 4 }} />
        </label>
        <label className="field"><span>Broker tracking page color</span>
          <input type="color" value={trackingColor} onChange={(e) => setTrackingColor(e.target.value)} style={{ height: 42, padding: 4 }} />
        </label>
        <label className="field"><span>Tracking page tagline</span>
          <input maxLength={160} value={trackingTagline} onChange={(e) => setTrackingTagline(e.target.value)} placeholder="24/7 GPS Freight Visibility by Miller Freight" />
        </label>
        <label className="field"><span>Remit to</span>
          <textarea rows={3} value={remit} onChange={(e) => setRemit(e.target.value)} placeholder="Where brokers send payment, if not your company address" />
          <small className="muted">When a load is factored, the factoring company's remit address prints instead.</small>
        </label>
        <label className="field"><span>Invoice footer</span>
          <textarea rows={3} value={footer} onChange={(e) => setFooter(e.target.value)} placeholder="Thank you for your business. Payment terms…" />
        </label>
        <div style={{ gridColumn: "1 / -1" }}><button className="btn btn-primary" disabled={busy}>{busy ? "Saving" : "Save branding & logo"}</button></div>
      </form>
      <div className="detail-grid">
        <section className="card" aria-label="Live invoice preview">
          <div className="acts" style={{ justifyContent: "space-between", marginBlockEnd: "var(--space-xs)" }}>
            <strong>Live invoice preview</strong>
            <span className="small muted">Updates live</span>
          </div>
          <div style={{ border: "1px solid var(--color-rule)", borderRadius: 10, padding: "var(--space-md)", background: "#fff", display: "grid", gap: "var(--space-sm)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 12, borderBottom: `3px solid ${primaryColor}`, paddingBottom: 10 }}>
              <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                {logoUrl && <img src={logoUrl} alt="Logo" style={{ height: 34, maxWidth: 120, objectFit: "contain" }} />}
                <div>
                  <strong style={{ fontSize: "1.05rem", color: primaryColor }}>{o.legal_name || o.name}</strong>
                  <div className="small muted" style={{ whiteSpace: "pre-line" }}>{addrLines || "Add company address under Company tab"}</div>
                </div>
              </div>
              <div style={{ textAlign: "end" }}>
                <strong style={{ color: primaryColor }}>INVOICE INV-1042</strong>
                <div className="small muted">Terms: Net 30</div>
              </div>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              <div><div className="small muted">REMIT PAYMENT TO</div><div style={{ whiteSpace: "pre-line", fontSize: "0.85rem" }}>{remit.trim() || addrLines || o.name}</div></div>
              <div><div className="small muted">BILL TO</div><div style={{ fontSize: "0.85rem" }}>Sample Broker LLC<br />MC-123456 · Net 30</div></div>
            </div>
            <div style={{ borderTop: "1px solid var(--color-rule)", paddingTop: 8, fontSize: "0.85rem", color: "#475569", whiteSpace: "pre-line" }}>
              {footer.trim() || "Thank you for your business. Please include invoice number on remittance."}
            </div>
          </div>
        </section>
        <section className="card" aria-label="Branded broker tracking preview">
          <div className="acts" style={{ justifyContent: "space-between", marginBlockEnd: "var(--space-xs)" }}>
            <strong>Live broker tracking link preview</strong>
            <span className="small muted">Your brand, not ours</span>
          </div>
          <div style={{ border: "1px solid var(--color-rule)", borderRadius: 10, overflow: "hidden", background: "#fff" }}>
            <div style={{ padding: "12px 16px", background: trackingColor, color: "#fff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                {logoUrl && <img src={logoUrl} alt="Logo" style={{ height: 26, maxWidth: 100, objectFit: "contain", background: "#fff", borderRadius: 4, padding: 2 }} />}
                <strong>{o.name}</strong>
              </div>
              <span className="small" style={{ opacity: 0.9 }}>{o.mc_number || "Tracking Portal"}</span>
            </div>
            <div style={{ padding: 14, display: "grid", gap: 6 }}>
              {trackingTagline && <div className="small" style={{ color: trackingColor, fontWeight: 600 }}>{trackingTagline}</div>}
              <div className="row-between"><strong>Load L-1042 · In Transit</strong><span className="badge" style={{ background: accentColor, color: "#0A2342" }}>On time</span></div>
              <div className="small muted">Chicago, IL → Atlanta, GA · ETA Today 14:30</div>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

type RosterMember = {
  id: string; user_id: string; role: string; first_name: string | null; last_name: string | null;
  pay_profile_name: string | null; overrides: Record<string, boolean>; permissions: Record<string, boolean>;
};

function UsersAndRoles({ org, isOwner, say, setErr }: { org: string; isOwner: boolean; say: (m: string) => void; setErr: (e: string | null) => void }) {
  const [roster, setRoster] = useState<RosterMember[] | null>(null);
  const [editing, setEditing] = useState<RosterMember | null>(null);
  const [draftOvr, setDraftOvr] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const { data, error } = await sb.rpc("team_roster", { p_org: org });
    if (error) return setErr(error.message);
    setRoster((data ?? []) as RosterMember[]);
  }, [org, setErr]);

  useEffect(() => { load(); }, [load]);

  function openMember(m: RosterMember) {
    setEditing(m);
    setDraftOvr({ ...(m.overrides ?? {}) });
  }

  async function savePerms() {
    if (!editing) return;
    setBusy(true); setErr(null);
    const { error } = await sb.rpc("save_member_permissions", { p_member: editing.id, p_overrides: draftOvr });
    setBusy(false);
    if (error) return setErr(error.message);
    say(`Saved custom permissions for ${editing.first_name || editing.role}.`);
    setEditing(null);
    await load();
  }

  return (
    <div style={{ display: "grid", gap: "var(--space-md)" }}>
      <section className="card">
        <h2>How each role works</h2>
        <p className="muted small">Every role sees only what it needs. Dispatchers cannot see company revenue, margins, invoices, or payroll unless you explicitly turn it on below.</p>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 10 }}>
          {Object.entries(ROLE_DESCRIPTIONS).map(([rk, info]) => (
            <div key={rk} style={{ border: "1px solid var(--color-rule)", borderRadius: 10, padding: 12, background: "var(--color-sheet)" }}>
              <strong>{info.title}</strong>
              <p className="small muted" style={{ margin: "4px 0 0" }}>{info.summary}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="card">
        <div className="card-h">
          <div>
            <h2>Office users &amp; custom overrides</h2>
            <p className="muted small">Fine-tune any user’s access one permission at a time.</p>
          </div>
          <a className="btn" href="#/team">Manage Team &amp; Invites</a>
        </div>
        {!roster ? <p className="skel">Loading</p> : (
          <div className="scroll">
            <table className="tbl stack">
              <thead><tr><th>Person</th><th>Role</th><th>Money access</th><th>Dispatch</th><th>Custom overrides</th><th></th></tr></thead>
              <tbody>
                {roster.map((m) => {
                  const cnt = Object.keys(m.overrides ?? {}).length;
                  const locked = m.role === "owner" || (m.role === "admin" && !isOwner);
                  return (
                    <tr key={m.id}>
                      <td data-l="Person"><strong>{[m.first_name, m.last_name].filter(Boolean).join(" ") || "Unnamed"}</strong></td>
                      <td data-l="Role">{label(m.role)}</td>
                      <td data-l="Money">{m.permissions?.view_money ? <StatusPill tone="ok" label="Visible" /> : <StatusPill tone="warn" label="Hidden" />}</td>
                      <td data-l="Dispatch">{m.permissions?.dispatch ? <StatusPill tone="ok" label="Yes" /> : <StatusPill tone="neutral" label="No" />}</td>
                      <td data-l="Overrides">{cnt > 0 ? <span className="tag">{cnt} override{cnt > 1 ? "s" : ""}</span> : <span className="muted small">Role default</span>}</td>
                      <td>
                        {locked ? <span className="muted small">{m.role === "owner" ? "Full access" : "Owner only"}</span> : (
                          <button type="button" className="btn small" onClick={() => openMember(m)}>Fine-tune access</button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {editing && (
        <section className="card" aria-label={`Customize permissions for ${editing.first_name}`}>
          <div className="card-h">
            <div>
              <h2>Permissions: {[editing.first_name, editing.last_name].filter(Boolean).join(" ")} ({label(editing.role)})</h2>
              <p className="muted small">Check or uncheck any capability below. Click Reset to defaults to clear overrides.</p>
            </div>
            <div className="acts">
              <button type="button" className="btn" onClick={() => setDraftOvr({})}>Reset to role defaults</button>
              <button type="button" className="btn" onClick={() => setEditing(null)}>Cancel</button>
              <button type="button" className="btn btn-primary" disabled={busy} onClick={savePerms}>{busy ? "Saving…" : "Save permissions"}</button>
            </div>
          </div>
          <div style={{ display: "grid", gap: 14 }}>
            {PERM_GROUPS.map((grp) => (
              <div key={grp.group} style={{ borderTop: "1px solid var(--color-rule)", paddingTop: 10 }}>
                <strong className="small">{grp.group}</strong>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 8, marginTop: 8 }}>
                  {grp.items.map((item) => {
                    const effective = item.key in draftOvr ? draftOvr[item.key] : !!editing.permissions[item.key];
                    const disabled = item.key === "manage_plan_billing" && !isOwner;
                    return (
                      <label key={item.key} style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: 8, borderRadius: 8, border: "1px solid var(--color-rule)", background: "var(--color-sheet)" }}>
                        <input
                          type="checkbox"
                          checked={effective}
                          disabled={disabled}
                          onChange={(e) => setDraftOvr((p) => ({ ...p, [item.key as PermKey]: e.target.checked }))}
                        />
                        <span>
                          <strong className="small">{item.label}</strong>
                          <div className="small muted">{item.help}</div>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function Factoring({ org, o, save, reload, say, setErr }: { org: string; o: Org; save: Save; reload: () => Promise<void>; say: (m: string) => void; setErr: (e: string | null) => void }) {
  const [cos, setCos] = useState<{ id: string; name: string }[] | null>(null);
  const [pick, setPick] = useState(o.settings?.factoring?.default_company_id ?? "");
  const [feePct, setFeePct] = useState(o.settings?.factoring?.fee_pct != null ? String(Number(o.settings.factoring.fee_pct) * 100) : "");
  const [busy, setBusy] = useState(false);
  const [voidDoc, setVoidDoc] = useState<{ id: string; file_name: string; storage_path: string } | null>(null);
  const [vcBusy, setVcBusy] = useState(false);

  useEffect(() => {
    sb.from("customers").select("id, name").eq("org_id", org).eq("is_factoring_company", true).is("archived_at", null).order("name")
      .then(({ data, error }) => { if (error) setErr(error.message); else setCos(data ?? []); });
  }, [org, setErr]);

  useEffect(() => {
    if (!o.void_check_document_id) { setVoidDoc(null); return; }
    sb.from("documents").select("id, file_name, storage_path").eq("id", o.void_check_document_id).maybeSingle()
      .then(({ data }) => setVoidDoc((data as { id: string; file_name: string; storage_path: string } | null) ?? null));
  }, [o.void_check_document_id]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    const feeFrac = feePct.trim() === "" ? 0 : Math.max(0, Math.min(25, parseFloat(feePct) || 0)) / 100;
    await save({ factoring: { default_company_id: pick || null, fee_pct: feeFrac } }, "Factoring settings & fee rate saved");
    setBusy(false);
  }

  async function uploadVoidCheck(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setVcBusy(true); setErr(null);
    try {
      const hash = await sha256Hex(file);
      const ext = (file.name.split(".").pop() || "pdf").toLowerCase();
      const path = `${org}/factoring/${crypto.randomUUID()}.${ext}`;
      const up = await sb.storage.from("documents").upload(path, file, { contentType: file.type || "application/pdf" });
      if (up.error) throw up.error;
      const ins = await sb.from("documents").insert({
        org_id: org, type: "voided_check", storage_path: path, file_name: file.name,
        mime_type: file.type || null, size_bytes: file.size, sha256: hash, source: "upload",
      }).select("id").single();
      if (ins.error) { await sb.storage.from("documents").remove([path]); throw ins.error; }
      const upd = await sb.from("organizations").update({ void_check_document_id: (ins.data as { id: string }).id }).eq("id", org);
      if (upd.error) throw upd.error;
      say("Voided check attached for factoring & broker packets.");
      await reload();
    } catch (ex) {
      setErr((ex as Error).message || "Voided check could not be uploaded.");
    }
    setVcBusy(false);
  }

  async function viewVoidCheck() {
    if (!voidDoc) return;
    const { data, error } = await sb.storage.from("documents").createSignedUrl(voidDoc.storage_path, 300);
    if (error || !data?.signedUrl) return setErr(error?.message || "Could not open file");
    window.open(data.signedUrl, "_blank", "noopener,noreferrer");
  }

  async function removeVoidCheck() {
    if (!window.confirm("Remove the voided check link from company factoring settings?")) return;
    const { error } = await sb.from("organizations").update({ void_check_document_id: null }).eq("id", org);
    if (error) return setErr(error.message);
    say("Voided check removed.");
    await reload();
  }

  if (!cos) return <p className="skel">Loading</p>;
  return (
    <div style={{ display: "grid", gap: "var(--space-md)" }}>
      <form className="card form-grid" onSubmit={submit}>
        {cos.length === 0 ? (
          <p className="empty">No factoring companies yet. Add one under <a className="link" href="#/customers">Customers</a> and mark it as a factoring company.</p>
        ) : (
          <label className="field"><span>Default factoring company</span>
            <select value={pick} onChange={(e) => setPick(e.target.value)}>
              <option value="">None. I collect from brokers myself.</option>
              {cos.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <small className="muted">New invoices go to this company unless you change it on the invoice.</small>
          </label>
        )}
        <label className="field"><span>Factoring fee rate (%)</span>
          <input type="number" step="0.1" min="0" max="25" value={feePct} onChange={(e) => setFeePct(e.target.value)} placeholder="e.g. 2.5" />
          <small className="muted">Automatically deducted from profit numbers on reports and load margin.</small>
        </label>
        <div style={{ gridColumn: "1 / -1" }}><button className="btn btn-primary" disabled={busy}>{busy ? "Saving" : "Save factoring"}</button></div>
      </form>
      <section className="card" aria-label="Voided check on file">
        <h2>Voided check for factoring & broker packets</h2>
        <p className="muted small">Included with consolidated factoring packets when setting up new brokers or verifying ACH remittance.</p>
        {voidDoc ? (
          <div className="note" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <span><strong>On file:</strong> {voidDoc.file_name}</span>
            <span className="acts">
              <button type="button" className="btn" onClick={viewVoidCheck}>View / Download</button>
              <button type="button" className="btn" onClick={removeVoidCheck}>Remove</button>
            </span>
          </div>
        ) : (
          <p className="small muted">No voided check attached yet.</p>
        )}
        <div className="acts" style={{ marginBlockStart: "var(--space-sm)" }}>
          <label className="btn btn-primary" style={{ cursor: "pointer" }}>
            {vcBusy ? "Uploading…" : voidDoc ? "Replace voided check" : "Upload voided check (PDF / photo)"}
            <input type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/*" hidden disabled={vcBusy} onChange={uploadVoidCheck} />
          </label>
        </div>
      </section>
    </div>
  );
}

type IntRow = {
  id: string;
  provider: string;
  status: string;
  connected: boolean;
  external_name: string | null;
  settings: Record<string, unknown>;
  last_sync_at: string | null;
  last_error: string | null;
};
type SyncLog = {
  id: string;
  provider: string;
  direction: string;
  entity_type: string;
  records_synced: number;
  status: string;
  detail: string | null;
  created_at: string;
};
type OutEmail = {
  id: string;
  kind: string;
  to_emails: string[];
  subject: string;
  provider: string;
  status: string;
  sent_at: string | null;
  created_at: string;
};

const PROVIDERS: { group: string; id: string; name: string; mode: "oauth" | "api_key"; allowApiKey?: boolean; blurb: string; toggleKey?: string; toggleLabel?: string }[] = [
  { group: "Accounting", id: "quickbooks", name: "QuickBooks Online", mode: "oauth", blurb: "Push approved invoices and pull expenses cleanly.", toggleKey: "auto_sync_invoices", toggleLabel: "Auto-sync new invoices" },
  { group: "Accounting", id: "xero", name: "Xero", mode: "oauth", blurb: "Two-way invoice & expense ledger sync for carrier books.", toggleKey: "auto_sync_invoices", toggleLabel: "Auto-sync new invoices" },
  { group: "ELD & Telematics", id: "samsara", name: "Samsara", mode: "oauth", allowApiKey: true, blurb: "Live GPS breadcrumbs, odometer readings & IFTA miles.", toggleKey: "sync_odometer", toggleLabel: "Sync truck odometers automatically" },
  { group: "ELD & Telematics", id: "motive", name: "Motive (KeepTruckin)", mode: "oauth", allowApiKey: true, blurb: "HOS clock status, live GPS & state IFTA mileage sync.", toggleKey: "sync_odometer", toggleLabel: "Sync truck odometers automatically" },
  { group: "Fuel cards", id: "efs", name: "EFS / WEX Fleet", mode: "api_key", blurb: "Automated pump purchases, discounts & truck odometer sync." },
  { group: "Fuel cards", id: "wex", name: "WEX OTR", mode: "api_key", blurb: "Direct card feed with state, gallons, DEF & rebates." },
  { group: "Fuel cards", id: "comdata", name: "Comdata", mode: "api_key", blurb: "Direct transaction sync alongside remembered CSV mapping." },
  { group: "Fuel cards", id: "tcs", name: "TCS Fuel", mode: "api_key", blurb: "Automated cost-plus fuel discounts & state tax breakdown." },
  { group: "Load boards", id: "truckstop", name: "Truckstop Load Board", mode: "api_key", blurb: "Enter your Truckstop Integration ID & API key to search and import freight loads." },
  { group: "Email delivery", id: "gmail", name: "Gmail / Google Workspace", mode: "oauth", blurb: "Send broker invoices, check calls & reminders from your own inbox." },
  { group: "Email delivery", id: "outlook", name: "Microsoft Outlook / 365", mode: "oauth", blurb: "Send customer packets directly from your Microsoft 365 address." },
];

function Integrations({ org, o, save, say, setErr }: { org: string; o: Org | null; save: Save; say: (m: string) => void; setErr: (e: string | null) => void }) {
  const qboMapInit = o?.settings?.integrations?.qbo_mapping ?? {};
  const [glMap, setGlMap] = useState({
    revenue_acct: qboMapInit.revenue_acct ?? "4000 Freight Revenue",
    fuel_acct: qboMapInit.fuel_acct ?? "5100 Fuel & DEF",
    repair_acct: qboMapInit.repair_acct ?? "5200 Maintenance & Repairs",
    factoring_acct: qboMapInit.factoring_acct ?? "6100 Factoring Fees",
  });
  const [rows, setRows] = useState<IntRow[]>([]);
  const [logs, setLogs] = useState<SyncLog[]>([]);
  const [emails, setEmails] = useState<OutEmail[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [keyModal, setKeyModal] = useState<{ id: string; name: string } | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [acctNum, setAcctNum] = useState("");
  const [extName, setExtName] = useState("");

  const load = useCallback(async () => {
    const [st, lg, em] = await Promise.all([
      sb.rpc("integration_status", { p_org: org }),
      sb.from("integration_sync_logs").select("id, provider, direction, entity_type, records_synced, status, detail, created_at").eq("org_id", org).order("created_at", { ascending: false }).limit(15),
      sb.from("outbound_emails").select("id, kind, to_emails, subject, provider, status, sent_at, created_at").eq("org_id", org).order("created_at", { ascending: false }).limit(15),
    ]);
    if (st.error) return setErr(st.error.message);
    setRows((st.data ?? []) as IntRow[]);
    setLogs((lg.data ?? []) as SyncLog[]);
    setEmails((em.data ?? []) as OutEmail[]);
  }, [org, setErr]);

  useEffect(() => {
    const sp = new URLSearchParams(location.search);
    const code = sp.get("code");
    const state = sp.get("state");
    if (code && state) {
      try {
        const parsed = JSON.parse(atob(state)) as { provider?: string };
        if (parsed.provider) {
          sb.functions.invoke("integrations-sync", {
            body: {
              org_id: org,
              provider: parsed.provider,
              action: "callback",
              code,
              realmId: sp.get("realmId") || undefined,
              redirect_uri: `${location.origin}${location.pathname}`,
            },
          }).then(({ error }) => {
            history.replaceState({}, "", location.pathname + "#/settings?tab=integrations");
            if (error) setErr(error.message);
            else say(`${parsed.provider} connected.`);
            load();
          });
          return;
        }
      } catch { /* ignore invalid state */ }
    }
    load();
  }, [org, load, say, setErr]);

  async function connectOAuth(provider: string) {
    setBusyId(provider); setErr(null);
    const { data, error } = await sb.functions.invoke("integrations-sync", {
      body: { org_id: org, provider, action: "auth_url", redirect_uri: `${location.origin}${location.pathname}` },
    });
    setBusyId(null);
    if (error) return setErr(error.message);
    const res = data as { mode?: string; url?: string; connected?: boolean };
    if (res.mode === "oauth" && res.url) {
      window.location.href = res.url;
      return;
    }
    say(`${provider.toUpperCase()} connected.`);
    await load();
  }

  async function submitApiKey(e: React.FormEvent) {
    e.preventDefault();
    if (!keyModal || !apiKey.trim()) return setErr("Enter an API key or access token.");
    setBusyId(keyModal.id); setErr(null);
    const { error } = await sb.functions.invoke("integrations-sync", {
      body: {
        org_id: org,
        provider: keyModal.id,
        action: "connect_api_key",
        external_account_id: acctNum.trim() || undefined,
        external_name: extName.trim() || `${keyModal.name} Account`,
        credentials: { api_key: apiKey.trim(), account_number: acctNum.trim() || undefined },
      },
    });
    setBusyId(null);
    if (error) return setErr(error.message);
    say(`${keyModal.name} connected.`);
    setKeyModal(null); setApiKey(""); setAcctNum(""); setExtName("");
    await load();
  }

  async function syncNow(provider: string) {
    setBusyId(provider); setErr(null);
    const { data, error } = await sb.functions.invoke("integrations-sync", {
      body: { org_id: org, provider, action: "sync" },
    });
    setBusyId(null);
    if (error) return setErr(`${provider} sync failed: ${error.message}`);
    const res = data as { detail?: string; records_synced?: number };
    say(res.detail || `Synced ${res.records_synced ?? 0} ${provider} records.`);
    await load();
  }

  async function togglePref(provider: string, cur: Record<string, unknown>, key: string, val: boolean) {
    const { error } = await sb.rpc("save_integration_settings", { p_org: org, p_provider: provider, p_settings: { ...cur, [key]: val } });
    if (error) return setErr(error.message);
    say("Integration preference saved.");
    await load();
  }

  async function disconnect(provider: string, name: string) {
    if (!window.confirm(`Disconnect ${name}? Stored tokens will be cleared.`)) return;
    const { error } = await sb.rpc("disconnect_integration", { p_org: org, p_provider: provider });
    if (error) return setErr(error.message);
    say(`${name} disconnected.`);
    await load();
  }

  const byId = Object.fromEntries(rows.map((r) => [r.provider, r]));
  const groups = ["Accounting", "ELD & Telematics", "Fuel cards", "Load boards", "Email delivery"];

  return (
    <div style={{ display: "grid", gap: "var(--space-md)" }}>
      {groups.map((grp) => (
        <section key={grp} className="card">
          <h2>{grp}</h2>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(290px, 1fr))", gap: "var(--space-sm)" }}>
            {PROVIDERS.filter((p) => p.group === grp).map((p) => {
              const st = byId[p.id];
              const connected = st?.connected ?? false;
              const isErr = st?.status === "error";
              return (
                <div key={p.id} style={{ border: "1px solid var(--color-rule)", borderRadius: 10, padding: "var(--space-sm)", display: "grid", gap: 8, background: "var(--color-sheet)" }}>
                  <div className="acts" style={{ justifyContent: "space-between" }}>
                    <strong>{p.name}</strong>
                    <span className="tag">
                      {connected ? "✓ Connected" : isErr ? "⚠ Error" : "○ Not connected"}
                    </span>
                  </div>
                  <p className="small muted" style={{ margin: 0 }}>{p.blurb}</p>
                  {st?.external_name && <div className="small"><strong>Account:</strong> {st.external_name}</div>}
                  {st?.last_sync_at && <div className="small muted">Last sync: {fmtDateTime(st.last_sync_at)}</div>}
                  {st?.last_error && <div className="note note-bad small" style={{ margin: 0 }}>{st.last_error}</div>}
                  {p.toggleKey && (
                    <label className="small" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <input type="checkbox" checked={Boolean(st?.settings?.[p.toggleKey])} onChange={(e) => togglePref(p.id, st?.settings ?? {}, p.toggleKey!, e.target.checked)} />
                      {p.toggleLabel}
                    </label>
                  )}
                  <div className="acts">
                    {!connected && p.mode === "oauth" && (
                      <button type="button" className="btn btn-primary" disabled={busyId === p.id} onClick={() => connectOAuth(p.id)}>
                        {busyId === p.id ? "Connecting…" : "Connect"}
                      </button>
                    )}
                    {!connected && (p.mode === "api_key" || p.allowApiKey) && (
                      <button type="button" className={p.mode === "api_key" ? "btn btn-primary" : "btn"} disabled={busyId === p.id}
                        onClick={() => { setKeyModal({ id: p.id, name: p.name }); setApiKey(""); setAcctNum(""); setExtName(""); }}>
                        {p.mode === "oauth" ? "Use API token" : "Enter API key"}
                      </button>
                    )}
                    {connected && (
                      <>
                        <button type="button" className="btn btn-primary" disabled={busyId === p.id} onClick={() => syncNow(p.id)}>
                          {busyId === p.id ? "Syncing…" : "Sync now"}
                        </button>
                        <button type="button" className="btn" onClick={() => disconnect(p.id, p.name)}>Disconnect</button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ))}

      {keyModal && (
        <div className="pal" role="dialog" aria-modal="true" aria-label={`Connect ${keyModal.name}`} onClick={() => setKeyModal(null)}>
          <form className="card" style={{ width: "min(480px, 100%)" }} onClick={(e) => e.stopPropagation()} onSubmit={submitApiKey}>
            <h2>Connect {keyModal.name}</h2>
            <p className="small muted">Credentials are stored encrypted server-side and never sent back to browsers.</p>
            <div className="form-grid">
              <label className="field"><span>API Key / Access Token</span><input required type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="off" /></label>
              <label className="field"><span>Account / Customer ID (optional)</span><input value={acctNum} onChange={(e) => setAcctNum(e.target.value)} /></label>
              <label className="field"><span>Label (optional)</span><input value={extName} onChange={(e) => setExtName(e.target.value)} placeholder={`${keyModal.name} Main`} /></label>
            </div>
            <div className="acts" style={{ marginBlockStart: "var(--space-sm)" }}>
              <button className="btn btn-primary" disabled={busyId === keyModal.id}>{busyId === keyModal.id ? "Saving…" : "Connect"}</button>
              <button type="button" className="btn" onClick={() => setKeyModal(null)}>Cancel</button>
            </div>
          </form>
        </div>
      )}

      <section className="card">
        <h2>Accounting GL &amp; Item Mapping</h2>
        <p className="muted small">Choose which QuickBooks / Xero accounts receive Haulcheck invoices, fuel buys, and repairs.</p>
        <div className="form-grid">
          <label className="field"><span>Freight Revenue account</span><input value={glMap.revenue_acct} onChange={(e) => setGlMap({ ...glMap, revenue_acct: e.target.value })} /></label>
          <label className="field"><span>Fuel &amp; DEF expense account</span><input value={glMap.fuel_acct} onChange={(e) => setGlMap({ ...glMap, fuel_acct: e.target.value })} /></label>
          <label className="field"><span>Repairs &amp; maintenance account</span><input value={glMap.repair_acct} onChange={(e) => setGlMap({ ...glMap, repair_acct: e.target.value })} /></label>
          <label className="field"><span>Factoring fees account</span><input value={glMap.factoring_acct} onChange={(e) => setGlMap({ ...glMap, factoring_acct: e.target.value })} /></label>
        </div>
        <div className="acts" style={{ marginTop: 10 }}>
          <button type="button" className="btn btn-primary" onClick={() => save({ integrations: { qbo_mapping: glMap } }, "Accounting account mapping saved.")}>
            Save account mapping
          </button>
        </div>
      </section>

      {logs.length > 0 && (
        <section className="card">
          <h2>Recent sync activity</h2>
          <div className="scroll">
            <table className="tbl stack">
              <thead><tr><th>When</th><th>Provider</th><th>Direction</th><th>Entity</th><th className="num">Records</th><th>Status</th><th>Detail</th></tr></thead>
              <tbody>
                {logs.map((l) => (
                  <tr key={l.id}>
                    <td data-l="When">{fmtDateTime(l.created_at)}</td>
                    <td data-l="Provider">{label(l.provider)}</td>
                    <td data-l="Direction">{l.direction}</td>
                    <td data-l="Entity">{label(l.entity_type)}</td>
                    <td data-l="Records" className="num">{l.records_synced}</td>
                    <td data-l="Status"><span className="tag">{l.status === "ok" ? "✓ OK" : `⚠ ${l.status}`}</span></td>
                    <td data-l="Detail" className="small">{l.detail || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {emails.length > 0 && (
        <section className="card">
          <h2>Recent outbound emails</h2>
          <div className="scroll">
            <table className="tbl stack">
              <thead><tr><th>Sent</th><th>Type</th><th>To</th><th>Subject</th><th>Provider</th><th>Status</th></tr></thead>
              <tbody>
                {emails.map((em) => (
                  <tr key={em.id}>
                    <td data-l="Sent">{fmtDateTime(em.sent_at || em.created_at)}</td>
                    <td data-l="Type">{label(em.kind)}</td>
                    <td data-l="To">{(em.to_emails ?? []).join(", ")}</td>
                    <td data-l="Subject">{em.subject}</td>
                    <td data-l="Provider">{label(em.provider)}</td>
                    <td data-l="Status"><span className="tag">{em.status === "sent" ? "✓ Sent" : em.status}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}

type InboundAddr = { id: string; alias_local: string; address: string; trusted_senders: string[]; auto_route: string; active: boolean };

function InboundEmail({ org, say, setErr }: { org: string; say: (m: string) => void; setErr: (e: string | null) => void }) {
  const [addr, setAddr] = useState<InboundAddr | null>(null);
  const [trustedText, setTrustedText] = useState("");
  const [autoRoute, setAutoRoute] = useState("auto");
  const [active, setActive] = useState(true);
  const [busy, setBusy] = useState(false);
  const [testKind, setTestKind] = useState<"rate_con" | "shop_invoice" | "fuel_receipt">("rate_con");
  const [testBusy, setTestBusy] = useState(false);
  const [testExId, setTestExId] = useState<string | null>(null);

  useEffect(() => {
    sb.rpc("ensure_inbound_address", { p_org: org }).then(({ data, error }) => {
      if (error) return setErr(error.message);
      const r = data as InboundAddr;
      setAddr(r);
      setTrustedText((r.trusted_senders ?? []).join(", "));
      setAutoRoute(r.auto_route || "auto");
      setActive(r.active ?? true);
    });
  }, [org, setErr]);

  async function saveCfg(e: React.FormEvent) {
    e.preventDefault();
    if (!addr) return;
    setBusy(true); setErr(null);
    const senders = trustedText.split(/[,;\n]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    const { error } = await sb.from("inbound_addresses").update({
      auto_route: autoRoute,
      trusted_senders: senders,
      active,
    }).eq("id", addr.id);
    setBusy(false);
    if (error) return setErr(error.message);
    say("Inbound routing rules saved.");
  }

  async function copyAddr() {
    if (!addr) return;
    await navigator.clipboard?.writeText(addr.address);
    say("Inbound forwarding email copied.");
  }

  async function runSampleTest() {
    setTestBusy(true); setErr(null); setTestExId(null);
    const fileMap = { rate_con: "Sample_RateCon.pdf", shop_invoice: "Sample_Shop_Invoice.pdf", fuel_receipt: "Sample_Fuel_Receipt.jpg" };
    if (isDemo) {
      const { data, error } = await sb.functions.invoke("inbound-email", {
        body: { org_id: org, kind: testKind, file_name: fileMap[testKind] },
      });
      setTestBusy(false);
      if (error) return setErr(error.message);
      const q = (data as { queued?: { extraction_id: string }[] })?.queued?.[0]?.extraction_id;
      if (q) setTestExId(q);
      say("Sample forwarded document queued into Inbox for review.");
      return;
    }
    try {
      const sampleText = new File(
        [`Sample forwarded ${testKind}\nRate: $1,850\nOrigin: Indianapolis, IN\nDestination: Nashville, TN\nMiles: 290`],
        `sample-${testKind}.txt`,
        { type: "text/plain" },
      );
      const hash = await sha256Hex(sampleText);
      const path = `${org}/inbound/${crypto.randomUUID()}.txt`;
      const up = await sb.storage.from("documents").upload(path, sampleText, { contentType: "text/plain" });
      if (up.error) throw up.error;
      const q = await sb.rpc("queue_document", { p_org: org, p_kind: testKind, p_storage_path: path, p_file_name: sampleText.name, p_mime: "text/plain", p_size: sampleText.size, p_sha256: hash });
      if (q.error) throw q.error;
      if (q.data) {
        setTestExId(String(q.data));
        await sb.functions.invoke("extract-ratecon", { body: { extraction_id: q.data } }).catch(() => null);
      }
      say("Sample document ingested into Inbox.");
    } catch (ex) {
      setErr((ex as Error).message);
    }
    setTestBusy(false);
  }

  if (!addr) return <p className="skel">Loading inbound mailbox…</p>;
  return (
    <div style={{ display: "grid", gap: "var(--space-md)" }}>
      <section className="card">
        <h2>Dedicated document intake email</h2>
        <p className="muted small">Forward broker rate confirmations, Relay statements, fuel receipts, or shop repair bills to this address. Attachments automatically route to your Inbox.</p>
        <div className="note" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <code style={{ fontSize: "1rem", fontWeight: 600 }}>{addr.address}</code>
          <button type="button" className="btn btn-primary" onClick={copyAddr}>Copy email address</button>
        </div>
      </section>

      <form className="card form-grid" onSubmit={saveCfg}>
        <label className="field"><span>Default classification</span>
          <select value={autoRoute} onChange={(e) => setAutoRoute(e.target.value)}>
            <option value="auto">Auto-detect from subject & filename (recommended)</option>
            <option value="rate_con">Always rate confirmations</option>
            <option value="relay_statement">Always Relay statements</option>
            <option value="fuel_receipt">Always fuel receipts</option>
            <option value="shop_invoice">Always shop invoices</option>
          </select>
        </label>
        <label className="field"><span>Trusted sender emails (optional allowlist)</span>
          <input value={trustedText} onChange={(e) => setTrustedText(e.target.value)} placeholder="dispatch@mycarrier.com, billing@broker.com" />
          <small className="muted">Leave blank to accept forwarded PDFs from any sender.</small>
        </label>
        <label className="small" style={{ display: "flex", alignItems: "center", gap: 6, gridColumn: "1 / -1" }}>
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Intake address active
        </label>
        <div style={{ gridColumn: "1 / -1" }}><button className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Save intake rules"}</button></div>
      </form>

      <section className="card">
        <h2>Test intake pipeline</h2>
        <p className="muted small">Simulate a forwarded email attachment flowing into AI Extraction & Inbox review.</p>
        <div className="acts" style={{ flexWrap: "wrap" }}>
          <select value={testKind} onChange={(e) => setTestKind(e.target.value as "rate_con" | "shop_invoice" | "fuel_receipt")} aria-label="Sample document kind">
            <option value="rate_con">Rate confirmation</option>
            <option value="shop_invoice">Shop / repair invoice</option>
            <option value="fuel_receipt">Fuel receipt</option>
          </select>
          <button type="button" className="btn" disabled={testBusy} onClick={runSampleTest}>{testBusy ? "Testing…" : "Run test sample"}</button>
          {testExId && <a className="btn btn-primary" href={`#/review?id=${testExId}&kind=${testKind}`}>Review extracted doc</a>}
        </div>
      </section>
    </div>
  );
}

type SubSummary = {
  plan: string;
  status: string;
  active_trucks?: number;
  billable_trucks?: number;
  truck_limit: number;
  estimated_monthly_cents?: number;
  current_period_end: string | null;
  trial_ends_at: string | null;
};

function Billing({ org, say, setErr }: { org: string; say: (m: string) => void; setErr: (e: string | null) => void }) {
  const [sub, setSub] = useState<SubSummary | null>(null);
  const [calcTrucks, setCalcTrucks] = useState(1);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const { data, error } = await sb.rpc("subscription_summary", { p_org: org });
    if (error) return setErr(error.message);
    const s = data as SubSummary;
    setSub(s);
    setCalcTrucks(Math.max(1, Number(s.active_trucks ?? s.billable_trucks ?? 1)));
  }, [org, setErr]);

  useEffect(() => { load(); }, [load]);

  async function checkout(plan: "solo" | "fleet") {
    setBusy(true); setErr(null);
    const { data, error } = await sb.functions.invoke("stripe-billing", {
      body: { org_id: org, action: "checkout", plan, trucks: plan === "solo" ? 1 : calcTrucks, return_url: `${location.origin}${location.pathname}#/settings?tab=billing` },
    });
    setBusy(false);
    if (error) return setErr(error.message);
    const res = data as { url?: string; demo?: boolean; updated?: boolean };
    if (res.url) { window.location.href = res.url; return; }
    say(`Plan switched to ${label(plan)}.`);
    await load();
  }

  async function openPortal() {
    setBusy(true); setErr(null);
    const { data, error } = await sb.functions.invoke("stripe-billing", {
      body: { org_id: org, action: "portal", return_url: `${location.origin}${location.pathname}#/settings?tab=billing` },
    });
    setBusy(false);
    if (error) return setErr(error.message);
    const res = data as { url?: string; demo?: boolean };
    if (res.url) window.location.href = res.url;
    else say("Billing portal only opens in live Stripe accounts (demo active).");
  }

  if (!sub) return <p className="skel">Loading billing plan…</p>;
  const trucks = Math.max(1, Number(sub.active_trucks ?? sub.billable_trucks ?? 1));
  const estCurrent = Number(sub.estimated_monthly_cents ?? (sub.plan === "solo" && trucks <= 1 ? 1900 : 2900 + Math.max(trucks - 1, 0) * 1200));
  const fleetPreview = 2900 + Math.max(calcTrucks - 1, 0) * 1200;

  return (
    <div style={{ display: "grid", gap: "var(--space-md)" }}>
      <section className="card">
        <div className="acts" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <div>
            <h2>Current plan: {label(sub.plan)}</h2>
            <p className="small muted">Status: <strong>{label(sub.status)}</strong> · Active trucks: <strong>{trucks}</strong> (limit {sub.truck_limit})</p>
          </div>
          <div style={{ textAlign: "end" }}>
            <div style={{ fontSize: "1.4rem", fontWeight: 700 }}>{money(estCurrent, false)}<span className="small muted">/mo</span></div>
            {sub.trial_ends_at && sub.status === "trialing" && <div className="small muted">Trial ends {fmtDate(sub.trial_ends_at)}</div>}
            {sub.current_period_end && <div className="small muted">Renews {fmtDate(sub.current_period_end)}</div>}
          </div>
        </div>
      </section>

      <section className="card">
        <h2>Simple per-truck pricing (drivers & customer portals always free)</h2>
        <div className="form-grid" style={{ marginBlockEnd: "var(--space-sm)" }}>
          <label className="field"><span>Fleet size estimator (active trucks)</span>
            <input type="number" min={1} max={100} value={calcTrucks} onChange={(e) => setCalcTrucks(Math.max(1, Number(e.target.value) || 1))} />
          </label>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "var(--space-sm)" }}>
          <div style={{ border: "1px solid var(--color-rule)", borderRadius: 10, padding: "var(--space-md)", display: "grid", gap: 8 }}>
            <strong>Solo Owner-Operator</strong>
            <div style={{ fontSize: "1.3rem", fontWeight: 700 }}>$19<span className="small muted">/mo</span></div>
            <p className="small muted">Up to 1 active truck. Full AI Copilot, rate-con & fuel OCR, IFTA, invoicing, and driver mobile PWA.</p>
            <button type="button" className={sub.plan === "solo" ? "btn" : "btn btn-primary"} disabled={busy || trucks > 1} onClick={() => checkout("solo")}>
              {sub.plan === "solo" ? "Current plan" : trucks > 1 ? "Limited to 1 truck" : "Choose Solo ($19/mo)"}
            </button>
          </div>
          <div style={{ border: "2px solid var(--navy-900)", borderRadius: 10, padding: "var(--space-md)", display: "grid", gap: 8 }}>
            <strong>Fleet (1–50 Trucks)</strong>
            <div style={{ fontSize: "1.3rem", fontWeight: 700 }}>{money(fleetPreview, false)}<span className="small muted">/mo for {calcTrucks} {calcTrucks === 1 ? "truck" : "trucks"}</span></div>
            <p className="small muted">$29/mo base + $12/mo per active truck. Unlimited drivers, dispatchers, factoring packets, QuickBooks/Xero & ELD sync.</p>
            <div className="acts">
              <button type="button" className="btn btn-primary" disabled={busy} onClick={() => checkout("fleet")}>
                {sub.plan === "fleet" ? "Update seat count" : `Upgrade to Fleet (${money(fleetPreview, false)}/mo)`}
              </button>
              <button type="button" className="btn" disabled={busy} onClick={openPortal}>Manage Stripe billing</button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
