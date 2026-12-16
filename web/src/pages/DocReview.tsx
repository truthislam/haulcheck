import { useEffect, useState } from "react";
import { sb } from "../supabase";
import { fmtDate } from "../lib/format";

type Props = {
  org: string;
  id: string;
  say: (s: string) => void;
  onDone: (route?: string) => void;
};

export default function DocReview({ org, id, say, onDone }: Props) {
  const [ex, setEx] = useState<any>(null);
  const [form, setForm] = useState<any>({});
  const [trucks, setTrucks] = useState<any[]>([]);
  const [assets, setAssets] = useState<any[]>([]);
  const [drivers, setDrivers] = useState<any[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [docUrl, setDocUrl] = useState<string>("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    Promise.all([
      sb.from("document_extractions").select("*, documents(file_name, storage_path, mime_type)").eq("id", id).single(),
      sb.from("assets").select("id, unit_number, kind, odometer_miles").eq("org_id", org).is("archived_at", null).order("unit_number"),
      sb.from("drivers").select("id, first_name, last_name").eq("org_id", org).is("archived_at", null).order("first_name"),
      sb.from("customers").select("id, name, is_factoring_company").eq("org_id", org).is("archived_at", null).order("name"),
    ]).then(async ([e, a, d, c]) => {
      if (e.data) {
        setEx(e.data);
        setForm(structuredClone(e.data.result ?? {}));
        const path = (e.data as any).documents?.storage_path;
        if (path) {
          const { data: u } = await sb.storage.from("documents").createSignedUrl(path, 3600);
          if (u?.signedUrl) setDocUrl(u.signedUrl);
        }
      }
      const allAssets = a.data ?? [];
      setAssets(allAssets);
      setTrucks(allAssets.filter((x: any) => x.kind === "truck"));
      setDrivers(d.data ?? []);
      setCustomers(c.data ?? []);
    });
  }, [id, org]);

  if (!ex) return <p className="muted pad">Loading document review…</p>;

  const conf: Record<string, number> = ex.field_confidence ?? {};
  const clsConf = (k: string) => (conf[k] != null && conf[k] < 0.8 ? "low-conf" : "");
  const setF = (k: string, v: any) => setForm((cur: any) => ({ ...cur, [k]: v }));

  async function save() {
    setBusy(true);
    try {
      let rpc = "accept_expense_extraction";
      let dest = "#/expenses";
      if (ex.kind === "fuel_receipt" || ex.kind === "fuel_statement") { rpc = "accept_fuel_extraction"; dest = "#/fuel"; }
      else if (ex.kind === "compliance_doc") { rpc = "accept_compliance_extraction"; dest = "#/compliance"; }
      else if (ex.kind === "factoring_remittance") { rpc = "accept_remittance_extraction"; dest = "#/invoices"; }
      else if (ex.kind === "shop_invoice") { dest = "#/expenses?tab=work_orders"; }

      const { error } = await sb.rpc(rpc, { p_extraction: id, p_result: form });
      if (error) throw error;
      say("Saved to carrier ledger.");
      onDone(dest);
    } catch (e: any) {
      say(e?.message || "Failed to save extraction");
    } finally {
      setBusy(false);
    }
  }

  async function reject() {
    await sb.rpc("reject_extraction", { p_extraction: id, p_reason: "Discarded by user" });
    say("Extraction discarded.");
    onDone("#/inbox");
  }

  const labelMap: Record<string, string> = {
    fuel_receipt: "Fuel Receipt",
    fuel_statement: "Fuel Card Statement",
    expense_receipt: "Expense Receipt",
    shop_invoice: "Shop Repair Invoice",
    compliance_doc: "Compliance / Credential",
    factoring_remittance: "Factoring Remittance",
  };

  return (
    <div className="stack">
      <div className="head">
        <div>
          <h1>Review {labelMap[ex.kind] || ex.kind}</h1>
          <p className="muted">{(ex as any).documents?.file_name} · Uploaded {fmtDate(ex.created_at)}</p>
        </div>
        <div className="acts">
          <button type="button" className="btn" onClick={reject}>Discard</button>
          <a className="btn" href="#/inbox">Back to Inbox</a>
        </div>
      </div>

      {!!ex.warnings?.length && (
        <div className="card bar-warn">
          <div>
            <strong>AI Review Notes</strong>
            <ul style={{ margin: "4px 0 0 18px" }}>{ex.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>
          </div>
        </div>
      )}

      <div className="split-2">
        <section className="card stack">
          {(ex.kind === "fuel_receipt" || ex.kind === "fuel_statement") && (
            <>
              <label>Truck
                <select value={form.truck_id || ""} onChange={(e) => setF("truck_id", e.target.value)}>
                  <option value="">Select truck…</option>
                  {trucks.map((t) => <option key={t.id} value={t.id}>Unit {t.unit_number}</option>)}
                </select>
              </label>
              {Array.isArray(form.rows) ? (
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>Vendor</th><th>State</th><th className="num">Gallons</th><th className="num">Total ($)</th></tr></thead>
                    <tbody>
                      {form.rows.map((r: any, i: number) => (
                        <tr key={i}>
                          <td><input value={r.vendor || ""} onChange={(e) => { const next = [...form.rows]; next[i] = { ...r, vendor: e.target.value }; setF("rows", next); }} /></td>
                          <td><input style={{ width: 54 }} value={r.state || ""} onChange={(e) => { const next = [...form.rows]; next[i] = { ...r, state: e.target.value.toUpperCase() }; setF("rows", next); }} /></td>
                          <td className="num"><input type="number" step="0.01" style={{ width: 90 }} value={r.gallons ?? 0} onChange={(e) => { const next = [...form.rows]; next[i] = { ...r, gallons: Number(e.target.value) }; setF("rows", next); }} /></td>
                          <td className="num"><input type="number" step="0.01" style={{ width: 100 }} value={((r.total_cents ?? 0) / 100).toFixed(2)} onChange={(e) => { const next = [...form.rows]; next[i] = { ...r, total_cents: Math.round(Number(e.target.value) * 100) }; setF("rows", next); }} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="grid-2">
                  <label>Vendor <input className={clsConf("vendor")} value={form.vendor || ""} onChange={(e) => setF("vendor", e.target.value)} /></label>
                  <label>State (2-letter) <input className={clsConf("state")} maxLength={2} value={form.state || ""} onChange={(e) => setF("state", e.target.value.toUpperCase())} /></label>
                  <label>City <input value={form.city || ""} onChange={(e) => setF("city", e.target.value)} /></label>
                  <label>Gallons <input className={clsConf("gallons")} type="number" step="0.01" value={form.gallons ?? 0} onChange={(e) => setF("gallons", Number(e.target.value))} /></label>
                  <label>Total ($) <input className={clsConf("total_cents")} type="number" step="0.01" value={((form.total_cents ?? 0) / 100).toFixed(2)} onChange={(e) => setF("total_cents", Math.round(Number(e.target.value) * 100))} /></label>
                  <label>Odometer <input className={clsConf("odometer")} type="number" value={form.odometer ?? ""} onChange={(e) => setF("odometer", e.target.value ? Number(e.target.value) : null)} /></label>
                </div>
              )}
            </>
          )}

          {ex.kind === "shop_invoice" && (
            <div className="grid-2">
              <label>Truck / Trailer
                <select value={form.asset_id || ""} onChange={(e) => setF("asset_id", e.target.value)}>
                  <option value="">Select unit…</option>
                  {assets.map((a) => <option key={a.id} value={a.id}>{a.kind} {a.unit_number}</option>)}
                </select>
              </label>
              <label>Shop Vendor <input value={form.vendor || ""} onChange={(e) => setF("vendor", e.target.value)} /></label>
              <label>Date <input type="date" value={form.date || ""} onChange={(e) => setF("date", e.target.value)} /></label>
              <label>Odometer <input type="number" value={form.odometer_miles ?? ""} onChange={(e) => setF("odometer_miles", e.target.value ? Number(e.target.value) : null)} /></label>
              <label>Labor ($) <input type="number" step="0.01" value={((form.labor_cents ?? 0) / 100).toFixed(2)} onChange={(e) => setF("labor_cents", Math.round(Number(e.target.value) * 100))} /></label>
              <label>Parts ($) <input type="number" step="0.01" value={((form.parts_cents ?? 0) / 100).toFixed(2)} onChange={(e) => setF("parts_cents", Math.round(Number(e.target.value) * 100))} /></label>
              <label>Other / Shop Supplies ($) <input type="number" step="0.01" value={((form.other_cents ?? 0) / 100).toFixed(2)} onChange={(e) => setF("other_cents", Math.round(Number(e.target.value) * 100))} /></label>
              <label>Description <input value={form.description || ""} onChange={(e) => setF("description", e.target.value)} /></label>
            </div>
          )}

          {ex.kind === "expense_receipt" && (
            <div className="grid-2">
              <label>Category
                <select value={form.category || "other"} onChange={(e) => setF("category", e.target.value)}>
                  {["lumper", "tolls", "scale", "permits", "repairs", "tires", "other"].map((k) => <option key={k} value={k}>{k}</option>)}
                </select>
              </label>
              <label>Vendor <input value={form.vendor || ""} onChange={(e) => setF("vendor", e.target.value)} /></label>
              <label>Date <input type="date" value={form.spent_on || ""} onChange={(e) => setF("spent_on", e.target.value)} /></label>
              <label>Total ($) <input type="number" step="0.01" value={((form.total_cents ?? 0) / 100).toFixed(2)} onChange={(e) => setF("total_cents", Math.round(Number(e.target.value) * 100))} /></label>
              <label>Truck (optional)
                <select value={form.asset_id || ""} onChange={(e) => setF("asset_id", e.target.value || null)}>
                  <option value="">None</option>
                  {assets.map((a) => <option key={a.id} value={a.id}>{a.kind} {a.unit_number}</option>)}
                </select>
              </label>
              <label>Driver (optional)
                <select value={form.driver_id || ""} onChange={(e) => setF("driver_id", e.target.value || null)}>
                  <option value="">None</option>
                  {drivers.map((d) => <option key={d.id} value={d.id}>{d.first_name} {d.last_name}</option>)}
                </select>
              </label>
            </div>
          )}

          {ex.kind === "compliance_doc" && (
            <div className="grid-2">
              <label>Document Type
                <select value={form.doc_kind || "custom"} onChange={(e) => setF("doc_kind", e.target.value)}>
                  {["cdl", "medical_card", "twic", "hazmat", "registration", "insurance", "annual_inspection", "custom"].map((k) => <option key={k} value={k}>{k.replace(/_/g, " ")}</option>)}
                </select>
              </label>
              <label>Expires On <input className={clsConf("expires_on")} type="date" value={form.expires_on || ""} onChange={(e) => setF("expires_on", e.target.value)} /></label>
              <label>Driver
                <select value={form.driver_id || ""} onChange={(e) => setF("driver_id", e.target.value || null)}>
                  <option value="">Not driver-specific</option>
                  {drivers.map((d) => <option key={d.id} value={d.id}>{d.first_name} {d.last_name}</option>)}
                </select>
              </label>
              <label>Truck / Trailer
                <select value={form.asset_id || ""} onChange={(e) => setF("asset_id", e.target.value || null)}>
                  <option value="">Not unit-specific</option>
                  {assets.map((a) => <option key={a.id} value={a.id}>{a.kind} {a.unit_number}</option>)}
                </select>
              </label>
              <label>Credential / Policy # <input value={form.identifier || ""} onChange={(e) => setF("identifier", e.target.value)} /></label>
              <label>Notes <input value={form.notes || ""} onChange={(e) => setF("notes", e.target.value)} /></label>
            </div>
          )}

          {ex.kind === "factoring_remittance" && (
            <div className="grid-2">
              <label>Factoring Co / Customer
                <select value={form.customer_id || ""} onChange={(e) => setF("customer_id", e.target.value)}>
                  <option value="">Select…</option>
                  {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
              <label>Received On <input type="date" value={form.received_on || ""} onChange={(e) => setF("received_on", e.target.value)} /></label>
              <label>Wire / Ref # <input value={form.reference || ""} onChange={(e) => setF("reference", e.target.value)} /></label>
              <label>Gross ($) <input type="number" step="0.01" value={((form.gross_cents ?? 0) / 100).toFixed(2)} onChange={(e) => setF("gross_cents", Math.round(Number(e.target.value) * 100))} /></label>
              <label>Fee ($) <input type="number" step="0.01" value={((form.fee_cents ?? 0) / 100).toFixed(2)} onChange={(e) => setF("fee_cents", Math.round(Number(e.target.value) * 100))} /></label>
              <label>Reserve Held ($) <input type="number" step="0.01" value={((form.reserve_cents ?? 0) / 100).toFixed(2)} onChange={(e) => setF("reserve_cents", Math.round(Number(e.target.value) * 100))} /></label>
            </div>
          )}

          <div className="row-btns">
            <button type="button" className="btn pri" disabled={busy} onClick={save}>{busy ? "Saving…" : "Approve & Save"}</button>
          </div>
        </section>

        <section className="card">
          <h2>Source Document</h2>
          {docUrl ? (
            <iframe title="Document preview" src={docUrl} style={{ width: "100%", height: 480, border: "1px solid var(--color-rule)", borderRadius: 8 }} />
          ) : <p className="muted">Preview loading…</p>}
        </section>
      </div>
    </div>
  );
}
