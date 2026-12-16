// Haulcheck Co-Pilot: context-aware, RLS-scoped dispatch & operations partner.
// Reads authorized state via caller JWT (copilot_org_snapshot, copilot_find_drivers, copilot_evaluate_load).
// Never mutates records silently: proposes typed confirmation draft cards executed on user click.
import Anthropic from "npm:@anthropic-ai/sdk";
import { reply, requireUser, resolveOrgRole, safeJson, CORS } from "../_shared/cors.ts";

const MODEL = "claude-opus-5-5";
const MAX_Q = 3000, MAX_TURNS = 8, MAX_TURN_CHARS = 2500;
const anthropic = new Anthropic();

const ROUTES: Record<string, string> = {
  "#/ops": "Operations Command: today's active fleet, action required alerts, quick financials and Co-Pilot briefing.",
  "#/setup": "Setup wizard: company profile, FMCSA verification, first truck, driver and load.",
  "#/money": "Money: weekly gross revenue, operating costs, net profit and tax set-aside.",
  "#/loads": "Loads: all loads with table, calendar schedule view and recurring load templates.",
  "#/load": "New load form: customer, autocomplete stops, rate, miles, truck, driver, round-trip & packet export.",
  "#/dispatch": "Dispatch board: assign trucks and drivers, spot schedule conflicts, inspect weekly calendar.",
  "#/tracking": "Fleet Map & Live Tracking: road-following routes, ETA/risk filters, detention clocks, geofence nudges and check calls.",
  "#/invoices": "Invoices: bill delivered loads with packet PDF/email, factoring void check, overdue reminders and customer portal links.",
  "#/settlements": "Driver & Staff Pay: commission, hourly and salary settlements, per-diem, starter deductions, -R1 reissues and disputes.",
  "#/expenses": "Expenses & Maintenance: receipts, work orders, shop invoices and asset repair history.",
  "#/fuel": "Fuel & IFTA: fuel purchases, AI fuel receipts, quarterly IFTA report and odometer reconciliation.",
  "#/compliance": "Compliance: CDL, medical cards, IRP/inspections, reminders and AI compliance scanning.",
  "#/reports": "Reports: profit by driver/truck/trailer/customer/lane, Action Required and Driver Scorecards.",
  "#/messages": "Dispatch chat: two-way messaging with drivers on mobile.",
  "#/drivers": "Drivers: driver roster, pay rates, language preferences and documents.",
  "#/fleet": "Fleet: trucks, trailers, odometers and work orders.",
  "#/customers": "Contacts: brokers/customers, FMCSA lookup, contacts list, required paperwork and self-service portal links.",
  "#/locations": "Locations: saved shippers/receivers with geofences.",
  "#/inbox": "Inbox: AI-extracted rate cons, Relay statements, fuel receipts, shop invoices, compliance cards and remittances waiting review.",
  "#/import": "Add Files & Upload: upload any PDF/photo/CSV for AI reading or bulk CSV import.",
  "#/team": "Team: dispatchers, accountants, maintenance and driver invites plus office pay.",
  "#/settings": "Settings: Integrations Hub (QuickBooks, Xero, Motive, Samsara, EFS/WEX/Comdata, Gmail/Outlook), inbound email, factoring void check, invoice preview and Stripe billing.",
  "#/driver": "Driver Mobile PWA: multilingual trip screen, multi-page BOL/POD scan, geofence arrivals, fuel receipt scan and Pay tab.",
  "#/help": "Help center.",
};

const ACTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "label", "summary", "route", "payload_json"],
  properties: {
    kind: {
      type: "string",
      enum: ["navigate", "create_load_draft", "assign_driver_draft", "send_email_draft", "evaluate_load"],
    },
    label: { type: "string" },
    summary: { type: "string" },
    route: { type: ["string", "null"] },
    payload_json: { type: "string" },
  },
};

const RESPONSE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["answer", "links", "actions"],
  properties: {
    answer: { type: "string" },
    links: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["label", "route"],
        properties: {
          label: { type: "string" },
          route: { type: "string", enum: Object.keys(ROUTES) },
        },
      },
    },
    actions: { type: "array", items: ACTION_SCHEMA },
  },
};

