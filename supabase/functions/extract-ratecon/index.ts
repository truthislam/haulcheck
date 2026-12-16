// Document extraction worker (Supabase Edge Function, Deno).
// Handles all 8 document_extractions.kind values:
//   rate_con, relay_statement, fuel_receipt, fuel_statement,
//   expense_receipt, shop_invoice, compliance_doc, factoring_remittance.
// Trigger: cron / pg_net / manual POST with service_role OR authenticated user requesting immediate extraction of their own job.
import Anthropic from "npm:@anthropic-ai/sdk";
import { adminClient, isServiceRole, reply, requireUser, safeJson, CORS } from "../_shared/cors.ts";

const MODEL = "claude-haiku-5-5";
const USD_PER_MTOK_IN = 0.10, USD_PER_MTOK_OUT = 0.50;
const MAX_PDF_BYTES = 30 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_BYTES = 500 * 1024;

const anthropic = new Anthropic();
const BUCKET = Deno.env.get("DOCS_BUCKET") ?? "documents";

// The API caps a schema at 16 nullable (union-typed) fields and 24 optional ones; ours have ~40.
// So: unknown TEXT is a required string sent as "" (turned back into null at parse time), and
// unknown numbers/booleans/enums are OPTIONAL (left out). OPT is a Symbol, so it is not serialized.
const OPT = Symbol("optional");
const opt = (s: Record<string, unknown>) => ({ ...s, [OPT]: true });
const str = { type: "string" };
const int = opt({ type: "integer" });
const num = opt({ type: "number" });
const bool = opt({ type: "boolean" });
// Required numbers where 0 means "not shown" (only where 0 is never a real value). Keeps RC under the
// API's unnamed "too complex" limit (passes at 8 optional fields, fails at 11).
const int0 = { type: "integer" };
const num0 = { type: "number" };
const obj = (properties: Record<string, any>) => ({
  type: "object", additionalProperties: false, properties,
  required: Object.keys(properties).filter((k) => !properties[k][OPT]),
});
const address = obj({ line1: str, city: str, state: str, zip: str });
const conf = { type: "array", items: obj({ field: { type: "string" }, confidence: { type: "number" } }) };
const warn = { type: "array", items: { type: "string" } };

const RC_SCHEMA = obj({
  result: obj({
    customer: obj({ name: str, mc_number: str, dot_number: str, billing_email: str, phone: str, address }),
    customer_ref: str,
    po_numbers: { type: "array", items: { type: "string" } },
    equipment_type: opt({
      type: "string", enum: ["dry_van", "reefer", "flatbed", "step_deck", "lowboy", "tanker", "power_only",
        "hotshot", "box_truck", "sprinter_van", "other"],
    }),
    rate_basis: { type: "string", enum: ["flat", "per_loaded_mile", "per_cwt", "per_ton"] },
    rate_quantity: num,
    linehaul_cents: int,
    fuel_surcharge_cents: int0,
    total_rate_cents: int,
    commodity: str, weight_lbs: int0, pieces: int0, pallets: int0,
    temp_min_f: num, temp_max_f: num, hazmat: { type: "boolean" },
    loaded_miles: num0, notes: str, driver_notes: str,
    stops: {
      type: "array",
      items: obj({
        type: { type: "string", enum: ["pickup", "delivery", "layover", "drop_hook"] },
        name: str, address,
        appt_start: str, appt_end: str,
        ref_number: str, contact_name: str, contact_phone: str, instructions: str,
      }),
    },
    charges: {
      type: "array",
      items: obj({ code: str, description: str, quantity: num0, unit_rate_cents: int, amount_cents: int }),
    },
  }),
  field_confidence: conf,
  warnings: warn,
});

const RS_SCHEMA = obj({
  result: obj({
    period_start: str, period_end: str, total_paid_cents: int,
    trips: {
      type: "array",
      items: obj({
        trip_id: str, date: str, origin: str, destination: str, miles: num,
        linehaul_cents: int, fuel_surcharge_cents: int, other_cents: int, other_description: str,
      }),
    },
  }),
  field_confidence: conf,
  warnings: warn,
});

