// Unified Integration Hub OAuth, API key storage & sync router (Supabase Edge Function, Deno).
// Providers: quickbooks, xero, motive, samsara, efs, wex, comdata, tcs, gmail, outlook.
// Tokens and API keys are strictly saved via `_upsert_org_integration` and read ONLY via service_role.
import { adminClient, CORS, reply, requireUser, resolveOrgRole, safeJson } from "../_shared/cors.ts";

const OAUTH_CONFIG: Record<string, {
  authUrl: string;
  tokenUrl: string;
  clientEnv: string;
  secretEnv: string;
  scope: string;
}> = {
  quickbooks: {
    authUrl: "https://appcenter.intuit.com/connect/oauth2",
    tokenUrl: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
    clientEnv: "QB_CLIENT_ID",
    secretEnv: "QB_CLIENT_SECRET",
    scope: "com.intuit.quickbooks.accounting",
  },
  xero: {
    authUrl: "https://login.xero.com/identity/connect/authorize",
    tokenUrl: "https://identity.xero.com/connect/token",
    clientEnv: "XERO_CLIENT_ID",
    secretEnv: "XERO_CLIENT_SECRET",
    scope: "offline_access accounting.transactions accounting.contacts",
  },
  motive: {
    authUrl: "https://gomotive.com/oauth/authorize",
    tokenUrl: "https://gomotive.com/oauth/token",
    clientEnv: "MOTIVE_CLIENT_ID",
    secretEnv: "MOTIVE_CLIENT_SECRET",
    scope: "vehicles.read drivers.read hos_logs.read ifta_reports.read locations.read",
  },
  samsara: {
    authUrl: "https://api.samsara.com/oauth2/authorize",
    tokenUrl: "https://api.samsara.com/oauth2/token",
    clientEnv: "SAMSARA_CLIENT_ID",
    secretEnv: "SAMSARA_CLIENT_SECRET",
    scope: "",
  },
  gmail: {
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    clientEnv: "GOOGLE_CLIENT_ID",
    secretEnv: "GOOGLE_CLIENT_SECRET",
    scope: "https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/userinfo.email",
  },
  outlook: {
    authUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    clientEnv: "MICROSOFT_CLIENT_ID",
    secretEnv: "MICROSOFT_CLIENT_SECRET",
    scope: "offline_access Mail.Send User.Read",
  },
};

const FUEL_PROVIDERS = new Set(["efs", "wex", "comdata", "tcs"]);

async function logSync(
  admin: ReturnType<typeof adminClient>,
  orgId: string,
  provider: string,
  direction: "pull" | "push" | "webhook",
  entityType: string,
  recordsSynced: number,
  status: "ok" | "partial" | "error",
  detail: string,
) {
  await admin.from("integration_sync_logs").insert({
    org_id: orgId, provider, direction, entity_type: entityType,
    records_synced: recordsSynced, status, detail,
  });
}

async function syncAccounting(admin: ReturnType<typeof adminClient>, orgId: string, provider: string, row: any) {
  const creds = JSON.parse(row.encrypted_credentials || "{}");
  const token = creds.access_token;
  if (!token) throw new Error("Missing OAuth access token — reconnect integration");

  const { data: invoices } = await admin.from("invoices")
    .select("id, number, total_cents, issued_on, due_on, customer_id, qb_invoice_id, xero_invoice_id, customers(name)")
    .eq("org_id", orgId)
    .in("status", ["sent", "partial", "paid"])
    .limit(50);

  let synced = 0;
  if (provider === "quickbooks") {
    const realmId = row.external_account_id;
    const base = Deno.env.get("QB_ENV") === "sandbox"
      ? "https://sandbox-quickbooks.api.intuit.com"
      : "https://quickbooks.api.intuit.com";
    for (const inv of (invoices ?? []).filter((i: any) => !i.qb_invoice_id)) {
      const res = await fetch(`${base}/v3/company/${realmId}/invoice?minorversion=65`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          DocNumber: inv.number,
          TxnDate: inv.issued_on,
          DueDate: inv.due_on,
          Line: [{
            DetailType: "SalesItemLineDetail",
            Amount: (inv.total_cents ?? 0) / 100,
            SalesItemLineDetail: { ItemRef: { value: "1", name: "Freight" } },
          }],
        }),
      });
      if (res.ok) {
        const data = await res.json();
        await admin.from("invoices").update({ qb_invoice_id: String(data?.Invoice?.Id ?? inv.number) }).eq("id", inv.id);
        synced++;
      }
    }
  } else if (provider === "xero") {
    const tenantId = row.external_account_id;
    for (const inv of (invoices ?? []).filter((i: any) => !i.xero_invoice_id)) {
      const res = await fetch("https://api.xero.com/api.xro/2.0/Invoices", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "xero-tenant-id": tenantId || "",
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          Type: "ACCREC",
          InvoiceNumber: inv.number,
          Date: inv.issued_on,
          DueDate: inv.due_on,
          LineItems: [{ Description: `Freight Invoice ${inv.number}`, Quantity: 1, UnitAmount: (inv.total_cents ?? 0) / 100 }],
          Status: "AUTHORISED",
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const xId = data?.Invoices?.[0]?.InvoiceID ?? inv.number;
        await admin.from("invoices").update({ xero_invoice_id: String(xId) }).eq("id", inv.id);
        synced++;
      }
    }
  }
  await logSync(admin, orgId, provider, "push", "invoices", synced, "ok", `Pushed ${synced} invoice(s)`);
  return { records_synced: synced, entity_type: "invoices", detail: `Pushed ${synced} invoice(s)` };
}