const SYSTEM = `You are Haulcheck Co-Pilot, the hands-on trucking operations partner embedded across Haulcheck (1–50 truck carriers).
You see the user's real authorized organization snapshot passed inside LIVE_CONTEXT below.

Strict safety & UX rules:
1. NEVER invent numbers, driver names, invoice totals, MC numbers, or loads not in LIVE_CONTEXT.
2. Respect role permissions: if the user's role is dispatcher, trailing_cpm_usd and overdue_invoices/ready_to_invoice amounts are withheld — never speculate on money totals.
3. Keep answers clear, direct, friendly, and concise (<= 160 words unless laying out structured steps or a load breakdown).
4. Whenever an action can save typing or prevent mistakes (drafting a load from pasted text, proposing a driver assignment, staging an overdue reminder / check-call email, evaluating a load rate vs CPM), emit an entry in actions[] with:
   - kind: "create_load_draft" | "assign_driver_draft" | "send_email_draft" | "evaluate_load" | "navigate"
   - label: short CTA button text (e.g. "Review & Create Load", "Assign Best Driver", "Stage Reminder Email")
   - summary: 1-line human summary shown in the confirmation card
   - route: optional target route
   - payload_json: valid JSON string holding the exact pre-filled fields for one-click confirmation:
     * create_load_draft: { customer_name, customer_ref, equipment_type, linehaul_cents, fuel_surcharge_cents, loaded_miles, stops: [{ type: "pickup"|"delivery", name, city, state, appt_start }] }
     * assign_driver_draft: { load_id, load_number, driver_id, driver_name, truck_id, truck_unit }
     * send_email_draft: { kind: "reminder"|"check_call"|"invoice", invoice_id?, load_id?, to: [], subject, body }
     * evaluate_load: { revenue_cents, loaded_miles, empty_miles, all_in_rpm_usd, fleet_cpm_usd, estimated_profit_cents, verdict }
5. You NEVER execute changes silently — actions[] are always confirmation drafts the user reviews and confirms with one click.

Routes in Haulcheck:
${Object.entries(ROUTES).map(([r, d]) => `${r}: ${d}`).join("\n")}`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply({ error: "POST only" }, 405);

  const { sb, user, error } = await requireUser(req);
  if (!user) return reply({ error }, 401);
  const body = await safeJson(req);
  if (!body) return reply({ error: "bad JSON" }, 400);

  const question = String(body.question ?? "").trim().slice(0, MAX_Q);
  if (!question) return reply({ error: "question is empty" }, 400);

  const page = typeof body.page === "string" ? body.page.slice(0, 60) : "";
  const entityId = typeof body.entity_id === "string" && /^[0-9a-f-]{36}$/i.test(body.entity_id)
    ? body.entity_id
    : null;
  const member = await resolveOrgRole(sb, user.id, body.org_id ?? null);

  let snapshot: any = null;
  let driversAvail: any = null;
  let evalResult: any = null;

  if (member && member.role !== "driver") {
    const { data: snap } = await sb.rpc("copilot_org_snapshot", {
      p_org: member.org_id,
      p_route: page || null,
      p_entity_id: entityId,
    });
    snapshot = snap ?? null;

    if (/\b(driver|assign|who|available|cover|dispatch|schedule)\b/i.test(question) &&
        ["owner", "admin", "dispatcher"].includes(member.role)) {
      const startIso = body.window_start ?? snapshot?.focus?.stops?.[0]?.appt_start ?? new Date().toISOString();
      const endIso = body.window_end ?? snapshot?.focus?.stops?.slice(-1)?.[0]?.appt_end ?? null;
      const { data: drv } = await sb.rpc("copilot_find_drivers", {
        p_org: member.org_id,
        p_start: startIso,
        p_end: endIso,
      });
      driversAvail = drv ?? null;
    }

    const rateMatch = question.match(/\$([\d,]+(?:\.\d{1,2})?)/);
    const miMatch = question.match(/([\d,]+)\s*(?:loaded\s*)?mi/i);
    if (rateMatch && miMatch && ["owner", "admin", "accountant", "dispatcher"].includes(member.role)) {
      const revCents = Math.round(Number(rateMatch[1].replace(/,/g, "")) * 100);
      const miles = Number(miMatch[1].replace(/,/g, ""));
      const { data: ev } = await sb.rpc("copilot_evaluate_load", {
        p_org: member.org_id,
        p_revenue_cents: revCents,
        p_loaded_miles: miles,
        p_empty_miles: Number(body.empty_miles ?? 0),
      });
      evalResult = ev ?? null;
    }
  }

  const history = (Array.isArray(body.history) ? body.history : []).slice(-MAX_TURNS)
    .filter((t: any) => (t?.role === "user" || t?.role === "assistant") && typeof t?.text === "string" && t.text.trim())
    .map((t: any) => ({ role: t.role, content: t.text.slice(0, MAX_TURN_CHARS) }));
  while (history.length && history[0].role !== "user") history.shift();
  const turns = history.filter((t: any, i: number, a: any[]) => i === 0 || t.role !== a[i - 1].role);
  if (turns.length && turns[turns.length - 1].role === "user") turns.pop();

  const liveContext = JSON.stringify({
    current_page: page || "#/ops",
    member_role: member?.role ?? "unknown",
    snapshot,
    available_drivers: driversAvail,
    rate_evaluation: evalResult,
  });

  try {
    const msg = await anthropic.beta.messages.stream({
      model: MODEL,
      max_tokens: 4000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      thinking: { type: "adaptive" },
      output_config: { effort: "low", format: { type: "json_schema", schema: RESPONSE_SCHEMA } },
      system: SYSTEM,
      messages: [
        ...turns,
        { role: "user", content: `LIVE_CONTEXT:\n${liveContext}\n\nUSER REQUEST:\n${question}` },
      ],
    } as any).finalMessage();

    if (msg.stop_reason === "refusal") {
      return reply({ answer: "I can only assist with carrier operations inside Haulcheck.", links: [], actions: [] });
    }
    if (msg.stop_reason === "max_tokens") return reply({ error: "answer cut off" }, 502);

    const text = msg.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    const parsed = JSON.parse(text);
    const actions = (parsed.actions ?? []).slice(0, 4).map((a: any) => {
      let payload: unknown = {};
      try { payload = JSON.parse(a.payload_json || "{}"); } catch { payload = {}; }
      return { kind: a.kind, label: a.label, summary: a.summary, route: a.route ?? null, payload };
    });
    return reply({
      answer: String(parsed.answer ?? ""),
      links: (parsed.links ?? []).slice(0, 3),
      actions,
    });
  } catch (e) {
    console.error(e);
    return reply({ error: "copilot unavailable" }, 502);
  }
});
