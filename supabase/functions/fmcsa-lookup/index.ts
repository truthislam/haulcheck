// FMCSA MC/DOT authority & safety verification (Supabase Edge Function, Deno).
// Queries FMCSA QCMobile API (requires FMCSA_WEB_KEY env secret) and optionally persists
// verification snapshot onto `customers` or `organizations` using caller's RLS JWT.
import { CORS, reply, requireUser, resolveOrgRole, safeJson } from "../_shared/cors.ts";

function cleanDigits(v: unknown): string {
  return String(v ?? "").replace(/\D/g, "");
}

function summarizeCarrier(c: any, source: string) {
  const allowed = String(c?.allowedToOperate ?? "").toUpperCase();
  const oos = String(c?.oosDate ?? "").trim();
  const statusDetail = String(c?.statusCode ?? "").toUpperCase();
  const status = oos
    ? "out_of_service"
    : allowed === "Y" || statusDetail === "A"
      ? "authorized"
      : allowed === "N"
        ? "not_authorized"
        : "unknown";

  return {
    verified: status === "authorized",
    status,
    source,
    dot_number: c?.dotNumber ? String(c.dotNumber) : null,
    mc_number: c?.mcNumber ? String(c.mcNumber) : null,
    legal_name: c?.legalName ?? null,
    dba_name: c?.dbaName ?? null,
    address: {
      line1: c?.phyStreet ?? null,
      city: c?.phyCity ?? null,
      state: c?.phyState ?? null,
      zip: c?.phyZipcode ?? null,
    },
    phone: c?.telephone ?? null,
    safety_rating: c?.safetyRating ?? "None",
    safety_rating_date: c?.safetyRatingDate ?? null,
    oos_date: c?.oosDate ?? null,
    total_drivers: c?.totalDrivers ?? null,
    total_power_units: c?.totalPowerUnits ?? null,
    bipd_insurance_on_file: c?.bipdInsuranceOnFile ?? null,
    bipd_required_amount: c?.bipdRequiredAmount ?? null,
    bond_insurance_on_file: c?.bondInsuranceOnFile ?? null,
    cargo_insurance_on_file: c?.cargoInsuranceOnFile ?? null,
    checked_at: new Date().toISOString(),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ error: "POST only" }, 405);

  const { sb, user, error } = await requireUser(req);
  if (!user) return reply({ error }, 401);

  const body = await safeJson(req);
  if (!body) return reply({ error: "bad JSON" }, 400);

  const mc = cleanDigits(body.mc_number);
  const dot = cleanDigits(body.dot_number);
  if (!mc && !dot) return reply({ error: "Provide mc_number or dot_number" }, 400);

  const webKey = Deno.env.get("FMCSA_WEB_KEY");
  if (!webKey) {
    return reply({
      error: "FMCSA_WEB_KEY is not configured on this project",
      status: "unconfigured",
      safer_url: dot
        ? `https://safer.fmcsa.dot.gov/query.asp?searchtype=ANY&query_type=queryCarrierSnapshot&query_param=USDOT&query_string=${dot}`
        : `https://safer.fmcsa.dot.gov/query.asp?searchtype=ANY&query_type=queryCarrierSnapshot&query_param=MC_MX&query_string=${mc}`,
    }, 503);
  }

  try {
    const endpoint = dot
      ? `https://mobile.fmcsa.dot.gov/qc/services/carriers/${dot}?webKey=${encodeURIComponent(webKey)}`
      : `https://mobile.fmcsa.dot.gov/qc/services/carriers/docket-number/${mc}?webKey=${encodeURIComponent(webKey)}`;
    const res = await fetch(endpoint, { headers: { Accept: "application/json" } });
    if (!res.ok) {
      return reply({ error: `FMCSA API HTTP ${res.status}`, status: "not_found" }, res.status === 404 ? 404 : 502);
    }
    const json = await res.json();
    const raw = Array.isArray(json?.content)
      ? json.content[0]?.carrier ?? json.content[0]
      : json?.content?.carrier ?? json?.content;
    if (!raw) return reply({ error: "No FMCSA carrier record found", status: "not_found" }, 404);

    const summary = summarizeCarrier({ ...raw, mcNumber: mc || raw.mcNumber }, "fmcsa_qcmobile");

    // Persist verification back onto customer, carrier, or organization via RLS if requested
    if (body.customer_id) {
      await sb.from("customers").update({
        fmcsa_status: summary.status,
        fmcsa_verified_at: summary.checked_at,
        fmcsa_data: summary,
      }).eq("id", body.customer_id);
    } else if (body.carrier_id) {
      await sb.from("carriers").update({
        authority_status: summary.status,
        fmcsa_verified_at: summary.checked_at,
        fmcsa_data: summary,
      }).eq("id", body.carrier_id);
    } else if (body.org_id) {
      const m = await resolveOrgRole(sb, user.id, body.org_id);
      if (m && (m.role === "owner" || m.role === "admin")) {
        await sb.from("organizations").update({ fmcsa_data: summary }).eq("id", m.org_id);
      }
    }

    return reply(summary);
  } catch (e) {
    return reply({ error: e instanceof Error ? e.message : "FMCSA lookup failed" }, 502);
  }
});
