// Rate-con review screen: human checks the AI extraction, then creates the load or rejects.
// Usage: <RateConReview supabase={client} extractionId={id} onDone={(loadId) => ...} />
// Needs: storage bucket "documents" readable by staff (signed URL for the PDF preview).
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";

type Addr = { line1?: string | null; city?: string | null; state?: string | null; zip?: string | null };
type Stop = {
  type: "pickup" | "delivery"; name?: string | null; address?: Addr | null;
  appt_start?: string | null; appt_end?: string | null; ref_number?: string | null;
  contact_name?: string | null; contact_phone?: string | null; instructions?: string | null;
};
type Charge = { code?: string | null; description?: string | null; quantity?: number | null;
  unit_rate_cents?: number | null; amount_cents?: number | null };
type Result = {
  customer: { id?: string; name?: string | null; mc_number?: string | null; dot_number?: string | null;
    billing_email?: string | null; phone?: string | null; address?: Addr | null };
  customer_ref?: string | null; po_numbers?: string[]; equipment_type?: string | null;
  rate_basis?: string; rate_quantity?: number | null;
  linehaul_cents?: number | null; fuel_surcharge_cents?: number | null; total_rate_cents?: number | null;
  commodity?: string | null; weight_lbs?: number | null; pieces?: number | null; pallets?: number | null;
  temp_min_f?: number | null; temp_max_f?: number | null; hazmat?: boolean;
  loaded_miles?: number | null; notes?: string | null; driver_notes?: string | null;
  stops: Stop[]; charges: Charge[];
};
type Extraction = {
  id: string; status: string; result: Result | null; field_confidence: Record<string, number> | null;
  warnings: string[]; error: string | null; matched_customer_id: string | null;
  documents: { storage_path: string; file_name: string | null } | null;
};

const EQUIPMENT = ["dry_van", "reefer", "flatbed", "step_deck", "lowboy", "tanker", "power_only",
  "hotshot", "box_truck", "sprinter_van", "other"];
const LOW = 0.8;

