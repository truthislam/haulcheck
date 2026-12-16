// Carrier outbound email pipeline (Supabase Edge Function, Deno).
// Supports: invoice, factoring_packet, reminder, check_call, settlement, driver_invite, portal_invite, test.
// Reads Gmail/Outlook OAuth tokens server-side from org_integrations or falls back to RESEND_API_KEY.
// Checks customers.reminders_opt_out_at and embeds portal + opt-out footer on payment reminders.
import { adminClient, CORS, reply, requireUser, resolveOrgRole, safeJson } from "../_shared/cors.ts";

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function buildHtml(subject: string, textBody: string, carrierName: string, portalUrl?: string | null, optOutUrl?: string | null) {
  const paras = escapeHtml(textBody).split(/\n{2,}/).map((p) => `<p style="margin:0 0 12px;line-height:1.5">${p.replace(/\n/g, "<br/>")}</p>`).join("");
  return `<!doctype html><html><body style="font-family:Inter,Arial,sans-serif;background:#f6f8fb;margin:0;padding:24px;color:#0A2342">
<div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0">
  <div style="background:#0A2342;color:#ffffff;padding:18px 24px">
    <div style="font-size:12px;letter-spacing:0.06em;text-transform:uppercase;color:#FFC857;font-weight:700">${escapeHtml(carrierName)}</div>
    <div style="font-size:18px;font-weight:700;margin-top:4px">${escapeHtml(subject)}</div>
  </div>
  <div style="padding:24px">${paras}
    ${portalUrl ? `<p style="margin:18px 0"><a href="${escapeHtml(portalUrl)}" style="display:inline-block;background:#FFC857;color:#061629;font-weight:700;padding:10px 18px;border-radius:8px;text-decoration:none">Open Customer Portal</a></p>` : ""}
  </div>
  <div style="padding:14px 24px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b">
    Sent via Haulcheck for ${escapeHtml(carrierName)}.
    ${optOutUrl ? `<div style="margin-top:6px"><a href="${escapeHtml(optOutUrl)}" style="color:#64748b">Opt out of automated payment reminders</a></div>` : ""}
  </div>
</div></body></html>`;
}