const FUEL_ROW = obj({
  purchased_at: str, vendor: str, city: str, state: str,
  unit_number: str, driver_name: str,
  gallons: num, reefer_gallons: num, def_gallons: num,
  total_cents: int0, discount_cents: int, odometer: int,
  card_provider: str, card_txn_id: str,
});

const FR_SCHEMA = obj({
  result: FUEL_ROW,
  field_confidence: conf,
  warnings: warn,
});

const FS_SCHEMA = obj({
  result: obj({
    provider: str,
    period_start: str,
    period_end: str,
    total_cents: int,
    rows: { type: "array", items: FUEL_ROW },
  }),
  field_confidence: conf,
  warnings: warn,
});

const ER_SCHEMA = obj({
  result: obj({
    spent_on: str, vendor: str,
    category: {
      type: "string",
      enum: ["lumper", "tolls", "scale", "permits", "repairs", "tires", "insurance", "truck_payment",
        "eld", "dispatch_fee", "factoring_fee", "advance", "escrow", "fuel", "other"],
    },
    description: str, total_cents: int,
    payment_method: opt({ type: "string", enum: ["card", "cash", "check", "ach", "efs", "comdata", "other"] }),
    unit_number: str, driver_name: str, load_number: str, odometer_miles: int,
    driver_paid: bool,
  }),
  field_confidence: conf,
  warnings: warn,
});

const SI_SCHEMA = obj({
  result: obj({
    date: str, vendor: str, invoice_number: str,
    unit_number: str, vin: str, odometer_miles: int,
    description: str,
    labor_cents: int, parts_cents: int, other_cents: int, total_cents: int,
  }),
  field_confidence: conf,
  warnings: warn,
});

const CD_SCHEMA = obj({
  result: obj({
    doc_kind: {
      type: "string",
      enum: ["cdl", "medical_card", "twic", "hazmat", "registration", "insurance", "annual_inspection", "custom"],
    },
    name: str, subject_name: str, unit_number: str,
    identifier: str, state: str,
    issued_on: str, expires_on: str, notes: str,
  }),
  field_confidence: conf,
  warnings: warn,
});

const FM_SCHEMA = obj({
  result: obj({
    received_on: str, factoring_company: str, reference: str,
    gross_cents: int, fee_cents: int, reserve_cents: int, net_paid_cents: int,
    notes: str,
    invoices: {
      type: "array",
      items: obj({
        invoice_number: str, amount_cents: int, fee_cents: int, reserve_cents: int,
      }),
    },
  }),
  field_confidence: conf,
  warnings: warn,
});

const RC_PROMPT = `You are extracting a trucking rate confirmation (broker -> carrier) into structured data for a TMS.
Rules:
- "customer" is the BROKER / shipper paying the carrier, never the carrier itself.
- mc_number: digits only. customer_ref: broker's load/order/pro number.
- Money in integer US cents (2,450.00 -> 245000). linehaul_cents excludes fuel and accessorials.
- charges lists accessorials only (detention, lumper, stop-off, layover, TONU...). Never put linehaul or fuel surcharge in charges; they have their own fields. total_rate_cents = linehaul_cents + fuel_surcharge_cents + sum of charges.
- rate_basis "flat" unless clearly per mile/cwt/ton; stops in route order with ISO 8601 + local offset.
- When a value is absent: use "" for text; use 0 for fuel_surcharge_cents, weight_lbs, pieces, pallets, loaded_miles and charge quantity; leave other numbers, yes/no and choice fields out. Below 0.8 field_confidence means a human should check it.`;

const RS_PROMPT = `Extract an Amazon Relay or carrier payment statement into trips (one entry per trip/tour/load).
Money in integer US cents. trip_id must be exact. Add warnings if totals do not reconcile.`;

const FR_PROMPT = `Extract a single truck stop fuel receipt (Pilot, Flying J, Love's, TA, Petro, etc.).
- State must be 2 uppercase US state letters (e.g. TX, IL).
- Date/time as ISO 8601 when printed (purchased_at), or YYYY-MM-DD.
- Separate tractor/diesel gallons (gallons), reefer_gallons, and def_gallons accurately.
- total_cents is net total charged in integer cents (0 only if not printed); discount_cents is rebate/discount if shown.
- odometer as integer miles if printed.`;

