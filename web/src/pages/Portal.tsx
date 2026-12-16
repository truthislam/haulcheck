import { useEffect, useState } from "react";
import { isDemo, sb } from "../supabase";
import { fmtDate, fmtDateTime, fmtMoney } from "../lib/format";
import Mark from "../Mark";

type PortalData = {
  expires_at: string;
  carrier: {
    name: string | null; legal_name: string | null; mc_number: string | null;
    dot_number: string | null; email: string | null; phone: string | null;
    settings?: { branding?: { remit_to?: string; invoice_footer?: string } };
  };
  customer: { id: string; name: string; reminders_opted_out?: boolean };
  invoices: {
    id: string; number: string; status: string; issued_on: string; due_on: string;
    total_cents: number; paid_cents: number; balance_cents: number; factored: boolean;
    notes: string | null;
    lines: { description: string; quantity: number; unit_cents: number; amount_cents: number }[];
  }[];
  loads: {
    id: string; load_number: string; customer_ref: string | null; status: string;
    billing_status: string; earned_on: string | null; docs_on_file: string[];
    stops: { seq: number; type: string; city: string | null; state: string | null; appt_start: string | null; arrived_at: string | null; departed_at: string | null }[];
  }[];
};

function printPortalInvoice(carrier: PortalData["carrier"], custName: string, inv: PortalData["invoices"][number]) {
  const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Invoice ${esc(inv.number)}</title>
  <style>body{font-family:system-ui,sans-serif;padding:32px;color:#0A2342}table{width:100%;border-collapse:collapse;margin-top:16px}th,td{padding:8px;border-bottom:1px solid #e4e9f0;text-align:left}th.n,td.n{text-align:right}</style>
  </head><body>
  <h1>${esc(carrier.legal_name || carrier.name)}</h1>
  <p>MC ${esc(carrier.mc_number || "")} · DOT ${esc(carrier.dot_number || "")} · ${esc(carrier.email || "")}</p>
  <hr/>
  <h2>Invoice ${esc(inv.number)} — ${esc(custName)}</h2>
  <p>Issued: ${esc(fmtDate(inv.issued_on))} · Due: ${esc(fmtDate(inv.due_on))} · Status: ${esc(inv.status.toUpperCase())}</p>
  <table><thead><tr><th>Description</th><th class="n">Qty</th><th class="n">Unit</th><th class="n">Amount</th></tr></thead>
  <tbody>${(inv.lines ?? []).map((l) => `<tr><td>${esc(l.description)}</td><td class="n">${esc(l.quantity)}</td><td class="n">${esc(fmtMoney(l.unit_cents))}</td><td class="n">${esc(fmtMoney(l.amount_cents))}</td></tr>`).join("")}
  <tr><th colspan="3">Balance Due</th><th class="n">${esc(fmtMoney(inv.balance_cents))}</th></tr></tbody></table>
  <p>${esc(carrier.settings?.branding?.remit_to || "")}</p>
  <script>window.print();</script></body></html>`;
  const w = window.open("", "_blank");
  if (w) { w.document.open(); w.document.write(html); w.document.close(); }
}

export default function Portal({ token, autoOptOut }: { token: string | null; autoOptOut?: boolean }) {
  const [data, setData] = useState<PortalData | null>(null);
  const [err, setErr] = useState("");
  const [tab, setTab] = useState<"invoices" | "loads">("invoices");
  const [optMsg, setOptMsg] = useState("");

  useEffect(() => {
    if (!token) { setErr("Portal token is missing."); return; }
    sb.rpc("public_portal", { p_token: token }).then(async ({ data: d, error }) => {
      if (error) { setErr(error.message); return; }
      const p = d as PortalData;
      setData(p);
      if (autoOptOut && !p.customer.reminders_opted_out) {
        const { error: oErr } = await sb.rpc("public_opt_out_reminders", { p_token: token });
        if (!oErr) {
          setOptMsg("Automated payment reminders have been paused for your account.");
          setData((cur) => cur ? { ...cur, customer: { ...cur.customer, reminders_opted_out: true } } : cur);
        }
      }
    });
  }, [token, autoOptOut]);

  async function toggleOptOut() {
    if (!token) return;
    const { error: oErr } = await sb.rpc("public_opt_out_reminders", { p_token: token });
    if (oErr) return setOptMsg(oErr.message);
    setOptMsg("Automated payment reminders opted out.");
    setData((cur) => cur ? { ...cur, customer: { ...cur.customer, reminders_opted_out: true } } : cur);
  }

  return (
    <div className="pub">
      <header className="pub-head">
        <Mark href={isDemo ? "../" : "#/"} />
        <div className="row-btns">
          {data?.carrier && (
            <span className="muted small">
              {data.carrier.name}
              {data.carrier.mc_number ? ` · MC ${data.carrier.mc_number}` : ""}
              {data.carrier.phone ? ` · ${data.carrier.phone}` : ""}
            </span>
          )}
          {isDemo && (
            <>
              <a className="btn small" href="../portal.html">Portal gateway</a>
              <a className="btn pri small" href="#/ops">Operator dashboard</a>
            </>
          )}
        </div>
      </header>
      <main className="pub-main" style={{ maxWidth: 920 }}>
        {err ? (
          <div className="card"><h1>Portal Unavailable</h1><p className="muted">{err}</p></div>
        ) : !data ? (
          <p className="muted">Loading customer portal…</p>
        ) : (
          <>
            <div className="card">
              <div className="head" style={{ marginBottom: 0 }}>
                <div>
                  <span className="dv-kicker">Customer Self-Service Portal</span>
                  <h1>{data.customer.name}</h1>
                  <p className="muted small">Access open invoices, freight bills, load statuses and required POD/BOL status. Link valid until {fmtDate(data.expires_at)}.</p>
                </div>
                <div className="acts">
                  <button type="button" className="btn" aria-pressed={tab === "invoices"} onClick={() => setTab("invoices")}>
                    Invoices ({data.invoices.length})
                  </button>
                  <button type="button" className="btn" aria-pressed={tab === "loads"} onClick={() => setTab("loads")}>
                    Loads ({data.loads.length})
                  </button>
                </div>
              </div>
              {optMsg && <p className="ok small" style={{ marginTop: 10 }}>{optMsg}</p>}
            </div>

            {tab === "invoices" ? (
              <div className="card">
                <h2>Invoices &amp; Statements</h2>
                {!data.invoices.length ? <p className="muted">No invoices found.</p> : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr><th>Invoice #</th><th>Issued</th><th>Due</th><th>Status</th><th className="num">Total</th><th className="num">Balance</th><th>Actions</th></tr>
                      </thead>
                      <tbody>
                        {data.invoices.map((i) => (
                          <tr key={i.id}>
                            <td><b>{i.number}</b>{i.factored && <span className="pill" style={{ marginLeft: 6 }}>Factored</span>}</td>
                            <td>{fmtDate(i.issued_on)}</td>
                            <td>{fmtDate(i.due_on)}</td>
                            <td><span className="pill">{i.status.replace(/_/g, " ")}</span></td>
                            <td className="num">{fmtMoney(i.total_cents)}</td>
                            <td className="num"><b>{fmtMoney(i.balance_cents)}</b></td>
                            <td>
                              <button type="button" className="btn small" onClick={() => printPortalInvoice(data.carrier, data.customer.name, i)}>Print PDF</button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ) : (
              <div className="card">
                <h2>Recent Shipments &amp; Paperwork</h2>
                {!data.loads.length ? <p className="muted">No loads found.</p> : (
                  <div className="stack">
                    {data.loads.map((l) => (
                      <div key={l.id} className="box" style={{ padding: 12, borderRadius: 10, border: "1px solid var(--color-rule)" }}>
                        <div className="dv-row">
                          <div>
                            <b>{l.load_number}</b>{l.customer_ref ? ` · Ref ${l.customer_ref}` : ""}
                            <div className="muted small">
                              {(l.stops ?? []).map((s) => `${s.city || ""}${s.state ? ", " + s.state : ""}`).filter(Boolean).join(" → ")}
                            </div>
                          </div>
                          <span className="pill">{l.status.replace(/_/g, " ")}</span>
                        </div>
                        <div className="small muted" style={{ marginTop: 6 }}>
                          Docs on file: {(l.docs_on_file ?? []).length ? l.docs_on_file.map((d) => d.toUpperCase()).join(", ") : "None yet"}
                          {l.stops?.[0]?.appt_start ? ` · Pickup ${fmtDateTime(l.stops[0].appt_start)}` : ""}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="card" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
              <span className="small muted">
                {data.customer.reminders_opted_out
                  ? "Automated invoice reminders are paused for this account."
                  : "Receiving automated invoice reminder emails."}
              </span>
              {!data.customer.reminders_opted_out && (
                <button type="button" className="link small" onClick={toggleOptOut}>Opt out of automated payment reminders</button>
              )}
            </div>
          </>
        )}
      </main>
    </div>
  );
}