const toDollars = (c?: number | null) => (c == null ? "" : (c / 100).toFixed(2));
const toCents = (s: string) => (s.trim() === "" ? null : Math.round(parseFloat(s.replace(/[$,]/g, "")) * 100));
const toNum = (s: string) => (s.trim() === "" ? null : Number(s));
// ISO with offset <-> <input type="datetime-local"> (shown in the browser's zone)
const isoToLocal = (iso?: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  return isNaN(+d) ? "" : new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const localToIso = (v: string) => (v ? new Date(v).toISOString() : null);

export default function RateConReview({ supabase, extractionId, onDone }: {
  supabase: SupabaseClient; extractionId: string; onDone?: (loadId: string | null) => void;
}) {
  const [ex, setEx] = useState<Extraction | null>(null);
  const [r, setR] = useState<Result | null>(null);
  const [pdfUrl, setPdfUrl] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();

  useEffect(() => {
    (async () => {
      const { data, error } = await supabase.from("document_extractions")
        .select("id,status,result,field_confidence,warnings,error,matched_customer_id,documents(storage_path,file_name)")
        .eq("id", extractionId).single();
      if (error) return setErr(error.message);
      const e = data as unknown as Extraction;
      setEx(e);
      if (e.result) {
        const res = structuredClone(e.result);
        if (e.matched_customer_id) res.customer = { ...res.customer, id: e.matched_customer_id };
        res.stops ??= []; res.charges ??= [];
        setR(res);
      }
      if (e.documents) {
        const { data: s } = await supabase.storage.from("documents").createSignedUrl(e.documents.storage_path, 600);
        setPdfUrl(s?.signedUrl);
      }
    })();
  }, [supabase, extractionId]);

  const conf = ex?.field_confidence ?? {};
  const set = (patch: Partial<Result>) => setR((p) => (p ? { ...p, ...patch } : p));
  const setStop = (i: number, patch: Partial<Stop>) =>
    setR((p) => p && { ...p, stops: p.stops.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const setCharge = (i: number, patch: Partial<Charge>) =>
    setR((p) => p && { ...p, charges: p.charges.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const move = (i: number, d: -1 | 1) => setR((p) => {
    if (!p || i + d < 0 || i + d >= p.stops.length) return p;
    const s = [...p.stops]; [s[i], s[i + d]] = [s[i + d], s[i]]; return { ...p, stops: s };
  });

  const problems = useMemo(() => {
    if (!r) return [];
    const out: string[] = [];
    if (!r.customer?.id && !r.customer?.name) out.push("Customer name required");
    if (r.linehaul_cents == null || r.linehaul_cents < 0) out.push("Linehaul required");
    if (!r.stops.some((s) => s.type === "pickup")) out.push("Need a pickup stop");
    if (!r.stops.some((s) => s.type === "delivery")) out.push("Need a delivery stop");
    return out;
  }, [r]);

  const total = r ? (r.linehaul_cents ?? 0) + (r.fuel_surcharge_cents ?? 0)
    + r.charges.reduce((s, c) => s + (c.amount_cents ?? Math.round((c.quantity ?? 1) * (c.unit_rate_cents ?? 0))), 0) : 0;

  async function accept() {
    if (!r || problems.length) return;
    setBusy(true); setErr(undefined);
    const { data, error } = await supabase.rpc("create_load_from_extraction", { p_extraction: extractionId, p_result: r });
    setBusy(false);
    if (error) return setErr(error.message);
    onDone?.(data as string);
  }
  async function reject() {
    const reason = window.prompt("Reason for rejecting (optional)") ?? undefined;
    setBusy(true); setErr(undefined);
    const { error } = await supabase.rpc("reject_extraction", { p_extraction: extractionId, p_reason: reason || null });
    setBusy(false);
    if (error) return setErr(error.message);
    onDone?.(null);
  }

  if (err && !ex) return <p className="rc-err">{err}</p>;
  if (!ex) return <p>Loading…</p>;
  if (ex.status !== "needs_review" || !r) {
    return <div className="rc"><p>Extraction is <b>{ex.status}</b>{ex.error ? `: ${ex.error}` : ""}.</p>
      {ex.status === "failed" && <button onClick={reject} disabled={busy}>Dismiss</button>}</div>;
  }

  const txt = (v: string | null | undefined, on: (s: string | null) => void) =>
    <input value={v ?? ""} onChange={(e) => on(e.target.value || null)} />;

  return (
    <div className="rc">
      <style>{CSS}</style>
      <div className="rc-pdf">{pdfUrl ? <iframe src={pdfUrl} title="Rate confirmation" /> : <p>No preview</p>}</div>
      <div className="rc-form">
        <h2>Review rate confirmation</h2>
        {ex.warnings.length > 0 && <ul className="rc-warn">{ex.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}

        <fieldset><legend>Customer {r.customer.id ? <em>(matched existing)</em> : <em>(will be created)</em>}</legend>
          <F conf={conf} label="Name" k="customer.name">{txt(r.customer.name, (v) => set({ customer: { ...r.customer, name: v } }))}</F>
          <F conf={conf} label="MC #" k="customer.mc_number">{txt(r.customer.mc_number, (v) =>
            set({ customer: { ...r.customer, mc_number: v, id: undefined } }))}</F>
          <F conf={conf} label="Billing email" k="customer.billing_email">{txt(r.customer.billing_email, (v) =>
            set({ customer: { ...r.customer, billing_email: v } }))}</F>
          <F conf={conf} label="Load / ref #" k="customer_ref">{txt(r.customer_ref, (v) => set({ customer_ref: v }))}</F>
          <F conf={conf} label="PO #s (comma)" k="po_numbers">
            <input value={(r.po_numbers ?? []).join(", ")}
              onChange={(e) => set({ po_numbers: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })} /></F>
        </fieldset>

        <fieldset><legend>Rate</legend>
          <F conf={conf} label="Linehaul $" k="linehaul_cents"><input inputMode="decimal" defaultValue={toDollars(r.linehaul_cents)}
            onBlur={(e) => set({ linehaul_cents: toCents(e.target.value) })} /></F>
          <F conf={conf} label="Fuel $" k="fuel_surcharge_cents"><input inputMode="decimal" defaultValue={toDollars(r.fuel_surcharge_cents)}
            onBlur={(e) => set({ fuel_surcharge_cents: toCents(e.target.value) })} /></F>
          <F conf={conf} label="Basis" k="rate_basis"><select value={r.rate_basis ?? "flat"} onChange={(e) => set({ rate_basis: e.target.value })}>
            {["flat", "per_loaded_mile", "per_cwt", "per_ton"].map((b) => <option key={b}>{b}</option>)}</select></F>
          <F conf={conf} label="Loaded miles" k="loaded_miles"><input inputMode="decimal" value={r.loaded_miles ?? ""}
            onChange={(e) => set({ loaded_miles: toNum(e.target.value) })} /></F>
          <p className="rc-total">Total ${toDollars(total)}
            {r.total_rate_cents != null && r.total_rate_cents !== total &&
              <span className="rc-lowtxt"> — rate con says ${toDollars(r.total_rate_cents)}</span>}</p>
        </fieldset>

        <fieldset><legend>Freight</legend>
          <F conf={conf} label="Equipment" k="equipment_type"><select value={r.equipment_type ?? ""}
            onChange={(e) => set({ equipment_type: e.target.value || null })}>
            <option value="">—</option>{EQUIPMENT.map((x) => <option key={x}>{x}</option>)}</select></F>
          <F conf={conf} label="Commodity" k="commodity">{txt(r.commodity, (v) => set({ commodity: v }))}</F>
          <F conf={conf} label="Weight lbs" k="weight_lbs"><input inputMode="numeric" value={r.weight_lbs ?? ""}
            onChange={(e) => set({ weight_lbs: toNum(e.target.value) })} /></F>
          <F conf={conf} label="Temp min/max °F" k="temp_min_f"><span className="rc-row">
            <input value={r.temp_min_f ?? ""} onChange={(e) => set({ temp_min_f: toNum(e.target.value) })} />
            <input value={r.temp_max_f ?? ""} onChange={(e) => set({ temp_max_f: toNum(e.target.value) })} /></span></F>
          <F conf={conf} label="Hazmat"><input type="checkbox" checked={!!r.hazmat} onChange={(e) => set({ hazmat: e.target.checked })} /></F>
        </fieldset>

        <fieldset><legend>Stops</legend>
          {r.stops.map((s, i) => (
            <div key={i} className="rc-stop">
              <div className="rc-row">
                <b>{i + 1}.</b>
                <select value={s.type} onChange={(e) => setStop(i, { type: e.target.value as Stop["type"] })}>
                  <option>pickup</option><option>delivery</option></select>
                <button onClick={() => move(i, -1)} aria-label="Move up">↑</button>
                <button onClick={() => move(i, 1)} aria-label="Move down">↓</button>
                <button onClick={() => set({ stops: r.stops.filter((_, j) => j !== i) })}>Remove</button>
              </div>
              <F conf={conf} label="Facility" k={`stops[${i}].name`}>{txt(s.name, (v) => setStop(i, { name: v }))}</F>
              <F conf={conf} label="Address" k={`stops[${i}].address`}><span className="rc-row">
                {(["line1", "city", "state", "zip"] as const).map((f) => (
                  <input key={f} placeholder={f} value={s.address?.[f] ?? ""}
                    onChange={(e) => setStop(i, { address: { ...s.address, [f]: e.target.value || null } })} />))}
              </span></F>
              <F conf={conf} label="Appt start" k={`stops[${i}].appt_start`}><input type="datetime-local" value={isoToLocal(s.appt_start)}
                onChange={(e) => setStop(i, { appt_start: localToIso(e.target.value) })} /></F>
              <F conf={conf} label="Appt end" k={`stops[${i}].appt_end`}><input type="datetime-local" value={isoToLocal(s.appt_end)}
                onChange={(e) => setStop(i, { appt_end: localToIso(e.target.value) })} /></F>
              <F conf={conf} label="Ref #" k={`stops[${i}].ref_number`}>{txt(s.ref_number, (v) => setStop(i, { ref_number: v }))}</F>
              <F conf={conf} label="Instructions">{txt(s.instructions, (v) => setStop(i, { instructions: v }))}</F>
            </div>
          ))}
          <button onClick={() => set({ stops: [...r.stops, { type: "delivery" }] })}>+ Add stop</button>
        </fieldset>

        <fieldset><legend>Accessorials</legend>
          {r.charges.map((c, i) => (
            <div key={i} className="rc-row">
              <input placeholder="CODE" value={c.code ?? ""} onChange={(e) => setCharge(i, { code: e.target.value.toUpperCase() })} />
              <input placeholder="Description" value={c.description ?? ""} onChange={(e) => setCharge(i, { description: e.target.value })} />
              <input placeholder="Amount $" defaultValue={toDollars(c.amount_cents ?? (c.unit_rate_cents != null
                ? Math.round((c.quantity ?? 1) * c.unit_rate_cents) : null))}
                onBlur={(e) => setCharge(i, { amount_cents: toCents(e.target.value), quantity: 1,
                  unit_rate_cents: toCents(e.target.value) })} />
              <button onClick={() => set({ charges: r.charges.filter((_, j) => j !== i) })}>×</button>
            </div>
          ))}
          <button onClick={() => set({ charges: [...r.charges, { code: "OTHER", quantity: 1 }] })}>+ Add charge</button>
        </fieldset>

        <F conf={conf} label="Driver notes">{txt(r.driver_notes, (v) => set({ driver_notes: v }))}</F>

        {problems.length > 0 && <ul className="rc-err">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
        {err && <p className="rc-err">{err}</p>}
        <div className="rc-row rc-actions">
          <button className="rc-primary" onClick={accept} disabled={busy || problems.length > 0}>Create load</button>
          <button onClick={reject} disabled={busy}>Reject</button>
        </div>
      </div>
    </div>
  );
}

// Top-level so inputs keep focus (a component defined inside render remounts every keystroke).
function F({ label, k, conf, children }: {
  label: string; k?: string; conf: Record<string, number>; children: ReactNode;
}) {
  const isLow = !!k && conf[k] != null && conf[k] < LOW;
  return (
    <label className={"rc-f" + (isLow ? " rc-low" : "")}
      title={k && conf[k] != null ? `AI confidence ${Math.round(conf[k] * 100)}%` : undefined}>
      <span>{label}{isLow ? " ⚠" : ""}</span>{children}
    </label>
  );
}

const CSS = `
.rc{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:16px;height:100%}
@media (max-width:900px){.rc{grid-template-columns:1fr}.rc-pdf{height:60vh}}
.rc-pdf iframe{width:100%;height:100%;min-height:80vh;border:1px solid var(--color-rule);border-radius:var(--radius-inner);background:var(--color-sheet)}
.rc-form{overflow:auto;padding-right:8px}
.rc fieldset{border:1px solid var(--color-rule);border-radius:var(--radius-inner);background:var(--color-sheet);margin:0 0 12px;padding:8px 12px}
.rc legend{font-weight:600;color:var(--navy-900);padding:0 4px}
.rc-f{display:grid;grid-template-columns:140px 1fr;align-items:center;gap:8px;margin:4px 0}
.rc-f input:not([type=checkbox]),.rc-f select{width:100%;box-sizing:border-box}
.rc-low input,.rc-low select{background:var(--warn-soft);border-color:var(--warn-line)}
.rc-low span,.rc-lowtxt{color:var(--warn-ink)}
.rc-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.rc-row input{flex:1;min-width:60px}
.rc-stop{border-top:1px dashed var(--color-rule);padding-top:6px;margin-top:6px}
.rc-warn{background:var(--warn-soft);border-radius:var(--radius-inner);padding:8px 8px 8px 24px;margin:0 0 12px}
.rc-err{color:var(--money-out)}
.rc-total{font-weight:600}
.rc-actions{position:sticky;bottom:0;background:var(--color-paper);padding:8px 0}
.rc-primary{font-weight:600}
`;