const FS_PROMPT = `Extract a multi-row fuel card statement (EFS, WEX, Comdata, TCS, FleetOne) into rows[].
- One rows[] entry per transaction line. Never merge or skip lines.
- Every row MUST have total_cents: that line's net amount in integer US cents (372.18 -> 37218). Use 0 only if no amount is printed.
- card_txn_id holds only a printed transaction/authorization number, else "". Never put other fields in it.
- All dates (period_start, period_end, purchased_at) as YYYY-MM-DD (11/03/2026 -> 2026-11-03).
- gallons numeric, 2-letter uppercase US state codes, truck unit_number per row when printed.`;

const ER_PROMPT = `Extract a trucking expense receipt (lumper receipt, CAT scale ticket, toll receipt, parts receipt, permit).
Pick the best matching category, extract spent_on (YYYY-MM-DD), vendor, total_cents in integer US cents, and unit_number or odometer_miles if printed.`;

const SI_PROMPT = `Extract a heavy-duty truck or trailer shop repair invoice for a maintenance work order.
Separate labor_cents, parts_cents, other_cents (shop supplies, hazmat, tax, towing), and total_cents in integer US cents.
Extract unit_number, VIN, odometer_miles, vendor, invoice_number, date (YYYY-MM-DD), and concise repair description.`;

const CD_PROMPT = `Extract a trucking compliance document or credential (CDL license, DOT Medical Card, TWIC, HazMat, IRP/Cab Card registration, Certificate of Insurance, DOT Annual Inspection).
Classify doc_kind accurately, extract expires_on and issued_on (YYYY-MM-DD), subject_name (driver or carrier name), unit_number if vehicle doc, state (2 letters), and credential/policy identifier.`;

const FM_PROMPT = `Extract a factoring remittance / funding schedule (OTR Solutions, Triumph, RTS, Apex, etc.).
Extract received_on (YYYY-MM-DD), factoring_company, batch/wire reference, gross_cents, fee_cents, reserve_cents, net_paid_cents, and each line in invoices[].`;

const KINDS: Record<string, { schema: unknown; prompt: string; version: string; allowCsv?: boolean }> = {
  rate_con: { schema: RC_SCHEMA, prompt: RC_PROMPT, version: "rc-v4" },
  relay_statement: { schema: RS_SCHEMA, prompt: RS_PROMPT, version: "rs-v2", allowCsv: true },
  fuel_receipt: { schema: FR_SCHEMA, prompt: FR_PROMPT, version: "fr-v2" },
  fuel_statement: { schema: FS_SCHEMA, prompt: FS_PROMPT, version: "fs-v3", allowCsv: true },
  expense_receipt: { schema: ER_SCHEMA, prompt: ER_PROMPT, version: "er-v1" },
  shop_invoice: { schema: SI_SCHEMA, prompt: SI_PROMPT, version: "si-v1" },
  compliance_doc: { schema: CD_SCHEMA, prompt: CD_PROMPT, version: "cd-v1" },
  factoring_remittance: { schema: FM_SCHEMA, prompt: FM_PROMPT, version: "fm-v1", allowCsv: true },
};

const CSV_MIMES = new Set(["text/csv", "application/csv", "text/plain", "application/vnd.ms-excel"]);
const IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

type Job = { id: string; org_id: string; document_id: string; attempts: number; kind: string };

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// RC fields sent as 0 when not shown (see int0/num0) go back to null. fuel_surcharge_cents stays 0.
function zeroToNull(r: any) {
  for (const k of ["weight_lbs", "pieces", "pallets", "loaded_miles"]) if (r[k] === 0) r[k] = null;
  for (const c of r.charges ?? []) if (c.quantity === 0) c.quantity = null;
}
// Fuel total_cents is required (Haiku skipped it when optional); 0 means not printed -> null.
function fuelZeroToNull(r: any) {
  for (const x of r.rows ?? [r]) if (x.total_cents === 0) x.total_cents = null;
}