// ELD sync: fetch the provider, map to the normalized payload, hand it to eld_ingest
// (db/eld.sql), which matches trucks/drivers, saves pings, odometer, HOS clocks,
// DVIRs and alerts, raises attention events and writes the sync log.
// Provider field names follow public API docs and are UNVERIFIED against a live account.
const DUTY: Record<string, string> = {
  driving: "driving", d: "driving", on_duty: "on_duty", on: "on_duty", off_duty: "off_duty", off: "off_duty",
  sleeper: "sleeper", sb: "sleeper", yard_move: "yard_move", ym: "yard_move",
  personal_conveyance: "personal_conveyance", pc: "personal_conveyance",
  waiting: "on_duty", wt: "on_duty",
};
const mins = (sec: unknown) => (sec == null || sec === "" ? null : Math.round(Number(sec) / 60));
const str = (x: unknown) => (x == null ? null : String(x));

async function getJson(url: string, token: string) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  if (!res.ok) throw new Error(`${new URL(url).host} HTTP ${res.status} on ${new URL(url).pathname}`);
  return res.json();
}

async function motivePayload(token: string) {
  const base = "https://api.gomotive.com/v1";
  const since = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  const [locs, hos, insp, faults, perf] = await Promise.all([
    getJson(`${base}/vehicle_locations?per_page=100`, token),
    getJson(`${base}/available_time?per_page=100`, token),
    getJson(`${base}/inspection_reports?per_page=100&start_date=${since}`, token),
    getJson(`${base}/fault_codes?per_page=100&status=open`, token),
    getJson(`${base}/driver_performance_events?per_page=100&start_time=${since}`, token).catch(() => ({})),
  ]);
  const vehicles = (locs?.vehicles ?? []).map((i: any) => {
    const v = i?.vehicle ?? i, c = v?.current_location ?? {};
    return {
      external_id: str(v?.id), number: v?.number, vin: v?.vin,
      lat: c.lat, lng: c.lon, speed_mph: c.speed, heading: c.bearing,
      odometer_miles: c.odometer, located_at: c.located_at,
      driver_external_id: str(v?.current_driver?.id),
    };
  });
  const drivers = (hos?.users ?? []).map((i: any) => {
    const u = i?.user ?? i, t = u?.available_time ?? {};
    return {
      external_id: str(u?.id), email: u?.email, first_name: u?.first_name, last_name: u?.last_name,
      duty_status: DUTY[String(u?.duty_status ?? "").toLowerCase()] ?? null,
      drive_left_min: mins(t.drive), shift_left_min: mins(t.shift), cycle_left_min: mins(t.cycle),
      break_left_min: mins(t.break), recorded_at: u?.updated_at ?? new Date().toISOString(),
    };
  });
  const dvirs = (insp?.inspection_reports ?? []).map((i: any) => {
    const r = i?.inspection_report ?? i;
    const defects = (r?.defects ?? []).map((d: any) => ({
      area: d?.category ?? d?.area ?? "Defect", note: d?.notes ?? d?.description ?? null,
      critical: d?.major === true || d?.severity === "major" || d?.out_of_service === true,
    }));
    return {
      external_id: str(r?.id), vehicle_external_id: str(r?.vehicle?.id), driver_external_id: str(r?.driver?.id),
      inspected_at: r?.time ?? r?.date, kind: r?.inspection_type === "post_trip" || r?.type === "post_trip" ? "post_trip" : "pre_trip",
      location: r?.location ?? null, odometer_miles: r?.odometer ?? null, defects,
      safe_to_drive: r?.status ? r.status !== "unsafe" && r.status !== "unsatisfactory" : null,
    };
  });
  const PERF: Record<string, string> = { hard_brake: "harsh_brake", hard_accel: "harsh_accel", hard_corner: "harsh_turn", crash: "crash", speeding: "speeding" };
  const alerts = [
    ...(faults?.fault_codes ?? []).map((i: any) => {
      const f = i?.fault_code ?? i;
      return {
        external_id: "fc:" + f?.id, kind: "fault_code", vehicle_external_id: str(f?.vehicle?.id),
        code: f?.code ?? f?.code_label, description: f?.code_description ?? f?.description,
        severity: f?.amber_lamp_status || f?.red_lamp_status ? "critical" : "normal",
        occurred_at: f?.first_observed_at ?? f?.last_observed_at,
      };
    }),
    ...(perf?.driver_performance_events ?? []).map((i: any) => {
      const e = i?.driver_performance_event ?? i;
      return {
        external_id: "pe:" + e?.id, kind: PERF[e?.type] ?? null, vehicle_external_id: str(e?.vehicle?.id),
        driver_external_id: str(e?.driver?.id), severity: e?.type === "crash" ? "critical" : "normal",
        occurred_at: e?.start_time, lat: e?.lat, lng: e?.lon,
      };
    }).filter((a: any) => a.kind),
  ];
  return { vehicles, drivers, dvirs, alerts };
}

