import { useState } from "react";
import { sb } from "../supabase";

type Result = {
  driver_id: string;
  truck_id: string | null;
  pay_profile_id: string;
  invite: { id: string; token: string } | null;
};

export default function OnboardOO({ org, isAdmin, say }: { org: string; isAdmin: boolean; say: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [res, setRes] = useState<Result | null>(null);
  const [f, setF] = useState({
    first_name: "",
    last_name: "",
    phone: "",
    email: "",
    employment_type: "owner_operator",
    preferred_language: "en",
    cdl_number: "",
    cdl_state: "",
    cdl_expires_on: "",
    medical_expires_on: "",
    split_pct: "88",
    pct_basis: "gross",
    seed_deductions: true,
    create_invite: isAdmin,
    unit_number: "",
    year: "",
    make: "",
    model: "",
    vin: "",
    plate: "",
    plate_state: "",
    insurance_policy: "",
    insurance_expires_on: "",
    registration_expires_on: "",
  });

  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((p) => ({ ...p, [k]: v }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    if (!f.first_name.trim() || !f.last_name.trim()) return setErr("First and last name are required.");
    const split = Number(f.split_pct);
    if (!split || split <= 0 || split > 100) return setErr("Revenue split % must be between 1 and 100.");
    setBusy(true);
    try {
      const payload = {
        first_name: f.first_name.trim(),
        last_name: f.last_name.trim(),
        phone: f.phone.trim() || null,
        email: f.email.trim() || null,
        employment_type: f.employment_type,
        preferred_language: f.preferred_language,
        cdl_number: f.cdl_number.trim() || null,
        cdl_state: f.cdl_state.trim().toUpperCase().slice(0, 2) || null,
        cdl_expires_on: f.cdl_expires_on || null,
        medical_expires_on: f.medical_expires_on || null,
        split_pct: split / 100,
        pct_basis: f.pct_basis,
        seed_deductions: f.seed_deductions,
        create_invite: isAdmin && f.create_invite,
        truck: f.unit_number.trim() ? {
          unit_number: f.unit_number.trim(),
          year: f.year ? Number(f.year) : null,
          make: f.make.trim() || null,
          model: f.model.trim() || null,
          vin: f.vin.trim() || null,
          plate: f.plate.trim() || null,
          plate_state: f.plate_state.trim().toUpperCase().slice(0, 2) || null,
          insurance_policy: f.insurance_policy.trim() || null,
          insurance_expires_on: f.insurance_expires_on || null,
          registration_expires_on: f.registration_expires_on || null,
        } : null,
      };
      const { data, error } = await sb.rpc("onboard_owner_operator", { p_org: org, p_data: payload });
      if (error) throw error;
      setRes(data as Result);
      say(`${f.first_name.trim()} ${f.last_name.trim()} onboarded.`);
    } catch (ex) {
      setErr((ex as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const inviteUrl = res?.invite?.token
    ? `${location.origin}${location.pathname}#/join?token=${encodeURIComponent(res.invite.token)}`
    : null;

  if (res) {
    return (
      <div className="page-stack">
        <div className="head">
          <div>
            <h1>Owner-operator signed on</h1>
            <p className="muted">{f.first_name} {f.last_name} is ready for dispatch and weekly settlements.</p>
          </div>
          <a className="btn" href="#/drivers">Back to Drivers</a>
        </div>
        <section className="card" style={{ display: "grid", gap: 12 }}>
          <h2>Setup summary</h2>
          <ul className="rows">
            <li><span>Driver record</span><a href={`#/rec?kind=driver&id=${res.driver_id}`}>Open driver profile</a></li>
            {res.truck_id && <li><span>Owner-op truck</span><a href={`#/rec?kind=truck&id=${res.truck_id}`}>Open Unit {f.unit_number}</a></li>}
            <li><span>Pay agreement</span><span>{f.split_pct}% of {f.pct_basis}{f.seed_deductions ? " + standard deductions" : ""}</span></li>
          </ul>
          {inviteUrl && (
            <div className="note" style={{ display: "grid", gap: 8 }}>
              <b>Driver App Sign-In Link (send by text or WhatsApp — expires in 7 days):</b>
              <input readOnly value={inviteUrl} onFocus={(e) => e.currentTarget.select()} />
              <div className="acts">
                <button type="button" className="btn btn-primary" onClick={() => { navigator.clipboard?.writeText(inviteUrl); say("Invite link copied."); }}>
                  Copy driver sign-in link
                </button>
              </div>
            </div>
          )}
          <div className="acts">
            <button type="button" className="btn" onClick={() => { setRes(null); setF((p) => ({ ...p, first_name: "", last_name: "", phone: "", email: "", cdl_number: "", unit_number: "", vin: "", plate: "" })); }}>
              Sign on another owner-operator
            </button>
            <a className="btn" href="#/dispatch">Go to Dispatch Board</a>
          </div>
        </section>
      </div>
    );
  }

  return (
    <form className="page-stack" onSubmit={submit}>
      <div className="head">
        <div>
          <h1>Sign on Owner-Operator</h1>
          <p className="muted">Add an owner-operator, lease truck, revenue split, standard deductions, and Driver App login link in one step.</p>
        </div>
        <div className="acts">
          <a className="btn" href="#/drivers">Back to Drivers</a>
          <button className="btn btn-primary" disabled={busy}>{busy ? "Signing on…" : "Complete sign-on"}</button>
        </div>
      </div>

      {err && <p className="note note-bad" role="alert">{err}</p>}

      <div className="detail-grid">
        <section className="card">
          <h2>1. Operator &amp; CDL</h2>
          <div className="form-grid">
            <label className="field"><span>First name *</span><input required value={f.first_name} onChange={(e) => set("first_name", e.target.value)} /></label>
            <label className="field"><span>Last name *</span><input required value={f.last_name} onChange={(e) => set("last_name", e.target.value)} /></label>
            <label className="field"><span>Phone</span><input type="tel" value={f.phone} onChange={(e) => set("phone", e.target.value)} /></label>
            <label className="field"><span>Email</span><input type="email" value={f.email} onChange={(e) => set("email", e.target.value)} placeholder="Locks invite link to this email (optional)" /></label>
            <label className="field"><span>Agreement type</span>
              <select value={f.employment_type} onChange={(e) => set("employment_type", e.target.value)}>
                <option value="owner_operator">Owner-operator</option>
                <option value="lease_purchase">Lease-purchase</option>
                <option value="company_driver">Company driver</option>
              </select>
            </label>
            <label className="field"><span>Driver app language</span>
              <select value={f.preferred_language} onChange={(e) => set("preferred_language", e.target.value)}>
                <option value="en">English</option><option value="es">Español</option><option value="so">Soomaali</option>
                <option value="am">አማርኛ</option><option value="om">Afaan Oromoo</option><option value="sw">Kiswahili</option>
              </select>
            </label>
            <label className="field"><span>CDL number</span><input value={f.cdl_number} onChange={(e) => set("cdl_number", e.target.value)} /></label>
            <label className="field"><span>CDL state</span><input maxLength={2} value={f.cdl_state} onChange={(e) => set("cdl_state", e.target.value)} placeholder="IN" /></label>
            <label className="field"><span>CDL expires</span><input type="date" value={f.cdl_expires_on} onChange={(e) => set("cdl_expires_on", e.target.value)} /></label>
            <label className="field"><span>Medical card expires</span><input type="date" value={f.medical_expires_on} onChange={(e) => set("medical_expires_on", e.target.value)} /></label>
          </div>
        </section>

        <section className="card">
          <h2>2. Truck (optional)</h2>
          <div className="form-grid">
            <label className="field"><span>Unit number</span><input value={f.unit_number} onChange={(e) => set("unit_number", e.target.value)} placeholder="e.g. 205" /></label>
            <label className="field"><span>Year</span><input inputMode="numeric" value={f.year} onChange={(e) => set("year", e.target.value)} placeholder="2022" /></label>
            <label className="field"><span>Make</span><input value={f.make} onChange={(e) => set("make", e.target.value)} placeholder="Freightliner" /></label>
            <label className="field"><span>Model</span><input value={f.model} onChange={(e) => set("model", e.target.value)} placeholder="Cascadia" /></label>
            <label className="field"><span>VIN</span><input value={f.vin} onChange={(e) => set("vin", e.target.value)} /></label>
            <label className="field"><span>Plate</span><input value={f.plate} onChange={(e) => set("plate", e.target.value)} /></label>
            <label className="field"><span>Plate state</span><input maxLength={2} value={f.plate_state} onChange={(e) => set("plate_state", e.target.value)} /></label>
            <label className="field"><span>Insurance policy #</span><input value={f.insurance_policy} onChange={(e) => set("insurance_policy", e.target.value)} /></label>
            <label className="field"><span>Insurance expires</span><input type="date" value={f.insurance_expires_on} onChange={(e) => set("insurance_expires_on", e.target.value)} /></label>
            <label className="field"><span>Registration expires</span><input type="date" value={f.registration_expires_on} onChange={(e) => set("registration_expires_on", e.target.value)} /></label>
          </div>
        </section>

        <section className="card" style={{ gridColumn: "1 / -1" }}>
          <h2>3. Revenue Split &amp; App Login</h2>
          <div className="form-grid">
            <label className="field"><span>Owner-operator pay %</span>
              <input type="number" step="0.5" min="1" max="100" value={f.split_pct} onChange={(e) => set("split_pct", e.target.value)} />
            </label>
            <label className="field"><span>Percentage calculated on</span>
              <select value={f.pct_basis} onChange={(e) => set("pct_basis", e.target.value)}>
                <option value="gross">Gross load revenue (linehaul + FSC)</option>
                <option value="linehaul">Linehaul only</option>
              </select>
            </label>
            <label className="small" style={{ gridColumn: "1 / -1", display: "flex", alignItems: "center", gap: 8 }}>
              <input type="checkbox" checked={f.seed_deductions} onChange={(e) => set("seed_deductions", e.target.checked)} />
              Seed standard owner-operator deductions (Escrow $100/wk to $2,500, Insurance $95/wk, ELD $35/wk, Maint reserve $0.08/mi — editable in Settlements)
            </label>
            {isAdmin && (
              <label className="small" style={{ gridColumn: "1 / -1", display: "flex", alignItems: "center", gap: 8 }}>
                <input type="checkbox" checked={f.create_invite} onChange={(e) => set("create_invite", e.target.checked)} />
                Generate Driver App sign-in invite link right away
              </label>
            )}
          </div>
        </section>
      </div>
    </form>
  );
}
