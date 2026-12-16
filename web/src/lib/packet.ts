import { fmtDate, fmtMoney } from "./format";
import { isDemo, sb } from "../supabase";

type PacketDoc = { type: string; file_name?: string; storage_path?: string; created_at?: string };
type PacketStop = { seq: number; type: string; name?: string | null; address?: any; appt_start?: string | null; arrived_at?: string | null; departed_at?: string | null };

function esc(v: unknown): string {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtAddr(a: any): string {
  if (!a) return "";
  return [a.line1, [a.city, a.state, a.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
}

async function resolveDocLinks(docs: PacketDoc[]) {
  const out: (PacketDoc & { url?: string })[] = [];
  for (const d of docs) {
    if (!d.storage_path || isDemo) {
      out.push({ ...d });
      continue;
    }
    const { data } = await sb.storage.from("documents").createSignedUrl(d.storage_path, 3600);
    out.push({ ...d, url: data?.signedUrl });
  }
  return out;
}

export async function openInvoicePacket(orgId: string, invoiceId: string) {
  const [{ data: org }, { data: inv }, { data: lines }] = await Promise.all([
    sb.from("organizations").select("name, legal_name, mc_number, dot_number, email, phone, address, void_check_document_id, settings").eq("id", orgId).single(),
    sb.from("invoices").select("*, customers(name, mc_number, billing_email, address), factoring:customers!invoices_factored_with_id_fkey(name, billing_email, address)").eq("id", invoiceId).single(),
    sb.from("invoice_lines").select("*, loads(id, load_number, customer_ref, commodity, weight_lbs, loaded_miles)").eq("invoice_id", invoiceId),
  ]);
  if (!inv) return;

  const loadIds = [...new Set((lines ?? []).map((l: any) => l.load_id).filter(Boolean))];
  const [{ data: stops }, { data: docs }, { data: voidCheckDoc }] = await Promise.all([
    loadIds.length ? sb.from("load_stops").select("*").in("load_id", loadIds).order("seq") : Promise.resolve({ data: [] as any[] }),
    loadIds.length ? sb.from("documents").select("type, file_name, storage_path, load_id, created_at").in("load_id", loadIds) : Promise.resolve({ data: [] as any[] }),
    org?.void_check_document_id ? sb.from("documents").select("type, file_name, storage_path").eq("id", org.void_check_document_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);

  const docRows = await resolveDocLinks([...(docs ?? []), ...(voidCheckDoc ? [voidCheckDoc] : [])]);
  const carrierName = org?.legal_name || org?.name || "Carrier";
  const factoring = (inv as any).factoring || null;
  const remitText = factoring
    ? `REMIT PAYMENT TO FACTORING COMPANY: ${factoring.name}${factoring.address ? " · " + fmtAddr(factoring.address) : ""}`
    : org?.settings?.branding?.remit_to || `${carrierName}${org?.address ? " · " + fmtAddr(org.address) : ""}`;

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Invoice Packet ${esc(inv.number)}</title>
<style>
  @page { margin: 0.5in; size: letter; }
  body { font-family: system-ui, -apple-system, sans-serif; color: #0A2342; margin: 0; padding: 24px; background: #fff; font-size: 13px; line-height: 1.45; }
  .bar { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px solid #0A2342; padding-bottom: 14px; margin-bottom: 18px; }
  .tag { display: inline-block; background: #FFC857; color: #061629; font-weight: 700; padding: 3px 10px; border-radius: 999px; font-size: 11px; text-transform: uppercase; letter-spacing: .05em; }
  h1 { margin: 4px 0 0; font-size: 22px; }
  h2 { font-size: 14px; text-transform: uppercase; letter-spacing: .05em; color: #3D4D63; margin: 22px 0 8px; border-bottom: 1px solid #E4E9F0; padding-bottom: 4px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 16px; }
  .box { border: 1px solid #E4E9F0; border-radius: 8px; padding: 12px; background: #F6F8FB; }
  .remit { background: #FFF8E6; border: 1px solid #FFC857; border-radius: 8px; padding: 12px; margin-bottom: 16px; font-weight: 600; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid #E4E9F0; }
  th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; }
  .tot { font-size: 16px; font-weight: 700; background: #F1F5FA; }
  .actions { display: flex; gap: 10px; margin-bottom: 16px; }
  .btn { background: #0A2342; color: #fff; border: 0; border-radius: 6px; padding: 8px 14px; font-weight: 600; cursor: pointer; }
  @media print { .actions { display: none; } body { padding: 0; } }
</style></head><body>
<div class="actions"><button class="btn" onclick="window.print()">Print / Save as PDF Packet</button></div>
<div class="bar">
  <div>
    <span class="tag">${factoring ? "Factored Billing Packet" : "Carrier Billing Packet"}</span>
    <h1>${esc(carrierName)}</h1>
    <div>${[org?.mc_number ? `MC ${org.mc_number}` : "", org?.dot_number ? `DOT ${org.dot_number}` : "", org?.phone, org?.email].filter(Boolean).map(esc).join(" · ")}</div>
  </div>
  <div style="text-align:right">
    <div style="font-size:20px;font-weight:700">Invoice ${esc(inv.number)}</div>
    <div>Issued: ${esc(fmtDate(inv.issued_on))} · Due: ${esc(fmtDate(inv.due_on))}</div>
    <div>Status: <b>${esc(String(inv.status).toUpperCase())}</b></div>
  </div>
</div>
<div class="grid">
  <div class="box"><b>Bill To</b><br>${esc(inv.customers?.name)}<br>${esc(inv.customers?.mc_number || "")}<br>${esc(fmtAddr(inv.customers?.address))}<br>${esc(inv.customers?.billing_email || "")}</div>
  <div class="box"><b>Packet Contents Checklist</b><br>
    • Invoice ${esc(inv.number)} (${(lines ?? []).length} line item(s))<br>
    ${docRows.map((d) => `• ${esc(d.type.toUpperCase().replace(/_/g, " "))}: ${d.url ? `<a href="${esc(d.url)}" target="_blank">${esc(d.file_name || d.type)}</a>` : esc(d.file_name || "On file")}`).join("<br>")}
  </div>
</div>
<div class="remit">${esc(remitText)}${voidCheckDoc ? " · Voided Check On File (" + esc(voidCheckDoc.file_name) + ")" : ""}</div>
<h2>Invoice Line Items</h2>
<table>
  <thead><tr><th>Description</th><th class="num">Qty</th><th class="num">Unit</th><th class="num">Amount</th></tr></thead>
  <tbody>
    ${(lines ?? []).map((l: any) => `<tr><td>${esc(l.description)}</td><td class="num">${esc(l.quantity)}</td><td class="num">${esc(fmtMoney(l.unit_cents))}</td><td class="num">${esc(fmtMoney(l.amount_cents))}</td></tr>`).join("")}
    <tr class="tot"><td colspan="3">Balance Due</td><td class="num">${esc(fmtMoney(Math.max((inv.total_cents ?? 0) - (inv.paid_cents ?? 0), 0)))}</td></tr>
  </tbody>
</table>
${(stops ?? []).length ? `<h2>Attached Load Stops & Delivery Proof</h2>
<table><thead><tr><th>Stop</th><th>Type</th><th>Facility / Location</th><th>Scheduled</th><th>Arrived / Departed</th></tr></thead><tbody>
${(stops as PacketStop[]).map((s) => `<tr><td>#${s.seq}</td><td>${esc(s.type.toUpperCase())}</td><td><b>${esc(s.name || "")}</b> ${esc(fmtAddr(s.address))}</td><td>${esc(s.appt_start ? fmtDate(s.appt_start) : "—")}</td><td>${esc(s.departed_at ? fmtDate(s.departed_at) : s.arrived_at ? fmtDate(s.arrived_at) : "—")}</td></tr>`).join("")}
</tbody></table>` : ""}
${org?.settings?.branding?.invoice_footer ? `<p style="margin-top:24px;color:#5B6B80">${esc(org.settings.branding.invoice_footer)}</p>` : ""}
</body></html>`;

  const w = window.open("", "_blank");
  if (w) { w.document.open(); w.document.write(html); w.document.close(); }
}

export async function openCarrierRateConPacket(orgId: string, loadId: string) {
  const [{ data: org }, { data: load }, { data: stops }] = await Promise.all([
    sb.from("organizations").select("name, legal_name, mc_number, dot_number, email, phone, address").eq("id", orgId).single(),
    sb.from("loads").select("*, carriers(*), customers(name)").eq("id", loadId).single(),
    sb.from("load_stops").select("*").eq("load_id", loadId).order("seq"),
  ]);
  if (!load) return;

  const car = (load as any).carriers || {};
  const brokerName = org?.legal_name || org?.name || "Brokerage";
  const carLinehaul = Number(load.carrier_rate_cents ?? 0);
  const carFsc = Number(load.carrier_fsc_cents ?? 0);
  const carAcc = Number(load.carrier_accessorial_cents ?? 0);
  const carTotal = carLinehaul + carFsc + carAcc;
  const eq = String(load.equipment_type || "dry_van").replace(/_/g, " ").toUpperCase();

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Carrier Rate Confirmation ${esc(load.load_number)}</title>
<style>
  @page { margin: 0.5in; size: letter; }
  body { font-family: system-ui, -apple-system, sans-serif; color: #0A2342; margin: 0; padding: 24px; background: #fff; font-size: 13px; line-height: 1.45; }
  .bar { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px solid #0A2342; padding-bottom: 14px; margin-bottom: 18px; }
  .tag { display: inline-block; background: #FFC857; color: #061629; font-weight: 700; padding: 3px 10px; border-radius: 999px; font-size: 11px; text-transform: uppercase; letter-spacing: .05em; }
  h1 { margin: 4px 0 0; font-size: 22px; }
  h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .05em; color: #3D4D63; margin: 20px 0 8px; border-bottom: 1px solid #E4E9F0; padding-bottom: 4px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 14px; }
  .box { border: 1px solid #E4E9F0; border-radius: 8px; padding: 12px; background: #F6F8FB; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid #E4E9F0; vertical-align: top; }
  th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; }
  .tot { font-size: 15px; font-weight: 700; background: #FFF8E6; }
  .sig { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-top: 28px; }
  .sig-line { border-top: 1px solid #0A2342; padding-top: 6px; font-size: 12px; color: #526277; margin-top: 28px; }
  .actions { display: flex; gap: 10px; margin-bottom: 16px; }
  .btn { background: #0A2342; color: #fff; border: 0; border-radius: 6px; padding: 8px 14px; font-weight: 600; cursor: pointer; }
  @media print { .actions { display: none; } body { padding: 0; } }
</style></head><body>
<div class="actions"><button class="btn" onclick="window.print()">Print / Save Carrier Rate Con PDF</button></div>
<div class="bar">
  <div>
    <span class="tag">Carrier Rate Confirmation</span>
    <h1>${esc(brokerName)}</h1>
    <div>${[org?.mc_number ? `MC ${org.mc_number}` : "", org?.dot_number ? `DOT ${org.dot_number}` : "", org?.phone, org?.email].filter(Boolean).map(esc).join(" · ")}</div>
    ${org?.address ? `<div style="color:#526277">${esc(fmtAddr(org.address))}</div>` : ""}
  </div>
  <div style="text-align:right">
    <div style="font-size:20px;font-weight:700">Load ${esc(load.load_number)}</div>
    ${load.customer_ref ? `<div>Ref #: ${esc(load.customer_ref)}</div>` : ""}
    <div>Issued: ${esc(fmtDate(new Date().toISOString().slice(0, 10)))}</div>
    <div>Equipment: <b>${esc(eq)}</b></div>
  </div>
</div>

<div class="grid">
  <div class="box">
    <b>Contracted Carrier</b><br>
    <b>${esc(car.name || "Unassigned Carrier")}</b>${car.dba_name ? ` (${esc(car.dba_name)})` : ""}<br>
    ${[car.mc_number ? `MC ${car.mc_number}` : "", car.dot_number ? `DOT ${car.dot_number}` : ""].filter(Boolean).map(esc).join(" · ")}<br>
    ${car.dispatch_name ? `Dispatch: ${esc(car.dispatch_name)}<br>` : ""}
    ${[car.dispatch_phone || car.phone, car.dispatch_email || car.billing_email].filter(Boolean).map(esc).join(" · ")}<br>
    ${car.address ? esc(fmtAddr(car.address)) : ""}
  </div>
  <div class="box">
    <b>Freight &amp; Settlement Terms</b><br>
    Commodity: <b>${esc(load.commodity || "General Freight")}</b><br>
    Weight: ${esc(load.weight_lbs ? `${Number(load.weight_lbs).toLocaleString()} lbs` : "—")} · Loaded Miles: ${esc(load.loaded_miles ?? "—")}<br>
    ${load.temp_min_f != null || load.temp_max_f != null ? `Reefer Temp: ${esc(load.temp_min_f ?? "")}–${esc(load.temp_max_f ?? "")}°F<br>` : ""}
    ${load.hazmat ? `<b>HAZMAT REQUIRED</b><br>` : ""}
    Pay Terms: Net ${esc(car.payment_terms_days ?? 30)} days${car.quickpay_enabled ? ` · QuickPay available (${((Number(car.quickpay_fee_pct ?? 0)) * 100).toFixed(1)}% fee)` : ""}<br>
    ${car.factoring_company ? `Factoring: ${esc(car.factoring_company)}` : ""}
  </div>
</div>

<h2>Stop Schedule</h2>
<table>
  <thead><tr><th>#</th><th>Action</th><th>Facility &amp; Address</th><th>Appointment</th><th>Ref # / Notes</th></tr></thead>
  <tbody>
    ${(stops ?? []).map((s: any) => `<tr>
      <td>${esc(s.seq)}</td>
      <td><b>${esc(String(s.type).replace(/_/g, " ").toUpperCase())}</b></td>
      <td><b>${esc(s.name || "")}</b><br>${esc(fmtAddr(s.address))}${s.contact_name || s.contact_phone ? `<br><span style="color:#526277">${esc([s.contact_name, s.contact_phone].filter(Boolean).join(" · "))}</span>` : ""}</td>
      <td>${esc(s.appt_start ? new Date(s.appt_start).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "FCFS / TBD")}${s.appt_end ? ` – ${esc(new Date(s.appt_end).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }))}` : ""}</td>
      <td>${esc(s.ref_number || "—")}${s.instructions ? `<div style="color:#526277;margin-top:2px">${esc(s.instructions)}</div>` : ""}</td>
    </tr>`).join("")}
  </tbody>
</table>

<h2>Agreed Carrier Compensation</h2>
<table>
  <thead><tr><th>Item</th><th class="num">Amount</th></tr></thead>
  <tbody>
    <tr><td>Carrier Linehaul Rate</td><td class="num">${esc(fmtMoney(carLinehaul))}</td></tr>
    ${carFsc > 0 ? `<tr><td>Fuel Surcharge (FSC)</td><td class="num">${esc(fmtMoney(carFsc))}</td></tr>` : ""}
    ${carAcc > 0 ? `<tr><td>Agreed Accessorials</td><td class="num">${esc(fmtMoney(carAcc))}</td></tr>` : ""}
    <tr class="tot"><td>Total Carrier Pay (All-In)</td><td class="num">${esc(fmtMoney(carTotal))}</td></tr>
  </tbody>
</table>

${load.driver_notes ? `<div class="box" style="margin-top:14px"><b>Dispatch Instructions</b><br>${esc(load.driver_notes)}</div>` : ""}

<p style="margin-top:16px;font-size:11.5px;color:#526277">
  By signing or hauling this shipment, Carrier agrees to transport the load exclusively under its own authority (no double-brokering), maintain active $1,000,000 auto liability and $100,000 cargo coverage, provide timely check calls, and submit signed BOL/POD and carrier invoice for payment.
</p>

<div class="sig">
  <div><div class="sig-line">Carrier Authorized Signature &amp; Printed Name</div></div>
  <div><div class="sig-line">Driver Name, Cell #, Truck # &amp; Trailer # / Date</div></div>
</div>
</body></html>`;

  const w = window.open("", "_blank");
  if (w) { w.document.open(); w.document.write(html); w.document.close(); }
}