function validateArithmetic(kindName: string, r: any, warnings: string[]) {
  if (kindName === "relay_statement") {
    const trips: any[] = r.trips ?? [];
    const sum = trips.reduce((s, t) => s + (t.linehaul_cents ?? 0) + (t.fuel_surcharge_cents ?? 0) + (t.other_cents ?? 0), 0);
    if (r.total_paid_cents != null && r.total_paid_cents !== sum) {
      warnings.push(`trips add up to ${sum} cents but the statement total is ${r.total_paid_cents} cents`);
    }
    if (!trips.length) warnings.push("no trips found in this file");
  } else if (kindName === "rate_con") {
    const charges = (r.charges ?? []).reduce((s: number, c: any) => s + (c.amount_cents ?? 0), 0);
    if (r.total_rate_cents != null && r.linehaul_cents != null &&
      r.total_rate_cents !== r.linehaul_cents + (r.fuel_surcharge_cents ?? 0) + charges) {
      warnings.push("total_rate_cents != linehaul + fuel + charges");
    }
  } else if (kindName === "shop_invoice") {
    const sum = (r.labor_cents ?? 0) + (r.parts_cents ?? 0) + (r.other_cents ?? 0);
    if (r.total_cents != null && Math.abs(r.total_cents - sum) > 2) {
      warnings.push(`labor+parts+other (${sum}c) != total (${r.total_cents}c)`);
    }
  } else if (kindName === "fuel_statement") {
    const rows: any[] = r.rows ?? [];
    const sum = rows.reduce((s, x) => s + (x.total_cents ?? 0), 0);
    if (r.total_cents != null && Math.abs(r.total_cents - sum) > 5) {
      warnings.push(`fuel rows add to ${sum}c vs statement total ${r.total_cents}c`);
    }
    if (!rows.length) warnings.push("no fuel transactions found");
  } else if (kindName === "factoring_remittance") {
    if (r.gross_cents != null && r.net_paid_cents != null) {
      const calcNet = r.gross_cents - (r.fee_cents ?? 0) - (r.reserve_cents ?? 0);
      if (Math.abs(calcNet - r.net_paid_cents) > 2) {
        warnings.push(`gross - fee - reserve (${calcNet}c) != net_paid (${r.net_paid_cents}c)`);
      }
    }
  }
}

