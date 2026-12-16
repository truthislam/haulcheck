// Inbound email webhook receiver (Supabase Edge Function, Deno).
// Accepts forwarded rate cons, Relay statements, fuel receipts/statements & shop invoices
// from Resend / Mailgun / Cloudflare Email Routing webhooks, verifies INBOUND_WEBHOOK_SECRET,
// stores attachments in Storage, and queues AI extraction via _queue_inbound_document().
import { adminClient, CORS, reply, safeJson } from "../_shared/cors.ts";

const BUCKET = Deno.env.get("DOCS_BUCKET") ?? "documents";
const VALID_KINDS = new Set([
  "rate_con", "relay_statement", "fuel_receipt", "fuel_statement",
  "expense_receipt", "shop_invoice", "compliance_doc", "factoring_remittance",
]);

function classifyDoc(subject: string, fileName: string, autoRoute: string): string {
  if (autoRoute !== "auto" && VALID_KINDS.has(autoRoute)) return autoRoute;
  const hay = `${subject} ${fileName}`.toLowerCase();
  if (/relay|amazon|tour\s*pay|settlement|remit/.test(hay)) {
    return /factor|otr|triumph|rts|apex|remit/.test(hay) ? "factoring_remittance" : "relay_statement";
  }
  if (/fuel|pilot|love'?s|flying\s*j|efs|wex|comdata|tcs|ifta/.test(hay)) {
    return /\.csv$/i.test(fileName) || /statement|report|weekly/.test(hay) ? "fuel_statement" : "fuel_receipt";
  }
  if (/shop|repair|mechanic|tire|service|work\s*order|truck\s*care/.test(hay)) return "shop_invoice";
  if (/cdl|medical|dot\s*card|twic|insurance|coi|registration|inspection/.test(hay)) return "compliance_doc";
  if (/lumper|scale|cat\s*scale|toll|receipt/.test(hay)) return "expense_receipt";
  return "rate_con";
}

function b64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ error: "POST only" }, 405);

  const secret = Deno.env.get("INBOUND_WEBHOOK_SECRET");
  if (!secret || req.headers.get("x-webhook-secret") !== secret) {
    return reply({ error: "unauthorized webhook" }, 401);
  }

  const body = await safeJson(req);
  if (!body) return reply({ error: "bad JSON" }, 400);

  const toEmail = String(Array.isArray(body.to) ? body.to[0] : (body.to ?? "")).match(/<([^>]+)>/)?.[1]
    ?? String(Array.isArray(body.to) ? body.to[0] : (body.to ?? "")).trim();
  const fromEmail = String(body.from ?? "").match(/<([^>]+)>/)?.[1] ?? String(body.from ?? "").trim();
  const subject = String(body.subject ?? "");
  const attachments: any[] = Array.isArray(body.attachments) ? body.attachments : [];

  if (!toEmail) return reply({ error: "missing recipient address" }, 400);
  if (!attachments.length) return reply({ accepted: 0, message: "No attachments to queue" });

  const admin = adminClient();
  const { data: routes, error: rErr } = await admin.rpc("_resolve_inbound_address", { p_to_address: toEmail });
  if (rErr || !routes?.length) return reply({ error: "unknown inbound address" }, 404);

  const target = routes[0];
  const trusted: string[] = (target.trusted_senders ?? []).map((s: string) => s.toLowerCase());
  if (trusted.length > 0 && !trusted.includes(fromEmail.toLowerCase())) {
    return reply({ error: "sender not on trusted allowlist" }, 403);
  }

  const queued: { file_name: string; kind: string; extraction_id: string }[] = [];
  for (const att of attachments.slice(0, 10)) {
    const fileName = String(att.filename || att.file_name || `attachment-${Date.now()}.pdf`).replace(/[^a-zA-Z0-9._-]/g, "_");
    const mime = String(att.content_type || att.mime_type || "application/pdf");
    const bytes = typeof att.content_base64 === "string"
      ? b64ToBytes(att.content_base64)
      : typeof att.content === "string"
        ? b64ToBytes(att.content)
        : null;
    if (!bytes || !bytes.length) continue;

    const hash = await sha256Hex(bytes);
    const storagePath = `${target.org_id}/inbound/${Date.now()}_${fileName}`;
    const { error: upErr } = await admin.storage.from(BUCKET).upload(storagePath, bytes, {
      contentType: mime,
      upsert: false,
    });
    if (upErr) throw new Error(`upload failed: ${upErr.message}`);

    const kind = classifyDoc(subject, fileName, target.auto_route);
    const { data: exId, error: qErr } = await admin.rpc("_queue_inbound_document", {
      p_org: target.org_id,
      p_kind: kind,
      p_storage_path: storagePath,
      p_file_name: fileName,
      p_mime: mime,
      p_size: bytes.length,
      p_sha256: hash,
      p_email_meta: { from: fromEmail, to: toEmail, subject, received_at: new Date().toISOString() },
    });
    if (qErr) throw new Error(`queue failed: ${qErr.message}`);
    queued.push({ file_name: fileName, kind, extraction_id: exId });
  }

  return reply({ accepted: queued.length, queued });
});