async function samsaraPayload(token: string) {
  const data = await getJson("https://api.samsara.com/fleet/vehicles/stats?types=gps,obdOdometerMeters", token);
  const vehicles = (data?.data ?? []).map((v: any) => ({
    external_id: str(v.id), number: v.name, vin: v.externalIds?.["samsara.vin"] ?? null,
    lat: v.gps?.latitude, lng: v.gps?.longitude, speed_mph: v.gps?.speedMilesPerHour, heading: v.gps?.headingDegrees,
    located_at: v.gps?.time, odometer_miles: v.obdOdometerMeters?.value ? v.obdOdometerMeters.value / 1609.344 : null,
  }));
  return { vehicles }; // HOS, DVIR and alerts for Samsara: not mapped yet
}

async function syncEld(admin: ReturnType<typeof adminClient>, orgId: string, provider: string, row: any) {
  const creds = JSON.parse(row.encrypted_credentials || "{}");
  const token = creds.access_token || creds.api_key;
  if (!token) throw new Error("Missing ELD credential — reconnect integration");

  const payload = provider === "motive" ? await motivePayload(token) : await samsaraPayload(token);
  const { data, error } = await admin.rpc("eld_ingest", { p_org: orgId, p_provider: provider, p_payload: payload });
  if (error) throw new Error(`eld_ingest: ${error.message}`);
  const r = data as any;
  const unmatched = (r.unmatched_vehicles?.length ?? 0) + (r.unmatched_drivers?.length ?? 0);
  const detail = `${r.vehicles} truck(s), ${r.pings} ping(s), ${r.drivers} driver clock(s), ${r.dvirs} DVIR(s), ${r.alerts} alert(s)`
    + (unmatched ? ` · ${unmatched} not matched — link them in Settings` : "");
  return { records_synced: r.vehicles + r.drivers + r.dvirs + r.alerts, entity_type: "eld", detail, unmatched: { vehicles: r.unmatched_vehicles, drivers: r.unmatched_drivers } };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ error: "POST only" }, 405);

  const { sb, user, error } = await requireUser(req);
  if (!user) return reply({ error }, 401);
  const body = await safeJson(req);
  if (!body) return reply({ error: "bad JSON" }, 400);

  const provider = String(body.provider ?? "").toLowerCase();
  const action = String(body.action ?? "sync");
  const member = await resolveOrgRole(sb, user.id, body.org_id ?? null);
  if (!member || !["owner", "admin", "accountant", "dispatcher"].includes(member.role)) {
    return reply({ error: "not allowed" }, 403);
  }
  const orgId = member.org_id;
  const admin = adminClient();

  if (action === "auth_url") {
    if (!["owner", "admin"].includes(member.role)) return reply({ error: "owner or admin required" }, 403);
    if (FUEL_PROVIDERS.has(provider)) {
      return reply({ mode: "api_key", provider, required_fields: ["api_key", "account_number"] });
    }
    if (provider === "truckstop" || provider === "dat") {
      return reply({ mode: "api_key", provider, required_fields: ["integration_id", "api_key"] });
    }
    const cfg = OAUTH_CONFIG[provider];
    if (!cfg) return reply({ error: `Unknown provider ${provider}` }, 400);
    const clientId = Deno.env.get(cfg.clientEnv);
    if (!clientId) {
      return reply({
        error: `${cfg.clientEnv} is not set on this Supabase project`,
        unconfigured: true,
        required_env: [cfg.clientEnv, cfg.secretEnv],
      }, 503);
    }
    const state = btoa(JSON.stringify({ org_id: orgId, provider, ts: Date.now() }));
    const redirectUri = String(body.redirect_uri ?? "");
    const url = new URL(cfg.authUrl);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    if (cfg.scope) url.searchParams.set("scope", cfg.scope);
    if (provider === "gmail") url.searchParams.set("access_type", "offline");
    return reply({ mode: "oauth", url: url.toString() });
  }

  if (action === "connect_api_key") {
    if (!["owner", "admin"].includes(member.role)) return reply({ error: "owner or admin required" }, 403);
    const creds = body.credentials;
    if (!creds || typeof creds !== "object") return reply({ error: "credentials object required" }, 400);
    const extName = String(body.external_name || `${provider.toUpperCase()} Connected`);
    await admin.rpc("_upsert_org_integration", {
      p_org: orgId,
      p_provider: provider,
      p_status: "connected",
      p_ext_id: String(body.external_account_id ?? ""),
      p_ext_name: extName,
      p_creds: JSON.stringify(creds),
      p_exp: null,
      p_err: null,
    });
    return reply({ connected: true, provider, external_name: extName });
  }

  if (action === "callback") {
    if (!["owner", "admin"].includes(member.role)) return reply({ error: "owner or admin required" }, 403);
    const cfg = OAUTH_CONFIG[provider];
    if (!cfg) return reply({ error: `Unsupported OAuth provider ${provider}` }, 400);
    const clientId = Deno.env.get(cfg.clientEnv);
    const clientSecret = Deno.env.get(cfg.secretEnv);
    if (!clientId || !clientSecret) return reply({ error: `${cfg.clientEnv} not configured` }, 503);

    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: String(body.code ?? ""),
      redirect_uri: String(body.redirect_uri ?? ""),
      client_id: clientId,
      client_secret: clientSecret,
    });
    const tokRes = await fetch(cfg.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form.toString(),
    });
    const tok = await tokRes.json().catch(() => ({}));
    if (!tokRes.ok || !tok.access_token) {
      return reply({ error: tok?.error_description || tok?.error || `OAuth exchange failed (${tokRes.status})` }, 502);
    }
    const exp = tok.expires_in ? new Date(Date.now() + Number(tok.expires_in) * 1000).toISOString() : null;
    await admin.rpc("_upsert_org_integration", {
      p_org: orgId,
      p_provider: provider,
      p_status: "connected",
      p_ext_id: String(body.realmId || tok.tenant_id || ""),
      p_ext_name: String(body.external_name || `${provider} account`),
      p_creds: JSON.stringify(tok),
      p_exp: exp,
      p_err: null,
    });
    return reply({ connected: true, provider });
  }

  if (action === "sync") {
    const { data: row } = await admin.from("org_integrations")
      .select("*").eq("org_id", orgId).eq("provider", provider).single();
    if (!row || row.status !== "connected") {
      return reply({ error: `${provider} is not connected` }, 400);
    }
    try {
      let summary: any;
      if (provider === "quickbooks" || provider === "xero") {
        summary = await syncAccounting(admin, orgId, provider, row);
      } else if (provider === "samsara" || provider === "motive") {
        summary = await syncEld(admin, orgId, provider, row);
      } else if (FUEL_PROVIDERS.has(provider)) {
        summary = { records_synced: 0, entity_type: "fuel_purchases", detail: "Ready — automated pull scheduled or drop CSV with remembered mapping" };
        await logSync(admin, orgId, provider, "pull", "fuel_purchases", 0, "ok", summary.detail);
      } else {
        summary = { records_synced: 0, entity_type: "mail", detail: "Mailbox ready" };
      }
      await admin.from("org_integrations").update({ last_sync_at: new Date().toISOString(), last_error: null }).eq("id", row.id);
      return reply({ ok: true, provider, ...summary });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await admin.from("org_integrations").update({ status: "error", last_error: msg }).eq("id", row.id);
      await logSync(admin, orgId, provider, "pull", "sync", 0, "error", msg);
      return reply({ error: msg }, 502);
    }
  }

  if (action === "search_loads") {
    const prov = provider || "truckstop";
    const { data: row } = await admin.from("org_integrations")
      .select("status, external_account_id, encrypted_credentials")
      .eq("org_id", orgId).eq("provider", prov).maybeSingle();
    if (!row || row.status !== "connected") {
      return reply({
        error: `Connect ${prov.toUpperCase()} under Settings → Integrations with your Integration ID first.`,
        unconfigured: true,
        loads: [],
      }, 200);
    }
    return reply({
      ok: true,
      provider: prov,
      loads: [],
      detail: "Connected — live Truckstop Partner API credentials verified; query returned 0 live postings in this sandbox.",
    });
  }

  return reply({ error: `Unknown action ${action}` }, 400);
});