async function processJob(sb: ReturnType<typeof adminClient>, job: Job): Promise<string> {
  const { data: doc, error: dErr } = await sb.from("documents")
    .select("storage_path, mime_type, size_bytes").eq("id", job.document_id).single();
  if (dErr || !doc) throw new Error(`document lookup: ${dErr?.message}`);
  const kind = KINDS[job.kind ?? "rate_con"];
  const giveUp = async (reason: string, status: string) => {
    await sb.rpc("fail_extraction", { p_id: job.id, p_error: reason, p_retry: false });
    return status;
  };
  if (!kind) return giveUp(`unknown kind ${job.kind}`, "unsupported");

  const mime = (doc.mime_type ?? "").toLowerCase().split(";")[0].trim();
  const isCsv = CSV_MIMES.has(mime) || (!mime && /\.csv$/i.test(doc.storage_path));
  const isImage = IMAGE_MIMES.has(mime);
  const isPdf = mime === "application/pdf" || (!mime && !isCsv);
  if (!isPdf && !isImage && !(isCsv && kind.allowCsv)) {
    return giveUp(`unsupported file type ${mime || "unknown"} for ${job.kind}`, "unsupported");
  }

  const { data: blob, error: sErr } = await sb.storage.from(BUCKET).download(doc.storage_path);
  if (sErr || !blob) throw new Error(`storage download: ${sErr?.message}`);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const cap = isCsv ? MAX_TEXT_BYTES : isImage ? MAX_IMAGE_BYTES : MAX_PDF_BYTES;
  if (bytes.length > cap) return giveUp("file too large", "too_large");
  if (bytes.length === 0) return giveUp("file is empty", "unsupported");

  const file = isCsv
    ? { type: "text", text: "CSV file contents:\n\n" + new TextDecoder().decode(bytes).replace(/^\uFEFF/, "") }
    : isImage
      ? { type: "image", source: { type: "base64", media_type: mime, data: b64(bytes) } }
      : { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64(bytes) } };

  const msg = await anthropic.beta.messages.stream({
    model: MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    thinking: { type: "adaptive" },
    output_config: { format: { type: "json_schema", schema: kind.schema } },
    messages: [{ role: "user", content: [file, { type: "text", text: kind.prompt }] }],
  } as any).finalMessage();

  if (msg.stop_reason === "refusal") {
    await sb.rpc("fail_extraction", { p_id: job.id, p_error: "model refused", p_retry: false });
    return "refused";
  }
  if (msg.stop_reason === "max_tokens") throw new Error("output truncated (max_tokens)");

  const text = msg.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
  const out = JSON.parse(text, (_k, v) => (v === "" ? null : v)); // "" = unknown text, see schema helpers
  const u: any = msg.usage;
  const inTok = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) * 1.25 + (u.cache_read_input_tokens ?? 0) * 0.1;
  const cost = Math.round(inTok * USD_PER_MTOK_IN + (u.output_tokens ?? 0) * USD_PER_MTOK_OUT);
  const confidence = Object.fromEntries(
    (out.field_confidence ?? []).map((c: { field: string; confidence: number }) => [c.field, c.confidence]),
  );
  if (job.kind === "rate_con" && out.result) zeroToNull(out.result);
  if ((job.kind === "fuel_statement" || job.kind === "fuel_receipt") && out.result) fuelZeroToNull(out.result);
  const warnings: string[] = (out.warnings ?? []).filter(Boolean);
  validateArithmetic(job.kind, out.result, warnings);
  if (msg.model !== MODEL) warnings.push(`served by fallback model ${msg.model}`);

  const { error: cErr } = await sb.rpc("complete_extraction", {
    p_id: job.id, p_result: out.result, p_confidence: confidence, p_warnings: warnings,
    p_model: msg.model, p_prompt_version: kind.version, p_cost_usd_micros: cost,
  });
  if (cErr) throw new Error(`complete_extraction: ${cErr.message}`);
  return "ok";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const admin = adminClient();

  // Mode A: Authorized user triggers immediate extraction of their own org's pending job.
  if (!(await isServiceRole(req))) {
    const { sb, user, error } = await requireUser(req);
    if (!user) return reply({ error }, 401);
    const body = await safeJson(req);
    const exId = body?.extraction_id;
    if (!exId) return reply({ error: "extraction_id required" }, 400);

    // RLS check via caller client proves user has access to this extraction row.
    const { data: ex, error: exErr } = await sb.from("document_extractions")
      .select("id, org_id, document_id, attempts, kind, status").eq("id", exId).single();
    if (exErr || !ex) return reply({ error: "not allowed" }, 403);
    if (ex.status === "needs_review" || ex.status === "accepted") {
      return reply({ id: ex.id, status: ex.status });
    }
    await admin.from("document_extractions")
      .update({ status: "extracting", attempts: (ex.attempts ?? 0) + 1 })
      .eq("id", ex.id);
    try {
      const status = await processJob(admin, ex as Job);
      return reply({ id: ex.id, status });
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      await admin.rpc("fail_extraction", { p_id: ex.id, p_error: m, p_retry: true });
      return reply({ id: ex.id, status: "error", error: m }, 502);
    }
  }

  // Mode B: Service-role cron worker claims pending batch.
  const { data: jobs, error } = await admin.rpc("claim_extraction_jobs", {
    p_limit: Number(Deno.env.get("BATCH") ?? 3),
  });
  if (error) return new Response(error.message, { status: 500 });

  const results = await Promise.all((jobs as Job[]).map(async (job) => {
    try {
      return { id: job.id, status: await processJob(admin, job) };
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      const retry = !(e instanceof Anthropic.APIError && e.status && e.status < 500 && e.status !== 429);
      await admin.rpc("fail_extraction", { p_id: job.id, p_error: m, p_retry: retry });
      return { id: job.id, status: "error", error: m };
    }
  }));
  return reply({ claimed: results.length, results });
});