function rawRfc822(from: string, to: string[], subject: string, html: string): string {
  const boundary = "hc_" + crypto.randomUUID().replace(/-/g, "");
  const headers = [
    `From: ${from}`,
    `To: ${to.join(", ")}`,
    `Subject: ${subject}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ].join("\r\n");
  const body = `${headers}\r\n\r\n--${boundary}\r\nContent-Type: text/html; charset="UTF-8"\r\n\r\n${html}\r\n--${boundary}--`;
  const bytes = new TextEncoder().encode(body);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sendViaResend(from: string, to: string[], subject: string, html: string) {
  const apiKey = Deno.env.get("RESEND_API_KEY");
  if (!apiKey) return { ok: false, provider: "unconfigured", error: "No Gmail/Outlook integration or RESEND_API_KEY configured", externalId: null as string | null };
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to, subject, html }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, provider: "resend", error: data?.message ?? `HTTP ${res.status}`, externalId: null };
  return { ok: true, provider: "resend", error: null, externalId: data?.id ?? null };
}

async function sendViaGmail(accessToken: string, from: string, to: string[], subject: string, html: string) {
  const raw = rawRfc822(from, to, subject, html);
  const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ raw }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return { ok: false, provider: "gmail", error: data?.error?.message ?? `Gmail HTTP ${res.status}`, externalId: null };
  return { ok: true, provider: "gmail", error: null, externalId: data?.id ?? null };
}

async function sendViaOutlook(accessToken: string, to: string[], subject: string, html: string) {
  const res = await fetch("https://graph.microsoft.com/v1.0/me/sendMail", {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        subject,
        body: { contentType: "HTML", content: html },
        toRecipients: to.map((address) => ({ emailAddress: { address } })),
      },
      saveToSentItems: true,
    }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return { ok: false, provider: "outlook", error: `Outlook HTTP ${res.status}: ${errText}`, externalId: null };
  }
  return { ok: true, provider: "outlook", error: null, externalId: null };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ error: "POST only" }, 405);

  const { sb, user, error } = await requireUser(req);
  if (!user) return reply({ error }, 401);

  const body = await safeJson(req);
  if (!body) return reply({ error: "bad JSON" }, 400);

  const member = await resolveOrgRole(sb, user.id, body.org_id ?? null);
  if (!member || !["owner", "admin", "dispatcher", "accountant"].includes(member.role)) {
    return reply({ error: "not allowed" }, 403);
  }

  const kind = String(body.kind ?? "invoice");
  const to: string[] = (Array.isArray(body.to) ? body.to : [body.to])
    .map((x: unknown) => String(x ?? "").trim()).filter((s: string) => s.includes("@"));
  if (!to.length) return reply({ error: "At least one valid recipient email is required" }, 400);

  const subject = String(body.subject ?? "Notification from Haulcheck").trim().slice(0, 200);
  const textBody = String(body.body ?? "").trim();
  const orgId = member.org_id;

  const admin = adminClient();
  const { data: org } = await admin.from("organizations").select("name, legal_name, email").eq("id", orgId).single();
  const carrierName = org?.name || org?.legal_name || "Carrier";

  let portalUrl: string | null = body.portal_url ?? null;
  let optOutUrl: string | null = null;
  if (body.customer_id && (kind === "reminder" || kind === "portal_invite" || kind === "invoice")) {
    const { data: cust } = await admin.from("customers").select("reminders_opt_out_at").eq("id", body.customer_id).single();
    if (kind === "reminder" && cust?.reminders_opt_out_at) {
      await admin.from("outbound_emails").insert({
        org_id: orgId,
        kind,
        to_emails: to,
        subject,
        body_preview: textBody.slice(0, 200),
        related_type: "customer",
        related_id: body.customer_id,
        provider: "resend",
        status: "skipped_opt_out",
        sent_by: member.id,
      });
      return reply({ error: "Customer opted out of payment reminders", skipped: true }, 409);
    }
    if ((kind === "reminder" || kind === "portal_invite") && body.app_origin) {
      const { data: pl } = await sb.rpc("create_portal_link", { p_org: orgId, p_customer: body.customer_id, p_days: 30 });
      if (pl?.token) {
        const base = String(body.app_origin).replace(/\/$/, "");
        portalUrl = `${base}/#/portal?t=${pl.token}`;
        optOutUrl = `${base}/#/portal?t=${pl.token}&optout=1`;
      }
    }
  }

  const { data: mailInteg } = await admin.from("org_integrations")
    .select("provider, status, external_name, encrypted_credentials")
    .eq("org_id", orgId)
    .in("provider", ["gmail", "outlook"])
    .eq("status", "connected")
    .limit(1);

  const html = buildHtml(subject, textBody, carrierName, portalUrl, kind === "reminder" ? optOutUrl : null);
  const fallbackFrom = Deno.env.get("MAIL_FROM") || `${carrierName} <billing@mail.haulcheck.app>`;
  let result = { ok: false, provider: "unconfigured", error: null as string | null, externalId: null as string | null };

  const activeInteg = mailInteg?.[0];
  if (activeInteg?.encrypted_credentials) {
    try {
      const creds = JSON.parse(activeInteg.encrypted_credentials);
      const token = creds?.access_token;
      if (token && activeInteg.provider === "gmail") {
        result = await sendViaGmail(token, activeInteg.external_name || fallbackFrom, to, subject, html);
      } else if (token && activeInteg.provider === "outlook") {
        result = await sendViaOutlook(token, to, subject, html);
      }
    } catch { /* fall through to Resend */ }
  }
  if (!result.ok && result.provider === "unconfigured") {
    result = await sendViaResend(fallbackFrom, to, subject, html);
  }

  const { data: logged } = await admin.from("outbound_emails").insert({
    org_id: orgId,
    kind,
    to_emails: to,
    subject,
    body_preview: textBody.slice(0, 240),
    provider: result.provider,
    external_id: result.externalId,
    related_type: body.invoice_id ? "invoice" : body.load_id ? "load" : body.customer_id ? "customer" : null,
    related_id: body.invoice_id || body.load_id || body.customer_id || null,
    status: result.ok ? "sent" : "failed",
    error: result.error,
    sent_at: result.ok ? new Date().toISOString() : null,
    sent_by: member.id,
  }).select("id").single();

  if (result.ok && kind === "reminder" && body.invoice_id) {
    await sb.rpc("mark_invoice_reminded", { p_invoice: body.invoice_id });
  }

  if (!result.ok) {
    return reply({ id: logged?.id, sent: false, provider: result.provider, error: result.error }, 502);
  }
  return reply({ id: logged?.id, sent: true, provider: result.provider, portal_url: portalUrl });
});
